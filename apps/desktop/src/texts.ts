// The words the shell says to the user: the headings of its own pages, why a start did not work, and the sentence about the import folder.
// Plain logic. Everything here is shown as TEXT (the pages set `textContent`), never as markup.
import type { DesktopPlatform } from './paths.ts';
import { ProofError } from './proof.ts';
import { READY_TIMEOUT_MS, ServerStartError } from './server.ts';
import { SettingsReadError } from './settings.ts';
import type { UpdateState } from './updates.ts';

export const STARTING_HEADING = 'Starting AIM…';
export const STARTING_DETAIL = 'The first start takes a little longer: AIM is preparing its database.';

/** What the starting page says while an earlier run of AIM is still stopping and holds the config folder (`previous-run.ts`). */
export const PREVIOUS_RUN_DETAIL = 'Another run of AIM is still using this settings folder, most likely the previous run, still stopping. AIM waits up to a minute and starts by itself when the folder is free.';

export const STOPPING_HEADING = 'Stopping AIM…';
export const STOPPING_DETAIL = 'AIM is stopping. A file that is being copied is finished first, however long that takes, so that no file is lost. This window closes by itself.';

/** Quit now: the button the Stopping window offers while a file is being finished, what it costs in a few words, and what the window says once it was pressed. */
export const QUIT_NOW_LABEL = 'Quit now';
export const QUIT_NOW_COST = 'Stops AIM at once. The file being copied is not finished: AIM removes the half copy and copies the file again next time.';
export const QUIT_NOW_ASKED = 'Stopping now. This window closes by itself.';

export const FAILED_HEADING = 'AIM could not start';
export const UNEXPECTED_EXIT_HEADING = 'AIM has stopped';

/** The heading, and what the failed page says, for a window whose page died or did not load again and again while AIM itself still runs (`page-loss.ts`). */
export const PAGE_LOST_HEADING = "AIM's window stopped working";
export const PAGE_LOST_TEXT = 'AIM itself is still running, and an import that is running goes on until you close this window. Then start AIM again.';

/**
 * A launch that was refused the single-instance lock and got no word from a running AIM: the holder is an AIM that is still ending. The box says so and offers one button;
 * the launch starts by itself when the lock is free. After 90 seconds it says `relaunchFailedText` (a message box) and ends with exit 1.
 */
export const STILL_CLOSING_TITLE = 'AIM';
export const STILL_CLOSING_MESSAGE = 'AIM is still closing';
export const STILL_CLOSING_DETAIL = 'A previous AIM is still ending. This one starts as soon as it has.';
export const STILL_CLOSING_CANCEL = 'Cancel';
export const RELAUNCH_FAILED_TEXT = 'AIM could not start: a previous AIM did not finish closing within 90 seconds. Wait a moment, then start AIM again.';
/** What to do when the AIM that did not end is hung, as the system names it (the error box adds it after `RELAUNCH_FAILED_TEXT`). */
export const RELAUNCH_UNRESPONSIVE_WINDOWS = "If AIM's window does not respond, end AIM in Task Manager.";
/** The Linux sentence names the program, not a pid: a launch that waited has no way to know the pid of the window that does not answer. */
export const RELAUNCH_UNRESPONSIVE_LINUX = "If AIM's window does not respond, end the program aim in your system monitor.";

/** The error box of a launch that waited the 90 seconds for an AIM that did not end, with the sentence for a window that does not respond on `platform`. */
export function relaunchFailedText(platform: DesktopPlatform): string {
  return `${RELAUNCH_FAILED_TEXT} ${platform === 'win32' ? RELAUNCH_UNRESPONSIVE_WINDOWS : RELAUNCH_UNRESPONSIVE_LINUX}`;
}

/** The sentence for Settings when the default import folder was kept out of OneDrive (Windows only: the rule is Windows'). It is plain on purpose: the docs task quotes it. */
export const IMPORT_FOLDER_NOTE =
  'Your Pictures folder is inside OneDrive, so the default import folder is the AIM folder in your user folder instead: OneDrive would upload your raw photos and video and replace them with online-only placeholders. You can still choose a OneDrive folder yourself.';

/** What the failed page says when the program on AIM's port could not prove it is AIM's own web. */
export const PROOF_FAILED_TEXT =
  "Another program is answering on AIM's port, so AIM did not open its page and sent it nothing. Close that program, or restart the computer, then start AIM again.";

/** What the failed page says when the web gave no proof in time, twice: a slow or hung web, not a stranger. */
export const PROOF_NO_ANSWER_TEXT =
  "AIM's web did not give its proof in time, so AIM did not open its page and sent it nothing. Start AIM again. If this keeps happening, another program may be using AIM's port.";

