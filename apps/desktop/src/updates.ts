// The updater in the shell: it looks at the GitHub release, downloads a newer app in the background, and installs it only after AIM's own stop (the person
// restarts to update, or quits). The installer and the AppImage update themselves; the zip only looks and points to the release page. Plain logic: electron-updater
// comes in as `UpdaterLike` (`main.ts` makes the real one), and the timers, the clock, the environment and every system call are parameters, so each path runs on fakes
// and nothing here loads Electron.
//
// The rules it keeps:
//   - nothing is checked for an unpacked run or while the app smoke test is on;
//   - the first check is made when the server runs, then one every six hours after a check ends; a failed one is tried once more after fifteen minutes;
//   - the switch `autoUpdate` decides between a download in the background and only offering the update; it is read at each decision;
//   - nothing installs while the server runs: `installAfterStop` is called by the shell once the server has stopped, and the updater's own install at a quit is off;
//   - every step is one line in the log, `aim: update: …`.
import path from 'node:path';
import type { InstallKind } from './install-kind.ts';
import { smokeIsOn } from './smoke.ts';

/** How long after a check ended the next one is made. */
export const CHECK_EVERY_MS = 21_600_000;

/** How long after a failed check it is tried once more. */
export const RETRY_AFTER_MS = 900_000;

/** Where an update that this copy cannot install itself is got. */
export const RELEASES_PAGE = 'https://github.com/hotdog-studio/aim/releases/latest';

/** The names of this computer that a test feed may be on: the one table the override is judged by. */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '[::1]', 'localhost']); // NOSONAR S1313: loopback is the only place a test feed may be

type Listener = (...args: unknown[]) => void;

/** What the shell uses of electron-updater's updater (`NsisUpdater` or `AppImageUpdater`), so a test can stand in for it. */
export interface UpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowDowngrade: boolean;
  /** Where the updater writes its own lines; AIM's log. */
  logger: UpdaterLogger | null;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent: boolean, isForceRunAfter: boolean): void;
  /**
   * Points the updater at a test feed. `useMultipleRangeRequest: false` makes electron-updater's generic provider ask for one range per request (its factory turns it into
   * the provider's `isUseMultipleRangeRequest`), as its GitHub provider always does: a test feed then sees the partial download a real release gets.
   */
  setFeedURL(options: { provider: 'generic'; url: string; useMultipleRangeRequest: false }): void;
  on(event: string, listener: Listener): unknown;
  /** Takes a listener away again; the real updater has it. */
  removeListener?(event: string, listener: Listener): unknown;
}

/** Where the updater is, as the window and the tray will show it. */
export type UpdateState =
  | { kind: 'off' }
  | { kind: 'idle'; lastCheck?: number }
  | { kind: 'checking' }
  | { kind: 'available'; version: string; canInstall: boolean }
  | { kind: 'downloading'; version: string; percent: number }
  | { kind: 'ready'; version: string }
  | { kind: 'failed'; message: string };

/** Why the shell is asked to stop: the person chose to restart to update, or (the test switch only) to quit. */
export type UpdateStop = 'update-restart' | 'quit';

export interface UpdatesDeps {
  kind: InstallKind;
  /** The real updater for this kind; none for an unpacked run. */
  updater?: UpdaterLike;
  /** The settings now: read at each decision, so a change counts at the next one. */
  settings: () => { autoUpdate: boolean };
  /** Asks the shell to stop in order (with the question an import raises), and then to install. */
  requestStop: (after: UpdateStop) => void;
  /** Whether the system lets this user write in that folder or to that file (an AppImage is replaced, so both). */
  writable: (target: string) => boolean;
  /** Writes the menu entry and the start entry again with the AppImage's new path. It must finish before it returns: the install goes on at once. */
  repoint: (appImage: string) => void;
  /** Opens a page in the system's browser. */
  openExternal: (url: string) => void;
  /** Calls `fn` once after `ms`; the answer cancels it. */
  setTimer: (fn: () => void, ms: number) => () => void;
  /** The clock, in milliseconds since 1970. */
  now: () => number;
  /** Writes one line in AIM's log. */
  log: (line: string) => void;
  /** Every change of the state. */
  onState: (state: UpdateState) => void;
  /** The environment: `APPIMAGE`, `AIM_DESKTOP_SMOKE`, `AIM_UPDATE_FEED`, `AIM_UPDATE_TEST_ACT`. `AIM_UPDATE_RESTART_PID` is set in it. */
  env: NodeJS.ProcessEnv;
  /** This process's id, which the program started by an install waits for. */
  pid: number;
}

