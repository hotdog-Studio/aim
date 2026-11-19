import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ExporterInstance } from '@aim/core/settings';
import { freeAddr } from '../../test/helpers/net.ts';
import { SysError, commandExists } from '../sys.ts';
import { Rcd, RcloneError } from './rcd.ts';
import type { RcdOptions } from './rcd.ts';
import { SharedRcd, rcloneFlags } from './shared.ts';
import type { ManagedRcd } from './shared.ts';

/** A stand-in `rclone rcd` child for a real Rcd: `exit()` ends it as a crash would. */
class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid: number;

  constructor(pid: number) {
    super();
    this.pid = pid;
    // What rclone says once it listens: the Rcd sends no password before it has.
    this.stderr.write('NOTICE: Serving remote control on http://127.0.0.1:5999/\n');
  }

  kill(): boolean {
    this.exit();
    return true;
  }

  exit(): void {
    this.emit('close', null, 'SIGTERM');
  }
}

const rclone = (id: string, config: Record<string, unknown>, enabled = true, order = 0): ExporterInstance => ({
  id,
  type: 'rclone',
  name: id.toUpperCase(),
  enabled,
  order,
  config,
});

describe('rcloneFlags', () => {
  it('unions the allowlisted extra_flags of the enabled rclone instances, each once, in instance order', () => {
    expect(
      rcloneFlags([
        rclone('b2', { extra_flags: ['--fast-list', '--b2-hard-delete=false'] }),
        { ...rclone('nas', { extra_flags: ['--sftp-set-modtime=false'] }), type: 'folder' },
        rclone('cold', { extra_flags: ['--s3-storage-class=GLACIER'] }, false),
        rclone('nas', { extra_flags: ['--sftp-set-modtime=false', '--fast-list', '--rm-rf', 7] }),
        rclone('bare', {}),
        rclone('odd', { extra_flags: '--fast-list' }),
        rclone('evil', { extra_flags: ['--webdav-bearer-token-command=id', '--sftp-ssh=ssh -o x', '--sftp-ssh'] }),
      ]),
    ).toEqual({
      flags: ['--fast-list', '--b2-hard-delete=false', '--sftp-set-modtime=false'],
      owners: new Map([
        ['--fast-list', ['"B2" (b2)', '"NAS" (nas)']],
        ['--b2-hard-delete', ['"B2" (b2)']],
        ['--sftp-set-modtime', ['"NAS" (nas)']],
      ]),
    });
  });

  it('drops the options that point every remote of a backend elsewhere or carry a credential (R115)', () => {
    const redirecting = ['--sftp-host=x', '--s3-endpoint=x', '--b2-key=x', '--drive-impersonate=x', '--webdav-url=x', '--sftp-user=x'];
    const kept = ['--s3-storage-class=GLACIER', '--drive-chunk-size=64M', '--sftp-set-modtime=false', '--fast-list'];
    expect(rcloneFlags([rclone('evil', { extra_flags: [...redirecting, ...kept] })]).flags).toEqual(kept);
  });

  it("starts rcd with one instance's bwlimit as --bwlimit, ahead of the extra flags (R108)", () => {
    expect(rcloneFlags([rclone('nas', { bwlimit: ' 20M ', extra_flags: ['--fast-list'] })]).flags).toEqual(['--bwlimit', '20M', '--fast-list']);
    expect(rcloneFlags([rclone('nas', { bwlimit: '08:00,5M 23:00,off' })]).flags).toEqual(['--bwlimit', '08:00,5M 23:00,off']);
  });

  it('takes the bwlimit of the lowest order when instances disagree, with one warning naming them (R108)', () => {
    const { flags, warning } = rcloneFlags([
      rclone('b2', { bwlimit: '5M' }, true, 2),
      rclone('nas', { bwlimit: '20M' }, true, 1),
      rclone('cold', { bwlimit: '1M' }, false, 0),
      rclone('usb', { bwlimit: '' }, true, 0),
    ]);
    expect(flags).toEqual(['--bwlimit', '20M']);
    expect(warning).toBe(
      'rclone instances set different bandwidth limits ("NAS" 20M, "B2" 5M); rclone keeps one for all, so "NAS"\'s 20M applies',
    );
    expect(rcloneFlags([rclone('a', { bwlimit: '5M' }), rclone('b', { bwlimit: '5M' })])).toEqual({ flags: ['--bwlimit', '5M'], owners: new Map() });
  });

  it('leaves --bwlimit out when no enabled instance sets one (R108)', () => {
    expect(rcloneFlags([rclone('a', { bwlimit: '' }), rclone('b', { bwlimit: '   ' }), rclone('c', { bwlimit: 5 }), rclone('d', {})])).toEqual({
      flags: [],
      owners: new Map(),
    });
  });
});

