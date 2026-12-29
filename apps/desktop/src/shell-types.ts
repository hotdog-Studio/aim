// The shell's types: where it is, what the window's close asks of it, the window as it uses it, what it is given and what it gives back.
// Types only: `shell.ts` makes the shell, and re-exports these for the files that name them (`window.ts`, the tests' harness).
import type { AutostartControl } from './autostart.ts';
import type { KeepAwake } from './keep-awake.ts';
import type { MenuEntryControl } from './menu-entry-linux.ts';
import type { PageSettings } from './bridge.ts';
import type { SettingsAccess, UpdatesAccess } from './ipc.ts';
import type { OtherDevicesAccess } from './network.ts';
import type { Notice } from './notify.ts';
import type { StoppingView } from './finishing.ts';
import type { PageCalls } from './page-calls.ts';
import type { DesktopPaths, DesktopPlatform } from './paths.ts';
import type { PortHolders } from './port-holder.ts';
import type { LaunchWaitEvent } from './relaunch.ts';
import type { ProofAnswer } from './proof.ts';
import type { StoppingCalls } from './stopping-ipc.ts';
import type { ServerDeps, ServerHandle } from './server.ts';
import type { DesktopSettings } from './settings.ts';
import type { UpdateState } from './updates.ts';
import type { TrayActions, TrayHandle, TrayView } from './tray.ts';

/**
 * Where the shell is. `idle`: not started. `starting`: the window shows the starting page and the server is coming up. `running`: the
 * app is loaded. `stopping`: the window says AIM is stopping and the supervisor has not exited yet. `failed`: the failed page is shown
 * (the server may still be ending). `ended`: the app was told to quit (also a second launch, which never starts anything).
 */
export type ShellState = 'idle' | 'starting' | 'running' | 'stopping' | 'failed' | 'ended';

/**
 * Why the shell is asked to stop, which decides what happens once the server has stopped. `update-restart`: the person chose to restart to update (the update
 * is installed and the new program starts). `quit`: the person quit (the tray's Quit, a close of the window that quits AIM): an update that is
 * ready is installed and nothing starts. `other`, and no reason, is anything else (the session ending, a signal, Electron's own quit, a second launch's `--quit`, which is
 * the installer's own step): the app only quits. When a stop
 * is asked for more than once the strictest reason counts: `other`, then `quit`, then `update-restart`.
 */
export type StopReason = 'update-restart' | 'quit' | 'other';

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
  /**
   * The app's page is gone: its renderer ended (a crash, no memory) or its main frame did not load. Electron reloads neither and the window has no menu, so the shell decides:
   * a bounded reload while it runs, then a page of its own.
   */
  pageLost: () => void;
  /** The main frame finished a navigation to another document (not a move inside one): the page it shows has said nothing yet, so what the last one said about the activity is forgotten. */
  pageNavigated: () => void;
  /** The four calls by which the window's page tells the shell what is going on; the window's handlers pass them on. */
  page: PageCalls;
  /** The two calls of the switch for other devices; the window's handlers pass them on. */
  otherDevices: OtherDevicesAccess;
  /** The Stopping page's two calls: the view the shell holds, and Quit now; answered for that page only. */
  stopping: StoppingCalls;
  /** The page's "Open the log folder": opens the shell's own folder in the file manager; rejects with the file manager's text when it could not. */
  logFolder: () => Promise<void>;
  /** The updater's three calls (the state, a check, the one action); the window's handlers pass them on. */
  updates: UpdatesAccess;
}

