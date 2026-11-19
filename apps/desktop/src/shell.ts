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
//   - no path ends with a process the user cannot reach: a hidden window always has a tray whose menu quits, and a second launch still
//     shows the window (design 6.6);
//   - a start the system's sign-in entry made (`--hidden`) makes the window and does not show it; the tray is the way in, and with no tray the
//     window is shown (design 6.6).
//
// The tray (design 6.6, D103): with one, closing the window while AIM starts or runs HIDES it and AIM goes on; the tray's menu opens the window
// and quits. Without one (the system gave none) every close behaves as it did before the tray: it stops AIM.
import { isHiddenStart } from './autostart.ts';
import type { AutostartControl } from './autostart.ts';
import type { SettingsAccess } from './ipc.ts';
import { createOtherDevices } from './network.ts';
import type { OtherDevicesAccess } from './network.ts';
import type { PageCalls } from './page-calls.ts';
import type { Notice } from './notify.ts';
import { createPageNotices } from './page-notices.ts';
import { choosePorts } from './ports.ts';
import { pathOf } from './paths.ts';
import type { DesktopPaths, DesktopPlatform } from './paths.ts';
import { ProofError, proofMatches } from './proof.ts';
import type { ProofAnswer } from './proof.ts';
import { isQuitRequest } from './quit-request.ts';
import { ALREADY_RUNNING_EXIT, ServerStartError, WEB_ENDED_EXIT, serverEnv } from './server.ts';
import type { ServerDeps, ServerHandle } from './server.ts';
import { DEFAULT_SETTINGS } from './settings.ts';
import { createSettingsStore } from './settings-store.ts';
import type { DesktopSettings } from './settings.ts';
import type { StatusLine } from './status-lines.ts';
import {
  ClearStateError,
  FAILED_HEADING,
  STARTING_DETAIL,
  STARTING_HEADING,
  STOPPING_DETAIL,
  STOPPING_HEADING,
  TRAY_HINT_BODY,
  TRAY_HINT_TITLE,
  TRAY_STATUS_IDLE,
  TRAY_STATUS_STARTING,
  TRAY_STATUS_STOPPING,
  STOPPING_UNASKED_DETAIL,
  UNEXPECTED_EXIT_HEADING,
  WEB_ENDED_TEXT,
  failureText,
  unexpectedExitText,
} from './texts.ts';
import type { TrayActions, TrayHandle, TraySwitch, TrayView } from './tray.ts';

/** Where Settings shows the switch for other devices (Task 228 gives that section this id): the tray's "Other devices…" opens the app here. */
export const OTHER_DEVICES_PATH = '/settings#other-devices';

/** A stop, and the app's quit, wait this long for an off that is being written again, no longer (design 6.7): a disk that never answers must not keep AIM from stopping. */
export const OFF_WRITE_WAIT_MS = 2000;

/** The question for other devices is refused for this long after a reveal that a page call caused (design 6.7), so a page cannot show the window and ask at once. */
export const PAGE_REVEAL_REFUSAL_MS = 5000;

/** The window opens for a card at most once in this long (design 6.6): a card, or a page that says so in a loop, cannot hold it in front. */
export const OPEN_ON_CARD_GAP_MS = 5000;

/** The most characters of the activity text the menu shows; more is cut and ends in an ellipsis. */
export const MAX_ACTIVITY_CHARS = 80;

/**
 * The text the page gave as what AIM is doing, made fit for one menu line: only a string counts, every run of white space and control
 * characters (a line break among them) becomes one space, the ends are trimmed, and a text over `MAX_ACTIVITY_CHARS` characters is cut and
 * ends in an ellipsis. It stays text: nothing in it is read as markup. An empty result means idle.
 */
