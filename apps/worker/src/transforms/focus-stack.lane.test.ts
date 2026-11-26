import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveGroup } from '@aim/core/plugins';
import type { MediaFile } from '@aim/core/plugins';
import { BRACKET_FRAME, makeFocusBracket } from '../../../../test/helpers/transform-media.ts';
import type { MadeFocusBracket } from '../../../../test/helpers/transform-media.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { endExiftool, getExiftool, readDates } from '../dates.ts';
import { commandExists, realRun } from '../sys.ts';
import { createFocusStackTransformer, focusStackTransformer } from './focus-stack.ts';
import { formGroups } from './groups.ts';
import { alignArgs } from './merge-common.ts';

/**
 * The focus stack against the real `align_image_stack -m` (Hugin 2022) and `enfuse` (4.2), the image's own. It runs where both are
 * (preflight:linux installs hugin-tools and enfuse and fails loudly without them) and is skipped on a box without them.
 * Brackets are generated in `beforeAll` (one fractal scene, frame i sharp in band i and blurred elsewhere, windows a few pixels
 * apart): nothing is committed. The makers' focus-bracketing tags cannot be written into a generated JPEG, so the frames are
 * grouped by `sequence`, one second apart.
 */
const HAS_HUGIN = (await commandExists('align_image_stack')) && (await commandExists('enfuse'));
/** The instance's own grouping: the frames are a second apart and say nothing about bracketing. */
const BY_SEQUENCE = resolveGroup(focusStackTransformer.groups!, { by: 'sequence', max_gap_s: 3 });

let dir: string;
const contexts: TestExportContext[] = [];

/** The bracket's files as the dates phase leaves them (the real read of the tags the generator wrote), in DCIM/100OLYMP. */
async function group(paths: string[], patch: Partial<MediaFile> = {}): Promise<MediaFile[]> {
  const dates = await readDates(paths.map((file) => ({ path: file, mtime: 0 })), { clockOffsetMs: 0 });
  return Promise.all(
    paths.map(async (file, i) => ({
      path: file,
      relpath: `DCIM/100OLYMP/${path.basename(file)}`,
      size: (await stat(file)).size,
      mtime: 0,
      kind: 'photo' as const,
      fileRowId: i + 1,
      ...dates[i]!,
      ...patch,
    })),
  );
}

/**
 * The bound of each alignment run of the breathing tests, handed to the product (the transform's `alignTimeoutMs`) and used for the direct runs of the
 * comparison: Hugin 2022's `align_image_stack -m` can loop on that bracket (see `retryLines`), and a run that is ended at the bound is what the product's
 * retry exists for. A bound, not a measurement: no test asserts how long anything took.
 */
const ALIGN_BOUND_MS = 60_000;

async function stackOf(files: MediaFile[], config: Record<string, unknown> = {}, alignTimeoutMs?: number): Promise<{ stacked: Partial<MediaFile> | undefined; ctx: TestExportContext }> {
  const ctx = makeTestContext();
  contexts.push(ctx);
  const type = alignTimeoutMs === undefined ? focusStackTransformer : createFocusStackTransformer({ alignTimeoutMs });
  const transformer = type.create('lane', type.config.parse(config));
  const made: Array<Partial<MediaFile>> = [];
  for await (const out of transformer.transform(files.map((f) => structuredClone(f)), ctx)) made.push(out);
  return { stacked: made.find((m) => m.variant === 'stacked'), ctx };
}

/** A made bracket's frames as grouped files, stacked. */
async function stackBracket(made: MadeFocusBracket, config: Record<string, unknown> = {}, alignTimeoutMs?: number) {
  const groups = formGroups(await group(made.files), BY_SEQUENCE);
  expect(groups).toHaveLength(1);
  return stackOf(groups[0]!, config, alignTimeoutMs);
}

