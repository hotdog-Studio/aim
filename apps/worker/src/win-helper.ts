// The client of aim-helper.exe, the small Windows program that holds the kill-on-close job (design 5.4, 5.8). The helper speaks
// one JSON object per line: a request `{ id, cmd, ...args }` is answered by `{ id, ok: true, ...result }` or
// `{ id, ok: false, code, message }`; a command that streams sends `{ id, event, ... }` lines before its final reply. This class
// is platform-neutral: it is handed a `spawn` and a path, so the tests run it on the fake helper (test/fixtures/fake-win-helper.mjs)
// on every machine; only the worker's start-up decides to start it on Windows.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { ChildProcessByStdio } from 'node:child_process';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { messageOf } from './errors.ts';

/** The helper process: a child with all three pipes. */
export type HelperChild = ChildProcessByStdio<Writable, Readable, Readable>;

/**
 * The folder that holds `worker/` in the build folder, from the folder of the worker's entry file: the bundled entry is
 * `<app>/worker/dist/main.mjs`, so its `dist` is two levels below the app folder. Any other layout (the source entry
 * `apps/worker/src/main.ts` in dev, which has no helper) gets the folder above the entry's.
 */
export function appDirOf(entryDir: string): string {
  const up = path.dirname(entryDir);
  return path.basename(entryDir) === 'dist' && path.basename(up) === 'worker' ? path.dirname(up) : up;
}

/** Where the build folder keeps the helper: `<appDir>/helper/aim-helper.exe`, `appDir` being the folder that holds `worker/`. */
export function helperPath(appDir: string): string {
  return path.join(appDir, 'helper', 'aim-helper.exe');
}

/** `AIM_HELPER_PATH` when it is set (the dev stack, the tests and the Electron app point at their own build), else `helperPath(appDir)`. */
export function helperPathOf(appDir: string, env: NodeJS.ProcessEnv): string {
  const override = env.AIM_HELPER_PATH;
  return override !== undefined && override !== '' ? override : helperPath(appDir);
}

/** Starts the helper exe with its three pipes; `args` is for a test that runs a script with Node. */
export function spawnHelper(file: string, args: string[] = []): HelperChild {
  return spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
}

/**
 * What a request ends in when it does not succeed. The helper's own codes are UPPER_SNAKE (`BAD_REQUEST`, `UNKNOWN_COMMAND`,
 * `NOT_FOUND`, `FAILED`, later `IN_USE` and `BUSY`); the client adds `HELPER_DIED`, `HELPER_UNAVAILABLE`, `TIMEOUT` and `ABORTED`.
 */
export class HelperError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'HelperError';
    this.code = code;
  }
}

export interface RequestOptions {
  signal?: AbortSignal;
  /** The request rejects with `TIMEOUT` after this many milliseconds; the helper may still answer, and the answer is dropped. */
  timeoutMs?: number;
  /** Called with each `{ id, event, ... }` line of this request, before its final reply. */
  onEvent?: (event: Record<string, unknown>) => void;
}

/** A request bound to one helper process, which `onReady` uses to talk to the process that has just started. */
export type SendToProcess = <T>(cmd: string, args?: object, opts?: RequestOptions) => Promise<T>;

export interface WinHelperDeps {
  /** The absolute path of aim-helper.exe, handed to `spawn`. */
  path: string;
  spawn: (file: string) => HelperChild;
  log: (line: string) => void;
  /** Said once per event that matters to the owner (a restart, a helper that stays down); the worker sends it as a `system.error`. */
  report?: (message: string) => void;
  /** Runs after every start and every restart, once `hello` has answered and before any other request: the worker adopts itself here. */
  onReady?: (send: SendToProcess) => Promise<void>;
  /**
   * What a helper that dies on its own gets. `never` (the default) is for the helper that holds the worker's job: its death is a hard
   * end of the worker (the system ends the adopted process and everything under it), so there is nothing to restart. `once-a-minute`
   * is for a helper that holds no job (the device helper of the later waves): it is started again, `onReady` runs again, and a
   * second death within a minute leaves it down.
   */
  restart?: 'never' | 'once-a-minute';
  /** A monotonic millisecond clock for the restart rule; default `performance.now`. */
  now?: () => number;
  /** A one-shot timer returning its cancel; default `setTimeout`. Tests fire these by hand. */
  timer?: (fn: () => void, ms: number) => () => void;
  /** How long `hello` may take at a start; default 10 s. */
  startTimeoutMs?: number;
  /** How long `stop()` waits for the helper to leave after its stdin closes before it is killed; default 3 s. */
  stopTimeoutMs?: number;
}

