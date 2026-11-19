// The shell's state machine (design 6.2): it owns the single-instance lock, AIM's server and the window, and decides when each starts and ends.
// Plain logic: Electron's lock, quit and window, the files, the ports, the server and the clock all come in as parameters, so every path
// is tested on fakes, and nothing here loads Electron.
//
// The rules it keeps, from the design:
//   - a second launch shows the first window and starts nothing;
//   - the window stays and says AIM is stopping until the supervisor has exited, and only then does the app quit;
//   - the app never exits while its server lives, and never ends the server any other way than the supervisor's own stop;
//   - a start that does not come up shows why and the log's last lines, and a server nobody owns is stopped.
import { choosePorts } from './ports.ts';
import type { DesktopPaths, DesktopPlatform } from './paths.ts';
import { serverEnv } from './server.ts';
import type { ServerDeps, ServerHandle } from './server.ts';
import type { DesktopSettings } from './settings.ts';
import { FAILED_HEADING, STARTING_DETAIL, STARTING_HEADING, STOPPING_DETAIL, STOPPING_HEADING, UNEXPECTED_EXIT_HEADING, failureText, unexpectedExitText } from './texts.ts';

/**
 * Where the shell is. `idle`: not started (or a second launch, which never leaves it). `starting`: the window shows the starting page
 * and the server is coming up. `running`: the app is loaded. `stopping`: the window says AIM is stopping and the supervisor has not
 * exited yet. `failed`: the failed page is shown (the server may still be ending). `ended`: the app was told to quit.
 */
export type ShellState = 'idle' | 'starting' | 'running' | 'stopping' | 'failed' | 'ended';

/** What the window's close and the system's end of the session ask of the shell. */
export interface WindowHandlers {
  /** The window is about to close: true lets it, false keeps it (and the shell stops AIM). */
  mayClose: () => boolean;
  /** The system is shutting down or signing out. */
  sessionEnding: () => void;
}

/** The shell's window as the state machine uses it (`window.ts` makes the real one over a `BrowserWindow`). */
export interface ShellWindow {
  /** A page with a heading and a line: starting, stopping. */
  showStatus: (heading: string, detail: string) => void;
  /** The failed page: why, and the last lines of the log. Both are shown as text. */
  showFailure: (failure: { heading: string; reason: string; log: string[] }) => void;
  /** Makes the window ready for the app at `origin`: the secret on its requests, its navigation, its permissions and the bridge. Before `loadApp`. */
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
  createWindow: (handlers: WindowHandlers) => ShellWindow;
  readSettings: () => Promise<DesktopSettings>;
  writeSettings: (settings: DesktopSettings) => Promise<void>;
  /** Whether a port is free on every address the check looks at (`free-port.ts`). */
  isPortFree: (port: number) => Promise<boolean>;
  newSecret: () => string;
  /** The last lines of the log; none when it cannot be read. */
  readLog: () => Promise<string[]>;
  startServer: (deps: ServerDeps) => ServerHandle;
  spawn: ServerDeps['spawn'];
  fetch: ServerDeps['fetch'];
  clock: ServerDeps['clock'];
}

export interface Shell {
  /** The whole start: the lock, the window, the ports, the server, the app. Resolves when the start has ended in `running` or `failed`, or the stop was asked for. */
  start: () => Promise<void>;
  /** Another launch found the lock taken: show this window. */
  secondInstance: () => void;
  /** Asks AIM to stop in order and quits the app when the supervisor has exited. Asking again, or after the end, does nothing more. */
  requestStop: () => void;
  /** Electron's `before-quit`: true when no server lives. Otherwise asks the stop and says false; the quit comes by itself at the exit. */
  mayQuit: () => boolean;
  /** Electron's `window-all-closed`: the app quits when no server lives, else the stop is asked for. */
  windowsClosed: () => void;
  state: () => ShellState;
}

export function createShell(deps: ShellDeps): Shell {
  let state: ShellState = 'idle';
  let window: ShellWindow | undefined;
  let handle: ServerHandle | undefined;
  /** The supervisor has been started and has not exited. */
  let alive = false;
  /** The supervisor has been asked to stop (`handle.stop()` is called once). */
  let stopAsked = false;

  /** AIM is mid-way: a server lives, or the start is still on its way to making one and a stop must reach it. */
  const busy = (): boolean => alive || (handle === undefined && (state === 'starting' || state === 'stopping'));

  /** Tells the app to quit, once. `app.quit()` fires the close and `before-quit` again; by then nothing is busy, so both let it go. */
  function finish(): void {
    if (state === 'ended') return;
    state = 'ended';
    deps.quit();
  }

  function requestStop(): void {
    if (state === 'ended' || state === 'idle') return;
    if (!busy()) {
      finish();
      return;
    }
    if (state !== 'stopping') {
      state = 'stopping';
      window?.showStatus(STOPPING_HEADING, STOPPING_DETAIL);
    }
    // The supervisor stops AIM in order and exits; its exit is what quits the app (`onExited`). Nothing here ends it any other way.
    if (handle !== undefined && alive && !stopAsked) {
      stopAsked = true;
      void handle.stop();
    }
  }

  /** The supervisor has exited, with `code`. */
  function onExited(code: number): void {
    alive = false;
    if (state === 'stopping') {
      finish();
    } else if (state === 'running') {
      state = 'failed';
      void showFailure(UNEXPECTED_EXIT_HEADING, unexpectedExitText(code));
    }
  }

  /** Shows the failed page with the log's last lines, unless a stop or a close has moved on while the log was read. */
  async function showFailure(heading: string, reason: string): Promise<void> {
    const log = await deps.readLog();
    if (state === 'failed') window?.showFailure({ heading, reason, log });
  }

  async function launch(): Promise<void> {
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
    const origin = `http://127.0.0.1:${ports.webPort}`;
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
    // The window is made ready for the app before anything is loaded into it: the secret is on its requests from the first one.
    window?.secure(origin, secret);
    await server.ready;
    if (state !== 'starting') return;
    state = 'running';
    window?.loadApp(origin);
  }

  async function failStart(error: unknown): Promise<void> {
    if (state === 'stopping' && handle === undefined) finish();
    if (state !== 'starting') return;
    state = 'failed';
    // A server that is still running after a start that failed (it did not answer in time, or the window could not be made ready for it)
    // is one nobody owns: it is stopped in order, never left running and never ended by force.
    if (handle !== undefined && alive && !stopAsked) {
      stopAsked = true;
      void handle.stop();
    }
    const log = await deps.readLog();
    if (state === 'failed') window?.showFailure({ heading: FAILED_HEADING, reason: failureText(error), log });
  }

  async function start(): Promise<void> {
    if (state !== 'idle') return;
    // A second launch: the first one shows its window (`secondInstance`), and this one starts nothing, reads nothing and writes nothing.
    if (!deps.requestLock()) {
      deps.quit();
      return;
    }
    state = 'starting';
    window = deps.createWindow({ mayClose, sessionEnding: requestStop });
    window.showStatus(STARTING_HEADING, STARTING_DETAIL);
    try {
      await launch();
    } catch (error) {
      await failStart(error);
    }
  }

  function mayClose(): boolean {
    if (!busy()) return true;
    requestStop();
    return false;
  }

  return {
    start,
    secondInstance: () => window?.reveal(),
    requestStop,
    mayQuit: () => {
      if (state === 'ended' || state === 'idle' || !busy()) return true;
      requestStop();
      return false;
    },
    windowsClosed: () => {
      if (state === 'idle') return;
      requestStop();
    },
    state: () => state,
  };
}
