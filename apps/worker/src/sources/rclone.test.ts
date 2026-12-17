import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DeviceInfo, Materialized, SourceFile, SourceSession } from '@aim/core/plugins';
import { AppSettingsSchema } from '@aim/core/settings';
import { PluginRegistry } from '../plugins/registry.ts';
import { startRcloneFixture } from '../../test/helpers/rclone.ts';
import type { RcloneFixture } from '../../test/helpers/rclone.ts';
import { NO_RCD, NOT_INSTALLED, setCommandExists, setRcdProvider } from '../exporters/rclone.ts';
import { setToolResolver } from '../tools.ts';
import type { RcClient } from '../rclone/flags.ts';
import type { ListItem } from '../rclone/rcd.ts';
import { commandExists } from '../sys.ts';
import { RCLONE_CAPABILITIES, RcloneSource, RcloneSourceConfigSchema, rcloneSourceType, unknownRemoteProblems } from './rclone.ts';
import type { RcloneSourceConfig, RcloneSourceDeps, Timer } from './rclone.ts';

const MOD = '2026-10-23T14:30:12.000000000Z';
const MOD_MS = Date.UTC(2026, 9, 23, 14, 30, 12);
const SECOND = 1000;
/** `settle_s` default (60 s) and how often the remote is listed (10 s). */
const SETTLE_MS = 60 * SECOND;
const NOT_THERE = 'directory not found';
const TIMEOUT = 30_000;

let clock: number;
let fake: FakeRc;
let timers: ManualTimers;
let work: string;
let logs: string[];

beforeEach(async () => {
  clock = 0;
  fake = new FakeRc();
  timers = new ManualTimers();
  logs = [];
  work = await mkdtemp(path.join(tmpdir(), 'aim-rclone-src-'));
});

afterEach(async () => {
  setRcdProvider(null);
  setCommandExists(null);
  setToolResolver(null);
  await rm(work, { recursive: true, force: true });
});

const item = (p: string, size = 10, ModTime = MOD): ListItem => ({ Path: p, IsDir: false, Size: size, ModTime });

/**
 * A stand-in for the rc API: `list` answers `listing`; a copy job writes the bytes `contents` holds
 * for its source to the destination at once and answers `job/status` unfinished `slow` times.
 */
class FakeRc implements RcClient {
  remotes = ['sftp', 'local'];
  listing: ListItem[] = [];
  /** Bytes by `<srcFs>|<srcRemote>`; a source not here is written as one byte. */
  readonly contents = new Map<string, Buffer>();
  /** `job/status` answers unfinished this many times for a source (by `srcRemote`). */
  readonly slow = new Map<string, number>();
  /** The error a source's job ends with (by `srcRemote`). */
  readonly broken = new Map<string, string>();
  readonly jobs = new Map<number, { src: string; unfinished: number; stopped: boolean }>();
  private nextId = 1;

  readonly ensure = vi.fn<RcClient['ensure']>(async () => undefined);
  readonly listRemotes = vi.fn<RcClient['listRemotes']>(async () => this.remotes);
  readonly fsInfo = vi.fn<RcClient['fsInfo']>(async () => ({ Name: 'sftp', Hashes: [], Precision: 1 }));
  readonly stat = vi.fn<RcClient['stat']>(async () => null);
  readonly list = vi.fn<RcClient['list']>(async () => this.listing);
  readonly copyFile = vi.fn<RcClient['copyFile']>(async (srcFs, srcRemote, dstFs, dstRemote) => {
    const id = this.nextId++;
    this.jobs.set(id, { src: srcRemote, unfinished: this.slow.get(srcRemote) ?? 0, stopped: false });
    if (!this.broken.has(srcRemote)) {
      await mkdir(dstFs, { recursive: true });
      await writeFile(path.join(dstFs, dstRemote), this.contents.get(`${srcFs}|${srcRemote}`) ?? Buffer.from('x'));
    }
    return id;
  });
  readonly jobStatus = vi.fn<RcClient['jobStatus']>(async (id) => {
    const job = this.jobs.get(id)!;
    if (job.stopped) return { finished: true, success: false, error: 'context canceled' };
    if (job.unfinished > 0) {
      job.unfinished--;
      return { finished: false, success: false, error: '' };
    }
    const error = this.broken.get(job.src);
    return error === undefined ? { finished: true, success: true, error: '' } : { finished: true, success: false, error };
  });
  readonly stats = vi.fn<RcClient['stats']>(async () => ({ bytes: 0 }));
  readonly stopJob = vi.fn<RcClient['stopJob']>(async (id) => {
    this.jobs.get(id)!.stopped = true;
  });
}

/** How long a test waits for a bound before it fails loudly: a backstop for a broken test, never what a test waits on. */
const NEVER_ARMED_MS = 2000;

/** A bound on an rc call, as `bounded()` armed it. */
interface Bound {
  what: string;
  ms: number;
  fn: () => void;
}

/**
 * The bounds on rc calls, armed by the code and fired by hand. `bounded()` arms a bound in the same
 * step that makes its call, labelled with the call (`the status of a.jpg`), so a test waits for that
 * label to be armed (the call under test has been made, however long the real I/O before it took)
 * and fires exactly that bound. Nothing here counts turns or reads a clock.
 */
class ManualTimers {
  private readonly pending = new Set<Bound>();
  private readonly waiters = new Set<{ what: string; armed: () => void }>();

  readonly schedule: Timer = (fn, ms, what) => {
    const bound = { what, ms, fn };
    this.pending.add(bound);
    for (const waiter of this.waiters) {
      if (waiter.what === what) {
        this.waiters.delete(waiter);
        waiter.armed();
      }
    }
    return () => {
      this.pending.delete(bound);
    };
  };

  /** The pending bounds, for a failure message. */
  private describe(): string {
    const bounds = [...this.pending].map((b) => b.what + ' (' + b.ms + ' ms)');
    return `[${bounds.join(', ')}]`;
  }

  private pendingOf(what: string): Bound[] {
    return [...this.pending].filter((b) => b.what === what);
  }

  /** Resolves once the bound `what` is pending: at once if it already is, else when its call is made. */
  armed(what: string): Promise<void> {
    if (this.pendingOf(what).length > 0) return Promise.resolve();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const waiter = {
      what,
      armed: () => {
        clearTimeout(backstop);
        resolve();
      },
    };
    const backstop = setTimeout(() => {
      this.waiters.delete(waiter);
      reject(new Error(`bound "${what}" never armed; pending: ${this.describe()}`));
    }, NEVER_ARMED_MS);
    this.waiters.add(waiter);
    return promise;
  }

