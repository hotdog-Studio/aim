// The shell's own log: whole lines appended to one bounded file, never a failure of its own. The file system and the clock are fakes, and one case runs on a real folder.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SHELL_LOG_MAX_BYTES, SHELL_LOG_NAME, createShellLog, errorText, nodeShellLogIo } from './shell-log.ts';
import type { ShellLogIo } from './shell-log.ts';

const FILE = '/data/logs/shell.log';
const AT = new Date('2026-12-04T10:20:30.000Z');

function fakeIo(over: Partial<ShellLogIo> = {}) {
  const calls: string[] = [];
  let size = 0;
  const io: ShellLogIo = {
    makeFolder: (folder) => calls.push(`mkdir ${folder}`),
    append: (file, text) => {
      calls.push(`append ${file} ${JSON.stringify(text)}`);
      size += text.length;
    },
    size: () => size,
    copy: (from, to) => calls.push(`copy ${from} ${to}`),
    empty: (file) => {
      calls.push(`empty ${file}`);
      size = 0;
    },
    ...over,
  };
  return { io, calls, setSize: (next: number) => (size = next) };
}

describe('the shell\'s log', () => {
  it('is named shell.log', () => {
    expect(SHELL_LOG_NAME).toBe('shell.log');
  });

  it('makes the folder once, then appends whole lines that begin with the time', () => {
    const w = fakeIo();
    const log = createShellLog(FILE, w.io, () => AT);
    log.line('aim: ended a leftover AIM that held port 8000: process 4242 (C:\\AIM\\node.exe)');
    log.line('second');
    expect(w.calls).toEqual([
      `mkdir ${path.dirname(FILE)}`,
      `append ${FILE} ${JSON.stringify('2026-12-04T10:20:30.000Z aim: ended a leftover AIM that held port 8000: process 4242 (C:\\AIM\\node.exe)\n')}`,
      `append ${FILE} ${JSON.stringify('2026-12-04T10:20:30.000Z second\n')}`,
    ]);
  });

  it('keeps each entry on one line: a line break or a control character in the text becomes a space', () => {
    const w = fakeIo();
    createShellLog(FILE, w.io, () => AT).line('one\r\ntwo\u0007three  ');
    expect(w.calls.at(-1)).toBe(`append ${FILE} ${JSON.stringify('2026-12-04T10:20:30.000Z one two three\n')}`);
  });

  it('says what failed and what the error said, on one line', () => {
    const w = fakeIo();
    createShellLog(FILE, w.io, () => AT).failure('aim: a settings write failed', new Error('EBUSY: resource busy\n    at somewhere'));
    expect(w.calls.at(-1)).toContain('aim: a settings write failed: Error: EBUSY: resource busy at somewhere\\n');
    expect(errorText('plain')).toBe('plain');
  });

  it('copies the file aside and empties it when it has grown to the bound, and goes on in it', () => {
    const w = fakeIo();
    const log = createShellLog(FILE, w.io, () => AT);
    log.line('first');
    w.setSize(SHELL_LOG_MAX_BYTES - 1);
    log.line('still the same file');
    expect(w.calls.some((call) => call.startsWith('copy'))).toBe(false);
    w.setSize(SHELL_LOG_MAX_BYTES);
    log.line('after the bound');
    expect(w.calls.filter((call) => call.startsWith('copy') || call.startsWith('empty'))).toEqual([`copy ${FILE} ${FILE}.old`, `empty ${FILE}`]);
    expect(w.calls.at(-1)).toContain('after the bound');
  });

  it('never throws, whatever the file system does, and tries the folder again on the next line', () => {
    const makeFolder = vi.fn(() => {
      throw new Error('EACCES');
    });
    const w = fakeIo({ makeFolder });
    const log = createShellLog(FILE, w.io, () => AT);
    expect(() => log.line('a')).not.toThrow();
    expect(() => log.line('b')).not.toThrow();
    expect(makeFolder).toHaveBeenCalledTimes(2);
    const broken = fakeIo({
      append: () => {
        throw new Error('ENOSPC');
      },
    });
    expect(() => createShellLog(FILE, broken.io, () => AT).line('c')).not.toThrow();
  });
});

describe('the shell\'s log on a real folder', () => {
  const folders: string[] = [];
  afterEach(async () => {
    await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
  });

  it('makes the folder and appends, and an old file is copied aside at the bound', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'aim-shell-log-'));
    folders.push(root);
    const file = path.join(root, 'logs', SHELL_LOG_NAME);
    const log = createShellLog(file, nodeShellLogIo, () => AT);
    log.line('first');
    log.line('second');
    expect(await readFile(file, 'utf8')).toBe('2026-12-04T10:20:30.000Z first\n2026-12-04T10:20:30.000Z second\n');
    await writeFile(file, 'x'.repeat(SHELL_LOG_MAX_BYTES));
    log.line('third');
    expect(await readFile(`${file}.old`, 'utf8')).toBe('x'.repeat(SHELL_LOG_MAX_BYTES));
    expect(await readFile(file, 'utf8')).toBe('2026-12-04T10:20:30.000Z third\n');
  });
});
