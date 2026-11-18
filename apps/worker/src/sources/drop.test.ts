import type { PathLike } from 'node:fs';
import { appendFile, chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DROP_ROOT_VOLUME_ID, DropStateSchema, revisionOf } from '@aim/core/drop';
import type { DropFingerprint, DropState } from '@aim/core/drop';
import type { DeviceInfo, SourceSession } from '@aim/core/plugins';
import { ACLS_ON_TEMP, denyOwnAccount, restoreAllDenies } from '../../test/helpers/win-acl.ts';
import type { AfterImportRow } from './after-import.ts';
import { DropSource, fingerprintDir, listFiles } from './drop.ts';
import type { DropDeviceInfo, DropSourceDeps } from './drop.ts';
import { compareCodeUnits } from './walk.ts';
import type { WriteCheck } from './write-test.ts';

// Pass-through spies, so a test can count the walk's lstat calls in flight or fail one folder's listing.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, lstat: vi.fn(actual.lstat), readdir: vi.fn(actual.readdir) };
});

const SETTLE_MS = 60_000;
const RESCAN_MS = 300_000;
const T0 = Date.parse('2026-11-05T10:00:00.000Z');
/** How long before the clock `put` dates what it writes: the brief's "a folder written 10 s ago". */
const WRITTEN_AGO = 10_000;

let actualFs: typeof import('node:fs/promises');
let dir: string;
let clock: number;
let stored: Map<string, DropState>;
let logs: string[];

beforeAll(async () => {
  actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
});

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-drop-'));
  clock = T0;
  stored = new Map();
  logs = [];
});

afterEach(async () => {
  vi.useRealTimers();
  readdirAgain();
  await rm(dir, { recursive: true, force: true });
});

/** Every listing of `folder` fails with the error `code` until `readdirAgain()` (or the test's end); other folders list as they are. */
function failReaddir(folder: string, code: string): void {
  vi.mocked(readdir).mockImplementation(((p: PathLike, opts?: never) =>
    p === folder ? Promise.reject(Object.assign(new Error(`${code}: cannot list ${folder}`), { code })) : actualFs.readdir(p, opts)) as typeof readdir);
}

function readdirAgain(): void {
  vi.mocked(readdir).mockImplementation(actualFs.readdir);
}

/** What `volumes.source_state` holds after a job imported `fingerprint`. */
const stateOf = (fingerprint: DropFingerprint): DropState => DropStateSchema.parse({ fingerprint, imported_at: '2026-11-04T09:00:00.000Z' });

function make(patch: Partial<DropSourceDeps> = {}): DropSource {
  return new DropSource({
    dir,
    settleMs: () => SETTLE_MS,
    rescanMs: () => RESCAN_MS,
    now: () => clock,
    storedState: (volumeId) => stored.get(volumeId),
    log: (line) => logs.push(line),
    ...patch,
  });
}

/** Writes each relpath (POSIX, under the drop folder) with its content, dated `ago` ms before the clock. */
async function put(files: Record<string, string>, ago = WRITTEN_AGO): Promise<void> {
  const at = new Date(clock - ago);
  await Promise.all(
    Object.entries(files).map(async ([relpath, content]) => {
      const abs = path.join(dir, ...relpath.split('/'));
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, content);
      await utimes(abs, at, at);
    }),
  );
}

/** Moves the clock on by `ms`, then runs one walker tick. */
async function walkAfter(src: DropSource, ms: number): Promise<void> {
  clock += ms;
  await src.walkNow();
}

async function ids(src: DropSource): Promise<string[]> {
  return (await src.poll()).map((d) => d.id);
}

async function listed(session: SourceSession): Promise<string[]> {
  const relpaths: string[] = [];
  for await (const f of session.list()) relpaths.push(f.relpath);
  return relpaths;
}

/** The poll's one device. */
async function only(src: DropSource): Promise<DeviceInfo> {
  const devices = await src.poll();
  if (devices.length !== 1) throw new Error(`expected one device, polled ${devices.length}`);
  return devices[0]!;
}

function storeFingerprintOf(volumeId: string, folder: string): Promise<void> {
  return fingerprintDir(folder, {}).then((fingerprint) => {
    stored.set(volumeId, stateOf(fingerprint));
  });
}

/** `count` one-byte files `<n>.JPG` in each of `folders` (POSIX relpaths under the drop folder), for `put`. */
function many(folders: readonly string[], count: number): Record<string, string> {
  return Object.fromEntries(folders.flatMap((folder) => Array.from({ length: count }, (_, n) => [`${folder}/${n}.JPG`, 'x'])));
}

/**
 * Runs `walk` with every lstat held for a turn of the event loop, so the calls overlap as far as
 * the walk lets them, and answers the most that were in flight at once.
 */
async function peakLstats(walk: () => Promise<unknown>): Promise<number> {
  let inFlight = 0;
  let peak = 0;
  vi.mocked(lstat).mockImplementation((async (file: PathLike) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      return await actualFs.lstat(file);
    } finally {
      inFlight -= 1;
    }
  }) as typeof lstat);
  try {
    await walk();
  } finally {
    vi.mocked(lstat).mockImplementation(actualFs.lstat);
  }
  return peak;
}