/** The shell's window as the state machine uses it (`window.ts` makes the real one over a `BrowserWindow`). */
export interface ShellWindow {
  /** A page with a heading and a line: starting, stopping. */
  showStatus: (heading: string, detail: string) => void;
  /**
   * Gives the Stopping page the newest view (the file AIM is finishing and how far it is, and Quit now), over the channel of that page; nothing is loaded. Only that page is
   * sent it (the page asks for the view when it loads, so one pushed before it listened is not lost); nothing otherwise, and a window that is gone gets nothing. Never throws.
   */
  showStopping: (view: StoppingView) => void;
  /** The failed page: why, and the last lines of the log. Both are shown as text. */
  showFailure: (failure: { heading: string; reason: string; log: string[] }) => void;
  /**
   * Clears what an earlier visit may have left in the window's session that runs code before the page does (service workers, cache
   * storage, the HTTP cache), keeping the page's own state. After the proof, before `secure`; a rejection is a failed start.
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
  /** The native question "Let other devices open AIM?", on this window: true when the user chose Allow. A dialog that fails rejects. */
  askOtherDevices: () => Promise<boolean>;
  /**
   * The settings document changed: sends it to the app's own page in this window, over the one channel of the bridge's `onSettingsChanged`. Only a page of the app's origin,
   * in a window that trusts its web, gets it; the shell's own pages and a window that is gone get nothing. Never throws.
   */
  settingsChanged: (settings: PageSettings) => void;
  /** The updater's state changed (a download's percent too): sends it to the app's own page over the channel of the bridge's `onUpdateState`, with the settings push's guards. Never throws. */
  updateChanged: (state: UpdateState) => void;
  /**
   * The web is no longer trusted: from this call on the window attaches the secret to nothing, cancels every request to the app's origin, never loads the
   * app again and refuses every call of the bridge. Synchronous, and there is no way back in this run.
   */
  distrust: () => void;
  /** Whether the user can see the page now: the window is shown, not minimised, and focused. */
  inFront: () => boolean;
  /**
   * A start that never got as far as `secure` may be made again in this window (a leftover AIM was ended and the start goes on once): the distrust the
   * web's end threw is taken back. True when it was; false when the window was ever secured, which is the one case with no way back (nothing is changed then).
   */
  rearm: () => boolean;
  /** Whether `rearm` would work, asked WITHOUT changing anything: the shell asks the window and its own trust first and resets neither unless both can be (a window reset and a shell that is not would disagree). */
  canRearm: () => boolean;
}

/** The updater as the shell is given it (`ShellDeps.updates`): its state and its two steps, and the means to hear every change of the state. */
export interface ShellUpdates extends UpdatesAccess {
  /** Calls `listener` at every change of the state; the answer takes it off again. */
  onChange: (listener: (state: UpdateState) => void) => () => void;
}

