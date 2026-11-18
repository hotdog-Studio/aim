import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HEIC_FIXTURE_DIR, makeWicHeics, WIC_SIZES } from '../../../../test/helpers/heic-fixtures.ts';
import { pictureOf, pixelDifference, TURNED_QUARTERS, UPRIGHT_QUARTERS, writeSceneSource } from '../../test/helpers/heic-picture.ts';
import type { SceneTurn } from '../../test/helpers/heic-picture.ts';
import type { WicHeicName } from '../../../../test/helpers/heic-fixtures.ts';
import { convertFile, HeifWasmError, main, MAX_FILE_BYTES, MAX_PIXELS, RESULT_PREFIX } from './heif-wasm.ts';
import type { ConvertRequest } from './heif-wasm.ts';

/**
 * The built-in HEIC decoder (libheif as WebAssembly, `libheif-js`) over real HEVC files the Windows HEIF encoder wrote, which run on
 * both machines: no libheif tool is involved. What the JPEG shows is what the lane's heif-enc cases (heif.lane.test.ts) assert of the same decoder's.
 */
let dir: string;
let heics: Record<WicHeicName, string>;

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'aim-heif-wasm-'));
  heics = await makeWicHeics(path.join(dir, 'card'));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

let counter = 0;
const request = (src: string, extra: Partial<ConvertRequest> = {}): ConvertRequest => ({
  src,
  out: path.join(dir, `out-${(counter += 1)}.jpg.part`),
  quality: 90,
  maxPixels: MAX_PIXELS,
  maxFileBytes: MAX_FILE_BYTES,
  ...extra,
});

const gone = async (file: string): Promise<boolean> => stat(file).then(() => false, () => true);

describe('the picture the JPEG shows', () => {
  it('gives an upright file upright, at its own size', async () => {
    const req = request(heics.plain);
    expect(await convertFile(req)).toEqual({ width: 320, height: 240, images: 1, primary: 1 });
    expect(await pictureOf(req.out)).toEqual({ width: 320, height: 240, quarters: UPRIGHT_QUARTERS });
  });

  it('turns a file with a rotation property once: pixels upright, no EXIF turn left in the JPEG', async () => {
    const req = request(heics.rotated);
    expect(await convertFile(req)).toMatchObject({ width: 240, height: 320 });
    expect((await sharp(req.out).metadata()).orientation).toBeUndefined();
    expect(await pictureOf(req.out)).toEqual({ width: 240, height: 320, quarters: TURNED_QUARTERS });
  });

  it.each<[WicHeicName, [string, string, string, string]]>([
    ['turnedHalf', ['green', 'red', 'blue', 'red']],
    ['turnedThree', ['red', 'red', 'green', 'blue']],
    ['mirroredVertical', ['red', 'green', 'red', 'blue']],
    ['mirroredHorizontal', ['blue', 'red', 'green', 'red']],
  ])('applies the %s property as the HEIF standard says', async (name, quarters) => {
    const req = request(heics[name]);
    await convertFile(req);
    expect(await pictureOf(req.out)).toEqual({ ...WIC_SIZES[name], quarters });
  });

  it('shows a file with only an EXIF turn as the HEIF standard does, which ignores it', async () => {
    const req = request(heics.exifRotated);
    await convertFile(req);
    expect(await pictureOf(req.out)).toEqual({ width: 320, height: 240, quarters: UPRIGHT_QUARTERS });
  });

  it('decodes a grid of tiles (a phone photo is one) as one picture without seams', async () => {
    const req = request(heics.grid);
    expect(await convertFile(req)).toEqual({ width: 2048, height: 1536, images: 1, primary: 1 });
    expect(await pictureOf(req.out)).toEqual({ width: 2048, height: 1536, quarters: UPRIGHT_QUARTERS });
    // The colour is exact where the scene is flat: the red half is (220, 30, 30) to within the codec's rounding.
    const { data, info } = await sharp(req.out).raw().toBuffer({ resolveWithObject: true });
    const at = (x: number, y: number): number[] => [...data.subarray((y * info.width + x) * info.channels, (y * info.width + x) * info.channels + 3)];
    for (const [x, y] of [[100, 100], [1023 - 100, 1400], [512, 512], [1024 - 3, 768]]) {
      for (const [c, want] of [220, 30, 30].entries()) expect(Math.abs(at(x!, y!)[c]! - want)).toBeLessThanOrEqual(8);
    }
  });

  it('keeps a file\'s colour as it is signalled: a flat red is red, not the washed-out one an unsignalled matrix gives', async () => {
    const req = request(heics.plain);
    await convertFile(req);
    const { data, info } = await sharp(req.out).raw().toBuffer({ resolveWithObject: true });
    const i = (60 * info.width + 40) * info.channels;
    expect(Math.max(...[data[i]! - 220, data[i + 1]! - 30, data[i + 2]! - 30].map(Math.abs))).toBeLessThanOrEqual(8);
  });
});

