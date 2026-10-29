import path from 'node:path';
import { VIDEO_EXTENSIONS, extOf, mediaKindOf, thumbPath } from './media.ts';

describe('extOf', () => {
  it('lower-cases and handles no extension', () => {
    expect(extOf('DCIM/100/A.JPG')).toBe('jpg');
    expect(extOf('DCIM/a.b/NOEXT')).toBe('');
  });
});

describe('mediaKindOf', () => {
  it('is video for every video extension, in any case', () => {
    for (const ext of VIDEO_EXTENSIONS) {
      expect(mediaKindOf(`DCIM/100/CLIP.${ext}`), ext).toBe('video');
      expect(mediaKindOf(`DCIM/100/CLIP.${ext.toUpperCase()}`), ext).toBe('video');
    }
  });

  it('is photo for any other file, one without an extension too', () => {
    expect(mediaKindOf('DCIM/100MSDCF/DSC04512.ARW')).toBe('photo');
    expect(mediaKindOf('DCIM/100/IMG_1.HEIC')).toBe('photo');
    expect(mediaKindOf('DCIM/mp4/NOEXT')).toBe('photo');
    expect(mediaKindOf('')).toBe('photo');
  });
});

describe('thumbPath', () => {
  it('is <configDir>/thumbs/<jobId>/<rowid>.webp', () => {
    expect(thumbPath(path.join('cfg'), 7, 42)).toBe(path.join('cfg', 'thumbs', '7', '42.webp'));
  });
});
