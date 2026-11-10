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
    const out = derivedPath(ctx, 'video', 'my inst/ance', { relpath: 'Mon été/Clips 2026/ÀB 01.MOV', variant: 'pro xy' }, '.mp4');
    const parts = path.relative(ctx.workDir, out).split(path.sep);
    // A folder that had a character replaced ends in `~<8 hex of the original>` (C4-02); a clean one is as it was.
    expect(parts).toHaveLength(6);
    expect(parts[0]).toBe('video-my_inst_ance');
    expect(parts[1]).toMatch(/^Mon_t_~[0-9a-f]{8}$/);
    expect(parts[2]).toMatch(/^Clips_2026~[0-9a-f]{8}$/);
    expect(parts.slice(3)).toEqual(['MOV', 'pro_xy', 'ÀB 01.mp4']);
  });

  it('keeps two relpaths that differ only outside [A-Za-z0-9._-] apart (C4-02)', () => {
    const folders = ["Kids' party", 'Kids party', 'Kids  party', 'Paris, 2024', 'Paris 2024', 'Zoë', 'Zoé', '東京', '大阪', 'Привет', 'Здравствуйте'];
    const paths = folders.map((folder) => derivedPath(ctx, 'share', 'a', { relpath: `${folder}/IMG_0001.JPG`, variant: undefined }, '.jpg'));
    expect(new Set(paths).size).toBe(folders.length);
    expect(new Set(paths.map((p) => p.toLowerCase())).size).toBe(folders.length);
    // The same relpath is the same path every run, and a clean folder carries no hash.
    expect(derivedPath(ctx, 'share', 'a', { relpath: '東京/IMG_0001.JPG' }, '.jpg')).toBe(paths[7]);
    expect(derivedPath(ctx, 'share', 'a', { relpath: 'DCIM/100CANON/IMG_0001.JPG' }, '.jpg')).toBe(under('share-a', 'DCIM', '100CANON', 'JPG', 'original', 'IMG_0001.jpg'));
  });

  it('keeps a long folder name inside the 240-byte segment cap, suffix included, and apart (C4-02)', () => {
    const base = 'x'.repeat(247);
    const names = [base, `${base}é`, `${base}è`, 'é'.repeat(300), 'y'.repeat(241), 'y'.repeat(240)];
    const segments = names.map((n) => path.relative(ctx.workDir, derivedPath(ctx, 'share', 'a', { relpath: `${n}/IMG.JPG` }, '.jpg')).split(path.sep)[1]!);
    for (const segment of segments) expect(Buffer.byteLength(segment)).toBeLessThanOrEqual(240);
    expect(new Set(segments).size).toBe(names.length);
    // 240 clean bytes are written as they are, 241 are cut and hashed.
    expect(segments[5]).toBe('y'.repeat(240));
    expect(segments[4]).toMatch(/^y{231}~[0-9a-f]{8}$/);
  });

  it('never lets a literal folder name pass for a hashed one, and keeps an extension with non-ASCII letters apart (C4-02)', () => {
    const hashed = path.relative(ctx.workDir, derivedPath(ctx, 'share', 'a', { relpath: 'a b/X.JPG' }, '.jpg')).split(path.sep)[1]!;
    const literal = derivedPath(ctx, 'share', 'a', { relpath: `${hashed}/X.JPG` }, '.jpg');
    expect(literal).not.toBe(derivedPath(ctx, 'share', 'a', { relpath: 'a b/X.JPG' }, '.jpg'));
    const a = derivedPath(ctx, 'share', 'a', { relpath: 'D/X.ÀB' }, '.jpg');
    const b = derivedPath(ctx, 'share', 'a', { relpath: 'D/X.ÉB' }, '.jpg');
    expect(a).not.toBe(b);
  });

  it('keeps every dot of a stem and appends the whole suffix', () => {
    expect(derivedPath(ctx, 'timelapse', 'a', { relpath: 'Sky/frame.0001.final.JPG' }, '.timelapse.mp4')).toBe(
      under('timelapse-a', 'Sky', 'JPG', 'original', 'frame.0001.final.timelapse.mp4'),
    );
    expect(derivedPath(ctx, 'preview-jpeg', 'a', { relpath: 'A.RW2' }, '.right.jpg')).toBe(under('preview-jpeg-a', 'RW2', 'original', 'A.right.jpg'));
  });

  it('uses "@none" for a source without an extension and never climbs out of the work dir', () => {
    expect(derivedPath(ctx, 'metadata', 'a', { relpath: '../../x/./README' }, '.xmp')).toBe(under('metadata-a', 'x', '@none', 'original', 'README.xmp'));
  });

  it('keeps a file without an extension apart from one whose extension is "noext" (ledger 205)', () => {
    const bare = derivedPath(ctx, 'metadata', 'a', { relpath: 'D/README' }, '.xmp');
    const named = derivedPath(ctx, 'metadata', 'a', { relpath: 'D/README.noext' }, '.xmp');
    const upper = derivedPath(ctx, 'metadata', 'a', { relpath: 'D/README.NOEXT' }, '.xmp');
    expect(new Set([bare, named, upper].map((p) => p.toLowerCase())).size).toBe(3);
    expect(path.basename(path.dirname(path.dirname(bare)))).toBe('@none');
  });

  it('falls back to a stem of "file" for an empty relpath', () => {
    expect(derivedPath(ctx, 'dng', 'a', { relpath: '' }, '.dng')).toBe(under('dng-a', '@none', 'original', 'file.dng'));
  });

  it('keeps IMG_1.JPG and IMG_1.jpg apart on a file system that ignores case, and writes an upper-case extension as it is (ledger 270)', () => {
    const upper = derivedPath(ctx, 'video', 'a', { relpath: 'D/IMG_1.JPG' }, '.mp4');
    const lower = derivedPath(ctx, 'video', 'a', { relpath: 'D/IMG_1.jpg' }, '.mp4');
    const mixed = derivedPath(ctx, 'video', 'a', { relpath: 'D/IMG_1.Jpg' }, '.mp4');
    const other = derivedPath(ctx, 'video', 'a', { relpath: 'D/IMG_1.jPg' }, '.mp4');
    expect(new Set([upper, lower, mixed, other].map((p) => p.toLowerCase())).size).toBe(4);
    expect(upper).toBe(under('video-a', 'D', 'JPG', 'original', 'IMG_1.mp4'));
    expect(lower).toBe(under('video-a', 'D', 'jpg@lll', 'original', 'IMG_1.mp4'));
  });

  it('leaves an extension of digits alone and masks only its letters', () => {
    expect(derivedPath(ctx, 'video', 'a', { relpath: 'D/CLIP.360' }, '.mp4')).toBe(under('video-a', 'D', '360', 'original', 'CLIP.mp4'));
    expect(derivedPath(ctx, 'video', 'a', { relpath: 'D/CLIP.3gp' }, '.mp4')).toBe(under('video-a', 'D', '3gp@ll', 'original', 'CLIP.mp4'));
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
