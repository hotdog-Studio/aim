// byCodePoint, the e2e suite's one comparator (SW-A-10). Vitest runs this file in the web project
// (vitest.config.ts does not exclude cypress/ for the web project).
import { describe, expect, it } from 'vitest';
import { byCodePoint } from './code-point.ts';

describe('byCodePoint', () => {
  it('puts every capital before every lower-case letter, which localeCompare does not', () => {
    expect(['a.txt', 'B.txt', 'A.txt', 'b.txt'].toSorted(byCodePoint)).toEqual(['A.txt', 'B.txt', 'a.txt', 'b.txt']);
    expect('a'.localeCompare('B')).toBeLessThan(0);
  });

  it('puts punctuation by its code, a dot before a digit and a digit before a letter', () => {
    expect(['2026/b', '.aim-done/x', '2026/a', 'basic/y'].toSorted(byCodePoint)).toEqual([
      '.aim-done/x',
      '2026/a',
      '2026/b',
      'basic/y',
    ]);
  });

  it('puts a prefix before the longer string, first, and equal strings tie', () => {
    expect(byCodePoint('DSC1', 'DSC10')).toBeLessThan(0);
    expect(byCodePoint('DSC10', 'DSC1')).toBeGreaterThan(0);
    expect(byCodePoint('same', 'same')).toBe(0);
  });

  it('compares a character outside the BMP by its code point, not by its surrogate pair', () => {
    // U+1F600 is 0xD83D 0xDE00 in UTF-16, which a code-unit compare puts before U+FF21; by code point it is after.
    const emoji = '\u{1F600}';
    const fullwidthA = 'Ａ';
    expect(emoji < fullwidthA).toBe(true);
    expect(byCodePoint(emoji, fullwidthA)).toBeGreaterThan(0);
    expect([emoji, fullwidthA].toSorted(byCodePoint)).toEqual([fullwidthA, emoji]);
  });
});