export function activityText(text: unknown): string {
  if (typeof text !== 'string') return '';
  // Only the start of a very long text is looked at.
  const line = text.slice(0, 4 * MAX_ACTIVITY_CHARS).replaceAll(/[\p{Cc}\s]+/gu, ' ').trim();
  const characters = [...line];
  return characters.length > MAX_ACTIVITY_CHARS ? `${characters.slice(0, MAX_ACTIVITY_CHARS - 1).join('').trimEnd()}…` : line;
}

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
  /** The four calls by which the window's page tells the shell what is going on (design 6.6); the window's handlers pass them on. */
  page: PageCalls;
  /** The two calls of the switch for other devices (design 6.7); the window's handlers pass them on. */
  otherDevices: OtherDevicesAccess;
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
  /** Loads the app at `origin`, at `path` (of that origin only) when one is given, else at its root. */
  loadApp: (origin: string, path?: string) => void;
  /** Brings the window to the front: restores it when minimised, shows it, focuses it. */
  reveal: () => void;
  /** Hides the window; the page in it keeps running. */
  hide: () => void;
  /** The native question Quit asks while an import runs, on this window: true when the user chose Quit AIM. A dialog that fails rejects. */
  askToQuit: () => Promise<boolean>;
  /** The native question "Let other devices open AIM?" (design 6.7), on this window: true when the user chose Allow. A dialog that fails rejects. */
  askOtherDevices: () => Promise<boolean>;
  /**
   * The web is no longer trusted (design 6.7): from this call on the window attaches the secret to nothing, cancels every request to the app's origin, never loads the
   * app again and refuses every call of the bridge. Synchronous, and there is no way back in this run.
   */
  distrust: () => void;
  /** Whether the user can see the page now: the window is shown, not minimised, and focused. */
  inFront: () => boolean;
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
  /**
   * `settings` is the settings file as the window's page reads and changes it: the shell sees every change, so the tray's check marks follow.
   * `options.hidden`: the window is made and not shown (a start with `--hidden`; the shell shows it when there is no tray).
   */
  createWindow: (handlers: WindowHandlers, settings: SettingsAccess, options: { hidden: boolean }) => ShellWindow;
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
  /** Where something that failed without stopping the shell is reported (the main process's log). */
  log: (error: unknown) => void;
  /** This computer's name (`os.hostname()`): the address "Other devices" shows beside the numbers (design 6.7). */
  hostName: () => string;
  /** A clock in milliseconds that cannot go backwards (`performance.now()`): the switch's refusals after a Keep off are measured on it, never on the wall clock. */
  monotonic: () => number;
  /** Electron's `shell.openPath`: opens a folder in the file manager; resolves with an error text, empty when it worked. */
  openPath: (folder: string) => Promise<string>;
  /** Makes the tray (design 6.6) from what its menu shows and does; throws when the system gives none. Absent: there is no tray. */
  createTray?: (control: { view: () => TrayView; actions: TrayActions }) => TrayHandle;
  /** Shows a notice (`notify.ts`); `tray` is where Windows' balloon goes; `onClick` runs when the user clicks it. */
  notify?: (notice: Notice, tray?: TrayHandle, onClick?: () => void) => void;
  /** The clock, in milliseconds, that the page's notifications are rate-limited by. Default: `Date.now`. */
  now?: () => number;
  /** This launch is the start entry's (`--hidden`, `isHiddenStart`): the window is made and not shown. Absent: it is shown. */
  startHidden?: boolean;
  /** The system's start entry (`autostart.ts`): read once at each start, and made to follow every change of `startAtSignIn`. Absent: the switch is only stored. */
  autostart?: AutostartControl;
  /**
   * Called after every write of the settings that worked (the tray's menu, the page, the hint, the ports a start chooses), with the document
   * written and the one remembered before it (none before the first read). It may return a promise. A throw or a rejection is logged
   * (`log`) and the write stands; a change it makes itself (`store.update`) queues behind the one that called it.
   */
  settingsSaved?: (next: DesktopSettings, previous: DesktopSettings | undefined) => void | Promise<void>;
}