export interface ShellDeps {
  /** The system the shell runs on: it decides the shape of the paths, the server's program and tools, and the words that name the system. */
  platform: DesktopPlatform;
  /** The CPU architecture (`process.arch`). */
  arch: string;
  /** The server folder. */
  aimDir: string;
  paths: DesktopPaths;
  /** The shell's own environment: the server's, plus what the shell sets (`serverEnv`). */
  env: NodeJS.ProcessEnv;
  /**
   * Electron's `app.requestSingleInstanceLock({ aimLaunch: <this launch's id> })`: false when a running AIM was told of this launch AND when the lock is still held by an AIM that is
   * being ended. It may be asked again after a `false` (a refused launch waits for the holder that way).
   */
  requestLock: () => boolean;
  /** Whether the ack of THIS launch (the file the running AIM writes when it is told of it, `launch-ack.ts`) is there. May throw: the shell takes that for "not there". */
  ackFound: () => boolean;
  /** Deletes this launch's own ack. Never rejects; the shell does not wait for it. */
  removeAck: () => void;
  /** Writes the mark that tells `AIM.exe --quit` this AIM is finishing a file (`finishing-mark.ts`); throttled by its owner. Rejects when it cannot; the shell logs that once and goes on. */
  touchFinishing: () => Promise<void>;
  /** Removes that mark. Never rejects; the shell does not wait for it. */
  clearFinishing: () => void;
  /** The running AIM's side: writes the ack of the launch `id` (a UUID the shell has checked). Rejects when it cannot; the shell logs that and goes on. */
  writeAck: (id: string) => Promise<void>;
  /**
   * The box "AIM is still closing" with one button, Cancel (Electron's `dialog.showMessageBox` with `signal`). Resolves when the user chose Cancel or the signal closed it; a
   * rejection is logged and the wait goes on without the box. Not shown for a hidden start.
   */
  stillClosingBox: (signal: AbortSignal) => Promise<void>;
  /** Electron's `app.exit(code)`: ends this launch with `code` at once. Used only by a refused launch that gave up (exit 1). */
  exit: (code: number) => void;
  /** Smoke mode only: says what a refused launch did (acknowledged, waiting, lock taken, gave up). Absent without smoke mode. */
  launchWait?: (event: LaunchWaitEvent) => void;
  /**
   * Installs the update that is ready, now that the server has stopped (`updates.installAfterStop`): `restart` is a restart the person asked for, which starts the new program.
   * True when the updater took over the quit (it quits the app itself a moment later); false when nothing was installed. May throw. An AppImage update that is still being put next to
   * the AppImage answers with a promise of that, which the shell waits for. Absent: nothing is ever installed.
   */
  installUpdate?: (restart: boolean) => boolean | Promise<boolean>;
  /** The app is running (the first time): the updater makes its first check. Absent: nothing happens. */
  onRunning?: () => void;
  /** The shell has ended (the app quits or exits): the updater lets go of its timers and listeners. Absent: nothing happens. */
  onEnded?: () => void;
  /** The updater's state and steps, for the tray, the window's page and the notification that an update is ready. Absent: the state is `off` and nothing is shown. */
  updates?: ShellUpdates;
  /** Smoke mode only: says that the lock was refused, before this launch looks for the ack. Absent without smoke mode: a second launch stays silent. */
  lockRefused?: () => void;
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
  /** Whether a port is free: the shell can listen on the loopback address and a connection there is then refused (`free-port.ts`). */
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
  /** This computer's name (`os.hostname()`): the address "Other devices" shows beside the numbers. */
  hostName: () => string;
  /** A clock in milliseconds that cannot go backwards (`performance.now()`): the switch's refusals after a Keep off are measured on it, never on the wall clock. */
  monotonic: () => number;
  /** Electron's `shell.openPath`: opens a folder in the file manager; resolves with an error text, empty when it worked. */
  openPath: (folder: string) => Promise<string>;
  /** Makes the tray from what its menu shows and does; throws when the system gives none. Absent: there is no tray. */
  createTray?: (control: { view: () => TrayView; actions: TrayActions }) => TrayHandle;
  /** Shows a notice (`notify.ts`); `tray` is where Windows' balloon goes; `onClick` runs when the user clicks it. */
  notify?: (notice: Notice, tray?: TrayHandle, onClick?: () => void) => void;
  /** This launch is the start entry's (`--hidden`, `isHiddenStart`): the window is made and not shown. Absent: it is shown. */
  startHidden?: boolean;
  /**
   * Who holds a port, and the end of a leftover AIM of the user's own (`port-holder.ts`). Used only when the start fails because the web ended before AIM was ever
   * ready. Absent: the failed page says the web ended, as it did.
   */
  portHolders?: PortHolders;
  /**
   * The token of the config folder's lock (`aim.lock`) now, undefined when there is no lock or it cannot be read (`worker-lock.ts`). Read before a start's server is spawned and while the shell
   * waits for that server's worker to take the folder, so that a web that answers before its worker was refused does not take the window to `running`. Absent: nothing is waited for.
   */
  lockToken?: () => Promise<string | undefined>;
  /**
   * The request that keeps the computer from sleeping while an import runs (`keep-awake.ts`): the shell asks for it while the page says an import runs and the switch is on, and
   * lets it go otherwise: when the page says none runs, when a new document begins and has said nothing yet, when the state leaves running, and at quit. A page that is lost keeps
   * its line until its reload's navigation commits (`pageNavigated` forgets it), and the page that is loaded then says its first one. Absent: nothing is held.
   */
  keepAwake?: KeepAwake;
  /** Says one line in the main process's log (what the shell ended, and why): not an error, so not `log`. Absent: nothing is said. */
  note?: (line: string) => void;
  /** The system's start entry (`autostart.ts`): read once at each start, and made to follow every change of `startAtSignIn`. Absent: the switch is only stored. */
  autostart?: AutostartControl;
  /**
   * AIM's entry in the applications menu (`menu-entry-linux.ts`; Linux, run from an AppImage): made to follow the settings and the AppImage at each start, and the page's
   * switch `menuEntry` changes it before the setting is saved. Absent: the switch is only stored.
   */
  menuEntry?: MenuEntryControl;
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
   * entry firing for an AIM that is already up) nothing is shown and nothing changes; any other shows the window. `additionalData` is what that launch passed to the lock: when it
   * carries a launch id (a UUID in `aimLaunch`) the ack is written FIRST, before anything is shown or stopped (anything else in the data is ignored).
   */
  secondInstance: (argv?: readonly string[], additionalData?: unknown) => void;
  /**
   * Asks AIM to stop in order and quits the app when the supervisor has exited. Asking again, or after the end, does nothing more. Before the start it quits at once.
   * `reason` is why (`StopReason`); with none the stop is `other`.
   */
  requestStop: (reason?: StopReason) => void;
  /** The person chose Quit (the tray's entry): the same question as Quit while an import runs, then the stop that installs a ready update when automatic updates are on. Never rejects. */
  quit: () => Promise<void>;
  /** The person chose to restart to update: asks the same question as Quit while an import runs, then stops AIM for the update. Never rejects. */
  restartToUpdate: () => Promise<void>;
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
