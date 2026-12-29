import { existsSync, readdirSync, rmSync } from 'node:fs';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { jobFiles, jobLog, jobs } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import { dropVolumeId } from '@aim/core/drop';
import type { ExporterType, MediaFile } from '@aim/core/plugins';
import { fixtureCard, stageCard } from '../../../test/helpers/cards.ts';
import { writeTinyJpeg } from '../../../test/helpers/media.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { folderExporter } from './exporters/folder.ts';
import { runImport } from './importer.ts';
import type { ImportDeps } from './importer.ts';
import { CancelToken } from './jobs.ts';
import type { FolderConfigSchema } from './exporters/folder.ts';

/**
 * When the importer tells the device manager a card is released: only once the job reads nothing more from it, the finish
 * phase's checksum reads included, a file's sidecars read from the card by a later instance included, and a
 * drop folder like any card (its After import step runs after the job and a missing folder only leaves its files).
 */

const DCIM = 'DCIM/100MSDCF';
/** One body per card: the same bytes from the same body would be a duplicate of the card before. */
const bodyOf = (serial: string) => ({ 'XMP-aux:SerialNumber': serial, Make: 'SONY', Model: 'ILCE-9M3' });

/** Called as the remote exporter starts on its files. */
let atExport: (() => void) | undefined;

/** A non-local exporter, as Immich and rclone are: it reads each file from where it is and keeps no copy. */
const remote: ExporterType<z.ZodObject<Record<string, never>>> = {
  pluginKind: 'exporter',
  typeId: 'remote',
  displayName: 'Remote',
  config: z.object({}),
  create: () => ({
    validate: async () => [],
    export: async function* (files: MediaFile[]) {
      atExport?.();
      for (const file of files) yield { file, status: 'done' as const, location: `remote://${file.relpath}`, verified: true };
    },
  }),
};

/** Calls `onResult` after each result of the folder exporter. */
function watched(typeId: string, onResult: () => void): ExporterType<typeof FolderConfigSchema> {
  return {
    ...folderExporter,
    typeId,
    create: (id, config) => {
      const inner = folderExporter.create(id, config);
      return {
        ...inner,
        export: async function* (files, ctx) {
          for await (const r of inner.export(files, ctx)) {
            yield r;
            onResult();
          }
        },
      };
    },
  };
}

/** Every file under `dir`, relative and POSIX, sorted. */
async function tree(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort((a, b) => a.localeCompare(b));
}