/** What the failed page says when the window's old service workers and caches could not be cleared before its page was opened; the window's storage has a folder of its own in AIM's data folder. */
export const CLEAR_FAILED_TEXT =
  'AIM could not clear what an earlier visit left in its window, so it did not open its page. Start AIM again. If this keeps happening, close AIM and delete the window folder in its data folder.';

/** What the failed page says when the settings file could not be read: no path and no system message (those are in the log). */
export const SETTINGS_UNREADABLE_TEXT =
  'AIM could not read its settings file, so it did not start. Nothing was changed. Another program, such as a virus scanner, may be holding the file for a moment: start AIM again.';

/** The same on Linux, without the virus scanner. */
export const SETTINGS_UNREADABLE_TEXT_LINUX =
  'AIM could not read its settings file, so it did not start. Nothing was changed. Another program may be holding the file for a moment: start AIM again.';

/** Thrown by the shell's start when the window's session could not be cleared. */
export class ClearStateError extends Error {
  constructor() {
    super('The window\'s stale state could not be cleared');
    this.name = 'ClearStateError';
  }
}

/** Why a start did not end in a server that answers, as the failed page says it on `platform`. */
export function failureText(error: unknown, platform: DesktopPlatform): string {
  if (error instanceof ProofError) return error.kind === 'wrong' ? PROOF_FAILED_TEXT : PROOF_NO_ANSWER_TEXT;
  if (error instanceof ClearStateError) return CLEAR_FAILED_TEXT;
  if (error instanceof SettingsReadError) return platform === 'win32' ? SETTINGS_UNREADABLE_TEXT : SETTINGS_UNREADABLE_TEXT_LINUX;
  if (error instanceof ServerStartError) {
    switch (error.reason) {
      case 'already-running':
        return 'AIM is already running on this config folder. Another AIM, in a window, in the system tray or started from a console, holds it. Close that one, then start this one again.';
      case 'exited':
        return error.exitCode === undefined || error.exitCode < 0 ? 'AIM stopped while it was starting.' : `AIM stopped while it was starting (exit code ${error.exitCode}).`;
      case 'timeout':
        return `AIM did not answer within ${READY_TIMEOUT_MS / 1000} seconds and is being stopped.`;
      case 'spawn-failed':
        return error.message;
      case 'stopped':
        return 'AIM was stopped while it started.';
    }
  }
  return `AIM could not start: ${error instanceof Error ? error.message : String(error)}`;
}

/** What it means when the server ends while AIM was running (it crashed, or something ended it). */
export function unexpectedExitText(exitCode: number): string {
  return exitCode < 0 ? 'AIM stopped unexpectedly.' : `AIM stopped unexpectedly (exit code ${exitCode}).`;
}

// ── The tray ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export const TRAY_TOOLTIP = 'AIM';
export const TRAY_OPEN = 'Open AIM';
export const TRAY_START_AT_SIGN_IN = 'Start when I sign in';
export const TRAY_SHOW_WINDOW_AT_SIGN_IN = 'Show the window at sign-in';
export const TRAY_OPEN_ON_CARD = 'Open when a card is plugged in';
export const TRAY_OTHER_DEVICES = 'Other devices…';
export const TRAY_LOG_FOLDER = 'Open the log folder';
export const TRAY_CHECK_FOR_UPDATES = 'Check for updates';
export const TRAY_QUIT = 'Quit AIM';

/**
 * The tray's update item, and the button of the same words in Settings: restart to install an update that is downloaded, download one that is offered, or (for a copy that
 * cannot install itself) open the release page. None when there is nothing for the person to do.
 */
export function updateItemText(state: UpdateState): string | undefined {
  if (state.kind === 'ready') return `Restart to update to AIM ${state.version}`;
  if (state.kind !== 'available') return undefined;
  return state.canInstall ? `Update to AIM ${state.version}` : `Get AIM ${state.version}`;
}

/** The notification that says an update is downloaded and ready. */
export const updateReadyTitle = (version: string): string => `AIM ${version} is ready`;

/** What it says next: with automatic updates on, a stop installs it; with them off, only the person's own restart does. */
export function updateReadyBody(autoUpdate: boolean): string {
  return autoUpdate ? 'AIM updates when you next quit AIM, or now with "Restart to update".' : 'AIM updates when you choose "Restart to update".';
}

/** What the page says under "Start when I sign in" when the system would not change AIM's start-up entry (the switch shows what the system has). */
export const START_ENTRY_REFUSED = "Windows did not let AIM change its start-up entry, so the switch shows what Windows has. Check Settings, Apps, Startup, and try again.";
/** The same on Linux, which names no Windows thing. */
export const START_ENTRY_REFUSED_LINUX = 'The system did not let AIM change its start-up entry, so the switch shows what the system has. Try again.';