export interface Updates {
  /** The shell is running: the first check now, then one every `CHECK_EVERY_MS`. Once. */
  start: () => void;
  /** One check, unless one runs or an update is on its way. Never rejects. */
  check: () => Promise<void>;
  /** The one thing the person can do now: download an offered update, open the release page, or restart to update. Never rejects. */
  act: () => Promise<void>;
  state: () => UpdateState;
  /**
   * The server has stopped: installs the ready update. `restart` is a restart the person asked for (the new program starts); without it, a quit (installs only when
   * `autoUpdate` is on, and starts nothing). True when the updater took over the quit; false when nothing was installed and the app quits as usual.
   */
  installAfterStop: (restart: boolean) => boolean;
  /** Cancels the timers and takes the listeners off. */
  dispose: () => void;
}

/** electron-updater's `Logger`, as the log takes it: one line each, at its level. */
export interface UpdaterLogger {
  info: (message?: unknown) => void;
  warn: (message?: unknown) => void;
  error: (message?: unknown) => void;
}

const PREFIX = 'aim: update: ';
const MAX_MESSAGE_CHARS = 200;

const textOf = (value: unknown): string => (value instanceof Error ? value.message : String(value));

/** One line of the message: its first non-blank line, cut at `MAX_MESSAGE_CHARS`. */
function firstLine(value: unknown): string {
  const first = textOf(value)
    .split(/\r?\n/)
    .find((line) => line.trim() !== '');
  return (first ?? '').trim().slice(0, MAX_MESSAGE_CHARS);
}

/** The logger electron-updater is given: its own lines (the download, the checksum) go to AIM's log, each on one line. */
export function updaterLogger(log: (line: string) => void): UpdaterLogger {
  const say = (level: string, message: unknown): void => log(`${PREFIX}updater: ${level}${textOf(message).split(/\r?\n/).join(' ')}`);
  return {
    info: (message) => say('', message),
    warn: (message) => say('warning: ', message),
    error: (message) => say('error: ', message),
  };
}

/** A string member of an event's argument (`version` of an update's info, say), or undefined. */
function memberOf(info: unknown, name: string): unknown {
  return typeof info === 'object' && info !== null ? (info as Record<string, unknown>)[name] : undefined;
}

/** The feed override of a test: its address when it is an http address on this computer, or why it is refused. Undefined when there is none. */
function feedOf(value: string | undefined): { url: string } | { refused: string } | undefined {
  const text = value?.trim() ?? '';
  if (text === '') return undefined;
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return { refused: 'it is not an address' };
  }
  if (parsed.protocol !== 'http:' || !LOOPBACK_HOSTS.has(parsed.hostname)) return { refused: 'it is not an http address on this computer' };
  return { url: text };
}

/** What the test switch asks for: 'restart' (1), 'quit', 'refused' for any other value, or undefined when it is not set. */
function testActOf(value: string | undefined): 'restart' | 'quit' | 'refused' | undefined {
  if (value === undefined || value === '') return undefined;
  if (value === '1') return 'restart';
  return value === 'quit' ? 'quit' : 'refused';
}

/** Why the updater is off, or undefined when it is on. */
function offReasonOf(deps: UpdatesDeps): string | undefined {
  if (deps.kind === 'unpacked') return 'this copy of AIM is not installed, so there is nothing to update';
  if (smokeIsOn(deps.env)) return 'the app smoke test is running';
  if (deps.updater === undefined) return 'there is no updater for this install';
  return undefined;
}

