import path from 'node:path';
import { AUDIO_EXTENSIONS, CAMERA_ROOTS, VIDEO_EXTENSIONS, extOf, isCameraPath, mediaKindOf, thumbPath, thumbStorePath } from './media.ts';
import { DEFAULT_EXTENSIONS, THUMB_SIZE_MAX, THUMB_SIZE_MIN, parseExtensions } from './settings.ts';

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

describe('thumbStorePath', () => {
  const sum = 'ab0123456789abcdef0123456789abcd';

  it('is <configDir>/thumbs/by-checksum/<size>/<first two characters>/<checksum>.webp', () => {
    expect(sum).toHaveLength(32);
    expect(thumbStorePath('cfg', 160, sum)).toBe(path.join('cfg', 'thumbs', 'by-checksum', '160', 'ab', `${sum}.webp`));
  });

  it('takes the smallest and the largest size a setting allows', () => {
    expect(thumbStorePath('cfg', THUMB_SIZE_MIN, sum)).toBe(path.join('cfg', 'thumbs', 'by-checksum', '64', 'ab', `${sum}.webp`));
    expect(thumbStorePath('cfg', THUMB_SIZE_MAX, sum)).toBe(path.join('cfg', 'thumbs', 'by-checksum', '512', 'ab', `${sum}.webp`));
  });

  it.each([
    { why: 'upper case', checksum: sum.toUpperCase() },
    { why: '31 characters', checksum: sum.slice(1) },
    { why: '33 characters', checksum: `${sum}0` },
    { why: 'holding ../', checksum: `../../../etc/passwd${sum}`.slice(0, 32) },
    { why: 'a path', checksum: `ab/${sum.slice(3)}` },
    { why: 'empty', checksum: '' },
  ])('throws a RangeError for a checksum that is $why', ({ checksum }) => {
    expect(() => thumbStorePath('cfg', 160, checksum)).toThrow(RangeError);
  });

  it.each([63, 513, 160.5, 0, -160, Number.NaN, Number.POSITIVE_INFINITY])('throws a RangeError for the size %s', (size) => {
    expect(() => thumbStorePath('cfg', size, sum)).toThrow(RangeError);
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

describe('audio files', () => {
  it.each(['wav', 'bwf', 'flac', 'mp3', 'm4a'])('classifies .%s as audio in any case and imports it by default', (ext) => {
    expect(mediaKindOf(`FOLDER01/ZOOM0001.${ext.toUpperCase()}`)).toBe('audio');
    expect(mediaKindOf(`FOLDER01/zoom0001.${ext}`)).toBe('audio');
    expect(parseExtensions(DEFAULT_EXTENSIONS).has(ext)).toBe(true);
  });

  it('lists exactly the audio extensions the default list carries', () => {
    expect([...AUDIO_EXTENSIONS].sort((a, b) => a.localeCompare(b))).toEqual(['bwf', 'flac', 'm4a', 'mp3', 'wav']);
  });

  it('keeps mp4 a video although m4a is audio', () => {
    expect(mediaKindOf('DCIM/100/CLIP.MP4')).toBe('video');
  });
});

describe('recorder camera roots', () => {
  it.each(['FOLDER01/ZOOM0001.WAV', 'FOLDER10/ZOOM0002.WAV', 'STEREO/FOLDER01/ZOOM0001.WAV', '4CH/FOLDER01/ZOOM0001.WAV', 'MULTI/FOLDER01/ZOOM0001/ZOOM0001_Tr1.WAV'])(
    'accepts %s',
    (relpath) => {
      expect(isCameraPath(relpath)).toBe(true);
    },
  );

  it.each(['MUSIC/DR_0001.wav', 'Music/Artist/Song.mp3', 'SOUND/DR_0001.wav'])('refuses %s: a music player or a stick with a Music folder is no recorder', (relpath) => {
    expect(isCameraPath(relpath)).toBe(false);
  });

  it('refuses FOLDER11: Zoom numbers its folders 01 to 10', () => {
    expect(isCameraPath('FOLDER11/ZOOM0001.WAV')).toBe(false);
  });

  it('keeps every root at two segments at most: the mounted-card probe looks one level below the root', () => {
    expect(CAMERA_ROOTS.every((root) => root.split('/').length <= 2)).toBe(true);
  });
});
