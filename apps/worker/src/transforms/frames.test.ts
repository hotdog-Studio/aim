import { describe, expect, it } from 'vitest';
import type { MediaFile } from '@aim/core/plugins';
import { bestSourceOf, firstShotOf, firstShotSources, isRaw, sourcesOf, stemKey } from './frames.ts';

const photo = (relpath: string, patch: Partial<MediaFile> = {}): MediaFile => ({ path: `/card/${relpath}`, relpath, size: 1, mtime: 0, kind: 'photo', fileRowId: 1, ...patch });

describe('isRaw', () => {
  it('is the scan\'s RAW extension class, in any case', () => {
    expect([isRaw('A/1.NEF'), isRaw('A/1.arw'), isRaw('A/1.DNG'), isRaw('A/1.JPG'), isRaw('A/1.HEIC'), isRaw('A/1')]).toEqual([true, true, true, false, false, false]);
  });
});

describe('the best source of a shot (R687)', () => {
  it('is the RAW member, though its JPEG sorts first by relpath', () => {
    const shot = [photo('A/1.JPG'), photo('A/1.NEF')];
    expect(bestSourceOf(shot).relpath).toBe('A/1.NEF');
    expect(bestSourceOf([...shot].reverse()).relpath).toBe('A/1.NEF');
  });

  it('is the first by relpath when no member is a RAW, and the only member of a lone file', () => {
    expect(bestSourceOf([photo('A/1.JPG'), photo('A/1.HEIC')]).relpath).toBe('A/1.HEIC');
    expect(bestSourceOf([photo('A/2.JPG')]).relpath).toBe('A/2.JPG');
  });

  it('is the first RAW by relpath of a shot with two, and a RAW-named clip is no RAW photo', () => {
    expect(bestSourceOf([photo('A/1.NEF'), photo('A/1.DNG'), photo('A/1.JPG')]).relpath).toBe('A/1.DNG');
    expect(bestSourceOf([photo('A/1.NEF', { kind: 'video' }), photo('A/1.JPG')]).relpath).toBe('A/1.JPG');
  });

  it('lists every member, the RAWs first and each class by relpath', () => {
    expect(sourcesOf([photo('A/1.JPG'), photo('A/1.NEF'), photo('A/1.HEIC'), photo('A/1.DNG')]).map((f) => f.relpath)).toEqual(['A/1.DNG', 'A/1.NEF', 'A/1.HEIC', 'A/1.JPG']);
  });
});

describe('the first shot of a group', () => {
  const group = [photo('A/1.JPG'), photo('A/1.NEF'), photo('A/2.JPG'), photo('A/2.NEF'), photo('B/1.JPG')];

  it('is the files that share the first file\'s folder and stem', () => {
    expect(firstShotOf(group).map((f) => f.relpath)).toEqual(['A/1.JPG', 'A/1.NEF']);
    expect(firstShotOf(group.slice(2)).map((f) => f.relpath)).toEqual(['A/2.JPG', 'A/2.NEF']);
  });

  it('gives the sources a merge copies from, best first, whichever member opens the group', () => {
    expect(firstShotSources(group).map((f) => f.relpath)).toEqual(['A/1.NEF', 'A/1.JPG']);
    expect(firstShotSources([group[1]!, group[0]!, ...group.slice(2)]).map((f) => f.relpath)).toEqual(['A/1.NEF', 'A/1.JPG']);
  });
});

describe('stemKey', () => {
  it('keeps a folder and a name apart, in lower case', () => {
    expect([stemKey('A/IMG_1.JPG'), stemKey('A/img_1.nef'), stemKey('B/IMG_1.JPG')]).toEqual(['a/img_1', 'a/img_1', 'b/img_1']);
  });
});