describe('a file with two images', () => {
  it('converts the primary one and says how many there were', async () => {
    const req = request(heics.collection);
    expect(await convertFile(req)).toEqual({ width: 320, height: 240, images: 2, primary: 1 });
    expect(await pictureOf(req.out)).toEqual({ width: 320, height: 240, quarters: UPRIGHT_QUARTERS });
  });
});

describe('quality', () => {
  it('writes a smaller file at quality 1 than at quality 100 and accepts both ends', async () => {
    const [low, high] = [request(heics.grid, { quality: 1 }), request(heics.grid, { quality: 100 })];
    await Promise.all([convertFile(low), convertFile(high)]);
    expect((await stat(low.out)).size).toBeLessThan((await stat(high.out)).size);
  });
});

describe('a file that is not a picture it can make', () => {
  it.each([
    ['an empty file', Buffer.alloc(0), /is empty/],
    ['text', Buffer.from('this is not a picture at all, just text'), /not a HEIC\/HEIF file/],
    ['bytes of nothing', Buffer.alloc(4096, 0xff), /not a HEIC\/HEIF file/],
  ])('refuses %s with a message and writes nothing', async (_name, content, message) => {
    const src = path.join(dir, `junk-${(counter += 1)}.heic`);
    await writeFile(src, content);
    const req = request(src);
    await expect(convertFile(req)).rejects.toThrow(message);
    expect(await gone(req.out)).toBe(true);
  });

  // A card pulled mid-copy leaves a file like these. Left to its defaults libheif conceals the tiles it cannot read and gives a picture
  // with a green fill where they were; the decoder asks for strict decoding so that picture is never made (measured: green at 0, 136, 0).
  it.each([
    ['a grid with its last two thirds missing', 'grid', 1 / 3],
    ['a grid with only its last tenth missing', 'grid', 0.9],
    ['a single picture with its tail missing', 'plain', 0.9],
  ] as const)('refuses %s, in libheif\'s words, and writes nothing', async (_name, which, keep) => {
    const whole = await readFile(heics[which]);
    const src = path.join(dir, `cut-${(counter += 1)}.heic`);
    await writeFile(src, whole.subarray(0, Math.floor(whole.length * keep)));
    const req = request(src);
    await expect(convertFile(req)).rejects.toThrow(HeifWasmError);
    await expect(convertFile(request(src))).rejects.toThrow(/outside of file bounds|Unexpected end of file/);
    expect(await gone(req.out)).toBe(true);
  });

  it('refuses a picture coded with AV1 (an AVIF named .heic) in words that name the codec', async () => {
    const src = path.join(dir, 'av1.heic');
    await sharp({ create: { width: 64, height: 48, channels: 3, background: '#c33' } }).avif().toFile(src);
    const req = request(src);
    await expect(convertFile(req)).rejects.toThrow(/AV1/);
    expect(await gone(req.out)).toBe(true);
  });
});

describe('the limits, which a hostile file runs into', () => {
  it('refuses a picture of more pixels than the cap, says both numbers, and leaves no file (that the pixels are never made is the code’s order, not asserted here)', async () => {
    const req = request(heics.grid, { maxPixels: 3_000_000 });
    await expect(convertFile(req)).rejects.toThrow('the picture is 3.1 megapixels (2048x1536); the built-in HEIC decoder takes up to 3.0 megapixels');
    expect(await gone(req.out)).toBe(true);
  });

  it('takes a picture of exactly the cap', async () => {
    const req = request(heics.plain, { maxPixels: 320 * 240 });
    expect(await convertFile(req)).toMatchObject({ width: 320, height: 240 });
  });

  it('measures a rotated picture by its pixels, whichever way it is turned', async () => {
    await expect(convertFile(request(heics.rotated, { maxPixels: 100 }))).rejects.toThrow('megapixels');
  });

  it('refuses a file larger than the size cap, and says both sizes (that it is not read is the code’s order, not asserted here)', async () => {
    const req = request(heics.plain, { maxFileBytes: 100 });
    await expect(convertFile(req)).rejects.toThrow(/^the file is \d+ bytes; the built-in HEIC decoder takes files up to 100 bytes$/);
  });

  it('states its caps: 64 megapixels and 256 MiB', () => {
    expect(MAX_PIXELS).toBe(64_000_000);
    expect(MAX_FILE_BYTES).toBe(256 * 1024 * 1024);
  });
});

