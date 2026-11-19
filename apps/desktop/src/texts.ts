// The words the shell says to the user: the headings of its own pages, why a start did not work, and the sentence about the import folder.
// Plain logic. Everything here is shown as TEXT (the pages set `textContent`), never as markup.
import { ProofError } from './proof.ts';
import { READY_TIMEOUT_MS, ServerStartError } from './server.ts';
import { SettingsReadError } from './settings.ts';

export const STARTING_HEADING = 'Starting AIM…';
export const STARTING_DETAIL = 'The first start takes a little longer: AIM is preparing its database.';

export const STOPPING_HEADING = 'Stopping AIM…';
export const STOPPING_DETAIL = 'AIM is finishing what it is doing. An import that is running is ended in order, which can take up to half a minute. This window closes by itself.';

export const FAILED_HEADING = 'AIM could not start';
export const UNEXPECTED_EXIT_HEADING = 'AIM has stopped';

/** The sentence for Settings when the default import folder was kept out of OneDrive (D119). It is plain on purpose: the docs task quotes it. */
export const IMPORT_FOLDER_NOTE =
  'Your Pictures folder is inside OneDrive, so the default import folder is the AIM folder in your user folder instead: OneDrive would upload your raw photos and video and replace them with online-only placeholders. You can still choose a OneDrive folder yourself.';

/** What the failed page says when the program on AIM's port could not prove it is AIM's own web (design 6.4). */
export const PROOF_FAILED_TEXT =
  "Another program is answering on AIM's port, so AIM did not open its page and sent it nothing. Close that program, or restart the computer, then start AIM again.";

/** What the failed page says when the web gave no proof in time, twice: a slow or hung web, not a stranger (design 6.4). */
export const PROOF_NO_ANSWER_TEXT =
  "AIM's web did not give its proof in time, so AIM did not open its page and sent it nothing. Start AIM again. If this keeps happening, another program may be using AIM's port.";

/** What the failed page says when the window's old service workers and caches could not be cleared before its page was opened (design 6.4). */
export const CLEAR_FAILED_TEXT =
  'AIM could not clear what an earlier visit left in its window, so it did not open its page. Start AIM again. If this keeps happening, close AIM and delete the window folder in its data folder.';

/** What the failed page says when the settings file could not be read: no path and no system message (those are in the log). */
export const SETTINGS_UNREADABLE_TEXT =
  'AIM could not read its settings file, so it did not start. Nothing was changed. Another program, such as a virus scanner, may be holding the file for a moment: start AIM again.';

/** Thrown by the shell's start when the window's session could not be cleared. */
export class ClearStateError extends Error {
  constructor() {
    super('The window\'s stale state could not be cleared');
    this.name = 'ClearStateError';
  }
}

/** Why a start did not end in a server that answers, as the failed page says it. */
export function failureText(error: unknown): string {
  if (error instanceof ProofError) return error.kind === 'wrong' ? PROOF_FAILED_TEXT : PROOF_NO_ANSWER_TEXT;
  if (error instanceof ClearStateError) return CLEAR_FAILED_TEXT;
  if (error instanceof SettingsReadError) return SETTINGS_UNREADABLE_TEXT;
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

// ── The tray (design 6.6) ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export const TRAY_TOOLTIP = 'AIM';
export const TRAY_OPEN = 'Open AIM';
export const TRAY_START_AT_SIGN_IN = 'Start when I sign in';
export const TRAY_OPEN_ON_CARD = 'Open when a card is plugged in';
export const TRAY_OTHER_DEVICES = 'Other devices…';
export const TRAY_LOG_FOLDER = 'Open the log folder';
export const TRAY_QUIT = 'Quit AIM';

/** The menu's second line (design 6.6): by the shell's state, and in `running` the activity text the page gave, or `TRAY_STATUS_IDLE` when there is none. */
export const TRAY_STATUS_STARTING = 'Starting…';
export const TRAY_STATUS_STOPPING = 'Stopping…';
export const TRAY_STATUS_IDLE = 'Idle';

/** The notice shown the first time the window's close hides it (design 6.6). */
export const TRAY_HINT_TITLE = 'AIM is still running';
export const TRAY_HINT_BODY = "AIM stays in the tray so imports keep going. To stop it, choose Quit AIM from the tray icon's menu.";

/**
 * The question Quit asks while an import runs (design 6.6). What the detail says is what the worker does: a stop gives a running import
 * until its next file boundary, up to 30 seconds (`shutdown` in apps/worker/src/lifecycle.ts), and a job still running is then marked
 * failed with the message `interrupted` (`failUnfinished`, lifecycle.ts); at the next start a card or camera still plugged in imports
 * again with `auto_import` on, and the files the interrupted job finished are skipped (docs/operations.md, "Start-up"; the card gate, apps/worker/src/devices-gate.ts).
 */
export const QUIT_QUESTION_TITLE = 'AIM';
export const QUIT_QUESTION_MESSAGE = 'An import is running';
export const QUIT_QUESTION_DETAIL =
  'Quitting ends the import after the file AIM is copying now, which can take up to half a minute, and the import is recorded as failed (interrupted). The files already copied stay copied. The next time AIM starts, a card or camera that is still plugged in imports again if automatic import is on, and skips the files already imported; otherwise start the import yourself.';
export const QUIT_QUESTION_QUIT = 'Quit AIM';
export const QUIT_QUESTION_CANCEL = 'Cancel';
