// AIM's server as the shell sees it: the environment the shell gives it, and its life as a child process. Plain logic:
// the process, the web request and the clock come in as parameters, so the tests run it on fakes, and nothing here loads Electron.
import { pathOf } from './paths.ts';
import type { DesktopPaths, DesktopPlatform } from './paths.ts';
import { createStatusReader } from './status-lines.ts';
import type { StatusLine } from './status-lines.ts';

/** The exit code of a supervisor that finds another AIM on the same config folder (`ALREADY_RUNNING_EXIT`, apps/worker/src/config-dir.ts). */
export const ALREADY_RUNNING_EXIT = 3;

/** The exit code of a supervisor whose web ended under it (`WEB_ENDED_EXIT` in scripts/start.mjs; `shell-network.test.ts` compares the two): AIM was ended with it. */
export const WEB_ENDED_EXIT = 70;

/** How long after the start the shell waits for the web's health route to answer: a first start migrates the database and starts Next. */
export const READY_TIMEOUT_MS = 180_000;

/**
 * The supervisor's own bound on a stop under the parent link: its kill delay (38 s, `AIM_START_KILL_AFTER_MS`, which the shell never changes: `serverEnv` drops the variable) plus
 * `STOP_BOUND_MARGIN_MS` (5 s) of scripts/start.mjs, counted from the supervisor's last sign of life: the stop, or its last `finishing` line. A supervisor that has not ended
 * within it is blocked, and one that is finishing a file is not: it says so about once a second. `server.test.ts` pins the number to the script.
 */
export const SUPERVISOR_STOP_BOUND_MS = 43_000;

/** What the shell allows its supervisor beyond its own bound before it ends it by its handle: the bound runs on the supervisor's own event loop, and this is the time to end after it. */
export const STOP_WAIT_MARGIN_MS = 7000;

/** How long `stop()` waits for the supervisor's exit after its last sign of life: its own bound and the margin (50 s), below the 90 s that `AIM.exe --quit` waits for an AIM that is not finishing a file (quit-request.ts). */
export const STOP_WAIT_MS = SUPERVISOR_STOP_BOUND_MS + STOP_WAIT_MARGIN_MS;

/** The pause between two asks of the health route. */
export const POLL_MS = 500;

/** How long one ask of the health route may take before it is cut and asked again: a listener that accepts and stalls must not use up the whole start. */
export const REQUEST_TIMEOUT_MS = 10_000;

/** The variables whose folders and paths are the shell's default: a non-empty value already in the shell's environment wins. */
const OVERRIDABLE = ['AIM_CONFIG_DIR', 'AIM_IMPORT_ROOT', 'AIM_LOG_FILE', 'AIM_BUNDLED_TOOLS_DIR', 'AIM_HELPER_PATH'] as const;

/**
 * The config folder the worker keeps `aim.lock` in: the shell's own `AIM_CONFIG_DIR` when it is not blank (`serverEnv` lets it win), else the plan's. Every reader of the
 * lock the shell wires (the wait for the worker, the wait for a previous run, `--quit`, the port module) reads THIS folder, never the plan's alone.
 */
export function effectiveConfigDir(env: NodeJS.ProcessEnv, defaultDir: string): string {
  return named(env, 'AIM_CONFIG_DIR') ?? defaultDir;
}

/**
 * The file the shell's own `AIM_LOG_FILE` names when it is not blank (`serverEnv` lets it win), else the plan's: the file the failed page reads the last lines of and the tray's log
 * folder is the folder of, which must be the file the server really writes.
 */
export function effectiveLogFile(env: NodeJS.ProcessEnv, defaultFile: string): string {
  return named(env, 'AIM_LOG_FILE') ?? defaultFile;
}

/** What names a place whatever the current folder is, by system: on Windows a drive and a slash, or a server name; on Linux a path that starts with exactly one slash. */
const FULL_PATH: Readonly<Record<DesktopPlatform, RegExp>> = { win32: /^(?:[A-Za-z]:[\\/]|[\\/]{2})/, linux: /^\/(?!\/)/ };