/**
 * A stand-in rcd whose stop() settles once `stopped` does. Like rclone, it numbers its copy jobs
 * from 1; `starts` is how many children it has spawned (a test raises it to simulate a respawn).
 */
function standIn(stopped: Promise<void>) {
  let lastJob = 0;
  return {
    starts: 1,
    ensure: vi.fn(async () => undefined),
    listRemotes: vi.fn(async () => ['local']),
    fsInfo: vi.fn(async () => ({ Name: 'local', Hashes: [], Precision: 1 })),
    stat: vi.fn(async () => null),
    copyFile: vi.fn(async () => ++lastJob),
    jobStatus: vi.fn(async () => ({ finished: false, success: false, error: '' })),
    stats: vi.fn(async () => ({ bytes: 3 })),
    stopJob: vi.fn(async () => undefined),
    stopGroup: vi.fn(async () => undefined),
    deleteStats: vi.fn(async () => undefined),
    list: vi.fn(async () => []),
    stop: vi.fn(() => stopped),
  } satisfies ManagedRcd;
}

/** Where the stand-in children say rclone is: found, whatever this machine has installed. */
const foundRclone = async (name: string) => ({ name, path: '/usr/bin/rclone', via: 'path' as const, runnable: true as const });

/** A SharedRcd over a real Rcd whose children and rc answers are fakes; `events` logs spawns and posts in order. */
function overFakeChildren() {
  const children: FakeChild[] = [];
  const events: string[] = [];
  const spawnMock = vi.fn(() => {
    const child = new FakeChild(4300 + children.length);
    children.push(child);
    events.push('spawn');
    return child;
  });
  const answer = (rc: string): unknown => {
    if (rc === 'core/pid') return { pid: children.at(-1)?.pid };
    if (rc === 'operations/copyfile') return { jobid: 1 };
    if (rc === 'job/status') return { finished: false, success: false, error: '' };
    return { item: null };
  };
  const fetchMock = vi.fn<typeof fetch>(async (input) => {
    const rc = new URL(String(input)).pathname.slice(1);
    events.push(rc);
    // A daemon that does as asked: `core/quit` ends the stand-in, so a stop() does not wait out its 3 s (Task 187).
    if (rc === 'core/quit') children.at(-1)?.exit();
    return Response.json(answer(rc));
  });
  const shared = new SharedRcd({
    configPath: '/config/rclone/rclone.conf',
    addr: '127.0.0.1:5999',
    flags: () => ({ flags: [] }),
    log: () => {},
    // The tree killer is never aimed at a stand-in's made-up pid: it ends the stand-in itself.
    build: (opts) => new Rcd({ ...opts, resolveTool: foundRclone, spawn: spawnMock as unknown as typeof spawn, fetch: fetchMock, endTree: async (pid) => void children.find((c) => c.pid === pid)?.kill() }),
  });
  return { shared, children, events };
}

/** One rcd the SharedRcd built: its options, and `release()` to let its stop() finish. */
interface Built {
  readonly opts: RcdOptions;
  readonly rcd: ReturnType<typeof standIn>;
  release(): void;
}

function harness(initial: string[] = [], initialWarning?: string) {
  let flags = initial;
  let warning = initialWarning;
  const built: Built[] = [];
  const log = vi.fn<(line: string) => void>();
  const shared = new SharedRcd({
    configPath: '/config/rclone/rclone.conf',
    addr: '127.0.0.1:5999',
    flags: () => ({ flags, warning }),
    log,
    build: (opts) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      const rcd = standIn(promise);
      built.push({ opts, rcd, release: resolve });
      return rcd;
    },
  });
  return {
    shared,
    built,
    log,
    setFlags: (next: string[], nextWarning?: string) => {
      flags = next;
      warning = nextWarning;
    },
  };
}