  /** Fires the one pending bound `what`; throws when it is not pending, or not alone. */
  fire(what: string): void {
    const due = this.pendingOf(what);
    if (due.length !== 1) throw new Error(`expected one pending bound "${what}", found ${due.length}; pending: ${this.describe()}`);
    this.pending.delete(due[0]);
    due[0].fn();
  }

  /** As if `ms` passed: fires every pending bound of `ms` or less. */
  elapse(ms: number): void {
    for (const bound of this.pending) {
      if (bound.ms <= ms) {
        this.pending.delete(bound);
        bound.fn();
      }
    }
  }

  /** Waits until the call `what` is made, then fires its bound. */
  async expire(what: string): Promise<void> {
    await this.armed(what);
    this.fire(what);
  }
}

function make(config: Partial<RcloneSourceConfig> = {}, deps: Partial<RcloneSourceDeps> = {}): RcloneSource {
  return new RcloneSource({
    config: RcloneSourceConfigSchema.parse({ remote: 'sftp', ...config }),
    instance: 'cam',
    log: (line) => logs.push(line),
    rcd: () => fake,
    installed: () => Promise.resolve(true),
    now: () => clock,
    sleep: () => Promise.resolve(),
    timer: timers.schedule,
    ...deps,
  });
}

/** Polls at each of `times` (ms on the injected clock); the last poll's cards. */
async function pollAt(src: RcloneSource, ...times: number[]): Promise<DeviceInfo[]> {
  let cards: DeviceInfo[] = [];
  for (const t of times) {
    clock = t;
    cards = await src.poll(); // NOSONAR in turn by design: each poll sees the clock the one before left
  }
  return cards;
}

/** A source polled until its folders have been unchanged for `settle_s`, and its cards. */
async function settled(src: RcloneSource): Promise<DeviceInfo[]> {
  return pollAt(src, 0, SETTLE_MS / 2, SETTLE_MS + SECOND);
}

const ids = (cards: DeviceInfo[]): string[] => cards.map((c) => c.id);

async function listed(session: SourceSession): Promise<SourceFile[]> {
  const files: SourceFile[] = [];
  for await (const f of session.list()) files.push(f);
  return files;
}

async function downloaded(session: SourceSession, files: SourceFile[]): Promise<Materialized[]> {
  const out: Materialized[] = [];
  for await (const r of session.materializeMany!(files, work)) out.push(r);
  return out;
}

/** The card `id` of `src`, opened. */
async function opened(src: RcloneSource, cards: DeviceInfo[], id: string): Promise<SourceSession> {
  return src.open(cards.find((c) => c.id === id)!);
}

describe('the rclone source type', () => {
  it('has none of the four capabilities', () => {
    expect(rcloneSourceType.capabilities).toEqual({ mounts: false, camera: false, cameraFolders: false, removable: false });
  });

  it('declares them on the source too', () => {
    expect(make().capabilities).toBe(RCLONE_CAPABILITIES);
  });

  it('is the source type rclone', () => {
    expect([rcloneSourceType.pluginKind, rcloneSourceType.typeId]).toEqual(['source', 'rclone']);
  });

  it('builds a source of kind rclone for its instance', () => {
    const src = rcloneSourceType.create('nas', RcloneSourceConfigSchema.parse({ remote: 'sftp' }), { run: vi.fn(), log: vi.fn() });
    expect([(src as RcloneSource).kind, (src as RcloneSource).instance]).toEqual(['rclone', 'nas']);
  });

  it('defaults to the folders mode, the root path and a 60 s settle', () => {
    expect(RcloneSourceConfigSchema.parse({ remote: 'sftp' })).toEqual({ remote: 'sftp', path: '', cards: 'folders', settle_s: 60 });
  });

  it('takes a remote name, never a connection string', () => {
    expect(RcloneSourceConfigSchema.safeParse({ remote: ':sftp,host=evil' }).success).toBe(false);
  });

  it('wants a remote', () => {
    expect(RcloneSourceConfigSchema.safeParse({}).success).toBe(false);
  });

  it.each([0, 3601, 1.5])('refuses a settle_s of %s', (settle_s) => {
    expect(RcloneSourceConfigSchema.safeParse({ remote: 'sftp', settle_s }).success).toBe(false);
  });

  it.each([1, 3600])('takes a settle_s of %s', (settle_s) => {
    expect(RcloneSourceConfigSchema.safeParse({ remote: 'sftp', settle_s }).success).toBe(true);
  });

  it('refuses a cards mode that is neither folders nor whole', () => {
    expect(RcloneSourceConfigSchema.safeParse({ remote: 'sftp', cards: 'files' }).success).toBe(false);
  });

  it('fills the remote select from rclone/remotes', () => {
    expect(RcloneSourceConfigSchema.shape.remote.meta()).toMatchObject({ options: 'rclone/remotes' });
  });
});

describe('the rclone source type checks its remote when settings are saved (R496)', () => {
  const settings = AppSettingsSchema.parse({});
  const checked = (remote: string) => rcloneSourceType.validate!(RcloneSourceConfigSchema.parse({ remote }), settings);

  beforeEach(() => {
    setCommandExists(() => Promise.resolve(true));
    setRcdProvider(() => fake);
  });

  it('answers a problem on the remote field for a name rclone.conf does not have', async () => {
    expect(await checked('nope')).toEqual([{ path: 'remote', message: 'Unknown rclone remote "nope"' }]);
  });

  it('answers nothing for a remote it has', async () => {
    expect(await checked('sftp')).toEqual([]);
  });

  it('starts rcd before it asks for the remotes', async () => {
    await checked('sftp');
    expect(fake.ensure.mock.invocationCallOrder[0]).toBeLessThan(fake.listRemotes.mock.invocationCallOrder[0]!);
  });

  it('answers nothing when rclone is not installed: a save never fails because the tool is missing', async () => {
    setCommandExists(() => Promise.resolve(false));
    expect(await checked('nope')).toEqual([]);
    expect(fake.listRemotes).not.toHaveBeenCalled();
  });

  it('answers nothing when no rcd is set up in this process', async () => {
    setRcdProvider(null);
    expect(await checked('nope')).toEqual([]);
  });

  it('answers nothing when rcd cannot start', async () => {
    fake.ensure.mockRejectedValueOnce(new Error('rclone rcd could not start: spawn rclone ENOENT'));
    expect(await checked('nope')).toEqual([]);
  });

  it('answers nothing when the remote list cannot be read', async () => {
    fake.listRemotes.mockRejectedValueOnce(new Error('rc call failed'));
    expect(await checked('nope')).toEqual([]);
  });

  it('answers nothing when rcd does not answer within its bound', async () => {
    fake.listRemotes.mockImplementation(() => new Promise<never>(() => undefined));
    const problems = unknownRemoteProblems('nope', timers.schedule, 20);
    await timers.expire('the remote list');
    expect(await problems).toEqual([]);
  });

  it('is asked by the settings check with the instance config, like any source hook', async () => {
    const reg = new PluginRegistry();
    reg.register(rcloneSourceType, true);
    expect(await reg.validateInstanceConfig('source', 'rclone', { remote: 'nope' }, settings)).toEqual([
      { path: 'remote', message: 'Unknown rclone remote "nope"' },
    ]);
  });
});

