// The words the shell says to the user: the headings of its own pages, why a start did not work, and the sentence about the import folder.
// Plain logic. Everything here is shown as TEXT (the pages set `textContent`), never as markup.
import { ProofError } from './proof.ts';
import { READY_TIMEOUT_MS, ServerStartError } from './server.ts';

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

/** Why a start did not end in a server that answers, as the failed page says it. */
export function failureText(error: unknown): string {
  if (error instanceof ProofError) return PROOF_FAILED_TEXT;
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
