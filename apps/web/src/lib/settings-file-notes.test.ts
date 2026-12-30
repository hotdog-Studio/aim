import { describe, expect, it } from 'vitest';
import { NOTHING_UNTIL_SET, listed, networkReason, switchedOffNote, trimmedCardsLine, trimmedLines } from './settings-file-notes.ts';

describe('the words about what a card’s rules no longer use', () => {
  it('quotes and joins names: one, two, or many', () => {
    expect(listed(['a'])).toBe('"a"');
    expect(listed(['a', 'b'])).toBe('"a" and "b"');
    expect(listed(['a', 'b', 'c'])).toBe('"a", "b" and "c"');
  });

  it('says "no longer uses" with the names, one or many, then that the card sends its files nowhere until a destination is picked when none is left', () => {
    expect(trimmedLines(['Backup'], false)).toEqual(['no longer uses "Backup"']);
    expect(trimmedLines(['Backup', 'ghost'], false)).toEqual(['no longer uses "Backup" and "ghost"']);
    expect(trimmedLines(['A', 'B', 'C'], false)).toEqual(['no longer uses "A", "B" and "C"']);
    expect(trimmedLines(['Backup'], true)).toEqual(['no longer uses "Backup"', 'sends its files nowhere until you pick a destination']);
    expect(NOTHING_UNTIL_SET).toBe('sends its files nowhere until you pick a destination');
  });

  it('folds the new cards that lose a destination or a transform into one line, in the singular for one', () => {
    expect(trimmedCardsLine(1)).toBe('1 loses a destination or a transform from its rules');
    expect(trimmedCardsLine(3)).toBe('3 lose a destination or a transform from their rules');
  });

  it('gives the advice of a network folder’s reason in brackets, and follows "comes in switched off: " on a row', () => {
    expect(networkReason('//nas/photos')).toBe('//nas/photos is a network folder, which AIM did not look for (switch it on in Settings)');
    expect(switchedOffNote(networkReason('//nas/photos'))).toBe('comes in switched off: //nas/photos is a network folder, which AIM did not look for (switch it on in Settings)');
  });

  it('says nothing when no name is taken out', () => {
    expect(trimmedLines([], false)).toEqual([]);
    expect(trimmedLines([], true)).toEqual([]);
  });
});
