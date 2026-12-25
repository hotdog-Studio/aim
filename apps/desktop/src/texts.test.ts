import { describe, expect, it } from 'vitest';
import { READY_TIMEOUT_MS, ServerStartError } from './server.ts';
import { ProofError } from './proof.ts';
import { SettingsReadError } from './settings.ts';
import * as texts from './texts.ts';
import type { UpdateState } from './updates.ts';
import {
  CLEAR_FAILED_TEXT,
  ClearStateError,
  IMPORT_FOLDER_NOTE,
  PROOF_FAILED_TEXT,
  PROOF_NO_ANSWER_TEXT,
  RELAUNCH_FAILED_TEXT,
  RELAUNCH_UNRESPONSIVE_LINUX,
  RELAUNCH_UNRESPONSIVE_WINDOWS,
  SETTINGS_UNREADABLE_TEXT,
  SETTINGS_UNREADABLE_TEXT_LINUX,
  START_ENTRY_REFUSED,
  START_ENTRY_REFUSED_LINUX,
  STARTING_HEADING,
  STOPPING_HEADING,
  UNEXPECTED_EXIT_HEADING,
  failureText,
  relaunchFailedText,
  startEntryRefusedText,
  unexpectedExitText,
} from './texts.ts';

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

  it('gives the reason a program could not be started, and any other error as it is said', () => {
    expect(failureText(new ServerStartError('spawn-failed', 'AIM could not be started: spawn ENOENT', -1), 'win32')).toBe('AIM could not be started: spawn ENOENT');
    expect(failureText(new ServerStartError('stopped', 'x'), 'win32')).toBe('AIM was stopped while it started.');
    expect(failureText(new Error('No free pair of ports between 8000 and 8099: another program holds them.'), 'win32')).toBe('AIM could not start: No free pair of ports between 8000 and 8099: another program holds them.');
    expect(failureText('plain string', 'win32')).toBe('AIM could not start: plain string');
  });
});

