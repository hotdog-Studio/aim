import type { PathLike } from 'node:fs';
import { appendFile, chmod, lstat, mkdir, mkdtemp, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DROP_ROOT_VOLUME_ID, revisionOf } from '@aim/core/drop';
import type { DropState } from '@aim/core/drop';
import type { DeviceInfo, SourceSession } from '@aim/core/plugins';
import { DropSource, fingerprintDir } from './drop.ts';
import type { DropSourceDeps } from './drop.ts';
import { compareCodeUnits } from './walk.ts';

// A pass-through spy, so a test can count the walk's lstat calls in flight.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, lstat: vi.fn(actual.lstat) };
});

const SETTLE_MS = 60_000;
const RESCAN_MS = 300_000;
const T0 = Date.parse('2026-11-05T10:00:00.000Z');
/** How long before the clock `put` dates what it writes: the brief's "a folder written 10 s ago". */
const WRITTEN_AGO = 10_000;

let dir: string;
let clock: number;
let stored: Map<string, DropState>;
let logs: string[];

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-drop-'));
  clock = T0;
  stored = new Map();
  logs = [];
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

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
    stored.set(volumeId, { fingerprint, imported_at: '2026-11-04T09:00:00.000Z' });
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
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  let inFlight = 0;
  let peak = 0;
  vi.mocked(lstat).mockImplementation((async (file: PathLike) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      return await actual.lstat(file);
    } finally {
      inFlight -= 1;
    }
  }) as typeof lstat);
  try {
    await walk();
  } finally {
    vi.mocked(lstat).mockImplementation(actual.lstat);
  }
  return peak;
}

describe('fingerprintDir', () => {
  it('counts every entry under the folder, hidden ones and folders included, sums the file bytes and takes the newest mtime', async () => {
    await put({ 'phone/DCIM/A.JPG': 'abc' }, 30_000);
    await put({ 'phone/.syncthing.B.JPG.tmp': 'xy' }, 20_000);
    const newest = new Date(T0 - 5_000);
    await utimes(path.join(dir, 'phone', 'DCIM'), newest, newest);
    expect(await fingerprintDir(path.join(dir, 'phone'), {})).toEqual({ count: 3, bytes: 5, newest: T0 - 5_000 });
  });

  it('with maxDepth 1 counts only the entries at the top that are not folders', async () => {
    await put({ 'a.jpg': 'abc' }, 30_000);
    await put({ '.stignore': 'x' }, 20_000);
    await put({ 'phone/b.jpg': 'zzzz' }, 1_000);
    expect(await fingerprintDir(dir, { maxDepth: 1 })).toEqual({ count: 2, bytes: 4, newest: T0 - 20_000 });
  });

  it('fingerprints a folder deleted before its walk as empty and reports nothing: the next tick drops it', async () => {
    const reported: string[] = [];
    const fp = await fingerprintDir(path.join(dir, 'gone'), { onUnreadable: (relpath, error) => reported.push(`${relpath} ${error}`) });
    expect({ fp, reported }).toEqual({ fp: { count: 0, bytes: 0, newest: 0 }, reported: [] });
  });

  it('reports a folder it cannot list, and fingerprints it as empty', async () => {
    await put({ 'not-a-folder': 'abc' });
    const reported: string[] = [];
    const fp = await fingerprintDir(path.join(dir, 'not-a-folder'), { onUnreadable: (relpath, error) => reported.push(`${relpath} ${error}`) });
    expect({ fp, reported }).toEqual({ fp: { count: 0, bytes: 0, newest: 0 }, reported: ['. ENOTDIR'] });
  });

  it('counts a symlink as an empty entry and never follows it', async (ctx) => {
    const outside = await mkdtemp(path.join(tmpdir(), 'aim-drop-out-'));
    try {
      await writeFile(path.join(outside, 'big.bin'), 'x'.repeat(1000));
      await put({ 'phone/A.JPG': 'abc' });
      try {
        await symlink(outside, path.join(dir, 'phone', 'link'), 'dir');
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'EPERM' || code === 'UNKNOWN') {
          ctx.skip();
          return;
        }
        throw e;
      }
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
    'counts a folder it cannot list, reports it and goes on',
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
        sourceKind: 'drop',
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

  it('settles a folder whose stored fingerprint differs like a new one', async () => {
    await put({ 'phone/A.JPG': 'abc' });
    stored.set('drop-phone', { fingerprint: { count: 1, bytes: 2, newest: 3 }, imported_at: '2026-11-04T09:00:00.000Z' });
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
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await put({ 'phone/A.JPG': 'abc' });
    const { src, walks } = counted({ tickMs: () => 1_000 });
    src.start();
    src.start();
    const timers = vi.getTimerCount();
    await src.walkNow();
    vi.advanceTimersByTime(1_000);
    await src.walkNow();
    src.stop();
    expect({ timers, walks: walks.length, after: vi.getTimerCount() }).toEqual({ timers: 1, walks: 2, after: 0 });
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

describe('DropSource open', () => {
  it('reads a folder card in place as a drop session, never gated by DCIM', async () => {
    await put({ 'phone/DCIM/A.JPG': 'abc', 'phone/notes.txt': 'n' });
    const src = make();
    await src.walkNow();
    const session = await src.open(await only(src));
    expect({ kind: session.kind, root: session.root, dcim: await session.hasDcim(), files: await listed(session) }).toEqual({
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