/** The sentence under the switch when the start-up entry was refused, for `platform`. */
export function startEntryRefusedText(platform: DesktopPlatform): string {
  return platform === 'win32' ? START_ENTRY_REFUSED : START_ENTRY_REFUSED_LINUX;
}

/** What the page says under "Show AIM in the applications menu" when the system would not let AIM change its menu entry (the switch shows what the system has). */
export const MENU_ENTRY_REFUSED = 'The system did not let AIM change its menu entry, so the switch shows what the system has. Try again.';

/** The line AIM writes to its logs at every start whose Chromium sandbox is off (Linux: the system does not let AIM use it). */
export const SANDBOX_OFF_LINE = "Chromium's sandbox is off on this system";

/** The lines the start writes about the sandbox: one when it is off, none when it is on. */
export function sandboxLines(off: boolean): string[] {
  return off ? [SANDBOX_OFF_LINE] : [];
}

/** What the page says when the file manager could not open the log folder (the real text is logged in the main process). */
export const LOG_FOLDER_FAILED = 'AIM could not open the log folder.';

/** The menu's second line: by the shell's state, and in `running` the activity text the page gave, or `TRAY_STATUS_IDLE` when there is none. */
export const TRAY_STATUS_STARTING = 'Starting…';
export const TRAY_STATUS_STOPPING = 'Stopping…';
export const TRAY_STATUS_IDLE = 'Idle';

/** The notice shown the first time the window's close hides it. */
export const TRAY_HINT_TITLE = 'AIM is still running';
export const TRAY_HINT_BODY = "AIM stays in the tray so imports keep going. To stop it, choose Quit AIM from the tray icon's menu.";

/**
 * The question Quit asks while an import runs. What the detail says is what the worker does: a stop waits for the file in flight to land, however long
 * that takes (`shutdown` in apps/worker/src/lifecycle.ts), and the job is then marked failed with the message `interrupted` (`failUnfinished`, lifecycle.ts); at the next
 * start a card or camera still plugged in imports again with `auto_import` on, and the files the interrupted job finished are skipped (docs/operations.md, "Start-up"; the card
 * gate, apps/worker/src/devices-gate.ts). Quit now, which the Stopping window offers, is the way out of a long wait.
 */
export const QUIT_QUESTION_TITLE = 'AIM';
export const QUIT_QUESTION_MESSAGE = 'An import is running';
export const QUIT_QUESTION_DETAIL =
  'Quitting first finishes the file AIM is copying now, however long that takes, and then ends the import, which is recorded as failed (interrupted). The files already copied stay copied. The next time AIM starts, a card or camera that is still plugged in imports again if automatic import is on, and skips the files already imported; otherwise start the import yourself. While AIM finishes the file, its window offers Quit now, which stops at once.';
export const QUIT_QUESTION_QUIT = 'Quit AIM';
export const QUIT_QUESTION_CANCEL = 'Cancel';

// ── The right-click menu ──────────────────────────────────────────────────────────────────────────────────────────────

/** The labels of the window's right-click menu: only these, and no developer tools, new window, Save as, search, share or spelling item. */
export const MENU_UNDO = 'Undo';
export const MENU_CUT = 'Cut';
export const MENU_COPY = 'Copy';
export const MENU_PASTE = 'Paste';
export const MENU_SELECT_ALL = 'Select all';
export const MENU_COPY_LINK = 'Copy link';
export const MENU_OPEN_IN_BROWSER = 'Open in browser';
export const MENU_BACK = 'Back';
export const MENU_FORWARD = 'Forward';
export const MENU_RELOAD = 'Reload';

// ── Other devices ────────────────────────────────────────────────────────────────────────────────────────────────────

/** The question the switch asks before AIM opens to other devices: fixed text of the shell, never the page's. Keep off is the default and the one Escape gives. */
export const OTHER_DEVICES_QUESTION_TITLE = 'AIM';
export const OTHER_DEVICES_QUESTION_MESSAGE = 'Let other devices open AIM?';
export const OTHER_DEVICES_QUESTION_DETAIL =
  "Anyone on your network can then reach AIM's sign-in page at this computer's address. They need the browser sign-in's name and password. The connection is not encrypted: use it only on a network you trust.";
export const OTHER_DEVICES_ALLOW = 'Allow';
export const OTHER_DEVICES_KEEP_OFF = 'Keep off';

