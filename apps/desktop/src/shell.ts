// The shell's state machine (design 6.2): it owns the single-instance lock, AIM's server and the window, and decides when each starts and ends.
// Plain logic: Electron's lock, quit and window, the files, the ports, the server and the clock all come in as parameters, so every path
// is tested on fakes, and nothing here loads Electron.
//
// The rules it keeps, from the design:
//   - a second launch shows the first window and starts nothing (with `--quit` it asks the first to quit instead);
//   - the window stays and says AIM is stopping until the supervisor has exited, and only then does the app quit;
//   - the app never exits while its server lives, and never ends the server any other way than the supervisor's own stop;
//   - a start that does not come up shows why and the log's last lines, and a server nobody owns is stopped;
//   - the web must prove it holds the secret before the secret is attached to any request or its page is loaded (design 6.4);
//   - no path ends with a process that has no window, holds the lock and cannot quit.
import { choosePorts } from './ports.ts';
import type { DesktopPaths, DesktopPlatform } from './paths.ts';
import { ProofError, proofMatches } from './proof.ts';
import type { ProofAnswer } from './proof.ts';
import { isQuitRequest } from './quit-request.ts';
import { ALREADY_RUNNING_EXIT, ServerStartError, serverEnv } from './server.ts';
import type { ServerDeps, ServerHandle } from './server.ts';
import type { DesktopSettings } from './settings.ts';
import { ClearStateError, FAILED_HEADING, STARTING_DETAIL, STARTING_HEADING, STOPPING_DETAIL, STOPPING_HEADING, UNEXPECTED_EXIT_HEADING, failureText, unexpectedExitText } from './texts.ts';

/**
 * Where the shell is. `idle`: not started. `starting`: the window shows the starting page and the server is coming up. `running`: the
 * app is loaded. `stopping`: the window says AIM is stopping and the supervisor has not exited yet. `failed`: the failed page is shown
 * (the server may still be ending). `ended`: the app was told to quit (also a second launch, which never starts anything).
 */
export type ShellState = 'idle' | 'starting' | 'running' | 'stopping' | 'failed' | 'ended';

/** What the window's close and the system's end of the session ask of the shell. */
export interface WindowHandlers {
  /** The window is about to close: true lets it, false keeps it (and the shell stops AIM). */
  mayClose: () => boolean;
  /**
   * The system asks whether the session may end (Windows `query-session-end`, which another program or the user can still cancel). True
   * holds the shut-down back: a server lives, the reasons hold no `critical`, and the orderly stop has been asked, so the app quits (and the
   * system goes on) when the supervisor has exited. Otherwise false: nothing is held back.
   */
  holdSessionEnd: (reasons: readonly string[]) => boolean;
  /** The session has ended (final): the stop is sent if it was not yet. */
  sessionEnded: () => void;
}

/** The shell's window as the state machine uses it (`window.ts` makes the real one over a `BrowserWindow`). */
export interface ShellWindow {
  /** A page with a heading and a line: starting, stopping. */
  showStatus: (heading: string, detail: string) => void;
  /** The failed page: why, and the last lines of the log. Both are shown as text. */
  showFailure: (failure: { heading: string; reason: string; log: string[] }) => void;
  /**
   * Clears what an earlier visit may have left in the window's session that runs code before the page does (service workers, cache
   * storage, the HTTP cache), keeping the page's own state. After the proof, before `secure`; a rejection is a failed start (design 6.4).
   */
  prepare: () => Promise<void>;
  /** Makes the window ready for the app at `origin`: the secret on its requests, its navigation, its permissions and the bridge. After the proof, before `loadApp`. */
  secure: (origin: string, secret: string) => void;
  loadApp: (origin: string) => void;
  /** Brings the window to the front: restores it when minimised, shows it, focuses it. */
  reveal: () => void;
}

export interface ShellDeps {
  platform: DesktopPlatform;
  /** The CPU architecture (`process.arch`). */
  arch: string;
  /** The server folder. */
  aimDir: string;
  paths: DesktopPaths;
  /** The shell's own environment: the server's, plus what the shell sets (`serverEnv`). */
  env: NodeJS.ProcessEnv;
  /** Electron's `app.requestSingleInstanceLock()`. */
  requestLock: () => boolean;
  /** Electron's `app.quit()`. Asked for only when no server lives. */
  quit: () => void;
  /** A native message box, for a failure with no window to show it in (Electron's `dialog.showErrorBox`). */
  showError: (message: string) => void;
  createWindow: (handlers: WindowHandlers) => ShellWindow;
  readSettings: () => Promise<DesktopSettings>;
  writeSettings: (settings: DesktopSettings) => Promise<void>;
  /** Whether a port is free on every address the check looks at (`free-port.ts`). */
  isPortFree: (port: number) => Promise<boolean>;
  newSecret: () => string;
  /** A fresh nonce for the proof (`proof.ts`). */
  newNonce: () => string;
  /** What the web on `port` answers to the proof of `nonce` (`askProof` in `proof.ts`; it never throws). */
  askProof: (port: number, nonce: string) => Promise<ProofAnswer>;
  /** The last lines of the log; none when it cannot be read. */
  readLog: () => Promise<string[]>;
  startServer: (deps: ServerDeps) => ServerHandle;
  spawn: ServerDeps['spawn'];
  fetch: ServerDeps['fetch'];
  clock: ServerDeps['clock'];
}

