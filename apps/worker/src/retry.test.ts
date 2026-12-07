import { statSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { exportResults, importedFileExporters, importedFiles, jobFiles, jobs, migrateDb, openDb, volumes } from '@aim/core/db';
import type { Db, JobRow } from '@aim/core/db';
import type { StateSnapshot } from '@aim/core/events';
import { READ_ERROR_PREFIX } from '@aim/core/plugins';
import type { EarlierResult, ExporterType, FileResult, MediaFile, Source, SourceFile, SourceSession } from '@aim/core/plugins';
import { defaultSettings } from '@aim/core/settings';
import { uploadVolumeId } from '@aim/core/upload';
import { writeTinyJpeg } from '../../../test/helpers/media.ts';
import { startWorker } from '../test/harness.ts';
import { declared } from '../test/helpers/entries.ts';
import type { TestWorker } from '../test/harness.ts';
import { ConflictError, NotFoundError } from './errors.ts';
import { folderExporter } from './exporters/folder.ts';
import { hashFile } from './hash.ts';
import type { FolderConfigSchema } from './exporters/folder.ts';
import type { RetryPlan } from './importer/state.ts';
import { planRetry, requestRetry } from './retry.ts';

const DCIM = 'DCIM/100MSDCF';
const NAMES = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.JPG', 'DSC00004.JPG', 'DSC00005.JPG'];
const relpathOf = (name: string): string => `${DCIM}/${name}`;
/** The serial the 'body' card's files carry. */
const BODY_SERIAL = '4242';
/** The files the backup instance fails on a first import. */
const FAILING = [relpathOf('DSC00002.JPG'), relpathOf('DSC00004.JPG')];

interface ExportCall {
  jobId: number;
  files: string[];
}

async function writeCard(cardDir: string, more: Record<string, string> = {}): Promise<void> {
  const dir = path.join(cardDir, ...DCIM.split('/'));
  await mkdir(dir, { recursive: true });
  for (const [i, name] of NAMES.entries()) {
    await writeTinyJpeg(path.join(dir, name), {
      DateTimeOriginal: `2026:10:23 14:30:0${i + 1}`,
      Make: 'SONY',
      Model: 'ILCE-7M4',
      ...more,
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
  const failing = { nas: new Set<string>(), backup: new Set<string>(), probe: new Set<string>(), misread: new Set<string>() };
  /** What the probe instance's `earlierResults` answered, per job and file. */
  const probed: Array<{ jobId: number; relpath: string; earlier: readonly EarlierResult[] }> = [];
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

  /** An instance like the manifest: it reads `earlierResults` for each file (before its result), and fails the relpaths in `failing.probe`. */
  const probe: ExporterType = {
    pluginKind: 'exporter',
    typeId: 'stub-probe',
    displayName: 'Stub probe',
    config: z.object({}),
    create: () => ({
      validate: async () => [],
      export: async function* (files: MediaFile[], ctx) {
        for (const file of files) {
          probed.push({ jobId: ctx.jobId, relpath: file.relpath, earlier: ctx.earlierResults(file) });
          yield failing.probe.has(file.relpath)
            ? { file, status: 'failed', error: 'receiver down' }
            : { file, status: 'done', location: `probe:${file.relpath}` };
        }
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
        // The camera body's serial, which a retried file's dates read brings back (Sprint 16's retry-body ruling).
        await writeCard(path.join(fakeDir, 'body'), { SerialNumber: BODY_SERIAL });
        await cp(path.join(fakeDir, 'body'), path.join(fakeDir, 'bodygone'), { recursive: true, preserveTimestamps: true });
        for (const name of ['mixed', 'make', 'missing', 'gone', 'ignored', 'misread', 'chain', 'chain2', 'chain3', 'holder']) {
          await cp(path.join(fakeDir, 'retry'), path.join(fakeDir, name), { recursive: true, preserveTimestamps: true });
        }
      },
    });
    worker.plugins.register(spyFolder);
    worker.plugins.register(stubBackup);
    worker.plugins.register(probe);
    deps = { db: worker.db, devices: worker.devices, queue: worker.queue };
    // No exporters are configured yet, so every card waits instead of importing itself.
    const waiting = (s: StateSnapshot, card: string) => s.devices.some((d) => d.id === `fake-${card}` && d.state === 'waiting');
    const cards = ['retry', 'mixed', 'make', 'missing', 'gone', 'ignored', 'misread', 'chain', 'chain2', 'chain3', 'body', 'bodygone', 'holder'];
    await worker.waitFor((s) => cards.every((card) => waiting(s, card)), 15_000);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  describe('a job whose backup instance failed 2 of 5 files', { timeout: 15_000 }, () => { // whole-worker imports with a real exiftool under the lane's load (0.5 s measured)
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
          landedResults: [expect.objectContaining({ exporter_id: 'nas', status: 'done' })],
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

  describe("a Retry's exporters see what the chain's earlier jobs landed (final review I-1)", () => {
    const [first, second] = FAILING as [string, string];
    const sees = (jobId: number) => probed.filter((p) => p.jobId === jobId).map((p) => [p.relpath, p.earlier.map((e) => e.exporter_id)]);

    /** Settings for `card`: nas, the backup and the probe in that order, those in `only` (all when unset) enabled. */
    function configureChain(card: string, only?: string[]): void {
      const on = (id: string): boolean => only === undefined || only.includes(id);
      worker.writeSettings({
        version: 1,
        general: { auto_import: false },
        exporters: [
          { id: 'nas', type: 'spy-folder', name: 'NAS', order: 0, enabled: on('nas'), config: { root: path.join(worker.configDir, card) } },
          { id: 'backup', type: 'stub-backup', name: 'Backup', order: 1, enabled: on('backup'), config: {} },
          { id: 'probe', type: 'stub-probe', name: 'Probe', order: 2, enabled: on('probe'), config: {} },
        ],
      });
    }

    /** The first import of `card`: the probe fails the two files, the backup `backupFails` and the nas `nasFails`; the rest land. */
    async function firstImport(card: string, backupFails: string[], nasFails: string[] = []): Promise<JobRow> {
      configureChain(card);
      for (const relpath of FAILING) failing.probe.add(relpath);
      for (const relpath of backupFails) failing.backup.add(relpath);
      for (const relpath of nasFails) failing.nas.add(relpath);
      const id = await worker.queue.enqueue(`fake-${card}`, 'manual');
      await worker.queue.drain();
      failing.probe.clear();
      failing.backup.clear();
      failing.nas.clear();
      return jobOf(worker, id)!;
    }

    /** What the nas reported for `relpath` in `jobId`, as `earlierResults` should answer it. */
    function nasResult(jobId: number, relpath: string): EarlierResult {
      const file = filesOf(worker, jobId).find((f) => f.relpath === relpath);
      const row = resultsOf(worker, jobId).find((r) => r.file_rowid === file?.id && r.exporter_id === 'nas')!;
      return { exporter_id: 'nas', status: 'done', location: row.location!, verified: row.verified !== 0 };
    }

    it("gives a Retry's only instance the Folder's location from the original job, verified", async () => {
      const original = await firstImport('chain', []);
      expect(original).toMatchObject({ status: 'partial', files_partial: 2 });
      probed.length = 0;
      const retry = await retried(original.id);
      expect(retry).toMatchObject({ status: 'success', exporters: JSON.stringify(['probe']) });

      const answers = probed.filter((p) => p.jobId === retry.id);
      expect(answers.map((p) => p.relpath)).toEqual([first, second]);
      for (const { relpath, earlier } of answers) {
        const expected = nasResult(original.id, relpath);
        expect(expected.verified).toBe(true);
        expect(earlier).toEqual([expected, { exporter_id: 'backup', status: 'done', location: `backup:${relpath}` }]);
      }
    });

    it("carries a retry of a retry's results from both jobs once each, oldest job first", async () => {
      const original = await firstImport('chain2', FAILING);
      // The first Retry lands the backup; the probe, retried with it, fails again.
      for (const relpath of FAILING) failing.probe.add(relpath);
      probed.length = 0;
      const retry = await retried(original.id).finally(() => failing.probe.clear());
      expect(retry).toMatchObject({ status: 'partial', exporters: JSON.stringify(['backup', 'probe']) });
      // In the first Retry the backup ran just before the probe: the original's nas result, then its own job's backup.
      expect(sees(retry.id)).toEqual([[first, ['nas', 'backup']], [second, ['nas', 'backup']]]);

      probed.length = 0;
      const again = await retried(retry.id);
      expect(again).toMatchObject({ status: 'success', exporters: JSON.stringify(['probe']) });
      const answers = probed.filter((p) => p.jobId === again.id);
      expect(answers.map((p) => p.relpath)).toEqual([first, second]);
      for (const { relpath, earlier } of answers) {
        expect(earlier).toEqual([nasResult(original.id, relpath), { exporter_id: 'backup', status: 'done', location: `backup:${relpath}` }]);
      }
    });

    it('answers nothing for a file no instance landed', async () => {
      const original = await firstImport('chain3', FAILING, FAILING);
      expect(original).toMatchObject({ files_total: 5 });
      // Only the probe is still enabled: the nas and the backup, which failed these files, are not retried.
      configureChain('chain3', ['probe']);
      probed.length = 0;
      const retry = await retried(original.id);
      expect(retry).toMatchObject({ exporters: JSON.stringify(['probe']) });
      expect(probed.filter((p) => p.jobId === retry.id).map((p) => [p.relpath, p.earlier])).toEqual([[first, []], [second, []]]);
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

  describe("the camera body a Retry indexes for the members of a merged group (Sprint 16's retry-body ruling)", () => {
    const [head, kept, gone] = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.JPG'].map(relpathOf) as [string, string, string];

    /**
     * What a merge with "Keep original" off leaves behind when the merged file failed at `nas`: the first file `failed` with its
     * result, the other files settled `skipped` / `merged` with the first file's relpath and a checksum, no body (a job row has none).
     */
    async function seedMergedGroup(card: string): Promise<number> {
      const stat = (relpath: string) => {
        const info = statSync(onCard(worker, card, relpath));
        return { size: info.size, mtime: Math.round(info.mtimeMs) };
      };
      const job = worker.db.insert(jobs).values({ volume_id: `fake-${card}`, trigger: 'manual', status: 'partial', exporters: JSON.stringify(['nas']) }).returning({ id: jobs.id }).get();
      const row = worker.db.insert(jobFiles).values({ job_id: job.id, relpath: head, ...stat(head), status: 'failed' }).returning({ id: jobFiles.id }).get();
      worker.db.insert(exportResults).values({ job_id: job.id, file_rowid: row.id, exporter_id: 'nas', status: 'failed', error: 'nas offline' }).run();
      for (const relpath of [kept, gone]) {
        // The checksum the merge's first import recorded for the member: the retried copy verifies against it.
        const { xxh128 } = await hashFile(onCard(worker, card, relpath));
        worker.db
          .insert(jobFiles)
          .values({ job_id: job.id, relpath, ...stat(relpath), status: 'skipped', reason: 'merged', error: 'DCIM/100MSDCF/DSC00001.hdr.jpg (hdr)', merged_head: head, checksum: xxh128 })
          .run();
      }
      return job.id;
    }

    it('are indexed with the body the card still holds: the retried member is read again like any retried file', async () => {
      configure('body');
      const original = await seedMergedGroup('body');
      const job = await retried(original);
      expect(job).toMatchObject({ status: 'success', files_total: 3, files_done: 3 });
      expect(filesOf(worker, job.id).map((r) => [r.relpath, r.status])).toEqual([[head, 'imported'], [kept, 'imported'], [gone, 'imported']]);
      expect(dedupeOf(worker, 'fake-body').map((r) => [r.relpath, r.body])).toEqual([[head, BODY_SERIAL], [kept, BODY_SERIAL], [gone, BODY_SERIAL]]);
      // The member's checksum is the one its merged row held (the copy verifies against it).
      const carried = filesOf(worker, original).filter((r) => r.reason === 'merged').map((r) => r.checksum);
      expect(filesOf(worker, job.id).map((r) => r.checksum).slice(1)).toEqual(carried);
    });

    it('are recorded as held by an instance that holds the first file only by its record, as by one that landed it in the chain (R232)', async () => {
      configure('holder');
      const original = await seedMergedGroup('holder');
      const first = filesOf(worker, original).find((r) => r.relpath === head)!;
      // `vault` copied the merged first file in an earlier import: it has the record, and this chain holds no result of it.
      worker.db.insert(importedFileExporters).values({ volume_id: 'fake-holder', relpath: head, size: first.size ?? 0, mtime: first.mtime ?? 0, exporter_id: 'vault' }).run();

      const job = await retried(original);

      expect(job).toMatchObject({ status: 'success', files_total: 3 });
      const holders = worker.db.select().from(importedFileExporters).where(eq(importedFileExporters.volume_id, 'fake-holder')).all();
      // The members were merged into the file `vault` holds, so it holds them too (GC7): the next import does not offer them to it.
      expect(holders.filter((r) => r.exporter_id === 'vault').map((r) => r.relpath).sort((a, b) => a.localeCompare(b))).toEqual([head, kept, gone]);
    });

    it('are not indexed at all when the card no longer holds them: nothing is left to read a body from', async () => {
      configure('bodygone');
      const original = await seedMergedGroup('bodygone');
      await rm(onCard(worker, 'bodygone', gone));
      const job = await retried(original);
      expect(job).toMatchObject({ status: 'partial', files_total: 3, files_done: 2, files_failed: 1 });
      expect(filesOf(worker, job.id).find((r) => r.relpath === gone)).toMatchObject({ status: 'failed', error: 'missing from card' });
      expect(dedupeOf(worker, 'fake-bodygone').map((r) => [r.relpath, r.body])).toEqual([[head, BODY_SERIAL], [kept, BODY_SERIAL]]);
    });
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
        variant: '',
        destination: null,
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

describe("a retry chain's landed results (R636)", () => {
  const FILE = { relpath: 'D/IMG_0001.JPG', size: 5, mtime: 7 };

  /**
   * A chain of three jobs for one file, planned from the last: the first job's nas result and webhook result, a retry that the
   * webhook answers again with the same location and the backup lands, and a last job whose probe failed (the one retried now).
   */
  function planChain(): { landed: RetryPlan['files'][number]['landedResults']; queries: number } {
    const db = openDb(':memory:');
    try {
      migrateDb(db);
      db.insert(volumes).values({ id: 'v1' }).run();
      const rowIn = (jobId: number) => db.insert(jobFiles).values({ job_id: jobId, ...FILE, status: 'failed' }).returning({ id: jobFiles.id }).get().id;
      const resultIn = (jobId: number, file: number, exporter_id: string, status: string, location: string | null) =>
        db.insert(exportResults).values({ job_id: jobId, file_rowid: file, exporter_id, status, location, verified: status === 'done' ? 1 : null }).run();
      const first = db.insert(jobs).values({ volume_id: 'v1', status: 'partial' }).returning({ id: jobs.id }).get().id;
      const a = rowIn(first);
      resultIn(first, a, 'nas', 'done', '/nas/IMG_0001.JPG');
      resultIn(first, a, 'hook', 'done', 'https://hook.example/jobs');
      resultIn(first, a, 'backup', 'failed', null);
      const second = db.insert(jobs).values({ volume_id: 'v1', status: 'partial', retry_of: first }).returning({ id: jobs.id }).get().id;
      const b = rowIn(second);
      resultIn(second, b, 'hook', 'skipped', 'https://hook.example/jobs');
      resultIn(second, b, 'backup', 'done', 'backup:IMG_0001.JPG');
      resultIn(second, b, 'probe', 'failed', null);
      const third = db.insert(jobs).values({ volume_id: 'v1', status: 'partial', retry_of: second }).returning({ id: jobs.id }).get().id;
      const c = rowIn(third);
      resultIn(third, c, 'probe', 'failed', null);
      const prepared: string[] = [];
      const prepare = db.sqlite.prepare.bind(db.sqlite) as (sql: string) => unknown;
      vi.spyOn(db.sqlite, 'prepare').mockImplementation(((sql: string) => {
        prepared.push(sql);
        return prepare(sql);
      }) as typeof db.sqlite.prepare);
      const [planned] = planRetry(db, third, defaultSettings()).files;
      // The query that joins the results to their file rows is the chain's landed rows.
      return { landed: planned!.landedResults, queries: prepared.filter((sql) => /from "export_results" inner join "job_files"/.test(sql)).length };
    } finally {
      db.sqlite.close();
    }
  }

  it('lists a result once when the chain holds it twice: one exporter at one location, in the place of the first', () => {
    const { landed } = planChain();
    expect(landed.map((r) => [r.exporter_id, r.status, r.location])).toEqual([
      ['nas', 'done', '/nas/IMG_0001.JPG'],
      ['hook', 'done', 'https://hook.example/jobs'],
      ['backup', 'done', 'backup:IMG_0001.JPG'],
    ]);
  });

  it('reads the chain’s results with one query, not one for the instances and another for the results', () => {
    expect(planChain().queries).toBe(1);
  });
});

describe('the members a retry plans for a merged first row (O10)', () => {
  interface Member {
    relpath: string;
    /** The merged file as the row names it, named as the shipped mergers name theirs (`IMG_1.hdr.jpg`). */
    into: string;
    /** The relpath of the group's first file the row records; null for a row from before migration 0011. */
    head: string | null;
    /** The checksum its row holds, when it has one. */
    checksum?: string;
  }

  /** A row the job failed: a relpath alone is 1 byte at mtime 1; a triple is its relpath, size and mtime. */
  type Failed = string | [string, number, number];

  interface Planned {
    files: RetryPlan['files'];
    /** The id of the member row (or the failed row) a relpath was inserted as. */
    rowId: (relpath: string) => number;
  }

  /** The rows a Retry job keeps from the first job, as that job's own (not merged) rows: each failed again or landed at `nas`. */
  function insertLater(db: Db, retryId: number, later: Failed[], laterLanded: string[], ids: Map<string, number>): void {
    for (const entry of later) {
      const [relpath, size, mtime] = typeof entry === 'string' ? [entry, 1, 1] : entry;
      const failedAgain = !laterLanded.includes(relpath);
      const row = db.insert(jobFiles).values({ job_id: retryId, relpath, size, mtime, status: failedAgain ? 'failed' : 'imported' }).returning({ id: jobFiles.id }).get();
      ids.set(`retry:${relpath}`, row.id);
      db.insert(exportResults).values({ job_id: retryId, file_rowid: row.id, exporter_id: 'nas', status: failedAgain ? 'failed' : 'done', error: failedAgain ? 'y' : null }).run();
    }
  }

  /** One failed row (failed at `nas`), and, when `landed`, the `cloud` instance's `done` for it. */
  function insertFailed(db: Db, jobId: number, entry: Failed, landed: boolean, ids: Map<string, number>): void {
    const [relpath, size, mtime] = typeof entry === 'string' ? [entry, 1, 1] : entry;
    const row = db.insert(jobFiles).values({ job_id: jobId, relpath, size, mtime, status: 'failed' }).returning({ id: jobFiles.id }).get();
    ids.set(relpath, row.id);
    db.insert(exportResults).values({ job_id: jobId, file_rowid: row.id, exporter_id: 'nas', status: 'failed', error: 'x' }).run();
    if (landed) {
      db.insert(exportResults).values({ job_id: jobId, file_rowid: row.id, exporter_id: 'cloud', status: 'done', location: 'merged:/cloud/x' }).run();
    }
  }

  /**
   * A job whose failed rows are `failed` (each failed at the `nas` instance, plus a `landed` one that did `landed` for the first
   * failed row) and whose merged rows are `members`, planned against the database alone.
   */
  function planFor(failed: Failed[], members: Member[], options: { landed?: boolean; later?: Failed[]; laterLanded?: string[] } = {}): Planned {
    const db = openDb(':memory:');
    try {
      migrateDb(db);
      db.insert(volumes).values({ id: 'v1' }).run();
      const ids = new Map<string, number>();
      const job = db.insert(jobs).values({ volume_id: 'v1', status: 'partial' }).returning({ id: jobs.id }).get();
      for (const [i, entry] of failed.entries()) insertFailed(db, job.id, entry, options.landed === true && i === 0, ids);
      for (const { relpath, into, head, checksum } of members) {
        const row = db
          .insert(jobFiles)
          .values({ job_id: job.id, relpath, size: 2, mtime: 3, status: 'skipped', reason: 'merged', error: into, merged_head: head, checksum })
          .returning({ id: jobFiles.id })
          .get();
        ids.set(relpath, row.id);
      }
      let target = job.id;
      if (options.later !== undefined) {
        // A retry of the job: the rows it kept, as that job's own (not merged) rows.
        const retry = db.insert(jobs).values({ volume_id: 'v1', status: 'partial', retry_of: job.id }).returning({ id: jobs.id }).get();
        insertLater(db, retry.id, options.later, options.laterLanded ?? [], ids);
        target = retry.id;
      }
      return { files: planRetry(db, target, defaultSettings()).files, rowId: (relpath) => ids.get(relpath)! };
    } finally {
      db.sqlite.close();
    }
  }

  /** A plan as [relpath, members, memberOf]. */
  const shape = (files: RetryPlan['files']): Array<[string, number | undefined, string | undefined]> => files.map((f) => [f.relpath, f.members, f.memberOf]);

  const hdr = (relpath: string, head: string | null): Member => ({ relpath, into: 'D/IMG_0001.hdr.jpg (hdr)', head });

  it('plans the members right after the JPEG first file, not after the RAW of the same stem that failed too', () => {
    const { files } = planFor(['D/IMG_0001.ARW', 'D/IMG_0001.JPG'], [hdr('D/IMG_0002.JPG', 'D/IMG_0001.JPG'), hdr('D/IMG_0003.JPG', 'D/IMG_0001.JPG')]);
    expect(shape(files)).toEqual([
      ['D/IMG_0001.ARW', undefined, undefined],
      ['D/IMG_0001.JPG', 2, undefined],
      ['D/IMG_0002.JPG', undefined, 'D/IMG_0001.JPG'],
      ['D/IMG_0003.JPG', undefined, 'D/IMG_0001.JPG'],
    ]);
  });

  it('plans them after a RAW first file, not after the JPEG that shares its stem', () => {
    const { files } = planFor(['D/IMG_0001.ARW', 'D/IMG_0001.JPG'], [hdr('D/IMG_0002.ARW', 'D/IMG_0001.ARW'), hdr('D/IMG_0003.ARW', 'D/IMG_0001.ARW')]);
    expect(shape(files)).toEqual([
      ['D/IMG_0001.ARW', 2, undefined],
      ['D/IMG_0002.ARW', undefined, 'D/IMG_0001.ARW'],
      ['D/IMG_0003.ARW', undefined, 'D/IMG_0001.ARW'],
      ['D/IMG_0001.JPG', undefined, undefined],
    ]);
  });

  it('plans a member as a file of its own: its row, its size and mtime, the first file’s instances, nothing landed', () => {
    const planned = planFor(['D/IMG_0001.JPG'], [{ ...hdr('D/IMG_0002.JPG', 'D/IMG_0001.JPG'), checksum: 'abc123' }], { landed: true });
    const [head, member] = planned.files;
    expect(head).toMatchObject({ fileRowId: planned.rowId('D/IMG_0001.JPG'), size: 1, mtime: 1, instances: ['nas'], landed: ['cloud'] });
    expect(head!.landedResults.map((r) => [r.exporter_id, r.status])).toEqual([['cloud', 'done']]);
    // `fileRowId` is the member's own row, so the retry's row carries that row's checksum.
    expect(member).toEqual({
      fileRowId: planned.rowId('D/IMG_0002.JPG'),
      relpath: 'D/IMG_0002.JPG',
      size: 2,
      mtime: 3,
      instances: ['nas'],
      landed: [],
      landedResults: [],
      memberOf: 'D/IMG_0001.JPG',
    });
    expect(member!.instances).not.toBe(head!.instances);
  });

  it('plans the members of every merge one first file carried, once each', () => {
    const members = [
      hdr('D/IMG_0002.JPG', 'D/IMG_0001.JPG'),
      { relpath: 'D/IMG_0002.JPG', into: 'D/IMG_0001.panorama.jpg (panorama)', head: 'D/IMG_0001.JPG' },
      { relpath: 'D/IMG_0003.JPG', into: 'D/IMG_0001.panorama.jpg (panorama)', head: 'D/IMG_0001.JPG' },
    ];
    expect(shape(planFor(['D/IMG_0001.JPG'], members).files)).toEqual([
      ['D/IMG_0001.JPG', 2, undefined],
      ['D/IMG_0002.JPG', undefined, 'D/IMG_0001.JPG'],
      ['D/IMG_0003.JPG', undefined, 'D/IMG_0001.JPG'],
    ]);
  });

  it('finds no member for a row from before migration 0011: the first file is retried alone', () => {
    expect(shape(planFor(['D/IMG_0001.JPG'], [hdr('D/IMG_0002.JPG', null)]).files)).toEqual([['D/IMG_0001.JPG', undefined, undefined]]);
  });

  it('does not plan a member twice when its own row is retryable: it stays the ordinary retried file, a member of the group', () => {
    // The member's original was exported too and failed: its row has the member's size and mtime.
    const { files } = planFor(['D/IMG_0001.JPG', ['D/IMG_0002.JPG', 2, 3]], [hdr('D/IMG_0002.JPG', 'D/IMG_0001.JPG'), hdr('D/IMG_0003.JPG', 'D/IMG_0001.JPG')]);
    expect(shape(files)).toEqual([
      ['D/IMG_0001.JPG', 2, undefined],
      ['D/IMG_0003.JPG', undefined, 'D/IMG_0001.JPG'],
      ['D/IMG_0002.JPG', undefined, 'D/IMG_0001.JPG'],
    ]);
  });

  const pair = [hdr('D/IMG_0002.JPG', 'D/IMG_0001.JPG'), hdr('D/IMG_0003.JPG', 'D/IMG_0001.JPG')];

  it('in a retry of a retry, flags the member the first retry failed and leaves the one it landed', () => {
    // The first retry exported the first file (failed again) and both members, of which IMG_0002 landed and IMG_0003 failed.
    const { files } = planFor(['D/IMG_0001.JPG'], pair, {
      later: ['D/IMG_0001.JPG', ['D/IMG_0002.JPG', 2, 3], ['D/IMG_0003.JPG', 2, 3]],
      laterLanded: ['D/IMG_0002.JPG'],
    });
    expect(shape(files)).toEqual([
      ['D/IMG_0001.JPG', 1, undefined],
      ['D/IMG_0003.JPG', undefined, 'D/IMG_0001.JPG'],
    ]);
  });

  it('in a retry of a retry, plans a member again when the first retry left no row for it', () => {
    // The first retry ran for no instance of the members' (a card with fewer instances): only the first file got a row.
    const { files } = planFor(['D/IMG_0001.JPG'], pair, { later: ['D/IMG_0001.JPG'] });
    expect(shape(files)).toEqual([
      ['D/IMG_0001.JPG', 2, undefined],
      ['D/IMG_0002.JPG', undefined, 'D/IMG_0001.JPG'],
      ['D/IMG_0003.JPG', undefined, 'D/IMG_0001.JPG'],
    ]);
  });

  it('still marks a first file whose members all landed in the first retry: it is no group to form again (M-1)', () => {
    const { files } = planFor(['D/IMG_0001.JPG'], pair, {
      later: ['D/IMG_0001.JPG', ['D/IMG_0002.JPG', 2, 3], ['D/IMG_0003.JPG', 2, 3]],
      laterLanded: ['D/IMG_0002.JPG', 'D/IMG_0003.JPG'],
    });
    expect(shape(files)).toEqual([['D/IMG_0001.JPG', 0, undefined]]);
  });

  it('still marks the members that failed in the first retry when the first file landed there (M-1)', () => {
    const { files } = planFor(['D/IMG_0001.JPG'], pair, {
      later: ['D/IMG_0001.JPG', ['D/IMG_0002.JPG', 2, 3], ['D/IMG_0003.JPG', 2, 3]],
      laterLanded: ['D/IMG_0001.JPG'],
    });
    expect(shape(files)).toEqual([
      ['D/IMG_0002.JPG', undefined, 'D/IMG_0001.JPG'],
      ['D/IMG_0003.JPG', undefined, 'D/IMG_0001.JPG'],
    ]);
  });
});