/**
 * Whether `value` names a place whatever the current folder and drive are. Windows: a drive and a slash, or a server name (a double slash, as in `\\server\share`); a path with no drive (a single slash)
 * is rooted on the CURRENT drive only, and `C:x` is relative to the current folder of drive C. Linux: a path that starts with one slash (a double slash is not one: it names no place of this computer's own).
 */
export function isFullPath(value: string, platform: DesktopPlatform): boolean {
  return FULL_PATH[platform].test(value);
}

/**
 * The sentence for the first variable of the five that is set to something that is not a full path, or undefined when there is none. The supervisor's working folder is
 * the install's own (`resources/aim`) and the shell's readers use the shell's: a relative name would be one folder for the worker and another for the shell, and the worker's would be
 * inside the install, where the next install or uninstall removes it. So the launch ends with this sentence instead (`planBoot`), and `serverEnv` never gives a relative one on.
 */
export function overrideProblem(env: NodeJS.ProcessEnv, platform: DesktopPlatform): string | undefined {
  for (const name of OVERRIDABLE) {
    const value = named(env, name);
    if (value !== undefined && !isFullPath(value, platform)) return `${name} must be a full path, and it is "${value}". Set it to the full name of the folder or file, or remove it.`;
  }
  return undefined;
}

/**
 * `env` without the overrides that are not full paths (a copy). A `--quit` launch is not refused for one: it looks for the running AIM at the defaults, which is where an AIM that
 * could start (it would have refused the same variable) keeps its lock, so the installer can still stop it.
 */
export function withoutBadOverrides(env: NodeJS.ProcessEnv, platform: DesktopPlatform): NodeJS.ProcessEnv {
  const kept: NodeJS.ProcessEnv = { ...env };
  for (const name of OVERRIDABLE) {
    const value = named(env, name);
    if (value !== undefined && !isFullPath(value, platform)) delete kept[name];
  }
  return kept;
}

export interface ServerEnvOptions {
  platform: DesktopPlatform;
  /** The CPU architecture of this machine (`process.arch`), which names the folder of bundled tools: `tools/<platform>-<arch>`. */
  arch: string;
  /** The server folder: the build's output with `node/` beside `start.mjs`. */
  aimDir: string;
  paths: Pick<DesktopPaths, 'configDir' | 'importRoot' | 'logFile'>;
  webPort: number;
  workerPort: number;
  /** The window's secret (`newSecret`). */
  secret: string;
  /** The shell's own environment; it is copied, never changed. */
  env: NodeJS.ProcessEnv;
}

/**
 * The variables the supervisor reads as its own test seams (`AIM_START_CMDS` replaces its children's commands, `AIM_START_DOOR_CMD` the door's, ...): they are not
 * for an installation, so none reaches it from the shell's environment. Matched in any case, as Windows names its variables.
 */
const SUPERVISOR_SEAMS = 'AIM_START_';

/** The value of `name` in `env` when it is set and not blank. */
function named(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value.trim() === '' ? undefined : value;
}

/**
 * The environment of the supervisor. The shell's contract with the server is always the shell's: `AIM_DESKTOP=1`, the parent link on
 * standard input, the window's secret, the web's port and loopback address, and the worker's address. The folders and paths are the
 * shell's default and a non-blank value of their own variable in the shell's environment wins, so a run of the packed app can be pointed
 * at another folder. `AIM_HELPER_PATH` is the shell's on Windows, where the helper is; Linux has none. Every other variable passes through unchanged;
 * `AIM_ALLOWED_ROOTS` is not set, because unset means any folder in desktop mode. Every variable whose name begins with
 * `AIM_START_` is dropped (the supervisor's test seams: a value planted in the user's environment must not replace its children's commands). An override that is not a full path is
 * an error (`overrideProblem`).
 */
