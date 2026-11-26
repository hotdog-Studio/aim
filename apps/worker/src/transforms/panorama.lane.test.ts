import { copyFile, mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveGroup } from '@aim/core/plugins';
import type { MediaFile } from '@aim/core/plugins';
import { makePanorama, makeUnrelated } from '../../../../test/helpers/transform-media.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { endExiftool, getExiftool, readDates } from '../dates.ts';
import { commandExists } from '../sys.ts';
import { formGroups } from './groups.ts';
import { panoramaTransformer } from './panorama.ts';

/**
 * The panorama against Hugin's real command-line chain (2022.0) and `enblend` 4.2, the image's own. It runs where they are
 * (preflight:linux installs `hugin-tools` and `enblend` and fails loudly without them) and is skipped on a box without them.
 * Sequences are generated in `beforeAll` (windows of one fractal with 40 % overlap): nothing is committed.
 */
const HAS_HUGIN = (await Promise.all(['pto_gen', 'cpfind', 'cpclean', 'autooptimiser', 'pano_modify', 'hugin_executor', 'enblend'].map((tool) => commandExists(tool)))).every(Boolean);

let dir: string;
const contexts: TestExportContext[] = [];

/** The files as the dates phase leaves them (the real read of the tags the generator wrote), in DCIM/100CANON. */
async function group(paths: string[]): Promise<MediaFile[]> {
  const dates = await readDates(paths.map((file) => ({ path: file, mtime: 0 })), { clockOffsetMs: 0 });
  return Promise.all(
    paths.map(async (file, i) => ({
      path: file,
      relpath: `DCIM/100CANON/${path.basename(file)}`,
      size: (await stat(file)).size,
      mtime: 0,
      kind: 'photo' as const,
      fileRowId: i + 1,
      ...dates[i]!,
    })),
  );
}

/** Runs the transformer over one group; what it yielded, and the context (the log). A failure rejects. */
async function stitch(files: MediaFile[], config: Record<string, unknown> = {}): Promise<{ made: Array<Partial<MediaFile>>; ctx: TestExportContext }> {
  const ctx = makeTestContext();
  contexts.push(ctx);
  const transformer = panoramaTransformer.create('lane', panoramaTransformer.config.parse(config));
  const made: Array<Partial<MediaFile>> = [];
  for await (const out of transformer.transform(files.map((f) => structuredClone(f)), ctx)) made.push(out);
  return { made, ctx };
}

const panoramaOf = (made: Array<Partial<MediaFile>>): Partial<MediaFile> | undefined => made.find((m) => m.variant === 'panorama');

const tagsOf = async (file: string, ...args: string[]): Promise<Record<string, unknown>> =>
  (await getExiftool().read(file, { readArgs: ['-n', ...args] })) as unknown as Record<string, unknown>;

// A hook has its own bound: the describe's `timeout` below bounds only its tests, and vitest's default for a hook is 10 s, which a two-core machine does not keep when a hook
// makes real files (Jenkins build 16: the focus bracket). The same time as the tests', so a hook never ends a run the tests would have finished.
const HOOK_MS = 300_000;

