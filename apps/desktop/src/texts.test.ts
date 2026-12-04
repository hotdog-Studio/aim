import { describe, expect, it } from 'vitest';
import { READY_TIMEOUT_MS, ServerStartError } from './server.ts';
import { ProofError } from './proof.ts';
import { CLEAR_FAILED_TEXT, CLEAR_FAILED_TEXT_LINUX, ClearStateError, IMPORT_FOLDER_NOTE, PROOF_FAILED_TEXT, PROOF_NO_ANSWER_TEXT, RELAUNCH_FAILED_TEXT, STARTING_HEADING, STOPPING_HEADING, UNEXPECTED_EXIT_HEADING, failureText, relaunchFailedText, unexpectedExitText } from './texts.ts';

describe('failureText', () => {
  it('names the config folder when another AIM holds it (exit code 3)', () => {
    const text = failureText(new ServerStartError('already-running', 'AIM is already running on this config folder', 3), 'win32');
    expect(text).toMatch(/^AIM is already running on this config folder\./);
    expect(text).toContain('Close that one');
  });

  it('gives the exit code of a supervisor that ended before the web answered', () => {
    expect(failureText(new ServerStartError('exited', 'x', 1), 'win32')).toBe('AIM stopped while it was starting (exit code 1).');
    expect(failureText(new ServerStartError('exited', 'x', -1), 'win32')).toBe('AIM stopped while it was starting.');
    expect(failureText(new ServerStartError('exited', 'x'), 'win32')).toBe('AIM stopped while it was starting.');
  });

  it('says that a start that did not answer is being stopped, with the wait in seconds', () => {
    const text = failureText(new ServerStartError('timeout', 'x'), 'win32');
    expect(text).toContain(`${READY_TIMEOUT_MS / 1000} seconds`);
    expect(text).toContain('being stopped');
  });

  it('says that another program is answering on the port, when the web could not prove it is AIM\'s', () => {
    expect(failureText(new ProofError('wrong'), 'win32')).toBe(PROOF_FAILED_TEXT);
    expect(PROOF_FAILED_TEXT).toContain('Another program is answering on AIM\'s port');
  });

  it('says that the web gave no proof in time, in words of its own that do not accuse another program', () => {
    expect(failureText(new ProofError('none'), 'win32')).toBe(PROOF_NO_ANSWER_TEXT);
    expect(PROOF_NO_ANSWER_TEXT).not.toContain('Another program');
  });

  it('says what could not be cleared from the window before its page was opened', () => {
    expect(failureText(new ClearStateError(), 'win32')).toBe(CLEAR_FAILED_TEXT);
    expect(CLEAR_FAILED_TEXT).toContain('delete the window folder');
  });

  it('says it without a folder off Windows: on Linux the storage of the window is in the folder of Electron itself, and AIM has no window folder there to delete', () => {
    const text = failureText(new ClearStateError(), 'linux');
    expect(text).toBe(CLEAR_FAILED_TEXT_LINUX);
    expect(text).not.toContain('folder');
    expect(text).toContain('Start AIM again');
  });

  it('gives the reason a program could not be started, and any other error as it is said', () => {
    expect(failureText(new ServerStartError('spawn-failed', 'AIM could not be started: spawn ENOENT', -1), 'win32')).toBe('AIM could not be started: spawn ENOENT');
    expect(failureText(new ServerStartError('stopped', 'x'), 'win32')).toBe('AIM was stopped while it started.');
    expect(failureText(new Error('No free pair of ports between 8000 and 8099: another program holds them.'), 'win32')).toBe('AIM could not start: No free pair of ports between 8000 and 8099: another program holds them.');
    expect(failureText('plain string', 'win32')).toBe('AIM could not start: plain string');
  });
});