export function serverEnv(options: ServerEnvOptions): NodeJS.ProcessEnv {
  const { platform } = options;
  const problem = overrideProblem(options.env, platform);
  if (problem !== undefined) throw new Error(problem);
  const p = pathOf(platform);
  const folders = { AIM_CONFIG_DIR: options.paths.configDir, AIM_IMPORT_ROOT: options.paths.importRoot, AIM_LOG_FILE: options.paths.logFile };
  // Windows ships a helper beside the tools; Linux has none. (scripts/installer-agreement.test.mjs reads the Windows tools folder from this source.)
  const defaults: Record<string, string | undefined> =
    platform === 'win32'
      ? { ...folders, AIM_BUNDLED_TOOLS_DIR: p.join(options.aimDir, 'tools', `win32-${options.arch}`), AIM_HELPER_PATH: p.join(options.aimDir, 'helper', 'aim-helper.exe') }
      : { ...folders, AIM_BUNDLED_TOOLS_DIR: p.join(options.aimDir, 'tools', `linux-${options.arch}`) };
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(options.env).filter(([name]) => !name.toUpperCase().startsWith(SUPERVISOR_SEAMS)));
  for (const name of OVERRIDABLE) {
    const value = named(options.env, name) ?? defaults[name];
    if (value !== undefined) env[name] = value;
  }
  return {
    ...env,
    AIM_DESKTOP: '1',
    AIM_PARENT_LINK: 'stdin',
    AIM_DESKTOP_SECRET: options.secret,
    PORT: String(options.webPort),
    HOSTNAME: '127.0.0.1',
    AIM_WORKER_URL: `http://127.0.0.1:${options.workerPort}`,
  };
}

/** Why a start did not end in a server that answers. */
export type StartFailure =
  /** The supervisor found another AIM on the same config folder (exit code 3). */
  | 'already-running'
  /** The supervisor ended before the web answered. */
  | 'exited'
  /** The web did not answer within `READY_TIMEOUT_MS`; the server is still running. */
  | 'timeout'
  /** The program could not be started at all (no such file, no permission). */
  | 'spawn-failed'
  /** The shell asked to stop during the start. */
  | 'stopped';

/** The rejection of `ready`: `reason` for the shell's decision, `message` for the window, `exitCode` when the supervisor ended (-1 for none). */
export class ServerStartError extends Error {
  readonly reason: StartFailure;
  readonly exitCode: number | undefined;

  constructor(reason: StartFailure, message: string, exitCode?: number) {
    super(message);
    this.name = 'ServerStartError';
    this.reason = reason;
    this.exitCode = exitCode;
  }
}

/** What the shell needs of the supervisor's process: Node's `ChildProcess` started with standard input as the only pipe is one. */
export interface ServerChild {
  stdin: {
    write: (chunk: string) => unknown;
    on: (event: 'error', listener: (error: Error) => void) => unknown;
  };
  /** What the supervisor writes: read for as long as it lives, because a pipe nobody reads would one day block the writer. */
  stdout: {
    on(event: 'data', listener: (chunk: string | Uint8Array) => void): unknown;
    on(event: 'error', listener: (error: Error) => void): unknown;
  };
  once: (event: 'exit', listener: (code: number | null) => void) => unknown;
  on: (event: 'error', listener: (error: Error) => void) => unknown;
  /** Ends the supervisor through its handle (Node's `ChildProcess.kill`: never by a pid). */
  kill: (signal?: NodeJS.Signals) => unknown;
}

/** The options the supervisor is started with: the shell's environment, the server folder, a pipe for the parent link and one for its status lines, and no console window. */
export interface SpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Standard input is the parent link, standard output is the supervisor's status lines (`status-lines.ts`), and its other output goes to the log file by itself (`AIM_LOG_FILE`). */
  stdio: ['pipe', 'pipe', 'ignore'];
  windowsHide: true;
  /**
   * True. Node starts a child that is not detached inside a job object that is closed with its parent, so a shell that is killed outright would end the supervisor at
   * once, in the middle of its orderly stop (the app smoke's first real run showed it). A detached supervisor sees its standard input end and stops in order; what ends a
   * supervisor that does not is its own bound (`scripts/start.mjs`).
   */
  detached: true;
}

export type SpawnFn = (file: string, args: string[], options: SpawnOptions) => ServerChild;