describe('a card read by the job', () => {
  let worker: TestWorker;
  let tests = 0;

  const root = (name: string): string => path.join(worker.configDir, `${name}-${tests}`);
  const configure = (exporters: unknown[]): void =>
    worker.writeSettings({ version: 1, general: { auto_import: false, thumbnails: true }, exporters });

  async function importCard(volumeId: string): Promise<JobRow> {
    const id = await worker.queue.enqueue(volumeId, 'manual', {});
    await worker.queue.drain();
    return worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
  }

  beforeAll(async () => {
    worker = await startWorker({
      prepare: async (fakeDir) => {
        // Two photos of one body: no exporter hashes them, so the finish phase reads each once for its checksum.
        for (const [card, serial] of [['remote', '5150'], ['twice', '5151'], ['bare', '5152']]) {
          const dir = path.join(fakeDir, card, ...DCIM.split('/'));
          await mkdir(dir, { recursive: true }); // NOSONAR S9382 fixture setup, two cards in turn
          await writeTinyJpeg(path.join(dir, 'DSC00001.JPG'), { ...bodyOf(serial!), DateTimeOriginal: '2026:10:23 14:30:01' }); // NOSONAR S9382 fixture setup
          await writeTinyJpeg(path.join(dir, 'DSC00002.JPG'), { ...bodyOf(serial!), DateTimeOriginal: '2026:10:23 14:30:02', Software: 'b' }); // NOSONAR S9382 fixture setup
        }
        await writeFile(path.join(fakeDir, 'twice', ...DCIM.split('/'), 'DSC00001.xmp'), '<x:xmpmeta/>');
      },
    });
    worker.plugins.register(remote);
    await worker.waitFor((s) => ['remote', 'twice', 'bare'].every((n) => s.devices.some((d) => d.id === `fake-${n}`)), 15_000);
  }, 60_000);

  beforeEach(() => {
    tests += 1;
  });

  afterAll(async () => {
    await worker?.stop();
  });

  /** The thumbnails in the store, by their path below `thumbs/by-checksum`. */
  const stored = (): string[] => {
    const store = path.join(worker.configDir, 'thumbs', 'by-checksum');
    return existsSync(store) ? readdirSync(store, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name) : [];
  };

  it('has made the thumbnails before the first exporter runs, and is released at the end of the finish phase when only a non-local exporter used it', async () => {
    configure([{ id: 'far', type: 'remote', name: 'Far', order: 0, enabled: true, config: {} }]);
    const release = worker.devices.cardReleased.bind(worker.devices);
    const seen: Array<{ phase: string | null | undefined; checksums: number; thumbs: number }> = [];
    const spy = vi.spyOn(worker.devices, 'cardReleased').mockImplementation((volumeId, jobId) => {
      const rows = worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all();
      seen.push({
        phase: worker.db.select({ phase: jobs.phase }).from(jobs).where(eq(jobs.id, jobId)).get()?.phase,
        checksums: rows.filter((r) => r.checksum !== null).length,
        thumbs: rows.filter((r) => (r.thumb ?? 0) > 0).length,
      });
      release(volumeId, jobId);
    });
    const storedAtExport: string[][] = [];
    atExport = () => storedAtExport.push(stored());
    let job: JobRow;
    try {
      job = await importCard('fake-remote');
    } finally {
      spy.mockRestore();
      atExport = undefined;
    }

    expect(job).toMatchObject({ status: 'success', files_done: 2 });
    // Both thumbnails were in the store when the exporter began.
    const sums = worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, job.id)).all().map((r) => `${r.checksum}.webp`);
    expect(storedAtExport).toHaveLength(1);
    expect(storedAtExport[0]).toEqual(expect.arrayContaining(sums));
    // Once, at the end of the finish phase: both rows hold their checksum and their thumbnail.
    expect(seen).toEqual([{ phase: 'finishing', checksums: 2, thumbs: 2 }]);
  }, 20_000);

  it('is not released before the checksums are read even with no thumbnails step set', async () => {
    configure([{ id: 'far', type: 'remote', name: 'Far', order: 0, enabled: true, config: {} }]);
    const deps: ImportDeps = {
      db: worker.db,
      bus: worker.bus,
      devices: worker.devices,
      settings: worker.settings,
      plugins: worker.plugins,
      queue: worker.queue,
      configDir: worker.configDir,
      tz: 'UTC',
    };
    const { id } = worker.db.insert(jobs).values({ volume_id: 'fake-bare', trigger: 'manual', status: 'running' }).returning({ id: jobs.id }).get();
    const release = worker.devices.cardReleased.bind(worker.devices);
    const seen: number[] = [];
    const spy = vi.spyOn(worker.devices, 'cardReleased').mockImplementation((volumeId, jobId) => {
      seen.push(worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all().filter((r) => r.checksum !== null).length);
      release(volumeId, jobId);
    });
    try {
      expect(await runImport(deps, { id, volumeId: 'fake-bare', trigger: 'manual' }, new CancelToken())).toBe('success');
    } finally {
      spy.mockRestore();
    }
    expect(seen).toEqual([2]);
  }, 20_000);

  it("is held while a later instance reads a file's sidecar from it, so not released after the first instance's local copy", async () => {
    const spy = vi.spyOn(worker.devices, 'cardReleased');
    /** How often the card had been released as the second instance's results came in. */
    const releasedAtSecond: number[] = [];
    worker.plugins.register(watched(`second-${tests}`, () => releasedAtSecond.push(spy.mock.calls.length)));
    configure([
      { id: 'first', type: 'folder', name: 'First', order: 0, enabled: true, config: { root: root('first'), sidecars: true } },
      { id: 'second', type: `second-${tests}`, name: 'Second', order: 1, enabled: true, config: { root: root('second'), sidecars: true } },
    ]);
    let job: JobRow;
    let released = 0;
    try {
      job = await importCard('fake-twice');
      released = spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }

    expect(job).toMatchObject({ status: 'success', files_done: 2 });
    // The first instance's copy is local, yet the second still reads DSC00001.xmp from the card: no release in between.
    expect(releasedAtSecond).toEqual([0, 0]);
    expect(released).toBe(1);
    const expected = ['2026/2026-10-23/DSC00001.JPG', '2026/2026-10-23/DSC00001.xmp', '2026/2026-10-23/DSC00002.JPG'];
    expect(await tree(root('first'))).toEqual(expected);
    expect(await tree(root('second'))).toEqual(expected);
  }, 20_000);
});

