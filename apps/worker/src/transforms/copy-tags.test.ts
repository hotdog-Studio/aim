import { describe, expect, it } from 'vitest';
import { copyArgs as mergedCopyArgs } from './merge-common.ts';
import { copyArgs as panoramaCopyArgs } from './panorama.ts';
import { eyeCopyArgs, rawCopyArgs } from './preview-jpeg.ts';
import { exiftoolCopyArgs } from './heif.ts';
import { twinCopyArgs, twinSidecarArgs } from './same-shot.ts';
import { tagsFromFileArgs } from './copy-tags.ts';

/**
 * Task 145 (143): one `tagsFromFileArgs` builds the exiftool argument list of the DNG, the RAW preview, the stereo right eye and the
 * merges. Every caller's list is pinned here as spelt out literally, so folding the copies into one helper could not move a flag.
 */

const PREVIEWS = ['-x', 'JpgFromRaw', '-x', 'PreviewImage', '-x', 'OtherImage', '-x', 'ThumbnailImage'];
const SIZES = ['-x', 'ExifImageWidth', '-x', 'ExifImageHeight', '-x', 'PixelXDimension', '-x', 'PixelYDimension'];

describe('the helper', () => {
  it('copies all tags but the excluded ones, keeps the orientation unless told, and overwrites in place', () => {
    expect(tagsFromFileArgs('/c/a.jpg', { exclude: ['A', 'B'] })).toEqual(['-TagsFromFile', '/c/a.jpg', '-all:all', '-x', 'A', '-x', 'B', '-overwrite_original']);
    expect(tagsFromFileArgs('/c/a.jpg', { exclude: [], orientation: 'keep' })).toEqual(['-TagsFromFile', '/c/a.jpg', '-all:all', '-overwrite_original']);
  });

  it('writes the orientation upright after the exclusions', () => {
    expect(tagsFromFileArgs('/c/a.jpg', { exclude: ['A'], orientation: 1 })).toEqual(['-TagsFromFile', '/c/a.jpg', '-all:all', '-x', 'A', '-Orientation#=1', '-overwrite_original']);
  });
});

describe('every caller keeps its exact argument list', () => {
  it('the RAW preview: previews and sizes out, orientation upright', () => {
    expect(rawCopyArgs('/card/DSC_1.ARW')).toEqual(['-TagsFromFile', '/card/DSC_1.ARW', '-all:all', ...PREVIEWS, ...SIZES, '-Orientation#=1', '-overwrite_original']);
  });

  it('the stereo right eye: previews and sizes out, orientation as it is', () => {
    expect(eyeCopyArgs('/work/L.jpg')).toEqual(['-TagsFromFile', '/work/L.jpg', '-all:all', ...PREVIEWS, ...SIZES, '-overwrite_original']);
  });

  it('a merge: previews and sizes out, the orientation kept or upright', () => {
    expect(mergedCopyArgs('/c/a.jpg')).toEqual(['-TagsFromFile', '/c/a.jpg', '-all:all', ...PREVIEWS, ...SIZES, '-overwrite_original']);
    expect(mergedCopyArgs('/c/a.jpg', 1)).toEqual(['-TagsFromFile', '/c/a.jpg', '-all:all', ...PREVIEWS, ...SIZES, '-Orientation#=1', '-overwrite_original']);
  });

  it('a panorama: the merge copy with the orientation upright', () => {
    expect(panoramaCopyArgs('/c/a.jpg')).toEqual(['-TagsFromFile', '/c/a.jpg', '-all:all', ...PREVIEWS, ...SIZES, '-Orientation#=1', '-overwrite_original']);
  });

  it('the HEIC: sizes out, the ICC profile kept, orientation upright', () => {
    expect(exiftoolCopyArgs('/c/a.heic')).toEqual(['-TagsFromFile', '/c/a.heic', '-all:all', ...SIZES, '-icc_profile', '-Orientation#=1', '-overwrite_original']);
  });

  it('the metadata stamp\'s RAW twin: previews, sizes and orientation out', () => {
    expect(twinCopyArgs('/c/a.nef')).toEqual(['-TagsFromFile', '/c/a.nef', '-all:all', ...PREVIEWS, ...SIZES, '-x', 'Orientation', '-overwrite_original']);
    expect(twinSidecarArgs('/c/a.nef')).toEqual([
      '-wm', 'cg', '-TagsFromFile', '/c/a.nef', '-xmp:all<all', ...PREVIEWS, ...SIZES, '-x', 'Orientation', '-x', 'ImageWidth', '-x', 'ImageHeight', '-overwrite_original',
    ]);
  });
});