const START_TIMEOUT_MS = 10_000;
const STOP_TIMEOUT_MS = 3000;
const RELEASE_TIMEOUT_MS = 5000;
/** A helper that dies is restarted unless it was restarted less than this long ago. */
const RESTART_WINDOW_MS = 60_000;
/** The request a restart on request waits for: it alters a volume, and is left to finish or fail on its own. */
const EJECT_COMMAND = 'volume.eject';
/**
 * How long after it was SENT a `volume.eject` may still be running in the helper, whatever the client's own timeout did to the request. The helper's own
 * bounds (`tools/win-helper/Volumes.cs`, `EjectSequence`) are a 2 s lock window (`LockWindowMs`) and a 3 s verification (`VerifyWindowMs`); its dismount,
 * allow-removal and eject calls are blocking IOCTLs with no bound of their own, so 25 s are allowed for the three, thirty seconds in all. An eject that
 * has not answered after that is wedged and no longer holds a restart back: nothing is "in flight" for ever.
 */
export const EJECT_WORST_CASE_MS = 30_000;
/** How long a restart on request waits for the old process to go after it was told to end, before it gives up and reports the restart as failed. */
export const RESTART_KILL_WAIT_MS = 5000;

const defaultTimer = (fn: () => void, ms: number): (() => void) => {
  const handle = setTimeout(fn, ms);
  return () => clearTimeout(handle);
};

interface Pending {
  resolve: (value: never) => void;
  reject: (reason: HelperError) => void;
  onEvent: RequestOptions['onEvent'];
  /** Clears the timer and the abort listener. */
  cleanup: () => void;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** One helper process: the requests in flight on it, and the reader of its stdout. */
class Session {
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private readonly decoder = new StringDecoder('utf8');
  private buffer = '';
  private spawnError: Error | undefined;
  private exit = '';
  private readonly closedPromise: Promise<void>;
  closed = false;
  /** Called once, when the process has gone. */
  onClosed: () => void = () => {};

  private readonly child: HelperChild;
  private readonly log: (line: string) => void;
  private readonly timer: (fn: () => void, ms: number) => () => void;
  private readonly now: () => number;
  /** Each `volume.eject` that was sent and not yet answered, by request id, with when: kept whatever a client-side timeout does to the request. */
  private readonly ejectsSent = new Map<number, number>();

