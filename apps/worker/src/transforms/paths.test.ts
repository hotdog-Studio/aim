import { createHash } from 'node:crypto';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { derivedPath, setWorkDirCaseInsensitive, slug, splitRelpath } from './paths.ts';

const ctx = { workDir: path.join('/work', 'job-1') };
const under = (...parts: string[]): string => path.join(ctx.workDir, ...parts);

/** `~` and the first 8 hex digits of the SHA-256 of `text`: the suffix a changed, cut or case-folded name carries. */
const tilde = (text: string): string => `~${createHash('sha256').update(text).digest('hex').slice(0, 8)}`;
/** A folder as the work path writes it on a work dir that ignores case when it holds an upper-case letter (R775, R786). */
const upperFolder = (name: string): string => `${name}${tilde(name)}`;

afterEach(() => {
  setWorkDirCaseInsensitive(false);
});

describe('derivedPath on a case-sensitive work dir (the default, R786)', () => {
  it('keeps the cased folders and stem as they are: <type>-<instance>/<folders>/<SOURCE EXT>/original/<stem><ext>', () => {
    setWorkDirCaseInsensitive(false);
    expect(derivedPath(ctx, 'share', 'a1', { relpath: 'DCIM/100CANON/IMG_0001.JPG' }, '.jpg')).toBe(under('share-a1', 'DCIM', '100CANON', 'JPG', 'original', 'IMG_0001.jpg'));
    expect(derivedPath(ctx, 'share', 'a2', { relpath: 'DCIM/100CANON/IMG_0001.JPG', variant: 'share' }, '.jpg')).toBe(under('share-a2', 'DCIM', '100CANON', 'JPG', 'share', 'IMG_0001.jpg'));
  });

  it('still hashes a folder with a replaced character, whatever the mode (C4-02), and keeps DCIM/IMG.JPG and dcim/img.jpg apart', () => {
    setWorkDirCaseInsensitive(false);
    expect(path.relative(ctx.workDir, derivedPath(ctx, 'share', 'a', { relpath: 'Mon été/X.JPG' }, '.jpg')).split(path.sep)[1]).toBe(`Mon_t_${tilde('Mon été')}`);
    expect(derivedPath(ctx, 'share', 'a', { relpath: 'DCIM/IMG.JPG' }, '.jpg')).not.toBe(derivedPath(ctx, 'share', 'a', { relpath: 'dcim/img.jpg' }, '.jpg'));
  });
});

