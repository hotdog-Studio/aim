// The shell's state machine: it owns the single-instance lock, AIM's server and the window, and decides when each starts and ends.
// Plain logic: Electron's lock, quit and window, the files, the ports, the server and the clock all come in as parameters, so every path
// is tested on fakes, and nothing here loads Electron.
//
// The rules it keeps:
//   - a second launch shows the first window and starts nothing (with `--quit` it asks the first to quit instead);
//   - the window stays and says AIM is stopping until the supervisor has exited, and only then does the app quit;
//   - the app never exits while its server lives, and never ends the server any other way than the supervisor's own stop;
//   - a start that does not come up shows why and the log's last lines, and a server nobody owns is stopped;
//   - the web must prove it holds the secret before the secret is attached to any request or its page is loaded;
//   - no path ends with a process the user cannot reach: a hidden window always has a tray whose menu quits, and a second launch still
//     shows the window;
//   - a start the system's sign-in entry made (`--hidden`) makes the window and does not show it; the tray is the way in, and with no tray the
//     window is shown.
//
// The tray: with one, closing the window while AIM starts or runs HIDES it and AIM goes on; the tray's menu opens the window
// and quits. Without one (the system gave none) every close behaves as it did before the tray: it stops AIM.
//
// This file keeps the life cycle only: the state, the lock, the start (the proof, a failed start), the stop (asking the supervisor, its exit) and
// `finish`. Each other concern is a part of its own that takes what it needs as parameters and gives back what the others call:
//   - `window-visibility.ts`  hidden or shown, what the close does by state, the first-hide hint, the put-back after a question;
//   - `tray-side.ts`          the tray, its menu's view, the activity text and the unread picture;
//   - `quit-flow.ts`          Quit from the tray and the question for other devices, both asked on the shown window;
//   - `autostart-follow.ts`   the system's start entry following the setting, and the setting following the entry;
//   - `page-side.ts`          the page's four calls;
//   - `web-trust.ts`          the distrust of the web, the supervisor's status lines and the switch for other devices.
// The order of effects is part of what is kept (the distrust before any page is loaded and before the stop line is written, the tray removed before the
// app quits, the door asked for only after the proof); the parts never reach into one another's variables.
import { attempt } from './attempt.ts';
import { isHiddenStart } from './autostart.ts';
import { createAutostartFollow } from './autostart-follow.ts';
import { SettingsRefusedError } from './ipc.ts';
import type { SettingsAccess } from './ipc.ts';
import type { PageSettings, PageSettingsPatch } from './bridge.ts';
import type { MenuEntryControl } from './menu-entry-linux.ts';
import { launchIdOf } from './launch-ack.ts';
import { createPageLoss } from './page-loss.ts';
import { createPageSide } from './page-side.ts';
import type { PortHolder, PortHolders } from './port-holder.ts';
import { choosePorts } from './ports.ts';
import { MAX_PREVIOUS_RUN_WAITS, PREVIOUS_RUN_WAITING_LINE, PREVIOUS_RUN_WAIT_MS, previousRunStoppedLine, waitForPreviousRun } from './previous-run.ts';
import type { PortPair } from './ports.ts';
import { ProofError, proofMatches } from './proof.ts';
import { createQuitFlow } from './quit-flow.ts';
import { waitForAck, waitForLock } from './relaunch.ts';
import { isBoundedQuit, isQuitRequest } from './quit-request.ts';
import { ALREADY_RUNNING_EXIT, ServerStartError, WEB_ENDED_EXIT, serverEnv } from './server.ts';
import type { ServerHandle } from './server.ts';
import { createSeenLaunches } from './seen-launches.ts';
import { createStoppingSide } from './stopping-side.ts';
import { DEFAULT_SETTINGS, sameSettings } from './settings.ts';
import type { DesktopSettings } from './settings.ts';
import { createSettingsStore } from './settings-store.ts';
import type { LaunchWaitEvent } from './relaunch.ts';
import type { Shell, ShellDeps, ShellState, ShellWindow, StopReason } from './shell-types.ts';
import { ClearStateError, FAILED_HEADING, MENU_ENTRY_REFUSED, PREVIOUS_RUN_DETAIL, STARTING_DETAIL, STARTING_HEADING, STOPPING_DETAIL, STOPPING_HEADING, UNEXPECTED_EXIT_HEADING, PAGE_LOST_HEADING, PAGE_LOST_TEXT, failureText, portTakenText, relaunchFailedText, startEntryRefusedText, unexpectedExitText } from './texts.ts';
import { createTraySide } from './tray-side.ts';
import { createUpdateSide } from './update-side.ts';
import { createWebTrust } from './web-trust.ts';
import { waitForWorkerLock } from './worker-lock.ts';
import { createWindowVisibility } from './window-visibility.ts';

export type { Shell, ShellDeps, ShellState, ShellWindow, WindowHandlers } from './shell-types.ts';
export { OPEN_ON_CARD_GAP_MS } from './page-side.ts';
export { MAX_ACTIVITY_CHARS, activityText } from './tray-side.ts';

/** Where Settings shows the pane "Desktop app", which holds the switch for other devices: the tray's "Other devices…" opens the app here. The pane is the section whose id is this fragment. */
export const OTHER_DEVICES_PATH = '/settings#desktop-app';

/** A stop, and the app's quit, wait this long for an off that is being written again, no longer: a disk that never answers must not keep AIM from stopping. */
export const OFF_WRITE_WAIT_MS = 2000;

/** The ack of a launch may hold the window back this long, no longer: a write that cannot finish (a stalled disk) is logged and the window is shown without it. */
export const ACK_WRITE_BOUND_MS = 1000;

/** After a leftover AIM was ended, the shell waits at most this long for its port to be free before it says the port is taken. */
export const PORT_FREE_WAIT_MS = 10_000;

/** The pause between two looks at whether the port is free. */
export const PORT_FREE_POLL_MS = 250;

/**
 * After the install of an update was asked for, the updater quits the app on its own a moment later. When the install went nowhere (the updater says nothing then) and the app
 * is still running this long after, the shell quits as it always does: AIM never stays open with its server stopped.
 */
export const INSTALL_QUIT_WAIT_MS = 10_000;

/** How strict a reason is when a stop is asked for more than once: the strictest counts. */
const STOP_STRICTNESS: Readonly<Record<StopReason, number>> = { 'update-restart': 0, quit: 1, other: 2 };

