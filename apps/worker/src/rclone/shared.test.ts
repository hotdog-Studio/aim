import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ExporterInstance } from '@aim/core/settings';
import { Rcd } from './rcd.ts';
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
    ).toEqual({ flags: ['--fast-list', '--b2-hard-delete=false', '--sftp-set-modtime=false'] });
  });

  it("starts rcd with one instance's bwlimit as --bwlimit, ahead of the extra flags (R108)", () => {
    expect(rcloneFlags([rclone('nas', { bwlimit: ' 20M ', extra_flags: ['--fast-list'] })])).toEqual({
      flags: ['--bwlimit', '20M', '--fast-list'],
    });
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
    expect(rcloneFlags([rclone('a', { bwlimit: '5M' }), rclone('b', { bwlimit: '5M' })])).toEqual({ flags: ['--bwlimit', '5M'] });
  });

  it('leaves --bwlimit out when no enabled instance sets one (R108)', () => {
    expect(rcloneFlags([rclone('a', { bwlimit: '' }), rclone('b', { bwlimit: '   ' }), rclone('c', { bwlimit: 5 }), rclone('d', {})])).toEqual({
      flags: [],
    });
  });
});

/** A stand-in rcd whose stop() settles once `stopped` does. */
function standIn(stopped: Promise<void>) {
  return {
    ensure: vi.fn(async () => undefined),
    listRemotes: vi.fn(async () => ['local']),
    fsInfo: vi.fn(async () => ({ Name: 'local', Hashes: [], Precision: 1 })),
    stat: vi.fn(async () => null),
    copyFile: vi.fn(async () => 7),
    jobStatus: vi.fn(async () => ({ finished: true, success: true, error: '' })),
    stats: vi.fn(async () => ({ bytes: 3 })),
    stopJob: vi.fn(async () => undefined),
    list: vi.fn(async () => []),
    stop: vi.fn(() => stopped),
  } satisfies ManagedRcd;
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
    });
    expect(h.built[0]!.rcd.ensure).toHaveBeenCalledTimes(3);
  });

  it('passes every rc call through to the rcd, each after ensure()', async () => {
    const h = harness();
    expect(await h.shared.fsInfo('local:/x')).toEqual({ Name: 'local', Hashes: [], Precision: 1 });
    expect(await h.shared.stat('local:/x', 'a')).toBeNull();
    expect(await h.shared.copyFile('/card', 'a', 'local:/x', 'a', { CheckSum: true })).toBe(7);
    expect(await h.shared.jobStatus(7)).toMatchObject({ finished: true });
    expect(await h.shared.stats('job/7')).toEqual({ bytes: 3 });
    await h.shared.stopJob(7);
    expect(await h.shared.list('local:/x', '', 1)).toEqual([]);
    const { rcd } = h.built[0]!;
    expect(rcd.fsInfo).toHaveBeenCalledWith('local:/x');
    expect(rcd.stat).toHaveBeenCalledWith('local:/x', 'a');
    expect(rcd.copyFile).toHaveBeenCalledWith('/card', 'a', 'local:/x', 'a', { CheckSum: true });
    expect(rcd.jobStatus).toHaveBeenCalledWith(7);
    expect(rcd.stats).toHaveBeenCalledWith('job/7');
    expect(rcd.stopJob).toHaveBeenCalledWith(7);
    expect(rcd.list).toHaveBeenCalledWith('local:/x', '', 1);
    expect(rcd.ensure).toHaveBeenCalledTimes(7);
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
    const children: FakeChild[] = [];
    const events: string[] = [];
    const spawnMock = vi.fn(() => {
      const child = new FakeChild(4300 + children.length);
      children.push(child);
      events.push('spawn');
      return child;
    });
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const rc = new URL(String(input)).pathname.slice(1);
      events.push(rc);
      return Response.json(rc === 'core/pid' ? { pid: children.at(-1)?.pid } : { item: null });
    });
    const shared = new SharedRcd({
      configPath: '/config/rclone/rclone.conf',
      addr: '127.0.0.1:5999',
      flags: () => ({ flags: [] }),
      log: () => {},
      build: (opts) => new Rcd({ ...opts, spawn: spawnMock as unknown as typeof spawn, fetch: fetchMock }),
    });
    try {
      expect(await shared.stat('local:/x', 'a')).toBeNull();
      children[0]!.exit();
      expect(await shared.stat('local:/x', 'b')).toBeNull();
      expect(events).toEqual(['spawn', 'core/pid', 'operations/stat', 'spawn', 'core/pid', 'operations/stat']);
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
