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
import { stageAppImage, stagedIntact } from './update-install.ts';
import type { DownloadedFile, InstallFiles, Refusal, Staged } from './update-install.ts';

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
   * Makes the next install move this file in place of the one the updater downloaded (the AppImage's updater moves its `installerPath`); no argument puts the downloaded one back.
   * Only an updater that can do that has it: without it, a new file on another file system than the AppImage is not installed.
   */
  installFrom?(file: string | undefined): void;
  /**
   * Points the updater at a test feed. `useMultipleRangeRequest: false` makes electron-updater's generic provider ask for one range per request (its factory turns it into
   * the provider's `isUseMultipleRangeRequest`), as its GitHub provider always does: a test feed then sees the partial download a real release gets.
   */
  setFeedURL(options: { provider: 'generic'; url: string; useMultipleRangeRequest: false }): void;
  on(event: string, listener: Listener): unknown;
  /** Takes a listener away again; the real updater has it. */
  removeListener?(event: string, listener: Listener): unknown;
}

/** What failed: the look for a release, the download of the new version, or the update itself (its install, or what the updater reported without saying which). */
export type FailedWhat = 'check' | 'download' | 'update';

/** Where the updater is, as the window and the tray will show it. */
export type UpdateState =
  | { kind: 'off' }
  | { kind: 'idle'; lastCheck?: number }
  | { kind: 'checking' }
  | { kind: 'available'; version: string; canInstall: boolean }
  | { kind: 'downloading'; version: string; percent: number }
  /** The new AppImage is being put next to the old one (a copy of ~400 MB can take a minute on a memory card); nothing can be done until it is. */
  | { kind: 'preparing'; version: string }
  | { kind: 'ready'; version: string }
  | { kind: 'failed'; what: FailedWhat; message: string };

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
  /** What looks at the downloaded AppImage and copies it next to the old one before an install (`update-install.ts`). */
  files: InstallFiles;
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
   * `autoUpdate` is on, and starts nothing). True when the updater took over the quit; false when nothing was installed and the app quits as usual. An AppImage update that is still
   * being put next to the old file (a press of "Restart to update" began that) is waited for, so the answer is then a promise; that staging is the only one, shared with the press.
   */
  installAfterStop: (restart: boolean) => boolean | Promise<boolean>;
  /** Cancels the timers and takes the listeners off; a staging that is running finishes first and the staged file is removed after it (and after an install that waits for it). */
  dispose: () => void;
}

/** electron-updater's `Logger`, as the log takes it: one line each, at its level. */
export interface UpdaterLogger {
  info: (message?: unknown) => void;
  warn: (message?: unknown) => void;
  error: (message?: unknown) => void;
}

const PREFIX = 'aim: update: ';

/** What the page is told of a failure, one fixed sentence by what failed: the updater's own text (it can name a path) is in the log only. */
const FAILED_MESSAGES: Record<FailedWhat, string> = {
  check: 'the release could not be read. AIM tries again later.',
  download: 'the new version did not download. AIM tries again later.',
  update: 'the update did not go ahead. AIM tries again later.',
};

/** What an updater error that comes with no rejection of its own is, by the step the state is in. */
const STEP_FAILING: Partial<Record<UpdateState['kind'], FailedWhat>> = { checking: 'check', downloading: 'download' };

/** What is still heard from the updater after the app has ended, while a staging or an install that waits for it runs: the install reports the AppImage's new name, and an error. */
const HEARD_AFTER_END: ReadonlySet<string> = new Set(['appimage-filename-updated', 'error']);

/** What the log calls each kind of failure. */
const FAILED_LABELS: Record<FailedWhat, string> = { check: 'check', download: 'download', update: 'the update' };