describe('a drop folder', () => {
  const SETTLE_MS = 5000;
  let worker: TestWorker;
  let skew = 0;

  /** A walk that began after this call, then a poll of the cards. */
  async function walk(): Promise<void> {
    await worker.drop!.walkNow();
    await worker.drop!.walkNow();
    await worker.devices.pollNow();
  }

  /** `nodcim` dropped as <drop>/<name> and settled; its first job once it has ended. `rules` is the card's rule, set once its row exists. */
  async function importedFolder(name: string, rules?: unknown): Promise<JobRow> {
    // A destination of its own: a file already there would be skipped, not imported.
    worker.writeSettings({
      version: 1,
      general: { auto_import: true, poll_interval_s: 1, drop_settle_s: SETTLE_MS / 1000 },
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', order: 0, enabled: true, config: { root: path.join(worker.configDir, `nas-${name}`) } }],
    });
    const plug = await stageCard(fixtureCard('nodcim'), path.join(worker.dropDir!, name));
    await plug();
    await walk();
    if (rules !== undefined) {
      const patched = await worker.send('PATCH', `/volumes/${dropVolumeId(name)}`, { rules });
      expect(patched.status).toBe(200);
    }
    skew += SETTLE_MS;
    await walk();
    return worker.finishedJob(dropVolumeId(name), 1);
  }

  beforeAll(async () => {
    worker = await startWorker({ dropDir: true, sources: [], dropNow: () => Date.now() + skew });
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it('is released like any card, once the finish phase has read it (one call)', async () => {
    const spy = vi.spyOn(worker.devices, 'cardReleased');
    try {
      const job = await importedFolder('phone');

      expect(job).toMatchObject({ status: 'success', files_done: 1 });
      expect(spy.mock.calls).toEqual([[dropVolumeId('phone'), job.id]]);
    } finally {
      spy.mockRestore();
      await rm(path.join(worker.dropDir!, 'phone'), { recursive: true, force: true, maxRetries: 5 });
    }
  }, 30_000);

  it('does not fail the job when the folder is pulled right after the release, under a delete rule: the step finds nothing to take', async () => {
    const release = worker.devices.cardReleased.bind(worker.devices);
    const spy = vi.spyOn(worker.devices, 'cardReleased').mockImplementation((volumeId, jobId) => {
      release(volumeId, jobId);
      // The folder goes the moment the job lets go of it, before the job ends and its After import step runs.
      rmSync(path.join(worker.dropDir!, 'pulled'), { recursive: true, force: true });
    });
    try {
      const job = await importedFolder('pulled', { after_import: 'delete' });

      expect(job).toMatchObject({ status: 'success', files_done: 1 });
      expect(spy.mock.calls).toEqual([[dropVolumeId('pulled'), job.id]]);
      // Whichever came first, the poll that saw the folder go or the step that found it gone, nothing was taken and nothing failed.
      await walk();
      expect((await worker.state()).devices.some((d) => d.id === dropVolumeId('pulled'))).toBe(false);
      const lines = worker.db.select().from(jobLog).where(eq(jobLog.job_id, job.id)).all().map((l) => `${l.level}: ${l.line}`);
      expect(lines.filter((line) => line.startsWith('error:'))).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  }, 30_000);
});