export interface Shell {
  /** The whole start: the lock, the window, the ports, the server, the proof, the app. Resolves when the start has ended in `running` or `failed`, or the stop was asked for. Never rejects. */
  start: () => Promise<void>;
  /**
   * Another launch found the lock taken (`argv` is its command line): with `--quit` this instance quits the orderly way; with `--hidden` (the sign-in
   * entry firing for an AIM that is already up) nothing is shown and nothing changes; any other shows the window.
   */
  secondInstance: (argv?: readonly string[]) => void;
  /** Asks AIM to stop in order and quits the app when the supervisor has exited. Asking again, or after the end, does nothing more. Before the start it quits at once. */
  requestStop: () => void;
  /** Electron's `before-quit`: true when no server lives. Otherwise asks the stop and says false; the quit comes by itself at the exit. */
  mayQuit: () => boolean;
  /** Electron's `window-all-closed`: the app quits when no server lives, else the stop is asked for. */
  windowsClosed: () => void;
  state: () => ShellState;
  /** Shows the window again (the tray's Open AIM, a second launch): restored, shown, focused. */
  reveal: () => void;
  /** Shows the window and, when the app is loaded, opens it at `path` of the app's own origin; in any other state it only shows the window. */
  openApp: (path: string) => void;
  /** Whether the window was hidden by a close and not shown since. */
  windowHidden: () => boolean;
  /** What the page says AIM is doing (the page's `setActivity`): the tray's second line. Empty means idle; only a running AIM takes it. */
  setActivity: (text: string) => void;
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
  /** What the start entry was last made, or found, to be: a change of the switch acts only when it differs from this. */
  let entryIs: boolean | undefined;
  /** How many changes of the switch have been saved: a refused change is stored back only when no later one has been asked, which has its own step. */
  let switchChanges = 0;
  /** The end of the steps asked of the start entry so far (never rejects): the system's entry is changed one step at a time. */
  let entrySteps: Promise<unknown> = Promise.resolve();
  /** The tray, when the system gave one. */
  let tray: TrayHandle | undefined;
  /** The window was hidden by a close and has not been shown since. */
  let hidden = false;
  /** How many times the window has been shown: a question that was asked on a hidden window puts it back only if nothing showed it meanwhile. */
  let revealCount = 0;
  /** What the page last said AIM is doing; kept only while the state is `running`. */
  let activity = '';
  /** The heading the failed page has, which is also the tray's status line in `failed`. */
  let failedHeading = FAILED_HEADING;
  /** When a page call last made the window come forward, on the clock that cannot go backwards (design 6.7): the question for other devices waits `PAGE_REVEAL_REFUSAL_MS` after it. */
  let pageRevealedAt: number | undefined;
  /** The app's origin, once the window may load it; none again once the web is no longer trusted. */
  let appOrigin: string | undefined;
  /** The web's port and the environment the supervisor was given, once the start has chosen them: what the switch for other devices checks the login against (design 6.7). */
  let webPort: number | undefined;
  let serverEnvironment: NodeJS.ProcessEnv | undefined;
  /** The web is no longer trusted (design 6.7): the window was told, once, and there is no way back in this run. */
  let distrusted = false;
  /** The quit question is open: a second Quit asks nothing more. */
  let asking = false;
  /** The first-hide hint has been decided for this run (shown, or the file says it was shown before), or is being decided. */
  let hintDecided = false;
  /** A question that could not be shown was answered with Cancel: the next Quit of the run asks nothing, so a person can always quit. */
  let quitUnasked = false;

  /** The one chain every change of the settings file goes through, the page's among them; it remembers the document for the menu's check marks (`settings-store.ts`). */
  const store = createSettingsStore({
    read: deps.readSettings,
    write: deps.writeSettings,
    adopted: (next, previous) => {
      if (previous?.startAtSignIn !== next.startAtSignIn || previous.openOnCard !== next.openOnCard) refreshTray();
    },
    saved: (next, previous) => {
      followSwitch(next, previous);
      // An off that could not be written is written again with every change that works (design 6.7).
      devices.saved(next.otherDevices);
      return deps.settingsSaved?.(next, previous);
    },
    log: deps.log,
  });

