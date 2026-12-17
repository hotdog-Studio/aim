import { execFile, spawn as startProcess } from 'node:child_process';
import type { spawn, SpawnOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { freeAddr } from '../../test/helpers/net.ts';
import { startRcd } from '../../test/helpers/rclone.ts';
import { currentPlatform } from '@aim/core/platform';
import { SLOW_CALL_TIMEOUT_MS } from '@aim/core/util';
import { createToolResolver, setToolResolver } from '../tools.ts';
import { commandExists, KILL_GRACE_MS, SysError } from '../sys.ts';
import type { EndTreeOptions } from '../sys.ts';
import { RCD_END_LIST_MS, READY_TIMEOUT_MS, Rcd, RcloneError, STOP_GRACE_MS } from './rcd.ts';
import type { JobStatus, RcdOptions } from './rcd.ts';

const ADDR = '127.0.0.1:5999';
const RCLONE_AT = '/usr/bin/rclone';
const CONFIG = '/config/rclone/rclone.conf';
const MiB = 1024 * 1024;
/** The Authorization header value of a user and a password. */
function basicOf(user: string | undefined, pass: string | undefined): string {
  const token = Buffer.from(`${user}:${pass}`).toString('base64');
  return `Basic ${token}`;
}
/** What rclone writes to stderr once its rc server listens on `addr`, in its default log format. */
const servingLine = (addr: string): string => `2026/11/19 04:07:21 NOTICE: Serving remote control on http://${addr}/\n`;
const SERVING_NOTICE = servingLine('127.0.0.1:5999');
/** The pid of the last FakeChild; each one gets the next. */
let lastPid = 4242;

/** A stand-in `rclone rcd` child: piped stdout/stderr, and a `kill()` that ends it on chosen signals. */
class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly signals: string[] = [];
  readonly pid: number | undefined;
  /** The signals this child dies of; it ignores any other. */
  diesOn = ['SIGTERM', 'SIGKILL'];
  /** Set once it has been told to exit, whether or not its pipes have drained yet. */
  dead = false;
  /** What Node sets once the process has exited, before `close` (which waits for the pipes). */
  exitCode: number | null = null;
  signalCode: string | null = null;

  /** Whether the harness has it say, once spawned, that it listens on the address it was given. */
  readonly serving: boolean;

  /** `spawned` false: a child whose spawn failed, so it has no pid; `serving` false: one that never binds its port (no word of it on stderr). */
  constructor(spawned = true, serving = true) {
    super();
    lastPid += 1;
    this.pid = spawned ? lastPid : undefined;
    this.serving = serving;
  }

  kill(signal = 'SIGTERM'): boolean {
    this.signals.push(signal);
    if (this.diesOn.includes(signal)) this.exit(null, signal);
    return true;
  }

  /** Ends both pipes, then emits `exit` and `close` once the reader has drained them, as Node does. */
  exit(code: number | null, signal: string | null = null): void {
    if (this.dead) return;
    this.dead = true;
    let open = 2;
    const drained = (): void => {
      open -= 1;
      if (open > 0) return;
      this.emit('exit', code, signal);
      this.emit('close', code, signal);
    };
    this.stdout.once('end', drained);
    this.stderr.once('end', drained);
    this.stdout.end();
    this.stderr.end();
  }
}

/** Answers one rc post; `child` is the latest spawned FakeChild, `signal` the post's own. */
type Route = (path: string, child: FakeChild | undefined, signal: AbortSignal | undefined) => Response | Promise<Response>;

interface Harness {
  rcd: Rcd;
  children: FakeChild[];
  spawnMock: Mock<(cmd: string, args: string[], opts: SpawnOptions) => FakeChild>;
  fetchMock: Mock<typeof fetch>;
  /** The rc paths posted so far, in order. */
  paths: () => string[];
  /** The JSON body of the last post to `path`. */
  lastBody: (path: string) => unknown;
  /** Every `endTree` call so far, in order: the pid and the options Rcd gave. */
  ends: Array<{ pid: number; opts: EndTreeOptions }>;
}

/** `core/pid` answers with the child's own pid, `core/quit` with `{}` and the child's exit (a daemon that does as asked); anything else with `{}`. */
const ownPid: Route = (p, child) => {
  if (p === 'core/quit') child?.exit(0);
  return Response.json(p === 'core/pid' ? { pid: child?.pid } : {});
};

function harness(
  opts: { route?: Route; endTreeGate?: () => Promise<void>; addr?: NonNullable<RcdOptions['addr']>; extraFlags?: string[]; child?: () => FakeChild; env?: NodeJS.ProcessEnv; resolveTool?: NonNullable<RcdOptions['resolveTool']>; log?: NonNullable<RcdOptions['log']> } = {},
): Harness {
  const children: FakeChild[] = [];
  const route = opts.route ?? ownPid;
  const spawnMock = vi.fn<(cmd: string, args: string[], opts: SpawnOptions) => FakeChild>((_cmd, args) => {
    const child = opts.child?.() ?? new FakeChild();
    children.push(child);
    // rclone's own word that it listens, for the address it was started on.
    if (child.serving && !child.dead) child.stderr.write(servingLine(args[args.indexOf('--rc-addr') + 1]!));
    return child;
  });
  const fetchMock = vi.fn<typeof fetch>(async (input, init) =>
    route(new URL(String(input)).pathname.slice(1), children.at(-1), init?.signal ?? undefined),
  );
  const ends: Harness['ends'] = [];
  // The tree killer is sys.ts's (tested there); this one records the call and ends the stand-in the way its ladder would: SIGTERM, then SIGKILL.
  const endTree = async (pid: number, endOpts: EndTreeOptions): Promise<void> => {
    ends.push({ pid, opts: endOpts });
    await opts.endTreeGate?.();
    const child = children.find((c) => c.pid === pid);
    child?.kill('SIGTERM');
    if (endOpts.grace && child && !child.dead) child.kill('SIGKILL');
  };
  const rcd = new Rcd({
    configPath: CONFIG,
    addr: 'addr' in opts ? opts.addr : ADDR,
    endTree,
    extraFlags: opts.extraFlags,
    env: opts.env,
    log: opts.log,
    spawn: spawnMock as unknown as typeof spawn,
    fetch: fetchMock,
    // rclone is found at one fixed place as far as these tests go, whatever this machine has installed.
    resolveTool: opts.resolveTool ?? (async (name) => ({ name, path: RCLONE_AT, via: 'path' as const, runnable: true as const })),
  });
  const paths = (): string[] =>
    fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname.slice(1));
  return {
    rcd,
    children,
    spawnMock,
    fetchMock,
    paths,
    ends,
    lastBody: (p) => {
      const i = paths().lastIndexOf(p);
      return i === -1 ? undefined : JSON.parse(String(fetchMock.mock.calls[i][1]?.body));
    },
  };
}

/** A harness whose rcd is up already: `core/pid` answers with the child's pid, every other path from `route`. Calls need an rcd that has started. */
async function started(opts: Parameters<typeof harness>[0] = {}): Promise<Harness> {
  const route = opts.route ?? ownPid;
  const h = harness({ ...opts, route: (p, child, signal) => (p === 'core/pid' ? ownPid(p, child, signal) : route(p, child, signal)) });
  await h.rcd.ensure();
  return h;
}

/** A route that answers each path from `answers`. */
function answering(answers: Record<string, unknown>): Route {
  return (p) => Response.json(answers[p]);
}

const refused = (): Promise<Response> => Promise.reject(new TypeError('fetch failed'));

/** An answer that never comes: rejects with the abort reason once `signal` aborts. */
const hang = (signal: AbortSignal | undefined): Promise<Response> =>
  new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason as Error));
  });

