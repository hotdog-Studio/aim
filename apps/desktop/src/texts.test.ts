import { describe, expect, it } from 'vitest';
import { READY_TIMEOUT_MS, ServerStartError } from './server.ts';
import { ProofError } from './proof.ts';
import { CLEAR_FAILED_TEXT, ClearStateError, IMPORT_FOLDER_NOTE, PROOF_FAILED_TEXT, PROOF_NO_ANSWER_TEXT, STARTING_HEADING, STOPPING_HEADING, UNEXPECTED_EXIT_HEADING, failureText, unexpectedExitText } from './texts.ts';

describe('failureText', () => {
  it('names the config folder when another AIM holds it (exit code 3)', () => {
    const text = failureText(new ServerStartError('already-running', 'AIM is already running on this config folder', 3));
    expect(text).toMatch(/^AIM is already running on this config folder\./);
    expect(text).toContain('Close that one');
  });

  it('gives the exit code of a supervisor that ended before the web answered', () => {
    expect(failureText(new ServerStartError('exited', 'x', 1))).toBe('AIM stopped while it was starting (exit code 1).');
    expect(failureText(new ServerStartError('exited', 'x', -1))).toBe('AIM stopped while it was starting.');
    expect(failureText(new ServerStartError('exited', 'x'))).toBe('AIM stopped while it was starting.');
  });

  it('says that a start that did not answer is being stopped, with the wait in seconds', () => {
    const text = failureText(new ServerStartError('timeout', 'x'));
    expect(text).toContain(`${READY_TIMEOUT_MS / 1000} seconds`);
    expect(text).toContain('being stopped');
  });

  it('says that another program is answering on the port, when the web could not prove it is AIM\'s', () => {
    expect(failureText(new ProofError('wrong'))).toBe(PROOF_FAILED_TEXT);
    expect(PROOF_FAILED_TEXT).toContain('Another program is answering on AIM\'s port');
  });

  it('says that the web gave no proof in time, in words of its own that do not accuse another program', () => {
    expect(failureText(new ProofError('none'))).toBe(PROOF_NO_ANSWER_TEXT);
    expect(PROOF_NO_ANSWER_TEXT).not.toContain('Another program');
  });

  it('says what could not be cleared from the window before its page was opened', () => {
    expect(failureText(new ClearStateError())).toBe(CLEAR_FAILED_TEXT);
  });

  it('gives the reason a program could not be started, and any other error as it is said', () => {
    expect(failureText(new ServerStartError('spawn-failed', 'AIM could not be started: spawn ENOENT', -1))).toBe('AIM could not be started: spawn ENOENT');
    expect(failureText(new ServerStartError('stopped', 'x'))).toBe('AIM was stopped while it started.');
    expect(failureText(new Error('No free pair of ports between 8000 and 8099: another program holds them.'))).toBe('AIM could not start: No free pair of ports between 8000 and 8099: another program holds them.');
    expect(failureText('plain string')).toBe('AIM could not start: plain string');
  });
});

describe('the other texts', () => {
  it('says what the supervisor\'s end while AIM ran means', () => {
    expect(unexpectedExitText(9)).toBe('AIM stopped unexpectedly (exit code 9).');
    expect(unexpectedExitText(-1)).toBe('AIM stopped unexpectedly.');
    expect(UNEXPECTED_EXIT_HEADING).toBe('AIM has stopped');
  });

  it('has the two headings of the status page', () => {
    expect(STARTING_HEADING).toBe('Starting AIM…');
    expect(STOPPING_HEADING).toBe('Stopping AIM…');
  });

  it('has the import-folder sentence that says why (D119), plainly', () => {
    expect(IMPORT_FOLDER_NOTE).toContain('OneDrive');
    expect(IMPORT_FOLDER_NOTE).toContain('online-only');
    expect(IMPORT_FOLDER_NOTE).toContain('choose a OneDrive folder');
  });
});
