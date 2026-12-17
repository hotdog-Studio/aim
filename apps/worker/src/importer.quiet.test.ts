import { cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { count, eq } from 'drizzle-orm';
import { jobFiles, jobs, notificationLog, notifications, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { ExporterType } from '@aim/core/plugins';
import type { NotifyMessage } from '@aim/core/plugins';
import { z } from 'zod';
import { writeTinyWav } from '../../../test/helpers/media.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { NOTHING_NEW_MESSAGE, NO_FILES_MESSAGE } from './importer/empty.ts';

/**
 * A job that succeeds with nothing imported says nothing (Task w10empty, D161), also when it is kept: a card whose files no exporter takes
 * keeps a job the first time, to say why, and no more than once for the same files.
 */
let worker: TestWorker;
let fakeDir = '';
const sent: NotifyMessage[] = [];

/** An exporter type that takes photos and videos only, so a recorder card's takes are `skipped / not_taken`. */
const photosOnly: ExporterType = {
  pluginKind: 'exporter',
  typeId: 'photos-only',
  displayName: 'Photos only',
  config: z.object({}),
  takes: ['photo', 'video'],
  create: () => ({
    validate: async () => [],
    export: async function* (files) {
      for (const file of files) yield { file, status: 'done' as const, location: `remote/${path.posix.basename(file.relpath)}` };
    },
  }),
};

const importCard = async (volumeId: string): Promise<{ id: number; job: JobRow | undefined }> => {
  const id = await worker.queue.enqueue(volumeId, 'manual', {});
  await worker.queue.drain();
  await worker.notify.drain();
  return { id, job: worker.db.select().from(jobs).where(eq(jobs.id, id)).get() };
};
const notificationRows = (jobId: number): number =>
  (worker.db.select({ n: count() }).from(notifications).where(eq(notifications.job_id, jobId)).get()?.n ?? 0) +
  (worker.db.select({ n: count() }).from(notificationLog).where(eq(notificationLog.job_id, jobId)).get()?.n ?? 0);

beforeAll(async () => {
  worker = await startWorker({
    fixtureCards: ['zoom-recorder'],
    env: { AIM_AUTO_IMPORT: '0' },
    prepare: async (dir) => {
      fakeDir = dir;
      await cp(path.join(dir, 'zoom-recorder'), path.join(dir, 'zoom-only'), { recursive: true, preserveTimestamps: true });
      await mkdir(path.join(dir, 'blank', 'DCIM'), { recursive: true });
    },
  });
  worker.plugins.register(photosOnly);
  worker.plugins.register({
    pluginKind: 'notifier',
    typeId: 'recorder',
    displayName: 'Recorder',
    config: z.object({}),
    create: () => ({
      validate: async () => [],
      test: async () => ({ ok: true, message: 'ok' }),
      send: async (msg) => {
        sent.push(msg);
      },
    }),
  });
  const doc = {
    version: 1,
    general: { auto_import: false },
    exporters: [{ enabled: true, id: 'photos', type: 'photos-only', name: 'Photos', order: 0, config: {} }],
    notifiers: [{ id: 'phone', type: 'recorder', name: 'Phone', events: ['job.finished', 'job.problem', 'system.error'] }],
  };
  worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
  worker.settings.reload();
  await worker.waitFor((s) => ['fake-zoom-only', 'fake-blank'].every((id) => s.devices.some((d) => d.id === id && d.state === 'waiting')), 15_000);
}, 60_000);

afterAll(async () => {
  await worker?.stop();
});

describe('a card whose files no exporter takes', () => {
  it('keeps its first job to say why, a success with nothing imported, and tells nobody', async () => {
    const { id, job } = await importCard('fake-zoom-only');
    expect(job).toMatchObject({ status: 'success', files_done: 0, files_skipped: 2 });
    expect(worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, id)).all().map((f) => `${f.status}/${f.reason}`)).toContain('skipped/not_taken');
    expect(notificationRows(id)).toBe(0);
    expect(sent).toEqual([]);
  });

  it('leaves no job at the next plug, when no file is new: the files were listed once', async () => {
    const { job } = await importCard('fake-zoom-only');
    expect(job).toBeUndefined();
    expect(sent).toEqual([]);
    expect((await worker.state()).devices.find((d) => d.id === 'fake-zoom-only')).toMatchObject({ state: 'done', message: NOTHING_NEW_MESSAGE });
  });

  it('keeps a job again when a file no exporter takes is new on the card, and says nothing then either', async () => {
    await mkdir(path.join(fakeDir, 'zoom-only', 'FOLDER03'), { recursive: true });
    await writeTinyWav(path.join(fakeDir, 'zoom-only', 'FOLDER03', 'ZOOM0003.WAV'), { bext: { date: '2026-10-23', time: '10:00:03' } });
    const { id, job } = await importCard('fake-zoom-only');
    expect(job).toMatchObject({ status: 'success', files_done: 0 });
    expect(worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, id)).all().filter((f) => f.reason === 'not_taken').map((f) => path.posix.basename(f.relpath ?? ''))).toContain('ZOOM0003.WAV');
    expect(notificationRows(id)).toBe(0);
    expect(sent).toEqual([]);
  });
});

describe('a card with no file on it at all', () => {
  it('leaves no job, and its row says there are no photos or videos on it, not that nothing is new', async () => {
    const { job } = await importCard('fake-blank');
    expect(job).toBeUndefined();
    expect((await worker.state()).devices.find((d) => d.id === 'fake-blank')).toMatchObject({ state: 'done', newFiles: 0, message: NO_FILES_MESSAGE });
    expect(sent).toEqual([]);
  });
});