/** What an update that is ready does for each reason once the server has stopped: a restart installs and starts the new program, a quit installs only, anything else nothing. */
const INSTALL_FOR: Readonly<Partial<Record<StopReason, boolean>>> = { 'update-restart': true, quit: false };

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
  /** The heading the failed page has, which is also the tray's status line in `failed`. */
  let failedHeading = FAILED_HEADING;
  /** Which start this is: a leftover AIM that was ended makes the shell start again (once), and what the first start's awaits find after that is no business of the second. */
  let attemptId = 0;
  /** The web's port of the start that is under way, for the look at who holds it. */
  let startedPort: number | undefined;
  /** The start whose web's end was looked into already (a start is looked into once). */
  let lookedInto: number | undefined;
  /** A leftover AIM was ended in this run: the shell does not end another, and the start went on once. */
  let leftoverEnded = false;
  /** The start again for a port that was found free (nobody held it any more) was made in this run: once, and apart from `leftoverEnded`, so it does not use up the end of a genuine leftover. */
  let restartedForFreePort = false;
  /**
   * The page that names the port has been asked for in this start. It is the later and more specific cause of a failure, so a page of an earlier, more general cause (the web's
   * end, a proof, an exit code) whose log was still being read when it was asked for is never written after it: `present` drops it.
   */
  let portPageAsked = false;
  /** The shell has waited for an earlier run that was still stopping in this run (once), and the controller of the wait that is open: a stop aborts it. */
  let previousRunWaits = 0;
  /** What the waits of this run have used of the one minute (`PREVIOUS_RUN_WAIT_MS`), by the monotonic clock: a second "already running" is waited for too, within the same bound. */
  let previousRunSpentMs = 0;
  let previousRunWait: AbortController | undefined;
  /** A launch that was refused the lock and is waiting (for the ack, then for the holder to end): the controller of the wait and the one of its box. A stop or Cancel aborts both (`finish`). */
  let refusal: { wait: AbortController; box: AbortController } | undefined;
  /** The launches this AIM has been told of in the last minute: the window is raised for the first ask of a launch only. */
  const seenLaunches = createSeenLaunches(() => deps.monotonic());
  /** The launches this AIM has acknowledged: each raises the window once, at the ask that is first acknowledged. */
  const answeredLaunches = createSeenLaunches(() => deps.monotonic());
  /** The ack writes that have not settled, by launch id: an ask for an id whose ack is being written starts no second write. */
  const ackWrites = new Map<string, Promise<void>>();
  /** The start whose proof got no answer at all (the web was going): if its supervisor then ends with "already running", that is the wait for the previous run too (`onExited`). */
  let proofLostIn: number | undefined;
  /** The saved pair that `choosePorts` stepped around in this start (something held it, perhaps the old run's web, still ending): saved again when the wait for the previous run is over. */
  let pairSteppedAround: PortPair | undefined;

  /** Why AIM is being stopped, once a stop was asked for (the strictest reason asked so far). */
  let stopReason: StopReason | undefined;
  /** The updater has been told that the app runs. */
  let runningReported = false;

  /** The sequence number of the settings document in this run: it grows with each change of the document (the first read is the first), and is never stored. */
  let revision = 0;

  /** The one chain every change of the settings file goes through, the page's among them; it remembers the document for the menu's check marks (`settings-store.ts`). */
  const store = createSettingsStore({
    read: deps.readSettings,
    write: deps.writeSettings,
    adopted: (next, previous) => {
      if (previous?.startAtSignIn !== next.startAtSignIn || previous.showWindowAtSignIn !== next.showWindowAtSignIn || previous.openOnCard !== next.openOnCard) traySide.refresh();
      // A change of any key is the page's news too, whoever made it (the tray, the page, the real start entry); the first read of a run has nothing before it to differ from. Every change
      // grows the sequence number the page orders what it hears by (`PageSettings`), and the document and its number go out together.
      if (previous === undefined || !sameSettings(previous, next)) revision++;
      // The switch that keeps the computer awake takes effect at once, also during an import.
      if (previous?.keepAwake !== next.keepAwake) syncAwake();
      if (previous !== undefined && !sameSettings(previous, next)) attempt(() => window?.settingsChanged({ ...next, revision }));
    },
    saved: (next, previous) => {
      autostart.follow(next, previous);
      // An off that could not be written is written again with every change that works.
      trust.devices.saved(next.otherDevices);
      return deps.settingsSaved?.(next, previous);
    },
    log: deps.log,
  });

  /**
   * Whether the computer is held awake follows the activity line the tray shows (an import runs) and the switch, and nothing else: it is asked for again at each change of either, and an
   * ask that changes nothing costs nothing (`keep-awake.ts`). A refusal of the system is its own log line and never reaches the import.
   */
  function syncAwake(): void {
    const wanted = (store.current() ?? DEFAULT_SETTINGS).keepAwake && traySide.activityShown();
    attempt(() => {
      if (wanted) deps.keepAwake?.hold();
      else deps.keepAwake?.release();
    });
  }

  /** A new document in the window has said nothing yet: the activity text is forgotten (the unread count stays) and the request to stay awake follows. The page's first line renews both. */
  function pageNavigated(): void {
    traySide.clearActivity();
    syncAwake();
  }

  /** The page's line about what runs: the tray's status line and the request to stay awake follow it. */
  function setActivity(text: string): void {
    traySide.setActivity(text);
    syncAwake();
  }

  /** The tray's side: the tray itself, its menu's view, the activity text and the unread picture (`tray-side.ts`). */
  const traySide = createTraySide({
    platform: deps.platform,
    paths: deps.paths,
    state: () => state,
    failedHeading: () => failedHeading,
    distrusted: () => trust.distrusted(),
    finishingText: () => stoppingSide.trayText(),
    updateState: () => updateSide.state(),
    store,
    createTray: deps.createTray,
    openPath: deps.openPath,
    log: deps.log,
  });

  /** The window's visibility and close: hidden or shown, what a close does by state, the first-hide hint (`window-visibility.ts`). */
  const visibility = createWindowVisibility({
    window: () => window,
    state: () => state,
    tray: traySide.handle,
    busy: () => busy(),
    requestStop,
    store,
    notify: (notice, tray) => deps.notify?.(notice, tray),
    log: deps.log,
  });

  /** Quit from the tray with its question, and the question for other devices (`quit-flow.ts`). */
  const quitFlow = createQuitFlow({
    window: () => window,
    state: () => state,
    activityShown: traySide.activityShown,
    busy: () => busy(),
    requestStop,
    visibility,
    log: deps.log,
  });

  /** The page's four calls, and what the shell does with each (`page-side.ts`). */
  const page = createPageSide({
    window: () => window,
    state: () => state,
    tray: traySide.handle,
    notify: deps.notify,
    openOnCard: () => store.current()?.openOnCard === true,
    reveal: visibility.reveal,
    openApp: (path) => openApp(path),
    setUnread: traySide.setUnread,
    setActivity,
    monotonic: deps.monotonic,
    log: deps.log,
  });

  /** The Stopping window's progress and Quit now, and the tray's word while a file is finished (`stopping-side.ts`). */
  /** The mark `AIM.exe --quit` reads, written for each report that a file is being finished; a mark that cannot be written is said once in the log. */
  let markFailureLogged = false;
  function signOfFinishing(): void {
    Promise.resolve()
      .then(() => deps.touchFinishing())
      .catch((error: unknown) => {
        if (markFailureLogged) return;
        markFailureLogged = true;
        attempt(() => deps.log(error));
      });
  }

  /** AIM is stopping: asked to, or a stop nobody asked for began while the app ran. */
  function isStopping(): boolean {
    return state === 'stopping' || (state === 'running' && trust.distrusted());
  }

  const stoppingSide = createStoppingSide({
    window: () => window,
    // The page is the Stopping page: AIM was asked to stop, or a stop nobody asked for began while the app ran.
    stopping: isStopping,
    alive: () => alive,
    quitNow: () => handle?.quitNow(),
    reveal: visibility.reveal,
    refreshTray: traySide.refresh,
    sign: signOfFinishing,
    log: deps.log,
  });

  /** The updater's state: the tray's menu, the window's page and the notification that an update is ready follow it (`update-side.ts`). */
  const updateSide = createUpdateSide({
    updates: deps.updates,
    window: () => window,
    tray: traySide.handle,
    refreshTray: traySide.refresh,
    autoUpdate: () => (store.current() ?? DEFAULT_SETTINGS).autoUpdate,
    notify: deps.notify,
    openPane: () => {
      if (state !== 'ended') openApp(OTHER_DEVICES_PATH);
    },
    log: deps.log,
  });

  /** Trust and the status lines: the distrust of the web, what the supervisor's lines do to it, and the switch for other devices (`web-trust.ts`). */
  const trust = createWebTrust({
    window: () => window,
    state: () => state,
    store,
    hostName: deps.hostName,
    monotonic: deps.monotonic,
    sleep: (ms, signal) => deps.clock.sleep(ms, signal),
    lan: (command) => handle?.lan(command),
    ask: () => quitFlow.askOtherDevices(),
    shown: () => !visibility.hidden() && !page.revealRecent(),
    hidden: visibility.hidden,
    reveal: visibility.reveal,
    markFailed: (heading) => {
      failedHeading = heading;
      setState('failed');
    },
    present: (heading, reason) => present(heading, reason),
    webEndedWhileStarting: () => void lookIntoPort(attemptId),
    refreshTray: traySide.refresh,
    finishing: stoppingSide.onFinishing,
    log: deps.log,
  });

  /** A page that died or did not load while AIM runs: loaded again a few times, then a page of the shell's own (`page-loss.ts`). */
  const pageLoss = createPageLoss({
    active: () => state === 'running' && !trust.distrusted() && trust.origin() !== undefined,
    monotonic: deps.monotonic,
    reload: () => {
      const origin = trust.origin();
      if (origin !== undefined) attempt(() => window?.loadApp(origin));
    },
    giveUp: () => {
      failedHeading = PAGE_LOST_HEADING;
      setState('failed');
      void present(PAGE_LOST_HEADING, PAGE_LOST_TEXT);
    },
  });

  const autostart = createAutostartFollow({ autostart: deps.autostart, store, log: deps.log });

  /**
   * The patch to save for a page's change. A change of the menu switch is made in the system first (the entry and its icons): the entry is what the switch shows, so a refusal
   * saves nothing and is a `SettingsRefusedError`; a success saves the switch, and the mark that AIM wrote the entry when it was turned on. With no menu entry (Windows, or no AppImage) the patch is saved as it is.
   */
  async function followingMenuEntry(control: MenuEntryControl, on: boolean, patch: PageSettingsPatch): Promise<Partial<DesktopSettings>> {
    try {
      await control.set(on);
    } catch (error) {
      deps.log(error);
      throw new SettingsRefusedError(MENU_ENTRY_REFUSED);
    }
    return on ? { ...patch, menuEntryWritten: true } : patch;
  }

  /**
   * The start's step for the menu entry: the entry and the icons are made to follow the settings and the AppImage, and what that says of the settings is saved when it differs from
   * what the start read. A switch changed since the file was read is the user's later word, and is not undone. A failure is logged and the start goes on.
   */
  async function reconcileMenuEntry(read: DesktopSettings): Promise<void> {
    const control = deps.menuEntry;
    if (control === undefined) return;
    try {
      const { settings } = await control.reconcile({ menuEntry: read.menuEntry, menuEntryWritten: read.menuEntryWritten });
      const now = store.current() ?? read;
      if (now.menuEntry !== read.menuEntry) return;
      if (settings.menuEntry !== read.menuEntry || settings.menuEntryWritten !== read.menuEntryWritten) await store.update(settings);
    } catch (error) {
      deps.log(error);
    }
  }

  /** The newest document with the sequence number of the change that made it: both are read in one step, so the pair is never torn. */
  const withRevision = (document: DesktopSettings): PageSettings => ({ ...document, revision });

  /**
   * The settings as the window's page reads and changes them. A read asks the real start entry first, so a switch turned off in Task Manager shows as off; a change of
   * `startAtSignIn` answers only after the entry followed it, and a refusal of the system is a `SettingsRefusedError` (the switch is already back as the system has it).
   */
  const pageSettings: SettingsAccess = {
    read: async () => {
      const read = await store.read();
      await autostart.check();
      return withRevision(store.current() ?? read);
    },
    update: async (patch) => {
      const refusedBefore = autostart.refusals();
      // A patch with no menu switch goes to the chain at once, in the order it was asked.
      const menu = deps.menuEntry;
      const next = await store.update(menu !== undefined && patch.menuEntry !== undefined ? await followingMenuEntry(menu, patch.menuEntry, patch) : patch);
      if (patch.startAtSignIn === undefined) return withRevision(store.current() ?? next);
      await autostart.settled();
      if (autostart.refusals() > refusedBefore) throw new SettingsRefusedError(startEntryRefusedText(deps.platform));
      return withRevision(store.current() ?? next);
    },
  };

  /** AIM is mid-way: a server lives, or the start is still on its way to making one and a stop must reach it. */
  const busy = (): boolean => alive || (handle === undefined && (state === 'starting' || state === 'stopping'));

  /** Moves to `next`: what the activity text said is forgotten once the app is no longer running, and the tray shows the new state. */
  function setState(next: ShellState): void {
    state = next;
    if (next !== 'running') {
      traySide.forgetActivity();
      syncAwake();
      trust.devices.forget();
    }
    if (next !== 'ended') traySide.refresh();
  }

  /**
   * Tells the app to quit, once. `app.quit()` fires the close and `before-quit` again; by then nothing is busy, so both let it go. The tray goes first (Windows leaves a dead icon otherwise).
   * With an `exitCode` the app exits with it at once instead (a refused launch that gave up: exit 1).
   */
  function finish(exitCode?: number): void {
    if (state === 'ended') return;
    // A launch that was refused the lock never held it (its state is still `idle`): the finishing mark is the mark of the AIM that does, and is left alone.
    const heldTheLock = state !== 'idle';
    previousRunWait?.abort();
    refusal?.box.abort();
    refusal?.wait.abort();
    setState('ended');
    // The quit's own release: the state change above already asks to let go, and this makes sure no request outlives the app.
    attempt(() => deps.keepAwake?.release());
    traySide.remove();
    updateSide.stop();
    if (heldTheLock) attempt(() => deps.clearFinishing());
    if (exitCode === undefined) quitAfterStop();
    else attempt(() => deps.exit(exitCode));
    attempt(() => deps.onEnded?.());
  }

  /**
   * Asks the updater to install. The answer is whether it took over the quit, at once or (an update that is still being put next to the AppImage) when that is done; an install that
   * throws or rejects is logged and counts as none.
   */
  function installed(restart: boolean): boolean | Promise<boolean> {
    if (deps.installUpdate === undefined) return false;
    try {
      const answer = deps.installUpdate(restart);
      if (typeof answer === 'boolean') return answer;
      return answer.catch((error: unknown) => {
        attempt(() => deps.log(error));
        return false;
      });
    } catch (error) {
      attempt(() => deps.log(error));
      return false;
    }
  }

  /** After an install that took over the quit: the shell quits after `INSTALL_QUIT_WAIT_MS` only if the updater did not do it. */
  function quitIfInstallStays(): void {
    void deps.clock.sleep(INSTALL_QUIT_WAIT_MS).then(() => {
      attempt(() => deps.note?.(`aim: update: the app is still running after ${INSTALL_QUIT_WAIT_MS / 1000} s: the install did not go ahead, so AIM quits as usual`));
      attempt(() => deps.quit());
    }, () => undefined);
  }

  /**
   * No server is left and the app is to quit. A stop for an update, or the person's own quit, first installs the update that is ready; the updater then quits the app on its own,
   * and the shell quits after `INSTALL_QUIT_WAIT_MS` only if that did not happen. Any other stop (the session ending, a signal) installs nothing: an installer cut off halfway
   * could break the install, and the downloaded update waits for the next quit. An update that is still being put next to the AppImage is waited for (the main process goes on
   * answering meanwhile); when that fails, the app quits as usual.
   */
  function quitAfterStop(): void {
    const restart = stopReason === undefined ? undefined : INSTALL_FOR[stopReason];
    const answer = restart === undefined ? false : installed(restart);
    if (answer === true) {
      quitIfInstallStays();
    } else if (answer === false) {
      attempt(() => deps.quit());
    } else {
      void answer.then((took) => (took ? quitIfInstallStays() : attempt(() => deps.quit())));
    }
  }

  /** Shows the window and opens the app at `path` when it is loaded; otherwise the window is only shown. */
  function openApp(path: string): void {
    visibility.reveal();
    const origin = trust.origin();
    if (state === 'running' && origin !== undefined) attempt(() => window?.loadApp(origin, path));
  }

  /** Asks the supervisor to stop AIM in order, once. Nothing here ends it any other way. */
  function askStop(): void {
    if (handle === undefined || !alive || stopAsked) return;
    stopAsked = true;
    // From a stop on, the window trusts the port no more.
    trust.distrustWeb();
    const server = handle;
    // An off that could not be saved is written once more first, so the next start does not open the door again; the stop waits for it for `OFF_WRITE_WAIT_MS` at most.
    if (trust.devices.offPending()) void settledWithin(trust.devices.retryOff()).then(() => void server.stop());
    else void server.stop();
  }

  /** Waits for `work` to settle (it never rejects), or `OFF_WRITE_WAIT_MS` on the injected clock, whichever is first; the timer does not outlive the wait. */
  async function settledWithin(work: Promise<void>): Promise<void> {
    const timer = new AbortController();
    await Promise.race([work, deps.clock.sleep(OFF_WRITE_WAIT_MS, timer.signal).catch(() => undefined)]);
    timer.abort();
  }

  function requestStop(reason: StopReason = 'other'): void {
    if (state === 'ended') return;
    if (stopReason === undefined || STOP_STRICTNESS[reason] > STOP_STRICTNESS[stopReason]) stopReason = reason;
    if (state === 'idle' || !busy()) {
      finish();
      return;
    }
    if (state !== 'stopping') {
      // The window trusts the web no more before it shows anything else.
      trust.distrustWeb();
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
    trust.distrustWeb();
    const retry = trust.devices.retryOff();
    if (state === 'stopping') {
      // An off that is still being written when the supervisor ends is waited for, for `OFF_WRITE_WAIT_MS` at most, before the app quits.
      if (trust.devices.offPending()) void settledWithin(retry).then(() => finish());
      else finish();
    } else if (state === 'running' && code === WEB_ENDED_EXIT) {
      // The web's end, and the line that says so was not read first.
      trust.onWebEnded();
    } else if (state === 'failed' && code === ALREADY_RUNNING_EXIT && proofLostIn === attemptId && deps.portHolders !== undefined) {
      // The supervisor's "already running" came after the proof had failed (the web was ending with it): the same case as one that said so first.
      void afterLateAlreadyRunning(attemptId);
    } else if (state === 'running' && code === ALREADY_RUNNING_EXIT) {
      // Never "stopped unexpectedly (exit code 3)": a refusal of the folder is what the exit code says it is (the start waits for the lock first, so this is the last resort).
      failedHeading = FAILED_HEADING;
      setState('failed');
      void present(FAILED_HEADING, failureText(supervisorEnded(), deps.platform));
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
  async function present(heading: string, reason: string, specific = false): Promise<void> {
    const log = await logLines();
    if (state !== 'failed') return;
    if (!specific && portPageAsked) return;
    try {
      if (window === undefined) throw new Error('there is no window');
      window.showFailure({ heading, reason, log });
      // A window that was hidden is shown: a server that ended by itself while nobody looked is something the user must see.
      if (visibility.hidden()) visibility.reveal();
    } catch {
      attempt(() => deps.showError(reason));
      if (!busy()) finish();
    }
  }

  /**
   * The ports this start uses: a leftover AIM that holds the saved web port is ended first (`endLeftoverAtStart`), then `choosePorts` takes the saved pair when it is free, else the next
   * one, which is remembered in desktop.json. Undefined when a stop was asked for meanwhile (the caller quits).
   */
  async function portsForStart(saved: PortPair): Promise<(PortPair & { changed: boolean }) | undefined> {
    // The pair stepped around belongs to THIS start only: a start that steps around nothing leaves none to be saved again after a wait.
    pairSteppedAround = undefined;
    if (state === 'starting') await endLeftoverAtStart(saved.webPort);
    const ports = state === 'stopping' ? undefined : await choosePorts(saved, deps.isPortFree);
    if (ports?.changed === true) {
      pairSteppedAround = { webPort: saved.webPort, workerPort: saved.workerPort };
      // The pair is remembered (the web's address is the page's origin). A file that cannot be written does not stop the start.
      await store.update({ webPort: ports.webPort, workerPort: ports.workerPort }).catch(() => undefined);
    }
    return state === 'stopping' ? undefined : ports;
  }

  /** The window of a start the sign-in entry made has been shown (or the switch said to stay in the tray): once per run, so a window the user hid again is not shown by a start that goes on. */
  let signInDecided = false;

  /** A start the sign-in entry made (`--hidden`) shows the window when "Show the window at sign-in" and "Start when I sign in" are both on; otherwise it stays in the tray (a hand-made `AIM.exe --hidden` with the start off is not a sign-in start). */
  function showForSignIn(settings: DesktopSettings): void {
    if (signInDecided || deps.startHidden !== true) return;
    signInDecided = true;
    if (settings.startAtSignIn && settings.showWindowAtSignIn) visibility.reveal();
  }

  /** This start is the one under way: no start again has replaced it, and it has not failed or been stopped. */
  const live = (id: number): boolean => id === attemptId && state === 'starting';

  async function launch(shown: ShellWindow, id: number): Promise<void> {
    const saved = await store.read();
    showForSignIn(saved);
    await autostart.reconcile(saved);
    await reconcileMenuEntry(saved);
    const ports = await portsForStart(saved);
    // A stop asked for before the server exists: there is nothing to wait for, so the app quits.
    if (ports === undefined) {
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
    trust.serverIs(ports.webPort, env);
    startedPort = ports.webPort;
    // The lock's token as it is before this start's worker can take the folder: the start's worker holds it once the token is another one (`worker-lock.ts`).
    const lockBefore = await deps.lockToken?.().catch(() => undefined);
    // A stop asked during that read found no server to stop and only moved the state: there is still nothing to wait for, so the app quits (as for the ports above).
    if (state === 'stopping') {
      finish();
      return;
    }
    const server = deps.startServer({ platform: deps.platform, aimDir: deps.aimDir, env, webPort: ports.webPort, spawn: deps.spawn, fetch: deps.fetch, clock: deps.clock, onStatus: trust.onStatus, log: deps.log, note: deps.note });
    handle = server;
    alive = true;
    void server.exited.then((code) => {
      // The exit of a supervisor that a start again has replaced is not the new one's.
      if (handle === server) onExited(code);
    });
    await server.ready;
    if (!live(id)) return;
    if (!(await workerHoldsFolder(server, lockBefore, id))) return;
    // Whatever answers the health route is not yet known to be AIM's web: another program may have taken the port after the free check.
    // The web proves it holds the secret, and only then does anything go into the window.
    if (!(await proveWeb(ports.webPort, secret, id))) return;
    // The window's session is kept between runs: whatever an earlier visitor of the port left in it that runs code (a service worker, a
    // cached script) is cleared before the page loads, and a clearing that fails is a failed start.
    try {
      await shown.prepare();
    } catch {
      throw new ClearStateError();
    }
    if (!live(id)) return;
    // A stop that began without the shell (the supervisor said so) leaves nothing to open.
    if (!alive || trust.distrusted()) throw supervisorEnded();
    shown.secure(origin, secret);
    trust.trustOrigin(origin);
    setState('running');
    shown.loadApp(origin);
    // A switch that was left on opens the door now, with no question, and only after the proof.
    trust.devices.started();
    reportRunning();
  }

  /** The updater makes its first check when the app runs, once. A failure of the updater never stops the app. */
  function reportRunning(): void {
    if (runningReported) return;
    runningReported = true;
    try {
      deps.onRunning?.();
    } catch (error) {
      attempt(() => deps.log(error));
    }
  }

  /**
   * The web is healthy once the database is migrated, long before the worker has taken the config folder's lock; a worker that is refused it (the previous run's still stops) makes the
   * supervisor end with "already running" a moment later, and a window that had gone to `running` could only say "stopped unexpectedly". So the start goes on to the proof and the page only
   * when the lock has changed hands (or after the bound, as it always did). False when a stop or a start again took this start over. The supervisor's end is thrown as the start's own, which
   * an exit code 3 makes the wait for the previous run.
   */
  async function workerHoldsFolder(server: ServerHandle, before: string | undefined, id: number): Promise<boolean> {
    const read = deps.lockToken;
    if (read === undefined) return true;
    await waitForWorkerLock({ before, read, sleep: (ms, signal) => deps.clock.sleep(ms, signal), exited: server.exited, live: () => live(id) });
    if (!live(id)) return false;
    if (!alive) throw supervisorEnded();
    return true;
  }

  /** The error of a start whose supervisor has ended on its own: what the failed page says is that, not another program. */
  const supervisorEnded = (): ServerStartError =>
    new ServerStartError(exitCode === ALREADY_RUNNING_EXIT ? 'already-running' : 'exited', 'The supervisor ended while AIM started', exitCode);

  /**
   * Asks the web for its proof; an answer that did not come is asked once more with a fresh nonce (a cold first hit of the route), a wrong
   * one fails at once. True when the proof is right; false when a stop came meanwhile; throws when the web is not proven.
   */
  async function proveWeb(port: number, secret: string, id: number): Promise<boolean> {
    let nonce = deps.newNonce();
    let answer = await deps.askProof(port, nonce);
    if (!answer.answered && live(id) && alive) {
      nonce = deps.newNonce();
      answer = await deps.askProof(port, nonce);
    }
    if (!live(id)) return false;
    if (answer.answered && proofMatches(secret, nonce, answer.proof)) return true;
    // The supervisor itself may have ended during the proof: that is what is shown, not "another program".
    if (!alive) throw supervisorEnded();
    throw new ProofError(answer.answered ? 'wrong' : 'none');
  }

  async function failStart(error: unknown, id: number): Promise<void> {
    // A start that a start again has replaced has nothing to say: its failure is the old supervisor's end, which the shell waited for.
    if (id !== attemptId) return;
    if (state === 'stopping' && handle === undefined) finish();
    if (state !== 'starting') return;
    failedHeading = FAILED_HEADING;
    setState('failed');
    // Every start that fails with the supervisor's end has no server left; a timeout and a proof that failed leave one running, which
    // nobody owns: it is stopped in order, never left running and never ended by force.
    if (error instanceof ServerStartError && error.reason !== 'timeout') alive = false;
    askStop();
    if (error instanceof ProofError && error.kind === 'none') proofLostIn = id;
    // The web ended before AIM was ready and the line that says so was lost: the exit code says it. Or a program answered the health route and gave the wrong proof: the same
    // look at who holds the port (a leftover AIM of an earlier run answers like that, with its old secret). A web that merely gave no proof in time is not a stranger.
    if (webEndedStart(error) || (error instanceof ProofError && error.kind === 'wrong')) void lookIntoPort(id);
    await present(FAILED_HEADING, failureText(error, deps.platform));
  }

  /** One holder as the shell's log says it ended it: its process and its path. */
  const endedHolder = (holder: PortHolder): string => `process ${holder.pid} (${holder.path ?? 'unknown path'})`;

  /** The start failed because the supervisor ended with the exit code of a web that ended. */
  const webEndedStart = (error: unknown): boolean => error instanceof ServerStartError && error.reason === 'exited' && error.exitCode === WEB_ENDED_EXIT;

  /** The failed page for a port that another program holds: the port, the program when it is known, and what to do. */
  async function showPortTaken(port: number, holders: readonly PortHolder[] | undefined): Promise<void> {
    portPageAsked = true;
    failedHeading = FAILED_HEADING;
    traySide.refresh();
    await present(FAILED_HEADING, portTakenText(port, holders), true);
  }

  /** True when the port is free, looked at every `PORT_FREE_POLL_MS` for at most `PORT_FREE_WAIT_MS`. */
  async function portFreed(port: number): Promise<boolean> {
    for (let waited = 0; waited <= PORT_FREE_WAIT_MS; waited += PORT_FREE_POLL_MS) {
      if (await deps.isPortFree(port)) return true; // NOSONAR S9382: each look follows the last pause
      await deps.clock.sleep(PORT_FREE_POLL_MS); // NOSONAR S9382: the pause between two looks
    }
    return false;
  }

  /**
   * Starts again, once, after a leftover AIM was ended: a new supervisor with a new secret, in the same window taken back to what it was before any start (`rearm`: only a
   * window that was never secured can be). False when the window cannot begin again, and nothing is changed then.
   */
  function startAgain(): boolean {
    // Both are asked first, and neither is reset unless both can be: a window reset while the shell is not would disagree about whether the web may be trusted.
    if (window === undefined || !window.canRearm() || !trust.canRearm()) return false;
    window.rearm();
    trust.rearm();
    portPageAsked = false;
    attemptId += 1;
    handle = undefined;
    alive = false;
    exitCode = -1;
    stopAsked = false;
    failedHeading = FAILED_HEADING;
    setState('starting');
    window.showStatus(STARTING_HEADING, STARTING_DETAIL);
    void run(window, attemptId);
    return true;
  }

  /** What one look at the port needs, given once: the reader, the port, the supervisor of this start and whether the start is still the one failed (no stop, no start again). */
  interface PortLook {
    holders: PortHolders;
    port: number;
    server: ServerHandle;
    mine: () => boolean;
  }

  /** The context of a look at the port for start `id`, or undefined when there is nothing to look with, or this start was looked into already. */
  function portLookOf(id: number): PortLook | undefined {
    const holders = deps.portHolders;
    const port = startedPort;
    const server = handle;
    if (holders === undefined || port === undefined || server === undefined || lookedInto === id) return undefined;
    lookedInto = id;
    return { holders, port, server, mine: () => id === attemptId && state === 'failed' };
  }

  /** What a look at the port answered: the holders (undefined: the platform cannot say who holds a port), or that the table could not be read (the failure was logged). */
  type PortRead = { read: true; holders: PortHolder[] | undefined } | { read: false };

  /** The holders a look found, or `first` when the look failed (the first list is kept then). */
  const holdersOr = (look: PortRead, first: PortHolder[]): PortHolder[] => (look.read ? look.holders : undefined) ?? first;

  /** A look that read the port and found a socket no readable program holds: the holder cannot be named. */
  const cannotName = (look: PortRead): boolean => look.read && look.holders === undefined;

  /** Looks at who listens on the port now. A look that fails is logged and answers `read: false`, so each caller keeps what it knew before. */
  async function readPort(look: PortLook): Promise<PortRead> {
    try {
      return { read: true, holders: await look.holders.find(look.port) };
    } catch (error) {
      deps.log(error);
      return { read: false };
    }
  }

  /**
   * Names what holds the port NOW (a fresh look); when the look fails, `known` is what is named. A fresh look that finds NOBODY (the holder vanished while the end was refused, or while the
   * port was waited for) checks the port itself: still taken, the sentence without a name; free, the shell starts again once for this case (`restartedForFreePort`) unless a leftover
   * was ended and the start went on already (`leftoverEnded`), because nothing stands in the way of one; else the generic page that is already shown stays (a second start would be the same failure again).
   */
  async function nameHoldersNow(look: PortLook, known: PortHolder[]): Promise<void> {
    const now = await readPort(look);
    if (now.read && now.holders?.length === 0 && look.mine() && (await deps.isPortFree(look.port)) && look.mine()) {
      if (!leftoverEnded && !restartedForFreePort && startAgain()) {
        restartedForFreePort = true;
        deps.note?.(`aim: nobody holds port ${look.port} any more; starting again`);
      }
      return;
    }
    await showPortTaken(look.port, now.read ? (now.holders ?? []) : known);
  }

  /**
   * The web ended before AIM was ever ready, or a program on its port gave the wrong proof: who holds the port? Nothing is sent to the holder by this look. A holder that cannot
   * be of this install is a stranger and is named at once. One that is of this install may be the supervisor's own web, still ending, or a leftover: it is judged after the
   * shell's own supervisor has gone (`afterExit`). Nobody on the port, or a table that cannot be read: the page of the web's end stays.
   */
  async function lookIntoPort(id: number): Promise<void> {
    const look = portLookOf(id);
    if (look === undefined) return;
    const first = await readPort(look);
    if (!look.mine() || !first.read) return;
    const found = first.holders;
    if (found === undefined) {
      // This platform cannot name a holder: the port is named when something holds it.
      if (!(await deps.isPortFree(look.port)) && look.mine()) await showPortTaken(look.port, undefined);
      return;
    }
    if (found.length === 0) return;
    if (look.holders.ofThisInstall(found)) await afterExit(look, found);
    else await showPortTaken(look.port, found);
  }

  /**
   * After the shell's own supervisor (and with it its worker, which holds the lock) has gone, the port is looked at AGAIN and what still holds it is judged again: a stranger, a
   * second leftover after one was ended, or a live AIM holding the config lock means the page that names the port and the program; an own orphan is ended and the start goes on.
   * A look that fails keeps the first list. A stop or a close meanwhile ends the matter.
   */
  async function afterExit(look: PortLook, first: PortHolder[]): Promise<void> {
    await look.server.exited;
    if (!look.mine()) return;
    const again = await readPort(look);
    // A look that answers "cannot name it" (a socket nobody readable holds) is not a look that failed: the first list is not kept, nothing is ended, and the page names the port only.
    if (cannotName(again)) {
      if (look.mine()) await showPortTaken(look.port, undefined);
      return;
    }
    const now = holdersOr(again, first);
    if (!look.mine() || now.length === 0) return;
    if (leftoverEnded || !look.holders.looksOwn(now) || (await look.holders.lockHeld())) {
      if (look.mine()) await showPortTaken(look.port, now);
      return;
    }
    if (look.mine()) await endAndRestart(look, now);
  }

  /** Ends the holders, says so, waits for the port, and starts again; whatever does not work is the page that names what holds the port NOW (not the holder that was ended). */
  async function endAndRestart(look: PortLook, holders: PortHolder[]): Promise<void> {
    if (!(await look.holders.end(holders))) {
      await nameHoldersNow(look, holders);
      return;
    }
    leftoverEnded = true;
    deps.note?.(endedLine(look.port, holders));
    const free = await portFreed(look.port);
    if (!look.mine()) return;
    if (!free || !startAgain()) await nameHoldersNow(look, holders);
  }

  /** The line the shell's log says when it ended a leftover. */
  const endedLine = (port: number, holders: readonly PortHolder[]): string => `aim: ended a leftover AIM that held port ${port}: ${holders.map((holder) => endedHolder(holder)).join(', ')}`;

  /**
   * AT THE START, before `choosePorts` steps around a saved web port that is taken: when what holds it is provably a leftover AIM of this user (the same tests as after a failed
   * start: this install's server Node, this account, an orphan, no live lock), it is ended, the bounded wait for the port runs, and the SAVED port is used, so desktop.json is not
   * rewritten. Any other holder, an unreadable table, a platform that cannot name the holder: nothing is changed, and `choosePorts` steps around as it always did. Nothing is
   * sent to the holder, and a leftover is ended once in a run, here or later.
   */
  async function endLeftoverAtStart(port: number): Promise<void> {
    const holders = deps.portHolders;
    if (holders === undefined || leftoverEnded || (await deps.isPortFree(port))) return;
    let found: PortHolder[] | undefined;
    try {
      found = await holders.find(port);
    } catch (error) {
      deps.log(error);
      return;
    }
    if (found === undefined || !holders.looksOwn(found) || (await holders.lockHeld()) || !(await holders.end(found))) return;
    leftoverEnded = true;
    deps.note?.(endedLine(port, found));
    await portFreed(port);
  }

  /**
   * A start whose supervisor said "already running": this shell holds Electron's single-instance lock, so it is the only AIM of this user, and whatever holds the config folder's lock is an
   * earlier run still stopping (a killed shell leaves its supervisor to stop in order: 8 to 9 s, 45 s at worst). Once in a run, with the lock's reader at hand, the starting page says AIM
   * is waiting for it, the lock and then the web port are waited for (`previous-run.ts`), and the start goes on in the same window. True when the start was taken care of here: it went on, or
   * a stop came meanwhile. False when the failed page is to be shown: not this kind of failure, no reader, the lock still held at the bound, or a window that cannot begin again.
   */
  async function waitedForPreviousRun(error: unknown, id: number): Promise<boolean> {
    const lockHeld = deps.portHolders?.lockHeld;
    if (!(error instanceof ServerStartError) || error.reason !== 'already-running' || previousRunWaits >= MAX_PREVIOUS_RUN_WAITS || previousRunSpentMs >= PREVIOUS_RUN_WAIT_MS || lockHeld === undefined || !live(id)) return false;
    previousRunWaits += 1;
    // The supervisor that said so has ended; a stop meanwhile has nothing to wait for and quits the app.
    alive = false;
    const waiting = new AbortController();
    previousRunWait = waiting;
    const began = deps.monotonic();
    deps.note?.(PREVIOUS_RUN_WAITING_LINE);
    attempt(() => window?.showStatus(STARTING_HEADING, PREVIOUS_RUN_DETAIL));
    const outcome = await waitForPreviousRun({ lockHeld, sleep: (ms, signal) => deps.clock.sleep(ms, signal), signal: waiting.signal, waitMs: PREVIOUS_RUN_WAIT_MS - previousRunSpentMs });
    previousRunSpentMs += Math.max(0, Math.round(deps.monotonic() - began));
    if (previousRunWait === waiting) previousRunWait = undefined;
    if (!live(id)) return true;
    if (outcome !== 'free') return false;
    deps.note?.(previousRunStoppedLine(Math.round(deps.monotonic() - began)));
    await readyPortsAfterWait();
    return live(id) && startAgain();
  }

  /**
   * After the wait: a pair the first start stepped around (the old web held its web port) is saved again, so the start that follows takes it when it is free and the saved ports do
   * not drift with every quick restart; then the shell waits, as at any start, for the web port to be free (the old web may still be ending).
   */
  async function readyPortsAfterWait(): Promise<void> {
    const before = pairSteppedAround;
    pairSteppedAround = undefined;
    const web = before?.webPort ?? (await store.read().catch(() => undefined))?.webPort;
    if (before !== undefined) await store.update(before).catch(() => undefined);
    if (web !== undefined) await portFreed(web);
  }

  /**
   * The supervisor said "already running" only after the start had failed on a proof that got no answer (the web it started was ending with it): the starting page is back, and the wait
   * for the previous run runs as it would have had the exit come first; when it is not to be waited for, the page is the one the exit code says.
   */
  async function afterLateAlreadyRunning(id: number): Promise<void> {
    if (id !== attemptId || state !== 'failed') return;
    setState('starting');
    const error = new ServerStartError('already-running', 'AIM is already running on this config folder', ALREADY_RUNNING_EXIT);
    if (await waitedForPreviousRun(error, id)) return;
    await failStart(error, id);
  }

  /** One start's attempt: it succeeds in `running`, or fails with a page. */
  async function run(shown: ShellWindow, id: number): Promise<void> {
    try {
      await launch(shown, id);
    } catch (error) {
      if (await waitedForPreviousRun(error, id)) return;
      await failStart(error, id);
    }
  }

  /** Says what a refused launch did, in smoke mode only; a failing writer cannot stop the launch. */
  function sayLaunchWait(event: LaunchWaitEvent): void {
    const say = deps.launchWait;
    if (say !== undefined) attempt(() => say(event));
  }

  /** This launch's ack, looked for: a folder that cannot be asked about is an ack that is not there. */
  function ackThere(): boolean {
    try {
      return deps.ackFound();
    } catch (error) {
      deps.log(error);
      return false;
    }
  }

  /** The box "AIM is still closing". Its Cancel ends this launch with exit 0; a box that cannot be shown is logged and the wait goes on without it. */
  function showStillClosing(box: AbortController): void {
    deps.stillClosingBox(box.signal).then(
      () => {
        if (!box.signal.aborted) finish();
      },
      (error: unknown) => deps.log(error),
    );
  }

  /**
   * The lock was refused and no running AIM answered: the holder is an AIM that is still ending. The launch says so (a box; none for a hidden start), asks for the lock again until it is
   * taken, and gives up with the error box and exit 1 when the bound from the refusal has passed. True when the lock was taken and this launch starts as a first launch does.
   */
  async function waitForEndingAim(refusedAt: number, current: NonNullable<typeof refusal>): Promise<boolean> {
    sayLaunchWait({ kind: 'waiting' });
    if (deps.startHidden !== true) showStillClosing(current.box);
    const outcome = await waitForLock({ retry: deps.requestLock, found: ackThere, sleep: (ms, signal) => deps.clock.sleep(ms, signal), monotonic: deps.monotonic, since: refusedAt, signal: current.wait.signal });
    current.box.abort();
    if (outcome.kind === 'gained') {
      sayLaunchWait(outcome);
      return state === 'idle';
    }
    if (outcome.kind === 'acknowledged') {
      // A running AIM answered late (it was busy): it shows its window, and this launch ends as one that was acknowledged at once.
      sayLaunchWait({ kind: 'acknowledged-late', waitedMs: outcome.waitedMs });
      finish();
      return false;
    }
    // A stop or Cancel that landed in the same turn as the bound is the answer: no error box after it.
    if (outcome.kind === 'gave-up' && state === 'idle') {
      sayLaunchWait(outcome);
      attempt(() => deps.showError(relaunchFailedText(deps.platform)));
      finish(1);
    }
    return false;
  }

  /**
   * A launch the single-instance lock was refused to. The running AIM that was told writes this launch's ack (`launch-ack.ts`): found within the wait, this launch ends (exit 0), as a
   * second launch always did. Not found, the holder is an AIM that is still ending (killed or crashed), and this launch waits for it (`waitForEndingAim`). True when the lock was taken.
   */
  async function afterRefusal(): Promise<boolean> {
    const refusedAt = deps.monotonic();
    const current = { wait: new AbortController(), box: new AbortController() };
    refusal = current;
    if (deps.lockRefused !== undefined) attempt(deps.lockRefused);
    try {
      const ack = await waitForAck({ found: ackThere, sleep: (ms, signal) => deps.clock.sleep(ms, signal), monotonic: deps.monotonic, signal: current.wait.signal });
      if (ack === 'found') {
        sayLaunchWait({ kind: 'acknowledged' });
        finish();
        return false;
      }
      return ack === 'none' && (await waitForEndingAim(refusedAt, current));
    } catch (error) {
      // Electron's lock could not be asked again: nothing is left to wait for.
      deps.log(error);
      finish();
      return false;
    } finally {
      refusal = undefined;
      attempt(() => deps.removeAck());
    }
  }

  async function start(): Promise<void> {
    if (state !== 'idle' || refusal !== undefined) return;
    // A second launch: the first one shows its window (`secondInstance`), and this one starts nothing, reads nothing and writes nothing. A refusal is also what an AIM that is still ending
    // gives (killed or crashed: Windows ends a process asynchronously and keeps its files open last); the ack tells the two apart (`afterRefusal`).
    if (!deps.requestLock() && !(await afterRefusal())) return;
    setState('starting');
    // The mark of an AIM that was killed while it finished a file is not this AIM's: an installer must not wait for it.
    attempt(() => deps.clearFinishing());
    try {
      const startHidden = deps.startHidden === true;
      window = deps.createWindow({ mayClose: visibility.mayClose, holdSessionEnd: visibility.holdSessionEnd, sessionEnded: () => requestStop('other'), pageLost: pageLoss.lost, pageNavigated, page: page.calls, otherDevices: trust.access, logFolder: traySide.logFolder, updates: updateSide.access, stopping: { view: stoppingSide.view, quitNow: stoppingSide.quitNow } }, pageSettings, { hidden: startHidden });
      const tray = traySide.make({ open: visibility.reveal, otherDevices: () => openApp(OTHER_DEVICES_PATH), quit: quitFlow.quitFromTray, checkForUpdates: updateSide.access.check, updateAction: updateSide.access.act });
      // A start the sign-in entry made stays hidden, as after a close that hid it; with no tray there would be no way in, so the window is shown.
      if (startHidden) {
        if (tray === undefined) visibility.reveal();
        else visibility.madeHidden();
      }
      window.showStatus(STARTING_HEADING, STARTING_DETAIL);
      await run(window, attemptId);
    } catch (error) {
      await failStart(error, attemptId);
    }
  }

  /** What another launch asks of this AIM: with `--quit` the orderly stop, with `--hidden` nothing, otherwise the window shown. */
  function onSecondLaunch(argv: readonly string[]): void {
    if (isQuitRequest(argv)) {
      // The installer's quit: the window is brought to the front when a file is being finished, so the person sees why it waits (and may press Quit now).
      // (The silent installer's quit, `--bounded`, has nobody to look at it: it raises nothing.)
      if (!isBoundedQuit(argv)) stoppingSide.frontWhenFinishing();
      // Never an install: this quit is the installer's own step (a person's install of another version, or the updater's silent install), and an install started here
      // would race the one that asked. Only the person's own Quit installs (quit-flow.ts).
      requestStop('other');
    } else if (!isHiddenStart(argv)) visibility.reveal();
  }

  /** Writes the ack of launch `id`. Never rejects (a failing write, or a log that throws, changes nothing else); an ack being written for the id already is that write. */
  function writeAckFor(id: string): Promise<void> {
    const pending = ackWrites.get(id);
    if (pending !== undefined) return pending;
    const write = Promise.resolve()
      .then(() => deps.writeAck(id))
      .catch((error: unknown) => attempt(() => deps.log(error)))
      .finally(() => ackWrites.delete(id));
    ackWrites.set(id, write);
    return write;
  }

  /** Waits until `write` has settled, or `ACK_WRITE_BOUND_MS` have passed (then it says so in the log): the window is not held back for ever by an ack that cannot be written. */
  async function settledOrBound(write: Promise<void>): Promise<void> {
    const timer = new AbortController();
    const bound = deps.clock.sleep(ACK_WRITE_BOUND_MS, timer.signal).then(
      () => true,
      () => false,
    );
    const late = await Promise.race([write.then(() => false), bound]);
    timer.abort();
    if (late) attempt(() => deps.log(new Error(`the ack of a launch was not written within ${ACK_WRITE_BOUND_MS} ms; the window is shown without waiting for it`)));
  }

  /**
   * Another launch told this AIM its id. The ack comes first, before anything is shown or stopped: it is this AIM's word that it was told. It is decided at EVERY ask, because a launch asks again every
   * 500 ms with the same id. An AIM that is stopping acknowledges a launch only while it is finishing a file (one AIM): the window, with its progress and Quit now, is raised at the first
   * ask that is acknowledged and the launch ends by itself. A stopping AIM with no file in flight writes none, and neither does one that has ended: the launch waits for the old AIM's lock and starts
   * (a person who quits and opens AIM again gets an AIM), and a launch asked before the first file was reported is acknowledged at a later ask.
   */
  async function toldOfLaunch(id: string, argv: readonly string[]): Promise<void> {
    const first = seenLaunches.first(id);
    const acknowledging = state !== 'ended' && (!isStopping() || stoppingSide.finishing());
    const writing = acknowledging ? writeAckFor(id) : undefined;
    if (writing === undefined) {
      // Nothing is acknowledged: the first ask acts as it did before, except for a stopping AIM with no file in flight, which has nothing to show a person.
      if (first && !isStopping()) onSecondLaunch(argv);
      return;
    }
    if (!answeredLaunches.first(id)) return;
    await settledOrBound(writing);
    onSecondLaunch(argv);
  }

  return {
    start,
    secondInstance: (argv, additionalData) => {
      const args = argv ?? [];
      const id = launchIdOf(additionalData);
      if (id === undefined) onSecondLaunch(args);
      else void toldOfLaunch(id, args);
    },
    requestStop,
    quit: quitFlow.quitFromTray,
    restartToUpdate: quitFlow.restartToUpdate,
    mayQuit: () => {
      if (state === 'ended' || !busy()) return true;
      requestStop();
      return false;
    },
    windowsClosed: () => {
      if (state !== 'idle') requestStop();
    },
    state: () => state,
    reveal: visibility.reveal,
    openApp,
    windowHidden: visibility.hidden,
    setActivity,
  };
}
