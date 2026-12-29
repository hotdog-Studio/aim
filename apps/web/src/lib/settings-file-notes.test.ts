import { describe, expect, it } from 'vitest';
import { NOTHING_UNTIL_SET, listed, trimmedLines } from './settings-file-notes.ts';

describe('the words about names taken out of a card’s rules', () => {
  it('quotes and joins names: one, two, or many', () => {
    expect(listed(['a'])).toBe('"a"');
    expect(listed(['a', 'b'])).toBe('"a" and "b"');
    expect(listed(['a', 'b', 'c'])).toBe('"a", "b" and "c"');
  });

  it('says one name "is" taken out and several "are", then that the card copies nothing until set when no destination is left', () => {
    expect(trimmedLines(['Backup'], false)).toEqual(['"Backup" is taken out of its rules']);
    expect(trimmedLines(['Backup', 'ghost'], false)).toEqual(['"Backup" and "ghost" are taken out of its rules']);
    expect(trimmedLines(['Backup'], true)).toEqual(['"Backup" is taken out of its rules', 'copies nothing here until set']);
    expect(NOTHING_UNTIL_SET).toBe('copies nothing here until set');
  });

  it('says nothing when no name is taken out', () => {
    expect(trimmedLines([], false)).toEqual([]);
    expect(trimmedLines([], true)).toEqual([]);
  });
});