  constructor(child: HelperChild, log: (line: string) => void, timer: (fn: () => void, ms: number) => () => void, now: () => number) {
    this.child = child;
    this.log = log;
    this.timer = timer;
    this.now = now;
    this.closedPromise = new Promise<void>((resolve) => {
      const done = (): void => {
        this.markClosed();
        resolve();
      };
      child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
        this.exit = signal === null ? `exit code ${code ?? '?'}` : `signal ${signal}`;
        done();
      });
      // A process that could not be started (not found, blocked) has no pid; 'close' follows, but this does not depend on it.
      child.once('error', (err: Error) => {
        this.spawnError = err;
        if (child.pid === undefined) done();
      });
    });
    child.stdout.on('data', (chunk: Buffer | string) => this.onData(chunk));
    child.stderr.on('data', (chunk: Buffer | string) => {
      for (const line of String(chunk).split(/\r?\n/)) if (line.trim() !== '') this.log(`win-helper: ${line}`);
    });
    // A write to a helper that has just died fails with EPIPE; the close event is what reports the death.
    child.stdin.on('error', () => {});
  }

  /** Writes a request line and resolves with the helper's reply fields. */
  request<T>(cmd: string, args: object, opts: RequestOptions): Promise<T> {
    if (this.closed) return Promise.reject(this.died());
    if (opts.signal?.aborted) return Promise.reject(new HelperError('ABORTED', `The request ${cmd} was aborted`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      let cancelTimer: (() => void) | undefined;
      const onAbort = (): void => this.fail(id, new HelperError('ABORTED', `The request ${cmd} was aborted`));
      const cleanup = (): void => {
        cancelTimer?.();
        opts.signal?.removeEventListener('abort', onAbort);
      };
      if (cmd === EJECT_COMMAND) this.ejectsSent.set(id, this.now());
      this.pending.set(id, { resolve: resolve as (value: never) => void, reject, onEvent: opts.onEvent, cleanup });
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      if (opts.timeoutMs !== undefined) {
        cancelTimer = this.timer(() => this.fail(id, new HelperError('TIMEOUT', `The Windows helper did not answer ${cmd} in time`)), opts.timeoutMs);
      }
      this.child.stdin.write(`${JSON.stringify({ ...args, id, cmd })}\n`);
    });
  }

  /** Closes the helper's stdin (its signal to exit) and waits for it to go; kills it when it has not within `ms`. */
  async finish(ms: number): Promise<void> {
    if (this.closed) return;
    this.child.stdin.end();
    let cancel: (() => void) | undefined;
    const timeout = new Promise<void>((resolve) => {
      cancel = this.timer(() => {
        this.child.kill();
        resolve();
      }, ms);
    });
    await Promise.race([this.closedPromise, timeout]);
    cancel?.();
  }

  /**
   * Whether an eject may still be running in the helper: one was sent and has not been answered, and `EJECT_WORST_CASE_MS` have not passed since it was
   * sent. The client's own timeout or abort of the request does not end it (the helper is not told), only the helper's reply or the process going does.
   */
  ejectMayBeRunning(): boolean {
    const at = this.now();
    return [...this.ejectsSent.values()].some((sent) => at - sent < EJECT_WORST_CASE_MS);
  }

  /** Ends the process at once (its pending requests fail as `HELPER_DIED`); resolves when it has gone. */
  kill(): Promise<void> {
    if (!this.closed) this.child.kill();
    return this.closedPromise;
  }

  /** Ends a process that never became usable. */
  discard(): void {
    if (this.closed) return;
    this.child.stdin.end();
    this.child.kill();
  }

  private died(): HelperError {
    const why = this.spawnError ? `could not be started: ${this.spawnError.message}` : `stopped (${this.exit || 'closed'})`;
    return new HelperError('HELPER_DIED', `The Windows helper ${why}`);
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.ejectsSent.clear();
    const error = this.died();
    for (const id of this.pending.keys()) this.fail(id, error);
    this.onClosed();
  }

  private fail(id: number, error: HelperError): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    entry.cleanup();
    entry.reject(error);
  }

  private onData(chunk: Buffer | string): void {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    let at = this.buffer.indexOf('\n');
    while (at >= 0) {
      const line = this.buffer.slice(0, at).trim();
      this.buffer = this.buffer.slice(at + 1);
      if (line !== '') this.onLine(line);
      at = this.buffer.indexOf('\n');
    }
  }

  /** A reply (not an event) ends what was sent, even for a request whose client-side timeout has already removed it. */
  private noteReply(message: Record<string, unknown>): void {
    if (typeof message.id === 'number' && typeof message.event !== 'string') this.ejectsSent.delete(message.id);
  }

  private onLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.log(`win-helper: a line that is not json was ignored: ${line.slice(0, 200)}`);
      return;
    }
    if (!isObject(message) || typeof message.id !== 'number') {
      // `{ id: null, ok: false }` is the helper answering a line it could not read; no request is waiting for it.
      if (isObject(message) && message.ok === false) this.log(`win-helper: ${String(message.code)}: ${String(message.message)}`);
      return;
    }
    this.noteReply(message);
    const entry = this.pending.get(message.id);
    if (!entry) return;
    if (typeof message.event === 'string') {
      try {
        entry.onEvent?.(message);
      } catch (e) {
        this.log(`win-helper: an event handler threw: ${messageOf(e)}`);
      }
      return;
    }
    this.pending.delete(message.id);
    entry.cleanup();
    if (message.ok === true) {
      const result = { ...message };
      delete result.id;
      delete result.ok;
      entry.resolve(result as never);
    } else {
      entry.reject(new HelperError(typeof message.code === 'string' ? message.code : 'FAILED', typeof message.message === 'string' ? message.message : 'The Windows helper failed'));
    }
  }
}