describe('cards', () => {
  beforeEach(() => {
    fake.listing = [item('Trip/a.jpg'), item('Trip/sub/b.mp4', 20), item('Wedding/c.jpg'), item('loose.txt'), item('.hidden/d.jpg')];
  });

  it('is one card per top-level folder, id rclone-<remote>-<folder>', async () => {
    expect(ids(await settled(make()))).toEqual(['rclone-sftp-Trip', 'rclone-sftp-Wedding']);
  });

  it('ignores the files at the top and the hidden folders', async () => {
    expect(ids(await settled(make()))).not.toContain('rclone-sftp-.hidden');
  });

  it('describes a card as an rclone device of its instance, with its size and revision', async () => {
    const [trip] = await settled(make());
    expect(trip).toEqual({
      id: 'rclone-sftp-Trip',
      sourceKind: 'rclone',
      sourceInstance: 'cam',
      label: 'Trip',
      vendor: 'sftp',
      model: 'rclone remote',
      fstype: 'rclone',
      size: 30,
      revision: `2:30:${MOD_MS}`,
    });
  });

  it('keeps a folder name as it is in the id, bar control characters', async () => {
    fake.listing = [item('Été 2026/a.jpg'), item('odd\u0007name/b.jpg')];
    expect(ids(await settled(make()))).toEqual(['rclone-sftp-odd_name', 'rclone-sftp-Été 2026']);
  });

  it('lists one card of the whole path in the whole mode, named for its last folder', async () => {
    expect(ids(await settled(make({ cards: 'whole', path: 'a/photos/' })))).toEqual(['rclone-sftp-photos']);
  });

  // Task 198: a `local` remote's path on Windows is a drive path (the real-tool case "takes the whole path as one card" runs it against rclone).
  it.each([
    ['win32', String.raw`D:\Photos\Trip`, 'Trip'],
    ['win32', 'D:\\Photos\\Trip\\', 'Trip'],
    ['win32', 'D:/Photos/Trip/', 'Trip'],
    ['win32', String.raw`\\nas\share\Trip`, 'Trip'],
    ['linux', 'a/photos/', 'photos'],
    ['darwin', 'a/photos', 'photos'],
  ] as const)('on %s names the whole card for the last folder of %s', async (platform, remotePath, name) => {
    expect(ids(await settled(make({ cards: 'whole', path: remotePath }, { platform })))).toEqual([`rclone-sftp-${name}`]);
  });

  it('on Linux a backslash is a character of a folder name, not a separator', async () => {
    expect(ids(await settled(make({ cards: 'whole', path: String.raw`a/odd\name` }, { platform: 'linux' })))).toEqual([String.raw`rclone-sftp-odd\name`]);
  });

  it('names the whole card root when the path is the remote itself', async () => {
    expect(ids(await settled(make({ cards: 'whole' })))).toEqual(['rclone-sftp-root']);
  });

  it('holds the files at the top too in the whole mode', async () => {
    const src = make({ cards: 'whole' });
    const session = await opened(src, await settled(src), 'rclone-sftp-root');
    expect((await listed(session)).map((f) => f.relpath)).toEqual(['.hidden/d.jpg', 'Trip/a.jpg', 'Trip/sub/b.mp4', 'Wedding/c.jpg', 'loose.txt']);
  });

  it('lists a folder card with paths relative to the folder, size and epoch-ms mtime', async () => {
    const src = make();
    const session = await opened(src, await settled(src), 'rclone-sftp-Trip');
    expect(await listed(session)).toEqual([
      { relpath: 'a.jpg', size: 10, mtime: MOD_MS },
      { relpath: 'sub/b.mp4', size: 20, mtime: MOD_MS },
    ]);
  });

  it('reads a ModTime with a UTC offset as the same instant', async () => {
    fake.listing = [item('Trip/a.jpg', 10, '2026-10-23T16:30:12+02:00')];
    const src = make();
    const session = await opened(src, await settled(src), 'rclone-sftp-Trip');
    expect((await listed(session))[0]?.mtime).toBe(MOD_MS);
  });

  it('gives a file with no usable ModTime the mtime 0', async () => {
    fake.listing = [{ Path: 'Trip/a.jpg', IsDir: false, Size: 10 }];
    const src = make();
    const session = await opened(src, await settled(src), 'rclone-sftp-Trip');
    expect((await listed(session))[0]?.mtime).toBe(0);
  });

  it('is no card for a folder holding no file', async () => {
    fake.listing = [{ Path: 'Empty', IsDir: true, Size: -1, ModTime: MOD }, item('Trip/a.jpg')];
    expect(ids(await settled(make()))).toEqual(['rclone-sftp-Trip']);
  });

  it('lists the remote and path recursively, files only, through the running rcd', async () => {
    await settled(make({ path: 'photos//' }));
    expect(fake.list).toHaveBeenCalledWith('sftp:photos', '', 1, { recurse: true, filesOnly: true });
  });

  it('starts rcd before it asks anything', async () => {
    await pollAt(make(), 0);
    expect(fake.ensure.mock.invocationCallOrder[0]).toBeLessThan(fake.listRemotes.mock.invocationCallOrder[0]!);
  });

  it('counts an unknown size (-1, as Drive docs report) as 0 bytes', async () => {
    fake.listing = [item('Trip/a.jpg', -1)];
    expect(await settled(make())).toMatchObject([{ size: 0, revision: `1:0:${MOD_MS}` }]);
  });

  it('never opens a card that left the remote', async () => {
    const src = make();
    const cards = await settled(src);
    fake.listing = [];
    clock = 3 * SETTLE_MS;
    await src.poll();
    await expect(opened(src, cards, 'rclone-sftp-Trip')).rejects.toThrow('Trip is no longer on the remote');
  });
});