describe('the child process entry', () => {
  const run = async (argv: string[]): Promise<{ code: number; out: string; err: string }> => {
    let out = '';
    let err = '';
    const code = await main(argv, { out: (text) => (out += text), err: (text) => (err += text) });
    return { code, out, err };
  };

  it('prints one result line and exits 0', async () => {
    const out = path.join(dir, 'main-ok.jpg.part');
    const { code, out: said, err } = await run([heics.collection, out, '85', String(MAX_PIXELS), String(MAX_FILE_BYTES)]);
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expect(said).toBe(`${RESULT_PREFIX}${JSON.stringify({ width: 320, height: 240, images: 2, primary: 1 })}\n`);
    expect((await stat(out)).size).toBeGreaterThan(0);
  });

  it('says why on stderr and exits 1 for a file it refuses', async () => {
    const src = path.join(dir, 'main-junk.heic');
    await writeFile(src, 'nope nope nope nope');
    const { code, out, err } = await run([src, path.join(dir, 'main-bad.jpg.part'), '90', String(MAX_PIXELS), String(MAX_FILE_BYTES)]);
    expect(code).toBe(1);
    expect(out).toBe('');
    expect(err).toMatch(/^the file is not a HEIC\/HEIF file libheif can read/);
  });

  it.each([
    [[]],
    [['a', 'b', 'nine', '1', '1']],
    [['a', 'b', '90', '0', '1']],
    [['a', 'b', '101', '1', '1']],
    [['a', 'b', '90', '1']],
  ])('refuses arguments it does not understand (%j) with a usage line', async (argv) => {
    const { code, err } = await run(argv);
    expect(code).toBe(2);
    expect(err).toMatch(/^usage: /);
  });

  it('turns an unexpected failure into a message and exit 1, never a crash', async () => {
    const { code, err } = await run([path.join(dir, 'does-not-exist.heic'), path.join(dir, 'x.part'), '90', String(MAX_PIXELS), String(MAX_FILE_BYTES)]);
    expect(code).toBe(1);
    expect(err).toMatch(/could not read the file/);
  });
});

// Every decode is judged by what the picture should be, not only by another decoder: the scene is drawn here at the file's size, turned
// or mirrored the way the file's property says, and the JPEG must be within a stated distance of it. The distance is HEVC's and JPEG's
// loss at the scene's edges: measured on this PC the mean is 0.7 to 1.1 of 255 and the worst quarter 1.0 (quality 90).
describe('judged by the source picture (the scene the encoder was given)', () => {
  const MEAN_LIMIT = 1.5;
  const QUARTER_LIMIT = 2;

  it.each<[WicHeicName, SceneTurn | undefined]>([
    ['plain', undefined],
    ['exifRotated', undefined],
    ['icc', undefined],
    ['bare', undefined],
    ['collection', undefined],
    ['grid', undefined],
    ['gridTileColour', undefined],
    ['rotated', 'quarter'],
    ['turnedHalf', 'half'],
    ['turnedThree', 'three-quarters'],
    ['mirroredVertical', 'flip-top-bottom'],
    ['mirroredHorizontal', 'flip-left-right'],
  ])('%s: the JPEG is the source picture to within the codec\'s loss', async (name, turn) => {
    const req = request(heics[name]);
    await convertFile(req);
    const source = path.join(dir, `source-${name}.png`);
    await writeSceneSource(source, WIC_SIZES[name], turn);
    const difference = await pixelDifference(req.out, source);
    const worstQuarter = Math.max(...difference.quarters.a.flatMap((q, i) => q.map((v, c) => Math.abs(v - difference.quarters.b[i]![c]!))));
    console.info(`built-in decoder vs the source picture, ${name}: mean difference ${difference.mean.toFixed(2)}, worst quarter ${worstQuarter.toFixed(1)}`);
    expect(difference.width).toBe(WIC_SIZES[name].width);
    expect(difference.mean, `${name}: mean difference from the source`).toBeLessThan(MEAN_LIMIT);
    expect(worstQuarter, `${name}: worst quarter difference from the source`).toBeLessThan(QUARTER_LIMIT);
  });

  it('would catch a wrong colour matrix: the same grid with its colour description left out is far from the source', async () => {
    const req = request(path.join(HEIC_FIXTURE_DIR, 'scene-grid.heic'));
    await convertFile(req);
    const source = path.join(dir, 'source-no-colr.png');
    await writeSceneSource(source, WIC_SIZES.grid);
    const difference = await pixelDifference(req.out, source);
    expect(difference.mean).toBeGreaterThan(8);
  });
});

