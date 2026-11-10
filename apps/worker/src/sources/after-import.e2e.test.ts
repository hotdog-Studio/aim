// A file that arrives while a drop folder's job runs is never stored as already seen by the after-import
// step (R699): with `move` or `delete` the next job imports it, for a folder that settles and for one that
// keeps receiving files.
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { importedFiles, volumes } from '@aim/core/db';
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

/** `REC002.MP4`: a second clip, other content than the first, written at `file`. */
async function writeNewcomer(file: string): Promise<void> {
  await copyFile(OTHER_VIDEO, file);
  await appendFile(file, Buffer.concat([Buffer.from([0, 0, 0, 14]), Buffer.from('freesecond')]));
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
      afterImport: policy,
      now: () => clock,
      storedState: () => undefined,
      log: () => undefined,
    });
    worker = await startWorker({ sources: [source] });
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
