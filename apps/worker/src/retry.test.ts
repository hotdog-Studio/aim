import { copyFile, cp, mkdir, mkdtemp, readFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { exportResults, importedFiles, jobFiles, jobs, migrateDb, openDb, volumes } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { StateSnapshot } from '@aim/core/events';
import { READ_ERROR_PREFIX } from '@aim/core/plugins';
import type { ExporterType, FileResult, MediaFile, Source, SourceFile, SourceSession } from '@aim/core/plugins';
import { defaultSettings } from '@aim/core/settings';
import { uploadVolumeId } from '@aim/core/upload';
import { writeTinyJpeg } from '../../../test/helpers/media.ts';
import { startWorker } from '../test/harness.ts';
import { declared } from '../test/helpers/entries.ts';
import type { TestWorker } from '../test/harness.ts';
import { ConflictError, NotFoundError } from './errors.ts';
import { folderExporter } from './exporters/folder.ts';
import type { FolderConfigSchema } from './exporters/folder.ts';
import { planRetry, requestRetry } from './retry.ts';

const DCIM = 'DCIM/100MSDCF';
const NAMES = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.JPG', 'DSC00004.JPG', 'DSC00005.JPG'];
const relpathOf = (name: string): string => `${DCIM}/${name}`;
/** The files the backup instance fails on a first import. */
const FAILING = [relpathOf('DSC00002.JPG'), relpathOf('DSC00004.JPG')];

interface ExportCall {
  jobId: number;
  files: string[];
}

async function writeCard(cardDir: string): Promise<void> {
  const dir = path.join(cardDir, ...DCIM.split('/'));
  await mkdir(dir, { recursive: true });
  for (const [i, name] of NAMES.entries()) {
    await writeTinyJpeg(path.join(dir, name), {
      DateTimeOriginal: `2026:10:23 14:30:0${i + 1}`,
      Make: 'SONY',
      Model: 'ILCE-7M4',
    });
  }
}

/** A worker-side path on the fake card `card`. */
const onCard = (worker: TestWorker, card: string, relpath: string): string =>
  path.join(worker.fakeDir, card, ...relpath.split('/'));

const jobOf = (worker: TestWorker, jobId: number): JobRow | undefined =>
  worker.db.select().from(jobs).where(eq(jobs.id, jobId)).get();
const filesOf = (worker: TestWorker, jobId: number) =>
  worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all();
const resultsOf = (worker: TestWorker, jobId: number) =>
  worker.db.select().from(exportResults).where(eq(exportResults.job_id, jobId)).all();
const dedupeOf = (worker: TestWorker, volumeId: string) =>
  worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, volumeId)).all();

/** A job's own rows, serialised, so a later read can be compared byte for byte. */
function snapshotOf(worker: TestWorker, jobId: number): string {
  return JSON.stringify({ job: jobOf(worker, jobId), files: filesOf(worker, jobId), results: resultsOf(worker, jobId) });
}

/** What `p` rejects with, so a test can check both the class and the message. */
function rejectionOf(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => e,
  );
}