export function createUpdates(deps: UpdatesDeps): Updates {
  const { updater } = deps;
  const offReason = offReasonOf(deps);
  // The updater is only used when `offReason` is undefined, which means it is there.
  const live = offReason === undefined ? updater : undefined;
  const held: { state: UpdateState } = { state: live === undefined ? { kind: 'off' } : { kind: 'idle' } };
  /** Everything AIM, not the updater, decides: nothing downloads or installs unasked, and nothing goes back a version. */
  if (live !== undefined) {
    live.autoDownload = false;
    live.autoInstallOnAppQuit = false;
    live.allowDowngrade = false;
  }

  let started = false;
  let disposed = false;
  let installing = false;
  let testActed = false;
  /** A failed check has been tried again once since the last one that worked. */
  let retried = false;
  let running: Promise<void> | undefined;
  let cancelNext: (() => void) | undefined;
  /** The tens of percent of the download that were said in the log. */
  let tensSaid = 0;
  const listeners = new Map<string, Listener>();

  const say = (message: string): void => deps.log(`${PREFIX}${message}`);

  function setState(next: UpdateState): void {
    held.state = next;
    try {
      deps.onState(next);
    } catch (error) {
      say(`a listener of the state failed: ${firstLine(error)}`);
    }
  }

  function scheduleNext(ms: number): void {
    cancelNext?.();
    cancelNext = undefined;
    if (disposed) return;
    cancelNext = deps.setTimer(() => {
      cancelNext = undefined;
      void check();
    }, ms);
  }

  /** A check or a download failed: the state says so, and the next check is the retry (once) or the six-hour one. Said once for the event and the rejection of one failure. */
  function fail(error: unknown, what: string): void {
    if (installing) {
      // The install has begun and the app is quitting: there is no state to change and no later check to plan.
      say(`install error: ${firstLine(error)}`);
      return;
    }
    if (held.state.kind === 'failed') return;
    const message = firstLine(error);
    say(`${what} failed: ${message}`);
    setState({ kind: 'failed', message });
    scheduleNext(retried ? CHECK_EVERY_MS : RETRY_AFTER_MS);
    retried = true;
  }

  /** The folder and the file of the AppImage can both be written: electron-updater deletes the file and moves the new one into the folder. */
  function appImageReplaceable(): boolean {
    const appImage = deps.env.APPIMAGE;
    return appImage !== undefined && appImage !== '' && deps.writable(path.posix.dirname(appImage)) && deps.writable(appImage);
  }

  const canInstall = (): boolean => deps.kind === 'installer' || (deps.kind === 'appimage' && appImageReplaceable());

  function becomeReady(version: string): void {
    if (held.state.kind === 'ready') return;
    setState({ kind: 'ready', version });
    say(`${version} is ready: it installs when AIM restarts to update${deps.settings().autoUpdate ? ' or quits' : ''}`);
    const wanted = testActOf(deps.env.AIM_UPDATE_TEST_ACT);
    if (wanted === 'restart' && !testActed) {
      testActed = true;
      void act();
    } else if (wanted === 'quit' && !testActed) {
      testActed = true;
      say('the test switch quits: AIM stops as if the person chose Quit');
      deps.requestStop('quit');
    }
  }

  async function download(version: string): Promise<void> {
    if (live === undefined) return;
    tensSaid = 0;
    setState({ kind: 'downloading', version, percent: 0 });
    say(`downloading ${version} in the background`);
    try {
      await live.downloadUpdate();
    } catch (error) {
      fail(error, 'download');
      return;
    }
    if (held.state.kind === 'downloading') becomeReady(version);
  }

  /** An update was found: downloaded at once when this copy can install it and the person wants that, else only offered. */
  async function offer(version: string): Promise<void> {
    say(`${version} is available`);
    if (!canInstall()) {
      setState({ kind: 'available', version, canInstall: false });
      say(`this copy cannot install ${version} itself: the release page is the way`);
    } else if (deps.settings().autoUpdate) {
      await download(version);
    } else {
      setState({ kind: 'available', version, canInstall: true });
    }
  }

  function onProgress(progress: unknown): void {
    const state = held.state;
    const reported = memberOf(progress, 'percent');
    if (state.kind !== 'downloading' || typeof reported !== 'number' || Number.isNaN(reported)) return;
    const percent = Math.min(100, Math.max(0, Math.round(reported)));
    if (percent === state.percent) return;
    setState({ ...state, percent });
    const tens = Math.floor(percent / 10);
    if (tens > tensSaid) {
      tensSaid = tens;
      say(`downloading ${state.version}: ${tens * 10} %`);
    }
  }

  function onDownloaded(info: unknown): void {
    const state = held.state;
    const version = memberOf(info, 'version');
    if (state.kind === 'downloading') becomeReady(state.version);
    else if (typeof version === 'string' && state.kind !== 'ready') becomeReady(version);
  }

  function onRenamed(newPath: unknown): void {
    if (typeof newPath !== 'string' || newPath === '') return;
    say(`the AppImage is now ${newPath}: the menu entry and the start entry follow`);
    try {
      deps.repoint(newPath);
    } catch (error) {
      say(`re-pointing the entries to the new AppImage failed: ${firstLine(error)}`);
    }
  }

  const handlers: Record<string, Listener> = {
    'update-available': (info) => {
      const version = memberOf(info, 'version');
      if (typeof version === 'string') void offer(version);
    },
    'update-not-available': () => {
      say('no update is available');
      setState({ kind: 'idle', lastCheck: deps.now() });
    },
    'download-progress': onProgress,
    'update-downloaded': onDownloaded,
    'appimage-filename-updated': onRenamed,
    error: (error) => fail(error, 'the update'),
  };

  async function runCheck(): Promise<void> {
    if (live === undefined) return;
    setState({ kind: 'checking' });
    say('checking the release');
    try {
      await live.checkForUpdates();
    } catch (error) {
      fail(error, 'check');
      return;
    }
    if (held.state.kind === 'failed') return;
    if (held.state.kind === 'checking') {
      // Nothing answered (a feed that the updater could not use at all): the check ended with nothing to say.
      say('the check ended without an answer');
      setState({ kind: 'idle', lastCheck: deps.now() });
    }
    retried = false;
    if (held.state.kind !== 'ready') scheduleNext(CHECK_EVERY_MS);
  }

  function check(): Promise<void> {
    if (live === undefined || disposed) return Promise.resolve();
    if (running !== undefined) return running;
    if (held.state.kind === 'ready') return Promise.resolve();
    if (held.state.kind === 'downloading') {
      say('no check: an update is being downloaded');
      scheduleNext(CHECK_EVERY_MS);
      return Promise.resolve();
    }
    const run = runCheck().finally(() => {
      running = undefined;
    });
    running = run;
    return run;
  }

  async function act(): Promise<void> {
    const state = held.state;
    if (state.kind === 'ready') {
      say(`restarting to install ${state.version}: AIM stops first`);
      deps.requestStop('update-restart');
    } else if (state.kind === 'available' && state.canInstall) {
      await download(state.version);
    } else if (state.kind === 'available') {
      say(`opening the release page for ${state.version}`);
      deps.openExternal(RELEASES_PAGE);
    }
  }

  function applyFeedOverride(): void {
    const feed = feedOf(deps.env.AIM_UPDATE_FEED);
    if (feed === undefined || live === undefined) return;
    if ('refused' in feed) {
      say(`AIM_UPDATE_FEED ignored: ${feed.refused}`);
      return;
    }
    say(`AIM_UPDATE_FEED: the release is looked for at ${new URL(feed.url).origin}`);
    live.setFeedURL({ provider: 'generic', url: feed.url, useMultipleRangeRequest: false });
  }

  function start(): void {
    if (started || disposed) return;
    started = true;
    if (live === undefined) {
      say(`off: ${offReason ?? 'nothing to update'}`);
      return;
    }
    say(`install kind: ${deps.kind}`);
    for (const [event, listener] of Object.entries(handlers)) {
      listeners.set(event, listener);
      live.on(event, listener);
    }
    applyFeedOverride();
    if (testActOf(deps.env.AIM_UPDATE_TEST_ACT) === 'refused') say('AIM_UPDATE_TEST_ACT ignored: it is not a value the switch takes');
    void check();
  }

  function installAfterStop(restart: boolean): boolean {
    const state = held.state;
    if (live === undefined || installing || state.kind !== 'ready') return false;
    if (!restart && !deps.settings().autoUpdate) {
      say(`${state.version} stays ready: automatic updates are off, so a quit installs nothing`);
      return false;
    }
    // The AppImage or its folder may have been locked since the download: the updater would delete the file and then fail to put the new one there.
    if (deps.kind === 'appimage' && !appImageReplaceable()) {
      setState({ kind: 'available', version: state.version, canInstall: false });
      say(`this copy cannot install ${state.version} itself: the AppImage or its folder is not writable now, so nothing is installed and the release page is the way`);
      return false;
    }
    installing = true;
    // The program the installer or the new AppImage starts waits for this process to be gone (entry.ts).
    deps.env.AIM_UPDATE_RESTART_PID = String(deps.pid);
    say(`installing ${state.version}${restart ? ' and starting it' : ''}`);
    try {
      live.quitAndInstall(true, restart);
    } catch (error) {
      delete deps.env.AIM_UPDATE_RESTART_PID;
      say(`install of ${state.version} failed: ${firstLine(error)}`);
      return false;
    }
    return true;
  }

  function dispose(): void {
    disposed = true;
    cancelNext?.();
    cancelNext = undefined;
    for (const [event, listener] of listeners) live?.removeListener?.(event, listener);
    listeners.clear();
  }

  return { start, check, act, state: () => held.state, installAfterStop, dispose };
}
