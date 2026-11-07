import path from 'node:path';
import { CAMERA_ROOTS, VIDEO_EXTENSIONS, extOf, isCameraPath, mediaKindOf, thumbPath } from './media.ts';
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

describe('isCameraPath', () => {
  it.each(CAMERA_ROOTS)('accepts a file under %s, in any letter case', (root) => {
    expect(isCameraPath(`${root}/CLIP/C0001.MP4`)).toBe(true);
    expect(isCameraPath(`${root.toLowerCase()}/clip/c0001.mp4`)).toBe(true);
  });

  it('lists at least the known camera roots', () => {
    expect(CAMERA_ROOTS).toEqual(expect.arrayContaining(['DCIM', 'PRIVATE/M4ROOT', 'PRIVATE/AVCHD', 'XDROOT', 'CONTENTS']));
  });

  it('accepts a file under a RED .RDM folder, in any letter case', () => {
    expect(isCameraPath('A001_C001_0101XX.RDM/A001_C001_0101XX.RDC/A001_C001_0101XX_001.R3D')).toBe(true);
    expect(isCameraPath('a001_c001_0101xx.rdm/a.r3d')).toBe(true);
  });

  it('accepts a Blackmagic .braw file at the top level', () => {
    expect(isCameraPath('Pocket4K_2026-11-07_1042_C0001.braw')).toBe(true);
    expect(isCameraPath('POCKET.BRAW')).toBe(true);
  });

  it('refuses a .braw file in a folder that is not a camera root', () => {
    expect(isCameraPath('Backup/POCKET.braw')).toBe(false);
  });

  it('refuses media outside the camera roots', () => {
    expect(isCameraPath('Backup/2026/IMG_1.JPG')).toBe(false);
  });

  it('refuses a top-level media file', () => {
    expect(isCameraPath('REC001.MP4')).toBe(false);
  });

  it('refuses PRIVATE without a known folder below it', () => {
    expect(isCameraPath('PRIVATE/OTHER/CLIP.MP4')).toBe(false);
  });

  it('refuses a folder name that only starts like a root', () => {
    expect(isCameraPath('DCIM2/100/A.JPG')).toBe(false);
  });

  it('refuses a file that is itself named like a root', () => {
    expect(isCameraPath('DCIM')).toBe(false);
  });

  it('refuses a root name that is not at the top', () => {
    expect(isCameraPath('Backup/DCIM/100/A.JPG')).toBe(false);
  });
});
