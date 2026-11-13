// A file that arrives while a drop folder's job runs is never stored as already seen by the after-import
// step (R703, which amends R699; R721 adds that the folder's newest mtime has not risen): with `move` or
// `delete` the next job imports it, for a folder that settles and for one that keeps receiving files.
import { appendFile, copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { exportResults, importedFiles, jobFiles, jobLog, sidecarCopies, volumes } from '@aim/core/db';
import { dropVolumeId } from '@aim/core/drop';
import type { ExporterType } from '@aim/core/plugins';
import { fixtureCard, stageCard } from '../../../../test/helpers/cards.ts';
import { startWorker } from '../../test/harness.ts';
import type { TestWorker } from '../../test/harness.ts';
import { tree } from '../../test/helpers/tree.ts';
import { DropSource } from './drop.ts';

const SETTLE_MS = 5000;
const RESCAN_MS = 30_000;
const GENERAL = { auto_import: true, poll_interval_s: 1, drop_settle_s: SETTLE_MS / 1000, drop_rescan_s: RESCAN_MS / 1000 };
const REC001 = path.join(fixtureCard('nodcim'), 'REC001.MP4');
const OTHER_VIDEO = path.join(fixtureCard('basic'), 'DCIM', '100MSDCF', 'MOV00004.MP4');
const NEWCOMER_AT = new Date('2026-10-23T12:00:00.000Z');
const DATES = { REC001: new Date('2026-10-23T11:00:00.000Z') };
const NAS_FILES = ['2026/2026-10-23/REC001.MP4', '2026/2026-10-23/REC002.MP4'];

/** The folder exporter, running `hook` (once) as a job's export begins: a file arrives while the job runs. */
function hooked(folder: ExporterType, next: () => (() => Promise<void>) | undefined): ExporterType {
  return {
    ...folder,
    typeId: 'folder-hooked',
    displayName: 'Folder (hooked)',
    supportsTest: false,
    create: (id, config) => {
      const inner = folder.create(id, config);
      return {
        validate: (ctx) => inner.validate(ctx),
        export: async function* (files, ctx) {
          await next()?.();
          yield* inner.export(files, ctx);
        },
      };
    },
  };
}

/** `REC002.MP4`: a second clip, other content than the first, written at `file`; `salt` makes it differ from the same clip written on another card (the same-body duplicate rule). */
async function writeNewcomer(file: string, salt = ''): Promise<void> {
  await copyFile(OTHER_VIDEO, file);
  await appendFile(file, Buffer.concat([Buffer.from([0, 0, 0, 14]), Buffer.from(`freesecond${salt}`)]));
  await utimes(file, NEWCOMER_AT, NEWCOMER_AT);
}

const importedOf = (worker: TestWorker, volumeId: string): string[] =>
  worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, volumeId)).all().map((r) => r.relpath ?? '').sort();