describe('settling', () => {
  beforeEach(() => {
    fake.listing = [item('Trip/a.jpg'), item('Wedding/c.jpg')];
  });

  it('offers nothing the first time a folder is seen', async () => {
    expect(await pollAt(make(), 0)).toEqual([]);
  });

  it('offers nothing before settle_s has passed unchanged', async () => {
    expect(await pollAt(make(), 0, SETTLE_MS - SECOND)).toEqual([]);
  });

  it('offers a folder once it has been seen unchanged for settle_s', async () => {
    expect(ids(await settled(make()))).toEqual(['rclone-sftp-Trip', 'rclone-sftp-Wedding']);
  });

  it('counts settle_s from the config', async () => {
    expect(ids(await pollAt(make({ settle_s: 15 }), 0, 12 * SECOND, 24 * SECOND))).toEqual(['rclone-sftp-Trip', 'rclone-sftp-Wedding']);
  });

  it('holds a folder whose file grew', async () => {
    const src = make();
    await pollAt(src, 0, SETTLE_MS / 2);
    fake.listing = [item('Trip/a.jpg', 11), item('Wedding/c.jpg')];
    expect(ids(await pollAt(src, SETTLE_MS + SECOND))).toEqual(['rclone-sftp-Wedding']);
  });

  it('holds a folder whose file has a new ModTime', async () => {
    const src = make();
    await pollAt(src, 0, SETTLE_MS / 2);
    fake.listing = [item('Trip/a.jpg', 10, '2026-10-23T14:30:13.000000000Z'), item('Wedding/c.jpg')];
    expect(ids(await pollAt(src, SETTLE_MS + SECOND))).toEqual(['rclone-sftp-Wedding']);
  });

  it('holds a folder that gained a file', async () => {
    const src = make();
    await pollAt(src, 0, SETTLE_MS / 2);
    fake.listing = [item('Trip/a.jpg'), item('Trip/b.jpg'), item('Wedding/c.jpg')];
    expect(ids(await pollAt(src, SETTLE_MS + SECOND))).toEqual(['rclone-sftp-Wedding']);
  });

  it('holds a folder that lost a file', async () => {
    fake.listing = [item('Trip/a.jpg'), item('Trip/b.jpg'), item('Wedding/c.jpg')];
    const src = make();
    await pollAt(src, 0, SETTLE_MS / 2);
    fake.listing = [item('Trip/a.jpg'), item('Wedding/c.jpg')];
    expect(ids(await pollAt(src, SETTLE_MS + SECOND))).toEqual(['rclone-sftp-Wedding']);
  });

  it('offers a held folder again once it has been unchanged for settle_s since', async () => {
    const src = make();
    await pollAt(src, 0, SETTLE_MS / 2);
    fake.listing = [item('Trip/a.jpg', 11), item('Wedding/c.jpg')];
    expect(ids(await pollAt(src, SETTLE_MS + SECOND, 1.5 * SETTLE_MS, 2.1 * SETTLE_MS))).toEqual(['rclone-sftp-Trip', 'rclone-sftp-Wedding']);
  });

  it('offers the same cards at the same revisions on a second poll: nothing new', async () => {
    const src = make();
    const first = await settled(src);
    expect(await pollAt(src, 2 * SETTLE_MS)).toEqual(first);
  });

  it('keeps every file the same (relpath, size, mtime) across polls, so the dedupe key holds', async () => {
    const src = make();
    const first = await listed(await opened(src, await settled(src), 'rclone-sftp-Trip'));
    const again = await opened(src, await pollAt(src, 2 * SETTLE_MS), 'rclone-sftp-Trip');
    expect(await listed(again)).toEqual(first);
  });

  it('lists the remote once per poll interval of 10 s, not on every poll', async () => {
    await pollAt(make(), 0, 3 * SECOND, 6 * SECOND, 9 * SECOND);
    expect(fake.list).toHaveBeenCalledTimes(1);
  });

  it('lists again once 10 s have passed', async () => {
    await pollAt(make(), 0, 3 * SECOND, 10 * SECOND);
    expect(fake.list).toHaveBeenCalledTimes(2);
  });

  it('keeps offering a card a job holds open through a change, until the job lets go', async () => {
    const src = make();
    const session = await opened(src, await settled(src), 'rclone-sftp-Trip');
    fake.listing = [item('Trip/a.jpg', 99), item('Wedding/c.jpg')];
    expect(ids(await pollAt(src, 2 * SETTLE_MS))).toContain('rclone-sftp-Trip');
    await session.close();
  });

  it('withdraws that card once the job has let go and it is still changing', async () => {
    const src = make();
    const session = await opened(src, await settled(src), 'rclone-sftp-Trip');
    fake.listing = [item('Trip/a.jpg', 99), item('Wedding/c.jpg')];
    await pollAt(src, 2 * SETTLE_MS);
    await session.close();
    expect(ids(await pollAt(src, 2 * SETTLE_MS + 11 * SECOND))).toEqual(['rclone-sftp-Wedding']);
  });

  it('counts a session closed twice once', async () => {
    const src = make();
    const first = await opened(src, await settled(src), 'rclone-sftp-Trip');
    const second = await opened(src, await pollAt(src, 2 * SETTLE_MS), 'rclone-sftp-Trip');
    await first.close();
    await first.close();
    fake.listing = [item('Trip/a.jpg', 99), item('Wedding/c.jpg')];
    expect(ids(await pollAt(src, 3 * SETTLE_MS))).toContain('rclone-sftp-Trip');
    await second.close();
  });

  it('refuses to open a card that changed in a relist since it was offered', async () => {
    const src = make();
    const cards = await settled(src);
    fake.listing = [item('Trip/a.jpg', 99), item('Wedding/c.jpg')];
    await pollAt(src, 2 * SETTLE_MS);
    await expect(opened(src, cards, 'rclone-sftp-Trip')).rejects.toThrow('Trip changed on the remote and has not settled');
  });

  it('refuses to list a card once it is closed', async () => {
    const src = make();
    const session = await opened(src, await settled(src), 'rclone-sftp-Trip');
    await session.close();
    await expect(listed(session)).rejects.toThrow('Card rclone-sftp-Trip is closed');
  });
});