  /** The switch "Let other devices open AIM" (design 6.7): the decisions are `network.ts`'s; this is what it is given. */
  const devices = createOtherDevices({
    running: () => state === 'running' && !distrusted,
    port: () => webPort,
    env: () => serverEnvironment,
    hostName: deps.hostName,
    remembered: () => store.current()?.otherDevices === true,
    remember: async (on) => {
      await store.update({ otherDevices: on });
    },
    lan: (command) => handle?.lan(command),
    ask: askOnWindow,
    shown: () => !hidden && !pageRevealRecent(),
    now: deps.monotonic,
    sleep: (ms, signal) => deps.clock.sleep(ms, signal),
    log: deps.log,
  });

  /** What the window's handlers ask of the switch: the state, and the change. */
  const otherDevices: OtherDevicesAccess = { get: () => Promise.resolve(devices.state()), set: (on) => devices.set(on) };

  /** Runs `step` after every step asked of the start entry before it; whatever it does wrong is logged. */
  function inEntryOrder(step: () => Promise<void>): Promise<void> {
    const run = entrySteps.then(step).catch((error: unknown) => deps.log(error));
    entrySteps = run;
    return run;
  }

  /**
   * The start's read of the system's start entry (design 6.6): the real state wins, so the setting is made to say what the entry is (an entry
   * removed by hand reads as off). A state that cannot be read changes nothing and is logged.
   */
  function reconcileAutostart(read: DesktopSettings): Promise<void> {
    const control = deps.autostart;
    if (control === undefined) return Promise.resolve();
    return inEntryOrder(async () => {
      let real: boolean | undefined;
      try {
        real = await control.sync();
      } catch (error) {
        deps.log(error);
        return;
      }
      if (real === undefined) return;
      entryIs = real;
      // A switch changed since the file was read is the user's later word: the change below follows it, and is not undone here.
      if (real !== read.startAtSignIn && (store.current()?.startAtSignIn ?? read.startAtSignIn) === read.startAtSignIn) {
        await store.update({ startAtSignIn: real });
      }
    });
  }

  /**
   * A write of the settings worked: when `startAtSignIn` changed, the system's start entry follows. When it cannot (the system refuses), the
   * failure is logged and the setting is stored back as what is real, so neither the menu nor the page shows a switch that is not true; that
   * write finds the entry already as it says and asks nothing more of it, so it cannot loop.
   */
  function followSwitch(next: DesktopSettings, previous: DesktopSettings | undefined): void {
    const control = deps.autostart;
    if (control === undefined || previous?.startAtSignIn === next.startAtSignIn) return;
    const wanted = next.startAtSignIn;
    const mine = ++switchChanges;
    void inEntryOrder(async () => {
      if (wanted === entryIs) return;
      try {
        await control.apply(wanted);
        entryIs = wanted;
        return;
      } catch (error) {
        deps.log(error);
      }
      let real: boolean;
      try {
        // What is there, read and changing nothing: the replacing read of a start could write a new entry for a refused off.
        real = (await control.read()) ?? entryIs ?? !wanted;
      } catch {
        real = entryIs ?? !wanted;
      }
      entryIs = real;
      // A later change of the switch is the user's later word and is followed by its own step; this one stores back only when it is the last.
      if (real !== wanted && mine === switchChanges && store.current()?.startAtSignIn === wanted) await store.update({ startAtSignIn: real });
    });
  }

  /** AIM is mid-way: a server lives, or the start is still on its way to making one and a stop must reach it. */
  const busy = (): boolean => alive || (handle === undefined && (state === 'starting' || state === 'stopping'));

  /** Moves to `next`: what the activity text said is forgotten once the app is no longer running, and the tray shows the new state. */
  function setState(next: ShellState): void {
    state = next;
    if (next !== 'running') activity = '';
    if (next !== 'running') devices.forget();
    if (next !== 'ended') refreshTray();
  }

  /** The state as it is now: a check made before an await may no longer hold after it. */
  const stateNow = (): ShellState => state;

