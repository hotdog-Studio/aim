// The window's visibility and close: whether it is hidden or shown, what a close does in each state, the hint the first hide gives, and
// the put-back of a window a question had to show. Plain logic: the window, the state, the tray and the settings come in as parameters, and nothing
// here loads Electron.
//
// With a tray, closing the window while AIM starts or runs HIDES it and AIM goes on; while AIM stops the close is refused, and a failed start or run
// ends the app once no server lives. Without a tray every close stops AIM, as it did before the tray existed.
import { attempt } from './attempt.ts';
import type { Notice } from './notify.ts';
import type { SettingsStore } from './settings-store.ts';
import type { ShellState, ShellWindow, StopReason } from './shell-types.ts';
import { TRAY_HINT_BODY, TRAY_HINT_TITLE } from './texts.ts';
import type { TrayHandle } from './tray.ts';

export interface WindowVisibilityDeps {
  window: () => ShellWindow | undefined;
  state: () => ShellState;
  /** The tray, when the system gave one: a hide is only for a window that has one to come back by. */
  tray: () => TrayHandle | undefined;
  /** AIM is mid-way: a server lives, or the start is still on its way to making one. */
  busy: () => boolean;
  /** Asks AIM to stop in order and quits the app when the supervisor has exited. */
  requestStop: (reason?: StopReason) => void;
  store: SettingsStore;
  /** Shows a notice; where Windows' balloon goes is the tray. */
  notify: (notice: Notice, tray: TrayHandle | undefined) => void;
  log: (error: unknown) => void;
}

export interface WindowVisibility {
  /** Shows the window (restored, in front), whether it was hidden or not. */
  reveal: () => void;
  /** Whether the window was hidden by a close and not shown since. */
  hidden: () => boolean;
  /** The window was made hidden (a start with `--hidden` that has a tray): it counts as hidden by a close, so the tray's Open AIM shows it. */
  madeHidden: () => void;
  /**
   * For a question that needs the window in front: shows it and answers with what puts it back. The window is hidden again, unless something else showed it
   * meanwhile, only when it was hidden before and the tray and the state still say a hidden window has a way back.
   */
  showForQuestion: () => () => void;
  /**
   * The window's close. With a tray, while AIM starts or runs, the window is hidden and AIM goes on; while it stops the close is refused
   * and a failed start or run ends the app once no server lives, as without a tray.
   */
  mayClose: () => boolean;
  /** The system asks whether the session may end: true holds the shut-down back, and the orderly stop has been asked. */
  holdSessionEnd: (reasons: readonly string[]) => boolean;
}

export function createWindowVisibility(deps: WindowVisibilityDeps): WindowVisibility {
  /** The window was hidden by a close and has not been shown since. */
  let hidden = false;
  /** How many times the window has been shown: a question that was asked on a hidden window puts it back only if nothing showed it meanwhile. */
  let revealCount = 0;
  /** The first-hide hint has been decided for this run (shown, or the file says it was shown before), or is being decided. */
  let hintDecided = false;

  function reveal(): void {
    hidden = false;
    revealCount++;
    attempt(() => deps.window()?.reveal());
  }

  /** Hides the window; the page in it keeps running. */
  function hide(): void {
    hidden = true;
    attempt(() => deps.window()?.hide());
  }

  /** After a question that changed nothing: the window the question showed is hidden again, unless something else showed it meanwhile. */
  function putBack(wasHidden: boolean, revealedAt: number): void {
    const state = deps.state();
    if (wasHidden && revealCount === revealedAt && deps.tray() !== undefined && (state === 'starting' || state === 'running')) {
      hide();
    }
  }

  function showForQuestion(): () => void {
    const wasHidden = hidden;
    reveal();
    const revealedAt = revealCount;
    return () => putBack(wasHidden, revealedAt);
  }

  /**
   * The first time a close hides the window, a notice says AIM is still running in the tray, and the settings remember it was said. A
   * settings file that cannot be read cannot say whether it was: the notice is shown all the same, once in this run, and nothing is written
   * (the next run decides again from the file); one that cannot be written has shown it, and it may show again another day. Neither stops the hide.
   */
  const notifyHint = (): void => attempt(() => deps.notify({ title: TRAY_HINT_TITLE, body: TRAY_HINT_BODY }, deps.tray()));

  async function showHint(): Promise<void> {
    if (hintDecided) return;
    hintDecided = true;
    let shownBefore = false;
    try {
      shownBefore = (await deps.store.read()).trayHintShown;
    } catch (error) {
      deps.log(error);
      notifyHint();
      return;
    }
    if (shownBefore) return;
    notifyHint();
    await deps.store.update({ trayHintShown: true }).catch((error: unknown) => deps.log(error));
  }

  function hideWindow(): void {
    hide();
    void showHint();
  }

  function mayClose(): boolean {
    const state = deps.state();
    if (deps.tray() !== undefined && (state === 'starting' || state === 'running')) {
      hideWindow();
      return false;
    }
    if (!deps.busy()) return true;
    // A close that quits AIM is the person's own quit.
    deps.requestStop('quit');
    return false;
  }

  function holdSessionEnd(reasons: readonly string[]): boolean {
    if (!deps.busy()) return false;
    // The system is going down: whatever is ready is not installed now.
    deps.requestStop('other');
    return !reasons.includes('critical');
  }

  return {
    reveal,
    hidden: () => hidden,
    madeHidden: () => {
      hidden = true;
    },
    showForQuestion,
    mayClose,
    holdSessionEnd,
  };
}