describe('failures', () => {
  beforeEach(() => {
    fake.listing = [item('Trip/a.jpg')];
  });

  it('rejects the poll when rclone is not installed', async () => {
    await expect(make({}, { installed: () => Promise.resolve(false) }).poll()).rejects.toThrow(NOT_INSTALLED);
  });

  it('words the poll of a source whose rclone the installer left out as left out', async () => {
    setToolResolver({ platform: 'linux', resolve: () => Promise.resolve(undefined), forget: () => undefined, leftOut: () => new Set(['rclone']) });
    await expect(make({}, { installed: () => Promise.resolve(false) }).poll()).rejects.toThrow('rclone was left out when AIM was installed');
  });

  it('asks rcd nothing when rclone is not installed', async () => {
    await make({}, { installed: () => Promise.resolve(false) }).poll().catch(() => undefined);
    expect(fake.ensure).not.toHaveBeenCalled();
  });

  it('rejects the poll when the process has no rcd', async () => {
    await expect(make({}, { rcd: () => undefined }).poll()).rejects.toThrow(NO_RCD);
  });

  it('rejects the poll for a remote rclone.conf does not have', async () => {
    fake.remotes = ['local'];
    await expect(make().poll()).rejects.toThrow('Unknown rclone remote "sftp"');
  });

  it('lists nothing for a remote rclone.conf does not have', async () => {
    fake.remotes = ['local'];
    await make().poll().catch(() => undefined);
    expect(fake.list).not.toHaveBeenCalled();
  });

  it('rejects the poll with rclone\'s words and the place that failed to list', async () => {
    fake.list.mockRejectedValueOnce(new Error(NOT_THERE));
    await expect(make({ path: 'photos' }).poll()).rejects.toThrow(`Cannot list "sftp:photos": ${NOT_THERE}`);
  });

  it('rejects the poll when rcd cannot be started', async () => {
    fake.ensure.mockRejectedValueOnce(new Error('rclone rcd could not start: spawn rclone ENOENT'));
    await expect(make().poll()).rejects.toThrow('rclone rcd could not start: spawn rclone ENOENT');
  });

  it('answers a poll in the next 30 s with the same error, without asking the remote again', async () => {
    fake.list.mockRejectedValue(new Error(NOT_THERE));
    const src = make();
    await pollAt(src, 0).catch(() => undefined);
    await expect(pollAt(src, 29 * SECOND)).rejects.toThrow(NOT_THERE);
    expect(fake.list).toHaveBeenCalledTimes(1);
  });

  it('tries the remote again after 30 s', async () => {
    fake.list.mockRejectedValueOnce(new Error(NOT_THERE));
    const src = make();
    await pollAt(src, 0).catch(() => undefined);
    await pollAt(src, 30 * SECOND);
    expect(fake.list).toHaveBeenCalledTimes(2);
  });

  it('settles a folder from the first good listing after a failure', async () => {
    fake.list.mockRejectedValueOnce(new Error(NOT_THERE));
    const src = make();
    await pollAt(src, 0).catch(() => undefined);
    expect(ids(await pollAt(src, 30 * SECOND, 60 * SECOND, 91 * SECOND))).toEqual(['rclone-sftp-Trip']);
  });
});