type State = 'up' | 'restarting' | 'down' | 'stopped';

/** Why a restart on request is asked for, for the log, and whether it is reported to the user (a restart that is no failure of anything the user asked for is not). */
export interface RestartWhy {
  reason: string;
  report: boolean;
}

/** The reason of a restart asked for without one (read only: it is kept as given, never changed). */
const REQUESTED_RESTART: Readonly<RestartWhy> = { reason: 'requested', report: true };

/**
 * The Windows helper as the worker sees it. `start` spawns it and waits for `hello`; `request` sends a command; `stop` is the
 * last step of the worker's shutdown. A helper that dies is left down (the default: it holds the worker's job, and its death ends
 * the worker), or, with `restart: 'once-a-minute'`, started again with `onReady` run again; a second death within the same minute
 * leaves it down.
 */
export class WinHelper {
  private session: Session | undefined;
  private commands = new Set<string>();
  private state: State = 'down';
  private restarting: Promise<void> | undefined;
  private lastRestartAt: number | undefined;
  private stopping: Promise<void> | undefined;
  /** The session a restart on request has killed: its death is restarted whatever the minute rule says, and does not count toward it. */
  private requested: Session | undefined;
  /** Why the restart on request was asked for, and whether the user is told: read when the new helper is up. */
  private requestedWhy: RestartWhy | undefined;
  private readonly deps: WinHelperDeps;
  private readonly now: () => number;
  private readonly timer: (fn: () => void, ms: number) => () => void;
  /** The helper's own version string, from `hello`. */
  version = '';

