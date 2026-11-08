import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { derivedPath, slug, splitRelpath } from './paths.ts';

const ctx = { workDir: path.join('/work', 'job-1') };
const under = (...parts: string[]): string => path.join(ctx.workDir, ...parts);

describe('derivedPath', () => {
  it('puts an original source at <type>-<instance>/<folders>/<SOURCE EXT>/original/<stem><ext>', () => {
    expect(derivedPath(ctx, 'share', 'a1', { relpath: 'DCIM/100CANON/IMG_0001.JPG' }, '.jpg')).toBe(
      under('share-a1', 'DCIM', '100CANON', 'JPG', 'original', 'IMG_0001.jpg'),
    );
  });

  it('puts a derived source apart by its variant segment', () => {
    expect(derivedPath(ctx, 'share', 'a2', { relpath: 'DCIM/100CANON/IMG_0001.JPG', variant: 'share' }, '.jpg')).toBe(
      under('share-a2', 'DCIM', '100CANON', 'JPG', 'share', 'IMG_0001.jpg'),
    );
  });

  it('keeps an original and a same-extension derived file of one stem apart', () => {
    const original = derivedPath(ctx, 'share', 'a', { relpath: 'D/IMG_1.jpg' }, '.jpg');
    const derived = derivedPath(ctx, 'share', 'a', { relpath: 'D/IMG_1.jpg', variant: 'share' }, '.jpg');
    expect(derived).not.toBe(original);
    expect(path.dirname(derived)).not.toBe(path.dirname(original));
    expect(path.basename(derived)).toBe(path.basename(original));
  });

  it('keeps two instances, two folders and two source extensions of one stem apart', () => {
    const paths = new Set([
      derivedPath(ctx, 'video', 'a', { relpath: 'A/CLIP.MOV' }, '.mp4'),
      derivedPath(ctx, 'video', 'b', { relpath: 'A/CLIP.MOV' }, '.mp4'),
      derivedPath(ctx, 'video', 'a', { relpath: 'B/CLIP.MOV' }, '.mp4'),
      derivedPath(ctx, 'video', 'a', { relpath: 'A/CLIP.AVI' }, '.mp4'),
    ]);
    expect(paths.size).toBe(4);
  });

  it('slugs the instance id, the folders and the variant, and keeps spaces and unicode out of the segments', () => {
    expect(derivedPath(ctx, 'video', 'my inst/ance', { relpath: 'Mon été/Clips 2026/ÀB 01.MOV', variant: 'pro xy' }, '.mp4')).toBe(
      under('video-my_inst_ance', 'Mon_t_', 'Clips_2026', 'MOV', 'pro_xy', 'ÀB 01.mp4'),
    );
  });

  it('keeps every dot of a stem and appends the whole suffix', () => {
    expect(derivedPath(ctx, 'timelapse', 'a', { relpath: 'Sky/frame.0001.final.JPG' }, '.timelapse.mp4')).toBe(
      under('timelapse-a', 'Sky', 'JPG', 'original', 'frame.0001.final.timelapse.mp4'),
    );
    expect(derivedPath(ctx, 'preview-jpeg', 'a', { relpath: 'A.RW2' }, '.right.jpg')).toBe(under('preview-jpeg-a', 'RW2', 'original', 'A.right.jpg'));
  });

  it('uses "noext" for a source without an extension and never climbs out of the work dir', () => {
    expect(derivedPath(ctx, 'metadata', 'a', { relpath: '../../x/./README' }, '.xmp')).toBe(under('metadata-a', 'x', 'noext', 'original', 'README.xmp'));
  });

  it('falls back to a stem of "file" for an empty relpath', () => {
    expect(derivedPath(ctx, 'dng', 'a', { relpath: '' }, '.dng')).toBe(under('dng-a', 'noext', 'original', 'file.dng'));
  });
});

describe('slug and splitRelpath', () => {
  it('replaces every run of characters outside [A-Za-z0-9_.-] with one underscore', () => {
    expect(slug('a b  c/d')).toBe('a_b_c_d');
    expect(slug('v1.2-x_y')).toBe('v1.2-x_y');
  });

  it('splits a relpath into folders, stem and extension', () => {
    expect(splitRelpath('A/B/c.d.RAF')).toEqual({ folders: ['A', 'B'], stem: 'c.d', ext: 'RAF' });
    expect(splitRelpath('c')).toEqual({ folders: [], stem: 'c', ext: '' });
  });
});