  const refreshTray = (): void => attempt(() => tray?.refresh());

  /** The tray's second line, by the state: the activity text (or idle) while running, else what the window says. */
  function statusLine(): string {
    switch (state) {
      case 'running':
        // A stop nobody asked for has begun (design 6.7): the page is already the stopping page.
        if (distrusted) return TRAY_STATUS_STOPPING;
        return activity === '' ? TRAY_STATUS_IDLE : activity;
      case 'stopping':
        return TRAY_STATUS_STOPPING;
      case 'failed':
        return failedHeading;
      default:
        return TRAY_STATUS_STARTING;
    }
  }

  const view = (): TrayView => {
    const switches = store.current() ?? DEFAULT_SETTINGS;
    return { status: statusLine(), startAtSignIn: switches.startAtSignIn, openOnCard: switches.openOnCard, unread: unreadShown() };
  };

  /** Tells the app to quit, once. `app.quit()` fires the close and `before-quit` again; by then nothing is busy, so both let it go. The tray goes first (Windows leaves a dead icon otherwise). */
  function finish(): void {
    if (state === 'ended') return;
    setState('ended');
    const gone = tray;
    tray = undefined;
    attempt(() => gone?.remove());
    attempt(() => deps.quit());
  }

  /** Shows the window (restored, in front), whether it was hidden or not. */
  function reveal(): void {
    hidden = false;
    revealCount++;
    attempt(() => window?.reveal());
  }

  /** Shows the window and opens the app at `path` when it is loaded; otherwise the window is only shown. */
  function openApp(path: string): void {
    reveal();
    const origin = appOrigin;
    if (state === 'running' && origin !== undefined) attempt(() => window?.loadApp(origin, path));
  }

  /** Asks the supervisor to stop AIM in order, once. Nothing here ends it any other way. */
  function askStop(): void {
    if (handle === undefined || !alive || stopAsked) return;
    stopAsked = true;
    // On Linux a stop ends the web at once while the worker takes its grace: the window trusts the port no more from here (design 6.7).
    distrustWeb();
    const server = handle;
    // An off that could not be saved is written once more first, so the next start does not open the door again; the stop waits for it for `OFF_WRITE_WAIT_MS` at most.
    if (devices.offPending()) void settledWithin(devices.retryOff()).then(() => void server.stop());
    else void server.stop();
  }

  /** Waits for `work` to settle (it never rejects), or `OFF_WRITE_WAIT_MS` on the injected clock, whichever is first; the timer does not outlive the wait. */
  async function settledWithin(work: Promise<void>): Promise<void> {
    const timer = new AbortController();
    await Promise.race([work, deps.clock.sleep(OFF_WRITE_WAIT_MS, timer.signal).catch(() => undefined)]);
    timer.abort();
  }

  /** A page call brought the window forward less than `PAGE_REVEAL_REFUSAL_MS` ago. */
  const pageRevealRecent = (): boolean => pageRevealedAt !== undefined && deps.monotonic() - pageRevealedAt < PAGE_REVEAL_REFUSAL_MS;

  /**
   * The web is no longer trusted (design 6.7): the window attaches the secret to nothing, cancels every request to the app's origin, never loads the app again and refuses
   * every call of the bridge, and the shell forgets the door. Synchronous: nothing is awaited between the reason (a status line, the supervisor's exit, a stop) and this.
   */
  function distrustWeb(): void {
    distrusted = true;
    appOrigin = undefined;
    attempt(() => window?.distrust());
    devices.forget();
  }

  /**
   * The supervisor says the web ended (design 6.7), or its exit code does. The window is distrusted before anything else; then, when AIM was starting or running, the
   * failed page says why at once (the log's last lines follow when they are read), a hidden window is shown, and the state is `failed`. During a stop the stopping page stays.
   * Said again, or after the failed page is up, it changes nothing.
   */
  function onWebEnded(): void {
    distrustWeb();
    if (state !== 'starting' && state !== 'running') return;
    failedHeading = UNEXPECTED_EXIT_HEADING;
    setState('failed');
    attempt(() => window?.showFailure({ heading: UNEXPECTED_EXIT_HEADING, reason: WEB_ENDED_TEXT, log: [] }));
    if (hidden) reveal();
    void present(UNEXPECTED_EXIT_HEADING, WEB_ENDED_TEXT);
  }