describe('derivedPath', () => {
  // These run on a work dir that ignores case (R786); the sensitive mode has its own block above.
  beforeEach(() => {
    setWorkDirCaseInsensitive(true);
  });

  it('puts an original source at <type>-<instance>/<folders>/<SOURCE EXT>/original/<stem folder>/<stem><ext>', () => {
    expect(derivedPath(ctx, 'share', 'a1', { relpath: 'DCIM/100CANON/IMG_0001.JPG' }, '.jpg')).toBe(
      under('share-a1', upperFolder('DCIM'), upperFolder('100CANON'), 'JPG', 'original', tilde('IMG_0001'), 'IMG_0001.jpg'),
    );
    // Pinned: the hashes are of the original names (sha256, 8 hex).
    expect(upperFolder('DCIM')).toBe('DCIM~363284b0');
    expect(tilde('IMG_0001')).toBe('~e8a142c7');
  });

  it('puts a derived source apart by its variant segment', () => {
    expect(derivedPath(ctx, 'share', 'a2', { relpath: 'DCIM/100CANON/IMG_0001.JPG', variant: 'share' }, '.jpg')).toBe(
      under('share-a2', upperFolder('DCIM'), upperFolder('100CANON'), 'JPG', 'share', tilde('IMG_0001'), 'IMG_0001.jpg'),
    );
  });

  it('writes lower-case names as they are: no hash in a lower-case clean folder, and no stem folder for a lower-case stem', () => {
    expect(derivedPath(ctx, 'share', 'a', { relpath: 'dcim/100canon/img_0001.jpg' }, '.jpg')).toBe(under('share-a', 'dcim', '100canon', 'jpg@lll', 'original', 'img_0001.jpg'));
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
    // A folder that had a character replaced or holds an upper-case letter ends in `~<8 hex of the original>` (C4-02, R775).
    expect(parts).toHaveLength(7);
    expect(parts[0]).toBe('video-my_inst_ance');
    expect(parts[1]).toBe(`Mon_t_${tilde('Mon été')}`);
    expect(parts[2]).toBe(`Clips_2026${tilde('Clips 2026')}`);
    expect(parts.slice(3)).toEqual(['MOV', 'pro_xy', tilde('ÀB 01'), 'ÀB 01.mp4']);
  });

  it('keeps two relpaths that differ only outside [A-Za-z0-9._-] apart (C4-02)', () => {
    const folders = ["Kids' party", 'Kids party', 'Kids  party', 'Paris, 2024', 'Paris 2024', 'Zoë', 'Zoé', '東京', '大阪', 'Привет', 'Здравствуйте'];
    const paths = folders.map((folder) => derivedPath(ctx, 'share', 'a', { relpath: `${folder}/IMG_0001.JPG`, variant: undefined }, '.jpg'));
    expect(new Set(paths).size).toBe(folders.length);
    expect(new Set(paths.map((p) => p.toLowerCase())).size).toBe(folders.length);
    // The same relpath is the same path every run.
    expect(derivedPath(ctx, 'share', 'a', { relpath: '東京/IMG_0001.JPG' }, '.jpg')).toBe(paths[7]);
  });

  it('keeps DCIM/IMG.JPG and dcim/img.jpg apart on a file system that ignores case (R775)', () => {
    const upper = derivedPath(ctx, 'share', 'a', { relpath: 'DCIM/IMG.JPG' }, '.jpg');
    const lower = derivedPath(ctx, 'share', 'a', { relpath: 'dcim/img.jpg' }, '.jpg');
    expect(upper.toLowerCase()).not.toBe(lower.toLowerCase());
    // Also two stems, and two folders, that differ only in case.
    const stems = ['IMG_1', 'img_1', 'Img_1'].map((stem) => derivedPath(ctx, 'share', 'a', { relpath: `D/${stem}.JPG` }, '.jpg'));
    const folders = ['Photos', 'photos', 'PHOTOS'].map((folder) => derivedPath(ctx, 'share', 'a', { relpath: `${folder}/x.JPG` }, '.jpg'));
    expect(new Set(stems.map((p) => p.toLowerCase())).size).toBe(3);
    expect(new Set(folders.map((p) => p.toLowerCase())).size).toBe(3);
    // The derived file keeps its stem's name, whatever the case.
    expect(stems.map((p) => path.basename(p))).toEqual(['IMG_1.jpg', 'img_1.jpg', 'Img_1.jpg']);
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

  it('caps a long file stem: stem, hash suffix and extension stay within 240 bytes, cut on a code-point boundary', () => {
    const names = ['a'.repeat(300), `${'a'.repeat(299)}b`, '日'.repeat(100), '😀'.repeat(70), 'a'.repeat(234)];
    const out = names.map((stem) => path.basename(derivedPath(ctx, 'timelapse', 'a', { relpath: `D/${stem}.jpg` }, '.timelapse.mp4')));
    for (const name of out) expect(Buffer.byteLength(name)).toBeLessThanOrEqual(240);
    expect(new Set(out).size).toBe(names.length);
    for (const name of out.slice(0, 4)) expect(name).toMatch(/~[0-9a-f]{8}\.timelapse\.mp4$/);
    // Whole code points only: no lone surrogate is left by a cut.
    for (const name of out) expect(name.isWellFormed()).toBe(true);
    // 234 + ".timelapse.mp4" (14) = 248 > 240 is cut too; one that fits is not.
    const fits = path.basename(derivedPath(ctx, 'timelapse', 'a', { relpath: `D/${'a'.repeat(220)}.jpg` }, '.timelapse.mp4'));
    expect(fits).toBe(`${'a'.repeat(220)}.timelapse.mp4`);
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
    expect(derivedPath(ctx, 'timelapse', 'a', { relpath: 'sky/frame.0001.final.JPG' }, '.timelapse.mp4')).toBe(
      under('timelapse-a', 'sky', 'JPG', 'original', 'frame.0001.final.timelapse.mp4'),
    );
    expect(derivedPath(ctx, 'preview-jpeg', 'a', { relpath: 'a.RW2' }, '.right.jpg')).toBe(under('preview-jpeg-a', 'RW2', 'original', 'a.right.jpg'));
  });

  it('uses "@none" for a source without an extension and never climbs out of the work dir', () => {
    expect(derivedPath(ctx, 'metadata', 'a', { relpath: '../../x/./readme' }, '.xmp')).toBe(under('metadata-a', 'x', '@none', 'original', 'readme.xmp'));
  });

  it('keeps a file without an extension apart from one whose extension is "noext" (ledger 205)', () => {
    const bare = derivedPath(ctx, 'metadata', 'a', { relpath: 'D/README' }, '.xmp');
    const named = derivedPath(ctx, 'metadata', 'a', { relpath: 'D/README.noext' }, '.xmp');
    const upper = derivedPath(ctx, 'metadata', 'a', { relpath: 'D/README.NOEXT' }, '.xmp');
    expect(new Set([bare, named, upper].map((p) => p.toLowerCase())).size).toBe(3);
    expect(path.relative(ctx.workDir, bare).split(path.sep)).toContain('@none');
  });

  it('falls back to a stem of "file" for an empty relpath', () => {
    expect(derivedPath(ctx, 'dng', 'a', { relpath: '' }, '.dng')).toBe(under('dng-a', '@none', 'original', 'file.dng'));
  });

  it('keeps IMG_1.JPG and IMG_1.jpg apart on a file system that ignores case, and writes an upper-case extension as it is (ledger 270)', () => {
    const upper = derivedPath(ctx, 'video', 'a', { relpath: 'd/img_1.JPG' }, '.mp4');
    const lower = derivedPath(ctx, 'video', 'a', { relpath: 'd/img_1.jpg' }, '.mp4');
    const mixed = derivedPath(ctx, 'video', 'a', { relpath: 'd/img_1.Jpg' }, '.mp4');
    const other = derivedPath(ctx, 'video', 'a', { relpath: 'd/img_1.jPg' }, '.mp4');
    expect(new Set([upper, lower, mixed, other].map((p) => p.toLowerCase())).size).toBe(4);
    expect(upper).toBe(under('video-a', 'd', 'JPG', 'original', 'img_1.mp4'));
    expect(lower).toBe(under('video-a', 'd', 'jpg@lll', 'original', 'img_1.mp4'));
  });

  it('leaves an extension of digits alone and masks only its letters', () => {
    expect(derivedPath(ctx, 'video', 'a', { relpath: 'd/clip.360' }, '.mp4')).toBe(under('video-a', 'd', '360', 'original', 'clip.mp4'));
    expect(derivedPath(ctx, 'video', 'a', { relpath: 'd/clip.3gp' }, '.mp4')).toBe(under('video-a', 'd', '3gp@ll', 'original', 'clip.mp4'));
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
