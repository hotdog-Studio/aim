// Quit and the questions: Quit from the tray, with its question while an import runs, and the question for other devices. Both
// questions are the window's native dialogs, asked on the window with the window in front, and put away again when they changed nothing. Plain
// logic: the window, the state and the life cycle's calls come in as parameters, and nothing here loads Electron.
import type { ShellState, ShellWindow, StopReason } from './shell-types.ts';
import type { WindowVisibility } from './window-visibility.ts';

export interface QuitFlowDeps {
  window: () => ShellWindow | undefined;
  state: () => ShellState;
  /** The page said AIM is doing something (an import runs). */
  activityShown: () => boolean;
  /** AIM is mid-way: a server lives, or the start is still on its way to making one. */
  busy: () => boolean;
  /** Asks AIM to stop in order and quits the app when the supervisor has exited; `reason` says why. */
  requestStop: (reason: StopReason) => void;
  visibility: Pick<WindowVisibility, 'reveal' | 'showForQuestion'>;
  log: (error: unknown) => void;
}

export interface QuitFlow {
  /** Quit AIM from the tray: asks first while an import runs; then the stop is asked as everywhere else. Never rejects. */
  quitFromTray: () => Promise<void>;
  /** Restart to update: the same question as Quit, under the same conditions, then the stop for the update. Never rejects. */
  restartToUpdate: () => Promise<void>;
  /** The native question for other devices, on the window and in front: true when the user chose Allow. A window that is gone, and a dialog that fails, reject. */
  askOtherDevices: () => Promise<boolean>;
}

export function createQuitFlow(deps: QuitFlowDeps): QuitFlow {
  /** A question is open, the quit question or the one for other devices: a second Quit asks nothing more, and a second question for other devices is refused. */
  let open = false;
  /** A question that could not be shown was answered with Cancel: the next Quit of the run asks nothing, so a person can always quit. */
  let quitUnasked = false;

  /**
   * Shows the window for a question, asks it, and puts the window back when the answer changed nothing (a refusal) or the dialog failed. `whenFailed`
   * says what a dialog that fails means: it runs first, then the window is put back; it returns the answer, or throws. Only one question is open at a time: another
   * rejects, with nothing shown.
   */
  async function askOnShownWindow(ask: () => Promise<boolean>, whenFailed: (error: unknown) => boolean): Promise<boolean> {
    if (open) throw new Error('a question is already open');
    open = true;
    try {
      const putBack = deps.visibility.showForQuestion();
      try {
        const answer = await ask();
        if (!answer) putBack();
        return answer;
      } catch (error) {
        try {
          return whenFailed(error);
        } finally {
          putBack();
        }
      }
    } finally {
      open = false;
    }
  }

  /** The question, on the window (shown for it). True when the user chose Quit AIM. Cancel, and a dialog that fails, change nothing. */
  function confirmQuit(question: ShellWindow): Promise<boolean> {
    return askOnShownWindow(
      () => question.askToQuit(),
      (error) => {
        deps.log(error);
        // The question could not be shown: nothing changes now, and the next Quit asks nothing, so that a person can always quit.
        quitUnasked = true;
        return false;
      },
    );
  }

  /** Asks the question while an import runs, and then asks the stop for `reason`: what Quit and a restart to update have in common. */
  async function stopAfterQuestion(reason: StopReason): Promise<void> {
    if (deps.state() === 'ended') return;
    // A question is open already: the window is brought forward to it, and nothing more is asked.
    if (open) {
      deps.visibility.reveal();
      return;
    }
    const window = deps.window();
    if (deps.state() === 'running' && deps.activityShown() && window !== undefined) {
      if (quitUnasked) quitUnasked = false;
      else if (!(await confirmQuit(window))) return;
    }
    // The app may have ended while the question was open.
    if (deps.state() === 'ended') return;
    // The window shows the stopping page, until the supervisor has exited and the app quits.
    if (deps.busy()) deps.visibility.reveal();
    deps.requestStop(reason);
  }

  const quitFromTray = (): Promise<void> => stopAfterQuestion('quit');
  const restartToUpdate = (): Promise<void> => stopAfterQuestion('update-restart');

  function askOtherDevices(): Promise<boolean> {
    const window = deps.window();
    if (window === undefined) return Promise.reject(new Error('there is no window'));
    return askOnShownWindow(
      () => window.askOtherDevices(),
      (error) => {
        throw error;
      },
    );
  }

  return { quitFromTray, restartToUpdate, askOtherDevices };
}