  /** The supervisor says a stop began that the shell did not ask for (a signal, the worker's end): distrusted at once, the stopping page shown; the exit then says how it ended. */
  function onStoppingUnasked(): void {
    distrustWeb();
    if (state === 'running') attempt(() => window?.showStatus(STOPPING_HEADING, STOPPING_UNASKED_DETAIL));
    refreshTray();
  }

  /** What the supervisor says on its standard output (`status-lines.ts`), already checked. */
  function onStatus(status: StatusLine): void {
    switch (status.type) {
      case 'web':
        onWebEnded();
        return;
      case 'stopping':
        onStoppingUnasked();
        return;
      case 'door':
        devices.status(status);
    }
  }

  /** The native question for other devices, on the window and in front: true when the user chose Allow. A window that is gone, and a dialog that fails, reject. */
  async function askOnWindow(): Promise<boolean> {
    if (window === undefined) throw new Error('there is no window');
    const wasHidden = hidden;
    reveal();
    const revealedAt = revealCount;
    try {
      const allowed = await window.askOtherDevices();
      if (!allowed) putBack(wasHidden, revealedAt);
      return allowed;
    } catch (error) {
      putBack(wasHidden, revealedAt);
      throw error;
    }
  }

  function requestStop(): void {
    if (state === 'ended') return;
    if (state === 'idle' || !busy()) {
      finish();
      return;
    }
    if (state !== 'stopping') {
      // The window trusts the web no more before it shows anything else (design 6.7).
      distrustWeb();
      setState('stopping');
      attempt(() => window?.showStatus(STOPPING_HEADING, STOPPING_DETAIL));
    }
    // The supervisor's exit is what quits the app (`onExited`).
    askStop();
  }

  /** The supervisor has exited, with `code`. */
  function onExited(code: number): void {
    alive = false;
    exitCode = code;
    // No server is left: whatever answers on its port now is not AIM's.
    distrustWeb();
    const retry = devices.retryOff();
    if (state === 'stopping') {
      // An off that is still being written when the supervisor ends is waited for, for `OFF_WRITE_WAIT_MS` at most, before the app quits.
      if (devices.offPending()) void settledWithin(retry).then(finish);
      else finish();
    } else if (state === 'running' && code === WEB_ENDED_EXIT) {
      // The web's end, and the line that says so was not read first.
      onWebEnded();
    } else if (state === 'running') {
      failedHeading = UNEXPECTED_EXIT_HEADING;
      setState('failed');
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
      // A window that was hidden is shown: a server that ended by itself while nobody looked is something the user must see (design 6.6).
      if (hidden) reveal();
    } catch {
      attempt(() => deps.showError(reason));
      if (!busy()) finish();
    }
  }