describe('fingerprintDir', () => {
  afterEach(restoreAllDenies);

  it('counts every entry under the folder, hidden ones and folders included, sums the file bytes and takes the newest mtime of any entry but a folder (R345)', async () => {
    await put({ 'phone/DCIM/A.JPG': 'abc' }, 30_000);
    await put({ 'phone/.syncthing.B.JPG.tmp': 'xy' }, 20_000);
    const newer = new Date(T0 - 5_000);
    await utimes(path.join(dir, 'phone', 'DCIM'), newer, newer);
    expect(await fingerprintDir(path.join(dir, 'phone'), {})).toEqual({ count: 3, bytes: 5, newest: T0 - 20_000 });
  });

  it('keeps the same fingerprint through a rename at the top of the folder and inside a subfolder, which move only folder mtimes (R345)', async () => {
    await put({ 'phone/A.JPG': 'abc', 'phone/DCIM/B.JPG': 'de' });
    // Dated before the files, so the rename's move of the subfolder's mtime would show.
    const older = new Date(T0 - 60_000);
    await utimes(path.join(dir, 'phone', 'DCIM'), older, older);
    const before = await fingerprintDir(path.join(dir, 'phone'), {});
    await rename(path.join(dir, 'phone', 'A.JPG'), path.join(dir, 'phone', 'IMG_0001.JPG'));
    await rename(path.join(dir, 'phone', 'DCIM', 'B.JPG'), path.join(dir, 'phone', 'DCIM', 'IMG_0002.JPG'));
    expect({ before, after: await fingerprintDir(path.join(dir, 'phone'), {}) }).toEqual({
      before: { count: 3, bytes: 5, newest: T0 - WRITTEN_AGO },
      after: { count: 3, bytes: 5, newest: T0 - WRITTEN_AGO },
    });
  });

  it('changes the fingerprint for a new file inside a subfolder: its count, bytes and newest mtime', async () => {
    await put({ 'phone/DCIM/A.JPG': 'abc' });
    const before = await fingerprintDir(path.join(dir, 'phone'), {});
    await put({ 'phone/DCIM/B.JPG': 'de' }, 1_000);
    expect({ before, after: await fingerprintDir(path.join(dir, 'phone'), {}) }).toEqual({
      before: { count: 2, bytes: 3, newest: T0 - WRITTEN_AGO },
      after: { count: 3, bytes: 5, newest: T0 - 1_000 },
    });
  });

  it('with maxDepth 1 counts only the entries at the top that are not folders', async () => {
    await put({ 'a.jpg': 'abc' }, 30_000);
    await put({ '.stignore': 'x' }, 20_000);
    await put({ 'phone/b.jpg': 'zzzz' }, 1_000);
    expect(await fingerprintDir(dir, { maxDepth: 1 })).toEqual({ count: 2, bytes: 4, newest: T0 - 20_000 });
  });

  it('rejects with ENOENT for a folder deleted before its walk, never fingerprinting it as empty, and reports nothing (R351)', async () => {
    const reported: string[] = [];
    const walk = fingerprintDir(path.join(dir, 'gone'), { onUnreadable: (relpath, error) => reported.push(`${relpath} ${error}`) });
    await expect(walk).rejects.toMatchObject({ code: 'ENOENT' });
    expect(reported).toEqual([]);
  });

  it('counts a subfolder deleted before it was listed as an empty entry, and reports nothing: the next walk sees the change', async () => {
    await put({ 'phone/A.JPG': 'abc', 'phone/DCIM/B.JPG': 'defg' });
    failReaddir(path.join(dir, 'phone', 'DCIM'), 'ENOENT');
    const reported: string[] = [];
    const fp = await fingerprintDir(path.join(dir, 'phone'), { onUnreadable: (relpath, error) => reported.push(`${relpath} ${error}`) });
    expect({ fp, reported }).toEqual({ fp: { count: 2, bytes: 3, newest: T0 - WRITTEN_AGO }, reported: [] });
  });

  it('reports a folder it cannot list, and fingerprints it as empty', async () => {
    await put({ 'not-a-folder': 'abc' });
    const reported: string[] = [];
    const fp = await fingerprintDir(path.join(dir, 'not-a-folder'), { onUnreadable: (relpath, error) => reported.push(`${relpath} ${error}`) });
    expect({ fp, reported }).toEqual({ fp: { count: 0, bytes: 0, newest: 0 }, reported: ['. ENOTDIR'] });
  });

  it('counts a symlink as an empty entry and never follows it (a junction on Windows, which needs no privilege)', async () => {
    const outside = await mkdtemp(path.join(tmpdir(), 'aim-drop-out-'));
    try {
      await writeFile(path.join(outside, 'big.bin'), 'x'.repeat(1000));
      await put({ 'phone/A.JPG': 'abc' });
      await symlink(outside, path.join(dir, 'phone', 'link'), process.platform === 'win32' ? 'junction' : 'dir');
      expect(await fingerprintDir(path.join(dir, 'phone'), {})).toMatchObject({ count: 2, bytes: 3 });
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('stats at most 16 entries at once, those of its subfolders included, and still counts them all (L77)', async () => {
    await put(many(['phone/a', 'phone/b', 'phone/c'], 100));
    let fp = { count: 0, bytes: 0 };
    const peak = await peakLstats(async () => {
      fp = await fingerprintDir(path.join(dir, 'phone'), {});
    });
    expect({ peak, count: fp.count, bytes: fp.bytes }).toEqual({ peak: 16, count: 303, bytes: 300 });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'counts a folder it cannot list, reports it and goes on (POSIX only: mode 000 and not root; the Windows twin is an ACL deny)',
    async () => {
      await put({ 'phone/A.JPG': 'abc', 'phone/locked/B.JPG': 'defg' });
      const locked = path.join(dir, 'phone', 'locked');
      await chmod(locked, 0o000);
      try {
        const reported: string[] = [];
        const fp = await fingerprintDir(path.join(dir, 'phone'), { onUnreadable: (relpath, error) => reported.push(`${relpath} ${error}`) });
        expect({ count: fp.count, bytes: fp.bytes, reported }).toEqual({ count: 2, bytes: 3, reported: ['locked EACCES'] });
      } finally {
        await chmod(locked, 0o755);
      }
    },
  );

  it.skipIf(process.platform !== 'win32' || !ACLS_ON_TEMP)(
    'counts a folder it cannot list, reports it and goes on (Windows only: real icacls, the twin of mode 000; skipped where the temp folder keeps no access lists)',
    async () => {
      await put({ 'phone/A.JPG': 'abc', 'phone/locked/B.JPG': 'defg' });
      const locked = path.join(dir, 'phone', 'locked');
      const restore = await denyOwnAccount(locked, 'RD');
      try {
        const reported: string[] = [];
        const fp = await fingerprintDir(path.join(dir, 'phone'), { onUnreadable: (relpath, error) => reported.push(`${relpath} ${error}`) });
        expect({ count: fp.count, bytes: fp.bytes, reported }).toEqual({ count: 2, bytes: 3, reported: ['locked EPERM'] });
      } finally {
        await restore();
      }
    },
    20_000,
  );
});

describe('DropSource poll', () => {
  it('polls [] before its first walk', async () => {
    await put({ 'phone/A.JPG': 'abc' });
    expect(await make().poll()).toEqual([]);
  });

  it('polls a folder written 10 s ago as a settling drop card, with its size and revision', async () => {
    await put({ 'phone/DCIM/A.JPG': 'abc', 'phone/B.MP4': 'defg' });
    const src = make();
    await src.walkNow();
    expect(await src.poll()).toEqual([
      {
        id: 'drop-phone',
        sourceKind: 'drop', sourceInstance: 'drop',
        label: 'phone',
        model: 'Drop folder',
        fstype: 'drop',
        size: 7,
        revision: revisionOf(await fingerprintDir(path.join(dir, 'phone'), {})),
        settling: true,
      },
    ]);
  });

  it('polls settled, with its revision, once a walk finds the fingerprint unchanged for settleMs', async () => {
    await put({ 'phone/A.JPG': 'abc' });
    const src = make();
    await src.walkNow();
    await walkAfter(src, SETTLE_MS - 1);
    const before = await only(src);
    await walkAfter(src, 1);
    const after = await only(src);
    expect({ before: before.settling, settled: !('settling' in after), revision: after.revision }).toEqual({
      before: true,
      settled: true,
      revision: `1:3:${T0 - WRITTEN_AGO}`,
    });
  });

  it('keeps a folder with a growing .syncthing tmp file settling (review focus 1)', async () => {
    await put({ 'phone/IMG_1.JPG': 'abc', 'phone/.syncthing.IMG_2.JPG.tmp': 'x' });
    const src = make();
    await src.walkNow();
    /** Syncthing writes more of the file, and 20 s later the walker looks again. */
    const grow = async (): Promise<void> => {
      await appendFile(path.join(dir, 'phone', '.syncthing.IMG_2.JPG.tmp'), 'more bytes');
      await walkAfter(src, 20_000);
    };
    await grow();
    await grow();
    await grow();
    await grow();
    expect((await only(src)).settling).toBe(true);
  });

  it('reads settleMs live on every decision', async () => {
    let settleMs = SETTLE_MS;
    await put({ 'phone/A.JPG': 'abc' });
    const src = make({ settleMs: () => settleMs });
    await src.walkNow();
    await walkAfter(src, 5_000);
    const before = (await only(src)).settling;
    settleMs = 5_000;
    expect([before, (await only(src)).settling]).toEqual([true, undefined]);
  });

  it('polls a folder whose stored fingerprint matches settled at once (R279)', async () => {
    await put({ 'phone/A.JPG': 'abc' });
    await storeFingerprintOf('drop-phone', path.join(dir, 'phone'));
    const src = make();
    await src.walkNow();
    expect('settling' in (await only(src))).toBe(false);
  });

  it('times settling by a monotonic clock unless given one: a jump of the wall clock settles nothing (R348)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await put({ 'phone/A.JPG': 'abc' });
    const src = make({ now: undefined });
    await src.walkNow();
    vi.setSystemTime(Date.now() + SETTLE_MS);
    await src.walkNow();
    expect((await only(src)).settling).toBe(true);
  });

  it('settles a folder whose stored fingerprint differs like a new one', async () => {
    await put({ 'phone/A.JPG': 'abc' });
    stored.set('drop-phone', stateOf({ count: 1, bytes: 2, newest: 3 }));
    const src = make();
    await src.walkNow();
    expect((await only(src)).settling).toBe(true);
  });

  it('makes the top-level files the card drop-, named after the drop folder, and each subfolder its own card', async () => {
    await put({ 'a.jpg': 'abc', 'b.jpg': 'defg', 'phone/c.jpg': 'z' });
    const src = make();
    await src.walkNow();
    expect(await src.poll()).toEqual([
      expect.objectContaining({ id: DROP_ROOT_VOLUME_ID, label: path.basename(dir), size: 7, revision: `2:7:${T0 - WRITTEN_AGO}` }),
      expect.objectContaining({ id: 'drop-phone', label: 'phone', size: 1, revision: `1:1:${T0 - WRITTEN_AGO}` }),
    ]);
  });

  it('never makes a hidden folder a card, nor a root card from hidden files alone (R287)', async () => {
    await mkdir(path.join(dir, '.stfolder'));
    await put({ '.stignore': 'x', '.stversions/old.jpg': 'abc' });
    const src = make();
    await src.walkNow();
    const hiddenOnly = await ids(src);
    await put({ 'top.jpg': 'abc' });
    await walkAfter(src, 2_000);
    expect({ hiddenOnly, root: (await only(src)).revision }).toEqual({ hiddenOnly: [], root: `2:4:${T0 - WRITTEN_AGO}` });
  });

  it('polls a renamed folder as a new, settling card', async () => {
    await put({ 'phone/A.JPG': 'abc' });
    const src = make();
    await src.walkNow();
    await walkAfter(src, SETTLE_MS);
    await rename(path.join(dir, 'phone'), path.join(dir, 'pixel'));
    await walkAfter(src, 2_000);
    expect((await src.poll()).map((d) => [d.id, d.settling])).toEqual([['drop-pixel', true]]);
  });

  it('drops a deleted folder at the next tick, though it is not due for a walk (R286)', async () => {
    await put({ 'phone/A.JPG': 'abc' });
    await storeFingerprintOf('drop-phone', path.join(dir, 'phone'));
    const src = make();
    await src.walkNow();
    const before = await ids(src);
    await rm(path.join(dir, 'phone'), { recursive: true });
    await walkAfter(src, 2_000);
    expect({ before, after: await ids(src) }).toEqual({ before: ['drop-phone'], after: [] });
  });

  it('polls no card for a folder deleted between the listing and its first walk, with no "Settling…" at 0 B and no log (R351)', async () => {
    await put({ 'phone/A.JPG': 'abc', 'pixel/B.JPG': 'abc' });
    failReaddir(path.join(dir, 'phone'), 'ENOENT');
    const src = make();
    await src.walkNow();
    expect({ ids: await ids(src), logs }).toEqual({ ids: ['drop-pixel'], logs: [] });
  });

  it('polls a walked card as its last walk left it when its folder is deleted between the listing and the walk (R351)', async () => {
    await put({ 'phone/A.JPG': 'abc' });
    const src = make();
    await src.walkNow();
    const before = await src.poll();
    failReaddir(path.join(dir, 'phone'), 'ENOENT');
    await walkAfter(src, 2_000);
    expect({ after: await src.poll(), logs }).toEqual({ after: before, logs: [] });
  });

  it('keeps its cards, unwalked, through up to three failed listings of the drop folder in a row, logging each streak once (R349)', async () => {
    await put({ 'phone/A.JPG': 'abc', 'pixel/B.JPG': 'abc' });
    const walks: number[] = [];
    const src = make({
      fingerprint: (folder, opts) => {
        walks.push(clock - T0);
        return fingerprintDir(folder, opts);
      },
    });
    await src.walkNow();
    const before = await src.poll();
    const polls: DeviceInfo[][] = [];
    /** `ticks` ticks while the drop folder cannot be listed, then one once it can. */
    const outage = async (ticks: number): Promise<void> => {
      failReaddir(dir, 'EIO');
      for (let n = 0; n < ticks; n++) {
        await walkAfter(src, 2_000);
        polls.push(await src.poll());
      }
      readdirAgain();
      await walkAfter(src, 2_000);
      polls.push(await src.poll());
    };
    await outage(2);
    await outage(3);
    const kept = `drop: cannot read the drop folder ${dir}: EIO; keeping its 2 cards for up to 3 ticks`;
    expect({ polls, walks, logs }).toEqual({
      polls: Array.from({ length: 7 }, () => before),
      // Walked at the start and once the folder lists again, never during an outage.
      walks: [0, 0, 6_000, 6_000, 14_000, 14_000],
      logs: [kept, kept],
    });
  });

  it('drops its cards at the fourth failed listing of the drop folder in a row, and says so once (R349)', async () => {
    await put({ 'phone/A.JPG': 'abc' });
    const src = make();
    await src.walkNow();
    failReaddir(dir, 'EIO');
    const kept: string[][] = [];
    for (let n = 0; n < 3; n++) {
      await walkAfter(src, 2_000);
      kept.push(await ids(src));
    }
    await walkAfter(src, 2_000);
    const dropped = await ids(src);
    await walkAfter(src, 2_000);
    expect({ kept, dropped, logs }).toEqual({
      kept: [['drop-phone'], ['drop-phone'], ['drop-phone']],
      dropped: [],
      logs: [
        `drop: cannot read the drop folder ${dir}: EIO; keeping its 1 card for up to 3 ticks`,
        `drop: still cannot read the drop folder ${dir}: EIO; dropping its 1 card until it can be read`,
      ],
    });
  });

  it('drops its cards at once when the drop folder itself is gone (ENOENT), as a deleted card folder goes', async () => {
    const drop = path.join(dir, 'drop');
    await put({ 'drop/phone/A.JPG': 'abc' });
    const src = make({ dir: drop });
    await src.walkNow();
    await rm(drop, { recursive: true });
    await walkAfter(src, 2_000);
    expect({ ids: await ids(src), logs }).toEqual({ ids: [], logs: [`drop: cannot read the drop folder ${drop}: ENOENT`] });
  });

  it('polls [] for a missing drop folder and logs it once while it stays missing', async () => {
    const src = make({ dir: path.join(dir, 'nope') });
    await src.walkNow();
    await walkAfter(src, 2_000);
    expect({ devices: await src.poll(), logs: logs.length }).toEqual({ devices: [], logs: 1 });
  });

  it('logs a missing drop folder again after it was back for a while', async () => {
    const drop = path.join(dir, 'drop');
    const src = make({ dir: drop });
    await src.walkNow();
    await mkdir(drop);
    await walkAfter(src, 2_000);
    await rm(drop, { recursive: true });
    await walkAfter(src, 2_000);
    expect(logs).toHaveLength(2);
  });

  it('answers at once from the last walk while a slow walk (a 2 s stubbed fingerprint) runs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await put({ 'phone/A.JPG': 'abc' });
    let slow = false;
    let started = (): void => {};
    const slowWalkStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const src = make({
      fingerprint: async (folder, opts) => {
        if (slow) {
          started();
          await new Promise((resolve) => setTimeout(resolve, 2_000));
        }
        return fingerprintDir(folder, opts);
      },
    });
    await src.walkNow();
    slow = true;
    clock += 2_000;
    const walking = src.walkNow();
    await slowWalkStarted;
    const askedAt = process.hrtime.bigint();
    const devices = await src.poll();
    const ms = Number(process.hrtime.bigint() - askedAt) / 1e6;
    await vi.advanceTimersByTimeAsync(2_000);
    await walking;
    expect({ ids: devices.map((d) => d.id), fast: ms < 50 }).toEqual({ ids: ['drop-phone'], fast: true });
  });
});

describe('DropSource walker', () => {
  /** A source whose walks are recorded: the clock offset (from T0) of each folder walk. */
  function counted(patch: Partial<DropSourceDeps> = {}): { src: DropSource; walks: number[] } {
    const walks: number[] = [];
    const src = make({
      fingerprint: (folder, opts) => {
        walks.push(clock - T0);
        return fingerprintDir(folder, opts);
      },
      ...patch,
    });
    return { src, walks };
  }

  it('walks a settling folder on every tick, then a settled one only once rescanMs has passed (R289)', async () => {
    await put({ 'phone/A.JPG': 'abc' });
    const { src, walks } = counted();
    await src.walkNow();
    await walkAfter(src, 2_000);
    await walkAfter(src, SETTLE_MS - 2_000);
    await walkAfter(src, 2_000);
    await walkAfter(src, RESCAN_MS - 2_001);
    await walkAfter(src, 1);
    expect(walks).toEqual([0, 2_000, SETTLE_MS, SETTLE_MS + RESCAN_MS]);
  });

  it('puts a folder changed at a rescan back to settling, walked on every tick again (R289)', async () => {
    await put({ 'phone/A.JPG': 'abc' });
    await storeFingerprintOf('drop-phone', path.join(dir, 'phone'));
    const { src, walks } = counted();
    await src.walkNow();
    await put({ 'phone/B.JPG': 'new' });
    await walkAfter(src, RESCAN_MS);
    const settling = (await only(src)).settling;
    await walkAfter(src, 2_000);
    expect({ settling, walks }).toEqual({ settling: true, walks: [0, RESCAN_MS, RESCAN_MS + 2_000] });
  });

  it('reads rescanMs live on every decision', async () => {
    let rescanMs = RESCAN_MS;
    await put({ 'phone/A.JPG': 'abc' });
    await storeFingerprintOf('drop-phone', path.join(dir, 'phone'));
    const { src, walks } = counted({ rescanMs: () => rescanMs });
    await src.walkNow();
    await walkAfter(src, 30_000);
    rescanMs = 30_000;
    await walkAfter(src, 0);
    expect(walks).toEqual([0, 30_000]);
  });

  it('walks one card at a time, so a tick too stats at most 16 entries at once (L77)', async () => {
    await put(many(['phone', 'pixel'], 100));
    const src = make();
    const peak = await peakLstats(() => src.walkNow());
    expect({ peak, cards: (await src.poll()).map((d) => [d.id, d.size]) }).toEqual({
      peak: 16,
      cards: [
        ['drop-phone', 100],
        ['drop-pixel', 100],
      ],
    });
  });

  it('joins a walk in flight instead of starting a second one', async () => {
    await put({ 'phone/A.JPG': 'abc' });
    const { src, walks } = counted();
    await Promise.all([src.walkNow(), src.walkNow()]);
    expect(walks).toEqual([0]);
  });

  it('logs the unreadable entries of a walk in one line, naming five at most', async () => {
    await put({ 'phone/A.JPG': 'abc', 'pixel/B.JPG': 'abc' });
    const src = make({
      fingerprint: (folder, opts) => {
        const count = path.basename(folder) === 'phone' ? 2 : 7;
        for (let n = 1; n <= count; n++) opts.onUnreadable?.(`${n}.JPG`, 'EIO');
        return Promise.resolve({ count, bytes: 0, newest: 0 });
      },
    });
    await src.walkNow();
    expect(logs.toSorted(compareCodeUnits)).toEqual([
      `drop: ${path.join(dir, 'phone')}: unreadable, counted as empty: 1.JPG (EIO), 2.JPG (EIO)`,
      `drop: ${path.join(dir, 'pixel')}: unreadable, counted as empty: 1.JPG (EIO), 2.JPG (EIO), 3.JPG (EIO), 4.JPG (EIO), 5.JPG (EIO) and 2 more`,
    ]);
  });

  it("logs a card's unreadable entries again only when they change, and once when none is left", async () => {
    await put({ 'phone/A.JPG': 'abc' });
    let unreadable = ['DCIM/2.JPG', 'DCIM/1.JPG'];
    const src = make({
      fingerprint: (_folder, opts) => {
        for (const relpath of unreadable) opts.onUnreadable?.(relpath, 'EIO');
        return Promise.resolve({ count: 2, bytes: 0, newest: 0 });
      },
    });
    await src.walkNow();
    unreadable = ['DCIM/1.JPG', 'DCIM/2.JPG'];
    await walkAfter(src, 2_000);
    unreadable = ['DCIM/1.JPG', 'DCIM/3.JPG'];
    await walkAfter(src, 2_000);
    unreadable = [];
    await walkAfter(src, 2_000);
    await walkAfter(src, 2_000);
    const phone = path.join(dir, 'phone');
    expect(logs).toEqual([
      `drop: ${phone}: unreadable, counted as empty: DCIM/1.JPG (EIO), DCIM/2.JPG (EIO)`,
      `drop: ${phone}: unreadable, counted as empty: DCIM/1.JPG (EIO), DCIM/3.JPG (EIO)`,
      `drop: ${phone}: every entry is readable again`,
    ]);
  });

  it('keeps what the last walk found when a walk fails, and logs it', async () => {
    await put({ 'phone/A.JPG': 'abc' });
    let fail = false;
    const src = make({ fingerprint: (folder, opts) => (fail ? Promise.reject(new Error('EIO: i/o error')) : fingerprintDir(folder, opts)) });
    await src.walkNow();
    const before = await src.poll();
    fail = true;
    await walkAfter(src, 2_000);
    expect({ after: await src.poll(), logs }).toEqual({ after: before, logs: [`drop: cannot walk ${path.join(dir, 'phone')}: EIO: i/o error`] });
  });

  it('start() walks at once, then every tickMs, until stop()', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await put({ 'phone/A.JPG': 'abc' });
    const { src, walks } = counted({ tickMs: () => 1_000 });
    src.start();
    src.start();
    const timers = vi.getTimerCount();
    await src.walkNow();
    vi.advanceTimersByTime(1_000);
    await src.walkNow();
    await src.stop();
    expect({ timers, walks: walks.length, after: vi.getTimerCount() }).toEqual({ timers: 1, walks: 2, after: 0 });
  });

  it('reads tickMs before each tick, so a new interval applies from the next tick on, without a restart (R354)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let tickMs = 1_000;
    const src = make({ tickMs: () => tickMs });
    const ticks = vi.spyOn(src, 'walkNow');
    src.start();
    vi.advanceTimersByTime(1_000);
    tickMs = 5_000;
    // The tick due at 2 s was set at the old interval; it sets the one after it at the new one.
    vi.advanceTimersByTime(1_000);
    vi.advanceTimersByTime(4_999);
    const before = ticks.mock.calls.length;
    vi.advanceTimersByTime(1);
    const after = ticks.mock.calls.length;
    await src.walkNow();
    await src.stop();
    expect({ before, after }).toEqual({ before: 3, after: 4 });
  });

  it("never lets the walker's timer keep the process alive", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const set = vi.spyOn(globalThis, 'setTimeout');
    const src = make({ tickMs: () => 1_000 });
    src.start();
    vi.advanceTimersByTime(2_000);
    await src.walkNow();
    await src.stop();
    const refs = set.mock.results.map((r) => (r.value as NodeJS.Timeout).hasRef());
    set.mockRestore();
    expect(refs).toEqual([false, false, false]);
  });

  it('stop() waits at most 10 s for a walk that never ends, then resolves and logs it (R353)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await put({ 'phone/A.JPG': 'abc' });
    let started = (): void => {};
    const hung = new Promise<void>((resolve) => {
      started = resolve;
    });
    const src = make({
      fingerprint: () => {
        started();
        return new Promise<never>(() => {});
      },
    });
    void src.walkNow();
    await hung;
    let stopped = false;
    const stopping = src.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(9_999);
    const early = stopped;
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect({ early, logs }).toEqual({ early: false, logs: ['drop: walk still running after 10 s, shutting down anyway'] });
  });

  it('stop() resolves only once the walk in flight has ended, so it never meets the closed database (L116)', async () => {
    await put({ 'phone/A.JPG': 'abc', 'pixel/B.JPG': 'abc' });
    /** The shutdown closes the database once the walker's stop has resolved. */
    let closed = false;
    let slow = false;
    let started = (): void => {};
    const slowWalkStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release = (): void => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const src = make({
      storedState: (volumeId) => {
        if (closed) throw new Error('The database connection is not open');
        return stored.get(volumeId);
      },
      fingerprint: async (folder, opts) => {
        if (slow) {
          started();
          await released;
        }
        return fingerprintDir(folder, opts);
      },
    });
    await src.walkNow();
    slow = true;
    clock += 2_000;
    const order: string[] = [];
    const walking = src.walkNow().then(() => {
      order.push('walked');
    });
    await slowWalkStarted;
    const stopping = (async () => {
      await src.stop();
      order.push('stopped');
      closed = true;
    })();
    release();
    await Promise.all([walking, stopping]);
    expect({ order, logs }).toEqual({ order: ['walked', 'stopped'], logs: [] });
  });
});