describe('retry failed files', () => {
  let worker: TestWorker;
  let deps: Parameters<typeof requestRetry>[0];
  /** Relpaths each instance fails while set; cleared after each first import. `misread`: backup's card read errors. */
  const failing = { nas: new Set<string>(), backup: new Set<string>(), misread: new Set<string>() };
  const nasCalls: ExportCall[] = [];
  const backupCalls: ExportCall[] = [];

  /** The folder exporter, recording each `export()` call and failing the relpaths in `failing.nas`. */
  const spyFolder: ExporterType<typeof FolderConfigSchema> = {
    ...folderExporter,
    typeId: 'spy-folder',
    create: (id, config) => {
      const inner = folderExporter.create(id, config);
      return {
        ...inner,
        export: async function* (files, ctx) {
          nasCalls.push({ jobId: ctx.jobId, files: files.map((f) => f.relpath) });
          for (const file of files.filter((f) => failing.nas.has(f.relpath))) {
            yield { file, status: 'failed', error: 'nas offline' };
          }
          yield* inner.export(files.filter((f) => !failing.nas.has(f.relpath)), ctx);
        },
      };
    },
  };

  /** What the backup reports for `file`: a failure for the relpaths in `failing`, else done. */
  function backupResult(file: MediaFile): FileResult {
    if (failing.misread.has(file.relpath)) return { file, status: 'failed', error: `${READ_ERROR_PREFIX}EIO` };
    if (failing.backup.has(file.relpath)) return { file, status: 'failed', error: 'backup disk full' };
    return { file, status: 'done', location: `backup:${file.relpath}` };
  }

  /** A backup that fails the relpaths in `failing.backup` (and `failing.misread`) and does every other file. */
  const stubBackup: ExporterType = {
    pluginKind: 'exporter',
    typeId: 'stub-backup',
    displayName: 'Stub backup',
    config: z.object({}),
    create: () => ({
      validate: async () => [],
      export: async function* (files: MediaFile[], ctx) {
        backupCalls.push({ jobId: ctx.jobId, files: files.map((f) => f.relpath) });
        for (const file of files) yield backupResult(file);
      },
    }),
  };

  /** `nas` files into `<configDir>/<card>`, with `layout` on top of the folder defaults. */
  function configure(card: string, layout: Record<string, unknown> = {}): void {
    const nas = { root: path.join(worker.configDir, card), ...layout };
    worker.writeSettings({
      version: 1,
      // Jobs are started by hand; with auto_import on, the reload would start the waiting cards (R33).
      general: { auto_import: false },
      exporters: [
        { id: 'nas', type: 'spy-folder', name: 'NAS', order: 0, enabled: true, config: nas },
        { id: 'backup', type: 'stub-backup', name: 'Backup', order: 1, enabled: true, config: {} },
      ],
    });
  }

  /** A first import of `card` in which each instance fails the relpaths given for it. */
  async function failedImport(
    card: string,
    fail: { nas?: string[]; backup?: string[] } = {},
    layout: Record<string, unknown> = {},
  ): Promise<JobRow> {
    configure(card, layout);
    for (const relpath of fail.nas ?? []) failing.nas.add(relpath);
    for (const relpath of fail.backup ?? FAILING) failing.backup.add(relpath);
    const id = await worker.queue.enqueue(`fake-${card}`, 'manual');
    await worker.queue.drain();
    failing.nas.clear();
    failing.backup.clear();
    return jobOf(worker, id)!;
  }

  async function retried(jobId: number): Promise<JobRow> {
    nasCalls.length = 0;
    backupCalls.length = 0;
    const id = await requestRetry(deps, jobId);
    await worker.queue.drain();
    return jobOf(worker, id)!;
  }

  beforeAll(async () => {
    worker = await startWorker({
      prepare: async (fakeDir) => {
        await writeCard(path.join(fakeDir, 'retry'));
        for (const name of ['mixed', 'make', 'missing', 'gone', 'ignored', 'misread']) {
          await cp(path.join(fakeDir, 'retry'), path.join(fakeDir, name), { recursive: true, preserveTimestamps: true });
        }
      },
    });
    worker.plugins.register(spyFolder);
    worker.plugins.register(stubBackup);
    deps = { db: worker.db, devices: worker.devices, queue: worker.queue };
    // No exporters are configured yet, so every card waits instead of importing itself.
    const waiting = (s: StateSnapshot, card: string) => s.devices.some((d) => d.id === `fake-${card}` && d.state === 'waiting');
    const cards = ['retry', 'mixed', 'make', 'missing', 'gone', 'ignored', 'misread'];
    await worker.waitFor((s) => cards.every((card) => waiting(s, card)), 15_000);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  describe('a job whose backup instance failed 2 of 5 files', () => {
    let original: JobRow;
    let retry: JobRow;

    it('plans those 2 files against the backup instance only', async () => {
      original = await failedImport('retry');
      expect(original).toMatchObject({ status: 'partial', files_total: 5, files_done: 3, files_partial: 2, files_failed: 0 });

      const rows = new Map(filesOf(worker, original.id).map((r) => [r.relpath, r]));
      expect(planRetry(worker.db, original.id)).toEqual({
        files: FAILING.map((relpath) => ({
          fileRowId: rows.get(relpath)?.id,
          relpath,
          size: rows.get(relpath)?.size,
          mtime: rows.get(relpath)?.mtime,
          instances: ['backup'],
          landed: ['nas'],
        })),
      });
    });

    it('re-runs only the backup instance, with only those files, and indexes them', async () => {
      const before = snapshotOf(worker, original.id);
      nasCalls.length = 0;
      backupCalls.length = 0;
      const id = await requestRetry(deps, original.id);
      // Tracked on the card while queued, so pulling the card cancels it.
      expect(worker.devices.get('fake-retry')?.jobId).toBe(id);
      await worker.queue.drain();
      retry = jobOf(worker, id)!;

      expect(retry).toMatchObject({
        retry_of: original.id,
        trigger: 'manual',
        status: 'success',
        files_total: 2,
        files_done: 2,
        files_partial: 0,
        files_failed: 0,
        exporters: JSON.stringify(['backup']),
      });
      expect(nasCalls).toEqual([]);
      expect(backupCalls).toEqual([{ jobId: id, files: FAILING }]);

      const originals = new Map(filesOf(worker, original.id).map((r) => [r.relpath, r]));
      const rows = filesOf(worker, id);
      expect(rows.map((r) => r.relpath)).toEqual(FAILING);
      for (const row of rows) {
        const from = originals.get(row.relpath);
        expect(from?.checksum).toMatch(/^[0-9a-f]{32}$/);
        expect(row).toMatchObject({
          status: 'imported',
          reason: null,
          error: null,
          size: from?.size,
          mtime: from?.mtime,
          taken_at: from?.taken_at,
          camera: 'ILCE-7M4',
          checksum: from?.checksum,
        });
      }
      expect(resultsOf(worker, id)).toEqual(
        rows.map((r) => expect.objectContaining({ job_id: id, file_rowid: r.id, exporter_id: 'backup', status: 'done' })),
      );

      const index = dedupeOf(worker, 'fake-retry');
      expect(index).toHaveLength(5);
      expect(index.filter((r) => r.job_id === id).map((r) => r.relpath)).toEqual(FAILING);
      expect(snapshotOf(worker, original.id)).toBe(before);
    });

    it('has nothing left to retry once the retry succeeded', async () => {
      expect(planRetry(worker.db, retry.id)).toEqual({ files: [] });
      const e = await rejectionOf(requestRetry(deps, retry.id));
      expect(e).toBeInstanceOf(ConflictError);
      expect(e).toHaveProperty('message', 'Nothing to retry');
    });
  });

  it('keeps a file another instance landed retryable after a card read error in the retry (R22)', async () => {
    const [misread] = FAILING;
    const original = await failedImport('misread', { backup: [misread] });
    expect(original).toMatchObject({ status: 'partial', files_done: 4, files_partial: 1 });

    // Only the retry's backup run cannot read the file; nas copied it in the original job.
    failing.misread.add(misread);
    const job = await retried(original.id).finally(() => failing.misread.clear());

    expect(job).toMatchObject({ status: 'failed', files_total: 1, files_failed: 1, exporters: JSON.stringify(['backup']) });
    expect(backupCalls).toEqual([{ jobId: job.id, files: [misread] }]);
    expect(filesOf(worker, job.id)).toEqual([
      expect.objectContaining({ relpath: misread, status: 'failed', reason: null, error: `backup: ${READ_ERROR_PREFIX}EIO` }),
    ]);
    expect(planRetry(worker.db, job.id).files.map((f) => [f.relpath, f.instances, f.landed])).toEqual([
      [misread, ['backup'], ['nas']],
    ]);
  });

  it('gives each instance only the files it failed', async () => {
    const nasFailed = relpathOf('DSC00001.JPG');
    const original = await failedImport('mixed', { nas: [nasFailed] });
    expect(original).toMatchObject({ status: 'partial', files_done: 2, files_partial: 3 });
    expect(planRetry(worker.db, original.id).files.map((f) => [f.relpath, f.instances])).toEqual([
      [nasFailed, ['nas']],
      [FAILING[0], ['backup']],
      [FAILING[1], ['backup']],
    ]);

    const job = await retried(original.id);
    expect(job).toMatchObject({ status: 'success', files_total: 3, files_done: 3, exporters: JSON.stringify(['nas', 'backup']) });
    expect(nasCalls).toEqual([{ jobId: job.id, files: [nasFailed] }]);
    expect(backupCalls).toEqual([{ jobId: job.id, files: FAILING }]);
    expect(resultsOf(worker, job.id).map((r) => r.exporter_id)).toEqual(['nas', 'backup', 'backup']);
    expect(dedupeOf(worker, 'fake-mixed')).toHaveLength(5);
  });

  it('reads the dates of a retried file again, so a {make} layout files it where the original job did', async () => {
    const nasFailed = relpathOf('DSC00003.JPG');
    const original = await failedImport('make', { nas: [nasFailed], backup: [] }, { folder_template: '{make}/{YYYY}' });
    expect(original).toMatchObject({ status: 'partial', files_done: 4, files_partial: 1 });
    const landed = resultsOf(worker, original.id).filter((r) => r.exporter_id === 'nas' && r.status === 'done');
    const dirs = [...new Set(landed.map((r) => path.dirname(r.location ?? '')))];
    expect(dirs).toEqual([path.join(worker.configDir, 'make', 'SONY', '2026')]);

    const job = await retried(original.id);
    expect(job).toMatchObject({ status: 'success', files_total: 1, files_done: 1 });
    const [copy] = resultsOf(worker, job.id);
    expect(copy).toMatchObject({ exporter_id: 'nas', status: 'done' });
    expect(path.dirname(copy?.location ?? '')).toBe(dirs[0]);
    const original3 = filesOf(worker, original.id).find((r) => r.relpath === nasFailed);
    expect(filesOf(worker, job.id)).toEqual([
      expect.objectContaining({ status: 'imported', taken_at: original3?.taken_at, camera: 'ILCE-7M4' }),
    ]);
  });

  it('fails a planned file that left the card or changed as missing from card, and keeps it retryable', async () => {
    const changed = relpathOf('DSC00005.JPG');
    const original = await failedImport('missing', { backup: [...FAILING, changed] });
    expect(original).toMatchObject({ status: 'partial', files_partial: 3 });
    const [gone, kept] = FAILING;
    await rm(onCard(worker, 'missing', gone));
    // Same name and size, another mtime: not the file the job saw.
    await utimes(onCard(worker, 'missing', changed), new Date('2026-10-24T08:00:00Z'), new Date('2026-10-24T08:00:00Z'));

    const job = await retried(original.id);
    expect(job).toMatchObject({ status: 'partial', files_total: 3, files_done: 1, files_failed: 2 });
    const rows = new Map(filesOf(worker, job.id).map((r) => [r.relpath, r]));
    for (const relpath of [gone, changed]) {
      expect(rows.get(relpath)).toMatchObject({ status: 'failed', reason: null, error: 'missing from card' });
    }
    expect(rows.get(kept)).toMatchObject({ status: 'imported', error: null });
    expect(nasCalls).toEqual([]);
    expect(backupCalls).toEqual([{ jobId: job.id, files: [kept] }]);
    expect(dedupeOf(worker, 'fake-missing').map((r) => r.relpath)).not.toContain(gone);

    // Each missing file is failed for the instances it was retried against (R29) ...
    const missingResults = resultsOf(worker, job.id).filter((r) => r.status === 'failed');
    expect(missingResults).toEqual(
      [gone, changed].map((relpath) => ({
        job_id: job.id,
        file_rowid: rows.get(relpath)?.id,
        exporter_id: 'backup',
        status: 'failed',
        location: null,
        verified: null,
        error: 'missing from card',
      })),
    );
    // ... so retrying the retry offers them to backup alone, never again to nas.
    expect(planRetry(worker.db, job.id).files.map((f) => [f.relpath, f.instances])).toEqual([
      [gone, ['backup']],
      [changed, ['backup']],
    ]);
  });

  it('refuses to retry when the card is not connected', async () => {
    const original = await failedImport('gone');
    expect(original.status).toBe('partial');
    await rm(path.join(worker.fakeDir, 'gone'), { recursive: true, force: true });
    await worker.devices.tick(); // no need to wait for the next poll
    await worker.waitFor((s) => !s.devices.some((d) => d.id === 'fake-gone'), 15_000);

    const e = await rejectionOf(requestRetry(deps, original.id));
    expect(e).toBeInstanceOf(ConflictError);
    expect(e).toHaveProperty('message', 'Card not connected');
    expect(worker.db.select().from(jobs).where(eq(jobs.retry_of, original.id)).all()).toEqual([]);
  });

  it('refuses to retry a job of a card that is ignored now, as an import of it is refused', async () => {
    const original = await failedImport('ignored');
    expect(original.status).toBe('partial');
    worker.db.update(volumes).set({ ignored: 1 }).where(eq(volumes.id, 'fake-ignored')).run();

    const e = await rejectionOf(requestRetry(deps, original.id));
    expect(e).toBeInstanceOf(ConflictError);
    expect(e).toHaveProperty('message', 'Card is ignored');
    expect(worker.db.select().from(jobs).where(eq(jobs.retry_of, original.id)).all()).toEqual([]);
  });

  it('rejects an unknown job with NotFoundError', async () => {
    await expect(requestRetry(deps, 99_999)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('refuses to retry an upload job: its files come from the browser', async () => {
    const volumeId = uploadVolumeId('e'.repeat(32));
    worker.db.insert(volumes).values({ id: volumeId, model: 'Upload' }).run();
    const original = worker.db
      .insert(jobs)
      .values({ volume_id: volumeId, trigger: 'manual', status: 'partial' })
      .returning({ id: jobs.id })
      .get().id;
    worker.db.insert(jobFiles).values({ job_id: original, relpath: 'IMG_0001.JPG', size: 5, mtime: 0, status: 'failed' }).run();

    const e = await rejectionOf(requestRetry(deps, original));
    expect(e).toBeInstanceOf(ConflictError);
    expect(e).toHaveProperty('message', 'Upload the files again');
    expect(worker.db.select().from(jobs).where(eq(jobs.retry_of, original)).all()).toEqual([]);
  });
});

const SLOTS = ['store_00010001', 'store_00020001'];
const SLOT_RELPATH = 'DCIM/100NIKON/DSC_0001.JPG';

/** A listed file of the two-slot camera: the slot it is on, as a PTP listing's folder names its store. */
interface SlotFile extends SourceFile {
  slot: string;
}

/**
 * A camera whose two card slots hold one relpath (R163): the listing gives both with the same
 * relpath, a size rounded to whole KiB and no mtime, as a PTP camera does, and each downloads
 * from its own slot.
 */
class TwoSlotCamera implements Source {
  kind = 'fake' as const;
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  async poll() {
    return [{ id: 'cam-slots', sourceKind: 'fake' as const, sourceInstance: 'fake', label: 'slots' }];
  }

  async open(): Promise<SourceSession> {
    const { dir } = this;
    return {
      volumeId: 'cam-slots',
      hasCameraFolders: async () => true,
      list: async function* () {
        for (const slot of SLOTS) yield { relpath: SLOT_RELPATH, size: 2048, mtime: 0, slot } as SlotFile;
      },
      materialize: async (f, workDir) => {
        const { slot } = f as SlotFile;
        const local = path.join(workDir, slot, ...f.relpath.split('/'));
        await mkdir(path.dirname(local), { recursive: true });
        await copyFile(path.join(dir, slot, ...f.relpath.split('/')), local);
        return local;
      },
      close: async () => {},
    };
  }
}

describe('retry on a camera whose two slots hold one relpath (R163)', () => {
  let worker: TestWorker;
  let cards: string;
  /** While set, the reader fails every file. */
  let offline = true;
  /** The slot of each file the reader got, told by its bytes. */
  const read: string[] = [];

  /** Fails every file while `offline`, else reports it done and records which slot's bytes it holds. */
  const reader: ExporterType = {
    pluginKind: 'exporter',
    typeId: 'slot-reader',
    displayName: 'Slot reader',
    config: z.object({}),
    create: () => ({
      validate: async () => [],
      export: async function* (files) {
        for (const file of files) {
          if (offline) {
            yield { file, status: 'failed', error: 'reader offline' };
            continue;
          }
          const bytes = await readFile(file.path);
          const own = await Promise.all(SLOTS.map((slot) => readFile(path.join(cards, slot, ...SLOT_RELPATH.split('/')))));
          read.push(SLOTS[own.findIndex((b) => b.equals(bytes))] ?? 'neither');
          yield { file, status: 'done', location: 'read' };
        }
      },
    }),
  };

  beforeAll(async () => {
    cards = await mkdtemp(path.join(tmpdir(), 'aim-slots-'));
    for (const [i, slot] of SLOTS.entries()) {
      const file = path.join(cards, slot, ...SLOT_RELPATH.split('/'));
      await mkdir(path.dirname(file), { recursive: true });
      // Same date, another camera body: other bytes under one relpath.
      await writeTinyJpeg(file, { DateTimeOriginal: '2026:10:23 14:30:01', Model: `Body ${i + 1}` });
    }
    worker = await startWorker({ sources: [new TwoSlotCamera(cards)].map((s) => declared(s)) });
    worker.plugins.register(reader);
    await worker.waitFor((s) => s.devices.some((d) => d.id === 'cam-slots' && d.state === 'waiting'), 15_000);
    worker.writeSettings({
      version: 1,
      general: { auto_import: false, thumbnails: false },
      exporters: [{ id: 'reader', type: 'slot-reader', name: 'Reader', order: 0, enabled: true, config: {} }],
    });
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await rm(cards, { recursive: true, force: true });
  });

  it("retries each slot's copy from its own slot", async () => {
    const id = await worker.queue.enqueue('cam-slots', 'manual');
    await worker.queue.drain();
    expect(jobOf(worker, id)).toMatchObject({ status: 'failed', files_total: 2, files_failed: 2 });
    expect(planRetry(worker.db, id).files.map((f) => f.relpath)).toEqual([SLOT_RELPATH, SLOT_RELPATH]);

    offline = false;
    const retryId = await requestRetry({ db: worker.db, devices: worker.devices, queue: worker.queue }, id);
    await worker.queue.drain();

    expect(jobOf(worker, retryId)).toMatchObject({ status: 'success', files_total: 2, files_done: 2 });
    expect(read).toEqual(SLOTS);
  });
});

describe('the members a retry finds for a merged first row (E-1)', () => {
  interface Member {
    relpath: string;
    /** The merged file as the row names it, named as the shipped mergers name theirs (`IMG_1.hdr.jpg`). */
    into: string;
    /** The relpath of the group's first file the row records; null for a row from before migration 0011. */
    head: string | null;
  }

  /** A job whose failed rows are `failed` and whose merged rows are `members`, planned against the database alone. */
  function planned(failed: string[], members: Member[]): Array<[string, number | undefined, string[] | undefined]> {
    const db = openDb(':memory:');
    try {
      migrateDb(db);
      db.insert(volumes).values({ id: 'v1' }).run();
      const job = db.insert(jobs).values({ volume_id: 'v1', status: 'partial' }).returning({ id: jobs.id }).get();
      for (const relpath of failed) {
        const row = db.insert(jobFiles).values({ job_id: job.id, relpath, size: 1, mtime: 1, status: 'failed' }).returning({ id: jobFiles.id }).get();
        db.insert(exportResults).values({ job_id: job.id, file_rowid: row.id, exporter_id: 'nas', status: 'failed', error: 'x' }).run();
      }
      for (const { relpath, into, head } of members) {
        db.insert(jobFiles).values({ job_id: job.id, relpath, size: 2, mtime: 3, status: 'skipped', reason: 'merged', error: into, merged_head: head }).run();
      }
      return planRetry(db, job.id, defaultSettings()).files.map((f) => [f.relpath, f.merged, f.mergedFiles?.map((m) => m.relpath)]);
    } finally {
      db.sqlite.close();
    }
  }

  const hdr = (relpath: string, head: string | null): Member => ({ relpath, into: 'D/IMG_0001.hdr.jpg (hdr)', head });

  it('gives the group to the JPEG first file, not to the RAW of the same stem that failed too', () => {
    expect(planned(['D/IMG_0001.ARW', 'D/IMG_0001.JPG'], [hdr('D/IMG_0002.JPG', 'D/IMG_0001.JPG'), hdr('D/IMG_0003.JPG', 'D/IMG_0001.JPG')])).toEqual([
      ['D/IMG_0001.ARW', undefined, undefined],
      ['D/IMG_0001.JPG', 2, ['D/IMG_0002.JPG', 'D/IMG_0003.JPG']],
    ]);
  });

  it('gives it to a RAW first file, not to the JPEG that shares its stem', () => {
    expect(planned(['D/IMG_0001.ARW', 'D/IMG_0001.JPG'], [hdr('D/IMG_0002.ARW', 'D/IMG_0001.ARW'), hdr('D/IMG_0003.ARW', 'D/IMG_0001.ARW')])).toEqual([
      ['D/IMG_0001.ARW', 2, ['D/IMG_0002.ARW', 'D/IMG_0003.ARW']],
      ['D/IMG_0001.JPG', undefined, undefined],
    ]);
  });

  it('counts the largest of the merges one first file carried, and finds none for a member row from before migration 0011', () => {
    const members = [
      hdr('D/IMG_0002.JPG', 'D/IMG_0001.JPG'),
      { relpath: 'D/IMG_0002.JPG', into: 'D/IMG_0001.panorama.jpg (panorama)', head: 'D/IMG_0001.JPG' },
      { relpath: 'D/IMG_0003.JPG', into: 'D/IMG_0001.panorama.jpg (panorama)', head: 'D/IMG_0001.JPG' },
    ];
    expect(planned(['D/IMG_0001.JPG'], members)).toEqual([['D/IMG_0001.JPG', 2, ['D/IMG_0002.JPG', 'D/IMG_0003.JPG']]]);
    expect(planned(['D/IMG_0001.JPG'], [hdr('D/IMG_0002.JPG', null)])).toEqual([['D/IMG_0001.JPG', undefined, undefined]]);
  });
});