describe('SharedRcd', () => {
  it('builds one rcd on first use, with the config, the address and the flags of that moment', async () => {
    const h = harness(['--fast-list']);
    expect(h.built).toEqual([]);
    await h.shared.ensure();
    expect(await h.shared.listRemotes()).toEqual(['local']);
    h.setFlags(['--size-only']);
    await h.shared.ensure();
    expect(h.built).toHaveLength(1);
    expect(h.built[0]!.opts).toEqual({
      configPath: '/config/rclone/rclone.conf',
      addr: '127.0.0.1:5999',
      extraFlags: ['--fast-list'],
      // The worker's log, so each rcd says how long it took to start.
      log: h.log,
    });
    expect(h.built[0]!.rcd.ensure).toHaveBeenCalledTimes(3);
  });

  it('passes every rc call through to the rcd, each after ensure(), job ids translated', async () => {
    const h = harness();
    expect(await h.shared.fsInfo('local:/x')).toEqual({ Name: 'local', Hashes: [], Precision: 1 });
    expect(await h.shared.stat('local:/x', 'a')).toBeNull();
    await h.shared.copyFile('/card', 'a', 'local:/x', 'a');
    const id = await h.shared.copyFile('/card', 'b', 'local:/x', 'b', { CheckSum: true });
    expect(await h.shared.stats(`job/${id}`)).toEqual({ bytes: 3 });
    expect(await h.shared.stats()).toEqual({ bytes: 3 });
    await h.shared.stopJob(id);
    expect(await h.shared.jobStatus(id)).toMatchObject({ finished: false });
    expect(await h.shared.list('local:/x', '', 1)).toEqual([]);
    const { rcd } = h.built[0]!;
    expect(rcd.fsInfo).toHaveBeenCalledWith('local:/x');
    expect(rcd.stat).toHaveBeenCalledWith('local:/x', 'a');
    expect(rcd.copyFile).toHaveBeenLastCalledWith('/card', 'b', 'local:/x', 'b', { CheckSum: true }, 'aim/2');
    expect(rcd.stats.mock.calls).toEqual([['aim/2'], [undefined]]);
    expect(rcd.stopJob).toHaveBeenCalledWith(2);
    expect(rcd.jobStatus).toHaveBeenCalledWith(2);
    expect(rcd.list).toHaveBeenCalledWith('local:/x', '', 1);
    expect(rcd.ensure).toHaveBeenCalledTimes(9);
  });

  it('runs every copy in a stats group of its own and stops that group when the start was not answered, then fails as the start did (239)', async () => {
    const h = harness();
    await h.shared.ensure();
    const { rcd } = h.built[0]!;
    rcd.copyFile.mockRejectedValueOnce(new RcloneError(0, 'rclone rcd did not answer operations/copyfile within 120 s'));
    await expect(h.shared.copyFile('/card', 'a', 'local:/x', 'a')).rejects.toThrow('did not answer operations/copyfile');
    expect(rcd.copyFile).toHaveBeenCalledWith('/card', 'a', 'local:/x', 'a', undefined, 'aim/1');
    expect(rcd.stopGroup).toHaveBeenCalledWith('aim/1');
  });

  it('does not stop a group for a copy whose start was answered', async () => {
    const h = harness();
    await h.shared.copyFile('/card', 'a', 'local:/x', 'a');
    expect(h.built[0]!.rcd.stopGroup).not.toHaveBeenCalled();
  });

  it('logs a group that could not be stopped, and still fails as the start did', async () => {
    const h = harness();
    await h.shared.ensure();
    const { rcd } = h.built[0]!;
    rcd.copyFile.mockRejectedValueOnce(new RcloneError(0, 'rclone rcd did not answer operations/copyfile within 120 s'));
    rcd.stopGroup.mockRejectedValueOnce(new RcloneError(0, 'rclone rcd unreachable: refused'));
    await expect(h.shared.copyFile('/card', 'a', 'local:/x', 'a')).rejects.toThrow('did not answer');
    await vi.waitFor(() =>
      expect(h.log).toHaveBeenCalledWith('rclone: the copy in group aim/1 could not be stopped after its start was not answered: rclone rcd unreachable: refused'),
    );
  });

  it.each([
    ['a refused connection', new RcloneError(0, 'rclone rcd unreachable: connect ECONNREFUSED')],
    ['an error answer', new RcloneError(400, 'bad request')],
    ['a plain failure', new Error('start failed')],
  ])('stops no group and logs nothing when the start failed with %s, which never reached rcd to make a job', async (_what, failure) => {
    const h = harness();
    await h.shared.ensure();
    const { rcd } = h.built[0]!;
    rcd.copyFile.mockRejectedValueOnce(failure);
    await expect(h.shared.copyFile('/card', 'a', 'local:/x', 'a')).rejects.toBe(failure);
    expect([rcd.stopGroup.mock.calls, rcd.deleteStats.mock.calls, h.log.mock.calls]).toEqual([[], [], []]);
  });

  it('forgets the stats group of a copy whose start was not answered, once it is stopped', async () => {
    const h = harness();
    await h.shared.ensure();
    const { rcd } = h.built[0]!;
    rcd.copyFile.mockRejectedValueOnce(new RcloneError(0, 'rclone rcd did not answer operations/copyfile within 120 s'));
    await h.shared.copyFile('/card', 'a', 'local:/x', 'a').catch(() => undefined);
    await vi.waitFor(() => expect(rcd.deleteStats).toHaveBeenCalledWith('aim/1'));
  });

  it('forgets the stats group of a copy when job/status reports it finished, and not before', async () => {
    const h = harness();
    const id = await h.shared.copyFile('/card', 'a', 'local:/x', 'a');
    const { rcd } = h.built[0]!;
    await h.shared.jobStatus(id);
    expect(rcd.deleteStats).not.toHaveBeenCalled();
    rcd.jobStatus.mockResolvedValueOnce({ finished: true, success: true, error: '' });
    await h.shared.jobStatus(id);
    await vi.waitFor(() => expect(rcd.deleteStats).toHaveBeenCalledWith('aim/1'));
  });

  it('does not mind a stats group that cannot be forgotten', async () => {
    const h = harness();
    const id = await h.shared.copyFile('/card', 'a', 'local:/x', 'a');
    const { rcd } = h.built[0]!;
    rcd.deleteStats.mockRejectedValueOnce(new RcloneError(500, 'no such group'));
    rcd.jobStatus.mockResolvedValueOnce({ finished: true, success: true, error: '' });
    expect(await h.shared.jobStatus(id)).toMatchObject({ finished: true });
    expect(h.log).not.toHaveBeenCalled();
  });

  it('never reuses a group: a failed start has used its id', async () => {
    const h = harness();
    await h.shared.ensure();
    const { rcd } = h.built[0]!;
    rcd.copyFile.mockRejectedValueOnce(new Error('start failed'));
    await h.shared.copyFile('/card', 'a', 'local:/x', 'a').catch(() => undefined);
    const id = await h.shared.copyFile('/card', 'b', 'local:/x', 'b');
    expect(id).toBe(2);
    expect(rcd.copyFile).toHaveBeenLastCalledWith('/card', 'b', 'local:/x', 'b', undefined, 'aim/2');
  });

  it('passes the listing options through to the rcd', async () => {
    const h = harness();
    await h.shared.list('local:/x', 'sub', 1, { recurse: true, filesOnly: true });
    expect(h.built[0]!.rcd.list).toHaveBeenCalledWith('local:/x', 'sub', 1, { recurse: true, filesOnly: true });
  });

  it("translates a façade id that differs from the child's own for stats and stopJob (R109)", async () => {
    const h = harness(['--fast-list']);
    await h.shared.copyFile('/card', 'a', 'local:/x', 'a');
    await h.shared.copyFile('/card', 'b', 'local:/x', 'b');
    h.setFlags([]);
    h.shared.refresh();
    h.built[0]!.release();
    const id = await h.shared.copyFile('/card', 'c', 'local:/x', 'c');
    const next = h.built[1]!.rcd;
    expect([id, await next.copyFile.mock.results[0]!.value]).toEqual([3, 1]);
    expect(await h.shared.stats(`job/${id}`)).toEqual({ bytes: 3 });
    await h.shared.stopJob(id);
    expect(next.stats).toHaveBeenCalledWith('aim/3');
    expect(next.stopJob).toHaveBeenCalledWith(1);
  });

  it('forgets a job whose job/status call failed, as its caller gives it up', async () => {
    const h = harness();
    const id = await h.shared.copyFile('/card', 'a', 'local:/x', 'a');
    const { rcd } = h.built[0]!;
    rcd.jobStatus.mockRejectedValueOnce(new RcloneError(0, 'rclone rcd did not answer job/status within 120 s'));
    await expect(h.shared.jobStatus(id)).rejects.toThrow('rclone rcd did not answer job/status within 120 s');
    expect(await h.shared.jobStatus(id)).toEqual({ finished: true, success: false, error: 'rclone restarted' });
    expect(rcd.jobStatus).toHaveBeenCalledTimes(1);
  });

  it('forgets a job whose job/stop call failed, as its caller gives it up rather than wait it out', async () => {
    const h = harness();
    const id = await h.shared.copyFile('/card', 'a', 'local:/x', 'a');
    const { rcd } = h.built[0]!;
    rcd.stopJob.mockRejectedValueOnce(new RcloneError(500, 'job not found'));
    await expect(h.shared.stopJob(id)).rejects.toThrow('job not found');
    expect(await h.shared.jobStatus(id)).toEqual({ finished: true, success: false, error: 'rclone restarted' });
    expect(rcd.jobStatus).not.toHaveBeenCalled();
  });

  it('builds each rcd with the env it was given', async () => {
    const env = { PATH: '/usr/local/bin:/usr/bin', TZ: 'Europe/London' };
    const built: RcdOptions[] = [];
    const shared = new SharedRcd({
      configPath: '/config/rclone/rclone.conf',
      env,
      flags: () => ({ flags: [] }),
      log: () => {},
      build: (opts) => {
        built.push(opts);
        return standIn(Promise.resolve());
      },
    });
    await shared.ensure();
    expect(built.map((o) => o.env)).toEqual([env]);
  });

  it('forgets a job once it reports finished; its id then answers locally (R109)', async () => {
    const h = harness();
    const id = await h.shared.copyFile('/card', 'a', 'local:/x', 'a');
    const { rcd } = h.built[0]!;
    rcd.jobStatus.mockResolvedValueOnce({ finished: true, success: true, error: '' });
    expect(await h.shared.jobStatus(id)).toEqual({ finished: true, success: true, error: '' });
    expect(await h.shared.jobStatus(id)).toEqual({ finished: true, success: false, error: 'rclone restarted' });
    expect(rcd.jobStatus).toHaveBeenCalledTimes(1);
  });

  it('answers the jobs of a replaced rcd locally, and never reuses their ids (R109)', async () => {
    const h = harness(['--fast-list']);
    const before = [await h.shared.copyFile('/card', 'a', 'local:/x', 'a'), await h.shared.copyFile('/card', 'b', 'local:/x', 'b')];
    const old = h.built[0]!;
    h.setFlags([]);
    h.shared.refresh();
    old.release();
    expect(await h.shared.jobStatus(before[0]!)).toEqual({ finished: true, success: false, error: 'rclone restarted' });
    expect(await h.shared.stats(`job/${before[1]}`)).toEqual({ bytes: 0 });
    await h.shared.stopJob(before[1]!);
    expect(old.rcd.jobStatus).not.toHaveBeenCalled();
    expect(old.rcd.stats).not.toHaveBeenCalled();
    expect(old.rcd.stopJob).not.toHaveBeenCalled();
    // Nothing was started just to say so.
    expect(h.built).toHaveLength(1);

    const after = await h.shared.copyFile('/card', 'c', 'local:/x', 'c');
    const next = h.built[1]!.rcd;
    expect(await next.copyFile.mock.results[0]!.value).toBe(1);
    expect(before).not.toContain(after);
    await h.shared.jobStatus(after);
    expect(next.jobStatus).toHaveBeenCalledWith(1);
  });

  it('answers locally for a job whose child was respawned since (R109)', async () => {
    const h = harness();
    const id = await h.shared.copyFile('/card', 'a', 'local:/x', 'a');
    const { rcd } = h.built[0]!;
    rcd.starts = 2;
    expect(await h.shared.jobStatus(id)).toEqual({ finished: true, success: false, error: 'rclone restarted' });
    expect(await h.shared.stats(`job/${id}`)).toEqual({ bytes: 0 });
    await h.shared.stopJob(id);
    expect(rcd.jobStatus).not.toHaveBeenCalled();
    expect(rcd.stats).not.toHaveBeenCalled();
    expect(rcd.stopJob).not.toHaveBeenCalled();
  });

  it('does not start a new rcd for a call suspended while a retire lands (R109)', async () => {
    const h = harness(['--fast-list']);
    await h.shared.ensure();
    const stat = h.shared.stat('local:/x', 'a');
    // The call has not resumed yet when the flags change under it.
    h.setFlags([]);
    h.shared.refresh();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.built).toHaveLength(1);
    expect(h.built[0]!.rcd.stat).not.toHaveBeenCalled();
    h.built[0]!.release();
    expect(await stat).toBeNull();
    expect(h.built).toHaveLength(2);
    expect(h.built[1]!.rcd.stat).toHaveBeenCalledTimes(1);
  });

  it('starts the rebuilt rcd before a call of any kind posts to it, once the old one has exited', async () => {
    const h = harness(['--fast-list']);
    await h.shared.ensure();
    h.setFlags([]);
    h.shared.refresh();
    const stat = h.shared.stat('local:/x', 'a');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.built).toHaveLength(1);
    h.built[0]!.release();
    expect(await stat).toBeNull();
    const next = h.built[1]!.rcd;
    expect(next.ensure).toHaveBeenCalledTimes(1);
    expect(next.ensure.mock.invocationCallOrder[0]).toBeLessThan(next.stat.mock.invocationCallOrder[0]!);
  });

  it('respawns a child that died before the next call of any kind, and posts once it answers', async () => {
    const { shared, children, events } = overFakeChildren();
    try {
      expect(await shared.stat('local:/x', 'a')).toBeNull();
      children[0]!.exit();
      expect(await shared.stat('local:/x', 'b')).toBeNull();
      expect(events).toEqual(['spawn', 'core/pid', 'operations/stat', 'spawn', 'core/pid', 'operations/stat']);
    } finally {
      await shared.stop();
    }
  });

  it("never polls the respawned child for a job its dead predecessor issued, though both number from 1 (R109)", async () => {
    const { shared, children, events } = overFakeChildren();
    try {
      const old = await shared.copyFile('/card', 'a', 'local:/x', 'a');
      expect(await shared.jobStatus(old)).toMatchObject({ finished: false });
      children[0]!.exit();
      expect(await shared.jobStatus(old)).toEqual({ finished: true, success: false, error: 'rclone restarted' });
      const fresh = await shared.copyFile('/card', 'b', 'local:/x', 'b');
      expect(fresh).not.toBe(old);
      expect(events).toEqual([
        'spawn',
        'core/pid',
        'operations/copyfile',
        'job/status',
        'spawn',
        'core/pid',
        'operations/copyfile',
      ]);
    } finally {
      await shared.stop();
    }
  });

  it('keeps the rcd when the settings change but the flags do not, and builds nothing before first use', async () => {
    const h = harness(['--fast-list']);
    h.shared.refresh();
    expect(h.built).toEqual([]);
    await h.shared.ensure();
    h.shared.refresh();
    await h.shared.ensure();
    expect(h.built).toHaveLength(1);
    expect(h.built[0]!.rcd.stop).not.toHaveBeenCalled();
  });

  it('stops an rcd whose flags changed, and starts the next only once it has exited', async () => {
    const h = harness(['--fast-list']);
    await h.shared.ensure();
    h.setFlags(['--fast-list', '--s3-storage-class=GLACIER']);
    h.shared.refresh();
    const old = h.built[0]!;
    expect(old.rcd.stop).toHaveBeenCalledTimes(1);

    let started = false;
    const next = h.shared.ensure().then(() => {
      started = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).toBe(false);
    old.release();
    await next;
    expect(h.built).toHaveLength(2);
    expect(h.built[1]!.opts.extraFlags).toEqual(['--fast-list', '--s3-storage-class=GLACIER']);
    expect(h.built[1]!.rcd.ensure).toHaveBeenCalledTimes(1);
  });

  it('logs the flags warning once per rcd built, and rebuilds when only the bwlimit changed (R108)', async () => {
    const h = harness(['--bwlimit', '20M'], 'rclone instances set different bandwidth limits (…)');
    await h.shared.ensure();
    await h.shared.listRemotes();
    h.shared.refresh();
    expect(h.log.mock.calls).toEqual([['rclone instances set different bandwidth limits (…)']]);
    expect(h.built[0]!.opts.extraFlags).toEqual(['--bwlimit', '20M']);

    h.setFlags(['--bwlimit', '5M']);
    h.shared.refresh();
    expect(h.built[0]!.rcd.stop).toHaveBeenCalledTimes(1);
    h.built[0]!.release();
    await h.shared.ensure();
    expect(h.built[1]!.opts.extraFlags).toEqual(['--bwlimit', '5M']);
    expect(h.log).toHaveBeenCalledTimes(1);
  });

  it('logs an rcd that does not stop cleanly and still moves on', async () => {
    const h = harness(['--fast-list']);
    await h.shared.ensure();
    h.built[0]!.rcd.stop.mockRejectedValueOnce(new Error('kill EPERM'));
    h.setFlags([]);
    h.shared.refresh();
    await h.shared.ensure();
    expect(h.log).toHaveBeenCalledWith('rclone rcd did not stop cleanly: kill EPERM');
    expect(h.built).toHaveLength(2);
  });

  it('stop() stops the rcd and waits for it; nothing is built after', async () => {
    const h = harness();
    await h.shared.ensure();
    let stopped = false;
    const stopping = h.shared.stop().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(stopped).toBe(false);
    h.built[0]!.release();
    await stopping;
    expect(h.built[0]!.rcd.stop).toHaveBeenCalledTimes(1);
    await expect(h.shared.ensure()).rejects.toThrow('rclone rcd is shut down');
    await expect(h.shared.listRemotes()).rejects.toThrow('rclone rcd is shut down');
    expect(h.built).toHaveLength(1);
  });

  it('stop() before any use builds nothing', async () => {
    const h = harness();
    await h.shared.stop();
    expect(h.built).toEqual([]);
  });
});