describe('DropSource marker file (.aim-ready)', () => {
  it('settles a marked folder on the first tick, before settleMs', async () => {
    await put({ 'phone/A.JPG': 'abc', 'phone/.aim-ready': '' });
    const src = make();
    await src.walkNow();
    expect('settling' in (await only(src))).toBe(false);
  });

  it('settles a marked folder whose fingerprint differs at every walk', async () => {
    await put({ 'phone/A.JPG': 'abc', 'phone/.aim-ready': '' });
    let bytes = 0;
    const src = make({ fingerprint: () => Promise.resolve({ count: 2, bytes: (bytes += 100), newest: T0 - WRITTEN_AGO }) });
    await src.walkNow();
    const first = await only(src);
    await walkAfter(src, RESCAN_MS);
    const second = await only(src);
    expect({ settling: [first.settling, second.settling], sizes: [first.size, second.size] }).toEqual({ settling: [undefined, undefined], sizes: [100, 200] });
  });

  it('keeps an unmarked folder settling in the same situation', async () => {
    await put({ 'phone/A.JPG': 'abc' });
    const src = make();
    await src.walkNow();
    await put({ 'phone/B.JPG': 'new' });
    await walkAfter(src, 2_000);
    expect((await only(src)).settling).toBe(true);
  });

  it('settles a folder on the tick that sees the marker, whatever it held before', async () => {
    await put({ 'phone/A.JPG': 'abc' });
    const src = make();
    await src.walkNow();
    const before = (await only(src)).settling;
    await put({ 'phone/.aim-ready': '' });
    await walkAfter(src, 2_000);
    expect({ before, after: 'settling' in (await only(src)) }).toEqual({ before: true, after: false });
  });

  it('is not fooled by a marker in a folder below the top, a marker folder or a name that only starts with it', async () => {
    await put({ 'phone/A.JPG': 'abc', 'phone/DCIM/.aim-ready': '', 'phone/.aim-ready.tmp': '', 'phone/.aim-ready-not/x': 'y' });
    const src = make();
    await src.walkNow();
    expect((await only(src)).settling).toBe(true);
  });

  it('settles the drop folder root card by a marker beside its files', async () => {
    await put({ 'a.jpg': 'abc', '.aim-ready': '' });
    const src = make();
    await src.walkNow();
    const root = (await src.poll()).find((d) => d.id === DROP_ROOT_VOLUME_ID)!;
    expect('settling' in root).toBe(false);
  });

  it('never makes a card of the marker itself, in the drop folder', async () => {
    await put({ '.aim-ready': '' });
    const src = make();
    await src.walkNow();
    expect(await ids(src)).toEqual([]);
  });

  it('does not list the marker as a file of the job, at the top of a folder card or of the root card', async () => {
    await put({ 'phone/DCIM/A.JPG': 'abc', 'phone/.aim-ready': '', 'phone/DCIM/.aim-ready': '', 'a.jpg': 'z', '.aim-ready': '' });
    const src = make();
    await src.walkNow();
    const devices = await src.poll();
    const files = await Promise.all(devices.map(async (d) => [d.id, await listed(await src.open(d))] as const));
    expect(Object.fromEntries(files)).toEqual({
      [DROP_ROOT_VOLUME_ID]: ['a.jpg'],
      'drop-phone': ['DCIM/.aim-ready', 'DCIM/A.JPG'],
    });
  });

  it('never removes the marker, and settles each rescan of a marked folder at once', async () => {
    await put({ 'phone/A.JPG': 'abc', 'phone/.aim-ready': '' });
    await storeFingerprintOf('drop-phone', path.join(dir, 'phone'));
    const src = make();
    await src.walkNow();
    await put({ 'phone/B.JPG': 'new' });
    await walkAfter(src, RESCAN_MS);
    const info = await only(src);
    expect({ settled: !('settling' in info), marker: await readdir(path.join(dir, 'phone')) }).toEqual({
      settled: true,
      marker: expect.arrayContaining(['.aim-ready']) as string[],
    });
  });

  it('is ignored in continuous mode: the card settles by its polls', async () => {
    await put({ 'cam1/A.JPG': 'abc', 'cam1/.aim-ready': '' });
    const src = make({ continuousMs: 60_000 });
    await src.walkNow();
    const first = (await only(src)) as DropDeviceInfo;
    const files = await listed(await src.open(first));
    expect({ settling: first.settling, note: first.note, files }).toEqual({ settling: true, note: undefined, files: [] });
  });
});

