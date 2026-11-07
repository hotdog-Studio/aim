import { cp, mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { exportResults, importedFiles, jobFiles, jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { ExporterType, MediaFile } from '@aim/core/plugins';
import { z } from 'zod';
import { writeTinyJpeg, writeTinyWav } from '../../../test/helpers/media.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { folderExporter } from './exporters/folder.ts';
import { immichCliExporter } from './exporters/immich-cli.ts';
import { immichExporter } from './exporters/immich.ts';
import { rcloneExporter } from './exporters/rclone.ts';

/**
 * Audio recorders as a third media kind (Task 94, R474): an exporter type that does not take a kind is never handed
 * a file of it and owes no result for it, and a file no instance takes is skipped, never a failure.
 */

interface Instance {
  id: string;
  type: string;
  name: string;
  order: number;
  config: Record<string, unknown>;
}

const CARDS = ['zoom-recorder', 'zoom-only', 'zoom-default', 'mixed', 'mixed-sidecar', 'mixed-audio-only'];
const VOICE_MEMO = 'DCIM/100MSDCF/DSC00001.WAV';

let worker: TestWorker;
/** Relpaths each recording exporter type was handed, by type id. */
const received = new Map<string, string[]>();

/** An exporter type that records what it is handed and calls every file done; `takes` is left out when undefined. */
function recorder(typeId: string, takes?: ExporterType['takes']): ExporterType {
  return {
    pluginKind: 'exporter',
    typeId,
    displayName: typeId,
    config: z.object({}),
    ...(takes === undefined ? {} : { takes }),
    create: () => ({
      validate: async () => [],
      export: async function* (files: MediaFile[]) {
        received.set(typeId, [...(received.get(typeId) ?? []), ...files.map((f) => f.relpath)]);
        for (const file of files) yield { file, status: 'done' as const, location: `remote/${path.posix.basename(file.relpath)}` };
      },
    }),
  };
}

const folder = (id: string, root: string, config: Record<string, unknown> = {}): Instance => ({
  id,
  type: 'folder',
  name: id,
  order: 0,
  config: { root, ...config },
});
const custom = (id: string, type: string, order = 1): Instance => ({ id, type, name: id, order, config: {} });

function configure(exporters: Instance[]): void {
  const doc = { version: 1, general: { auto_import: false }, exporters: exporters.map((e) => ({ enabled: true, ...e })), notifiers: [] };
  worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
  worker.settings.reload();
}

async function importCard(volumeId: string): Promise<JobRow> {
  const id = await worker.queue.enqueue(volumeId, 'manual', {});
  await worker.queue.drain();
  return worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
}

const filesOf = (jobId: number) => worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all();
const statusByName = (jobId: number): Record<string, string> =>
  Object.fromEntries(filesOf(jobId).map((f) => [path.posix.basename(f.relpath!), `${f.status}${f.reason ? `/${f.reason}` : ''}`]));

async function tree(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort((a, b) => a.localeCompare(b));
}

/** A photo, its voice memo (a sidecar) and, in a recorder folder, a take. */
async function writeMixedCard(dir: string, withPhoto = true): Promise<void> {
  await mkdir(path.join(dir, 'DCIM', '100MSDCF'), { recursive: true });
  await mkdir(path.join(dir, 'FOLDER01'), { recursive: true });
  if (withPhoto) {
    await writeTinyJpeg(path.join(dir, 'DCIM', '100MSDCF', 'DSC00001.JPG'), { DateTimeOriginal: '2026:10:23 14:30:01' });
    await writeTinyWav(path.join(dir, ...VOICE_MEMO.split('/')));
  }
  await writeTinyWav(path.join(dir, 'FOLDER01', 'ZOOM0001.WAV'), { bext: { date: '2026-10-23', time: '10:00:01' } });
}

beforeAll(async () => {
  worker = await startWorker({
    fixtureCards: ['zoom-recorder'],
    prepare: async (fakeDir) => {
      await cp(path.join(fakeDir, 'zoom-recorder'), path.join(fakeDir, 'zoom-only'), { recursive: true, preserveTimestamps: true });
      await cp(path.join(fakeDir, 'zoom-recorder'), path.join(fakeDir, 'zoom-default'), { recursive: true, preserveTimestamps: true });
      await writeMixedCard(path.join(fakeDir, 'mixed'));
      await writeMixedCard(path.join(fakeDir, 'mixed-sidecar'));
      await writeMixedCard(path.join(fakeDir, 'mixed-audio-only'), false);
      await writeFile(path.join(fakeDir, 'mixed-audio-only', 'FOLDER01', 'NOTES.txt'), 'notes');
    },
  });
  worker.plugins.register(recorder('photos-only', ['photo', 'video']));
  worker.plugins.register(recorder('undeclared'));
  worker.plugins.register(recorder('audio-only', ['audio']));
  await worker.waitFor((s) => CARDS.every((n) => s.devices.some((d) => d.id === `fake-${n}` && d.state === 'waiting')), 15_000);
}, 60_000);

afterAll(async () => {
  await worker?.stop();
});

describe('a lone recorder take', () => {
  let job: JobRow;
  let audioDir: string;
  let nasDir: string;

  beforeAll(async () => {
    nasDir = path.join(worker.configDir, 'nas');
    audioDir = path.join(worker.configDir, 'audio');
    configure([folder('nas', nasDir, { audio_root: audioDir })]);
    job = await importCard('fake-zoom-recorder');
  });

  it('imports, and the job is a success', () => {
    expect(job).toMatchObject({ status: 'success', files_total: 2, files_done: 2, files_ignored: 1 });
  });

  it('counts the takes as audio, not as photos', () => {
    expect([job.photos, job.videos, job.audio]).toEqual([0, 0, 2]);
  });

  it('dates the Broadcast Wave from its bext chunk, as written', () => {
    const row = filesOf(job.id).find((f) => f.relpath === 'FOLDER01/ZOOM0001.WAV');
    expect(row?.taken_at).toBe('2026-10-23T10:00:01');
  });

  it('puts the takes in the audio root under their date and leaves the photo root empty', async () => {
    expect([await tree(audioDir), await tree(nasDir)]).toEqual([['2026/2026-10-23/ZOOM0001.WAV', '2026/2026-10-23/ZOOM0002.WAV'], []]);
  });
});

describe('a voice memo beside a photo', () => {
  it('stays the photo\'s sidecar: ignored, copied beside the photo, never an audio file of its own', async () => {
    const nasDir = path.join(worker.configDir, 'nas-sidecar');
    configure([folder('nas', nasDir, { sidecars: true })]);
    const job = await importCard('fake-mixed-sidecar');
    expect(statusByName(job.id)).toEqual({
      'DSC00001.JPG': 'imported',
      'DSC00001.WAV': 'ignored/sidecar',
      'ZOOM0001.WAV': 'imported',
    });
    expect(await tree(nasDir)).toEqual(['2026/2026-10-23/DSC00001.JPG', '2026/2026-10-23/DSC00001.WAV', '2026/2026-10-23/ZOOM0001.WAV']);
  });
});

describe('an exporter type that does not take audio', () => {
  let job: JobRow;

  beforeAll(async () => {
    configure([folder('nas', path.join(worker.configDir, 'nas-mixed')), custom('photos', 'photos-only')]);
    received.clear();
    job = await importCard('fake-mixed');
  });

  it('is handed the photo and never the take; the job is a success', () => {
    expect([received.get('photos-only'), job.status]).toEqual([['DCIM/100MSDCF/DSC00001.JPG'], 'success']);
  });

  it("owes no result for the take: the only result is its folder instance's", () => {
    const results = worker.db
      .select()
      .from(exportResults)
      .innerJoin(jobFiles, eq(exportResults.file_rowid, jobFiles.id))
      .where(eq(jobFiles.job_id, job.id))
      .all()
      .filter((r) => r.job_files.relpath === 'FOLDER01/ZOOM0001.WAV');
    expect(results.map((r) => [r.export_results.exporter_id, r.export_results.status])).toEqual([['nas', 'done']]);
  });

  it('is receiving only photos and videos when the type declares nothing (a drop-in)', async () => {
    configure([folder('nas', path.join(worker.configDir, 'nas-default')), custom('plain', 'undeclared')]);
    const job = await importCard('fake-zoom-default');
    expect([received.get('undeclared') ?? [], job.status]).toEqual([[], 'success']);
  });

  it('skips a file no instance takes as not_taken, listed and counted, with the job a success', async () => {
    configure([custom('photos', 'photos-only')]);
    const job = await importCard('fake-zoom-only');
    expect(statusByName(job.id)).toEqual({ 'ZOOM0001.WAV': 'skipped/not_taken', 'ZOOM0002.WAV': 'skipped/not_taken', 'ZOOM0001.hprj': 'ignored/file_type' });
  });

  it('counts the not_taken files as skipped, never failed or partial', () => {
    const job = worker.db.select().from(jobs).where(eq(jobs.volume_id, 'fake-zoom-only')).get()!;
    expect([job.status, job.files_skipped, job.files_failed, job.files_partial, job.files_done]).toEqual(['success', 2, 0, 0, 0]);
  });

  it('keeps a not_taken file out of the dedupe index, so an instance added later still imports it', () => {
    expect(worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, 'fake-zoom-only')).all()).toEqual([]);
  });

  it('imports it once an instance that takes audio is added', async () => {
    configure([custom('photos', 'photos-only'), custom('takes', 'audio-only')]);
    received.clear();
    const job = await importCard('fake-zoom-only');
    expect([job.status, job.files_done, received.get('audio-only')]).toEqual(['success', 2, ['FOLDER01/ZOOM0001.WAV', 'FOLDER02/ZOOM0002.WAV']]);
  });
});

describe('an exporter type that takes only audio', () => {
  it('receives the takes and ignores the notes file, and the job is a success', async () => {
    configure([custom('takes', 'audio-only')]);
    received.clear();
    const job = await importCard('fake-mixed-audio-only');
    expect([received.get('audio-only'), job.status]).toEqual([['FOLDER01/ZOOM0001.WAV'], 'success']);
  });
});

describe('the built-in exporter types', () => {
  it.each([
    ['folder', folderExporter, ['photo', 'video', 'audio']],
    ['rclone', rcloneExporter, ['photo', 'video', 'audio']],
    ['immich', immichExporter, ['photo', 'video']],
    ['immich-cli', immichCliExporter, ['photo', 'video']],
  ])('%s takes %j', (_id, type, kinds) => {
    expect(type.takes).toEqual(kinds);
  });
});