describe('relaunchFailedText (the error box of a launch that waited 90 seconds for an AIM that did not end)', () => {
  it('says the wait and what to do, and for a window that does not respond the way to end AIM', () => {
    const windows = relaunchFailedText('win32');
    expect(windows).toBe(`${RELAUNCH_FAILED_TEXT} If AIM's window does not respond, end AIM in Task Manager.`);
    expect(windows).toContain('90 seconds');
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

  it('has the import-folder sentence that says why, plainly', () => {
    expect(IMPORT_FOLDER_NOTE).toContain('OneDrive');
    expect(IMPORT_FOLDER_NOTE).toContain('online-only');
    expect(IMPORT_FOLDER_NOTE).toContain('choose a OneDrive folder');
  });
});

describe('the words of the updates in the tray and the notification', () => {
  it('has the tray item that checks, and the update item by state', () => {
    expect(texts.TRAY_CHECK_FOR_UPDATES).toBe('Check for updates');
    expect(texts.updateItemText({ kind: 'ready', version: '1.20.4' })).toBe('Restart to update to AIM 1.20.4');
    expect(texts.updateItemText({ kind: 'available', version: '1.20.4', canInstall: true })).toBe('Update to AIM 1.20.4');
    expect(texts.updateItemText({ kind: 'available', version: '1.20.4', canInstall: false })).toBe('Get AIM 1.20.4');
  });

  it('has no update item when there is nothing to do: off, idle, checking, downloading, preparing and failed', () => {
    const states: UpdateState[] = [{ kind: 'off' }, { kind: 'idle' }, { kind: 'idle', lastCheck: 5 }, { kind: 'checking' }, { kind: 'downloading', version: '1.20.4', percent: 40 }, { kind: 'preparing', version: '1.20.4' }, { kind: 'failed', what: 'check', message: 'no network' }];
    for (const state of states) expect(texts.updateItemText(state), state.kind).toBeUndefined();
  });

  it('says in the notification what is ready, and what happens next by the switch', () => {
    expect(texts.updateReadyTitle('1.20.4')).toBe('AIM 1.20.4 is ready');
    expect(texts.updateReadyBody(true)).toBe('AIM updates when you next quit AIM, or now with "Restart to update".');
    expect(texts.updateReadyBody(false)).toBe('AIM updates when you choose "Restart to update".');
  });
});

describe('the words of the switch for other devices', () => {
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

  it('say, in the Stopping window, that a file is finished first and no file is lost, with no time of 30 seconds, and what Quit now costs in a few words', async () => {
    const t = await import('./texts.ts');
    for (const text of [t.STOPPING_DETAIL, t.STOPPING_UNASKED_DETAIL]) {
      expect(text).toContain('however long that takes');
      expect(text).not.toMatch(/half a minute|30 s/);
    }
    expect(t.QUIT_NOW_LABEL).toBe('Quit now');
    expect(t.QUIT_NOW_COST).toBe('Stops AIM at once. The file being copied is not finished: AIM removes the half copy and copies the file again next time.');
    expect(t.QUIT_NOW_ASKED).toContain('Stopping now');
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

/** The words that name a Windows thing: none may reach a person on Linux. */
const WINDOWS_WORDS = /windows|task manager|onedrive|firewall/i;

describe('the texts on Linux', () => {
  it('the relaunch box says the wait and how to end a hung AIM in the system monitor', () => {
    const linux = relaunchFailedText('linux');
    expect(RELAUNCH_UNRESPONSIVE_LINUX).toBe("If AIM's window does not respond, end the program aim in your system monitor.");
    expect(linux).toBe(`${RELAUNCH_FAILED_TEXT} ${RELAUNCH_UNRESPONSIVE_LINUX}`);
    expect(linux).toContain('90 seconds');
    expect(linux).not.toContain('Task Manager');
  });

  it('the relaunch box on Windows is the same as ever', () => {
    expect(RELAUNCH_UNRESPONSIVE_WINDOWS).toBe("If AIM's window does not respond, end AIM in Task Manager.");
    expect(relaunchFailedText('win32')).toBe(`${RELAUNCH_FAILED_TEXT} ${RELAUNCH_UNRESPONSIVE_WINDOWS}`);
  });

  it('a window that could not be cleared has the one text on both systems: the window\'s storage is in AIM\'s data folder on both', () => {
    expect(failureText(new ClearStateError(), 'linux')).toBe(CLEAR_FAILED_TEXT);
    expect(failureText(new ClearStateError(), 'win32')).toBe(CLEAR_FAILED_TEXT);
  });

  it('an unreadable settings file names no virus scanner on Linux, and Windows keeps its sentence', () => {
    const error = new SettingsReadError('/home/anna/.local/share/AIM/desktop.json', new Error('EACCES'));
    expect(failureText(error, 'win32')).toBe(SETTINGS_UNREADABLE_TEXT);
    expect(failureText(error, 'linux')).toBe(SETTINGS_UNREADABLE_TEXT_LINUX);
    expect(SETTINGS_UNREADABLE_TEXT_LINUX).toContain('Nothing was changed');
    expect(SETTINGS_UNREADABLE_TEXT_LINUX).not.toContain('virus scanner');
  });

  it('a refused start entry has its own sentence on Linux, and Windows keeps its own', () => {
    expect(startEntryRefusedText('win32')).toBe(START_ENTRY_REFUSED);
    expect(startEntryRefusedText('linux')).toBe(START_ENTRY_REFUSED_LINUX);
    expect(START_ENTRY_REFUSED).toContain('Windows');
  });

  it('a refused menu entry says that the switch shows what the system has', () => {
    expect(texts.MENU_ENTRY_REFUSED).toBe('The system did not let AIM change its menu entry, so the switch shows what the system has. Try again.');
  });

  it('the sandbox line is told once when the sandbox is off and not at all when it is on', () => {
    expect(texts.SANDBOX_OFF_LINE).toBe("Chromium's sandbox is off on this system");
    expect(texts.sandboxLines(true)).toEqual([texts.SANDBOX_OFF_LINE]);
    expect(texts.sandboxLines(false)).toEqual([]);
  });

  it('no text a person on Linux can be shown names Windows, Task Manager, OneDrive or a firewall', () => {
    // Windows only by what they say: the OneDrive note (the OneDrive rule is Windows' alone), the Windows relaunch sentence and the Windows start-entry sentence.
    const windowsOnly = new Set<string>(['IMPORT_FOLDER_NOTE', 'RELAUNCH_UNRESPONSIVE_WINDOWS', 'START_ENTRY_REFUSED']);
    const shown: Array<[string, string]> = [];
    for (const [name, value] of Object.entries(texts)) {
      if (typeof value === 'string' && !windowsOnly.has(name)) shown.push([name, value]);
    }
    shown.push(
      ['relaunchFailedText', relaunchFailedText('linux')],
      ['startEntryRefusedText', startEntryRefusedText('linux')],
      ['portTakenText', texts.portTakenText(8000, [{ pid: 12, name: 'nginx' }])],
      ['declinedSentence', texts.declinedSentence(3)],
      ['warningAnotherProgram', texts.warningAnotherProgram('http://192.168.1.5:8000')],
      ['unexpectedExitText', unexpectedExitText(9)],
      ['updateReadyTitle', texts.updateReadyTitle('1.20.4')],
      ['updateItemText(ready)', texts.updateItemText({ kind: 'ready', version: '1.20.4' }) ?? ''],
      ['updateItemText(available)', texts.updateItemText({ kind: 'available', version: '1.20.4', canInstall: true }) ?? ''],
      ['updateItemText(available, read-only)', texts.updateItemText({ kind: 'available', version: '1.20.4', canInstall: false }) ?? ''],
    );
    for (const error of [
      new ProofError('wrong'),
      new ProofError('none'),
      new ClearStateError(),
      new SettingsReadError('/x', new Error('EACCES')),
      new Error('plain'),
      ...(['already-running', 'exited', 'timeout', 'spawn-failed', 'stopped'] as const).map((reason) => new ServerStartError(reason, 'x', 1)),
    ]) {
      shown.push([`failureText(${error.name})`, failureText(error, 'linux')]);
    }
    expect(shown.length).toBeGreaterThan(40);
    for (const [name, value] of shown) expect(value, name).not.toMatch(WINDOWS_WORDS);
  });
});
