import { createHash } from 'node:crypto';
import { appendFile, chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, rmdir, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { jobFiles, jobLog, jobs, volumes } from '@aim/core/db';
import type { ExporterType } from '@aim/core/plugins';
import { writeTinyJpeg } from '../../../test/helpers/media.ts';
import { entryOf } from '../src/sources/entries.ts';
import { BLOCK_CAPABILITIES, BlockSource } from '../src/sources/block.ts';
import { VOLUMES_CAPABILITIES, volumesType } from '../src/sources/volumes.ts';
import { listerFor } from '../src/sources/volume-lister.ts';
import type { VolumeInfo, VolumeLister } from '../src/sources/volume-lister.ts';
import { compareCodeUnits } from '../src/sources/walk.ts';
import type { Runner } from '../src/sys.ts';
import { startWorker } from './harness.ts';
import type { TestWorker } from './harness.ts';
import { CARD, FakeVolumes } from './helpers/fake-volumes.ts';
import { ACLS_ON_TEMP, denyOwnAccount, restoreAllDenies } from './helpers/win-acl.ts';

/**
 * AIM never writes to a card (D63, design 6.4). A card tree with the awkward cases in it (a read-only file, a zero-byte file, a nested
 * folder, the folders Windows keeps at the top of a volume) is read through each source that reads a mounted volume, and every path of it
 * is the same afterwards: its type, size, bytes' hash, mode, modified time AND change time (a file written and put back, or a time set
 * back with `utimes`, still moves the change time, which no program can set), and each folder's listing. The jobs: a good one, one whose
 * destination breaks halfway, one that is cancelled, an Unmount, and a second plug of files whose times moved by whole quarter-hours (the
 * rule of Task 196 reads the card's bytes: it must write nothing either). Access times are left out: a read may update them.
 * `fake` and `volumes` (the Windows card reader over a pretend machine's drive letters and helper, its mount pointed at the temp tree) run
 * on every platform; `block` runs its real source with its commands stubbed, and a junction (a symlink on Linux) standing in for the mount.
 * Nothing here mounts, unmounts, ejects or reads a volume of the machine.
 */
const T0 = Date.parse('2026-10-23T10:00:00.000Z');
const HOUR = 3_600_000;
const LSBLK = new URL('../../../test/fixtures/lsblk/card-reader.json', import.meta.url);

interface Node {
  path: string;
  kind: 'file' | 'dir' | 'other';
  size: number;
  mode: number;
  mtimeMs: number;
  ctimeMs: number;
  sha256?: string;
  listing?: string[];
}

function kindOf(st: { isFile(): boolean; isDirectory(): boolean }): Node['kind'] {
  if (st.isFile()) return 'file';
  return st.isDirectory() ? 'dir' : 'other';
}

/** Every path under `root` (and the root, as ''): what it is, its size, mode, times, the hash of a file's bytes, the sorted names a folder lists. */
async function snapshot(root: string): Promise<Node[]> {
  const nodes: Node[] = [];
  async function visit(abs: string, rel: string): Promise<void> {
    const st = await lstat(abs);
    const node: Node = { path: rel, kind: kindOf(st), size: st.size, mode: st.mode & 0o777, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
    nodes.push(node);
    if (st.isFile()) node.sha256 = createHash('sha256').update(await readFile(abs)).digest('hex');
    if (!st.isDirectory()) return;
    const names = (await readdir(abs)).toSorted(compareCodeUnits);
    node.listing = names;
    await Promise.all(names.map((name) => visit(path.join(abs, name), rel === '' ? name : `${rel}/${name}`)));
  }
  await visit(root, '');
  return nodes.toSorted((a, b) => compareCodeUnits(a.path, b.path));
}

const TOP = ['$RECYCLE.BIN', 'MISC', 'RECYCLER', 'SHOTS', 'System Volume Information'];
/** The photos in the folders the system-folder rule skips. */
const STRAYS = ['System Volume Information/stray.JPG', '$RECYCLE.BIN/S-1-5-21-1/$R12345.JPG', 'RECYCLER/old.JPG'];
const MEDIA = ['SHOTS/100TEST/IMG_0001.JPG', 'SHOTS/100TEST/IMG_0002.JPG', 'SHOTS/101TEST/sub/IMG_0003.JPG'];

/** The card: three photos (one read-only, one nested), a zero-byte file, a text file, and a photo in each folder the rule skips. */
async function buildCard(card: string): Promise<void> {
  const place = async (rel: string, bytes: string): Promise<string> => {
    const file = path.join(card, ...rel.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
    return file;
  };
  const photo = async (rel: string, tag: string): Promise<void> => {
    const file = path.join(card, ...rel.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeTinyJpeg(file, { ImageDescription: tag, DateTimeOriginal: '2026:10:23 10:00:00' }, new Date(T0));
  };
  await Promise.all([
    ...MEDIA.map((rel, i) => photo(rel, `shot-${i}`)),
    photo('System Volume Information/stray.JPG', 'stray-svi'),
    photo('$RECYCLE.BIN/S-1-5-21-1/$R12345.JPG', 'stray-bin'),
    photo('RECYCLER/old.JPG', 'stray-recycler'),
    place('System Volume Information/IndexerVolumeGuid', '{guid}'),
    place('SHOTS/100TEST/EMPTY.TXT', ''),
    place('MISC/notes.txt', 'plain notes'),
  ]);
  await chmod(path.join(card, 'SHOTS', '100TEST', 'IMG_0002.JPG'), 0o444);
}

/** Whether `attempt` is refused (any error) rather than done. */
async function refused(attempt: () => Promise<unknown>): Promise<boolean> {
  try {
    await attempt();
    return false;
  } catch {
    return true;
  }
}

/**
 * Makes every folder of the tree read-only and every file not writable, and gives the way back. On Linux (not root) that takes the write bit
 * of folders and files. On Windows the read-only attribute alone stops only a write-open of an existing file (measured on NTFS: a rename, a
 * delete, a time change and a new file in the folder all still succeed), so where the temp folder keeps access lists the tree also gets an
 * inherited deny of write, append, delete-child and delete for the account: that stops a write, a new file or folder, a rename and a delete,
 * as chmod 555 does for the owner on Linux. Neither stops a time change by the owner (the "second plug" case sets the card's times itself,
 * and the snapshot comparison is what catches a time change by the product). The deny is on a folder this test made and is taken off first
 * on the way back. The lock proves itself before it returns, and a lock that did not take is undone before the error leaves.
 */
async function lock(root: string): Promise<() => Promise<void>> {
  const modes: Array<[string, number]> = [];
  async function visit(abs: string): Promise<void> {
    const st = await lstat(abs);
    modes.push([abs, st.mode & 0o777]);
    if (!st.isDirectory()) return;
    await Promise.all((await readdir(abs)).map((name) => visit(path.join(abs, name))));
  }
  await visit(root);
  let denied: (() => Promise<void>) | undefined;
  const unlock = async (): Promise<void> => {
    await denied?.();
    await Promise.all(modes.map(([abs, mode]) => chmod(abs, mode)));
  };
  try {
    await Promise.all(modes.map(([abs, mode]) => chmod(abs, mode & 0o555)));
    if (process.platform === 'win32' && ACLS_ON_TEMP) denied = await denyOwnAccount(root, 'WD,AD,DC,DE', { inherit: true });
    const file = modes.find(([abs]) => abs.endsWith('IMG_0001.JPG'))?.[0];
    if (file === undefined || !(await refused(() => appendFile(file, 'x')))) throw new Error('the lock did not stop a write to a card file');
    if (process.platform !== 'win32' || denied !== undefined) {
      const probe = path.join(root, 'lock-probe.tmp');
      if (!(await refused(() => writeFile(probe, 'x')))) {
        await rm(probe, { force: true });
        throw new Error('the lock did not stop a new file in the card folder');
      }
    }
  } catch (e) {
    await unlock();
    throw e;
  }
  return unlock;
}

/** Root writes to a read-only tree, so the locked half cannot prove anything as root (the Linux lane runs as the node user). */
const AS_ROOT = process.getuid?.() === 0;

/** What a rig gives a test: a running worker with one card whose tree is `card`. */
interface Rig {
  worker: TestWorker;
  card: string;
  volumeId: string;
  sourceKind: string;
  /** After an Unmount: the proof the source's own unmount ran (the fake eject, the stubbed `umount`). */
  unmountRan(): void;
  stop(): Promise<void>;
}

const ok = { stdout: '', stderr: '', code: 0 };

async function startFake(): Promise<Rig> {
  const worker = await startWorker({ prepare: (fakeDir) => buildCard(path.join(fakeDir, 'card')) });
  return {
    worker,
    card: path.join(worker.fakeDir, 'card'),
    volumeId: 'fake-card',
    sourceKind: 'fake',
    unmountRan: () => {},
    stop: () => worker.stop(),
  };
}

/** The Windows card reader over a pretend machine: the real lister and source, the drive letter E, the eject answered by a fake helper. */
async function startVolumes(): Promise<Rig> {
  const base = await mkdtemp(path.join(tmpdir(), 'aim-ro-volumes-'));
  const card = path.join(base, 'card');
  await buildCard(card);
  const world = new FakeVolumes();
  world.put('E', CARD);
  const inner = listerFor('win32', { helper: () => world.helper, log: () => {}, stat: world.stat })!;
  const REAL = 'E:\\';
  // The lister's answers are the real ones; only the mount is the temp tree, since a drive letter cannot be pointed at a folder. The real
  // lister knows a volume by the object it listed, so each copy handed out is mapped back to its original when it comes back.
  const originals = new WeakMap<VolumeInfo, VolumeInfo>();
  const original = (listed: VolumeInfo): VolumeInfo => originals.get(listed) ?? listed;
  const lister: VolumeLister = {
    list: async () =>
      (await inner.list()).map((v) => {
        const copy = { ...v, mount: card };
        originals.set(copy, v);
        return copy;
      }),
    confirm: (_mount, listed) => inner.confirm!(REAL, original(listed)),
    eject: (_mount, listed) => inner.eject!(REAL, listed === undefined ? undefined : original(listed)),
  };
  const type = volumesType({ lister, ownRoots: () => [], systemDrive: 'Z:' });
  const source = type.create('volumes', {}, { run: async () => ok, log: () => {} });
  const worker = await startWorker({ sources: [entryOf(source, { instance: 'volumes', name: 'Card reader', capabilities: VOLUMES_CAPABILITIES })] });
  return {
    worker,
    card,
    volumeId: '1A2B-3C4D',
    sourceKind: 'volumes',
    unmountRan: () => expect(world.ejects()).toEqual(['E']),
    stop: async () => {
      await worker.stop();
      await rm(base, { recursive: true, force: true });
    },
  };
}

/** The Linux block source with its commands stubbed: `mount` makes the mount point a link to the card tree, `umount` removes the link. */
async function startBlock(): Promise<Rig> {
  const base = await mkdtemp(path.join(tmpdir(), 'aim-ro-block-'));
  const card = path.join(base, 'card');
  const mountRoot = path.join(base, 'mnt');
  await Promise.all([buildCard(card), mkdir(mountRoot)]);
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const lsblk = await readFile(LSBLK, 'utf8');
  const run: Runner = async (cmd, args) => {
    calls.push({ cmd, args });
    const mp = args.at(-1) ?? '';
    if (cmd === 'lsblk') return { ...ok, stdout: lsblk };
    if (cmd === 'mount') {
      await rmdir(mp); // the empty mount point the source just made
      await symlink(card, mp, 'junction');
    }
    if (cmd === 'umount') await unlink(mp).catch(() => undefined);
    return ok;
  };
  const source = new BlockSource({ run, mountRoot, deviceHeld: async () => false, log: () => {}, instance: 'block' });
  const worker = await startWorker({ sources: [entryOf(source, { instance: 'block', name: 'Card reader', capabilities: BLOCK_CAPABILITIES })] });
  return {
    worker,
    card,
    volumeId: '6A4B-1F2E',
    sourceKind: 'block',
    unmountRan: () => {
      expect(calls.filter((c) => c.cmd === 'mount').map((c) => c.args.slice(0, 2))).toEqual([['-o', 'ro']]);
      expect(calls.some((c) => c.cmd === 'umount')).toBe(true);
    },
    stop: async () => {
      await worker.stop();
      await rm(base, { recursive: true, force: true });
    },
  };
}

const KINDS = [
  ['fake', startFake],
  ['volumes', startVolumes],
  ['block', startBlock],
] as const;

type Mode = 'plain' | 'halfway' | 'hold';

/** The folder exporter, but `halfway` throws after its first file and `hold` waits after it until the job is cancelled. */
function folderWith(folder: ExporterType, mode: Mode, reached: () => void): ExporterType {
  return {
    ...folder,
    typeId: `folder-${mode}`,
    displayName: `Folder (${mode})`,
    supportsTest: false,
    create: (id, config) => {
      const inner = folder.create(id, config);
      return {
        validate: (ctx) => inner.validate(ctx),
        afterJob: inner.afterJob?.bind(inner),
        export: async function* (files, ctx) {
          if (mode === 'plain') {
            yield* inner.export(files, ctx);
            return;
          }
          yield* inner.export(files.slice(0, 1), ctx);
          reached();
          if (mode === 'halfway') throw new Error('The destination broke halfway through the copy');
          while (!ctx.cancelled()) await new Promise((resolve) => setTimeout(resolve, 20));
        },
      };
    },
  };
}

/** The rig's worker, set up to import `rig.volumeId` into a folder of its own with `mode`; resolves with the plug's helpers. */
async function prepare(rig: Rig, mode: Mode) {
  const { worker } = rig;
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  worker.plugins.register(folderWith(worker.plugins.exporters.get('folder') as ExporterType, mode, reach));
  worker.writeSettings({
    version: 1,
    general: { auto_import: false, unmount_when_done: false, require_dcim: false, poll_interval_s: 1 },
    exporters: [{ id: 'nas', type: `folder-${mode}`, name: 'NAS', order: 0, enabled: true, config: { root: path.join(worker.configDir, 'nas') } }],
    notifiers: [],
  });
  await worker.devices.pollNow();
  await worker.waitFor((s) => s.devices.some((d) => d.id === rig.volumeId && d.state !== 'detected'), 15_000);
  return {
    reached,
    importNow: async (): Promise<number> => worker.queue.enqueue(rig.volumeId, 'manual', {}),
    job: (id: number) => worker.db.select().from(jobs).where(eq(jobs.id, id)).get(),
    /** The job's log, to read when an expectation about the job fails. */
    log: (id: number): string => worker.db.select().from(jobLog).where(eq(jobLog.job_id, id)).all().map((l) => `${l.level}: ${l.line}`).join('\n'),
  };
}

/** Runs `body` with the card's tree optionally read-only, and puts the tree back whatever happens. */
async function withLock(card: string, locked: boolean, body: () => Promise<void>): Promise<void> {
  const unlock = locked ? await lock(card) : undefined;
  try {
    await body();
  } finally {
    await unlock?.();
  }
}

describe.each(KINDS)('a %s card is read, never written', (kind, start) => {
  let rig: Rig;

  afterEach(async () => {
    await rig?.stop();
  });
  // Defined after the stop, so it runs first: a deny left by a test that timed out would stop the card's folder from being removed.
  afterEach(restoreAllDenies);

  const TIMEOUT = 60_000;
  const lines = (id: number): string[] => rig.worker.db.select().from(jobLog).where(eq(jobLog.job_id, id)).all().map((l) => l.line ?? '');

  // The same four jobs, once with the tree writable and once locked (folders and files read-only; on Windows the files' attribute and, where the temp
  // folder keeps access lists, an inherited deny): a write that was put back passes the first and fails the second.
  describe.each([
    ['writable', false],
    ['read-only', true],
  ] as const)('with the tree %s', (_name, locked) => {
    it.skipIf(locked && AS_ROOT)('a good import changes nothing on the card, imports the photos and skips the system folders', { timeout: TIMEOUT }, async () => {
      rig = await start();
      const run = await prepare(rig, 'plain');
      await withLock(rig.card, locked, async () => {
        const before = await snapshot(rig.card);
        const id = await run.importNow();
        await rig.worker.queue.drain();
        expect(run.job(id), run.log(id)).toMatchObject({ status: 'success', files_done: MEDIA.length, files_failed: 0 });
        expect(await snapshot(rig.card)).toEqual(before);
        expect(before[0]?.listing).toEqual(TOP);
        // The files in the folders Windows keeps at the top of a volume are listed and ignored as hidden, never read (the card has no DCIM
        // folder, so the whole tree is listed and nothing but the rule skips them).
        const rows = rig.worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, id)).all();
        const strays = STRAYS.map((rel) => rows.find((r) => r.relpath === rel));
        expect(strays.map((r) => [r?.status, r?.reason])).toEqual(STRAYS.map(() => ['ignored', 'hidden']));
      });
    });

    it.skipIf(locked && AS_ROOT)('an import whose destination breaks halfway changes nothing on the card', { timeout: TIMEOUT }, async () => {
      rig = await start();
      const run = await prepare(rig, 'halfway');
      await withLock(rig.card, locked, async () => {
        const before = await snapshot(rig.card);
        const id = await run.importNow();
        await rig.worker.queue.drain();
        await run.reached;
        expect(run.job(id)?.status).not.toBe('success');
        expect(await snapshot(rig.card)).toEqual(before);
      });
    });

    it.skipIf(locked && AS_ROOT)('a cancelled import changes nothing on the card', { timeout: TIMEOUT }, async () => {
      rig = await start();
      const run = await prepare(rig, 'hold');
      await withLock(rig.card, locked, async () => {
        const before = await snapshot(rig.card);
        const id = await run.importNow();
        await run.reached;
        expect((await rig.worker.post(`/jobs/${id}/cancel`)).ok).toBe(true);
        await rig.worker.queue.drain();
        expect(run.job(id)?.status).toBe('cancelled');
        expect(await snapshot(rig.card)).toEqual(before);
      });
    });

    it.skipIf(locked && AS_ROOT)('an Unmount after an import changes nothing on the card', { timeout: TIMEOUT }, async () => {
      rig = await start();
      const run = await prepare(rig, 'plain');
      await withLock(rig.card, locked, async () => {
        const before = await snapshot(rig.card);
        const id = await run.importNow();
        await rig.worker.queue.drain();
        expect(run.job(id)?.status).toBe('success');
        expect((await rig.worker.post(`/devices/${rig.volumeId}/unmount`)).ok).toBe(true);
        rig.unmountRan();
        expect(await snapshot(rig.card)).toEqual(before);
      });
    });

    it.skipIf(locked && AS_ROOT)('a second plug whose files moved by whole quarter-hours is recognised by their bytes and writes nothing', { timeout: TIMEOUT }, async () => {
      rig = await start();
      const run = await prepare(rig, 'plain');
      await withLock(rig.card, locked, async () => {
        const first = await run.importNow();
        await rig.worker.queue.drain();
        expect(run.job(first)?.status).toBe('success');
        // The user's clock changed: the same files, an hour later. (The test sets the times, as a camera or a time zone would.)
        await Promise.all(MEDIA.map((rel) => utimes(path.join(rig.card, ...rel.split('/')), new Date(T0 + HOUR), new Date(T0 + HOUR))));
        const before = await snapshot(rig.card);
        const second = await run.importNow();
        await rig.worker.queue.drain();
        expect(run.job(second)).toMatchObject({ status: 'success', files_done: 0, files_skipped: MEDIA.length });
        expect(await snapshot(rig.card)).toEqual(before);
      });
    });
  });

  it('leaves nothing at the card root: no temp file, no lock, no folder of its own', { timeout: TIMEOUT }, async () => {
    rig = await start();
    const run = await prepare(rig, 'plain');
    const id = await run.importNow();
    await rig.worker.queue.drain();
    expect(run.job(id)?.status).toBe('success');
    expect((await readdir(rig.card)).toSorted(compareCodeUnits)).toEqual(TOP);
    expect((await readdir(path.join(rig.card, 'SHOTS'))).toSorted(compareCodeUnits)).toEqual(['100TEST', '101TEST']);
  });

  it('ignores a stored move or delete: one line in the job log, the job succeeds, the files stay and the stored rule is left as it is', { timeout: TIMEOUT }, async () => {
    rig = await start();
    const run = await prepare(rig, 'plain');
    const stored = JSON.stringify({ after_import: 'delete' });
    // Written to the database as an old document or a hand edit would leave it: the API refuses it at save for a card that is not a drop folder.
    rig.worker.db.update(volumes).set({ rules: stored }).where(eq(volumes.id, rig.volumeId)).run();
    const before = await snapshot(rig.card);
    const id = await run.importNow();
    await rig.worker.queue.drain();
    expect(run.job(id)).toMatchObject({ status: 'success', files_done: MEDIA.length });
    expect(lines(id).filter((line) => line.includes('after-import rule'))).toHaveLength(1);
    expect(await snapshot(rig.card)).toEqual(before);
    expect(rig.worker.db.select().from(volumes).where(eq(volumes.id, rig.volumeId)).get()?.rules).toBe(stored);
    expect(kind).toBe(rig.sourceKind);
  });
});