/** The variance of the 3x3 Laplacian over `region` of a picture's grey levels: a picture in focus has edges, so a large one. */
async function sharpness(file: string, region: { left: number; top: number; width: number; height: number }): Promise<number> {
  const { data, info } = await sharp(file).extract(region).greyscale().raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number): number => data[y * info.width + x]!;
  const responses: number[] = [];
  for (let y = 1; y < info.height - 1; y++) {
    for (let x = 1; x < info.width - 1; x++) responses.push(at(x - 1, y) + at(x + 1, y) + at(x, y - 1) + at(x, y + 1) - 4 * at(x, y));
  }
  const mean = responses.reduce((sum, r) => sum + r, 0) / responses.length;
  return responses.reduce((sum, r) => sum + (r - mean) ** 2, 0) / responses.length;
}

/**
 * The middle of band `k` as a region of a picture whose pixel (0, 0) is the scene's `origin`: 80 pixels wide, inside the part of the
 * band that is fully sharp (80 either side of its centre) with room for the stack's crop, which moves its pixels a few pixels.
 */
function windowOf(made: MadeFocusBracket, k: number, origin: { x: number; y: number }): { left: number; top: number; width: number; height: number } {
  return { left: made.centres[k]! - 40 - origin.x, top: 150 - origin.y, width: 80, height: 250 };
}

/** The sharpness of band `k` in its own frame, in the next frame (where it is out of focus) and, given a stack and the scene point its pixel (0, 0) is, in the stack. */
async function bandSharpness(made: MadeFocusBracket, k: number, stack?: { file: string; origin: { x: number; y: number } }): Promise<{ band: number; own: number; soft: number; stack: number | undefined }> {
  const next = (k + 1) % made.files.length;
  const [own, soft, stacked] = await Promise.all([
    sharpness(made.files[k]!, windowOf(made, k, made.origins[k]!)),
    sharpness(made.files[next]!, windowOf(made, k, made.origins[next]!)),
    stack === undefined ? Promise.resolve(undefined) : sharpness(stack.file, windowOf(made, k, stack.origin)),
  ]);
  return { band: k, own, soft, stack: stacked };
}

/** A picture's grey samples at 190 pixels wide, as numbers (a 16-bit TIFF gives two bytes a sample). */
async function greySamples(file: string): Promise<number[]> {
  const { data, info } = await sharp(file).resize({ width: 190 }).removeAlpha().greyscale().raw().toBuffer({ resolveWithObject: true });
  const wide = data.length / (info.width * info.height * info.channels) === 2;
  return Array.from({ length: data.length / (wide ? 2 : 1) }, (_, i) => (wide ? data.readUInt16LE(i * 2) / 257 : data[i]!));
}

/**
 * How far the last frame of `made` is from the first once `align_image_stack` has lined them up, with or without `-m`: the mean
 * absolute grey difference of the two aligned pictures. The frames differ in what is in focus, which is the same in both runs; what
 * differs is how well the geometry matches, which is what `-m` is for.
 *
 * The tool is run directly on purpose (the comparison needs the same alignment without the transform's `-m`), through the worker's own runner: its run
 * settings for a fetched Hugin, and the end of the whole process tree at the bound, so a run that does not end leaves nothing behind. As the product does
 * when a first run did not succeed (it failed, or was ended at the bound), the `-m` run, and only that one, is run once more with `-t 5`; `retried` says
 * whether that happened.
 */
async function alignedDifference(made: MadeFocusBracket, magnification: boolean): Promise<{ difference: number; retried: boolean }> {
  const work = path.join(dir, `aligned-${magnification ? 'm' : 'plain'}`);
  await mkdir(work, { recursive: true });
  const prefix = path.join(work, 'a-');
  const align = (tolerance: boolean) => realRun('align_image_stack', alignArgs(prefix, made.files, magnification, tolerance), { timeoutMs: ALIGN_BOUND_MS });
  let retried = false;
  try {
    await align(false);
  } catch (error) {
    if (!magnification) throw error;
    retried = true;
    await Promise.all((await readdir(work)).map((name) => rm(path.join(work, name), { recursive: true, force: true })));
    await align(true);
  }
  const aligned = (await readdir(work)).filter((n) => /^a-\d{4}\.tif$/.test(n)).sort((a, b) => a.localeCompare(b));
  const [first, last] = await Promise.all([greySamples(path.join(work, aligned[0]!)), greySamples(path.join(work, aligned.at(-1)!))]);
  return { difference: first.reduce((sum, v, i) => sum + Math.abs(v - last[i]!), 0) / first.length, retried };
}