/** What the page is told is wrong (`OtherDevicesState.problem`): one fixed sentence chosen by the shell, never the text of an error or of the supervisor's line. */
export const PROBLEM_LOGIN_OFF = 'Other devices need the sign-in to be on.';
export const PROBLEM_REFUSED = 'AIM could not open itself to other devices.';
export const PROBLEM_DOOR_DOWN = 'The part of AIM that other devices connect through stopped, and AIM is starting it again.';
export const PROBLEM_NOT_LISTENING = 'AIM could not start listening for other devices.';
export const PROBLEM_NOT_RUNNING = 'AIM is not running.';
export const PROBLEM_NO_ADDRESS = 'AIM found no address of this computer on a private network, so no other device can reach it yet.';
/** The door found addresses and holds none of them (every bind failed): the warnings for the ones another program holds are shown beside this. */
export const PROBLEM_NOT_LISTENING_ANYWHERE = 'AIM is not listening on any address of this computer yet.';
/** The switch was turned off and the settings file could not say so: the door is closed, but the next start would open it again. */
export const PROBLEM_OFF_NOT_SAVED = 'Other devices are off now, but AIM could not save that: it will open to them again at its next start. Turn it off again then.';

/** Why a call to the switch was refused (the call rejects with the sentence). */
export const OTHER_DEVICES_ASKING = 'AIM is already asking whether to let other devices in. Answer that first.';
export const OTHER_DEVICES_BUSY = 'AIM is already turning this on. Wait a moment.';
export const OTHER_DEVICES_HIDDEN = 'Show the AIM window first: AIM asks this question only while its window is shown.';
/** After a Keep off the question is not asked again for a while (a minute, doubling at each Keep off up to 32 minutes): `minutes` is what is left, rounded up. */
export const declinedSentence = (minutes: number): string => `You chose to keep other devices off a moment ago. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
export const OTHER_DEVICES_FAILED = 'AIM could not change that just now.';

/** The warning for an address another program already answers at (`{url}` is replaced by the address the person would type). */
export const warningAnotherProgram = (url: string): string => `Another program is answering at ${url}. Do not sign in there.`;

/** The detail of the page shown while an unasked stop (a signal, the worker's end) runs: the window is not closed by the shell then. */
export const STOPPING_UNASKED_DETAIL = 'AIM is being ended in order. A file that is being copied is finished first, however long that takes, so that no file is lost.';

/**
 * What the failed page says when AIM's web part ended and the supervisor ended AIM with it. It is shown when the line arrives, while the worker may
 * still be finishing the file it is copying, so it speaks in the present. What the worker does with the import is what the quit question says
 * (`QUIT_QUESTION_DETAIL`): a stop gives it until its file boundary, then it is recorded as failed (interrupted), and the next start imports a card or camera that is
 * still plugged in again when automatic import is on, skipping the files already imported; otherwise the person starts the import.
 */
export const WEB_ENDED_TEXT =
  "AIM's web part stopped, so AIM is being ended in order. Close this window or quit AIM from the tray, then start it again. An import that was running is being ended and is recorded as failed (interrupted); the files already copied stay copied. The next time AIM starts, a card or camera that is still plugged in imports again if automatic import is on, and skips the files already imported; otherwise start the import yourself.";

// ── AIM's web port is taken ───────────────────────────────────────────────────────────────────────────────────

/** The longest program name the page shows: what the system says a program is called is not the shell's to trust to any length. */
const MAX_PROGRAM_NAME = 64;

/** What the failed page says to do: a restart is what frees the port (an own leftover is ended at the start, anything else is stepped around), so no file is to be edited. */
const PORT_TAKEN_ADVICE = 'Close that program and start AIM again; if it is still running then, AIM moves to the next free ports.';

/** The characters a name may not carry onto the page: controls, the format characters that reorder or hide text (bidi marks, overrides and isolates, joiners) and the line separators. */
const UNSAFE_IN_NAME = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * What the failed page says when AIM's web port is held by a program that is not a leftover AIM of the user's own (which is ended instead): the port, the program when the
 * system named it as a quoted label (`name`, process `pid`), and what a restart does. The reason replaces `WEB_ENDED_TEXT` and the old proof text only in this case; the log's
 * last lines stay below it. A name comes from the system and may be anything a file name can be, so it is shown as a label: stripped of control, format (bidi, joiner) and
 * separator characters, a quote in it made harmless, cut to 64 characters, and quoted, so it cannot pose as a sentence of its own or turn the rest of the text round.
 */
export function portTakenText(port: number, holders: readonly { pid: number; name?: string }[] | undefined): string {
  const named = (holders ?? []).flatMap(({ pid, name }) => {
    const shown = [...(name ?? '').replaceAll(UNSAFE_IN_NAME, '').replaceAll('"', "'").trim()].slice(0, MAX_PROGRAM_NAME).join('').trim();
    return shown === '' ? [] : [`the program "${shown}", process ${pid}`];
  });
  const who = named.length === 0 ? '' : ` (${named.join('; ')})`;
  return `Another program is using port ${port}, which AIM needs${who}. ${PORT_TAKEN_ADVICE}`;
}