describe('DropSource open', () => {
  it('reads a folder card in place as a drop session, never gated by DCIM', async () => {
    await put({ 'phone/DCIM/A.JPG': 'abc', 'phone/notes.txt': 'n' });
    const src = make();
    await src.walkNow();
    const session = await src.open(await only(src));
    expect({ kind: session.kind, root: session.root, dcim: await session.hasCameraFolders(), files: await listed(session) }).toEqual({
      kind: 'drop',
      root: path.join(dir, 'phone'),
      dcim: true,
      files: ['DCIM/A.JPG', 'notes.txt'],
    });
  });

  it("lists only the top-level files in the root card's session", async () => {
    await put({ 'a.jpg': 'abc', 'b.jpg': 'defg', 'phone/c.jpg': 'z' });
    const src = make();
    await src.walkNow();
    const root = (await src.poll()).find((d) => d.id === DROP_ROOT_VOLUME_ID)!;
    const session = await src.open(root);
    expect({ kind: session.kind, root: session.root, files: await listed(session) }).toEqual({ kind: 'drop', root: dir, files: ['a.jpg', 'b.jpg'] });
  });
});

describe('DropSource in continuous mode (a folder that keeps receiving files)', () => {
  const INTERVAL_MS = 60_000;
  const continuous = (patch: Partial<DropSourceDeps> = {}): DropSource => make({ continuousMs: INTERVAL_MS, ...patch });

  /** Appends to a file, which moves its size and its mtime, as a camera still writing it does. */
  const grow = (relpath: string, content: string): Promise<void> => appendFile(path.join(dir, ...relpath.split('/')), content);

  /** The files the card's session lists, the session opened as a job opens it. */
  async function sessionFiles(src: DropSource, id = 'drop-cam1'): Promise<string[]> {
    const info = (await src.poll()).find((d) => d.id === id)!;
    return listed(await src.open(info));
  }

  /** The note the poll gives the one card. */
  async function noteOf(src: DropSource): Promise<string | undefined> {
    return ((await only(src)) as DropDeviceInfo).note;
  }

  it('polls the card settling after its first walk', async () => {
    await put({ 'cam1/A.JPG': 'abc' });
    const src = continuous();
    await src.walkNow();
    expect((await only(src)).settling).toBe(true);
  });

  it('polls the card settled after its second walk, its revision and size those of the ready files', async () => {
    await put({ 'cam1/A.JPG': 'abc' });
    const src = continuous();
    await src.walkNow();
    await walkAfter(src, INTERVAL_MS);
    const info = await only(src);
    expect({ settling: info.settling, revision: info.revision, size: info.size }).toEqual({
      settling: undefined,
      revision: `1:3:${T0 - WRITTEN_AGO}`,
      size: 3,
    });
  });

  it('lists no file for a session opened after the first walk: nothing has held for two polls yet', async () => {
    await put({ 'cam1/A.JPG': 'abc' });
    const src = continuous();
    await src.walkNow();
    expect(await sessionFiles(src)).toEqual([]);
  });

  it('does not list a file whose size changed between two polls: a file still growing is not imported', async () => {
    await put({ 'cam1/A.JPG': 'abc' });
    const src = continuous();
    await src.walkNow();
    await grow('cam1/A.JPG', 'def');
    await walkAfter(src, INTERVAL_MS);
    expect(await sessionFiles(src)).toEqual([]);
  });

  it('lists a file once its size and mtime have held for two polls', async () => {
    await put({ 'cam1/A.JPG': 'abc' });
    const src = continuous();
    await src.walkNow();
    await grow('cam1/A.JPG', 'def');
    await walkAfter(src, INTERVAL_MS);
    await walkAfter(src, INTERVAL_MS);
    expect(await sessionFiles(src)).toEqual(['A.JPG']);
  });

  it('refuses a file that grew after the last poll though the poll called it ready', async () => {
    await put({ 'cam1/A.JPG': 'abc' });
    const src = continuous();
    await src.walkNow();
    await walkAfter(src, INTERVAL_MS);
    const info = await only(src);
    await grow('cam1/A.JPG', 'def');
    expect(await listed(await src.open(info))).toEqual([]);
  });

  it('lists the ready files and leaves out the one still growing in the same folder', async () => {
    await put({ 'cam1/A.JPG': 'abc', 'cam1/B.JPG': 'xyz' });
    const src = continuous();
    await src.walkNow();
    await grow('cam1/B.JPG', 'more');
    await walkAfter(src, INTERVAL_MS);
    expect(await sessionFiles(src)).toEqual(['A.JPG']);
  });

  it('lists a file that arrived while a job ran in the next batch', async () => {
    await put({ 'cam1/A.JPG': 'abc' });
    const src = continuous();
    await src.walkNow();
    await walkAfter(src, INTERVAL_MS);
    const firstBatch = await sessionFiles(src);
    await put({ 'cam1/B.JPG': 'def' });
    await walkAfter(src, INTERVAL_MS);
    await walkAfter(src, INTERVAL_MS);
    expect({ firstBatch, nextBatch: await sessionFiles(src) }).toEqual({ firstBatch: ['A.JPG'], nextBatch: ['A.JPG', 'B.JPG'] });
  });

  it('keeps the revision while a new file settles and changes it once the file is ready, which is when the manager offers the card again', async () => {
    await put({ 'cam1/A.JPG': 'abc' });
    const src = continuous();
    await src.walkNow();
    await walkAfter(src, INTERVAL_MS);
    const before = (await only(src)).revision;
    await put({ 'cam1/B.JPG': 'def' });
    await walkAfter(src, INTERVAL_MS);
    const whileSettling = (await only(src)).revision;
    await walkAfter(src, INTERVAL_MS);
    expect({ whileSettling, ready: (await only(src)).revision }).toEqual({ whileSettling: before, ready: `2:6:${T0 + INTERVAL_MS - WRITTEN_AGO}` });
  });

  it('keeps a hidden in-flight file (.pureftpd-upload.*) out of the ready files and the revision', async () => {
    await put({ 'cam1/A.JPG': 'abc', 'cam1/.pureftpd-upload.1': 'partial' });
    const src = continuous();
    await src.walkNow();
    await walkAfter(src, INTERVAL_MS);
    expect({ files: await sessionFiles(src), revision: (await only(src)).revision }).toEqual({ files: ['A.JPG'], revision: `1:3:${T0 - WRITTEN_AGO}` });
  });

  it("lists only the ready top-level files in the root card's session", async () => {
    await put({ 'a.jpg': 'abc', 'cam1/c.jpg': 'z' });
    const src = continuous();
    await src.walkNow();
    await walkAfter(src, INTERVAL_MS);
    expect(await sessionFiles(src, DROP_ROOT_VOLUME_ID)).toEqual(['a.jpg']);
  });

  it('walks a card once every continuous interval, not on every tick', async () => {
    await put({ 'cam1/A.JPG': 'abc' });
    const walks: number[] = [];
    const src = continuous({
      files: (folder, opts) => {
        walks.push(clock - T0);
        return listFiles(folder, opts);
      },
    });
    await src.walkNow();
    await walkAfter(src, 2_000);
    await walkAfter(src, INTERVAL_MS - 2_001);
    await walkAfter(src, 1);
    await walkAfter(src, 2_000);
    await walkAfter(src, INTERVAL_MS - 2_000);
    expect(walks).toEqual([0, INTERVAL_MS, 2 * INTERVAL_MS]);
  });

  it('notes the files ready for the next batch and those still settling', async () => {
    await put({ 'cam1/A.JPG': 'abc', 'cam1/B.JPG': 'def' });
    const src = continuous();
    await src.walkNow();
    await walkAfter(src, INTERVAL_MS);
    await put({ 'cam1/C.JPG': 'ghi', 'cam1/D.JPG': 'jkl' });
    await walkAfter(src, INTERVAL_MS);
    expect(await noteOf(src)).toBe('Receiving — 2 ready, 2 settling');
  });

  it('counts the files a job opened the card with as no longer ready for the next batch', async () => {
    await put({ 'cam1/A.JPG': 'abc', 'cam1/B.JPG': 'def' });
    const src = continuous();
    await src.walkNow();
    await walkAfter(src, INTERVAL_MS);
    await put({ 'cam1/C.JPG': 'ghi' });
    await walkAfter(src, INTERVAL_MS);
    await sessionFiles(src);
    expect(await noteOf(src)).toBe('Receiving — 0 ready, 1 settling');
  });

  it('has no note while no file is settling', async () => {
    await put({ 'cam1/A.JPG': 'abc' });
    const src = continuous();
    await src.walkNow();
    await walkAfter(src, INTERVAL_MS);
    expect(await noteOf(src)).toBeUndefined();
  });

  describe('a job that ended (376)', () => {
    /** A card with A and B ready, a job opened on it. */
    async function opened(): Promise<DropSource> {
      await put({ 'cam1/A.JPG': 'abc', 'cam1/B.JPG': 'def' });
      const src = continuous();
      await src.walkNow();
      await walkAfter(src, INTERVAL_MS);
      await put({ 'cam1/C.JPG': 'ghi' });
      await walkAfter(src, INTERVAL_MS);
      await sessionFiles(src);
      return src;
    }

    it.each(['failed', 'cancelled', 'partial'] as const)('counts the files a %s job opened the card with as ready again', async (status) => {
      const src = await opened();
      expect(await noteOf(src)).toBe('Receiving — 0 ready, 1 settling');
      src.jobEnded((await only(src)) as DeviceInfo, status);
      expect(await noteOf(src)).toBe('Receiving — 2 ready, 1 settling');
    });

    it('keeps them as imported when the job succeeded', async () => {
      const src = await opened();
      src.jobEnded((await only(src)) as DeviceInfo, 'success');
      expect(await noteOf(src)).toBe('Receiving — 0 ready, 1 settling');
    });

    it('is ignored for a card that was not opened', async () => {
      const src = await opened();
      src.jobEnded({ id: 'drop-other', sourceKind: 'drop', sourceInstance: 'drop' }, 'failed');
      expect(await noteOf(src)).toBe('Receiving — 0 ready, 1 settling');
    });
  });

  describe('a card whose files changed but every one is already imported (R543)', () => {
    /** A and B ready, a job opened on both and succeeded: they are imported. */
    async function imported(): Promise<DropSource> {
      await put({ 'cam1/A.JPG': 'abc', 'cam1/B.JPG': 'def' });
      const src = continuous();
      await src.walkNow();
      await walkAfter(src, INTERVAL_MS);
      await sessionFiles(src);
      return src;
    }

    it('keeps the revision when a file goes, so the manager offers the card no more', async () => {
      const src = await imported();
      const before = (await only(src)).revision;
      await rm(path.join(dir, 'cam1', 'B.JPG'));
      await walkAfter(src, INTERVAL_MS);
      expect((await only(src)).revision).toBe(before);
    });

    it('says so in one line, however many polls follow', async () => {
      const src = await imported();
      await rm(path.join(dir, 'cam1', 'B.JPG'));
      await walkAfter(src, INTERVAL_MS);
      await walkAfter(src, INTERVAL_MS);
      await walkAfter(src, INTERVAL_MS);
      expect(logs).toEqual([`drop: ${path.join(dir, 'cam1')}: its files changed but every one was already imported, so no job is started`]);
    });

    it('changes the revision as soon as a file that no job has had is ready', async () => {
      const src = await imported();
      const before = (await only(src)).revision;
      await rm(path.join(dir, 'cam1', 'B.JPG'));
      await walkAfter(src, INTERVAL_MS);
      await put({ 'cam1/C.JPG': 'ghi' });
      await walkAfter(src, INTERVAL_MS);
      await walkAfter(src, INTERVAL_MS);
      expect((await only(src)).revision).not.toBe(before);
    });

    it('changes the revision for a file that grew since the job had it: its stamp is not the one offered', async () => {
      const src = await imported();
      const before = (await only(src)).revision;
      await grow('cam1/A.JPG', 'more');
      await walkAfter(src, INTERVAL_MS);
      await walkAfter(src, INTERVAL_MS);
      expect((await only(src)).revision).not.toBe(before);
    });

    it('offers the card again after a failed job, whose files were not imported', async () => {
      const src = await imported();
      const before = (await only(src)).revision;
      src.jobEnded((await only(src)) as DeviceInfo, 'failed');
      await rm(path.join(dir, 'cam1', 'B.JPG'));
      await walkAfter(src, INTERVAL_MS);
      expect([(await only(src)).revision === before, logs]).toEqual([false, []]);
    });
  });

  it('leaves a folder without continuous mode settling by the folder fingerprint, with no note', async () => {
    await put({ 'cam1/A.JPG': 'abc' });
    const src = make();
    await src.walkNow();
    await walkAfter(src, INTERVAL_MS);
    expect({ settled: (await only(src)).settling, note: await noteOf(src) }).toEqual({ settled: undefined, note: undefined });
  });
});

