// The words for the exit code a Windows program leaves when the loader could not start it (Task w3vcrt, Jenkins build 13): 0xC0000135, STATUS_DLL_NOT_FOUND.
// The one seam of the worker is the default head of a SysError (apps/worker/src/sys.ts), through which every failed tool run passes.
import { describe, expect, it } from 'vitest';
import { DLL_NOT_FOUND_WORDS, exitCodeWords, exitedWithCode, exitWordsAfter } from './exit-words.ts';
import { SysError } from './sys.ts';

describe('exitCodeWords', () => {
  it('says what 0xC0000135 is, as an unsigned or a signed 32-bit number, with the hexadecimal kept', () => {
    expect(DLL_NOT_FOUND_WORDS).toBe('Windows could not start it: a DLL it needs is missing (0xC0000135)');
    expect(exitCodeWords(3221225781)).toBe(DLL_NOT_FOUND_WORDS);
    expect(exitCodeWords(-1073741515)).toBe(DLL_NOT_FOUND_WORDS);
  });

  it('says nothing for any other code (an ordinary exit, a signal, another loader status, nothing)', () => {
    for (const code of [0, 1, 2, 127, 255, 3221225477, 3221225786, -1, 3221225782]) expect(exitCodeWords(code)).toBeUndefined();
    expect(exitCodeWords(null)).toBeUndefined();
  });
});

describe('the two phrases the callers build their own texts from', () => {
  it('exitedWithCode keeps the number and adds the words only for 0xC0000135; exitWordsAfter is the words after a colon, or nothing', () => {
    expect(exitedWithCode(3221225781)).toBe(`exited with code 3221225781: ${DLL_NOT_FOUND_WORDS}`);
    expect(exitedWithCode(1)).toBe('exited with code 1');
    expect(exitedWithCode(null)).toBe('exited with code null');
    expect(exitWordsAfter(3221225781)).toBe(`: ${DLL_NOT_FOUND_WORDS}`);
    expect(exitWordsAfter(2)).toBe('');
  });
});

describe('SysError for a program the loader could not start', () => {
  it('reads as what it is and keeps the number', () => {
    const e = new SysError('enfuse', ['--version'], 3221225781, '');
    expect(e.message).toBe('enfuse --version exited with code 3221225781: Windows could not start it: a DLL it needs is missing (0xC0000135)');
    expect(e.code).toBe(3221225781);
    expect(e.kind).toBe('exit');
  });

  it('puts the tool\'s own stderr after the words, as it does after any head', () => {
    expect(new SysError('enfuse', [], 3221225781, 'some text\n').message).toBe('enfuse  exited with code 3221225781: Windows could not start it: a DLL it needs is missing (0xC0000135): some text');
  });

  it('leaves every other exit code, and a reason someone wrote, exactly as it was', () => {
    expect(new SysError('rclone', ['rcd'], 1, 'bind: address already in use').message).toBe('rclone rcd exited with code 1: bind: address already in use');
    expect(new SysError('x', [], 255, '').message).toBe('x  exited with code 255');
    expect(new SysError('x', [], null, '', 'x failed').message).toBe('x failed');
    expect(new SysError('x', [], 3221225781, '', 'its own reason', 'exit').message).toBe('its own reason');
  });
});