  private constructor(deps: WinHelperDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => performance.now());
    this.timer = deps.timer ?? defaultTimer;
  }

  /** Spawns the helper, waits for `hello` and runs `onReady`; rejects (the process ended) when any of that fails. */
  static async start(deps: WinHelperDeps): Promise<WinHelper> {
    const helper = new WinHelper(deps);
    await helper.launch();
    return helper;
  }

  /** Whether the running helper lists this command in its `hello`. */
  has(cmd: string): boolean {
    return this.state === 'up' && this.commands.has(cmd);
  }

  async request<T>(cmd: string, args: object = {}, opts: RequestOptions = {}): Promise<T> {
    if (this.restarting) await this.restarting;
    const session = this.session;
    if (this.state !== 'up' || !session) throw new HelperError('HELPER_UNAVAILABLE', 'The Windows helper is not running');
    return session.request<T>(cmd, args, opts);
  }

  /**
   * Restarts the helper on request (Task 205: a camera copy of it is wedged and does not answer its cancel, so every later copy would be refused as busy).
   * Only a helper that may be restarted (`restart: 'once-a-minute'`: the device helper; the one that holds the worker's job has no rule and is never
   * touched), only while it is up, and never while a `volume.eject` is in flight on it (an eject must finish or fail on its own; the helper knows, it
   * keeps what it was asked and has not been answered). The running process is ended, a new one is started as after a crash, but without the minute rule
   * (a restart that was asked for is not a crash loop) and without using it up. Resolves with whether the helper is up again.
   */
  async restart(why: RestartWhy = REQUESTED_RESTART): Promise<boolean> {
    const session = this.session;
    if (this.deps.restart !== 'once-a-minute' || this.stopping !== undefined || this.state !== 'up' || session === undefined) return false;
    if (session.ejectMayBeRunning()) return false;
    this.requested = session;
    this.requestedWhy = why;
    if (!(await this.ended(session))) {
      // The old process does not go: no second helper is started beside a live one that may hold the device. The restart failed, said once; what the helper
      // provides is an outage until the process ends at last, when it is started again as after a crash (the minute rule applies then).
      this.requested = undefined;
      this.requestedWhy = undefined;
      this.state = 'down';
      this.report(`The Windows helper stopped and could not be restarted (the old process did not end within ${RESTART_KILL_WAIT_MS / 1000} s): what it provides is not available.`);
      return false;
    }
    if (this.restarting) await this.restarting;
    return this.state === 'up';
  }

  /** Tells the process to end and waits for it to go, at most `RESTART_KILL_WAIT_MS` on the injected timer: whether it went. */
  private async ended(session: Session): Promise<boolean> {
    let stopWaiting = (): void => undefined;
    const gone = await Promise.race([
      session.kill().then(() => true),
      new Promise<boolean>((resolve) => {
        stopWaiting = this.timer(() => resolve(false), RESTART_KILL_WAIT_MS);
      }),
    ]);
    stopWaiting();
    return gone;
  }

  /** Whether an eject may still be running in the helper (see `EJECT_WORST_CASE_MS`): a restart is refused while it may. */
  ejectMayBeRunning(): boolean {
    return this.session?.ejectMayBeRunning() ?? false;
  }

  /**
   * The end of the worker's shutdown: the helper is told to release the job (`job.release` ends nothing: it clears the kill-on-close flag, so
   * the processes adopted into the job outlive the helper), then its stdin closes and it exits. Idempotent. Never restarts the helper.
   */
  stop(): Promise<void> {
    this.stopping ??= this.stopNow();
    return this.stopping;
  }

  private async stopNow(): Promise<void> {
    if (this.restarting) await this.restarting;
    const session = this.session;
    this.session = undefined;
    const release = this.state === 'up' && this.commands.has('job.release');
    this.state = 'stopped';
    if (!session) return;
    if (release) {
      try {
        await session.request('job.release', {}, { timeoutMs: RELEASE_TIMEOUT_MS });
      } catch (e) {
        this.deps.log(`win-helper: job.release failed (${messageOf(e)}): the worker will be ended when the helper exits`);
      }
    }
    await session.finish(this.deps.stopTimeoutMs ?? STOP_TIMEOUT_MS);
  }

  private async launch(): Promise<void> {
    const session = new Session(this.deps.spawn(this.deps.path), this.deps.log, this.timer, this.now);
    try {
      const hello = await session.request<{ version?: unknown; commands?: unknown }>('hello', {}, { timeoutMs: this.deps.startTimeoutMs ?? START_TIMEOUT_MS });
      this.commands = new Set(Array.isArray(hello.commands) ? hello.commands.filter((c): c is string => typeof c === 'string') : []);
      this.version = typeof hello.version === 'string' ? hello.version : '';
      await this.deps.onReady?.((cmd, args = {}, opts = {}) => session.request(cmd, args, opts));
    } catch (e) {
      session.discard();
      throw e;
    }
    session.onClosed = () => this.died(session);
    if (session.closed) throw new HelperError('HELPER_DIED', 'The Windows helper stopped while it was starting');
    this.session = session;
    this.state = 'up';
  }

  /** The current helper has gone without `stop()`: with the `once-a-minute` rule restart it, unless it was restarted a minute ago or less. */
  private died(session: Session): void {
    if (session !== this.session || this.stopping) return;
    this.session = undefined;
    if (this.deps.restart !== 'once-a-minute') {
      this.state = 'down';
      this.deps.log('The Windows helper stopped and was not restarted');
      return;
    }
    const asked = this.requested === session;
    const why = asked ? this.requestedWhy : undefined;
    if (asked) {
      this.requested = undefined;
      this.requestedWhy = undefined;
    }
    const at = this.now();
    if (!asked && this.lastRestartAt !== undefined && at - this.lastRestartAt < RESTART_WINDOW_MS) {
      this.state = 'down';
      this.report('The Windows helper stopped again within a minute and was not restarted: what it provides is not available.');
      return;
    }
    if (!asked) this.lastRestartAt = at;
    this.state = 'restarting';
    this.restarting = this.relaunch(why).finally(() => {
      this.restarting = undefined;
    });
  }

  private async relaunch(why: RestartWhy | undefined): Promise<void> {
    try {
      await this.launch();
      if (why === undefined) this.report('The Windows helper stopped and was restarted.');
      else if (why.report) this.report(`The Windows helper was restarted (${why.reason}).`);
      else this.deps.log(`The Windows helper was restarted (${why.reason}).`);
    } catch (e) {
      this.state = 'down';
      this.report(`The Windows helper stopped and could not be restarted (${messageOf(e)}): what it provides is not available.`);
    }
  }

  private report(message: string): void {
    this.deps.log(message);
    this.deps.report?.(message);
  }
}