/** The settled value of `p`, error or not, so a rejection is never left unhandled. */
const outcome = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    (v) => v,
    (e: unknown) => e,
  );

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('Rcd.call', () => {
  it('posts JSON to http://<addr>/<path> and returns the parsed answer', async () => {
    const h = await started({ route: () => Response.json({ list: [] }) });
    expect(await h.rcd.call('operations/list', { fs: '/a', remote: '' })).toEqual({ list: [] });
    expect(h.fetchMock).toHaveBeenLastCalledWith(`http://${ADDR}/operations/list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: expect.stringMatching(/^Basic [A-Za-z0-9+/=]+$/) },
      body: JSON.stringify({ fs: '/a', remote: '' }),
      signal: expect.any(AbortSignal),
    });
    expect(h.spawnMock).toHaveBeenCalledTimes(1);
  });

  it('does not start rcd, and sends nothing, before one has started', async () => {
    const h = harness();
    expect(await outcome(h.rcd.call('rc/noop'))).toMatchObject({ name: 'RcloneError', status: 0, message: 'rclone rcd unreachable: it is not running, so it has no address yet' });
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.spawnMock).not.toHaveBeenCalled();
  });

  it('posts an empty object when called without a body', async () => {
    const h = await started();
    await h.rcd.call('rc/noop');
    expect(h.fetchMock.mock.calls.at(-1)![1]?.body).toBe('{}');
  });

  it('defaults to 127.0.0.1:5572', async () => {
    const h = await started({ addr: undefined });
    await h.rcd.call('rc/noop');
    expect(h.fetchMock.mock.calls.at(-1)![0]).toBe('http://127.0.0.1:5572/rc/noop');
    expect(h.spawnMock.mock.calls[0]![1]).toEqual(['rcd', '--rc-addr', '127.0.0.1:5572', '--config', CONFIG]);
  });

  it('maps a non-2xx answer to RcloneError with the status and the body error', async () => {
    const h = await started({
      route: () =>
        Response.json(
          { error: 'object not found', input: {}, path: 'operations/stat', status: 404 },
          { status: 404 },
        ),
    });
    const err = await outcome(h.rcd.call('operations/stat', { fs: '/a', remote: 'x' }));
    expect(err).toBeInstanceOf(RcloneError);
    expect(err).toMatchObject({ name: 'RcloneError', status: 404, message: 'object not found' });
  });

  it('uses the body text when an error answer is not JSON', async () => {
    const h = await started({ route: () => new Response('upstream broke\n', { status: 502 }) });
    const err = await outcome(h.rcd.call('core/stats'));
    expect(err).toMatchObject({ status: 502, message: 'upstream broke' });
  });

  it('falls back to the HTTP status when an error answer is empty', async () => {
    const h = await started({ route: () => new Response(null, { status: 500 }) });
    const err = await outcome(h.rcd.call('core/stats'));
    expect(err).toMatchObject({ status: 500, message: 'HTTP 500' });
  });

  it('gives up on a call rcd does not answer within 120 s, with an RcloneError of status 0', async () => {
    const h = await started({ route: (_p, _child, signal) => hang(signal) });
    vi.useFakeTimers();
    let settled = false;
    const result = outcome(
      h.rcd.call('operations/stat', { fs: '/a', remote: 'x' }).finally(() => {
        settled = true;
      }),
    );
    await vi.advanceTimersByTimeAsync(119_900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    const err = await result;
    expect(err).toBeInstanceOf(RcloneError);
    expect(err).toMatchObject({ status: 0, message: 'rclone rcd did not answer operations/stat within 120 s' });
  });

  it('does not count a sleep: the 120 s bound that fires once, at a wake, does not abort a call that answers afterwards', async () => {
    const answer = Promise.withResolvers<Response>();
    // The route answers when the test says, and fails like a request would when the call's bound aborts it.
    const h = await started({
      route: (_p, _child, signal) =>
        new Promise<Response>((resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason as Error));
          void answer.promise.then(resolve);
        }),
    });
    vi.useFakeTimers();
    const result = outcome(h.rcd.call('operations/stat', { fs: '/a', remote: 'x' }));
    // The PC slept through the call: the first timer to fire is the one that was next, at the wake.
    await vi.advanceTimersToNextTimerAsync();
    answer.resolve(Response.json({ item: null }));
    expect(await result).toEqual({ item: null });
  });

  it('leaves no slice of its awake timer armed once a call has been answered, or has failed', async () => {
    const h = await started({ route: (p) => (p === 'core/stats' ? refused() : Promise.resolve(Response.json({ list: [] }))) });
    vi.useFakeTimers();
    const before = vi.getTimerCount();
    await h.rcd.call('operations/list', { fs: '/a', remote: '' });
    const afterAnswer = vi.getTimerCount();
    const failed = await outcome(h.rcd.call('core/stats'));
    expect([afterAnswer, vi.getTimerCount(), failed instanceof RcloneError]).toEqual([before, before, true]);
  });

  it('wraps a request or an answer that breaks off as an RcloneError saying rcd is unreachable', async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5999'), { code: 'ECONNREFUSED' });
    const down = await started({ route: () => Promise.reject(new TypeError('fetch failed', { cause })) });
    const err = await outcome(down.rcd.call('core/stats'));
    expect(err).toBeInstanceOf(RcloneError);
    expect(err).toMatchObject({ status: 0, message: 'rclone rcd unreachable: fetch failed (ECONNREFUSED)' });
    const cut = await started({
      route: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError('terminated'));
            },
          }),
        ),
    });
    expect(await outcome(cut.rcd.call('core/stats'))).toMatchObject({
      name: 'RcloneError',
      status: 0,
      message: 'rclone rcd unreachable: terminated',
    });
  });
});

describe('Rcd.ensure finds rclone through the tool resolver (Task 186)', () => {
  const found = (path: string, runnable = true) =>
    vi.fn(async (name: string) => (runnable ? { name, path, via: 'tools' as const, runnable: true as const } : { name, path, via: 'path' as const, runnable: false as const, reason: 'cmd-shim' as const }));

  it('starts the resolved absolute path, with the same argv and options', async () => {
    const resolveTool = found('/opt/aim/tools/rclone');
    const h = harness({ resolveTool });
    await h.rcd.ensure();
    expect(resolveTool).toHaveBeenCalledWith('rclone');
    expect(h.spawnMock).toHaveBeenCalledWith(
      '/opt/aim/tools/rclone',
      ['rcd', '--rc-addr', ADDR, '--config', CONFIG],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: expect.any(Object) },
    );
  });

  it('gives rclone its own run settings, in front of what the environment it was given holds, for this spawn only', async () => {
    const run = { libraryPath: ['/opt/aim/tools/rclone/lib'], path: ['/opt/aim/tools/rclone/bin'] };
    const resolveTool = vi.fn(async (name: string) => ({ name, path: '/opt/aim/tools/rclone/rclone', via: 'bundled' as const, runnable: true as const, run }));
    const h = harness({ resolveTool, env: { LD_LIBRARY_PATH: '/system/lib', PATH: '/usr/bin' } });
    await h.rcd.ensure();
    const env = h.spawnMock.mock.calls[0]![2].env!;
    expect(env.LD_LIBRARY_PATH).toBe(['/opt/aim/tools/rclone/lib', '/system/lib'].join(path.delimiter));
    expect(env.PATH).toBe(['/opt/aim/tools/rclone/bin', '/usr/bin'].join(path.delimiter));
  });

  it('refuses a .cmd shim without starting anything, the way a failed start reads', async () => {
    const h = harness({ resolveTool: found('C:\\scoop\\shims\\rclone.cmd', false) });
    const err = (await h.rcd.ensure().catch((e: unknown) => e)) as SysError;
    expect(err).toBeInstanceOf(SysError);
    expect(err.message).toBe('rclone was found at C:\\scoop\\shims\\rclone.cmd, but it is a .cmd shim AIM cannot run. Install the program itself or put its .exe in the tools folder.');
    expect(h.spawnMock).not.toHaveBeenCalled();
    expect(h.rcd.starts).toBe(0);
  });

  it('says rclone was left out when AIM was installed, not that the spawn found no program, when the installer left it out', async () => {
    setToolResolver({ platform: 'linux', resolve: () => Promise.resolve(undefined), forget: () => undefined, leftOut: () => new Set(['rclone']) });
    try {
      const h = harness({ resolveTool: async () => undefined });
      const err = (await h.rcd.ensure().catch((e: unknown) => e)) as SysError;
      expect(err).toBeInstanceOf(SysError);
      expect(err.message).toBe('rclone was left out when AIM was installed');
      expect(err.kind).toBe('failed');
      expect(h.spawnMock).not.toHaveBeenCalled();
    } finally {
      setToolResolver(null);
    }
  });

  it('starts nothing, by its bare name or otherwise, when rclone is nowhere: the start fails as a spawn that found no program did', async () => {
    const h = harness({ resolveTool: async () => undefined });
    const err = (await h.rcd.ensure().catch((e: unknown) => e)) as SysError;
    expect(err).toBeInstanceOf(SysError);
    expect(err.message).toBe('rclone rcd could not start: spawn rclone ENOENT');
    expect(err.kind).toBe('failed');
    expect(h.spawnMock).not.toHaveBeenCalled();
    expect(h.rcd.starts).toBe(0);
  });

  it.each([
    ['an address function', () => ADDR],
    ['a fixed address', ADDR],
  ])('a stop() during the lookup of %s leaves nothing running: the start is given up and nothing is spawned', async (_name, addr) => {
    let stopped: Promise<void> | undefined;
    const holder: { rcd?: Rcd } = {};
    const h = harness({
      addr,
      resolveTool: async (name) => {
        stopped = holder.rcd?.stop();
        return { name, path: RCLONE_AT, via: 'path' as const, runnable: true as const };
      },
    });
    holder.rcd = h.rcd;
    const err = (await h.rcd.ensure().catch((e: unknown) => e)) as Error;
    await stopped;
    expect(err.message).toBe('rclone rcd was stopped before it started');
    expect(h.spawnMock).not.toHaveBeenCalled();
    expect(h.rcd.starts).toBe(0);
  });

  it('with the real resolver over an empty tools folder, starts the PATH program with the argv it always had', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aim-rcd-tools-'));
    try {
      const onPath = path.join(root, 'bin', 'rclone');
      await fs.mkdir(path.dirname(onPath), { recursive: true });
      await fs.writeFile(onPath, '', { mode: 0o755 });
      const resolver = createToolResolver({ platform: 'linux', env: { PATH: path.dirname(onPath) }, toolsDir: path.join(root, 'tools') });
      const h = harness({ resolveTool: (name) => resolver.resolve(name) });
      await h.rcd.ensure();
      expect(h.spawnMock).toHaveBeenCalledWith(
        onPath,
        ['rcd', '--rc-addr', ADDR, '--config', CONFIG],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: expect.any(Object) },
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('Rcd.ensure', () => {
  it('spawns rclone rcd once for concurrent callers, never through a shell', async () => {
    const h = harness({ extraFlags: ['--bwlimit', '10M'] });
    await Promise.all([h.rcd.ensure(), h.rcd.ensure()]);
    await h.rcd.ensure();
    expect(h.spawnMock).toHaveBeenCalledTimes(1);
    expect(h.spawnMock).toHaveBeenCalledWith(
      RCLONE_AT,
      ['rcd', '--rc-addr', ADDR, '--config', CONFIG, '--bwlimit', '10M'],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: expect.any(Object) },
    );
    expect(h.paths()).toEqual(['core/pid']);
  });

  it('starts the child without RCLONE_* env, bar the config password ones', async () => {
    vi.stubEnv('RCLONE_DRY_RUN', 'true');
    vi.stubEnv('RCLONE_IGNORE_EXISTING', 'true');
    vi.stubEnv('RCLONE_CONFIG_PASS', 'secret');
    vi.stubEnv('RCLONE_PASSWORD_COMMAND', 'pass show rclone');
    const h = harness();
    await h.rcd.ensure();
    const env = h.spawnMock.mock.calls[0][2].env ?? {};
    expect(env).not.toHaveProperty('RCLONE_DRY_RUN');
    expect(env).not.toHaveProperty('RCLONE_IGNORE_EXISTING');
    expect(env).toMatchObject({
      RCLONE_CONFIG_PASS: 'secret',
      RCLONE_PASSWORD_COMMAND: 'pass show rclone',
    });
    // Windows spells it `Path`; the copy keeps the parent's spelling.
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
    expect(pathKey && env[pathKey]).toBe(process.env.PATH);
  });

  it('starts the child with the env it was given, without its RCLONE_* settings', async () => {
    vi.stubEnv('AIM_ONLY_IN_THIS_PROCESS', 'x');
    const h = harness({ env: { PATH: '/opt/bin', TZ: 'Europe/London', RCLONE_DRY_RUN: 'true', RCLONE_CONFIG_PASS: 'secret' } });
    await h.rcd.ensure();
    expect(h.spawnMock.mock.calls[0][2].env).toEqual({
      PATH: '/opt/bin',
      TZ: 'Europe/London',
      RCLONE_CONFIG_PASS: 'secret',
      RCLONE_RC_USER: expect.any(String),
      RCLONE_RC_PASS: expect.any(String),
    });
  });

  it('counts the children it spawned in starts, a failed start included (R109)', async () => {
    const h = harness();
    expect(h.rcd.starts).toBe(0);
    await h.rcd.ensure();
    await h.rcd.ensure();
    expect(h.rcd.starts).toBe(1);
    h.children[0].exit(1);
    await once(h.children[0], 'close');
    await h.rcd.ensure();
    expect(h.rcd.starts).toBe(2);
    const refusing = harness({
      route: refused,
      child: () => {
        const c = new FakeChild();
        c.exit(1);
        return c;
      },
    });
    expect(await outcome(refusing.rcd.ensure())).toBeInstanceOf(SysError);
    expect(refusing.rcd.starts).toBe(1);
  });

  it('gives each readiness probe 1 s, so a probe left hanging does not use up the start budget', async () => {
    vi.useFakeTimers();
    let probes = 0;
    const h = harness({
      route: (_p, child, signal) => {
        probes += 1;
        return probes === 1 ? hang(signal) : Response.json({ pid: child?.pid });
      },
    });
    let settled = false;
    const result = outcome(
      h.rcd.ensure().finally(() => {
        settled = true;
      }),
    );
    await vi.advanceTimersByTimeAsync(900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(300);
    expect(settled).toBe(true);
    expect(await result).toBeUndefined();
    expect(h.paths()).toEqual(['core/pid', 'core/pid']);
  });

  it('polls core/pid until our child answers with its pid', async () => {
    let n = 0;
    const h = harness({
      route: (_p, child) => {
        n += 1;
        if (n === 1) return refused();
        return n === 2
          ? new Response('starting', { status: 503 })
          : Response.json({ pid: child?.pid });
      },
    });
    await h.rcd.ensure();
    expect(h.paths()).toEqual(['core/pid', 'core/pid', 'core/pid']);
  });

  it('waits out a slow start: a child that answers after 12 s, as one on a PC with every core busy does, is ready, and the worker log says how long it took', async () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    const ready = { at: 12_000 };
    const started = Date.now();
    const h = harness({
      route: (_p, child) => (Date.now() - started < ready.at ? refused() : Response.json({ pid: child?.pid })),
      log: (line) => lines.push(line),
    });
    let settled = false;
    const result = outcome(
      h.rcd.ensure().finally(() => {
        settled = true;
      }),
    );
    await vi.advanceTimersByTimeAsync(11_900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(300);
    expect(settled).toBe(true);
    expect(await result).toBeUndefined();
    expect(h.children[0].signals).toEqual([]);
    expect(lines).toEqual([`rclone rcd answered on ${ADDR} after 12000 ms (pid ${h.children[0].pid})`]);
  });

  it('logs nothing for a start that failed, and once for each start that answered', async () => {
    const lines: string[] = [];
    const h = harness({ log: (line) => lines.push(line) });
    await h.rcd.ensure();
    await h.rcd.ensure();
    expect(lines).toHaveLength(1);
    await h.rcd.stop();
    const broken = harness({
      route: refused,
      log: (line) => lines.push(line),
      child: () => {
        const c = new FakeChild();
        c.exit(1);
        return c;
      },
    });
    await expect(broken.rcd.ensure()).rejects.toThrow('exited with code 1');
    expect(lines).toHaveLength(1);
  });

  it('says what exit 0xC0000135 is when rclone could not start (the number stays)', async () => {
    const broken = harness({
      route: refused,
      child: () => {
        const c = new FakeChild();
        c.exit(3221225781);
        return c;
      },
    });
    await expect(broken.rcd.ensure()).rejects.toThrow('rclone rcd exited with code 3221225781: Windows could not start it: a DLL it needs is missing (0xC0000135) before answering');
  });

  // The child said it listens, yet another program's pid answers (a port taken with a reuse flag, say): its password has gone to nobody who matters
  // only if the pid is checked, as it is.
  it('keeps polling while another rcd answers with its own pid, then fails naming the holder', async () => {
    vi.useFakeTimers();
    const h = harness({
      route: () => Response.json({ pid: 999 }),
      child: () => {
        const c = new FakeChild();
        c.stderr.write('ERROR: bind: address already in use\n');
        return c;
      },
    });
    let settled = false;
    const result = outcome(
      h.rcd.ensure().finally(() => {
        settled = true;
      }),
    );
    await vi.advanceTimersByTimeAsync(19_800);
    expect(settled).toBe(false);
    expect(h.paths().length).toBeGreaterThan(50);
    await vi.advanceTimersByTimeAsync(400);
    const err = await result;
    expect(err).toBeInstanceOf(SysError);
    expect((err as Error).message).toBe(
      'rclone rcd did not answer on 127.0.0.1:5999 within 20 s; the port is held by another ' +
        `process (pid 999): ERROR: bind: address already in use\n${SERVING_NOTICE.trim()}`,
    );
    expect(h.children[0].signals).toEqual(['SIGTERM']);
  });

  it('fails fast with the stderr tail when the child exits mid-poll', async () => {
    vi.useFakeTimers();
    let probes = 0;
    const h = harness({
      route: (_p, child) => {
        probes += 1;
        if (probes === 3) {
          child?.stderr.write('Failed to start remote control: bind: address already in use\n');
          child?.exit(1);
        }
        return Response.json({ pid: 999 });
      },
    });
    let settled = false;
    const result = outcome(
      h.rcd.ensure().finally(() => {
        settled = true;
      }),
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(settled).toBe(true);
    const err = await result;
    expect(err).toBeInstanceOf(SysError);
    expect(err).toMatchObject({ code: 1 });
    expect((err as Error).message).toBe(
      'rclone rcd exited with code 1 before answering; the port is held by another process ' +
        `(pid 999): ${SERVING_NOTICE}Failed to start remote control: bind: address already in use`,
    );
  });

  it('fails after 20 s with the stderr tail when rcd never answers, and kills the child', async () => {
    vi.useFakeTimers();
    const h = harness({
      route: refused,
      child: () => {
        const c = new FakeChild();
        c.stderr.write('NOTICE: starting\nERROR: bind: address already in use\n');
        return c;
      },
    });
    let settled = false;
    const result = outcome(
      h.rcd.ensure().finally(() => {
        settled = true;
      }),
    );
    await vi.advanceTimersByTimeAsync(19_800);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(400);
    const err = await result;
    expect(err).toBeInstanceOf(SysError);
    expect((err as Error).message).toBe(
      'rclone rcd did not answer on 127.0.0.1:5999 within 20 s: NOTICE: starting\n' +
        `ERROR: bind: address already in use\n${SERVING_NOTICE.trim()}`,
    );
    expect(h.children[0].signals).toEqual(['SIGTERM']);
  });

  it('fails at once with the stderr tail when the child exits before answering', async () => {
    const h = harness({
      route: refused,
      child: () => {
        const c = new FakeChild();
        c.stderr.write('Failed to start remote control: bind: address already in use\n');
        c.exit(1);
        return c;
      },
    });
    const err = await outcome(h.rcd.ensure());
    expect(err).toBeInstanceOf(SysError);
    expect(err).toMatchObject({ code: 1 });
    expect((err as Error).message).toMatch(/rclone rcd exited with code 1 before answering/);
    expect((err as Error).message).toContain('bind: address already in use');
  });

  it('keeps only a bounded tail of stderr', async () => {
    const h = harness({
      route: refused,
      child: () => {
        const c = new FakeChild();
        c.stderr.write(`${'x'.repeat(20_000)}\nLAST: listen failed\n`);
        c.exit(1);
        return c;
      },
    });
    const err = (await outcome(h.rcd.ensure())) as SysError;
    expect(err.stderr.length).toBeLessThanOrEqual(4096);
    expect(err.stderr).toMatch(/LAST: listen failed$/);
  });

  it('reports a spawn failure at once', async () => {
    const h = harness({
      route: refused,
      child: () => {
        const c = new FakeChild(false);
        queueMicrotask(() => {
          c.emit('error', Object.assign(new Error('spawn rclone ENOENT'), { code: 'ENOENT' }));
          c.exit(-2);
        });
        return c;
      },
    });
    const err = await outcome(h.rcd.ensure());
    expect(err).toBeInstanceOf(SysError);
    expect((err as Error).message).toMatch(/rclone rcd could not start: spawn rclone ENOENT/);
  });

  it('spawns a new rcd when the child has exited', async () => {
    const h = harness();
    await h.rcd.ensure();
    h.children[0].exit(1);
    await once(h.children[0], 'close');
    await h.rcd.ensure();
    expect(h.spawnMock).toHaveBeenCalledTimes(2);
  });
});

describe('Rcd.ensure with an address function (R735)', () => {
  /** A child that dies at once with rclone's bind error, as a taken port makes it. */
  const bindFailure = (): FakeChild => {
    const c = new FakeChild();
    c.stderr.write('Failed to start remote control: start server failed: listen tcp 127.0.0.1:6001: bind: address already in use\n');
    c.exit(1);
    return c;
  };
  const rcAddrOf = (h: Harness, call: number): string => {
    const args = h.spawnMock.mock.calls[call]![1];
    return args[args.indexOf('--rc-addr') + 1]!;
  };
  const lastUrl = (h: Harness): string => String(h.fetchMock.mock.calls.at(-1)![0]);

  it('asks for the address at each start and reaches rcd there', async () => {
    const addr = vi.fn(() => Promise.resolve('127.0.0.1:6001'));
    const h = harness({ addr });
    await h.rcd.ensure();
    await h.rcd.listRemotes();
    expect(addr).toHaveBeenCalledTimes(1);
    expect(rcAddrOf(h, 0)).toBe('127.0.0.1:6001');
    expect(lastUrl(h)).toBe('http://127.0.0.1:6001/config/listremotes');
  });

  it('starts once more on a fresh address when the first one was taken', async () => {
    const ports = ['127.0.0.1:6001', '127.0.0.1:6002'];
    let taken: FakeChild | undefined;
    const h = harness({
      addr: () => ports.shift()!,
      // Nothing answers on the taken port; the second child answers with its own pid.
      route: (p, child, signal) => (child === taken ? refused() : ownPid(p, child, signal)),
      child: () => (taken === undefined ? (taken = bindFailure()) : new FakeChild()),
    });
    await h.rcd.ensure();
    await h.rcd.listRemotes();
    expect(h.spawnMock).toHaveBeenCalledTimes(2);
    expect([rcAddrOf(h, 0), rcAddrOf(h, 1)]).toEqual(['127.0.0.1:6001', '127.0.0.1:6002']);
    expect(lastUrl(h)).toBe('http://127.0.0.1:6002/config/listremotes');
  });

  it('retries only once: a second taken port is the caller’s error', async () => {
    const ports = ['127.0.0.1:6001', '127.0.0.1:6002', '127.0.0.1:6003'];
    const h = harness({ addr: () => ports.shift()!, route: refused, child: bindFailure });
    const err = await outcome(h.rcd.ensure());
    expect(err).toBeInstanceOf(SysError);
    expect((err as Error).message).toContain('address already in use');
    expect(h.spawnMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry a failure that is not a taken port', async () => {
    const addr = vi.fn(() => '127.0.0.1:6001');
    const h = harness({
      addr,
      route: refused,
      child: () => {
        const c = new FakeChild();
        c.stderr.write('Failed to load config file\n');
        c.exit(1);
        return c;
      },
    });
    expect(await outcome(h.rcd.ensure())).toBeInstanceOf(SysError);
    expect(h.spawnMock).toHaveBeenCalledTimes(1);
    expect(addr).toHaveBeenCalledTimes(1);
  });

  it('never retries a fixed address: asking again would give the same one', async () => {
    const h = harness({ addr: '127.0.0.1:6001', route: refused, child: bindFailure });
    expect(await outcome(h.rcd.ensure())).toBeInstanceOf(SysError);
    expect(h.spawnMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a call made before the first start, which has no address yet, without arming a timer or fetching', async () => {
    vi.useFakeTimers();
    const h = harness({ addr: () => '127.0.0.1:6001' });
    const err = await outcome(h.rcd.call('core/pid'));
    expect(err).toMatchObject({ name: 'RcloneError', status: 0 });
    expect((err as Error).message).toContain('has no address yet');
    expect(vi.getTimerCount()).toBe(0);
    expect(h.fetchMock).not.toHaveBeenCalled();
  });

  it('spawns nothing when stop() came while the address was being chosen', async () => {
    const { promise, resolve } = Promise.withResolvers<string>();
    const h = harness({ addr: () => promise });
    const started = outcome(h.rcd.ensure());
    const stopped = h.rcd.stop();
    resolve('127.0.0.1:6001');
    await stopped;
    expect(await started).toBeInstanceOf(Error);
    expect(h.spawnMock).not.toHaveBeenCalled();
  });
});

/** A daemon that answers `core/pid` and accepts `core/quit` but keeps running. */
const ignoresQuit: Route = (p, child) => Response.json(p === 'core/pid' ? { pid: child?.pid } : {});

describe('Rcd.stop', () => {
  it('asks rcd to quit and waits for the exit, killing nothing; a second stop() does nothing', async () => {
    const h = harness();
    await h.rcd.ensure();
    let closed = false;
    h.children[0].once('close', () => {
      closed = true;
    });
    await h.rcd.stop();
    expect(closed).toBe(true);
    expect(h.paths().at(-1)).toBe('core/quit');
    expect(h.lastBody('core/quit')).toEqual({});
    expect(h.children[0].signals).toEqual([]);
    expect(h.ends).toEqual([]);
    await h.rcd.stop();
    expect(h.paths().filter((p) => p === 'core/quit')).toHaveLength(1);
    expect(h.ends).toEqual([]);
  });

  it('tries core/quit before any kill, and ends a daemon that ignores it once the 3 s are up', async () => {
    const order: string[] = [];
    const h: Harness = harness({
      route: (p, child) => {
        if (p === 'core/quit') order.push(`quit (ends so far: ${h.ends.length})`);
        return ignoresQuit(p, child, undefined);
      },
    });
    await h.rcd.ensure();
    vi.useFakeTimers();
    let stopped = false;
    const done = h.rcd.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(2_900);
    expect(order).toEqual(['quit (ends so far: 0)']);
    expect(h.ends).toEqual([]);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    await done;
    expect(stopped).toBe(true);
    expect(h.ends).toHaveLength(1);
    expect(h.ends[0]?.pid).toBe(h.children[0].pid);
    expect(h.ends[0]?.opts).toMatchObject({ platform: currentPlatform(), grace: true, listTimeoutMs: RCD_END_LIST_MS });
    // The creation bound is taken at the spawn: not later than now, and after the test began (final review N1).
    expect(h.ends[0]?.opts.startedAt).toEqual(expect.any(Number));
    expect(h.ends[0]!.opts.startedAt!).toBeLessThanOrEqual(Date.now());
    expect(h.children[0].signals).toEqual(['SIGTERM']);
  });

  it('hands the tree killer a warning that reaches the worker’s log (its `log` option) and stderr, and a log that throws loses the line, never the end (re-review 2)', async () => {
    const lines: string[] = [];
    const logged = harness({
      route: ignoresQuit,
      log: (line) => {
        if (line.startsWith('the log is closed')) throw new Error('the log is closed');
        lines.push(line);
      },
    });
    await logged.rcd.ensure();
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    logged.children[0].diesOn = ['SIGKILL'];
    vi.useFakeTimers();
    const done = logged.rcd.stop();
    await vi.advanceTimersByTimeAsync(3_100);
    await done;
    const warn = logged.ends[0]?.opts.warn;
    expect(warn).toBeDefined();
    warn!('the process list could not be read');
    expect(lines).toContain('the process list could not be read');
    expect(stderr).toHaveBeenCalledWith('the process list could not be read');
    expect(() => warn!('the log is closed: this line cannot be written')).not.toThrow();
    stderr.mockRestore();
  });

  it('ends a daemon whose SIGTERM it ignores too, through the tree killer\'s own SIGKILL', async () => {
    const h = harness({ route: ignoresQuit });
    await h.rcd.ensure();
    h.children[0].diesOn = ['SIGKILL'];
    vi.useFakeTimers();
    const done = h.rcd.stop();
    await vi.advanceTimersByTimeAsync(3_100);
    await done;
    expect(h.children[0].signals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('does not wait out the 3 s when core/quit cannot be delivered: the daemon is ended at once', async () => {
    const h = harness({
      route: (p, child) => (p === 'core/quit' ? refused() : ignoresQuit(p, child, undefined)),
    });
    await h.rcd.ensure();
    vi.useFakeTimers();
    await h.rcd.stop();
    expect(h.ends).toHaveLength(1);
    expect(h.children[0].signals).toEqual(['SIGTERM']);
  });

  it('bounds core/quit to 1 s, so a hung daemon cannot stall a shutdown', async () => {
    const h = harness({
      route: (p, child, signal) =>
        p === 'core/quit'
          ? new Promise<Response>((_resolve, reject) => {
              signal?.addEventListener('abort', () => reject(new TypeError('aborted')));
            })
          : ignoresQuit(p, child, undefined),
    });
    await h.rcd.ensure();
    vi.useFakeTimers();
    const done = h.rcd.stop();
    await vi.advanceTimersByTimeAsync(900);
    expect(h.ends).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    await done;
    expect(h.ends).toHaveLength(1);
  });

  it('does not aim the tree killer at a daemon that has exited by then (its pid may belong to another process): quit refused, or the wait over', async () => {
    const refusing = harness({ route: (p, child) => (p === 'core/quit' ? refused() : ignoresQuit(p, child, undefined)) });
    await refusing.rcd.ensure();
    refusing.children[0].exitCode = 1;
    vi.useFakeTimers();
    const refusedStop = refusing.rcd.stop();
    await vi.advanceTimersByTimeAsync(3_100);
    await refusedStop;
    expect(refusing.ends).toEqual([]);
    vi.useRealTimers();

    const waiting = harness({ route: ignoresQuit });
    await waiting.rcd.ensure();
    vi.useFakeTimers();
    const done = waiting.rcd.stop();
    // It exits (its pipes stay open) while the 3 s are running.
    waiting.children[0].signalCode = 'SIGKILL';
    // The 3 s for the quit, then (nothing to end) the 3 s for the close.
    await vi.advanceTimersByTimeAsync(6_200);
    await done;
    expect(waiting.ends).toEqual([]);
    expect(waiting.children[0].signals).toEqual([]);
  });

  it('hands the tree killer a cancel that fires when the daemon closes, so a gone pid is not signalled after the grace', async () => {
    const h = harness({ route: ignoresQuit });
    await h.rcd.ensure();
    vi.useFakeTimers();
    const done = h.rcd.stop();
    await vi.advanceTimersByTimeAsync(3_100);
    await done;
    const cancel = h.ends[0]?.opts.cancel;
    expect(cancel).toBeInstanceOf(AbortSignal);
    // The stand-in died of the fake kill, so its close has fired and the cancel with it.
    expect(cancel?.aborted).toBe(true);
  });

  it('never posts core/quit to a child that has not proved itself: another rcd may hold the port (R101)', async () => {
    const h = harness({ route: () => Response.json({ pid: 999 }) });
    vi.useFakeTimers();
    const started = outcome(h.rcd.ensure());
    await vi.advanceTimersByTimeAsync(20_500);
    expect(await started).toBeInstanceOf(SysError);
    expect(h.paths()).not.toContain('core/quit');
    expect(h.ends).toHaveLength(1);
  });

  it('makes a second concurrent stop() wait for the same exit', async () => {
    const h = harness({ route: ignoresQuit });
    await h.rcd.ensure();
    h.children[0].diesOn = ['SIGKILL'];
    vi.useFakeTimers();
    let second = false;
    const first = h.rcd.stop();
    const again = h.rcd.stop().then(() => {
      second = true;
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(second).toBe(false);
    await vi.advanceTimersByTimeAsync(2_100);
    await Promise.all([first, again]);
    expect(second).toBe(true);
    expect(h.children[0].signals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('stops a start in flight: the start fails, and stop() returns once it has', async () => {
    vi.useFakeTimers();
    let up = false;
    const h = harness({ route: (_p, child) => (up ? Response.json({ pid: child?.pid }) : refused()) });
    const started = outcome(h.rcd.ensure());
    // Probes at 0, 100 and 200 ms were refused; the next is due at 300 ms.
    await vi.advanceTimersByTimeAsync(250);
    let stopped = false;
    const stopping = h.rcd.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    await stopping;
    const err = await started;
    expect(err).toBeInstanceOf(SysError);
    expect((err as Error).message).toMatch(/^rclone rcd was stopped before it answered/);
    expect(h.children[0].signals).toEqual(['SIGTERM']);
    // So the next ensure() spawns a fresh child rather than joining the failed start.
    up = true;
    await h.rcd.ensure();
    expect(h.spawnMock).toHaveBeenCalledTimes(2);
  });

  it('fails a start that stop() overtook, though the child answered meanwhile', async () => {
    let stopping: Promise<void> | undefined;
    const h: Harness = harness({
      route: (_p, child) => {
        stopping ??= h.rcd.stop();
        return Response.json({ pid: child?.pid });
      },
    });
    const err = await outcome(h.rcd.ensure());
    await stopping;
    expect(err).toBeInstanceOf(SysError);
    expect((err as Error).message).toMatch(/^rclone rcd was stopped before it answered/);
    // The pid that answered was the child's own: no other process holds the port.
    expect((err as Error).message).not.toContain('another process');
    expect(h.children[0].signals).toEqual(['SIGTERM']);
  });

  it('resolves without spawning when rcd never started', async () => {
    const h = harness();
    await h.rcd.stop();
    expect(h.spawnMock).not.toHaveBeenCalled();
  });

  it('lets ensure() spawn again afterwards', async () => {
    const h = harness();
    await h.rcd.ensure();
    await h.rcd.stop();
    await h.rcd.ensure();
    expect(h.spawnMock).toHaveBeenCalledTimes(2);
  });
});

describe('Rcd rc methods', () => {
  it('listRemotes() returns config/listremotes remotes, or [] when missing', async () => {
    const some = await started({ route: answering({ 'config/listremotes': { remotes: ['b2', 'local'] } }) });
    expect(await some.rcd.listRemotes()).toEqual(['b2', 'local']);
    const none = await started({ route: answering({ 'config/listremotes': {} }) });
    expect(await none.rcd.listRemotes()).toEqual([]);
  });

  it('fsInfo() posts { fs } to operations/fsinfo', async () => {
    const info = { Hashes: ['md5', 'sha1'], Name: 'local', Root: '/x' };
    const h = await started({ route: answering({ 'operations/fsinfo': info }) });
    expect(await h.rcd.fsInfo('local:/x')).toEqual(info);
    expect(h.lastBody('operations/fsinfo')).toEqual({ fs: 'local:/x' });
  });

  it('stat() posts { fs, remote } and maps { item: null } to null', async () => {
    const item = { Path: 'a.jpg', Size: 3, ModTime: '2026-10-29T10:00:00Z', IsDir: false };
    const found = await started({ route: answering({ 'operations/stat': { item } }) });
    expect(await found.rcd.stat('b2:photos', 'a.jpg')).toEqual(item);
    expect(found.lastBody('operations/stat')).toEqual({ fs: 'b2:photos', remote: 'a.jpg' });
    const missing = await started({ route: answering({ 'operations/stat': { item: null } }) });
    expect(await missing.rcd.stat('b2:photos', 'b.jpg')).toBeNull();
  });

  it('copyFile() starts an async operations/copyfile with _config and returns the jobid', async () => {
    const h = await started({ route: answering({ 'operations/copyfile': { jobid: 7 } }) });
    const id = await h.rcd.copyFile('/card/DCIM', 'a.jpg', 'b2:photos/2026', 'a.jpg', {
      CheckSum: true,
    });
    expect(id).toBe(7);
    expect(h.lastBody('operations/copyfile')).toEqual({
      srcFs: '/card/DCIM',
      srcRemote: 'a.jpg',
      dstFs: 'b2:photos/2026',
      dstRemote: 'a.jpg',
      _async: true,
      _config: { CheckSum: true },
    });
    await h.rcd.copyFile('/card', 'b.jpg', 'b2:photos', 'b.jpg');
    expect(h.lastBody('operations/copyfile')).not.toHaveProperty('_config');
  });

  it('copyFile() puts the job in the stats group it is given (_group, 239)', async () => {
    const h = await started({ route: answering({ 'operations/copyfile': { jobid: 7 } }) });
    await h.rcd.copyFile('/card', 'a.jpg', 'b2:photos', 'a.jpg', undefined, 'aim/4');
    expect(h.lastBody('operations/copyfile')).toMatchObject({ _async: true, _group: 'aim/4' });
  });

  it('deleteStats() posts { group } to core/stats-delete', async () => {
    const h = await started({ route: answering({ 'core/stats-delete': {} }) });
    expect(await h.rcd.deleteStats('aim/4')).toBeUndefined();
    expect(h.lastBody('core/stats-delete')).toEqual({ group: 'aim/4' });
  });

  it('stopGroup() posts { group } to job/stopgroup', async () => {
    const h = await started({ route: answering({ 'job/stopgroup': {} }) });
    expect(await h.rcd.stopGroup('aim/4')).toBeUndefined();
    expect(h.lastBody('job/stopgroup')).toEqual({ group: 'aim/4' });
  });

  it('jobStatus() and stopJob() post { jobid }', async () => {
    const status = { finished: true, success: false, error: 'context canceled', id: 7 };
    const h = await started({ route: answering({ 'job/status': status, 'job/stop': {} }) });
    expect(await h.rcd.jobStatus(7)).toEqual(status);
    expect(h.lastBody('job/status')).toEqual({ jobid: 7 });
    expect(await h.rcd.stopJob(7)).toBeUndefined();
    expect(h.lastBody('job/stop')).toEqual({ jobid: 7 });
  });

  it('stats() posts the group when given', async () => {
    const stats = { bytes: 10, transferring: [{ name: 'a.jpg', bytes: 10, size: 20 }] };
    const h = await started({ route: answering({ 'core/stats': stats }) });
    expect(await h.rcd.stats('job/7')).toEqual(stats);
    expect(h.lastBody('core/stats')).toEqual({ group: 'job/7' });
    await h.rcd.stats();
    expect(h.lastBody('core/stats')).toEqual({});
  });

  it('list() sends opt.maxDepth (1 by default) and returns the list, or [] when missing', async () => {
    const list = [{ Path: 'a.jpg', IsDir: false, Size: 3 }];
    const h = await started({ route: answering({ 'operations/list': { list } }) });
    expect(await h.rcd.list('b2:photos', '')).toEqual(list);
    expect(h.lastBody('operations/list')).toEqual({
      fs: 'b2:photos',
      remote: '',
      opt: { maxDepth: 1 },
    });
    await h.rcd.list('b2:photos', '2026', 3);
    expect(h.lastBody('operations/list')).toEqual({
      fs: 'b2:photos',
      remote: '2026',
      opt: { maxDepth: 3 },
    });
    const empty = await started({ route: answering({ 'operations/list': {} }) });
    expect(await empty.rcd.list('b2:', '')).toEqual([]);
  });

  it("list() returns each entry's ModTime as rclone sends it", async () => {
    const list = [{ Path: 'a.jpg', IsDir: false, Size: 3, ModTime: '2026-10-23T14:30:12.000000000Z' }];
    const h = await started({ route: answering({ 'operations/list': { list } }) });
    expect((await h.rcd.list('b2:photos', ''))[0]?.ModTime).toBe('2026-10-23T14:30:12.000000000Z');
  });

  it('list() sends the recurse and filesOnly options it is given, and only those', async () => {
    const h = await started({ route: answering({ 'operations/list': { list: [] } }) });
    await h.rcd.list('b2:photos', '', 1, { recurse: true, filesOnly: true });
    expect(h.lastBody('operations/list')).toEqual({
      fs: 'b2:photos',
      remote: '',
      opt: { maxDepth: 1, recurse: true, filesOnly: true },
    });
  });
});

/** Polls `job/status` every 100 ms until the job has finished. */
async function waitForJob(rcd: Rcd, id: number): Promise<JobStatus> {
  const status = await rcd.jobStatus(id);
  if (status.finished) return status;
  await new Promise((resolve) => setTimeout(resolve, 100));
  return waitForJob(rcd, id);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!(await commandExists('rclone')))('Rcd against a real rclone rcd', () => {
  const TIMEOUT = 30_000;
  let dir: string;
  let src: string;
  let dst: string;
  let configPath: string;
  let addr: string;
  let rcd: Rcd;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aim-rcd-'));
    src = path.join(dir, 'src');
    dst = path.join(dir, 'dst');
    await fs.mkdir(src);
    await fs.mkdir(dst);
    configPath = path.join(dir, 'rclone.conf');
    await fs.writeFile(configPath, '[local]\ntype = local\n');
    // Started here, on a free port tried again once when it was taken (R735); the intruder case below needs the address.
    // The bandwidth cap keeps the 200 MiB copy running long enough for job/stop to land first.
    ({ rcd, addr } = await startRcd(configPath, ['--bwlimit', '20M']));
  });

  afterAll(async () => {
    await rcd?.stop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  });

  it(
    'ensure() starts rcd and listRemotes() reads the config',
    async () => {
      await rcd.ensure();
      expect(await rcd.listRemotes()).toEqual(['local']);
    },
    TIMEOUT,
  );

  // Task 198: `--config <path>` is the one place rclone is told where its config is (it never reads the user's %APPDATA%\rclone or ~/.config/rclone).
  it(
    'reads a config whose path has spaces and non-ASCII letters, and none other',
    async () => {
      const odd = path.join(dir, 'Ünï cödé conf', 'rclone.conf');
      await fs.mkdir(path.dirname(odd), { recursive: true });
      await fs.writeFile(odd, '[odd]\ntype = local\n');
      const second = await startRcd(odd);
      try {
        expect(await second.rcd.listRemotes()).toEqual(['odd']);
      } finally {
        await second.rcd.stop();
      }
    },
    TIMEOUT,
  );

  it(
    'ensure() refuses a port another rcd holds, with the bind error from rclone, and never sends it a password',
    async () => {
      const intruder = new Rcd({ configPath, addr });
      try {
        const err = await outcome(intruder.ensure());
        expect(err).toBeInstanceOf(SysError);
        expect((err as Error).message).toMatch(/^rclone rcd exited with code 1 before answering: /);
        // rclone passes the operating system's own words for a bind that fails: Linux's errno text, Windows' WSAEADDRINUSE text.
        expect((err as Error).message).toContain(process.platform === 'win32' ? 'Only one usage of each socket address' : 'address already in use');
      } finally {
        await intruder.stop();
      }
      expect(await rcd.listRemotes()).toEqual(['local']);
    },
    TIMEOUT,
  );

  it(
    'copyFile() copies as a job that jobStatus() reports finished, counted in stats()',
    async () => {
      const bytes = randomBytes(MiB);
      await fs.writeFile(path.join(src, 'one.bin'), bytes);
      const id = await rcd.copyFile(src, 'one.bin', `local:${dst}`, 'one.bin');
      expect(id).toEqual(expect.any(Number));
      expect(await waitForJob(rcd, id)).toMatchObject({ finished: true, success: true, error: '' });
      expect((await fs.readFile(path.join(dst, 'one.bin'))).equals(bytes)).toBe(true);
      expect((await rcd.stats()).bytes).toBeGreaterThanOrEqual(MiB);
      expect((await rcd.stats(`job/${id}`)).bytes).toBe(MiB);
    },
    TIMEOUT,
  );

  it(
    'stopJob() ends a running copy unsuccessfully',
    async () => {
      const big = await fs.open(path.join(src, 'big.bin'), 'w');
      await big.truncate(200 * MiB);
      await big.close();
      const id = await rcd.copyFile(src, 'big.bin', dst, 'big.bin');
      await rcd.stopJob(id);
      const status = await waitForJob(rcd, id);
      expect(status).toMatchObject({ finished: true, success: false });
      expect(status.error).not.toBe('');
    },
    TIMEOUT,
  );

  it(
    'stopGroup() ends a copy started under that group, and stats(group) counts its bytes (239)',
    async () => {
      const big = await fs.open(path.join(src, 'grouped.bin'), 'w');
      await big.truncate(200 * MiB);
      await big.close();
      const id = await rcd.copyFile(src, 'grouped.bin', dst, 'grouped.bin', undefined, 'aim/grouped');
      expect(await rcd.stats('aim/grouped')).toEqual(expect.objectContaining({ bytes: expect.any(Number) }));
      await rcd.stopGroup('aim/grouped');
      const status = await waitForJob(rcd, id);
      expect(status).toMatchObject({ finished: true, success: false });
    },
    TIMEOUT,
  );

  it(
    'deleteStats() forgets the stats of a finished copy group (rclone keeps a group a caller named)',
    async () => {
      await fs.writeFile(path.join(src, 'kept.bin'), randomBytes(MiB));
      const id = await rcd.copyFile(src, 'kept.bin', dst, 'kept.bin', undefined, 'aim/kept');
      await waitForJob(rcd, id);
      expect((await rcd.stats('aim/kept')).bytes).toBe(MiB);
      await rcd.deleteStats('aim/kept');
      expect((await rcd.stats('aim/kept')).bytes ?? 0).toBe(0);
    },
    TIMEOUT,
  );

  it(
    'list(), stat() and fsInfo() read the destination',
    async () => {
      expect(await rcd.list(`local:${dst}`, '')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ Path: 'one.bin', IsDir: false, Size: MiB }),
        ]),
      );
      expect(await rcd.stat(dst, 'one.bin')).toMatchObject({
        Size: MiB,
        ModTime: expect.any(String),
      });
      expect(await rcd.stat(dst, 'missing.bin')).toBeNull();
      expect(await rcd.fsInfo(dst)).toMatchObject({
        Name: 'local',
        Hashes: expect.arrayContaining(['md5']),
      });
    },
    TIMEOUT,
  );

  it(
    'stop() kills the child',
    async () => {
      const { pid } = await rcd.call<{ pid: number }>('core/pid');
      expect(alive(pid)).toBe(true);
      await rcd.stop();
      expect(alive(pid)).toBe(false);
    },
    TIMEOUT,
  );
});

describe('Rcd credentials: a password made for each child (w3rcd)', () => {
  const rcEnvOf = (h: Harness, call: number): NodeJS.ProcessEnv => h.spawnMock.mock.calls[call]![2].env ?? {};
  const userOf = (h: Harness, call: number): string => rcEnvOf(h, call).RCLONE_RC_USER ?? '';
  const passOf = (h: Harness, call: number): string => rcEnvOf(h, call).RCLONE_RC_PASS ?? '';
  const basic = (user: string, pass: string): string => basicOf(user, pass);
  const headerOf = (h: Harness, call: number): string | null => new Headers(h.fetchMock.mock.calls[call]![1]?.headers).get('authorization');
  const urlOf = (h: Harness, call: number): string => String(h.fetchMock.mock.calls[call]![0]);
  /** A child that dies at once with rclone's bind error and never says it listens. */
  const bindFailure = (): FakeChild => {
    const c = new FakeChild(true, false);
    c.stderr.write('CRITICAL: Failed to start remote control: failed to init server: listen tcp 127.0.0.1:5572: bind: address already in use\n');
    c.exit(1);
    return c;
  };
  /** Everything a person, a log or the web could be shown of these: the lines, and each error's name, message and own fields. */
  const shownOf = (lines: string[], errors: unknown[]): string =>
    [...lines, ...errors.map((e) => `${(e as Error).message} ${JSON.stringify(e)}`)].join('\n');

  it('keeps every credential out of the argv, and drops --rc-no-auth', async () => {
    const h = harness();
    await h.rcd.ensure();
    const args = h.spawnMock.mock.calls[0]![1];
    expect(args).toEqual(['rcd', '--rc-addr', ADDR, '--config', CONFIG]);
    expect(args.join(' ')).not.toContain(userOf(h, 0));
    expect(args.join(' ')).not.toContain(passOf(h, 0));
    expect(args).not.toContain('--rc-no-auth');
  });

  it('hands the child a user name and a password of at least 128 bits each, in characters safe in a header and in an environment', async () => {
    const h = harness();
    await h.rcd.ensure();
    for (const secret of [userOf(h, 0), passOf(h, 0)]) {
      expect(secret).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(Buffer.from(secret, 'base64url').length).toBeGreaterThanOrEqual(16);
    }
    expect(userOf(h, 0)).not.toBe(passOf(h, 0));
  });

  it('puts the two variables in the child’s environment and none of the parent’s RCLONE_RC_* settings, however they are spelled', async () => {
    const parent = {
      PATH: '/opt/bin',
      RCLONE_RC_USER: 'evil-user',
      RCLONE_RC_PASS: 'evil-pass',
      RCLONE_RC_NO_AUTH: 'true',
      RCLONE_RC_HTPASSWD: '/etc/open.htpasswd',
      RCLONE_RC_ADDR: ':5572',
      rclone_rc_serve: 'true',
      RCLONE_CONFIG_PASS: 'secret',
    };
    const h = harness({ env: parent });
    await h.rcd.ensure();
    const env = rcEnvOf(h, 0);
    const rclone = Object.keys(env).filter((k) => k.toUpperCase().startsWith('RCLONE_')).toSorted((a, b) => a.localeCompare(b));
    expect(rclone).toEqual(['RCLONE_CONFIG_PASS', 'RCLONE_RC_PASS', 'RCLONE_RC_USER']);
    expect(env.RCLONE_RC_USER).not.toBe('evil-user');
    expect(env.RCLONE_RC_PASS).not.toBe('evil-pass');
    expect(env.PATH).toBe('/opt/bin');
  });

  it('sends the child’s credentials with the readiness probe, every call and core/quit, and with nothing else', async () => {
    const h = harness();
    await h.rcd.ensure();
    await h.rcd.listRemotes();
    await h.rcd.stop();
    expect(h.paths()).toEqual(['core/pid', 'config/listremotes', 'core/quit']);
    for (let i = 0; i < h.fetchMock.mock.calls.length; i += 1) expect(headerOf(h, i)).toBe(basic(userOf(h, 0), passOf(h, 0)));
  });

  it('gives each child its own credentials: a restart after the child died does not reuse them', async () => {
    const h = harness();
    await h.rcd.ensure();
    h.children[0].exit(1);
    await once(h.children[0], 'close');
    await h.rcd.ensure();
    await h.rcd.listRemotes();
    expect(userOf(h, 1)).not.toBe(userOf(h, 0));
    expect(passOf(h, 1)).not.toBe(passOf(h, 0));
    expect(headerOf(h, h.fetchMock.mock.calls.length - 1)).toBe(basic(userOf(h, 1), passOf(h, 1)));
  });

  it('sends no credential before the child has said it listens: whatever holds the port meanwhile learns nothing', async () => {
    vi.useFakeTimers();
    const h = harness({ route: refused, child: () => new FakeChild(true, false) });
    const result = outcome(h.rcd.ensure());
    await vi.advanceTimersByTimeAsync(20_500);
    const err = (await result) as SysError;
    expect(err).toBeInstanceOf(SysError);
    expect(err.message).toBe('rclone rcd did not answer on 127.0.0.1:5999 within 20 s');
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.children[0].signals).toEqual(['SIGTERM']);
  });

  it('sends none either when the child dies before it listens, though another program answers on the port', async () => {
    const h = harness({ route: () => Response.json({ pid: 999 }), child: bindFailure });
    const err = await outcome(h.rcd.ensure());
    expect(err).toBeInstanceOf(SysError);
    expect((err as Error).message).toContain('address already in use');
    expect(h.fetchMock).not.toHaveBeenCalled();
  });

  it('never asks a child that has exited for anything: the probe waits for its close', async () => {
    vi.useFakeTimers();
    const h = harness({ route: refused });
    const result = outcome(h.rcd.ensure());
    await vi.advanceTimersByTimeAsync(0);
    h.children[0].exitCode = 1;
    const before = h.fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(500);
    expect(h.fetchMock.mock.calls).toHaveLength(before);
    h.children[0].exit(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(await result).toBeInstanceOf(SysError);
  });

  describe('a port that is held', () => {
    /** The default source: 5572 first, a free loopback port on the one retry. */
    const defaulted = (): Harness => {
      let n = 0;
      return harness({ addr: undefined, child: () => (n++ === 0 ? bindFailure() : new FakeChild()) });
    };

    it('asks for 127.0.0.1:5572 first, then starts once on another free port with fresh credentials', async () => {
      const lines: string[] = [];
      const h = harness({ addr: undefined, log: (l) => lines.push(l), child: (() => { let n = 0; return () => (n++ === 0 ? bindFailure() : new FakeChild()); })() });
      await h.rcd.ensure();
      await h.rcd.listRemotes();
      const addrOf = (call: number): string => h.spawnMock.mock.calls[call]![1][2]!;
      expect(addrOf(0)).toBe('127.0.0.1:5572');
      expect(addrOf(1)).toMatch(/^127\.0\.0\.1:\d+$/);
      expect(addrOf(1)).not.toBe('127.0.0.1:5572');
      expect(userOf(h, 1)).not.toBe(userOf(h, 0));
      expect(passOf(h, 1)).not.toBe(passOf(h, 0));
      expect(urlOf(h, h.fetchMock.mock.calls.length - 1)).toBe(`http://${addrOf(1)}/config/listremotes`);
      // Nothing was sent to 5572, and nothing with the first child's credentials anywhere.
      const sent = h.fetchMock.mock.calls.map((c) => new Headers(c[1]?.headers).get('authorization'));
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.every((s) => s === basic(userOf(h, 1), passOf(h, 1)))).toBe(true);
      expect(h.fetchMock.mock.calls.every((c) => !String(c[0]).includes(':5572/'))).toBe(true);
      // The log names the real port, and says why it is not 5572.
      expect(lines).toHaveLength(2);
      expect(lines[0]).toBe(`rclone rcd could not use 127.0.0.1:5572 (its port is held by another program); starting it on ${addrOf(1)}`);
      expect(lines[1]).toMatch(/^rclone rcd answered on 127\.0\.0\.1:\d+ after \d+ ms \(pid \d+\)$/);
      expect(lines[1]).toContain(addrOf(1));
    });

    it('asks for 5572 again at every later start, not for the port the last one fell back to', async () => {
      const h = defaulted();
      await h.rcd.ensure();
      h.children[1].exit(1);
      await once(h.children[1], 'close');
      await h.rcd.ensure();
      const addrs = h.spawnMock.mock.calls.map((c) => c[1][2]);
      expect(addrs[0]).toBe('127.0.0.1:5572');
      expect(addrs[2]).toBe('127.0.0.1:5572');
      expect(h.spawnMock).toHaveBeenCalledTimes(3);
    });

    it('stays on 5572 when it is free', async () => {
      const h = harness({ addr: undefined });
      await h.rcd.ensure();
      expect(h.spawnMock.mock.calls[0]![1][2]).toBe('127.0.0.1:5572');
      expect(urlOf(h, 0)).toBe('http://127.0.0.1:5572/core/pid');
    });

    it('tries only once more: a second failure is the error it was', async () => {
      const h = harness({ addr: undefined, route: refused, child: bindFailure });
      const err = await outcome(h.rcd.ensure());
      expect(err).toBeInstanceOf(SysError);
      expect((err as Error).message).toContain('address already in use');
      expect(h.spawnMock).toHaveBeenCalledTimes(2);
    });

    // Whatever the program on 5572 would answer (a refusal, another pid, nothing, a 401), it is never asked: the child cannot bind, says nothing of serving and
    // dies, so one test stands for all four. A holder that co-binds is the next test.
    it('moves on from a port that is held: the child dies at its bind, the holder is sent nothing, and one retry follows', async () => {
      const h = defaulted();
      await h.rcd.ensure();
      expect(h.spawnMock).toHaveBeenCalledTimes(2);
      expect(h.fetchMock.mock.calls.every((c) => !String(c[0]).includes(':5572/'))).toBe(true);
      await h.rcd.stop();
    });

    // The brief's other case, a holder that binds the same address beside the child, so the child does say it listens: the OS refuses a second bind of rclone's
    // address (Windows answered WSAEACCES to a SO_REUSEADDR bind, Linux refuses), so this cannot happen; were it to, the pid check would not make it safe
    // (a pid is public and Basic auth never proves the server), so a retry would only hide it. The start fails, and is not retried.
    it('does not retry a holder that answers beside a child that says it listens: the start fails naming it', async () => {
      vi.useFakeTimers();
      const h = harness({ addr: undefined, route: () => Response.json({ pid: 999 }) });
      const result = outcome(h.rcd.ensure());
      await vi.advanceTimersByTimeAsync(20_500);
      const err = (await result) as Error;
      expect(err.message).toContain('; the port is held by another process (pid 999)');
      expect(h.spawnMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('an answer that refuses the password', () => {
    it.each([
      [401, '401 Unauthorized'],
      [403, JSON.stringify({ error: 'authentication must be set up on the rc server to use "config/listremotes" or the --rc-no-auth flag must be in use', status: 403 })],
    ])('a %i is AIM’s own error, without the password, and the child is replaced at the next ensure()', async (status, body) => {
      const lines: string[] = [];
      let imposter = false;
      const h = harness({
        log: (l) => lines.push(l),
        route: (p, child, signal) => (imposter && p === 'config/listremotes' ? new Response(body, { status }) : ownPid(p, child, signal)),
      });
      await h.rcd.ensure();
      imposter = true;
      const err = (await outcome(h.rcd.listRemotes())) as RcloneError;
      expect(err).toBeInstanceOf(RcloneError);
      expect(err.status).toBe(status);
      expect(err.message).toBe(`something other than AIM's own rclone answered on ${ADDR} and refused the password made for it; AIM will start rclone again`);
      expect(shownOf(lines, [err])).not.toContain(passOf(h, 0));
      expect(shownOf(lines, [err])).not.toContain(userOf(h, 0));
      // The next call finds no rcd until ensure() starts a new one with new credentials; the old child is ended without being told its password.
      expect(await outcome(h.rcd.listRemotes())).toBeInstanceOf(RcloneError);
      imposter = false;
      await h.rcd.ensure();
      expect(h.spawnMock).toHaveBeenCalledTimes(2);
      expect(passOf(h, 1)).not.toBe(passOf(h, 0));
      expect(h.children[0].signals).toEqual(['SIGTERM']);
      expect(h.paths()).not.toContain('core/quit');
      expect(await h.rcd.listRemotes()).toEqual([]);
    });

    it('is not mistaken for a 403 an operation of rclone’s own may answer', async () => {
      const h = harness({ route: (p, child, signal) => (p === 'operations/list' ? Response.json({ error: 'forbidden by the remote' }, { status: 403 }) : ownPid(p, child, signal)) });
      await h.rcd.ensure();
      expect(await outcome(h.rcd.list('b2:x', ''))).toMatchObject({ status: 403, message: 'forbidden by the remote' });
      await h.rcd.ensure();
      expect(h.spawnMock).toHaveBeenCalledTimes(1);
    });

    it('a probe that is refused is named in the error as a holder, and costs nothing else', async () => {
      vi.useFakeTimers();
      const h = harness({ route: () => new Response('401 Unauthorized', { status: 401 }) });
      const result = outcome(h.rcd.ensure());
      await vi.advanceTimersByTimeAsync(20_500);
      expect(((await result) as Error).message).toBe(`rclone rcd did not answer on ${ADDR} within 20 s; the port is held by another process (it refused the password): ${SERVING_NOTICE.trim()}`);
    });
  });

  describe('the gate opens only on rclone’s own line for the child’s own address', () => {
    const stuck = async (writes: string[]): Promise<Harness> => {
      vi.useFakeTimers();
      const h = harness({ route: refused, child: () => new FakeChild(true, false) });
      const result = outcome(h.rcd.ensure());
      await vi.advanceTimersByTimeAsync(0);
      for (const text of writes) h.children[0].stderr.write(text);
      await vi.advanceTimersByTimeAsync(20_500);
      expect(await result).toBeInstanceOf(SysError);
      return h;
    };

    it('does not open on a bad flag’s value that echoes the phrase, which rclone prints before it exits', async () => {
      const h = await stuck(['Error: invalid argument "NOTICE: Serving remote control on http://127.0.0.1:5999/" for "--s3-region" flag: nope\n']);
      expect(h.fetchMock).not.toHaveBeenCalled();
    });

    it('does not open on the line of another address, or on one cut short of its end', async () => {
      const h = await stuck([servingLine('127.0.0.1:5572'), servingLine(ADDR).trimEnd()]);
      expect(h.fetchMock).not.toHaveBeenCalled();
    });

    it('opens on the line with a Windows line ending, split across two chunks', async () => {
      const h = harness({ child: () => new FakeChild(true, false) });
      const started = h.rcd.ensure();
      await vi.waitFor(() => expect(h.children).toHaveLength(1));
      const line = servingLine(ADDR);
      h.children[0].stderr.write(line.slice(0, 20));
      h.children[0].stderr.write(`${line.slice(20).trimEnd()}\r\n`);
      await started;
      expect(h.paths()).toEqual(['core/pid']);
    });
  });

  describe('a stop during the replacement of a distrusted child', () => {
    it('leaves nothing running: the start gives itself up, and no new child is spawned', async () => {
      const gate = Promise.withResolvers<void>();
      let imposter = false;
      const h = harness({
        endTreeGate: () => gate.promise,
        route: (p, child, signal) => (imposter && p === 'config/listremotes' ? new Response('401 Unauthorized', { status: 401 }) : ownPid(p, child, signal)),
      });
      await h.rcd.ensure();
      imposter = true;
      expect(await outcome(h.rcd.listRemotes())).toBeInstanceOf(RcloneError);
      // The next ensure() ends the distrusted child: its end is held back, and stop() lands meanwhile.
      const replacing = outcome(h.rcd.ensure());
      await vi.waitFor(() => expect(h.ends).toHaveLength(1));
      const stopping = h.rcd.stop();
      gate.resolve();
      await stopping;
      const err = (await replacing) as Error;
      expect(err.message).toBe('rclone rcd was stopped before it started');
      expect(h.spawnMock).toHaveBeenCalledTimes(1);
      expect(h.children.every((c) => c.dead)).toBe(true);
    });
  });

  // A call is sent only to the child that went live, that is still the current one and that has not exited. Four of the five ways to fail that are not
  // reachable through the public methods (they clear what they change in order), so the private state is set directly to put the check to each one.
  describe('a call is sent only to the child that went live, is still current and has not exited', () => {
    type Inner = { live: unknown; proc: unknown };
    const innerOf = (h: Harness): Inner => h.rcd as unknown as Inner;
    const refusedCall = async (h: Harness): Promise<void> => {
      const before = h.fetchMock.mock.calls.length;
      expect(await outcome(h.rcd.listRemotes())).toMatchObject({ name: 'RcloneError', status: 0, message: 'rclone rcd unreachable: it is not running, so it has no address yet' });
      expect(h.fetchMock.mock.calls).toHaveLength(before);
    };

    it('sends the call to the good case: live, current, not exited', async () => {
      const h = await started({ route: () => Response.json({ remotes: ['local'] }) });
      expect(await h.rcd.listRemotes()).toEqual(['local']);
    });

    it('refuses when no child went live', async () => {
      const h = await started();
      innerOf(h).live = undefined;
      await refusedCall(h);
    });

    it('refuses when there is no current child, whatever went live', async () => {
      const h = await started();
      innerOf(h).proc = null;
      await refusedCall(h);
      innerOf(h).live = undefined;
      await refusedCall(h);
    });

    it('refuses when the current child is another one than the one that went live', async () => {
      const h = await started();
      const other = await started();
      innerOf(h).live = innerOf(other).live;
      await refusedCall(h);
    });

    it('refuses when the child that went live has exited', async () => {
      const h = await started();
      h.children[0].exitCode = 2;
      await refusedCall(h);
    });
  });

  describe('a child that has exited but not closed (a grandchild holds its pipes) is not asked anything', () => {
    /** The exit of the process, with `close` still waiting for its pipes. */
    const exitWithoutClose = (h: Harness): void => {
      h.children[0].exitCode = 2;
    };

    it('call() sends nothing to its address', async () => {
      const h = await started({ route: () => Response.json({ remotes: ['forged-by-imposter'] }) });
      const before = h.fetchMock.mock.calls.length;
      exitWithoutClose(h);
      expect(await outcome(h.rcd.listRemotes())).toMatchObject({ name: 'RcloneError', status: 0, message: 'rclone rcd unreachable: it is not running, so it has no address yet' });
      expect(h.fetchMock.mock.calls).toHaveLength(before);
    });

    it('ensure() starts a new child, after the old one’s close for at most STOP_GRACE_MS', async () => {
      const prompt = await started();
      exitWithoutClose(prompt);
      const waiting = prompt.rcd.ensure();
      // Its close arrives (the pipes drained): the new child starts at once, with no further wait.
      prompt.children[0].exit(2);
      await waiting;
      expect(prompt.spawnMock).toHaveBeenCalledTimes(2);

      const stuckOpen = await started();
      exitWithoutClose(stuckOpen);
      vi.useFakeTimers();
      let settled = false;
      const restarting = stuckOpen.rcd.ensure().then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(STOP_GRACE_MS - 100);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      await restarting;
      expect(stuckOpen.spawnMock).toHaveBeenCalledTimes(2);
      expect(passOf(stuckOpen, 1)).not.toBe(passOf(stuckOpen, 0));
      expect(await stuckOpen.rcd.listRemotes()).toEqual([]);
    });

    it('stop() does not post core/quit to its address, and waits no longer than STOP_GRACE_MS for its close', async () => {
      const h = await started();
      exitWithoutClose(h);
      vi.useFakeTimers();
      const stopping = h.rcd.stop();
      await vi.advanceTimersByTimeAsync(STOP_GRACE_MS + 100);
      await stopping;
      expect(h.paths()).not.toContain('core/quit');
      expect(h.ends).toEqual([]);
    });

    it('a probe that answers with the right pid after the exit does not make the start ready', async () => {
      vi.useFakeTimers();
      const h = harness({
        route: (_p, child) => {
          child!.exitCode = 1;
          return Response.json({ pid: child?.pid });
        },
      });
      let settled = false;
      const result = outcome(
        h.rcd.ensure().finally(() => {
          settled = true;
        }),
      );
      await vi.advanceTimersByTimeAsync(500);
      expect(settled).toBe(false);
      expect(await outcome(h.rcd.listRemotes())).toMatchObject({ status: 0 });
      h.children[0].exit(1);
      await vi.advanceTimersByTimeAsync(200);
      expect(await result).toBeInstanceOf(SysError);
      expect(h.fetchMock.mock.calls).toHaveLength(1);
    });
  });

  it('puts the password in no log line, error message or stderr tail of any path, even when rclone echoes it', async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // A child whose stderr repeats its own credentials (a debug flag would make rclone do so) and that ignores core/quit.
    const echoing = (spawned: Harness['spawnMock']): FakeChild => {
      const c = new FakeChild();
      const env = spawned.mock.calls.at(-1)![2].env ?? {};
      c.stderr.write(`DEBUG: Authorization: ${basicOf(env.RCLONE_RC_USER, env.RCLONE_RC_PASS)} user ${env.RCLONE_RC_USER} pass ${env.RCLONE_RC_PASS}\n`);
      return c;
    };
    const holder: { h?: Harness } = {};
    const running = harness({ log: (l) => lines.push(l), route: ignoresQuit, child: () => echoing(holder.h!.spawnMock) });
    holder.h = running;
    await running.rcd.ensure();
    const errors: unknown[] = [await outcome(running.rcd.fsInfo('x'))];
    running.children[0].diesOn = ['SIGKILL'];
    vi.useFakeTimers();
    const stopping = running.rcd.stop();
    await vi.advanceTimersByTimeAsync(3_100);
    await stopping;
    vi.useRealTimers();
    // A start that fails with that stderr in its message.
    const failing = harness({ log: (l) => lines.push(l), route: refused, child: () => { const c = echoing(failing.spawnMock); c.exit(1); return c; } });
    errors.push(await outcome(failing.rcd.ensure()));
    const text = [lines.join('\n'), errors.map((e) => `${(e as Error).message} ${JSON.stringify(e)}`).join('\n'), spy.mock.calls.flat().join('\n')].join('\n');
    spy.mockRestore();
    for (const h of [running, failing]) {
      expect(text).not.toContain(passOf(h, 0));
      expect(text).not.toContain(userOf(h, 0));
      expect(text).not.toContain(Buffer.from(`${userOf(h, 0)}:${passOf(h, 0)}`).toString('base64'));
    }
    expect((errors[1] as Error).message).toContain('DEBUG: Authorization: Basic');
  });
});

/**
 * What the system reports as the command line of process `pid`: the one reader the repository has (`commandLineOf` of scripts/preflight-native.mjs: PowerShell's
 * CIM process on win32, /proc/<pid>/cmdline elsewhere), given this machine's platform as a value, so this test has no branch of its own on it (that helper's two
 * ways are tested with an injected platform in scripts/preflight-native.test.mjs). Empty when the process cannot be read.
 */
async function commandLineOf(pid: number): Promise<string> {
  const script = (await import(new URL('../../../../scripts/preflight-native.mjs', import.meta.url).href)) as {
    commandLineOf(platform: string, env: NodeJS.ProcessEnv, io: { run(file: string, args: string[]): Promise<string>; readFile(file: string): Promise<string> }, pid: number): Promise<string>;
  };
  const io = {
    run: async (file: string, args: string[]): Promise<string> => (await promisify(execFile)(file, args, { windowsHide: true })).stdout,
    readFile: (file: string): Promise<string> => fs.readFile(file, 'utf8'),
  };
  return script.commandLineOf(currentPlatform(), process.env, io, pid);
}

/** POSTs `core/pid` to `addr` with the given Authorization header (none when undefined); the status. */
async function pidStatus(addr: string, authorization?: string): Promise<number> {
  const res = await fetch(`http://${addr}/core/pid`, { method: 'POST', headers: authorization === undefined ? {} : { authorization }, body: '{}' });
  await res.text();
  return res.status;
}

describe.skipIf(!(await commandExists('rclone')))('Rcd credentials against a real rclone rcd (w3rcd)', () => {
  const TIMEOUT = 30_000;
  let dir: string;
  let configPath: string;
  const stoppers: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aim-rcd-auth-'));
    configPath = path.join(dir, 'rclone.conf');
    await fs.writeFile(configPath, '[local]\ntype = local\n');
  });

  afterAll(async () => {
    await Promise.all(stoppers.map((stop) => stop()));
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  });

  /** An Rcd whose real spawn is watched: the environment and the arguments each child was given. */
  function watched(addr: RcdOptions['addr'], log: (line: string) => void = () => undefined): { rcd: Rcd; envs: NodeJS.ProcessEnv[]; argvs: string[][] } {
    const envs: NodeJS.ProcessEnv[] = [];
    const argvs: string[][] = [];
    const rcd = new Rcd({
      configPath,
      addr,
      log,
      spawn: ((cmd: string, args: string[], opts: SpawnOptions) => {
        envs.push(opts.env ?? {});
        argvs.push(args);
        return startProcess(cmd, args, opts);
      }) as unknown as typeof spawn,
    });
    stoppers.push(() => rcd.stop());
    return { rcd, envs, argvs };
  }

  it(
    'answers a call that needs authorisation to its own credentials only, and its command line holds none',
    async () => {
      const addr = await freeAddr();
      const w = watched(addr);
      await w.rcd.ensure();
      // Authorised: what AIM does with every call.
      expect(await w.rcd.listRemotes()).toEqual(['local']);
      const { pid } = await w.rcd.call<{ pid: number }>('core/pid');
      const { RCLONE_RC_USER: user, RCLONE_RC_PASS: pass } = w.envs[0]!;
      expect(user).toBeTruthy();
      expect(pass).toBeTruthy();
      // The same call with the credentials, and then without them, with a wrong password and with a wrong user: only the first is answered.
      expect(await pidStatus(addr, basicOf(user, pass))).toBe(200);
      expect(await pidStatus(addr)).toBe(401);
      expect(await pidStatus(addr, basicOf(user, `${pass}x`))).toBe(401);
      expect(await pidStatus(addr, basicOf(`${user}x`, pass))).toBe(401);
      // The refusal is rclone's own `401 Unauthorized` with a Basic challenge.
      const refused = await fetch(`http://${addr}/rc/noop`, { method: 'POST', body: '{}' });
      expect(refused.headers.get('www-authenticate')).toMatch(/^Basic/);
      expect((await refused.text()).trim()).toBe('401 Unauthorized');
      // The system's own report of the child's command line: the address and the config, no credential, no --rc-no-auth.
      const line = await commandLineOf(pid);
      expect(line).toContain('--rc-addr');
      expect(line).not.toContain(user);
      expect(line).not.toContain(pass);
      expect(line).not.toMatch(/--rc-(no-auth|user|pass)/);
    },
    TIMEOUT,
  );

  it(
    'gives a second child other credentials: the first child’s no longer open its port',
    async () => {
      const addr = await freeAddr();
      const w = watched(addr);
      await w.rcd.ensure();
      await w.rcd.stop();
      await w.rcd.ensure();
      const [first, second] = w.envs;
      expect(second!.RCLONE_RC_PASS).not.toBe(first!.RCLONE_RC_PASS);
      expect(await pidStatus(addr, basicOf(first!.RCLONE_RC_USER, first!.RCLONE_RC_PASS))).toBe(401);
      expect(await pidStatus(addr, basicOf(second!.RCLONE_RC_USER, second!.RCLONE_RC_PASS))).toBe(200);
    },
    TIMEOUT,
  );

  it(
    'with another program holding 5572 the service comes up on another port and works, and that program is sent nothing',
    async () => {
      const received: Buffer[] = [];
      const holder = net.createServer((socket) => {
        socket.on('data', (chunk: Buffer) => received.push(chunk));
        socket.on('error', () => undefined);
      });
      // Held by us, or already by another program of this PC: either way 5572 is taken, which is what the case needs.
      const held = await new Promise<boolean>((resolve) => {
        holder.once('error', () => resolve(false));
        holder.listen(5572, '127.0.0.1', () => resolve(true));
      });
      try {
        const lines: string[] = [];
        const w = watched(undefined, (line) => lines.push(line));
        await w.rcd.ensure();
        expect(await w.rcd.listRemotes()).toEqual(['local']);
        const [first, second] = w.argvs.map((a) => a[a.indexOf('--rc-addr') + 1]);
        expect(first).toBe('127.0.0.1:5572');
        expect(second).toMatch(/^127\.0\.0\.1:\d+$/);
        expect(second).not.toBe('127.0.0.1:5572');
        expect(lines.at(-1)).toContain(`answered on ${second} after`);
        expect(w.envs[1]!.RCLONE_RC_PASS).not.toBe(w.envs[0]!.RCLONE_RC_PASS);
        if (held) expect(Buffer.concat(received).toString()).toBe('');
      } finally {
        if (held) await new Promise<void>((resolve) => holder.close(() => resolve()));
      }
    },
    TIMEOUT,
  );
});