describe('the fixtures', () => {
  it('are small enough to commit (100 KB each): all four files of the folder', async () => {
    const committed = (await readdir(HEIC_FIXTURE_DIR)).filter((name) => name.endsWith('.heic')).toSorted();
    expect(committed).toEqual(['scene-320-exif.heic', 'scene-320.heic', 'scene-grid.heic', 'scene-two.heic']);
    for (const name of committed) expect((await stat(path.join(HEIC_FIXTURE_DIR, name))).size).toBeLessThan(100 * 1024);
  });
});

describe('what the strict-decode offset and the 10-bit behaviour stand on', () => {
  const here = (file: string): string => fileURLToPath(new URL(file, import.meta.url));

  it('pins libheif-js to the exact version the offset was proven on, in package.json and in what is installed', async () => {
    const manifest = JSON.parse(await readFile(here('../../package.json'), 'utf8')) as { dependencies: Record<string, string> };
    expect(manifest.dependencies['libheif-js']).toBe('1.23.5');
    const installed = JSON.parse(await readFile(createRequire(import.meta.url).resolve('libheif-js/package.json'), 'utf8')) as { version: string };
    // A version bump fails here first: STRICT_DECODING_OFFSET in heif-wasm.ts is libheif 1.23's struct layout, to be proven again by the cut-grid cases above.
    expect(installed.version).toBe('1.23.5');
  });

  it('the 10-bit evidence: the Linux lane keeps its 10-bit case, running, unless the decoder refuses bit depths above 8', async () => {
    const decoder = await readFile(here('./heif-wasm.ts'), 'utf8');
    const code = decoder.split('\n').filter((line) => !line.trimStart().startsWith('*') && !line.trimStart().startsWith('//'));
    const refuses = code.some((line) => line.includes('_heif_image_handle_get_luma_bits_per_pixel'));
    if (refuses) return; // the decoder says no to 10-bit itself: nothing is left to prove by a comparison
    const lane = await readFile(here('./heif.lane.test.ts'), 'utf8');
    // The describe holding the case is gated on heif-enc only, and the case itself is a plain `it` that judges the real 10-bit file against the known scene.
    expect(lane).toMatch(/describe\.skipIf\(!HAS_HEIF\)\('the HEIC\/HEIF transform over files heif-enc makes'/);
    expect(lane).toMatch(/^ {4}it\('makes the picture of the known scene of a 10-bit file[^\n]*\n {6}const jpeg = await deriveOne\('tenBit'\);/m);
    // The case's body, not only its title: the picture is judged against the scene it was encoded from, and both limits are asserted.
    const from = lane.search(/^ {4}it\('makes the picture of the known scene of a 10-bit file/m);
    const body = lane.slice(from, lane.indexOf('\n    });\n', from));
    expect(body).toMatch(/await writeSceneSource\(truth, \{ width: 320, height: 240 \}\)/);
    expect(body).toMatch(/await pixelDifference\(jpeg, truth\)/);
    expect(body).toMatch(/expect\(difference\.mean[^\n]*\)\.toBeLessThan\(\d+(?:\.\d+)?\)/);
    expect(body).toMatch(/expect\(worstQuarter[^\n]*\)\.toBeLessThan\(\d+(?:\.\d+)?\)/);
    expect(lane).not.toMatch(/\b(?:it|describe)\.(?:skip|todo)\b|\bxit\(|\bxdescribe\(/);
  });
});