export interface Shell {
  /** The whole start: the lock, the window, the ports, the server, the proof, the app. Resolves when the start has ended in `running` or `failed`, or the stop was asked for. Never rejects. */
  start: () => Promise<void>;
  /** Another launch found the lock taken (`argv` is its command line): with `--quit` this instance quits the orderly way, else its window is shown. */
  secondInstance: (argv?: readonly string[]) => void;
  /** Asks AIM to stop in order and quits the app when the supervisor has exited. Asking again, or after the end, does nothing more. Before the start it quits at once. */
  requestStop: () => void;
  /** Electron's `before-quit`: true when no server lives. Otherwise asks the stop and says false; the quit comes by itself at the exit. */
  mayQuit: () => boolean;
  /** Electron's `window-all-closed`: the app quits when no server lives, else the stop is asked for. */
  windowsClosed: () => void;
  state: () => ShellState;
}

/** Does `action`, and says nothing when it fails: a window that is already gone has nothing to show. */
function attempt(action: () => void): void {
  try {
    action();
  } catch {
    // Nothing to show it to.
  }
}

export function createShell(deps: ShellDeps): Shell {
  let state: ShellState = 'idle';
  let window: ShellWindow | undefined;
  let handle: ServerHandle | undefined;
  /** The supervisor has been started and has not exited. */
  let alive = false;
  /** The exit code of the supervisor once it has exited. */
  let exitCode = -1;
  /** The supervisor has been asked to stop (`handle.stop()` is called once). */
  let stopAsked = false;

  /** AIM is mid-way: a server lives, or the start is still on its way to making one and a stop must reach it. */
  const busy = (): boolean => alive || (handle === undefined && (state === 'starting' || state === 'stopping'));

  /** Tells the app to quit, once. `app.quit()` fires the close and `before-quit` again; by then nothing is busy, so both let it go. */
  function finish(): void {
    if (state === 'ended') return;
    state = 'ended';
    attempt(() => deps.quit());
  }

  /** Asks the supervisor to stop AIM in order, once. Nothing here ends it any other way. */
  function askStop(): void {
    if (handle === undefined || !alive || stopAsked) return;
    stopAsked = true;
    void handle.stop();
  }

  function requestStop(): void {
    if (state === 'ended') return;
    if (state === 'idle' || !busy()) {
      finish();
      return;
    }
    if (state !== 'stopping') {
      state = 'stopping';
      attempt(() => window?.showStatus(STOPPING_HEADING, STOPPING_DETAIL));
    }
    // The supervisor's exit is what quits the app (`onExited`).
    askStop();
  }

  /** The supervisor has exited, with `code`. */
  function onExited(code: number): void {
    alive = false;
    exitCode = code;
    if (state === 'stopping') {
      finish();
    } else if (state === 'running') {
      state = 'failed';
      void present(UNEXPECTED_EXIT_HEADING, unexpectedExitText(code));
    }
  }

  /** The last lines of the log, none when they cannot be read. */
  async function logLines(): Promise<string[]> {
    try {
      return await deps.readLog();
    } catch {
      return [];
    }
  }

  /**
   * Shows the failed page with the log's last lines, unless a stop or a close has moved on while the log was read. When the page cannot be
   * shown (there is no window, or it is gone) a message box says the reason, and the app quits if no server lives.
   */
  async function present(heading: string, reason: string): Promise<void> {
    const log = await logLines();
    if (state !== 'failed') return;
    try {
      if (window === undefined) throw new Error('there is no window');
      window.showFailure({ heading, reason, log });
    } catch {
      attempt(() => deps.showError(reason));
      if (!busy()) finish();
    }
  }

  async function launch(shown: ShellWindow): Promise<void> {
    const saved = await deps.readSettings();
    const ports = state === 'stopping' ? undefined : await choosePorts(saved, deps.isPortFree);
    if (ports?.changed === true) {
      // The pair is remembered (the web's address is the page's origin). A file that cannot be written does not stop the start.
      await deps.writeSettings({ ...saved, webPort: ports.webPort, workerPort: ports.workerPort }).catch(() => undefined);
    }
    // A stop asked for before the server exists: there is nothing to wait for, so the app quits.
    if (ports === undefined || state === 'stopping') {
      finish();
      return;
    }
    const secret = deps.newSecret();
    const origin = new URL(`http://127.0.0.1:${ports.webPort}`).origin;
    const env = serverEnv({
      platform: deps.platform,
      arch: deps.arch,
      aimDir: deps.aimDir,
      paths: deps.paths,
      webPort: ports.webPort,
      workerPort: ports.workerPort,
      secret,
      env: deps.env,
    });
    const server = deps.startServer({ platform: deps.platform, aimDir: deps.aimDir, env, webPort: ports.webPort, spawn: deps.spawn, fetch: deps.fetch, clock: deps.clock });
    handle = server;
    alive = true;
    void server.exited.then(onExited);
    await server.ready;
    if (state !== 'starting') return;
    // Whatever answers the health route is not yet known to be AIM's web: another program may have taken the port after the free check.
    // The web proves it holds the secret, and only then does anything go into the window (design 6.4).
    if (!(await proveWeb(ports.webPort, secret))) return;
    // The window's session is kept between runs: whatever an earlier visitor of the port left in it that runs code (a service worker, a
    // cached script) is cleared before the page loads, and a clearing that fails is a failed start.
    try {
      await shown.prepare();
    } catch {
      throw new ClearStateError();
    }
    if (state !== 'starting') return;
    if (!alive) throw supervisorEnded();
    shown.secure(origin, secret);
    state = 'running';
    shown.loadApp(origin);
  }

  /** The error of a start whose supervisor has ended on its own: what the failed page says is that, not another program. */
  const supervisorEnded = (): ServerStartError =>
    new ServerStartError(exitCode === ALREADY_RUNNING_EXIT ? 'already-running' : 'exited', 'The supervisor ended while AIM started', exitCode);

  /**
   * Asks the web for its proof; an answer that did not come is asked once more with a fresh nonce (a cold first hit of the route), a wrong
   * one fails at once. True when the proof is right; false when a stop came meanwhile; throws when the web is not proven.
   */
  async function proveWeb(port: number, secret: string): Promise<boolean> {
    let nonce = deps.newNonce();
    let answer = await deps.askProof(port, nonce);
    if (!answer.answered && state === 'starting' && alive) {
      nonce = deps.newNonce();
      answer = await deps.askProof(port, nonce);
    }
    if (state !== 'starting') return false;
    if (answer.answered && proofMatches(secret, nonce, answer.proof)) return true;
    // The supervisor itself may have ended during the proof: that is what is shown, not "another program".
    if (!alive) throw supervisorEnded();
    throw new ProofError(answer.answered ? 'wrong' : 'none');
  }

  async function failStart(error: unknown): Promise<void> {
    if (state === 'stopping' && handle === undefined) finish();
    if (state !== 'starting') return;
    state = 'failed';
    // Every start that fails with the supervisor's end has no server left; a timeout and a proof that failed leave one running, which
    // nobody owns: it is stopped in order, never left running and never ended by force.
    if (error instanceof ServerStartError && error.reason !== 'timeout') alive = false;
    askStop();
    await present(FAILED_HEADING, failureText(error));
  }

  async function start(): Promise<void> {
    if (state !== 'idle') return;
    // A second launch: the first one shows its window (`secondInstance`), and this one starts nothing, reads nothing and writes nothing.
    if (!deps.requestLock()) {
      finish();
      return;
    }
    state = 'starting';
    try {
      window = deps.createWindow({ mayClose, holdSessionEnd, sessionEnded: requestStop });
      window.showStatus(STARTING_HEADING, STARTING_DETAIL);
      await launch(window);
    } catch (error) {
      await failStart(error);
    }
  }

  function mayClose(): boolean {
    if (!busy()) return true;
    requestStop();
    return false;
  }

  function holdSessionEnd(reasons: readonly string[]): boolean {
    if (!busy()) return false;
    requestStop();
    return !reasons.includes('critical');
  }

  return {
    start,
    secondInstance: (argv = []) => {
      if (isQuitRequest(argv)) requestStop();
      else attempt(() => window?.reveal());
    },
    requestStop,
    mayQuit: () => {
      if (state === 'ended' || !busy()) return true;
      requestStop();
      return false;
    },
    windowsClosed: () => {
      if (state !== 'idle') requestStop();
    },
    state: () => state,
  };
}