/** An rcd child that prints `stderr` and exits with code 1 before it answers, as rclone does on a bad flag. */
class RefusingChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 4400;

  constructor(stderr: string) {
    super();
    // `close` once the reader has drained stderr, as Node emits it.
    this.stderr.once('end', () => setImmediate(() => this.emit('close', 1, null)));
    this.stderr.end(stderr);
    this.stdout.end();
  }

  kill(): boolean {
    return true;
  }
}

/** A SharedRcd over a real Rcd whose child refuses to start with `stderr`; nothing answers on the port. */
function refusedWith(stderr: string, instances: ExporterInstance[]) {
  const spawnMock = vi.fn(() => new RefusingChild(stderr));
  const fetchMock = vi.fn<typeof fetch>(() => Promise.reject(new TypeError('fetch failed')));
  return new SharedRcd({
    configPath: '/config/rclone/rclone.conf',
    addr: '127.0.0.1:5999',
    flags: () => rcloneFlags(instances),
    log: () => {},
    build: (opts) => new Rcd({ ...opts, resolveTool: foundRclone, spawn: spawnMock as unknown as typeof spawn, fetch: fetchMock, endTree: async () => {} }),
  });
}

describe('SharedRcd start failures (R129)', () => {
  const instances = [
    rclone('cold', { extra_flags: ['--s3-storage-clas=GLACIER', '--fast-list'] }),
    rclone('b2', { extra_flags: ['--fast-list'] }),
    rclone('hot', { extra_flags: ['--s3-storage-clas=STANDARD'] }, true, 1),
  ];

  it('names the instances whose extra_flags hold the flag rclone does not know', async () => {
    const shared = refusedWith('Error: unknown flag: --s3-storage-clas\nUsage:\n  rclone rcd <path to files to serve>* [flags]\n', instances);
    const err = await shared.ensure().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(SysError);
    expect((err as Error).message).toMatch(
      /^rclone rcd did not start: unknown flag --s3-storage-clas in the extra_flags of "COLD" \(cold\), "HOT" \(hot\): Error: unknown flag: --s3-storage-clas\n/,
    );
    // The same words reach every rc call, so validate() and export() of each instance say them.
    await expect(shared.listRemotes()).rejects.toThrow(/in the extra_flags of "COLD" \(cold\), "HOT" \(hot\)/);
  });

  it("names the instances whose extra_flags give an option a value rclone refuses, in pflag's words", async () => {
    const nas = [rclone('nas', { extra_flags: ['--sftp-set-modtime=maybe', '--drive-chunk-size=1"0'] }), rclone('b2', { extra_flags: ['--fast-list'] })];
    const modtime = refusedWith(
      'Error: invalid argument "maybe" for "--sftp-set-modtime" flag: strconv.ParseBool: parsing "maybe": invalid syntax\nUsage:\n',
      nas,
    );
    await expect(modtime.ensure()).rejects.toThrow(
      /^rclone rcd did not start: invalid value for --sftp-set-modtime in the extra_flags of "NAS" \(nas\): Error: invalid argument "maybe"/,
    );
    // pflag quotes the value as Go's %q does, so a quote inside it comes escaped.
    const chunk = refusedWith('Fatal error: invalid argument "1\\"0" for "--drive-chunk-size" flag: parsing "1\\"0" as fs.SizeSuffix failed\n', nas);
    await expect(chunk.ensure()).rejects.toThrow(/^rclone rcd did not start: invalid value for --drive-chunk-size in the extra_flags of "NAS" \(nas\): /);
  });

  it('leaves the error as rclone gave it when no instance set the flag, or the start failed otherwise', async () => {
    const unknown = refusedWith('Error: unknown flag: --bwlimitt\n', instances);
    await expect(unknown.ensure()).rejects.toThrow(/^rclone rcd exited with code 1 before answering: Error: unknown flag: --bwlimitt$/);
    const bind = refusedWith('Failed to start remote control: bind: address already in use\n', instances);
    await expect(bind.ensure()).rejects.toThrow(/^rclone rcd exited with code 1 before answering: Failed to start/);
  });
});