export interface ServerDeps {
  platform: DesktopPlatform;
  /** The server folder: AIM's Node (`serverNodePath`) and `start.mjs` are in it. */
  aimDir: string;
  /** The supervisor's environment, from `serverEnv`. */
  env: NodeJS.ProcessEnv;
  /** The web's port, where `/api/health` is asked. */
  webPort: number;
  spawn: SpawnFn;
  /** A web request. The signal ends it when the start is over. */
  fetch: (url: string, init: { signal: AbortSignal }) => Promise<{ status: number }>;
  /**
   * The clock: `sleep` ends after `ms`, or, when `signal` aborts, rejects at once and clears its timer (Node's `timers/promises`
   * `setTimeout` does both).
   */
  clock: { sleep: (ms: number, signal?: AbortSignal) => Promise<void> };
  /** Hears each status line the supervisor writes (`status-lines.ts`), already checked, for the web's own port. A throw is logged, never raised. */
  onStatus?: (status: StatusLine) => void;
  /** Where a line that was dropped (once) and a listener that threw are told. */
  log?: (error: unknown) => void;
  /** A line of the shell's own output (the app's standard error): the supervisor ended by its handle says so here; without it the line goes to `log` as an error. */
  note?: (line: string) => void;
}

export interface ServerHandle {
  /**
   * Resolves when `/api/health` answers 200; rejects with a `ServerStartError` otherwise. Never an unhandled rejection. On `timeout` the
   * server is STILL RUNNING and nothing has ended it: call `stop()`, or show the log and let the user wait.
   */
  ready: Promise<void>;
  /**
   * Asks the supervisor to stop in order, with the line `stop` on its standard input, and resolves with its exit code when it has ended.
   * It waits as long as the supervisor takes (a running import finishes its file, however long that takes): the supervisor ends everything it started in order, by force only after
   * its own kill delay, and ends ITSELF at its own bound, both counted from its last sign of life. If it has not exited after `STOP_WAIT_MS` without one (that bound and a margin: it is
   * blocked), the shell ends it through its handle, once, and says so; the helper's job then ends what is left. A second call, or a call after the end, writes nothing more and gives the same answer.
   */
  stop: () => Promise<number>;
  /**
   * Quit now: the line `stop now` on the supervisor's input, which ends the wait for the file in flight at once. A stop first if none was asked (the line `stop`, then this one), and
   * the bound counts from now; the supervisor's later reports are no sign of life. Asked once, however often it is called; nothing is written once the supervisor has ended.
   */
  quitNow: () => void;
  /** Resolves, never rejects, when the supervisor has ended: its exit code, or -1 when it had none (a signal, or it never started). */
  exited: Promise<number>;
  /**
   * Writes `lan on` or `lan off` to the supervisor, which opens or closes the door. A typed choice: nothing else is ever written by it. Nothing is
   * written once a stop was asked or the supervisor has ended; a write that fails is not an error of the caller.
   */
  lan: (command: 'on' | 'off') => void;
}

/** AIM's own Node in the server folder: `node/node.exe` on Windows, `node/bin/node` on Linux (scripts/tools-manifest.mjs `nodeProgramOf`). */
export function serverNodePath(platform: DesktopPlatform, aimDir: string): string {
  return platform === 'win32' ? pathOf(platform).join(aimDir, 'node', 'node.exe') : pathOf(platform).join(aimDir, 'node', 'bin', 'node');
}

/** The result of one arm of the race that ends the wait for the web. */
type Outcome = { kind: 'up' } | { kind: 'timeout' } | { kind: 'stop' } | { kind: 'exit'; code: number };

/** Does nothing: for a listener or a catch that has nothing to say. */
const ignore = (): void => undefined;

/** The message of anything thrown. */
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Starts AIM's server: AIM's own Node (`serverNodePath`) running `<aimDir>/start.mjs` with `deps.env` (nothing else is started). The supervisor
 * reads the parent link on its standard input: the line `stop` stops AIM in order, and so does this process ending, however it ends.
 * `ready` waits for the web's health route, which is 503 until the database is migrated.
 */