describe('DropSource after import (Task 137)', () => {
  const INTERVAL_MS = 60_000;
  const row = (relpath: string, size: number, status = 'imported'): AfterImportRow => ({ relpath, size, mtime: T0 - WRITTEN_AGO, status, reason: null, landed: true });
  const treeOf = async (root = dir): Promise<string[]> =>
    (await readdir(root, { recursive: true, withFileTypes: true }))
      .filter((e) => e.isFile())
      .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
      .sort(compareCodeUnits);

  /** A settled card `cam1` holding the files `put` wrote. */
  async function settledSource(patch: Partial<DropSourceDeps> = {}): Promise<DropSource> {
    const src = make(patch);
    await src.walkNow();
    await walkAfter(src, SETTLE_MS);
    return src;
  }

  /** The step for the one card, told the revision its job opened it at (what the poll reports now). */
  async function step(src: DropSource, rows: AfterImportRow[], policy: 'move' | 'delete' = 'move') {
    const info = await only(src);
    return src.afterImport(info, rows, policy, info.revision);
  }

  it('moves what the job landed, and answers the revision of what is left, which the poll now reports', async () => {
    await put({ 'cam1/A.JPG': 'abc', 'cam1/B.JPG': 'defg', 'cam1/notes.txt': 'n' });
    const src = await settledSource();
    const out = await step(src, [row('A.JPG', 3), row('B.JPG', 4)]);
    expect(out).toMatchObject({ handled: 2, stayed: 0, cardRemoved: false, taken: { count: 2, bytes: 7 } });
    expect(await treeOf()).toEqual(['.aim-done/cam1/A.JPG', '.aim-done/cam1/B.JPG', 'cam1/notes.txt']);
    const left = await fingerprintDir(path.join(dir, 'cam1'), {});
    expect(out.revision).toBe(revisionOf(left));
    expect((await only(src)).revision).toBe(out.revision);
  });

  it('counts the folders and the junk it removes among what it took, so the revision still matches', async () => {
    await put({ 'cam1/DCIM/100/A.JPG': 'abc', 'cam1/DCIM/100/.DS_Store': 'xx', 'cam1/B.JPG': 'd' });
    const src = await settledSource();
    const out = await step(src, [row('DCIM/100/A.JPG', 3)]);
    expect(out).toMatchObject({ handled: 1, taken: { count: 4, bytes: 5 } });
    expect(out.revision).toBe(revisionOf(await fingerprintDir(path.join(dir, 'cam1'), {})));
  });

  it('removes the card folder it emptied, and the card leaves the poll at once', async () => {
    await put({ 'cam1/DCIM/A.JPG': 'abc', 'cam1/.aim-ready': '' });
    const src = await settledSource();
    const out = await step(src, [row('DCIM/A.JPG', 3)], 'delete');
    expect(out).toMatchObject({ handled: 1, cardRemoved: true, revision: undefined });
    expect(await src.poll()).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("uses the instance's done folder name", async () => {
    await put({ 'cam1/A.JPG': 'abc', 'cam1/B.JPG': 'x' });
    const src = await settledSource({ doneDir: '.imported' });
    await step(src, [row('A.JPG', 3)]);
    expect(await treeOf()).toEqual(['.imported/cam1/A.JPG', 'cam1/B.JPG']);
  });

  it("moves the root card's files to <done>/<relpath> and keeps the drop folder", async () => {
    await put({ 'top.JPG': 'abc', 'cam1/B.JPG': 'x' });
    const src = await settledSource();
    const rootInfo = (await src.poll()).find((d) => d.id === DROP_ROOT_VOLUME_ID)!;
    const out = await src.afterImport(rootInfo, [row('top.JPG', 3)], 'move', rootInfo.revision);
    expect(out).toMatchObject({ handled: 1, cardRemoved: false });
    expect(out.revision).toBeDefined();
    expect(await treeOf()).toEqual(['.aim-done/top.JPG', 'cam1/B.JPG']);
    await walkAfter(src, 1);
    expect(await ids(src)).toEqual(['drop-cam1']);
  });

  it('touches nothing for a job whose rows landed no file', async () => {
    await put({ 'cam1/A.JPG': 'abc' });
    const src = await settledSource();
    const out = await step(src, [row('A.JPG', 3, 'failed')], 'delete');
    expect(out).toMatchObject({ handled: 0, stayed: 0 });
    expect(out.revision).toBeUndefined();
    expect(await treeOf()).toEqual(['cam1/A.JPG']);
  });

  describe.each(['move', 'delete'] as const)('a file that arrives (%s, R703)', (policy) => {
    it('while the job runs is not stored as seen: no revision is vouched for, and the walker reports the folder as changed', async () => {
      await put({ 'cam1/A.JPG': 'abc', 'cam1/B.JPG': 'x' });
      const src = await settledSource();
      const info = await only(src);
      await put({ 'cam1/NEW.JPG': 'newcomer' });
      const out = await src.afterImport(info, [row('A.JPG', 3)], policy, info.revision);
      expect(out.handled).toBe(1);
      expect(out.revision).toBeUndefined();
      expect((await only(src)).revision).not.toBe(info.revision);
    });

    it('during the step itself is not vouched for either', async () => {
      await put({ 'cam1/A.JPG': 'abc', 'cam1/B.JPG': 'x' });
      let armed = false;
      let calls = 0;
      const src = await settledSource({
        fingerprint: async (folder, opts) => {
          if (armed) calls += 1;
          // The walk after the step (the first since arming) finds a file that was not there when the job opened the folder.
          if (calls === 1) await put({ 'cam1/LATE.JPG': 'late' });
          return fingerprintDir(folder, opts);
        },
      });
      const info = await only(src);
      armed = true;
      const out = await src.afterImport(info, [row('A.JPG', 3)], policy, info.revision);
      expect(out.handled).toBe(1);
      expect(out.revision).toBeUndefined();
    });
  });

  describe.each(['move', 'delete'] as const)('a file already gone at the step, renamed into the export by the exporter (%s, R703)', (policy) => {
    it('is counted as taken at the size the job read, so the revision is still vouched for: no second job', async () => {
      await put({ 'cam1/A.JPG': 'abc', 'cam1/B.JPG': 'defg', 'cam1/notes.txt': 'n' });
      const src = await settledSource();
      const info = await only(src);
      await rm(path.join(dir, 'cam1', 'A.JPG'));
      const out = await src.afterImport(info, [row('A.JPG', 3), row('B.JPG', 4)], policy, info.revision);
      expect(out).toMatchObject({ handled: 2, gone: 1, taken: { count: 2, bytes: 7 } });
      expect(out.summary).toContain('1 file already gone');
      expect(out.revision).toBe(revisionOf(await fingerprintDir(path.join(dir, 'cam1'), {})));
      expect((await only(src)).revision).toBe(out.revision);
    });

    it('still catches a file that arrived during the job', async () => {
      await put({ 'cam1/A.JPG': 'abc', 'cam1/B.JPG': 'defg' });
      const src = await settledSource();
      const info = await only(src);
      await rm(path.join(dir, 'cam1', 'A.JPG'));
      await put({ 'cam1/NEW.JPG': 'newcomer' });
      const out = await src.afterImport(info, [row('A.JPG', 3), row('B.JPG', 4)], policy, info.revision);
      expect(out.handled).toBe(2);
      expect(out.revision).toBeUndefined();
    });
  });

  describe.each(['move', 'delete'] as const)('a file rewritten in place during the job (%s, R721)', (policy) => {
    it('at the same size with a newer mtime, and left by the step, is not vouched for: the next walk sees it', async () => {
      await put({ 'cam1/A.JPG': 'abc', 'cam1/B.JPG': 'defg' });
      const src = await settledSource();
      const info = await only(src);
      // A sync tool re-delivers a corrected B: the same four bytes, a newer mtime. The step's check leaves it where it is.
      await put({ 'cam1/B.JPG': 'DEFG' }, WRITTEN_AGO / 2);
      const out = await src.afterImport(info, [row('A.JPG', 3), row('B.JPG', 4)], policy, info.revision);
      expect(out).toMatchObject({ handled: 1, stayed: 1, taken: { count: 1, bytes: 3 } });
      expect(out.revision).toBeUndefined();
    });

    it('still vouches for the folder when the step took the newest file: the newest mtime only fell', async () => {
      await put({ 'cam1/OLD.JPG': 'abc' }, WRITTEN_AGO);
      await put({ 'cam1/NEW.JPG': 'defg' }, WRITTEN_AGO / 2);
      const src = await settledSource();
      const info = await only(src);
      const newest: AfterImportRow = { ...row('NEW.JPG', 4), mtime: T0 - WRITTEN_AGO / 2 };
      const out = await src.afterImport(info, [newest], policy, info.revision);
      expect(out.handled).toBe(1);
      expect(out.revision).toBe(revisionOf(await fingerprintDir(path.join(dir, 'cam1'), {})));
      expect((await only(src)).revision).toBe(out.revision);
    });
  });

  it('is not vouched for when the job had no revision to store (R312): the outcome carries none', async () => {
    await put({ 'cam1/A.JPG': 'abc', 'cam1/B.JPG': 'x' });
    const src = await settledSource();
    const out = await src.afterImport(await only(src), [row('A.JPG', 3)], 'move', undefined);
    expect(out.handled).toBe(1);
    expect(out.revision).toBeUndefined();
  });

  /**
   * A settled source whose next walk, once `parkNextTick()` has started it, reads the folder as it stands and then waits for `release()`:
   * a tick's walk that began before the step and ends after it.
   */
  async function settledWithParkedWalk(): Promise<{ src: DropSource; parkNextTick: () => Promise<{ ticking: Promise<void> }>; release: () => void }> {
    let armed = false;
    let release: () => void = () => undefined;
    let reached: () => void = () => undefined;
    const atGate = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const src = await settledSource({
      fingerprint: async (folder, opts) => {
        const fp = await fingerprintDir(folder, opts);
        if (!armed) return fp;
        armed = false;
        reached();
        await held;
        return fp;
      },
    });
    const parkNextTick = async (): Promise<{ ticking: Promise<void> }> => {
      clock += RESCAN_MS;
      armed = true;
      const ticking = src.walkNow();
      await atGate;
      return { ticking };
    };
    return { src, parkNextTick, release };
  }

  it("keeps the step's record of the card when a tick's walk began before the step and ended after it (deferred 215, R729)", async () => {
    await put({ 'cam1/A.JPG': 'abc', 'cam1/B.JPG': 'x' });
    const { src, parkNextTick, release } = await settledWithParkedWalk();
    const info = await only(src);
    const { ticking } = await parkNextTick();
    const out = await src.afterImport(info, [row('A.JPG', 3)], 'move', info.revision);
    release();
    await ticking;
    expect(out.revision).toBe(revisionOf(await fingerprintDir(path.join(dir, 'cam1'), {})));
    expect((await only(src)).revision).toBe(out.revision);
  });

  it("does not bring back a card the step removed when a walk that began before the step ends after it: the step's own bump covers the path with no record to refresh (R729)", async () => {
    await put({ 'cam1/DCIM/A.JPG': 'abc', 'cam1/.aim-ready': '' });
    const { src, parkNextTick, release } = await settledWithParkedWalk();
    const info = await only(src);
    const { ticking } = await parkNextTick();
    const out = await src.afterImport(info, [row('DCIM/A.JPG', 3)], 'delete', info.revision);
    release();
    await ticking;
    expect(out.cardRemoved).toBe(true);
    expect(await src.poll()).toEqual([]);
  });

  describe('a card that keeps receiving files', () => {
    async function opened(): Promise<DropSource> {
      await put({ 'cam1/A.JPG': 'abc', 'cam1/B.JPG': 'def' });
      const src = make({ continuousMs: INTERVAL_MS });
      await src.walkNow();
      await walkAfter(src, INTERVAL_MS);
      await src.open(await only(src)); // a job takes both files
      return src;
    }

    it('keeps the card folder when it empties, and answers the revision the poll then reports, with no "already imported" line', async () => {
      const src = await opened();
      const info = await only(src);
      const out = await src.afterImport(info, [row('A.JPG', 3), row('B.JPG', 3)], 'delete', info.revision);
      expect(out).toMatchObject({ handled: 2, cardRemoved: false, revision: '0:0:0' });
      expect(await readdir(path.join(dir, 'cam1'))).toEqual([]);
      await walkAfter(src, INTERVAL_MS);
      await walkAfter(src, INTERVAL_MS);
      expect([(await only(src)).revision, logs]).toEqual(['0:0:0', []]);
    });

    it('offers the card again for a file that arrives afterwards', async () => {
      const src = await opened();
      const info = await only(src);
      await src.afterImport(info, [row('A.JPG', 3), row('B.JPG', 3)], 'move', info.revision);
      const newest = clock - WRITTEN_AGO;
      await put({ 'cam1/C.JPG': 'ghi' });
      await walkAfter(src, INTERVAL_MS);
      await walkAfter(src, INTERVAL_MS);
      expect((await only(src)).revision).toBe(`1:3:${newest}`);
    });

    it.each(['move', 'delete'] as const)('does not store a file that became ready during the job as seen (%s): the next poll offers it', async (policy) => {
      const src = await opened();
      const info = await only(src);
      // C arrives and is ready (two polls) while the job still runs.
      const newest = clock - WRITTEN_AGO;
      await put({ 'cam1/C.JPG': 'ghi' });
      await walkAfter(src, INTERVAL_MS);
      await walkAfter(src, INTERVAL_MS);
      expect((await only(src)).revision).not.toBe(info.revision);
      const out = await src.afterImport(info, [row('A.JPG', 3), row('B.JPG', 3)], policy, info.revision);
      expect(out.handled).toBe(2);
      expect(out.revision).toBeUndefined();
      expect((await only(src)).revision).toBe(`1:3:${newest}`);
    });
  });

  describe('a link out of the drop folder', () => {
    // A directory junction on Windows (a symbolic link needs a privilege there); the type is ignored elsewhere.
    const link = (target: string, at: string): Promise<void> => symlink(target, at, 'junction');
    let outside: string;

    beforeEach(async () => {
      outside = await mkdtemp(path.join(tmpdir(), 'aim-drop-outside-'));
    });
    afterEach(async () => {
      await rm(outside, { recursive: true, force: true });
    });

    it('leaves the files and warns when the done folder is a link to somewhere else', async () => {
      await put({ 'cam1/A.JPG': 'abc' });
      await link(outside, path.join(dir, '.aim-done'));
      const src = await settledSource();
      const out = await step(src, [row('A.JPG', 3)]);
      expect(out).toMatchObject({ handled: 0, stayed: 1 });
      expect(out.summary).toContain('leads outside the drop folder');
      expect(await treeOf()).toEqual(['cam1/A.JPG']);
      expect(await readdir(outside)).toEqual([]);
    });

    it('does not move into the card\'s folder in the done folder when that is a link out', async () => {
      await put({ 'cam1/A.JPG': 'abc' });
      await mkdir(path.join(dir, '.aim-done'));
      await link(outside, path.join(dir, '.aim-done', 'cam1'));
      const src = await settledSource();
      const out = await step(src, [row('A.JPG', 3)]);
      expect(out).toMatchObject({ handled: 0, stayed: 1 });
      expect(await readdir(outside)).toEqual([]);
      expect(await treeOf()).toEqual(['cam1/A.JPG']);
    });

    it('never deletes through a subfolder that has become a link out of the card', async () => {
      await put({ 'cam1/B.JPG': 'x' });
      const victim = path.join(outside, 'A.JPG');
      await writeFile(victim, 'abc');
      await utimes(victim, new Date(T0 - WRITTEN_AGO), new Date(T0 - WRITTEN_AGO));
      await link(outside, path.join(dir, 'cam1', 'DCIM'));
      const src = await settledSource();
      const out = await step(src, [row('DCIM/A.JPG', 3)], 'delete');
      expect(out).toMatchObject({ handled: 0, stayed: 1 });
      expect(await readFile(victim, 'utf8')).toBe('abc');
    });
  });
});

describe('DropSource proves the folder writable before it takes files (D116)', () => {
  const EXACT = '.aim-write-test-0123456789abcdef';
  const row = (relpath: string, size: number): AfterImportRow => ({ relpath, size, mtime: T0 - WRITTEN_AGO, status: 'imported', reason: null, landed: true });
  const treeOf = async (): Promise<string[]> =>
    (await readdir(dir, { recursive: true, withFileTypes: true }))
      .filter((e) => e.isFile())
      .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
      .sort(compareCodeUnits);

  /** A write test the test controls: what it answers, and each folder it was asked about. */
  function scripted(): { answer: WriteCheck; asked: string[]; canWrite(folder: string): Promise<WriteCheck> } {
    const state = {
      answer: { ok: true } as WriteCheck,
      asked: [] as string[],
      canWrite(folder: string): Promise<WriteCheck> {
        state.asked.push(folder);
        return Promise.resolve(state.answer);
      },
    };
    return state;
  }

  async function settled(src: DropSource): Promise<DeviceInfo> {
    await src.walkNow();
    await walkAfter(src, SETTLE_MS);
    return only(src);
  }

  describe.each(['move', 'delete'] as const)('a source that %ss after import', (policy) => {
    it('tests the folder before a scan, raises one problem while it cannot be written to, takes nothing, and clears the problem on the next good scan', async () => {
      await put({ 'cam1/A.JPG': 'abc' });
      const write = scripted();
      const src = make({ afterImport: policy, canWrite: (folder) => write.canWrite(folder) });
      await src.walkNow();
      expect(write.asked).toEqual([dir]);
      expect(logs).toEqual([]);
      write.answer = { ok: false, reason: 'EPERM: operation not permitted, open' };
      await walkAfter(src, RESCAN_MS);
      await walkAfter(src, 1);
      // The problem is said once, with the reason, and the scan itself goes on: the card is still polled.
      expect(logs).toEqual([`drop: AIM cannot write to ${dir}: EPERM: operation not permitted, open; nothing is moved or deleted there until it can be written to`]);
      const info = await only(src);
      expect(info.id).toBe('drop-cam1');
      const out = await src.afterImport(info, [row('A.JPG', 3)], policy, info.revision);
      expect(out).toMatchObject({ handled: 0, stayed: 1, error: `AIM cannot write to ${dir}: EPERM: operation not permitted, open`, cardRemoved: false });
      expect(out.summary).toBe(`After import: AIM cannot write to ${dir}: EPERM: operation not permitted, open; 1 file stays`);
      expect(out.revision).toBeUndefined();
      expect(await treeOf()).toEqual(['cam1/A.JPG']);
      write.answer = { ok: true };
      await walkAfter(src, RESCAN_MS);
      expect(logs).toHaveLength(2);
      expect(logs[1]).toBe(`drop: ${dir} can be written to again`);
      const again = await only(src);
      expect(await src.afterImport(again, [row('A.JPG', 3)], policy, again.revision)).toMatchObject({ handled: 1, stayed: 0 });
      expect(await treeOf()).toEqual(policy === 'move' ? ['.aim-done/cam1/A.JPG'] : []);
    });

    it('holds the step back when the folder became read-only between two scans, though no scan noticed', async () => {
      await put({ 'cam1/A.JPG': 'abc', 'cam1/B.JPG': 'defg' });
      const write = scripted();
      const src = make({ afterImport: policy, canWrite: (folder) => write.canWrite(folder) });
      const info = await settled(src);
      write.answer = { ok: false, reason: 'EACCES: permission denied, open' };
      const out = await src.afterImport(info, [row('A.JPG', 3), row('B.JPG', 4)], policy, info.revision);
      expect(out).toMatchObject({ handled: 0, stayed: 2 });
      expect(out.summary).toContain('2 files stay');
      expect(await treeOf()).toEqual(['cam1/A.JPG', 'cam1/B.JPG']);
    });

    it('tests a settled card again only when its next scan is due, not on every tick', async () => {
      await put({ 'cam1/A.JPG': 'abc' });
      const write = scripted();
      const src = make({ afterImport: policy, canWrite: (folder) => write.canWrite(folder) });
      await settled(src);
      const before = write.asked.length;
      await walkAfter(src, 1_000);
      await walkAfter(src, 1_000);
      expect(write.asked).toHaveLength(before);
      await walkAfter(src, RESCAN_MS);
      expect(write.asked).toHaveLength(before + 1);
    });

    it('makes one scan-time test per rescan interval however many ticks an unsettled card takes, and the next interval one more (R1251)', async () => {
      await put({ 'cam1/A.JPG': 'abc' });
      const write = scripted();
      const src = make({ afterImport: policy, canWrite: (folder) => write.canWrite(folder) });
      await src.walkNow();
      for (let tick = 0; tick < 20; tick += 1) await walkAfter(src, 2_000);
      expect(write.asked).toEqual([dir]);
      await walkAfter(src, RESCAN_MS);
      expect(write.asked).toEqual([dir, dir]);
    });

    it('remembers a failed answer for the interval: one log line, not one per tick, and "again" once when it clears (R1251)', async () => {
      await put({ 'cam1/A.JPG': 'abc' });
      const write = scripted();
      write.answer = { ok: false, reason: 'EACCES' };
      const src = make({ afterImport: policy, canWrite: (folder) => write.canWrite(folder) });
      await src.walkNow();
      for (let tick = 0; tick < 10; tick += 1) await walkAfter(src, 2_000);
      expect(write.asked).toHaveLength(1);
      expect(logs).toHaveLength(1);
      write.answer = { ok: true };
      for (let tick = 0; tick < 10; tick += 1) await walkAfter(src, 2_000);
      expect(logs).toHaveLength(1);
      await walkAfter(src, RESCAN_MS);
      expect(logs).toEqual([expect.stringContaining('AIM cannot write to'), `drop: ${dir} can be written to again`]);
    });

    it('makes one scan-time test per interval for a card whose walk keeps throwing (R1251)', async () => {
      await put({ 'cam1/A.JPG': 'abc' });
      const write = scripted();
      const src = make({ afterImport: policy, canWrite: (folder) => write.canWrite(folder), fingerprint: () => Promise.reject(new Error('EIO')) });
      for (let tick = 0; tick < 30; tick += 1) await walkAfter(src, 2_000);
      expect(write.asked).toHaveLength(1);
      await walkAfter(src, RESCAN_MS);
      expect(write.asked).toHaveLength(2);
    });

    it('tests again at every run of the step, whatever the scan-time test did a moment ago (R1251)', async () => {
      await put({ 'cam1/A.JPG': 'abc', 'cam1/B.JPG': 'defg' });
      const write = scripted();
      const src = make({ afterImport: policy, canWrite: (folder) => write.canWrite(folder) });
      const info = await settled(src);
      const before = write.asked.length;
      await src.afterImport(info, [row('A.JPG', 3)], policy, info.revision);
      const next = await only(src);
      await src.afterImport(next, [row('B.JPG', 4)], policy, next.revision);
      expect(write.asked).toHaveLength(before + 2);
    });

    it('removes the leftover of a crashed test in the drop folder, and the scan never saw it', async () => {
      await put({ 'cam1/A.JPG': 'abc', [EXACT]: '' });
      const src = make({ afterImport: policy });
      await src.walkNow();
      expect(await treeOf()).toEqual(['cam1/A.JPG']);
    });
  });

  it('never tests a source that only reads: no call to the test and no file made, whatever the scans', async () => {
    await put({ 'cam1/A.JPG': 'abc' });
    const write = scripted();
    for (const afterImport of [undefined, 'keep' as const]) {
      const src = make({ afterImport, canWrite: (folder) => write.canWrite(folder) });
      await src.walkNow();
      await walkAfter(src, SETTLE_MS);
      await walkAfter(src, RESCAN_MS);
    }
    expect(write.asked).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('makes no file in the folder of a source that keeps, with the real test in place (the listing is as it was)', async () => {
    await put({ 'cam1/A.JPG': 'abc', 'top.JPG': 'z' });
    const before = await readdir(dir, { recursive: true });
    const src = make({ afterImport: 'keep' });
    await src.walkNow();
    await walkAfter(src, SETTLE_MS);
    expect(await readdir(dir, { recursive: true })).toEqual(before);
  });

  it('answers isWritable from the same test', async () => {
    const write = scripted();
    const src = make({ afterImport: 'move', canWrite: (folder) => write.canWrite(folder) });
    expect(await src.isWritable()).toBe(true);
    write.answer = { ok: false, reason: 'EACCES' };
    expect(await src.isWritable()).toBe(false);
  });

  describe("the test file is never anyone's data", () => {
    it("is not counted by the fingerprint of the drop folder or of a card, nor listed by a card's session or the continuous listing", async () => {
      await put({ 'cam1/A.JPG': 'abc', 'top.JPG': 'z' });
      const printed = async (): Promise<unknown> => ({ drop: await fingerprintDir(dir, {}), root: await fingerprintDir(dir, { maxDepth: 1 }), card: await fingerprintDir(path.join(dir, 'cam1'), {}) });
      const plain = await printed();
      await put({ [EXACT]: '', [`cam1/${EXACT}`]: '' });
      expect(await printed()).toEqual(plain);
      const src = make();
      await src.walkNow();
      const card = (await src.poll()).find((d) => d.id === 'drop-cam1')!;
      expect(await listed(await src.open(card))).toEqual(['A.JPG']);
      const root = (await src.poll()).find((d) => d.id === DROP_ROOT_VOLUME_ID)!;
      expect(await listed(await src.open(root))).toEqual(['top.JPG']);
      expect((await listFiles(path.join(dir, 'cam1'), {})).map((f) => f.relpath)).toEqual(['A.JPG']);
    });

    it('is no reason for a root card to exist: a drop folder holding only the test file has no cards', async () => {
      await put({ [EXACT]: '' });
      const src = make();
      await src.walkNow();
      expect(await src.poll()).toEqual([]);
    });

    it("leaves the user's file named like it alone, and the scan counts and lists it as the user's data", async () => {
      await put({ 'cam1/A.JPG': 'abc', 'cam1/.aim-write-test-notes.txt': 'my notes', [`cam1/${EXACT}`]: 'bytes' });
      const src = make({ afterImport: 'move' });
      await src.walkNow();
      await walkAfter(src, SETTLE_MS);
      expect(await treeOf()).toEqual([`cam1/${EXACT}`, 'cam1/.aim-write-test-notes.txt', 'cam1/A.JPG']);
      expect((await fingerprintDir(path.join(dir, 'cam1'), {})).count).toBe(3);
      expect(await listed(await src.open(await only(src)))).toEqual([EXACT, '.aim-write-test-notes.txt', 'A.JPG']);
    });

    it("survives the test in the drop folder itself: a user's notes file and a non-empty exact name stay, the zero-byte leftover goes", async () => {
      await put({ 'cam1/A.JPG': 'abc', '.aim-write-test-notes.txt': 'my notes', '.aim-write-test-fedcba9876543210': 'bytes', [EXACT]: '' });
      const src = make({ afterImport: 'delete' });
      await src.walkNow();
      expect(await treeOf()).toEqual(['.aim-write-test-fedcba9876543210', '.aim-write-test-notes.txt', 'cam1/A.JPG']);
    });
  });
});