describe.each(['move', 'delete'] as const)('a file that arrives while a settled folder\'s job runs (after_import %s)', (policy) => {
  let worker: TestWorker;
  let dropDir: string;
  let skew = 0;
  let hook: (() => Promise<void>) | undefined;

  async function walk(): Promise<void> {
    await worker.drop!.walkNow();
    await worker.drop!.walkNow();
    await worker.devices.pollNow();
  }

  beforeAll(async () => {
    worker = await startWorker({ dropDir: true, sources: [], dropNow: () => Date.now() + skew });
    dropDir = worker.dropDir!;
    worker.plugins.register(
      hooked(worker.plugins.exporters.get('folder') as ExporterType, () => {
        const run = hook;
        hook = undefined;
        return run;
      }),
    );
    const root = path.join(worker.configDir, 'nas');
    worker.writeSettings({ version: 1, general: GENERAL, exporters: [{ id: 'nas', type: 'folder-hooked', name: 'nas', order: 0, enabled: true, config: { root } }] });
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it('is imported by the next job, not stored as seen', { timeout: 40_000 }, async () => {
    const id = dropVolumeId('late');
    const plug = await stageCard(fixtureCard('nodcim'), path.join(dropDir, 'late'));
    await plug();
    await walk();
    const patched = await worker.send('PATCH', `/volumes/${id}`, { rules: { after_import: policy } });
    expect(patched.status, await patched.clone().text()).toBe(200);
    // The sender adds REC002.MP4 to the folder while the first job exports.
    hook = () => writeNewcomer(path.join(dropDir, 'late', 'REC002.MP4'));
    skew += SETTLE_MS;
    await walk();
    expect(await worker.finishedJob(id, 1)).toMatchObject({ status: 'success', files_done: 1 });

    // The first clip is out of the folder (moved to the done folder or the destination, or deleted); the newcomer is still there.
    const left = await tree(dropDir);
    expect(left).toContain('late/REC002.MP4');
    expect(left).not.toContain('late/REC001.MP4');
    expect(importedOf(worker, id)).toEqual(['REC001.MP4']);

    // The folder reads as changed, settles and is imported again: the newcomer lands, then is moved or deleted in turn.
    skew += SETTLE_MS;
    await walk();
    skew += SETTLE_MS;
    await walk();
    expect(await worker.finishedJob(id, 2)).toMatchObject({ status: 'success', files_done: 1 });
    expect(await tree(path.join(worker.configDir, 'nas'))).toEqual(NAS_FILES);
    expect(importedOf(worker, id)).toEqual(['REC001.MP4', 'REC002.MP4']);
    expect(worker.db.select().from(volumes).where(eq(volumes.id, id)).get()?.source_state).not.toBeNull();
  });
});

describe.each(['move', 'delete'] as const)('a file that arrives while a continuous folder\'s job runs (after_import %s)', (policy) => {
  const INTERVAL_MS = 5000;
  /** The longest a timer may be set for (about 25 days): the walker's own tick never comes within a test. */
  const PARKED_MS = 2 ** 31 - 1;
  let worker: TestWorker;
  let ftp: string;
  let source: DropSource;
  let clock: number;
  let hook: (() => Promise<void>) | undefined;

  async function polls(count: number): Promise<void> {
    if (count === 0) return;
    await source.walkNow();
    clock += INTERVAL_MS;
    await polls(count - 1);
  }

  /** Writes `<ftp>/cam/<name>` dated `at`, as a camera's upload leaves it. */
  async function send(name: string, bytes: Buffer, at: Date): Promise<void> {
    const file = path.join(ftp, 'cam', name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
    await utimes(file, at, at);
  }

  beforeAll(async () => {
    ftp = await mkdtemp(path.join(tmpdir(), 'aim-ftp-after-'));
    clock = Date.now();
    source = new DropSource({
      dir: ftp,
      instance: 'ftp',
      settleMs: () => GENERAL.drop_settle_s * 1000,
      rescanMs: () => GENERAL.drop_rescan_s * 1000,
      continuousMs: INTERVAL_MS,
      // The walker's own timer is parked: this test walks by `walkNow` on its injected clock, and a real tick after `clock += INTERVAL_MS` would count as an extra poll (R501).
      tickMs: () => PARKED_MS,
      afterImport: policy,
      now: () => clock,
      storedState: () => undefined,
      log: () => undefined,
    });
    worker = await startWorker({ sources: [source] });
    // The walker's walk at start has ended (it joins one in flight), so no walk of its own is left to land between two of the test's.
    await source.walkNow();
    worker.plugins.register(
      hooked(worker.plugins.exporters.get('folder') as ExporterType, () => {
        const run = hook;
        hook = undefined;
        return run;
      }),
    );
    const root = path.join(worker.configDir, 'nas');
    worker.writeSettings({ version: 1, general: GENERAL, exporters: [{ id: 'nas', type: 'folder-hooked', name: 'nas', order: 0, enabled: true, config: { root } }] });
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await rm(ftp, { recursive: true, force: true, maxRetries: 5 });
  });

  it('is imported by the next batch, not stored as seen', { timeout: 40_000 }, async () => {
    const id = dropVolumeId('cam');
    await send('REC001.MP4', await readFile(REC001), DATES.REC001);
    // The camera sends REC002.MP4 while the first batch exports, and it has held still for two polls by the time the job ends.
    hook = async () => {
      await send('REC002.MP4', await readFile(OTHER_VIDEO), NEWCOMER_AT);
      await polls(2);
    };
    await polls(1);
    await worker.devices.pollNow();
    await polls(1);
    await worker.devices.pollNow();
    expect(await worker.finishedJob(id, 1)).toMatchObject({ status: 'success', files_done: 1 });
    const left = await tree(ftp);
    expect(left).toContain('cam/REC002.MP4');
    expect(left).not.toContain('cam/REC001.MP4');

    await polls(2);
    await worker.devices.pollNow();
    await polls(1);
    await worker.devices.pollNow();
    expect(await worker.finishedJob(id, 2)).toMatchObject({ status: 'success', files_done: 1 });
    expect(await tree(path.join(worker.configDir, 'nas'))).toEqual(NAS_FILES);
    expect(importedOf(worker, id)).toEqual(['REC001.MP4', 'REC002.MP4']);
  });
});

describe.each(['move', 'delete'] as const)('the step takes the files imported before (after_import %s, R719, R720)', (policy) => {
  let worker: TestWorker;
  let dropDir: string;
  let skew = 0;

  async function walk(): Promise<void> {
    await worker.drop!.walkNow();
    await worker.drop!.walkNow();
    await worker.devices.pollNow();
  }

  /** The folder as it stands settles and is imported (the walker admits it once `settle_s` has passed twice). */
  async function settle(): Promise<void> {
    skew += SETTLE_MS;
    await walk();
    skew += SETTLE_MS;
    await walk();
  }

  /** An imported folder is walked again only after the rescan interval: then a change in it settles and is imported. */
  async function rescanAndSettle(): Promise<void> {
    skew += RESCAN_MS;
    await walk();
    await settle();
  }

  const rowsOf = (jobId: number): Array<{ relpath: string | null; status: string | null; reason: string | null }> =>
    worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all().map((r) => ({ relpath: r.relpath, status: r.status, reason: r.reason }));

  /** `<name>/REC001.MP4` with its `REC001.xmp`, imported by a first job under the default `keep`; then the card's rule becomes the policy. */
  async function importedThenSwitched(name: string, extra = 0): Promise<string> {
    const id = dropVolumeId(name);
    const plug = await stageCard(fixtureCard('nodcim'), path.join(dropDir, name), async (dir) => {
      await writeFile(path.join(dir, 'REC001.xmp'), '<x:xmpmeta/>');
      // Other bytes than the first card's clip, or the duplicate rule (same body) skips this card's first import.
      if (extra > 0) await appendFile(path.join(dir, 'REC001.MP4'), Buffer.alloc(extra, 0x42));
    });
    await plug();
    await walk();
    await settle();
    expect(await worker.finishedJob(id, 1)).toMatchObject({ status: 'success', files_done: 1 });
    expect(await tree(path.join(dropDir, name))).toEqual(['REC001.MP4', 'REC001.xmp']);
    const patched = await worker.send('PATCH', `/volumes/${id}`, { rules: { after_import: policy } });
    expect(patched.status, await patched.clone().text()).toBe(200);
    return id;
  }

  beforeAll(async () => {
    worker = await startWorker({ dropDir: true, sources: [], dropNow: () => Date.now() + skew });
    dropDir = worker.dropDir!;
  }, 60_000);

  // The Folder exporter's default: its sidecars option is off. A case that needs it on says so.
  beforeEach(() => {
    const root = path.join(worker.configDir, 'nas');
    worker.writeSettings({ version: 1, general: GENERAL, exporters: [{ id: 'nas', type: 'folder', name: 'nas', order: 0, enabled: true, config: { root } }] });
  });

  afterAll(async () => {
    await worker?.stop();
  });

  it('takes the clip imported before with the newcomer; the sidecar no destination copies moves with it under move and stays under delete (R724, D51, R889)', { timeout: 40_000 }, async () => {
    const id = await importedThenSwitched('before');
    await writeNewcomer(path.join(dropDir, 'before', 'REC002.MP4'));
    await rescanAndSettle();
    const job = await worker.finishedJob(id, 2);
    // The clip is listed (skipped); the sidecar job 1 listed is not listed again: it is attached to no clip pending in this job.
    expect(job).toMatchObject({ status: 'success', files_done: 1, files_skipped: 2 });

    const rows = rowsOf(job.id);
    expect(rows).toContainEqual({ relpath: 'REC001.MP4', status: 'skipped', reason: 'already_imported' });
    expect(rows.map((r) => r.relpath)).not.toContain('REC001.xmp');

    // Under move the pair goes into the done folder together and nothing is left alone (D51); under delete the clip goes and the sidecar nobody
    // copied stays, because AIM never deletes bytes it did not copy.
    const left = await tree(dropDir);
    expect(left.filter((f) => f.startsWith('before/'))).toEqual(policy === 'move' ? [] : ['before/REC001.xmp']);
    if (policy === 'move') expect(left.filter((f) => f.startsWith('.aim-done/before/'))).toEqual(['.aim-done/before/REC001.MP4', '.aim-done/before/REC001.xmp']);
    const line = worker.db.select().from(jobLog).where(eq(jobLog.job_id, job.id)).all().map((r) => r.line ?? '').find((l) => l.startsWith('After import: '));
    const [moved, gone] = [/After import: (\d+) files?/.exec(line ?? '')?.[1], /, (\d+) files? already gone/.exec(line ?? '')?.[1]];
    // Under move the sidecar goes with its clip and the newcomer, linked into the destination, is already gone; under delete the sidecar stays.
    expect(Number(moved) + Number(gone ?? 0), line).toBe(policy === 'move' ? 3 : 2);
  });

  const nasRoot = (): string => path.join(worker.configDir, 'nas');
  const folderWith = (config: Record<string, unknown>): void =>
    worker.writeSettings({ version: 1, general: GENERAL, exporters: [{ id: 'nas', type: 'folder', name: 'nas', order: 0, enabled: true, config: { root: nasRoot(), ...config } }] });
  const logOf = (jobId: number): string[] => worker.db.select().from(jobLog).where(eq(jobLog.job_id, jobId)).all().map((r) => r.line ?? '');
  /** Where job `jobId` put REC001.MP4 at the Folder: the other cases of this file share its root, so the name may carry an `_n`. */
  const clipCopyOf = (jobId: number): string => {
    const row = worker.db.select().from(jobFiles).where(and(eq(jobFiles.job_id, jobId), eq(jobFiles.relpath, 'REC001.MP4'))).get();
    const result = worker.db.select().from(exportResults).where(eq(exportResults.file_rowid, row?.id ?? -1)).get();
    return result?.location ?? '';
  };
  const xmpBeside = (clipCopy: string): string => clipCopy.slice(0, clipCopy.length - path.extname(clipCopy).length) + '.xmp';
  const copiesOf = (volumeId: string) => worker.db.select().from(sidecarCopies).where(eq(sidecarCopies.volume_id, volumeId)).all();
  const inFolder = async (prefix: string): Promise<string[]> => (await tree(dropDir)).filter((f) => f.startsWith(prefix));

  it('D52: a folder imported under keep and then switched takes the sidecar job 1 copied with its clip: the pair goes together (R889)', { timeout: 60_000 }, async () => {
    folderWith({ sidecars: true });
    const id = await importedThenSwitched('sw-pair', 15);
    const first = await worker.finishedJob(id, 1);
    expect(copiesOf(id).map((r) => [r.relpath, r.job_id])).toEqual([['REC001.xmp', first.id]]);
    await writeNewcomer(path.join(dropDir, 'sw-pair', 'REC002.MP4'), 'sw-pair');
    await rescanAndSettle();
    const job = await worker.finishedJob(id, 2);
    expect(job).toMatchObject({ status: 'success', files_done: 1 });
    expect(await inFolder('sw-pair/')).toEqual([]);
    expect(await inFolder('.aim-done/sw-pair/')).toEqual(policy === 'move' ? ['.aim-done/sw-pair/REC001.MP4', '.aim-done/sw-pair/REC001.xmp'] : []);
    // job 1's copy was re-checked and stood: no second copy, no "kept".
    expect(copiesOf(id).map((r) => r.job_id)).toEqual([first.id]);
    expect(logOf(job.id).filter((l) => l.includes('kept (not at every destination)') || l.startsWith('Copied'))).toEqual([]);
  });

  it('D52: Sidecars off in job 1 and on in job 2: job 2 copies the .xmp beside the existing copy of the clip, then the pair goes together (R889)', { timeout: 60_000 }, async () => {
    const id = await importedThenSwitched('sw-topup', 17);
    expect(copiesOf(id)).toEqual([]);
    const first = await worker.finishedJob(id, 1);
    const copy = xmpBeside(clipCopyOf(first.id));
    folderWith({ sidecars: true });
    await writeNewcomer(path.join(dropDir, 'sw-topup', 'REC002.MP4'), 'sw-topup');
    await rescanAndSettle();
    const job = await worker.finishedJob(id, 2);
    expect(job).toMatchObject({ status: 'success', files_done: 1 });
    expect(await readFile(copy, 'utf8')).toBe('<x:xmpmeta/>');
    expect(copiesOf(id).map((r) => [r.relpath, r.exporter_id, r.job_id, r.location])).toEqual([['REC001.xmp', 'nas', job.id, copy]]);
    expect(await inFolder('sw-topup/')).toEqual([]);
    expect(await inFolder('.aim-done/sw-topup/')).toEqual(policy === 'move' ? ['.aim-done/sw-topup/REC001.MP4', '.aim-done/sw-topup/REC001.xmp'] : []);
    expect(logOf(job.id).some((l) => l.startsWith(`Copied REC001.xmp beside ${path.basename(clipCopyOf(first.id))}`))).toBe(true);
  });

  it('D52: the same with the name taken at the destination: nothing is overwritten and the pair stays, with the log saying why (R889)', { timeout: 60_000 }, async () => {
    const id = await importedThenSwitched('sw-taken', 19);
    folderWith({ sidecars: true });
    const taken = xmpBeside(clipCopyOf((await worker.finishedJob(id, 1)).id));
    await writeFile(taken, 'somebody else sidecar');
    await writeNewcomer(path.join(dropDir, 'sw-taken', 'REC002.MP4'), 'sw-taken');
    await rescanAndSettle();
    const job = await worker.finishedJob(id, 2);
    expect(job).toMatchObject({ status: 'success', files_done: 1 });
    expect(await readFile(taken, 'utf8')).toBe('somebody else sidecar');
    expect(copiesOf(id)).toEqual([]);
    expect(await inFolder('sw-taken/')).toEqual(['sw-taken/REC001.MP4', 'sw-taken/REC001.xmp']);
    // The newcomer, which the job imported and linked into the destination, is gone; nothing went to the done folder.
    expect(await inFolder('.aim-done/sw-taken/')).toEqual([]);
    expect(logOf(job.id).some((l) => l.includes('REC001.xmp was not copied to "nas"') && l.includes('already') && l.includes('stay in the drop folder'))).toBe(true);
    expect(logOf(job.id).some((l) => l.includes('2 kept (not at every destination)'))).toBe(true);
  });

  it('D52: a duplicate clip with its .xmp: the .xmp is copied beside the twin copy and the pair goes with the twin (R889)', { timeout: 60_000 }, async () => {
    folderWith({ sidecars: true });
    const id = dropVolumeId('dup');
    const plug = await stageCard(fixtureCard('nodcim'), path.join(dropDir, 'dup'), async (dir) => {
      // Two files with the same bytes and time in one job: the first by name is imported, the other is its duplicate.
      await appendFile(path.join(dir, 'REC001.MP4'), Buffer.alloc(21, 0x45));
      const clip = path.join(dir, 'REC001.MP4');
      const mtime = new Date('2026-10-23T11:00:00.000Z');
      await utimes(clip, mtime, mtime);
      await copyFile(clip, path.join(dir, 'COPY.MP4'));
      await utimes(path.join(dir, 'COPY.MP4'), mtime, mtime);
      await writeFile(path.join(dir, 'REC001.xmp'), '<x:xmpmeta/>');
    });
    await plug();
    await walk();
    expect((await worker.send('PATCH', `/volumes/${id}`, { rules: { after_import: policy } })).status).toBe(200);
    await settle();
    const job = await worker.finishedJob(id, 1);
    expect(job).toMatchObject({ status: 'success', files_done: 1 });
    expect(rowsOf(job.id).filter((r) => r.status !== 'ignored')).toEqual([
      { relpath: 'COPY.MP4', status: 'imported', reason: null },
      { relpath: 'REC001.MP4', status: 'skipped', reason: 'duplicate' },
    ]);
    // The twin is COPY.MP4, so the sidecar is placed under its name.
    expect((await tree(nasRoot())).filter((f) => f.includes('COPY'))).toEqual(['2026/2026-10-23/COPY.MP4', '2026/2026-10-23/COPY.xmp']);
    expect(await readFile(path.join(nasRoot(), '2026', '2026-10-23', 'COPY.xmp'), 'utf8')).toBe('<x:xmpmeta/>');
    expect(await inFolder('dup/')).toEqual([]);
    expect(await inFolder('.aim-done/dup/')).toEqual(policy === 'move' ? ['.aim-done/dup/REC001.MP4', '.aim-done/dup/REC001.xmp'] : []);
  });

  it('lists a sidecar an earlier job listed again when its clip is new in this job, and takes both when the Folder exporter copied the sidecar (R725, M-2, C1-01)', { timeout: 40_000 }, async () => {
    // The sidecar goes to the destination only when the exporter's `sidecars` option is on; otherwise it stays (the next case).
    worker.writeSettings({ version: 1, general: GENERAL, exporters: [{ id: 'nas', type: 'folder', name: 'nas', order: 0, enabled: true, config: { root: path.join(worker.configDir, 'nas'), sidecars: true } }] });
    const id = await importedThenSwitched('recopied', 11);
    const card = path.join(dropDir, 'recopied');
    // The clip is re-copied with other bytes and a new mtime: a new file for job 2, whose sidecar job 1 already listed.
    await appendFile(path.join(card, 'REC001.MP4'), Buffer.alloc(5, 0x43));
    await rescanAndSettle();
    const job = await worker.finishedJob(id, 2);
    expect(job).toMatchObject({ status: 'success', files_done: 1 });

    const rows = rowsOf(job.id);
    expect(rows).toContainEqual({ relpath: 'REC001.MP4', status: 'imported', reason: null });
    expect(rows).toContainEqual({ relpath: 'REC001.xmp', status: 'ignored', reason: 'sidecar' });
    // Both left the card folder and the emptied folder was removed (a move keeps the sidecar in the done folder).
    expect((await tree(dropDir)).filter((f) => f.startsWith('recopied/'))).toEqual([]);
    expect(await readdir(dropDir)).not.toContain('recopied');
    // The Folder exporter copied (or linked) the sidecar to the destination: it is there, whatever became of the names in the drop folder.
    expect((await tree(path.join(worker.configDir, 'nas'))).some((file) => file.endsWith('.xmp'))).toBe(true);
  });

  it('handles the sidecar of a re-copied clip by the policy when no destination copied it: the Folder exporter’s sidecars option is off (C1-01, D51)', { timeout: 40_000 }, async () => {
    const id = await importedThenSwitched('recopied-off', 13);
    const card = path.join(dropDir, 'recopied-off');
    await appendFile(path.join(card, 'REC001.MP4'), Buffer.alloc(5, 0x44));
    await rescanAndSettle();
    const job = await worker.finishedJob(id, 2);
    expect(job).toMatchObject({ status: 'success', files_done: 1 });
    const xmps = (await tree(dropDir)).filter((f) => f.endsWith('.xmp') && f.includes('recopied-off/'));
    // Under move the sidecar nobody copied goes into the done folder with its clip and nothing is left alone; under delete AIM never deletes bytes it did not copy (D51).
    expect(xmps).toEqual([policy === 'move' ? '.aim-done/recopied-off/REC001.xmp' : 'recopied-off/REC001.xmp']);
  });

  it('takes a renamed copy whose bytes the scan proved equal to an imported file that landed, and leaves the sidecar nobody copied (RX-11, D2, R720)', { timeout: 40_000 }, async () => {
    const id = await importedThenSwitched('renamed', 7);
    const card = path.join(dropDir, 'renamed');
    // The same bytes and mtime under a new name: R728 proves it equal to REC001.MP4 by its XXH128, and REC001.MP4 landed at every destination.
    const original = await stat(path.join(card, 'REC001.MP4'));
    await copyFile(path.join(card, 'REC001.MP4'), path.join(card, 'COPY.MP4'));
    await utimes(path.join(card, 'COPY.MP4'), original.atime, original.mtime);
    await writeNewcomer(path.join(card, 'REC002.MP4'), 'renamed');
    await rescanAndSettle();
    const job = await worker.finishedJob(id, 2);
    expect(job).toMatchObject({ status: 'success', files_done: 1 });

    expect(rowsOf(job.id)).toContainEqual({ relpath: 'COPY.MP4', status: 'skipped', reason: 'already_imported' });
    // The copy and both clips are out; the sidecar no destination copied goes with its clip under move (D51) and stays under delete.
    expect((await tree(dropDir)).filter((f) => f.startsWith('renamed/'))).toEqual(policy === 'move' ? [] : ['renamed/REC001.xmp']);
  });

  it('leaves a file the scan took for a moved one by its name alone: same basename, size and mtime, other bytes (R720)', { timeout: 40_000 }, async () => {
    const id = await importedThenSwitched('moved', 9);
    const card = path.join(dropDir, 'moved');
    const original = await stat(path.join(card, 'REC001.MP4'));
    // Same name in a subfolder, same size and mtime, other bytes: the name rule reads it as the imported file moved, which nothing proved.
    await mkdir(path.join(card, 'sub'), { recursive: true });
    await writeFile(path.join(card, 'sub', 'REC001.MP4'), Buffer.alloc(original.size, 0x5a));
    await utimes(path.join(card, 'sub', 'REC001.MP4'), original.atime, original.mtime);
    await writeNewcomer(path.join(card, 'REC002.MP4'), 'moved');
    await rescanAndSettle();
    const job = await worker.finishedJob(id, 2);
    expect(job).toMatchObject({ status: 'success', files_done: 1 });

    expect(rowsOf(job.id).map((r) => r.relpath)).not.toContain('sub/REC001.MP4');
    expect((await tree(dropDir)).filter((f) => f.startsWith('moved/'))).toEqual(policy === 'move' ? ['moved/sub/REC001.MP4'] : ['moved/REC001.xmp', 'moved/sub/REC001.MP4']);
  });
});

describe('a file found at the destination is not taken by a later job (after_import delete, R724, R697)', () => {
  let worker: TestWorker;
  let dropDir: string;
  let skew = 0;

  async function walk(): Promise<void> {
    await worker.drop!.walkNow();
    await worker.drop!.walkNow();
    await worker.devices.pollNow();
  }

  async function settle(): Promise<void> {
    skew += SETTLE_MS;
    await walk();
    skew += SETTLE_MS;
    await walk();
  }

  beforeAll(async () => {
    worker = await startWorker({ dropDir: true, sources: [], dropNow: () => Date.now() + skew });
    dropDir = worker.dropDir!;
    const root = path.join(worker.configDir, 'nas');
    // `verify: off` takes a same-size file at the destination for the clip (R39): it may be another file of that size.
    worker.writeSettings({ version: 1, general: GENERAL, exporters: [{ id: 'nas', type: 'folder', name: 'nas', order: 0, enabled: true, config: { root, verify: 'off' } }] });
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it('keeps the original whose bytes never reached the destination, and takes the newcomer', { timeout: 40_000 }, async () => {
    const id = dropVolumeId('atdest');
    // Another file of the clip's size already sits at the clip's destination.
    const clipSize = (await stat(REC001)).size;
    const there = path.join(worker.configDir, 'nas', '2026', '2026-10-23', 'REC001.MP4');
    await mkdir(path.dirname(there), { recursive: true });
    await writeFile(there, Buffer.alloc(clipSize, 0x41));
    const plug = await stageCard(fixtureCard('nodcim'), path.join(dropDir, 'atdest'));
    await plug();
    await walk();
    const patched = await worker.send('PATCH', `/volumes/${id}`, { rules: { after_import: 'delete' } });
    expect(patched.status, await patched.clone().text()).toBe(200);
    await settle();
    const first = await worker.finishedJob(id, 1);
    expect(first).toMatchObject({ status: 'success', files_done: 0 });
    expect(worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, first.id)).all().map((r) => `${r.relpath}:${r.status}:${r.reason}`)).toEqual(['REC001.MP4:skipped:at_destination']);
    expect(await tree(path.join(dropDir, 'atdest'))).toEqual(['REC001.MP4']);

    // A newcomer makes a second job; the clip it skips as already imported was never imported: it stays.
    await writeNewcomer(path.join(dropDir, 'atdest', 'REC002.MP4'));
    skew += RESCAN_MS;
    await walk();
    await settle();
    expect(await worker.finishedJob(id, 2)).toMatchObject({ status: 'success', files_done: 1 });
    expect(await tree(path.join(dropDir, 'atdest'))).toEqual(['REC001.MP4']);
    expect(await readFile(there)).toEqual(Buffer.alloc(clipSize, 0x41));
  });
});