describe('a call that hangs (R494)', () => {
  const never = (): Promise<never> => new Promise<never>(() => undefined);

  beforeEach(() => {
    fake.listing = [item('Trip/a.jpg')];
  });

  /** The card's files, downloaded while each bound in `bounds` is fired in turn, once its call has been made. */
  async function downloadExpiring(session: SourceSession, ...bounds: string[]): Promise<Materialized[]> {
    const done = downloaded(session, await listed(session));
    for (const what of bounds) await timers.expire(what); // NOSONAR in turn by design: each call is made only after the bound before it fired
    return done;
  }

  it('fails the poll when the listing never answers', async () => {
    fake.list.mockImplementation(never);
    const poll = make({}, { timeouts: { list: 20 } }).poll();
    await timers.expire('the listing');
    await expect(poll).rejects.toThrow('Cannot list "sftp:": rclone did not answer the listing within 0.02 s');
  });

  it('fails the poll when rcd never starts', async () => {
    fake.ensure.mockImplementation(never);
    const poll = make({}, { timeouts: { call: 20 } }).poll();
    await timers.expire('rcd start');
    await expect(poll).rejects.toThrow('rclone did not answer rcd start within 0.02 s');
  });

  it('fails the poll when the remote list never answers', async () => {
    fake.listRemotes.mockImplementation(never);
    const poll = make({}, { timeouts: { call: 20 } }).poll();
    await timers.expire('the remote list');
    await expect(poll).rejects.toThrow('rclone did not answer the remote list within 0.02 s');
  });

  it('fails the poll when the PATH lookup never answers', async () => {
    const poll = make({}, { installed: never, timeouts: { call: 20 } }).poll();
    await timers.expire('the rclone lookup');
    await expect(poll).rejects.toThrow('rclone did not answer the rclone lookup within 0.02 s');
  });

  it('cuts a relisting short at one overall deadline, although no call has outlived its own bound', async () => {
    fake.list.mockImplementation(never);
    const poll = make({}, { timeouts: { call: 50, list: 50, total: 30 } }).poll();
    // The listing is under way and its own 50 ms bound pending; only the whole relisting's 30 ms one fires.
    await timers.armed('the listing');
    timers.fire('the remote');
    await expect(poll).rejects.toThrow('rclone did not answer the remote within 0.03 s');
  });

  it('lets the listing take longer than another call', async () => {
    const answer = Promise.withResolvers<ListItem[]>();
    fake.list.mockImplementation(() => answer.promise);
    const poll = make({}, { timeouts: { call: 5, list: 500 } }).poll();
    await timers.armed('the listing');
    // A call's 5 ms pass while the listing is under way: no bound of the listing is due yet.
    timers.elapse(5);
    answer.resolve(fake.listing);
    expect(await poll).toEqual([]);
  });

  it('does not count a sleep: a bound that fires once, at a wake, is one slice of its time and not the whole of it', async () => {
    const answer = Promise.withResolvers<ListItem[]>();
    fake.list.mockImplementation(() => answer.promise);
    const poll = make().poll();
    await timers.armed('the listing');
    // The PC slept through the relisting: its overall 60 s bound fires at the wake, and the listing, which was never stuck, answers then.
    timers.fire('the remote');
    timers.fire('the listing');
    answer.resolve(fake.listing);
    expect(await poll).toEqual([]);
  });

  it('turns a late answer after the bound into nothing worse than the one error', async () => {
    const answer = Promise.withResolvers<ListItem[]>();
    fake.list.mockImplementation(() => answer.promise);
    const poll = make({}, { timeouts: { list: 5 } }).poll();
    await timers.expire('the listing');
    await expect(poll).rejects.toThrow('did not answer');
    answer.reject(new Error('late'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(fake.list).toHaveBeenCalledTimes(1);
  });

  it('gives a download whose copy never starts an error, and still downloads the other file of the batch', async () => {
    fake.listing = [item('Trip/a.jpg'), item('Trip/b.jpg')];
    const src = make({}, { timeouts: { call: 20 } });
    const session = await opened(src, await settled(src), 'rclone-sftp-Trip');
    const copy = fake.copyFile.getMockImplementation()!;
    fake.copyFile.mockImplementation((...args) => (args[1] === 'Trip/a.jpg' ? never() : copy(...args)));
    expect(await downloadExpiring(session, 'the copy of a.jpg')).toMatchObject([
      { file: { relpath: 'a.jpg' }, error: 'rclone did not answer the copy of a.jpg within 0.02 s' },
      { file: { relpath: 'b.jpg' }, path: path.join(work, 'b.jpg') },
    ]);
  });

  it('gives a download whose job status never answers an error, with the copy answered at once', async () => {
    const src = make({}, { timeouts: { call: 20 } });
    const session = await opened(src, await settled(src), 'rclone-sftp-Trip');
    fake.jobStatus.mockImplementation(never);
    const [result] = await downloadExpiring(session, 'the status of a.jpg');
    expect(result).toMatchObject({ error: 'rclone did not answer the status of a.jpg within 0.02 s' });
  });

  it('stops the job whose status never answered', async () => {
    const src = make({}, { timeouts: { call: 20 } });
    const session = await opened(src, await settled(src), 'rclone-sftp-Trip');
    fake.jobStatus.mockImplementation(never);
    await downloadExpiring(session, 'the status of a.jpg');
    expect(fake.stopJob).toHaveBeenCalledWith(1);
  });

  it('logs a stop that never answers, and the download still ends', async () => {
    const src = make({}, { timeouts: { call: 20 } });
    const session = await opened(src, await settled(src), 'rclone-sftp-Trip');
    fake.jobStatus.mockImplementation(never);
    fake.stopJob.mockImplementation(never);
    await downloadExpiring(session, 'the status of a.jpg', 'the stop of job 1');
    expect(logs).toContain('rclone: job 1 was not stopped: rclone did not answer the stop of job 1 within 0.02 s');
  });
});

describe('the rclone source type in the Settings form and the volume ids (M10, R528)', () => {
  it('titles all four fields, so the form does not label them from their keys', () => {
    const schema = z.toJSONSchema(rcloneSourceType.config, { io: 'input' }) as { properties: Record<string, { title?: string }> };
    expect(Object.entries(schema.properties).map(([key, prop]) => [key, prop.title])).toEqual([
      ['remote', 'Remote'],
      ['path', 'Folder on the remote'],
      ['cards', 'Cards'],
      ['settle_s', 'Settle seconds'],
    ]);
  });

  it('keeps the remote field\'s options list beside its title', () => {
    expect(RcloneSourceConfigSchema.shape.remote.meta()).toMatchObject({ title: 'Remote', options: 'rclone/remotes' });
  });

  it('gives remote a-b with folder c and remote a with folder b-c two ids, not one', async () => {
    fake.remotes = ['a', 'a-b'];
    fake.listing = [item('c/x.jpg')];
    const dashed = ids(await settled(make({ remote: 'a-b' })));
    fake.listing = [item('b-c/x.jpg')];
    const plain = ids(await settled(make({ remote: 'a' })));
    expect([dashed, plain]).toEqual([['rclone-a~b-c'], ['rclone-a-b-c']]);
  });

  it('leaves the id of a remote whose name holds no hyphen as it was', async () => {
    fake.remotes = ['my_nas.2'];
    fake.listing = [item('Trip/a.jpg')];
    expect(ids(await settled(make({ remote: 'my_nas.2' })))).toEqual(['rclone-my_nas.2-Trip']);
  });

  it('can tell the remote from the folder in an escaped id: no remote name holds a ~', () => {
    expect(RcloneSourceConfigSchema.safeParse({ remote: 'a~b' }).success).toBe(false);
  });
});

describe('a copy whose start rcd answers late (239)', () => {
  it('stops the job when its id arrives after the bound gave the file up', async () => {
    fake.listing = [item('Trip/a.jpg')];
    const src = make({}, { timeouts: { call: 20 } });
    const session = await opened(src, await settled(src), 'rclone-sftp-Trip');
    const answer = Promise.withResolvers<number>();
    fake.copyFile.mockImplementation(() => answer.promise);
    const done = downloaded(session, await listed(session));
    await timers.expire('the copy of a.jpg');
    expect(await done).toMatchObject([{ file: { relpath: 'a.jpg' }, error: 'rclone did not answer the copy of a.jpg within 0.02 s' }]);

    fake.jobs.set(9, { src: 'Trip/a.jpg', unfinished: 0, stopped: false });
    answer.resolve(9);
    await vi.waitFor(() => expect(fake.stopJob).toHaveBeenCalledWith(9));
  });

  it('says nothing and stops nothing when the start never answers and then fails', async () => {
    fake.listing = [item('Trip/a.jpg')];
    const src = make({}, { timeouts: { call: 20 } });
    const session = await opened(src, await settled(src), 'rclone-sftp-Trip');
    const answer = Promise.withResolvers<number>();
    fake.copyFile.mockImplementation(() => answer.promise);
    const done = downloaded(session, await listed(session));
    await timers.expire('the copy of a.jpg');
    await done;
    answer.reject(new Error('rclone rcd did not answer operations/copyfile within 120 s'));
    await new Promise((resolve) => setImmediate(resolve));
    expect([fake.stopJob.mock.calls, logs]).toEqual([[], []]);
  });
});

describe('downloads', () => {
  const BYTES = Buffer.from('first card bytes');

  beforeEach(() => {
    fake.listing = [item('Trip/a.jpg', BYTES.length), item('Trip/sub/b.mp4', 20), item('Trip/c.jpg')];
    fake.contents.set('sftp:photos|Trip/a.jpg', BYTES);
  });

  /** The id of the copy job started for `src`. */
  const jobOf = (src: string): number => [...fake.jobs].find(([, job]) => job.src === src)![0];

  async function trip(config: Partial<RcloneSourceConfig> = {}, deps: Partial<RcloneSourceDeps> = {}): Promise<SourceSession> {
    const src = make({ path: 'photos', ...config }, deps);
    return opened(src, await settled(src), 'rclone-sftp-Trip');
  }

  it('has no root: the importer downloads into its work dir', async () => {
    expect((await trip()).root).toBeUndefined();
  });

  it('is never a camera card', async () => {
    expect(await (await trip()).hasCameraFolders()).toBe(false);
  });

  it('has no kind, being neither a drop folder nor an upload', async () => {
    expect((await trip()).kind).toBeUndefined();
  });

  it('copies each file from the remote into the work dir under its relpath', async () => {
    const session = await trip();
    const results = await downloaded(session, await listed(session));
    expect(results.map((r) => ('path' in r ? path.relative(work, r.path).split(path.sep).join('/') : r.error)).sort()).toEqual(['a.jpg', 'c.jpg', 'sub/b.mp4']);
  });

  it('lands the bytes the remote holds', async () => {
    const session = await trip();
    await downloaded(session, await listed(session));
    expect(await readFile(path.join(work, 'a.jpg'))).toEqual(BYTES);
  });

  it('asks rclone to copy <path>/<folder>/<relpath> to the work dir, keeping its own checksum check', async () => {
    const session = await trip();
    await downloaded(session, (await listed(session)).slice(0, 1));
    expect(fake.copyFile).toHaveBeenCalledWith('sftp:photos', 'Trip/a.jpg', work, 'a.jpg', { IgnoreChecksum: false });
  });

  it('copies a file of a subfolder into the same subfolder of the work dir', async () => {
    const session = await trip();
    await downloaded(session, (await listed(session)).slice(2, 3));
    expect(fake.copyFile).toHaveBeenCalledWith('sftp:photos', 'Trip/sub/b.mp4', path.join(work, 'sub'), 'b.mp4', { IgnoreChecksum: false });
  });

  it('copies from the path itself in the whole mode', async () => {
    fake.listing = [item('Trip/a.jpg')];
    const src = make({ path: 'photos', cards: 'whole' });
    const session = await opened(src, await settled(src), 'rclone-sftp-photos');
    await downloaded(session, await listed(session));
    expect(fake.copyFile).toHaveBeenCalledWith('sftp:photos', 'Trip/a.jpg', path.join(work, 'Trip'), 'a.jpg', { IgnoreChecksum: false });
  });

  it('waits for a slow job and yields the file when it ends', async () => {
    fake.slow.set('Trip/a.jpg', 3);
    const session = await trip();
    const results = await downloaded(session, (await listed(session)).slice(0, 1));
    expect(results).toHaveLength(1);
    expect(fake.jobStatus).toHaveBeenCalledTimes(4);
  });

  it('gives a failed job rclone\'s error and the others their files', async () => {
    fake.broken.set('Trip/sub/b.mp4', 'failed to open source object: permission denied');
    const session = await trip();
    const results = await downloaded(session, await listed(session));
    expect(results.filter((r) => 'error' in r)).toEqual([expect.objectContaining({ error: 'failed to open source object: permission denied' })]);
  });

  it('yields the files that landed although another failed', async () => {
    fake.broken.set('Trip/sub/b.mp4', 'permission denied');
    const session = await trip();
    const results = await downloaded(session, await listed(session));
    expect(results.filter((r) => 'path' in r)).toHaveLength(2);
  });

  it('gives a copy rclone reports done but that left no file an error', async () => {
    const session = await trip();
    fake.copyFile.mockImplementationOnce(async () => 1);
    fake.jobs.set(1, { src: 'Trip/a.jpg', unfinished: 0, stopped: false });
    const [result] = await downloaded(session, (await listed(session)).slice(0, 1));
    expect(result).toMatchObject({ error: 'rclone did not download this file' });
  });

  it('gives a copyFile that throws that error for its file', async () => {
    const session = await trip();
    fake.copyFile.mockRejectedValueOnce(new Error('rclone rcd unreachable: fetch failed'));
    const [result] = await downloaded(session, (await listed(session)).slice(0, 1));
    expect(result).toMatchObject({ error: 'rclone rcd unreachable: fetch failed' });
  });

  it.each(['../escape.jpg', 'a/../../escape.jpg', '/abs.jpg', 'a//b.jpg', 'a\\..\\b.jpg', ''])('refuses the relpath %j, copying nothing', async (relpath) => {
    const session = await trip();
    const [result] = await downloaded(session, [{ relpath, size: 1, mtime: 0 }]);
    expect(result).toEqual({ file: { relpath, size: 1, mtime: 0 }, error: 'unsafe path' });
  });

  it('downloads a file whose name merely starts with two dots', async () => {
    const session = await trip();
    const [result] = await downloaded(session, [{ relpath: '..backup/x.jpg', size: 1, mtime: 0 }]);
    expect(result).toMatchObject({ path: path.join(work, '..backup', 'x.jpg') });
  });

  it('copies nothing for a refused relpath', async () => {
    const session = await trip();
    await downloaded(session, [{ relpath: '../escape.jpg', size: 1, mtime: 0 }]);
    expect(fake.copyFile).not.toHaveBeenCalled();
  });

  it('gives a file the listing could not read its error without copying it', async () => {
    const session = await trip();
    const [result] = await downloaded(session, [{ relpath: 'a.jpg', size: 1, mtime: 0, readError: 'permission denied' }]);
    expect(result).toMatchObject({ error: 'permission denied' });
  });

  it('gives every file an error when the process has no rcd any more', async () => {
    let rcd: RcClient | undefined = fake;
    const session = await trip({}, { rcd: () => rcd });
    rcd = undefined;
    const results = await downloaded(session, await listed(session));
    expect(results.map((r) => ('error' in r ? r.error : ''))).toEqual([NO_RCD, NO_RCD, NO_RCD]);
  });

  it('starts the next batch only when the consumer asks for more', async () => {
    const session = await trip({}, { batch: 2 });
    const stream = session.materializeMany!(await listed(session), work)[Symbol.asyncIterator]();
    await stream.next();
    expect(fake.copyFile).toHaveBeenCalledTimes(2);
    await stream.return?.();
  });

  it('stops the jobs still running when the consumer stops iterating', async () => {
    fake.slow.set('Trip/c.jpg', 1000);
    const session = await trip({}, { batch: 2 });
    const stream = session.materializeMany!(await listed(session), work)[Symbol.asyncIterator]();
    await stream.next();
    await stream.return?.();
    expect(fake.stopJob).toHaveBeenCalledWith(jobOf('Trip/c.jpg'));
  });

  it('does not stop a job that ended', async () => {
    fake.slow.set('Trip/c.jpg', 1000);
    const session = await trip({}, { batch: 2 });
    const stream = session.materializeMany!(await listed(session), work)[Symbol.asyncIterator]();
    await stream.next();
    await stream.return?.();
    expect(fake.stopJob).not.toHaveBeenCalledWith(jobOf('Trip/a.jpg'));
  });

  it('downloads one file through materialize()', async () => {
    const session = await trip();
    expect(await session.materialize({ relpath: 'a.jpg', size: BYTES.length, mtime: MOD_MS }, work)).toBe(path.join(work, 'a.jpg'));
  });

  it('throws the error of a file materialize() could not download', async () => {
    fake.broken.set('Trip/a.jpg', 'permission denied');
    const session = await trip();
    await expect(session.materialize({ relpath: 'a.jpg', size: 1, mtime: MOD_MS }, work)).rejects.toThrow('permission denied');
  });
});

describe.skipIf(!(await commandExists('rclone')))('the rclone source against a real rclone', () => {
  let dir: string;
  let served: string;
  let fixture: RcloneFixture | undefined;
  let tripBytes: Buffer;
  let subBytes: Buffer;

  const PAST = new Date(Date.UTC(2026, 9, 23, 14, 30, 12));

  /** A file of `bytes` under the served tree, its mtime `PAST`. */
  async function put(relpath: string, bytes: Buffer, when = PAST): Promise<void> {
    const file = path.join(served, ...relpath.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
    await utimes(file, when, when);
  }

  /** Every file under `root` with its size and mtime, sorted: what a remote looks like from outside. */
  async function snapshot(root: string): Promise<string[]> {
    const entries = await readdir(root, { recursive: true, withFileTypes: true });
    const rows = await Promise.all(
      entries.filter((e) => e.isFile()).map(async (e) => {
        const file = path.join(e.parentPath, e.name);
        const s = await stat(file);
        return `${path.relative(root, file).split(path.sep).join('/')}|${s.size}|${s.mtimeMs}`;
      }),
    );
    return rows.sort((a, b) => a.localeCompare(b));
  }

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'aim-rclone-source-'));
    served = path.join(dir, 'served');
    await mkdir(served);
    // The tree changes while it is served, so the server must not remember a listing (its dir cache lasts 5 min).
    fixture = await startRcloneFixture(dir, served, ['--dir-cache-time', '1ms']);
  }, TIMEOUT);

  beforeEach(async () => {
    setRcdProvider(() => fixture!.rcd);
    await rm(served, { recursive: true, force: true });
    tripBytes = randomBytes(64 * 1024);
    subBytes = randomBytes(2000);
    await put('Trip/a.jpg', tripBytes);
    await put('Trip/sub/b.mp4', subBytes);
    await put('Wedding/c.jpg', randomBytes(500));
    await put('loose.txt', Buffer.from('not a card'));
  });

  afterAll(async () => {
    await fixture?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  /** The two remotes of the fixture's rclone.conf, as the same tree: `local` by path, `sftp` served from its root. */
  const remotes = [
    ['local', (): Partial<RcloneSourceConfig> => ({ remote: 'local', path: served })],
    ['sftp', (): Partial<RcloneSourceConfig> => ({ remote: 'sftp', path: '' })],
  ] as const;

  describe.each(remotes)('on the %s remote', (name, configOf) => {
    const source = (extra: Partial<RcloneSourceConfig> = {}): RcloneSource =>
      new RcloneSource({
        config: RcloneSourceConfigSchema.parse({ ...configOf(), ...extra }),
        instance: 'real',
        log: (line) => logs.push(line),
        now: () => clock,
      });

    it(
      'offers a folder as a card once it has settled',
      async () => {
        expect(ids(await settled(source()))).toEqual([`rclone-${name}-Trip`, `rclone-${name}-Wedding`]);
      },
      TIMEOUT,
    );

    it(
      'imports a folder: lists it and downloads its files into the work dir, bytes intact',
      async () => {
        const src = source();
        const session = await opened(src, await settled(src), `rclone-${name}-Trip`);
        const files = await listed(session);
        await downloaded(session, files);
        expect([files.map((f) => f.relpath), (await readFile(path.join(work, 'a.jpg'))).equals(tripBytes), (await readFile(path.join(work, 'sub', 'b.mp4'))).equals(subBytes)]).toEqual([
          ['a.jpg', 'sub/b.mp4'],
          true,
          true,
        ]);
      },
      TIMEOUT,
    );

    it(
      'reports each file with the size and modification time the remote holds',
      async () => {
        const src = source();
        const session = await opened(src, await settled(src), `rclone-${name}-Trip`);
        expect(await listed(session)).toEqual([
          { relpath: 'a.jpg', size: tripBytes.length, mtime: PAST.getTime() },
          { relpath: 'sub/b.mp4', size: subBytes.length, mtime: PAST.getTime() },
        ]);
      },
      TIMEOUT,
    );

    it(
      'offers nothing new on a second poll: the same cards, the same files',
      async () => {
        const src = source();
        const first = await settled(src);
        const files = await listed(await opened(src, first, `rclone-${name}-Trip`));
        const second = await pollAt(src, 3 * SETTLE_MS);
        expect([second, await listed(await opened(src, second, `rclone-${name}-Trip`))]).toEqual([first, files]);
      },
      TIMEOUT,
    );

    it(
      'does not offer a folder that is still changing within settle_s',
      async () => {
        const src = source();
        await pollAt(src, 0, SETTLE_MS / 2);
        await put('Trip/c.jpg', randomBytes(100), new Date(Date.UTC(2026, 9, 24)));
        expect(ids(await pollAt(src, SETTLE_MS + SECOND))).toEqual([`rclone-${name}-Wedding`]);
      },
      TIMEOUT,
    );

    it(
      'offers that folder once it has stayed as it is for settle_s',
      async () => {
        const src = source();
        await pollAt(src, 0, SETTLE_MS / 2);
        await put('Trip/c.jpg', randomBytes(100), new Date(Date.UTC(2026, 9, 24)));
        expect(ids(await pollAt(src, SETTLE_MS + SECOND, 1.5 * SETTLE_MS, 2.1 * SETTLE_MS))).toEqual([`rclone-${name}-Trip`, `rclone-${name}-Wedding`]);
      },
      TIMEOUT,
    );

    it(
      'leaves the remote unchanged: nothing deleted, moved or touched',
      async () => {
        const before = await snapshot(served);
        const src = source();
        const session = await opened(src, await settled(src), `rclone-${name}-Trip`);
        await downloaded(session, await listed(session));
        await session.close();
        expect(await snapshot(served)).toEqual(before);
      },
      TIMEOUT,
    );

    it(
      'takes the whole path as one card in the whole mode, every file below it',
      async () => {
        const src = source({ cards: 'whole' });
        const session = await opened(src, await settled(src), `rclone-${name}-${name === 'local' ? path.basename(served) : 'root'}`);
        expect((await listed(session)).map((f) => f.relpath)).toEqual(['Trip/a.jpg', 'Trip/sub/b.mp4', 'Wedding/c.jpg', 'loose.txt']);
      },
      TIMEOUT,
    );
  });

  it(
    'rejects the poll for a path the remote does not have',
    async () => {
      const src = new RcloneSource({
        config: RcloneSourceConfigSchema.parse({ remote: 'sftp', path: 'nowhere' }),
        log: (line) => logs.push(line),
        now: () => clock,
      });
      await expect(src.poll()).rejects.toThrow(/Cannot list "sftp:nowhere": .*not found/i);
    },
    TIMEOUT,
  );

  it(
    'rejects the poll for a remote that refuses the login',
    async () => {
      const src = new RcloneSource({
        config: RcloneSourceConfigSchema.parse({ remote: 'sftp-bad' }),
        log: (line) => logs.push(line),
        now: () => clock,
      });
      await expect(src.poll()).rejects.toThrow(/Cannot list "sftp-bad:"/);
    },
    TIMEOUT,
  );
});
