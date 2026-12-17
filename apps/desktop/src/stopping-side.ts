// The shell's side of the Stopping window (D154, D155): what the supervisor's `finishing` lines make of the page (which file AIM is finishing and how far it is, and Quit now), what the
// tray says meanwhile, and the installer's sign that a file is being finished. Plain logic: the window, the state and the life cycle's calls come in as parameters, and nothing here
// loads Electron.
import { attempt } from './attempt.ts';
import { stoppingViewOf, trayFinishingText } from './finishing.ts';
import type { FinishingLine, StoppingView } from './finishing.ts';
import type { ShellWindow } from './shell-types.ts';

export interface StoppingSideDeps {
  window: () => ShellWindow | undefined;
  /** AIM is stopping and the window shows the Stopping page: the state is `stopping`, or a stop nobody asked for has begun while the app was running. */
  stopping: () => boolean;
  /** The supervisor lives. */
  alive: () => boolean;
  /** Quit now: the line `stop now` to the supervisor (`ServerHandle.quitNow`). */
  quitNow: () => void;
  /** Brings the window to the front. */
  reveal: () => void;
  /** Builds the tray's menu again. */
  refreshTray: () => void;
  /** The supervisor said, once more, that it is finishing a file: the marker the installer's `--quit` reads is made fresh (`finishing-marker.ts`), whatever the window shows. */
  sign: () => void;
  log: (error: unknown) => void;
}

export interface StoppingSide {
  /** The supervisor's `finishing` line (already checked): the window's view and the tray's text follow it. */
  onFinishing: (line: FinishingLine) => void;
  /** The view the window shows now: none until a file is being finished. */
  view: () => StoppingView | undefined;
  /** Quit now, pressed on the Stopping page: true when it was taken (a file is being finished, AIM is stopping, the supervisor lives, and it was not asked before). */
  quitNow: () => boolean;
  /** The tray's status line while a file is being finished, none otherwise. */
  trayText: () => string | undefined;
  /** A file is being finished: the supervisor has reported one in this stop. */
  finishing: () => boolean;
  /** A launch asked for the stop (`AIM.exe --quit`, the installer): the window comes to the front once for the stop, when a file is first reported as being finished, so the person sees why it waits. */
  frontWhenFinishing: () => void;
}

export function createStoppingSide(deps: StoppingSideDeps): StoppingSide {
  /** The newest report, none until a file is being finished. */
  let last: FinishingLine | undefined;
  /** How many views were made: each is newer than the one before. */
  let count = 0;
  /** What the tray said at the last refresh. */
  let trayShown: string | undefined;
  let quitAsked = false;
  let front = false;
  /** The window was brought forward for this stop: it is done once, however often the launch that asked for the stop asks again. */
  let fronted = false;
  /** The view the window shows now, once there is one. */
  let current: StoppingView | undefined;

  /** Makes the next view and gives it to the window; a window that cannot be told is no failure of the shell. */
  function show(line: FinishingLine): void {
    count += 1;
    current = stoppingViewOf(line, count, quitAsked);
    const view = current;
    attempt(() => deps.window()?.showStopping(view));
  }

  function onFinishing(line: FinishingLine): void {
    attempt(deps.sign);
    if (!deps.stopping()) return;
    last = line;
    // After Quit now the window says AIM is stopping now, and what the supervisor reports after it is no news.
    if (!quitAsked) show(line);
    const text = trayText();
    if (text !== trayShown) {
      trayShown = text;
      attempt(deps.refreshTray);
    }
    if (front) {
      front = false;
      fronted = true;
      attempt(deps.reveal);
    }
  }

  function quitNow(): boolean {
    if (last === undefined || quitAsked || !deps.stopping() || !deps.alive()) return false;
    try {
      deps.quitNow();
    } catch (error) {
      attempt(() => deps.log(error));
      return false;
    }
    quitAsked = true;
    show(last);
    return true;
  }

  function trayText(): string | undefined {
    return last === undefined ? undefined : trayFinishingText(last.files);
  }

  return {
    onFinishing,
    view: () => current,
    quitNow,
    trayText,
    finishing: () => last !== undefined,
    frontWhenFinishing: () => {
      if (!fronted) front = true;
    },
  };
}