  async function launch(shown: ShellWindow): Promise<void> {
    const saved = await store.read();
    await reconcileAutostart(saved);
    const ports = state === 'stopping' ? undefined : await choosePorts(saved, deps.isPortFree);
    if (ports?.changed === true) {
      // The pair is remembered (the web's address is the page's origin). A file that cannot be written does not stop the start.
      await store.update({ webPort: ports.webPort, workerPort: ports.workerPort }).catch(() => undefined);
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
    webPort = ports.webPort;
    serverEnvironment = env;
    const server = deps.startServer({ platform: deps.platform, aimDir: deps.aimDir, env, webPort: ports.webPort, spawn: deps.spawn, fetch: deps.fetch, clock: deps.clock, onStatus, log: deps.log });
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
    // A stop that began without the shell (the supervisor said so, design 6.7) leaves nothing to open.
    if (!alive || distrusted) throw supervisorEnded();
    shown.secure(origin, secret);
    appOrigin = origin;
    setState('running');
    shown.loadApp(origin);
    // A switch that was left on opens the door now, with no question, and only after the proof (design 6.7).
    devices.started();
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
    failedHeading = FAILED_HEADING;
    setState('failed');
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
    setState('starting');
    try {
      const startHidden = deps.startHidden === true;
      window = deps.createWindow({ mayClose, holdSessionEnd, sessionEnded: requestStop, page: pageCalls, otherDevices }, { read: store.read, update: store.update }, { hidden: startHidden });
      tray = makeTray();
      // A start the sign-in entry made stays hidden, as after a close that hid it; with no tray there would be no way in, so the window is shown.
      if (startHidden) {
        if (tray === undefined) reveal();
        else hidden = true;
      }
      window.showStatus(STARTING_HEADING, STARTING_DETAIL);
      await launch(window);
    } catch (error) {
      await failStart(error);
    }
  }

  /**
   * The window's close. With a tray, while AIM starts or runs, the window is hidden and AIM goes on; while it stops the close is refused
   * and a failed start or run ends the app once no server lives, as without a tray (design 6.6, 6.2).
   */
  function mayClose(): boolean {
    if (tray !== undefined && (state === 'starting' || state === 'running')) {
      hideWindow();
      return false;
    }
    if (!busy()) return true;
    requestStop();
    return false;
  }

  /** Hides the window; the page in it keeps running. */
  function hide(): void {
    hidden = true;
    attempt(() => window?.hide());
  }

  function hideWindow(): void {
    hide();
    void showHint();
  }

  /**
   * The first time a close hides the window, a notice says AIM is still running in the tray, and the settings remember it was said. A
   * settings file that cannot be read cannot say whether it was: the notice is shown all the same, once in this run, and nothing is written
   * (the next run decides again from the file); one that cannot be written has shown it, and it may show again another day. Neither stops the hide.
   */
  async function showHint(): Promise<void> {
    if (hintDecided) return;
    hintDecided = true;
    let shownBefore = false;
    try {
      shownBefore = (await store.read()).trayHintShown;
    } catch (error) {
      deps.log(error);
      attempt(() => deps.notify?.({ title: TRAY_HINT_TITLE, body: TRAY_HINT_BODY }, tray));
      return;
    }
    if (shownBefore) return;
    attempt(() => deps.notify?.({ title: TRAY_HINT_TITLE, body: TRAY_HINT_BODY }, tray));
    await store.update({ trayHintShown: true }).catch((error: unknown) => deps.log(error));
  }

  function holdSessionEnd(reasons: readonly string[]): boolean {
    if (!busy()) return false;
    requestStop();
    return !reasons.includes('critical');
  }

  /** A check item was clicked: one change of the file on the one chain. A failure is logged and leaves the item as it was. */
  function setSwitch(key: TraySwitch, value: boolean): Promise<void> {
    return store.update({ [key]: value }).then(
      () => undefined,
      (error: unknown) => deps.log(error),
    );
  }

  async function openLogFolder(): Promise<void> {
    const failed = await deps.openPath(pathOf(deps.platform).dirname(deps.paths.logFile));
    if (failed !== '') deps.log(new Error(failed));
  }

  /** Quit AIM: asks first while an import runs; then the stop is asked as everywhere else. */
  async function quitFromTray(): Promise<void> {
    if (state === 'ended' || asking) return;
    if (state === 'running' && activity !== '' && window !== undefined) {
      if (quitUnasked) quitUnasked = false;
      else if (!(await confirmQuit(window))) return;
    }
    // The app may have ended while the question was open.
    if (stateNow() === 'ended') return;
    // The window shows the stopping page, until the supervisor has exited and the app quits.
    if (busy()) reveal();
    requestStop();
  }

  /** The question, on the window (shown for it). True when the user chose Quit AIM. Cancel, and a dialog that fails, change nothing. */
  async function confirmQuit(question: ShellWindow): Promise<boolean> {
    asking = true;
    const wasHidden = hidden;
    reveal();
    const revealedAt = revealCount;
    try {
      const confirmed = await question.askToQuit();
      if (!confirmed) putBack(wasHidden, revealedAt);
      return confirmed;
    } catch (error) {
      deps.log(error);
      // The question could not be shown: nothing changes now, and the next Quit asks nothing, so that a person can always quit.
      quitUnasked = true;
      putBack(wasHidden, revealedAt);
      return false;
    } finally {
      asking = false;
    }
  }

  /** After a question that changed nothing: the window the question showed is hidden again, unless something else showed it meanwhile. */
  function putBack(wasHidden: boolean, revealedAt: number): void {
    if (wasHidden && revealCount === revealedAt && tray !== undefined && (state === 'starting' || state === 'running')) {
      hide();
    }
  }

  function setActivity(text: string): void {
    if (state !== 'running') return;
    const next = activityText(text);
    if (next === activity) return;
    activity = next;
    refreshTray();
  }

  /** How many notifications the page last said are unread. */
  let unread = 0;
  /** The tray's icon is the unread picture: something is unread and AIM is running (design 6.6). */
  const unreadShown = (): boolean => unread > 0 && state === 'running';

  /** The page's `setUnread`: the tray's picture follows, and the menu is built again only when the picture changes. */
  function setUnread(count: number): void {
    if (state !== 'running') return;
    const before = unreadShown();
    unread = count;
    if (unreadShown() !== before) refreshTray();
  }

  /** Whether and how a notification the page passed is shown (`page-notices.ts`); a click shows the window at its page, in any state but the end. */
  const notices = createPageNotices({
    seen: () => window?.inFront() === true,
    show: (notice, onClick) => {
      try {
        deps.notify?.(notice, tray, onClick);
      } catch (error) {
        deps.log(error);
      }
    },
    open: (href) => {
      if (state !== 'ended') openApp(href);
    },
    now: deps.now ?? Date.now,
    log: deps.log,
  });

  /** When `deviceAttached` last showed the window. */
  let openedOnCardAt: number | undefined;

  /**
   * The page's `deviceAttached`: the window is shown, as Open AIM does, when `openOnCard` is on in the settings last read or written (design 6.6),
   * at most once in `OPEN_ON_CARD_GAP_MS`, so a page that calls in a loop cannot keep the window in front. It never navigates.
   */
  function deviceAttached(): void {
    if (state !== 'running' || store.current()?.openOnCard !== true) return;
    const time = (deps.now ?? Date.now)();
    if (openedOnCardAt !== undefined && time - openedOnCardAt < OPEN_ON_CARD_GAP_MS) return;
    openedOnCardAt = time;
    // A window that comes forward because the page said so is not one the user chose to look at: the question for other devices waits (design 6.7).
    if (window?.inFront() !== true) pageRevealedAt = deps.monotonic();
    reveal();
  }

  /** The four calls the window's page makes (design 6.6): each waits for a running AIM, and the window's handlers have checked who is calling and what. */
  const pageCalls: PageCalls = {
    notify: (notice) => {
      if (state === 'running') notices.accept(notice);
    },
    setUnread,
    deviceAttached,
    setActivity: (text) => setActivity(text),
  };

  /** Makes the tray, or goes on without one (design 6.6): a system that refuses, or an icon that is missing, is logged. */
  function makeTray(): TrayHandle | undefined {
    if (deps.createTray === undefined) return undefined;
    try {
      return deps.createTray({ view, actions: { open: reveal, otherDevices: () => openApp(OTHER_DEVICES_PATH), openLogFolder, quit: quitFromTray, setSwitch } });
    } catch (error) {
      deps.log(error);
      return undefined;
    }
  }

  return {
    start,
    secondInstance: (argv = []) => {
      if (isQuitRequest(argv)) requestStop();
      else if (!isHiddenStart(argv)) reveal();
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
    reveal,
    openApp,
    windowHidden: () => hidden,
    setActivity,
  };
}
