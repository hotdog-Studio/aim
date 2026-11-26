import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveGroup } from '@aim/core/plugins';
import type { MediaFile } from '@aim/core/plugins';
import { BRACKET_FRAME, makeBracket } from '../../../../test/helpers/transform-media.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { endExiftool, getExiftool, readDates } from '../dates.ts';
import { commandExists } from '../sys.ts';
import { formGroups } from './groups.ts';
import { hdrTransformer } from './hdr.ts';

/**
 * The HDR merge against the real `align_image_stack` (Hugin 2022) and `enfuse` (4.2), the image's own. It runs where both are
 * (preflight:linux installs hugin-tools and enfuse and fails loudly without them) and is skipped on a box without them.
 * Brackets are generated in `beforeAll` (a fractal at -2, 0 and +2 stops, windows a few pixels apart): nothing is committed.
 */
const HAS_HUGIN = (await commandExists('align_image_stack')) && (await commandExists('enfuse'));

let dir: string;
const contexts: TestExportContext[] = [];

/** The bracket's files as the dates phase leaves them (the real read of the tags the generator wrote), in DCIM/100CANON. */
async function group(paths: string[], patch: Partial<MediaFile> = {}): Promise<MediaFile[]> {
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
      ...patch,
    })),
  );
}

async function merge(files: MediaFile[], config: Record<string, unknown> = {}): Promise<{ merged: Partial<MediaFile> | undefined; ctx: TestExportContext }> {
  const ctx = makeTestContext();
  contexts.push(ctx);
  const transformer = hdrTransformer.create('lane', hdrTransformer.config.parse(config));
  const made: Array<Partial<MediaFile>> = [];
  for await (const out of transformer.transform(files.map((f) => structuredClone(f)), ctx)) made.push(out);
  return { merged: made.find((m) => m.variant === 'hdr'), ctx };
}

/** The mean grey level of a picture, 0 to 255 (8-bit pictures). */
async function meanOf(file: string): Promise<number> {
  return (await sharp(file).greyscale().stats()).channels[0]!.mean;
}

const tagsOf = async (file: string, ...args: string[]): Promise<Record<string, unknown>> =>
  (await getExiftool().read(file, { readArgs: ['-n', ...args] })) as unknown as Record<string, unknown>;

// A hook has its own bound: the describe's `timeout` below bounds only its tests, and vitest's default for a hook is 10 s, which a two-core machine does not keep when a hook
// makes real files (Jenkins build 16: the focus bracket). The same time as the tests', so a hook never ends a run the tests would have finished.
const HOOK_MS = 180_000;

