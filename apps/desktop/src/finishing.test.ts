import { formatBytes as appFormatBytes } from '@aim/core/notifications';
import { describe, expect, it } from 'vitest';
import { announceText, finishingText, formatBytes, sizesText, trayFinishingText } from './finishing.ts';
import type { FinishingLine } from './finishing.ts';

const line = (patch: Partial<FinishingLine> = {}): FinishingLine => ({ type: 'finishing', file: 'BIG_0001.MOV', bytesDone: 3_200_000_000, bytesTotal: 8_000_000_000, files: 1, ...patch });

describe('formatBytes writes sizes the way the app does', () => {
  it('gives the same text as the web and the notifications for every kind of size', () => {
    const sizes = [0, 1, 512, 999, 1000, 1500, 99_949, 99_950, 999_499, 999_500, 1_000_000, 3_200_000_000, 8_000_000_000, 1.5e12, 1e15, 2e18, -5, Number.NaN, Number.POSITIVE_INFINITY];
    for (const size of sizes) expect(formatBytes(size), String(size)).toBe(appFormatBytes(size));
  });
});

describe('sizesText: how far a file is', () => {
  it('names the unit on both values, also when it is the same one (D163)', () => {
    expect(sizesText(3_200_000_000, 8_000_000_000)).toBe('3.2 GB of 8 GB');
    expect(sizesText(950_000_000, 8_000_000_000)).toBe('950 MB of 8 GB');
    expect(sizesText(0, 8_000_000_000)).toBe('0 B of 8 GB');
    expect(sizesText(0, 0)).toBe('0 B of 0 B');
  });

  it('says what is done when the total is not known', () => {
    expect(sizesText(3_200_000_000, null)).toBe('3.2 GB done');
    expect(sizesText(0, null)).toBe('0 B done');
  });

  it('never says more done than the whole', () => {
    expect(sizesText(9_000_000_000, 8_000_000_000)).toBe('8 GB of 8 GB');
  });
});

describe('finishingText: the line the Stopping window shows (D155)', () => {
  it('names the file and how far it is', () => {
    expect(finishingText(line())).toBe('Finishing BIG_0001.MOV (3.2 GB of 8 GB)');
    expect(finishingText(line({ bytesTotal: null }))).toBe('Finishing BIG_0001.MOV (3.2 GB done)');
  });

  it('says how many files there are when there are several, and names the one with the most left', () => {
    expect(finishingText(line({ files: 3 }))).toBe('Finishing 3 files. The one with most left is BIG_0001.MOV (3.2 GB of 8 GB)');
  });

  it('says "a file" when no name is left of it', () => {
    expect(finishingText(line({ file: '' }))).toBe('Finishing a file (3.2 GB of 8 GB)');
    expect(finishingText(line({ file: '', files: 2 }))).toBe('Finishing 2 files. The one with most left is a file (3.2 GB of 8 GB)');
  });
});

describe('announceText: what a screen reader is told', () => {
  it('names the file and the count and no sizes, so it changes when the file does and not twice a second', () => {
    const first = announceText(line());
    expect(first).toBe('Finishing BIG_0001.MOV.');
    expect(announceText(line({ bytesDone: 4_000_000_000 }))).toBe(first);
    expect(announceText(line({ bytesDone: 4_000_000_000, bytesTotal: null }))).toBe(first);
    expect(announceText(line({ file: 'BIG_0002.MOV' }))).not.toBe(first);
    expect(announceText(line({ files: 3 }))).toBe('Finishing 3 files, the one with most left is BIG_0001.MOV.');
    expect(announceText(line({ file: '' }))).toBe('Finishing a file.');
  });
});

describe('trayFinishingText: the tray menu\'s status line while a file is finished', () => {
  it('says that AIM is finishing a file, or how many', () => {
    expect(trayFinishingText(1)).toBe('Finishing a file…');
    expect(trayFinishingText(3)).toBe('Finishing 3 files…');
  });
});