/** What a worker without a working helper loses, said in the one `system.error` it raises. */
const WITHOUT_HELPER = 'tools may be left running after a crash, and card readers and USB cameras are not listed';

export interface OwnHelperDeps {
  /** The absolute path of aim-helper.exe. */
  file: string;
  /** Default `spawnHelper`. */
  spawn?: (file: string) => HelperChild;
  log: (line: string) => void;
  /** The one `system.error` for a helper that is missing, fails to start, or later stops. */
  report: (message: string) => void;
  /** The process to put in the job; default this one. */
  pid?: number;
  exists?: (file: string) => boolean;
}

/**
 * The worker's helper: starts aim-helper.exe and puts this process in its kill-on-close job before the worker spawns anything
 * else (design 5.4). A missing, relative or failing helper is one `system.error` and the worker goes on without job protection:
 * the result is undefined then. The helper is never restarted: its death ends the worker with it.
 */
export async function startOwnHelper(deps: OwnHelperDeps): Promise<WinHelper | undefined> {
  const say = (message: string): void => {
    deps.log(message);
    deps.report(message);
  };
  // A relative path would be looked up against the current folder or the PATH; the helper is only ever started from a computed absolute path.
  if (!path.isAbsolute(deps.file)) {
    say(`AIM_HELPER_PATH must be an absolute path, not "${deps.file}": the Windows helper was not started; ${WITHOUT_HELPER}`);
    return undefined;
  }
  if (!(deps.exists ?? existsSync)(deps.file)) {
    say(`The Windows helper is missing: ${WITHOUT_HELPER}`);
    return undefined;
  }
  try {
    return await WinHelper.start({
      path: deps.file,
      spawn: deps.spawn ?? spawnHelper,
      log: deps.log,
      report: deps.report,
      onReady: async (send) => {
        await send('job.adopt', { pid: deps.pid ?? process.pid });
      },
    });
  } catch (e) {
    say(`The Windows helper could not be started (${messageOf(e).replace(/^The Windows helper /, '')}): ${WITHOUT_HELPER}`);
    return undefined;
  }
}

export interface DeviceHelperDeps {
  /** The absolute path of aim-helper.exe: the path the job helper has just been started from. */
  file: string;
  /** Default `spawnHelper`. */
  spawn?: (file: string) => HelperChild;
  log: (line: string) => void;
  /** Said once per event that matters (a start that failed, a restart, a helper that stays down); the worker sends it as a `system.error`. */
  report: (message: string) => void;
}

/**
 * The second helper (ruling R1076): a job-less instance of the same exe for the device commands (`volume.info`, `volume.eject`, later
 * `wpd.*`), started with `restart: 'once-a-minute'` and no `job.adopt`, so a crash in device code ends nothing but the card readers.
 * Undefined when it cannot start (one report): the worker goes on without card readers.
 */
export async function startDeviceHelper(deps: DeviceHelperDeps): Promise<WinHelper | undefined> {
  try {
    return await WinHelper.start({
      path: deps.file,
      spawn: deps.spawn ?? spawnHelper,
      log: deps.log,
      report: deps.report,
      restart: 'once-a-minute',
    });
  } catch (e) {
    const message = `The Windows helper for card readers and USB cameras could not be started (${messageOf(e).replace(/^The Windows helper /, '')}): card readers and USB cameras are not listed`;
    deps.log(message);
    deps.report(message);
    return undefined;
  }
}