/*
 * What was measured about the breathing bracket (1.2 % growth per focus step) and `align_image_stack -m`, and why no case says which tool set needs the
 * retry: Hugin 2025.0.1 (Windows) fails fast on it ("An error occurred during optimization") and the retry with `-t 5` works; Hugin 2022 (Debian's, the image's
 * copy and the fetched copy alike) ends in about a second on the frames Debian's ffmpeg 5.1 makes and does NOT END on the ones the fetched ffmpeg 9.0.2 makes
 * (the lane image, 2026-11-26; docs/testing.md has the table). Whether the first run succeeds therefore depends on the tool set and on the pixels. What is
 * true on every tool set is what the job log says: a first run that did not succeed is followed by the retry's two lines, one that did has neither.
 */
/** The job-log lines of a transform's retry: the one before the second run and the one after a second run that worked. */
const retryLines = (logs: readonly string[]): { before: boolean; worked: boolean } => ({
  before: logs.some((l) => l.includes('running the alignment once more with -t 5')),
  worked: logs.some((l) => l.includes('the alignment was retried with -t 5, which worked')),
});

const tagsOf = async (file: string, ...args: string[]): Promise<Record<string, unknown>> =>
  (await getExiftool().read(file, { readArgs: ['-n', ...args] })) as unknown as Record<string, unknown>;

// A hook has its own bound: the describe's `timeout` below bounds only its tests, and vitest's default for a hook is 10 s, which a two-core machine does not keep when a hook
// makes real files (Jenkins build 16: the focus bracket). The same time as the tests', so a hook never ends a run the tests would have finished.
const HOOK_MS = 180_000;

