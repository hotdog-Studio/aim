import path from 'node:path';
import { VIDEO_EXTENSIONS, extOf, mediaKindOf, thumbPath } from './media.ts';
import { DEFAULT_EXTENSIONS, parseExtensions } from './settings.ts';

const PRO_VIDEO = ['mxf', 'braw', 'r3d', 'crm', 'nev', 'avi', 'mkv', '3gp', '360'];
const PRO_PHOTO = ['hif', 'mpo', 'gpr', 'iiq', '3fr', 'fff', 'pef', 'nrw', 'srw', 'rwl', 'x3f'];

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

  it.each(PRO_VIDEO)('classifies .%s as video and imports it by default', (ext) => {
    expect(mediaKindOf(`PRIVATE/CLIP/A001.${ext.toUpperCase()}`)).toBe('video');
    expect(parseExtensions(DEFAULT_EXTENSIONS).has(ext)).toBe(true);
  });

  it.each(PRO_PHOTO)('classifies .%s as a photo and imports it by default', (ext) => {
    expect(mediaKindOf(`DCIM/100/IMG_0001.${ext}`)).toBe('photo');
    expect(parseExtensions(DEFAULT_EXTENSIONS).has(ext)).toBe(true);
  });

  it('leaves .ari out: ARRI media needs Codex software to read', () => {
    expect(parseExtensions(DEFAULT_EXTENSIONS).has('ari')).toBe(false);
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