describe.skipIf(!HAS_HUGIN)('the panorama against the real Hugin chain', { timeout: 300_000 }, () => {
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'aim-panorama-lane-'));
  }, HOOK_MS);

  afterAll(async () => {
    await Promise.all([rm(dir, { recursive: true, force: true }), ...contexts.map((c) => c.cleanup())]);
    await endExiftool();
  }, HOOK_MS);

  it('stitches overlapping crops of one wide picture, found by the grouping, into one JPEG about as wide as the picture', async () => {
    const { files: paths, scene } = await makePanorama(path.join(dir, 'wide'));
    const files = await group(paths);
    // One second apart, a gap of 3 seconds: the three frames are one sequence (R538).
    const groups = formGroups(files, resolveGroup(panoramaTransformer.groups!));
    expect(groups.map((g) => g.map((f) => f.relpath))).toEqual([files.map((f) => f.relpath)]);

    const { made, ctx } = await stitch(groups[0]!);
    expect(made.slice(0, 3).map((f) => f.path)).toEqual(paths);
    const stitched = panoramaOf(made);
    expect(stitched).toMatchObject({ relpath: 'DCIM/100CANON/IMG_0001.panorama.jpg', variant: 'panorama', kind: 'photo' });
    const meta = await sharp(stitched!.path!).metadata();
    expect(meta.format).toBe('jpeg');
    expect(Math.abs(meta.width! - scene.width) / scene.width).toBeLessThan(0.15);
    expect(meta.height!).toBeLessThanOrEqual(Math.round(scene.height * 1.15));
    expect(meta.height!).toBeGreaterThan(scene.height * 0.85);
    expect(ctx.logs).toContain('info: Panorama: DCIM/100CANON/IMG_0001.JPG from 3 pictures (camera JPEGs)');
    // Nothing of the chain is left beside the panorama.
    expect(await readdir(path.dirname(stitched!.path!))).toEqual(['IMG_0001.panorama.jpg']);
  });

  it('copies the first picture\'s camera and date, says the pixels are upright, and not the pixel dimensions', async () => {
    const { files: paths } = await makePanorama(path.join(dir, 'tags'));
    const { made } = await stitch(await group(paths));
    const stitched = panoramaOf(made)!;
    const { width } = await sharp(stitched.path!).metadata();
    const tags = await tagsOf(stitched.path!);
    expect(tags).toMatchObject({ Make: 'Canon', Model: 'EOS R5', Orientation: 1 });
    expect(String(tags.DateTimeOriginal)).toContain('2026-05-01T10:00:00');
    if (tags.ExifImageWidth !== undefined) expect(tags.ExifImageWidth).toBe(width);
  });

  it('turns a portrait sequence upright itself: Hugin reads the frames\' orientation, so the pixels are upright and the tag is 1', async () => {
    const { files: paths, scene } = await makePanorama(path.join(dir, 'portrait'), { portrait: true });
    // The frames are stored turned (landscape pixels tagged Orientation 6), as an upright camera stores them.
    const first = await sharp(paths[0]!).metadata();
    expect(first.width!).toBeGreaterThan(first.height!);
    expect((await tagsOf(paths[0]!)).Orientation).toBe(6);
    const { made } = await stitch(await group(paths));
    const stitched = panoramaOf(made)!;
    const meta = await sharp(stitched.path!).metadata();
    // Upright: about as tall as one upright frame (800) and much wider; a stitch that ignored the tag would be the sideways frames'
    // 600 tall and nearly as high as it is wide. Hugin scales the stitch by the field of view it takes from the lens, so the width is
    // near the scene's (1320) and not equal to it: 1686 x 869 measured with Hugin 2022.0.
    expect(meta.height!).toBeLessThan(scene.height * 1.15);
    expect(meta.height!).toBeGreaterThan(scene.height * 0.85);
    expect(meta.width!).toBeGreaterThan(meta.height! * 1.4);
    expect(Math.abs(meta.width! - scene.width) / scene.width).toBeLessThan(0.35);
    expect((await tagsOf(stitched.path!)).Orientation).toBe(1);
  });

  it('stitches pictures whose folder and names hold spaces and punctuation (the project and the prefix carry their paths)', async () => {
    const { files: made, scene } = await makePanorama(path.join(dir, 'plain-names'));
    const folder = path.join(dir, 'My card (2)', 'DCIM', '100 CANON');
    await mkdir(folder, { recursive: true });
    const paths = await Promise.all(
      made.map(async (file, i) => {
        const copy = path.join(folder, `Pano #${i + 1} it's.JPG`);
        await copyFile(file, copy);
        return copy;
      }),
    );
    const { made: out } = await stitch(await group(paths));
    const stitched = panoramaOf(out)!;
    expect(stitched.relpath).toBe("DCIM/100CANON/Pano #1 it's.panorama.jpg");
    const meta = await sharp(stitched.path!).metadata();
    expect(Math.abs(meta.width! - scene.width) / scene.width).toBeLessThan(0.15);
  });

  it('scales a canvas wider than max_width down to it', async () => {
    const { files: paths, scene } = await makePanorama(path.join(dir, 'capped'));
    const { made, ctx } = await stitch(await group(paths), { max_width: 1000 });
    const meta = await sharp(panoramaOf(made)!.path!).metadata();
    expect(scene.width).toBeGreaterThan(1000);
    expect(meta.width!).toBeLessThanOrEqual(1000);
    expect(meta.width!).toBeGreaterThan(800);
    expect(ctx.logs.some((l) => /scaled down to 1000x\d+$/.test(l))).toBe(true);
  });

  it('lets a sequence of unrelated frames through untouched with one warning in Hugin\'s words, not as a failure (R599)', async () => {
    const paths = await makeUnrelated(path.join(dir, 'unrelated'));
    const files = await group(paths);
    const ctx = makeTestContext();
    contexts.push(ctx);
    const transformer = panoramaTransformer.create('lane', panoramaTransformer.config.parse({}));
    const made: Array<Partial<MediaFile>> = [];
    for await (const out of transformer.transform(files.map((f) => structuredClone(f)), ctx)) made.push(out);
    // The warning carries what cpclean printed about the unconnected pictures: stdout's "unconnected image pairs" or stderr's
    // "at least 3 control point", which `onStderr` keeps although cpclean exits 0 (ledger 111).
    expect(ctx.logs).toEqual([
      expect.stringMatching(/^warn: Panorama: DCIM\/100CANON\/IMG_0001\.JPG and 2 more are left as they are, they do not form a panorama: too few control points to join the pictures \(\d+ control points?, \d of 3 pictures joined\)/),
    ]);
    expect(ctx.logs[0]).toMatch(/: .*(unconnected image|at least 3 control point)/);
    expect(made).toEqual([]);
    expect((await Promise.all(paths.map((p) => stat(p)))).every((s) => s.size > 0)).toBe(true);
    // Nothing is left under the instance's work folder (each upper-case stem has a folder of its own, R775).
    const left = (await readdir(path.join(ctx.workDir, 'panorama-lane'), { recursive: true, withFileTypes: true })).filter((e) => e.isFile());
    expect(left).toEqual([]);
  });
});