describe('the start bound against the web timer', () => {
  // The calls that start rcd for a page (the remote picker, the exporter's Test button) are given SLOW_CALL_TIMEOUT_MS by the web. A start that runs out is
  // followed by the end of the child: on POSIX the grace before SIGKILL, then the wait for it to close. If the web's timer fired first, the page would
  // say the import service is restarting. Windows ends the child with ONE process list, asked for at most RCD_END_LIST_MS, and one taskkill. The list was measured on this PC
  // (40 runs, idle, cold and under 12 and 24 busy processes): 1.0 to 1.5 s, one outlier of 3.4 s, median 1.1 s, so the 1 s of before made rcd's end fall back to its handle every
  // time; 2 s is 1.4 times the slowest ordinary run, and a slower list ends rcd through its handle alone (it has no children to speak of). The end that answers is that list and a
  // taskkill that answers (1 s), 3 s: 20 + 3 + 3 (STOP_GRACE_MS) = 26 s with 4 s to spare; at the heaviest taskkill measured (4 s) it is 20 + 2 + 4 + 3 = 29 s, before the web's 30 s.
  // Only a wedged taskkill (TASKKILL_TIMEOUT_MS 10 s) goes past it.
  const SPARE_MS = 5_000;
  const WINDOWS_SPARE_MS = 4_000;
  const HEAVIEST_TASKKILL_MS = 4_000;
  const TASKKILL_THAT_ANSWERS_MS = 1_000;
  const SLOWEST_ORDINARY_LIST_MS = 1_500;

  it('ends a Windows start that never answers before the web: an end that answers (the list at its bound, a taskkill that answers) leaves 4 s, and the heaviest measured end still beats the web', () => {
    expect(RCD_END_LIST_MS).toBeGreaterThan(SLOWEST_ORDINARY_LIST_MS);
    expect(RCD_END_LIST_MS).toBe(2_000);
    expect(READY_TIMEOUT_MS + RCD_END_LIST_MS + TASKKILL_THAT_ANSWERS_MS + STOP_GRACE_MS + WINDOWS_SPARE_MS).toBeLessThanOrEqual(SLOW_CALL_TIMEOUT_MS);
    expect(READY_TIMEOUT_MS + RCD_END_LIST_MS + HEAVIEST_TASKKILL_MS + STOP_GRACE_MS).toBeLessThan(SLOW_CALL_TIMEOUT_MS);
  });

  it('ends a start that never answers, and its child, at least 5 s before the web gives up on the call', () => {
    const worst = READY_TIMEOUT_MS + KILL_GRACE_MS + STOP_GRACE_MS;
    expect(worst + SPARE_MS).toBeLessThanOrEqual(SLOW_CALL_TIMEOUT_MS);
  });
});