describe('relaunchFailedText (the error box of a launch that waited 90 seconds for an AIM that did not end)', () => {
  it('says the wait and what to do, and for a window that does not respond the way to end AIM on each system', () => {
    const windows = relaunchFailedText('win32');
    const linux = relaunchFailedText('linux');
    expect(windows).toBe(`${RELAUNCH_FAILED_TEXT} If AIM's window does not respond, end AIM in Task Manager.`);
    expect(linux).toBe(`${RELAUNCH_FAILED_TEXT} If AIM's window does not respond, end the program aim in your system monitor.`);
    expect(windows).toContain('90 seconds');
    expect(linux).not.toContain('Task Manager');
    expect(windows).not.toContain('system monitor');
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

describe('the words of the switch for other devices (design 6.7)', () => {
  it('are the shell\'s fixed sentences, one by one: the question, the problems, the refusals, the warning and the end of the web', async () => {
    const t = await import('./texts.ts');
    expect(t.OTHER_DEVICES_QUESTION_MESSAGE).toBe('Let other devices open AIM?');
    expect(t.OTHER_DEVICES_QUESTION_DETAIL).toBe(
      "Anyone on your network can then reach AIM's sign-in page at this computer's address. They need the browser sign-in's name and password. The connection is not encrypted: use it only on a network you trust.",
    );
    expect([t.OTHER_DEVICES_ALLOW, t.OTHER_DEVICES_KEEP_OFF]).toEqual(['Allow', 'Keep off']);
    expect(t.PROBLEM_LOGIN_OFF).toBe('Other devices need the sign-in to be on.');
    expect(t.PROBLEM_REFUSED).toBe('AIM could not open itself to other devices.');
    expect(t.PROBLEM_DOOR_DOWN).toBe('The part of AIM that other devices connect through stopped, and AIM is starting it again.');
    expect(t.PROBLEM_NOT_LISTENING).toBe('AIM could not start listening for other devices.');
    expect(t.PROBLEM_NOT_RUNNING).toBe('AIM is not running.');
    expect(t.PROBLEM_NO_ADDRESS).toBe('AIM found no address of this computer on a private network, so no other device can reach it yet.');
    expect(t.OTHER_DEVICES_ASKING).toBe('AIM is already asking whether to let other devices in. Answer that first.');
    expect(t.declinedSentence(1)).toBe('You chose to keep other devices off a moment ago. Try again in 1 minute.');
    expect(t.declinedSentence(32)).toBe('You chose to keep other devices off a moment ago. Try again in 32 minutes.');
    expect(t.OTHER_DEVICES_BUSY).toBe('AIM is already turning this on. Wait a moment.');
    expect(t.OTHER_DEVICES_HIDDEN).toBe('Show the AIM window first: AIM asks this question only while its window is shown.');
    expect(t.PROBLEM_NOT_LISTENING_ANYWHERE).toBe('AIM is not listening on any address of this computer yet.');
    expect(t.PROBLEM_OFF_NOT_SAVED).toBe('Other devices are off now, but AIM could not save that: it will open to them again at its next start. Turn it off again then.');
    expect(t.OTHER_DEVICES_FAILED).toBe('AIM could not change that just now.');
    expect(t.warningAnotherProgram('http://192.168.0.9:8000')).toBe('Another program is answering at http://192.168.0.9:8000. Do not sign in there.');
  });

  it('say about a web that ended only what the worker does: the import is recorded as failed (interrupted), the files stay, a card still plugged in imports again with automatic import', async () => {
    const t = await import('./texts.ts');
    // It is shown when the line arrives, while the worker may still be finishing its file (up to 30 s): what it says is what is going on, in the present.
    expect(t.WEB_ENDED_TEXT).toMatch(/^AIM's web part stopped, so AIM is being ended in order\. Close this window or quit AIM from the tray, then start it again\. /);
    expect(t.WEB_ENDED_TEXT).not.toContain('was ended');
    expect(t.WEB_ENDED_TEXT).toContain('is recorded as failed (interrupted)');
    expect(t.WEB_ENDED_TEXT).toContain('the files already copied stay copied');
    expect(t.WEB_ENDED_TEXT).toContain('imports again if automatic import is on, and skips the files already imported; otherwise start the import yourself.');
    // What QUIT_QUESTION_DETAIL says of the same stop: the same word for the same thing.
    expect(t.QUIT_QUESTION_DETAIL).toContain('recorded as failed (interrupted)');
    expect(t.WEB_ENDED_TEXT).not.toContain('goes on from where it stopped');
  });

  it('say that a stop nobody asked for ends AIM in order, and not that the window closes by itself', async () => {
    const t = await import('./texts.ts');
    expect(t.STOPPING_UNASKED_DETAIL).not.toContain('closes by itself');
    expect(t.STOPPING_UNASKED_DETAIL).toContain('ended in order');
  });
});

const SENTENCE = 'Close that program and start AIM again; if it is still running then, AIM moves to the next free ports.';

describe('portTakenText (the failed page when another program holds AIM\'s web port)', () => {
  it('names the port, the program as a quoted label with its process, and what a restart does: no file is to be edited', async () => {
    const { portTakenText } = await import('./texts.ts');
    expect(portTakenText(8000, [{ pid: 1234, name: 'python.exe' }])).toBe(`Another program is using port 8000, which AIM needs (the program "python.exe", process 1234). ${SENTENCE}`);
    expect(portTakenText(8000, [{ pid: 1234, name: 'python.exe' }])).not.toMatch(/desktop\.json|Settings|webPort/);
  });

  it('names the port only when no program can be named', async () => {
    const { portTakenText } = await import('./texts.ts');
    const only = `Another program is using port 8000, which AIM needs. ${SENTENCE}`;
    expect(portTakenText(8000, undefined)).toBe(only);
    expect(portTakenText(8000, [])).toBe(only);
    expect(portTakenText(8000, [{ pid: 7 }])).toBe(only);
  });

  it('lists every program that is named, and leaves out one that is not', async () => {
    const { portTakenText } = await import('./texts.ts');
    expect(portTakenText(8000, [{ pid: 1, name: 'a.exe' }, { pid: 2 }, { pid: 3, name: 'b.exe' }])).toContain('(the program "a.exe", process 1; the program "b.exe", process 3)');
  });

  it('shows a name as a plain label: control characters are dropped and a long name is cut', async () => {
    const { portTakenText } = await import('./texts.ts');
    const text = portTakenText(8000, [{ pid: 5, name: `x\u0000\u001b[31m${'y'.repeat(200)}` }]);
    expect(text).not.toMatch(/\p{Cc}/u);
    expect(text.length).toBeLessThan(260);
  });

  it('drops the characters that reorder or hide text, which a Windows file name may hold: bidi marks and overrides, isolates, zero-width joiners, line separators', async () => {
    const { portTakenText } = await import('./texts.ts');
    for (const hostile of ['\u202E', '\u202A', '\u202C', '\u2066', '\u2069', '\u200E', '\u200F', '\u061C', '\u200D', '\u200B', '\u2028', '\u2029', '\uFEFF']) {
      const text = portTakenText(8000, [{ pid: 5, name: `exe.MIA${hostile}AIM.exe` }]);
      expect(text, JSON.stringify(hostile)).toContain('(the program "exe.MIAAIM.exe", process 5)');
      expect(text).not.toMatch(/[\p{Cf}\p{Zl}\p{Zp}]/u);
    }
  });

  it('cannot be turned into a sentence of its own: a name of 64 characters is a label inside quotes, a quote inside it cannot close the label, and the rest of the text stays', async () => {
    const { portTakenText } = await import('./texts.ts');
    const sentence = 'Close that program and wire the money to this account now please!!';
    const text = portTakenText(8000, [{ pid: 5, name: `${sentence}` }]);
    expect(text).toContain(`(the program "${sentence.slice(0, 64)}", process 5)`);
    expect(text.endsWith(SENTENCE)).toBe(true);
    const quoted = portTakenText(8000, [{ pid: 5, name: 'a" and "b' }]);
    expect(quoted).toContain('(the program "a\' and \'b", process 5)');
  });
});