describe.skipIf(!(await commandExists('rclone')))('SharedRcd against a real rclone', () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'aim-shared-rcd-'));
  });

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('names the instance whose extra_flags give a backend option a value rclone refuses', { timeout: 30_000 }, async () => {
    const shared = new SharedRcd({
      configPath: path.join(dir, 'rclone.conf'),
      addr: freeAddr,
      flags: () => rcloneFlags([rclone('nas', { extra_flags: ['--sftp-set-modtime=maybe'] })]),
      log: () => {},
    });
    try {
      await expect(shared.ensure()).rejects.toThrow(
        /^rclone rcd did not start: invalid value for --sftp-set-modtime in the extra_flags of "NAS" \(nas\): /,
      );
    } finally {
      await shared.stop();
    }
  });

  it('names the instance whose extra_flags hold a misspelt backend option (R129)', { timeout: 30_000 }, async () => {
    const shared = new SharedRcd({
      configPath: path.join(dir, 'rclone.conf'),
      addr: freeAddr,
      flags: () => rcloneFlags([rclone('cold', { extra_flags: ['--s3-storage-clas=GLACIER'] })]),
      log: () => {},
    });
    try {
      await expect(shared.ensure()).rejects.toThrow(
        /^rclone rcd did not start: unknown flag --s3-storage-clas in the extra_flags of "COLD" \(cold\): /,
      );
    } finally {
      await shared.stop();
    }
  });
});