export function startServer(deps: ServerDeps): ServerHandle {
  const p = pathOf(deps.platform);
  const life = new AbortController();
  const exit = Promise.withResolvers<number>();
  const stopAsked = Promise.withResolvers<void>();
  let exitCode: number | undefined;
  let spawnError: Error | undefined;
  let stopRequested = false;
  /** Quit now was asked: the supervisor's reports are no sign of life from then on (the bound counts from that moment). */
  let quitAsked = false;
  /** The supervisor was ended by its handle: once. */
  let endedByHandle = false;
  /** The timer of the bound that is armed now, if any: a sign of life replaces it. */
  let bound: AbortController | undefined;
  // The exit disarms whatever bound is armed then: one reaction, however often the bound is armed again (a sign of life twice a second must not add one each time).
  void exit.promise.then(() => bound?.abort());

  const finish = (code: number): void => {
    if (exitCode !== undefined) return;
    exitCode = code;
    exit.resolve(code);
  };

  let child: ServerChild | undefined;
  try {
    child = deps.spawn(serverNodePath(deps.platform, deps.aimDir), [p.join(deps.aimDir, 'start.mjs')], {
      cwd: deps.aimDir,
      env: deps.env,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      detached: true,
    });
  } catch (error) {
    spawnError = error instanceof Error ? error : new Error(String(error));
    finish(-1);
  }
  if (child !== undefined) {
    // A write to a supervisor that is already gone is an error of the stream, which nobody may leave unheard.
    child.stdin.on('error', ignore);
    // The supervisor's status lines are read from its first byte to its end: the reading is what keeps its pipe from filling.
    const reader = createStatusReader({
      webPort: deps.webPort,
      onStatus: (status) => {
        if (status.type === 'finishing') signOfLife();
        deps.onStatus?.(status);
      },
      log: (message) => deps.log?.(new Error(message)),
    });
    child.stdout.on('data', reader.push);
    child.stdout.on('error', ignore);
    child.once('exit', (code) => finish(code ?? -1));
    child.on('error', (error) => {
      spawnError ??= error;
      finish(-1);
    });
  }

  /** Asks the web's health route until it answers 200 or the start is over. */
  async function pollHealth(): Promise<Outcome> {
    const url = `http://127.0.0.1:${deps.webPort}/api/health`;
    while (!life.signal.aborted) {
      if (await askOnce(url)) return { kind: 'up' }; // NOSONAR S9382: each ask follows the last answer
      if (life.signal.aborted) break;
      await deps.clock.sleep(POLL_MS, life.signal).catch(ignore); // NOSONAR S9382: the pause between two asks
    }
    return { kind: 'stop' };
  }

  /** One ask of the health route, cut after REQUEST_TIMEOUT_MS or when the start is over; true when it answered 200. */
  async function askOnce(url: string): Promise<boolean> {
    const attempt = new AbortController();
    const signal = AbortSignal.any([life.signal, attempt.signal]);
    // The bound is the clock's too, so a test moves it; the request's end cancels it.
    void deps.clock.sleep(REQUEST_TIMEOUT_MS, signal).then(() => attempt.abort(), ignore);
    try {
      return (await deps.fetch(url, { signal })).status === 200;
    } catch {
      // Not listening yet, cut, or the start is over: not an answer.
      return false;
    } finally {
      attempt.abort();
    }
  }

  async function waitReady(): Promise<void> {
    if (exitCode === undefined && spawnError === undefined) {
      // The deadline's sleep is cut by `life` when the start ends, so no timer stays behind.
      const deadline = deps.clock.sleep(READY_TIMEOUT_MS, life.signal).then(
        (): Outcome => ({ kind: 'timeout' }),
        (): Outcome => ({ kind: 'stop' }),
      );
      const outcome = await Promise.race<Outcome>([
        pollHealth(),
        deadline,
        exit.promise.then((code): Outcome => ({ kind: 'exit', code })),
        stopAsked.promise.then((): Outcome => ({ kind: 'stop' })),
      ]).finally(() => life.abort());
      if (outcome.kind === 'up') return;
      throw failureOf(outcome);
    }
    life.abort();
    throw failureOf({ kind: 'exit', code: exitCode ?? -1 });
  }

  /** What a start that did not reach `up` is called, and what the window says about it. */
  function failureOf(outcome: Outcome): ServerStartError {
    if (spawnError !== undefined) return new ServerStartError('spawn-failed', `AIM could not be started: ${messageOf(spawnError)}`, -1);
    if (outcome.kind === 'exit' && outcome.code === ALREADY_RUNNING_EXIT) return new ServerStartError('already-running', 'AIM is already running on this config folder', outcome.code);
    if (stopRequested) return new ServerStartError('stopped', 'AIM was stopped while it started', exitCode);
    if (outcome.kind === 'timeout') return new ServerStartError('timeout', `AIM did not answer within ${READY_TIMEOUT_MS / 1000} s (still running)`);
    if (outcome.kind === 'exit') return new ServerStartError('exited', `AIM stopped while it started (exit code ${outcome.code})`, outcome.code);
    return new ServerStartError('stopped', 'AIM was stopped while it started', exitCode);
  }

  const ready = waitReady();
  // A caller that never looks at `ready` (a quit during the start) must not cause an unhandled rejection; one that does still gets it.
  ready.catch(ignore);

  /**
   * The bound on the wait for a stop: after `STOP_WAIT_MS` without a sign of life a supervisor that is still there is ended through its handle (the `ChildProcess` the shell started: a
   * pid could belong to another process by then). It is armed by the first stop and again by each sign of life, disarmed by the exit, and ends the supervisor once.
   */
  function armStopBound(): void {
    bound?.abort();
    if (exitCode !== undefined || endedByHandle) return;
    const disarm = new AbortController();
    bound = disarm;
    deps.clock.sleep(STOP_WAIT_MS, disarm.signal).then(endByHandle, ignore);
  }

  /** The supervisor said it is finishing the file in flight: while a stop is on, the bound counts from now, unless Quit now was asked (the bound counts from that). */
  function signOfLife(): void {
    if (stopRequested && !quitAsked) armStopBound();
  }

  function endByHandle(): void {
    if (exitCode !== undefined || endedByHandle) return;
    endedByHandle = true;
    const text = `aim: the supervisor had not exited ${STOP_WAIT_MS} ms after its last sign of life (its own bound is ${SUPERVISOR_STOP_BOUND_MS} ms): ending it by its handle`;
    if (deps.note === undefined) deps.log?.(new Error(text));
    else deps.note(text);
    try {
      child?.kill('SIGKILL');
    } catch {
      // It went between the check and the kill: its exit answers below.
    }
  }

  let stopping: Promise<number> | undefined;
  const stop = (): Promise<number> => {
    stopping ??= (async () => {
      if (exitCode === undefined) {
        stopRequested = true;
        stopAsked.resolve();
        try {
          child?.stdin.write('stop\n');
        } catch {
          // The supervisor's input is already closed: it is going, or gone, and its exit answers below.
        }
        armStopBound();
      }
      return await exit.promise;
    })();
    return stopping;
  };

  const quitNow = (): void => {
    if (exitCode !== undefined || quitAsked) return;
    // A stop first if none was asked (the line `stop`), then Quit now: the supervisor takes the second line as a stop too, but the order is the shell's own.
    void stop();
    quitAsked = true;
    try {
      child?.stdin.write('stop now\n');
    } catch {
      // The supervisor's input is already closed: it is going, or gone, and its exit answers.
    }
    armStopBound();
  };

  /** The only two lines the shell writes for the door; a command that is neither is not written. */
  const LAN_LINES: Readonly<Record<'on' | 'off', string>> = { on: 'lan on\n', off: 'lan off\n' };
  const lan = (command: 'on' | 'off'): void => {
    if (exitCode !== undefined || stopRequested || typeof command !== 'string' || !Object.hasOwn(LAN_LINES, command)) return;
    try {
      child?.stdin.write(LAN_LINES[command]);
    } catch {
      // The supervisor's input is already closed: it is going, or gone.
    }
  };

  return { ready, stop, quitNow, exited: exit.promise, lan };
}