describe.skipIf(!HAS_HUGIN)('the focus stack against the real align_image_stack and enfuse', { timeout: 180_000 }, () => {
  let main: MadeFocusBracket;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'aim-focus-stack-lane-'));
    main = await makeFocusBracket(path.join(dir, 'plain'));
  }, HOOK_MS);

  afterAll(async () => {
    await Promise.all([rm(dir, { recursive: true, force: true }), ...contexts.map((c) => c.cleanup())]);
    await endExiftool();
  }, HOOK_MS);

  it('generates a bracket in which no single frame is sharp everywhere: each band is far sharper in its own frame', async () => {
    const measured = await Promise.all(main.centres.map((_, k) => bandSharpness(main, k)));
    for (const m of measured) expect(m.own, JSON.stringify(measured)).toBeGreaterThan(8 * m.soft);
  });

  it('stacks the sequence the grouping finds into one JPEG that is sharp in every band, as sharp as the frame that is sharp there', async () => {
    const { stacked } = await stackBracket(main);
    expect(stacked).toMatchObject({ relpath: 'DCIM/100OLYMP/P0001.stacked.jpg', variant: 'stacked', kind: 'photo' });
    const meta = await sharp(stacked!.path!).metadata();
    expect(meta.format).toBe('jpeg');
    // Cropped to the area every frame covers: a little smaller than a frame, never larger.
    expect(meta.width!).toBeLessThanOrEqual(BRACKET_FRAME.width);
    expect(meta.width!).toBeGreaterThan(BRACKET_FRAME.width - 60);
    expect(meta.height!).toBeLessThanOrEqual(BRACKET_FRAME.height);
    expect(meta.height!).toBeGreaterThan(BRACKET_FRAME.height - 60);
    // The stack is aligned to the first frame and cropped to the area every frame covers. The frames drift right and up, so the crop
    // is all on the left (the frame's width less the stack's): the stack's pixel (0, 0) is the first frame's (crop, 0).
    const origin = { x: main.origins[0]!.x + BRACKET_FRAME.width - meta.width!, y: main.origins[0]!.y };
    const measured = await Promise.all(main.centres.map((_, k) => bandSharpness(main, k, { file: stacked!.path!, origin })));
    // The ratios are logged so the lane's output shows how much room the bound has (ledger 407).
    for (const m of measured) console.info(`focus-stack lane: stack/own sharpness ratio ${(m.stack! / m.own).toFixed(3)} (band ${m.band})`);
    for (const m of measured) {
      // Close to the sharpest input, and far from the blurred one: a stack that averaged the frames would sit in between, near 0.5.
      // 0.6 is the lane's measured minimum of 2026-11-08 (1.062, 0.704, 1.049) less a margin of about 15 %.
      expect(m.stack!, JSON.stringify(measured)).toBeGreaterThan(0.6 * m.own);
      expect(m.stack!, JSON.stringify(measured)).toBeGreaterThan(20 * m.soft);
    }
  });

  it('stacks a bracket whose frames grow 1.2 % per focus step (focus breathing), -m bringing them to one size', async () => {
    const breathing = await makeFocusBracket(path.join(dir, 'breathing'), { breathing: 0.012 });
    const { stacked, ctx } = await stackBracket(breathing, {}, ALIGN_BOUND_MS);
    // A first run that did not succeed (it failed, or was ended at the bound) is followed by the retry's two lines and a first run that did has neither;
    // a retry that failed too leaves no stack, which the next line says.
    const retry = retryLines(ctx.logs);
    expect(retry.worked, JSON.stringify(ctx.logs)).toBe(retry.before);
    expect(stacked, JSON.stringify(ctx.logs)).toBeDefined();
    const meta = await sharp(stacked!.path!).metadata();
    // The magnified frames are larger than the first frame's field of view, so the area every frame covers is smaller than before.
    expect(meta.width!).toBeLessThan(BRACKET_FRAME.width - 5);
    // The crop is no longer all on the left, so the windows are a few pixels off: still inside the sharp part of each band.
    const origin = { x: breathing.origins[0]!.x + 12, y: breathing.origins[0]!.y };
    const measured = await Promise.all(breathing.centres.map((_, k) => bandSharpness(breathing, k, { file: stacked!.path!, origin })));
    for (const m of measured) expect(m.stack!, JSON.stringify(measured)).toBeGreaterThan(20 * m.soft);
  });

  it('needs -m for that: align_image_stack without it lines the same breathing bracket up worse (ledger 407)', async () => {
    const breathing = await makeFocusBracket(path.join(dir, 'breathing-compared'), { breathing: 0.012 });
    const [m, plain] = [await alignedDifference(breathing, true), await alignedDifference(breathing, false)];
    const [withM, without] = [m.difference, plain.difference];
    // The plain alignment is never retried (it ends on every tool set); whether the `-m` one was depends on the tool set and the pixels, and is said.
    expect(plain.retried).toBe(false);
    console.info(`focus-stack lane: mean grey difference of the last aligned frame from the first, with -m ${withM.toFixed(3)}${m.retried ? ' (after the retry with -t 5)' : ''}, without ${without.toFixed(3)}`);
    expect(withM, JSON.stringify({ withM, without })).toBeLessThan(0.9 * without);
  });

  it('stacks to a 16-bit TIFF on request', async () => {
    const { stacked } = await stackBracket(main, { format: 'tiff' });
    expect(stacked!.relpath).toBe('DCIM/100OLYMP/P0001.stacked.tif');
    expect(await sharp(stacked!.path!).metadata()).toMatchObject({ format: 'tiff', depth: 'ushort' });
  });

  it('copies the first frame\'s camera and date tags and not its pixel dimensions, and leaves the intermediates out of the work dir', async () => {
    const { stacked, ctx } = await stackBracket(main);
    const { width } = await sharp(stacked!.path!).metadata();
    const tags = await tagsOf(stacked!.path!);
    expect(tags).toMatchObject({ Make: 'OM Digital Solutions', Model: 'OM-1' });
    expect(String(tags.DateTimeOriginal)).toContain('2026-05-01T10:00:07');
    // The stack is cropped: a copied 760 would contradict its pixels.
    if (tags.ExifImageWidth !== undefined) expect(tags.ExifImageWidth).toBe(width);
    expect(await readdir(path.dirname(stacked!.path!))).toEqual(['P0001.stacked.jpg']);
    expect(ctx.logs.some((l) => l.includes('from 3 shots (camera JPEGs)'))).toBe(true);
  });

  it('leaves the pixels as the sensor saw them and the frame\'s orientation tag on them (neither tool turns a picture by EXIF)', async () => {
    const turned = await makeFocusBracket(path.join(dir, 'turned'), { orientation: 6 });
    const { stacked } = await stackBracket(turned);
    const meta = await sharp(stacked!.path!).metadata();
    expect(meta.width!).toBeGreaterThan(meta.height!);
    expect((await tagsOf(stacked!.path!)).Orientation).toBe(6);
  });

  it('counts the JPEG of a RAW+JPEG pair once and leaves the RAW out', async () => {
    const jpegs = await group((await makeFocusBracket(path.join(dir, 'pairs'))).files);
    const raws = await Promise.all(
      jpegs.map(async (f) => {
        const raw = f.path.replace('.JPG', '.ORF');
        await writeFile(raw, 'not a real RAW: only the pairing is under test');
        return { ...f, path: raw, relpath: f.relpath.replace('.JPG', '.ORF'), fileRowId: f.fileRowId + 100 };
      }),
    );
    const files = [jpegs[0]!, raws[0]!, jpegs[1]!, raws[1]!, jpegs[2]!, raws[2]!];
    const groups = formGroups(files, BY_SEQUENCE);
    expect(groups.map((g) => g.length)).toEqual([6]);
    const { stacked, ctx } = await stackOf(groups[0]!);
    expect(stacked!.relpath).toBe('DCIM/100OLYMP/P0001.stacked.jpg');
    expect(ctx.logs.some((l) => l.includes('from 3 shots (camera JPEGs)'))).toBe(true);
  });

  it('leaves an exposure bracket alone and runs no tool on it', async () => {
    const files = await group((await makeFocusBracket(path.join(dir, 'exposure'))).files, { bracket: { kind: 'exposure' } });
    const { stacked, ctx } = await stackOf(files);
    expect(stacked).toBeUndefined();
    expect(ctx.logs.some((l) => l.includes('it is an exposure bracket'))).toBe(true);
  });

  it('leaves an incomplete bracket alone: two frames of three, the originals come back, a line says why', async () => {
    const files = await group((await makeFocusBracket(path.join(dir, 'two'), { frames: 2 })).files, { bracket: { kind: 'focus', size: 3 } });
    const { stacked, ctx } = await stackOf(files);
    expect(stacked).toBeUndefined();
    expect(ctx.logs.some((l) => l.includes("the camera's bracket has 3 shots and 2 are here"))).toBe(true);
  });

  it('leaves a bracket alone, with the tool\'s own words, when the frames cannot be aligned as given', async () => {
    const made = await makeFocusBracket(path.join(dir, 'broken'));
    await writeFile(made.files[1]!, 'not a picture');
    const { stacked, ctx } = await stackOf(await group(made.files));
    expect(stacked).toBeUndefined();
    // Linux's Hugin 2022 exits non-zero for a frame it cannot read; Windows' Hugin 2025 says "Could not read file", skips it and exits 0, so the
    // product's own count check (two aligned pictures for three) is what leaves the bracket alone there. Either way the originals come back.
    const reason = process.platform === 'win32' ? 'align_image_stack wrote 2 aligned pictures for 3' : 'align_image_stack exited with code';
    expect(ctx.logs.some((l) => l.includes(`left as they are: ${reason}`))).toBe(true);
    // The retry happened and failed too, on both lanes (the second run meets the same frame).
    expect(retryLines(ctx.logs)).toEqual({ before: true, worked: false });
    expect(ctx.logs.some((l) => l.includes('the retry with -t 5 failed too'))).toBe(true);
    // Nothing is left under the instance's work folder (each upper-case stem has a folder of its own, R775).
    const left = (await readdir(path.join(ctx.workDir, 'focus-stack-lane'), { recursive: true, withFileTypes: true })).filter((e) => e.isFile());
    expect(left).toEqual([]);
  });
});
