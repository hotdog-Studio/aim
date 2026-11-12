import { describe, expect, it } from 'vitest';
import { splitDuration } from './notifications-ui.ts';

describe('splitDuration', () => {
  it('cuts the worker text at the duration and keeps every character', () => {
    const body = '5 files (13.7 KB) in 1 s.';
    const parts = splitDuration(body);
    expect(parts).toEqual([
      { text: '5 files (13.7 KB) in ', duration: false },
      { text: '1 s', duration: true },
      { text: '.', duration: false },
    ]);
    expect(parts.map((p) => p.text).join('')).toBe(body);
  });

  it('knows the three forms formatDuration writes', () => {
    for (const duration of ['51 s', '4 min 12 s', '1 h 02 min']) {
      const parts = splitDuration(`3 files in ${duration}`);
      expect(parts.filter((p) => p.duration).map((p) => p.text)).toEqual([duration]);
    }
  });

  it('leaves a body with no duration whole, and a word that only starts like one', () => {
    expect(splitDuration('Immich is unreachable')).toEqual([{ text: 'Immich is unreachable', duration: false }]);
    expect(splitDuration('copied in 5 seconds of work')).toEqual([{ text: 'copied in 5 seconds of work', duration: false }]);
  });
});