describe.skipIf(!HAS_HUGIN)('the HDR merge against the real align_image_stack and enfuse', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'aim-hdr-lane-'));
  }, HOOK_MS);

  afterAll(async () => {
    await Promise.all([rm(dir, { recursive: true, force: true }), ...contexts.map((c) => c.cleanup())]);
    await endExiftool();
  }, HOOK_MS);

  it('merges a bracket the grouping finds into one JPEG whose mid-tones sit between the darkest and the brightest frame', async () => {
    const paths = await makeBracket(path.join(dir, 'plain'));
    const files = await group(paths);
    // The grouping reads the tags the generator wrote: the same second, three exposure compensations, one bracket (R538).
    const groups = formGroups(files, resolveGroup(hdrTransformer.groups!));
    expect(groups.map((g) => g.map((f) => f.relpath))).toEqual([files.map((f) => f.relpath)]);

    const { merged } = await merge(groups[0]!);
    expect(merged).toMatchObject({ relpath: 'DCIM/100CANON/IMG_0001.hdr.jpg', variant: 'hdr', kind: 'photo' });
    const meta = await sharp(merged!.path!).metadata();
    expect(meta.format).toBe('jpeg');
    // Cropped to the area every frame covers: a little smaller than a frame, never larger.
    expect(meta.width!).toBeLessThanOrEqual(BRACKET_FRAME.width);
    expect(meta.width!).toBeGreaterThan(BRACKET_FRAME.width - 40);
    expect(meta.height!).toBeLessThanOrEqual(BRACKET_FRAME.height);
    expect(meta.height!).toBeGreaterThan(BRACKET_FRAME.height - 40);
    const [dark, bright, blended] = await Promise.all([meanOf(paths[0]!), meanOf(paths[2]!), meanOf(merged!.path!)]);
    expect(dark).toBeLessThan(bright);
    expect(blended).toBeGreaterThan(dark);
    expect(blended).toBeLessThan(bright);
  });

  it('groups and merges a third-stop bracket: exiftool reads -2/3 and +2/3 back as the strings "-2/3" and "+2/3" (R579)', async () => {
    const paths = await makeBracket(path.join(dir, 'thirds'), { stops: [-2 / 3, 0, 2 / 3] });
    const files = await group(paths);
    // The real read-back: the camera-less fallback (the same second, different compensations) has an offset for every frame.
    expect(files.map((f) => f.bracket?.ev)).toEqual([expect.closeTo(-2 / 3, 3), 0, expect.closeTo(2 / 3, 3)]);
    const groups = formGroups(files, resolveGroup(hdrTransformer.groups!));
    expect(groups.map((g) => g.map((f) => f.relpath))).toEqual([files.map((f) => f.relpath)]);
    const { merged } = await merge(groups[0]!);
    expect(merged).toMatchObject({ relpath: 'DCIM/100CANON/IMG_0001.hdr.jpg', variant: 'hdr', kind: 'photo' });
  });

  it('merges to a 16-bit TIFF on request', async () => {
    const files = await group(await makeBracket(path.join(dir, 'tiff')));
    const { merged } = await merge(files, { format: 'tiff' });
    expect(merged!.relpath).toBe('DCIM/100CANON/IMG_0001.hdr.tif');
    const meta = await sharp(merged!.path!).metadata();
    expect(meta).toMatchObject({ format: 'tiff', depth: 'ushort' });
  });

  it('copies the first frame\'s camera, date and exposure tags and not its pixel dimensions', async () => {
    const files = await group(await makeBracket(path.join(dir, 'tags')));
    const { merged } = await merge(files);
    const { width } = await sharp(merged!.path!).metadata();
    const tags = await tagsOf(merged!.path!);
    expect(tags).toMatchObject({ Make: 'Canon', Model: 'EOS R5' });
    expect(String(tags.DateTimeOriginal)).toContain('2026-05-01T10:00:07');
    expect(tags.ExposureCompensation).toBe(-2);
    // The merge is cropped: a copied 760 would contradict its pixels.
    if (tags.ExifImageWidth !== undefined) expect(tags.ExifImageWidth).toBe(width);
  });

  it('leaves the pixels as the sensor saw them and the frame\'s orientation tag on them (neither tool turns a picture by EXIF)', async () => {
    const paths = await makeBracket(path.join(dir, 'turned'), { orientation: 6 });
    const files = await group(paths);
    const { merged } = await merge(files);
    const meta = await sharp(merged!.path!).metadata();
    // Landscape pixels, as the frames' own, and the tag that turns them is the first frame's.
    expect(meta.width!).toBeGreaterThan(meta.height!);
    expect((await tagsOf(merged!.path!)).Orientation).toBe(6);
  });

  it('counts the JPEG of a RAW+JPEG pair once and leaves the RAW out', async () => {
    const paths = await makeBracket(path.join(dir, 'pairs'));
    const jpegs = await group(paths);
    const raws = await Promise.all(
      jpegs.map(async (f) => {
        const raw = f.path.replace('.JPG', '.CR3');
        await writeFile(raw, 'not a real RAW: only the pairing is under test');
        return { ...f, path: raw, relpath: f.relpath.replace('.JPG', '.CR3'), fileRowId: f.fileRowId + 100 };
      }),
    );
    const { merged, ctx } = await merge([jpegs[0]!, raws[0]!, jpegs[1]!, raws[1]!, jpegs[2]!, raws[2]!]);
    expect(merged!.relpath).toBe('DCIM/100CANON/IMG_0001.hdr.jpg');
    expect(ctx.logs.some((l) => l.includes('from 3 shots (camera JPEGs)'))).toBe(true);
  });

  it('leaves an incomplete bracket alone: two frames of three, the originals come back, a line says why', async () => {
    const paths = await makeBracket(path.join(dir, 'two'), { stops: [-2, 2] });
    const files = await group(paths);
    // The default group size (3) forms no group of two shots at all.
    expect(formGroups(files, resolveGroup(hdrTransformer.groups!))).toEqual([]);
    // A camera that numbers the bracket says there were three: the two it has are not merged.
    const { merged, ctx } = await merge(files.map((f) => ({ ...f, bracket: { ...f.bracket, kind: 'exposure' as const, size: 3 } })));
    expect(merged).toBeUndefined();
    expect(ctx.logs.some((l) => l.includes("the camera's bracket has 3 shots and 2 are here"))).toBe(true);
  });

  it('leaves a bracket alone, with the tool\'s own words, when the frames cannot be aligned or blended as given', async () => {
    const paths = await makeBracket(path.join(dir, 'broken'));
    await writeFile(paths[1]!, 'not a picture');
    const files = await group(paths);
    const { merged, ctx } = await merge(files);
    expect(merged).toBeUndefined();
    // Linux's Hugin 2022 exits non-zero for a frame it cannot read; Windows' Hugin 2025 says "Could not read file", skips it and exits 0, so the
    // product's own count check (two aligned pictures for three) is what leaves the bracket alone there. Either way the originals come back.
    const reason = process.platform === 'win32' ? 'align_image_stack wrote 2 aligned pictures for 3' : 'align_image_stack exited with code';
    expect(ctx.logs.some((l) => l.includes(`left as they are: ${reason}`))).toBe(true);
    // The HDR merge's alignment is retried like every other (D125): once more with -t 5, which meets the same frame and fails too, on both lanes.
    expect(ctx.logs.some((l) => l.includes('HDR merge: ') && l.includes('running the alignment once more with -t 5'))).toBe(true);
    expect(ctx.logs.some((l) => l.includes('the retry with -t 5 failed too'))).toBe(true);
    expect(ctx.logs.some((l) => l.includes('which worked'))).toBe(false);
    // Nothing is left under the instance's work folder (each upper-case stem has a folder of its own, R775).
    const left = (await readdir(path.join(ctx.workDir, 'hdr-lane'), { recursive: true, withFileTypes: true })).filter((e) => e.isFile());
    expect(left).toEqual([]);
  });
});
