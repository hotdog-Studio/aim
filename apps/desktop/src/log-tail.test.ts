import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOG_TAIL_LINES, MAX_LINE_CHARS, readLogTail, tailOf } from './log-tail.ts';

describe('tailOf', () => {
  it('keeps the last lines, in order, without the empty one at the end', () => {
    expect(tailOf('a\nb\nc\nd\n', 2, false)).toEqual(['c', 'd']);
    expect(tailOf('a\r\nb\r\n', 5, false)).toEqual(['a', 'b']);
    expect(tailOf('', 5, false)).toEqual([]);
  });

  it('drops the first line of a cut read, which may be a part of one', () => {
    expect(tailOf('rt of a line\nb\nc\n', 5, true)).toEqual(['b', 'c']);
  });

  it('keeps a cut read that is one line, cut to the longest line: a log that ends in one long line is not empty', () => {
    expect(tailOf('x'.repeat(5000), 3, true)).toEqual([`${'x'.repeat(MAX_LINE_CHARS)}…`]);
    expect(tailOf('part of a line', 3, true)).toEqual(['part of a line']);
    expect(tailOf('part of a line\n', 3, true)).toEqual(['part of a line']);
  });

  it('cuts a long line and removes control characters, so a line is text and nothing else', () => {
    const [line] = tailOf(`${'x'.repeat(MAX_LINE_CHARS + 50)}\n`, 1, false);
    expect(line).toHaveLength(MAX_LINE_CHARS + 1);
    expect(line?.endsWith('…')).toBe(true);
    expect(tailOf('a\u0000b\u001B[31mred\u0007\tkept\u007F\n', 1, false)).toEqual(['ab[31mred\tkept']);
  });

  it('leaves markup as it is: a line is shown as text, never turned into anything', () => {
    expect(tailOf('<img src=x onerror=alert(1)>\n', 1, false)).toEqual(['<img src=x onerror=alert(1)>']);
  });
});

describe('readLogTail', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'aim-log-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('is the last lines of the file', async () => {
    const file = path.join(dir, 'aim.log');
    const lines = Array.from({ length: 100 }, (_, index) => `line ${index + 1}`);
    await writeFile(file, `${lines.join('\n')}\n`, 'utf8');
    const tail = await readLogTail(file);
    expect(tail).toHaveLength(LOG_TAIL_LINES);
    expect(tail.at(-1)).toBe('line 100');
    expect(tail[0]).toBe(`line ${100 - LOG_TAIL_LINES + 1}`);
  });

  it('is every line of a short file, and a name with a space and a non-ASCII letter works', async () => {
    const folder = path.join(dir, 'José Müller');
    await mkdir(folder);
    const file = path.join(folder, 'aim.log');
    await writeFile(file, 'one\ntwo\n', 'utf8');
    expect(await readLogTail(file)).toEqual(['one', 'two']);
  });

  it('reads only the end of a big file, and does not take a part of a line for a line', async () => {
    const file = path.join(dir, 'big.log');
    const body = Array.from({ length: 5000 }, (_, index) => `entry number ${index}`).join('\n');
    await writeFile(file, `${body}\n`, 'utf8');
    const tail = await readLogTail(file, 3);
    expect(tail).toEqual(['entry number 4997', 'entry number 4998', 'entry number 4999']);
  });

  it('shows the end of a file whose last line is longer than what is read, and of one with no line break at all', async () => {
    const file = path.join(dir, 'long.log');
    await writeFile(file, `first\n${'y'.repeat(200_000)}`, 'utf8');
    const tail = await readLogTail(file);
    expect(tail).toHaveLength(1);
    expect(tail[0]).toBe(`${'y'.repeat(MAX_LINE_CHARS)}…`);
    const bare = path.join(dir, 'bare.log');
    await writeFile(bare, 'z'.repeat(300_000), 'utf8');
    expect(await readLogTail(bare)).toHaveLength(1);
  });

  it('is nothing for a file that is not there, and for one that is a folder', async () => {
    expect(await readLogTail(path.join(dir, 'missing.log'))).toEqual([]);
    expect(await readLogTail(dir)).toEqual([]);
  });
});