/** What is added to the reason when an update is not installed because of the file: nothing was touched. */
const REFUSED_TAIL = ' Your AIM stays as it is, and AIM tries again later.';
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
  /** The one staging that runs (the copy can take a minute): every path that needs the staged file awaits this, none starts a second one. */
  let staging: Promise<boolean> | undefined;
  /** A quit's install that waits for the staging. */
  let installPending: Promise<boolean> | undefined;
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

  /**
   * A check, a download or an install failed: the state says so (in a fixed sentence, `message`; the log has `detail`), and the next check is the retry (once) or the six-hour one.
   * Said once for the event and the rejection of one failure.
   */
  function fail(what: FailedWhat, detail: string, message: string = FAILED_MESSAGES[what]): void {
    if (installing) {
      // The install has begun and the app is quitting: there is no state to change and no later check to plan.
      say(`install error: ${detail}`);
      return;
    }
    if (held.state.kind === 'failed') return;
    dropStaged();
    say(`${FAILED_LABELS[what]} failed: ${detail}`);
    setState({ kind: 'failed', what, message });
    scheduleNext(retried ? CHECK_EVERY_MS : RETRY_AFTER_MS);
    retried = true;
  }

  /** What the updater reported without a rejection of its own to say which step: the step the state is in tells. */
  function failFromEvent(error: unknown): void {
    fail(STEP_FAILING[held.state.kind] ?? 'update', firstLine(error));
  }

  /** The folder and the file of the AppImage can both be written: electron-updater deletes the file and moves the new one into the folder. */
  function appImageReplaceable(): boolean {
    const appImage = deps.env.APPIMAGE;
    return appImage !== undefined && appImage !== '' && deps.writable(path.posix.dirname(appImage)) && deps.writable(appImage);
  }

  /** The update file as the updater's last `update-downloaded` named it. */
  let downloaded: DownloadedFile = { path: undefined, size: undefined };
  /** The update file as AIM put it in the AppImage's own folder (`stageAppImage`): made when "Restart to update" is pressed (or at the install on a quit), used by the install, removed after it or when the update is given up. */
  let staged: Extract<Staged, { ok: true }> | undefined;

  const dropStaged = (): void => {
    staged?.cleanup();
    staged = undefined;
  };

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
      fail('download', firstLine(error));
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

  /** The path of the downloaded file and the size the update file names for the AppImage, from the `update-downloaded` event's info. */
  function downloadedOf(info: unknown): DownloadedFile {
    const file = memberOf(info, 'downloadedFile');
    const listed = memberOf(info, 'files');
    const appImages = Array.isArray(listed) ? listed.filter((one) => typeof memberOf(one, 'url') === 'string' && String(memberOf(one, 'url')).endsWith('.AppImage')) : [];
    const size = memberOf(appImages[0], 'size');
    return { path: typeof file === 'string' && file !== '' ? file : undefined, size: typeof size === 'number' && size > 0 ? size : undefined };
  }

  function onDownloaded(info: unknown): void {
    downloaded = downloadedOf(info);
    const state = held.state;
    const version = memberOf(info, 'version');
    if (state.kind === 'downloading') becomeReady(state.version);
    else if (typeof version === 'string' && state.kind !== 'ready' && state.kind !== 'preparing') becomeReady(version);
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
    error: failFromEvent,
  };

  async function runCheck(): Promise<void> {
    if (live === undefined) return;
    setState({ kind: 'checking' });
    say('checking the release');
    try {
      await live.checkForUpdates();
    } catch (error) {
      fail('check', firstLine(error));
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
    if (held.state.kind === 'ready' || held.state.kind === 'preparing') return Promise.resolve();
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

  /** The update was not installed because of its file: the old AIM stays untouched, what was staged is removed, the person is told why, and the next check tries again. */
  function refuseInstall(version: string, refusal: Refusal): void {
    dropStaged();
    say(`${version} is not installed: ${refusal.detail}. The AppImage is not touched`);
    fail('update', refusal.detail, `${refusal.reason}${REFUSED_TAIL}`);
  }

  /**
   * What an update that is ready needs before it can be installed, looked at before anything is stopped: `ready` (an installer, or an AppImage that is staged already: by "Restart to update",
   * before the stop, and still whole), `stage` (the AppImage and its folder can be written and the updater can be told which file to move, so the downloaded file is to be put in the
   * AppImage's own folder) or `refused` (the state says why, and nothing is touched). The installer has no file of its own to replace and is not asked.
   */
  function lookBeforeInstall(version: string): 'ready' | 'stage' | 'refused' {
    const appImage = deps.env.APPIMAGE;
    if (deps.kind !== 'appimage' || appImage === undefined) return 'ready';
    // The AppImage or its folder may have been locked since the download: the updater would delete the file and then fail to put the new one there.
    if (!appImageReplaceable()) {
      dropStaged();
      setState({ kind: 'available', version, canInstall: false });
      say(`this copy cannot install ${version} itself: the AppImage or its folder is not writable now, so nothing is installed and the release page is the way`);
      return 'refused';
    }
    if (staged !== undefined) {
      if (stagedIntact(deps.files, staged)) return 'ready';
      refuseInstall(version, { reason: 'the downloaded file is gone.', detail: 'the staged file is not there any more' });
      return 'refused';
    }
    if (live?.installFrom === undefined) {
      refuseInstall(version, { reason: 'this copy of AIM cannot be told which file to move, so it cannot install the new version.', detail: 'the updater cannot be told to move another file' });
      return 'refused';
    }
    return 'stage';
  }

  /**
   * Puts the downloaded AppImage in the AppImage's own folder (by a rename, or by a whole copy: `stageAppImage`), where the updater's move cannot fail for room or leave a mount. The
   * copy is asynchronous, so the main process goes on answering; the state is `preparing` meanwhile. True when it is staged and the state is `ready` again; false when it failed (the
   * state says why) or the update was given up meanwhile (the new file is then removed). Never rejects.
   */
  async function stageNow(version: string, appImage: string): Promise<boolean> {
    setState({ kind: 'preparing', version });
    say(`getting ${version} ready next to the AppImage`);
    const began = deps.now();
    let result: Awaited<ReturnType<typeof stageAppImage>>;
    try {
      result = await stageAppImage(deps.files, appImage, downloaded);
    } catch (error) {
      result = { ok: false, reason: 'the new version could not be put next to this AppImage.', detail: `staging failed: ${firstLine(error)}` };
    }
    if (!result.ok) {
      refuseInstall(version, result);
      return false;
    }
    if (held.state.kind !== 'preparing') {
      // An updater error came meanwhile: the update was given up, and the new file is not wanted.
      result.cleanup();
      return false;
    }
    staged = result;
    setState({ kind: 'ready', version });
    say(`${version} is ready next to the AppImage: ${result.how === 'copy' ? 'copied' : 'moved'} in ${deps.now() - began} ms`);
    return true;
  }

  /** The staging that runs, or a new one: there is never a second at once. */
  function ensureStaged(version: string, appImage: string): Promise<boolean> {
    staging ??= stageNow(version, appImage).finally(() => {
      staging = undefined;
    });
    return staging;
  }

  async function act(): Promise<void> {
    const state = held.state;
    if (state.kind === 'ready') {
      const look = lookBeforeInstall(state.version);
      if (look === 'refused') return;
      if (look === 'stage' && deps.env.APPIMAGE !== undefined && !(await ensureStaged(state.version, deps.env.APPIMAGE))) return;
      // The app was quit or ended while the copy ran: that path installs (or not) on its own.
      if (disposed || installing || installPending !== undefined || held.state.kind !== 'ready') return;
      say(`restarting to install ${state.version}: AIM stops first`);
      deps.requestStop('update-restart');
    } else if (state.kind === 'available' && state.canInstall) {
      await download(state.version);
    } else if (state.kind === 'available') {
      say(`opening the release page for ${state.version}`);
      deps.openExternal(RELEASES_PAGE);
    }
    // `preparing`: the update is being put in place already, a second press starts nothing.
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

  /**
   * After a staging by copy the downloaded file is still in the updater's cache (a rename takes it out). Once the updater's install has moved the staged file into place, the copy in the cache is
   * not needed, so it is removed: best effort, a failure is logged and ignored. It is not done while the staged file is still where it was staged (nothing was moved into place), and not at
   * the staging, so an install that is given up keeps its download.
   */
  function emptyUpdateCache(version: string, moved: Extract<Staged, { ok: true }>): void {
    if (moved.how !== 'copy' || deps.files.stat(moved.file) !== undefined || deps.files.stat(moved.source) === undefined) return;
    try {
      deps.files.remove(moved.source);
      say(`removed the downloaded ${version} from the update cache`);
    } catch (error) {
      say(`could not remove the downloaded ${version} from the update cache: ${firstLine(error)}`);
    }
  }

  /** Hands the staged file to the updater and lets it quit the app; `looked` is that the caller has just looked (`lookBeforeInstall`), so it is not done again. True when it took over. */
  function installNow(version: string, restart: boolean, looked: boolean): boolean {
    if (live === undefined || installing || held.state.kind !== 'ready' || (!looked && lookBeforeInstall(version) !== 'ready')) return false;
    const moving = staged;
    if (moving !== undefined) live.installFrom?.(moving.file);
    installing = true;
    // The program the installer or the new AppImage starts waits for this process to be gone (entry.ts).
    deps.env.AIM_UPDATE_RESTART_PID = String(deps.pid);
    say(`installing ${version}${restart ? ' and starting it' : ''}`);
    try {
      live.quitAndInstall(true, restart);
      if (moving !== undefined) emptyUpdateCache(version, moving);
    } catch (error) {
      delete deps.env.AIM_UPDATE_RESTART_PID;
      say(`install of ${version} failed: ${firstLine(error)}`);
      return false;
    } finally {
      if (moving !== undefined) {
        live.installFrom?.(undefined);
        dropStaged();
      }
    }
    return true;
  }

  function installAfterStop(restart: boolean): boolean | Promise<boolean> {
    const state = held.state;
    if (live === undefined || installing || installPending !== undefined) return false;
    if (state.kind !== 'ready' && state.kind !== 'preparing') return false;
    if (!restart && !deps.settings().autoUpdate) {
      say(`${state.version} stays ready: automatic updates are off, so a quit installs nothing`);
      // A copy that a press of "Restart to update" began is waited for, then removed: the app must not end in the middle of it and leave a partial file on the card.
      return (
        staging?.then(() => {
          dropStaged();
          return false;
        }) ?? false
      );
    }
    // An AppImage update is installed only from a file that is staged in the AppImage's own folder: the updater deletes the old AppImage before it moves the new one in.
    const appImage = deps.env.APPIMAGE;
    const look = staging === undefined ? lookBeforeInstall(state.version) : 'stage';
    if (look === 'refused') return false;
    if (look === 'ready') return installNow(state.version, restart, true);
    if (appImage === undefined) return false;
    // The copy runs (a press of "Restart to update" began it) or is to begin: this quit waits for the one staging, and uses it. A failed staging leaves the old file whole and the quit goes on.
    const pending = ensureStaged(state.version, appImage)
      .then((wasStaged) => wasStaged && installNow(state.version, restart, false))
      .finally(() => {
        installPending = undefined;
      });
    installPending = pending;
    return pending;
  }

  function dispose(): void {
    disposed = true;
    cancelNext?.();
    cancelNext = undefined;
    // A copy that runs finishes first (it cannot be stopped), and so does an install that waits for it. The updater is still heard until then: it reports the new name of the AppImage while
    // it installs (the menu entry and the start entry follow it), and an error. What is staged is removed when nothing is using it any more.
    const busy = [staging, installPending].filter((one): one is Promise<boolean> => one !== undefined);
    letGo(busy.length === 0 ? () => true : (event) => !HEARD_AFTER_END.has(event));
    if (busy.length === 0) {
      dropStaged();
      return;
    }
    void Promise.allSettled(busy).then(() => {
      letGo(() => true);
      dropStaged();
    });
  }

  /** Takes the listeners of the events `which` picks off the updater. */
  function letGo(which: (event: string) => boolean): void {
    for (const [event, listener] of listeners) {
      if (!which(event)) continue;
      live?.removeListener?.(event, listener);
      listeners.delete(event);
    }
  }

  return { start, check, act, state: () => held.state, installAfterStop, dispose };
}
