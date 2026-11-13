import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RAW_EXTENSIONS } from '@aim/core/layout';
import type { MediaFile } from '@aim/core/plugins';
import { TINY_JPEG } from '../../../../test/helpers/media.ts';
import { realToolFile } from '../../../../test/helpers/real-tool.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { endExiftool, getExiftool, readDates } from '../dates.ts';
import { commandExists } from '../sys.ts';
import { dngTransformer } from './dng.ts';
import { derivedPath } from './paths.ts';

/**
 * The DNG transform against the real dnglab, the release the Dockerfile pins (R541, R534). It runs where dnglab is
 * (preflight:linux installs the pinned .deb and fails loudly without it) and is skipped on a box without it. No tool can
 * make a RAW with real sensor data (R535), so what runs for real is the command path: the pinned version, dnglab taking
 * every option the transform passes, its refusal of a file it has no decoder for, and its failure on a missing one. A
 * supported camera's conversion runs over the RAW files the owner has put in `test/fixtures/media/` (its README says how
 * to name them), one case per file, and is skipped when there are none.
 */
const HAS_DNGLAB = await commandExists('dnglab');

const execFileAsync = promisify(execFile);
const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const OWNER_DIR = path.join(ROOT, 'test', 'fixtures', 'media');
/** Every `raw-<camera>.<ext>` the owner has, but DNG itself (the transform passes a DNG by). */
const RAWS = existsSync(OWNER_DIR)
  ? readdirSync(OWNER_DIR).filter((name) => /^raw-.+\.[a-z0-9]+$/i.test(name) && RAW_EXTENSIONS.has(path.extname(name).slice(1).toLowerCase()) && path.extname(name).toLowerCase() !== '.dng')
  : [];

/** The release the Dockerfile pins: the one line the image, the lane and the smoke all read. */
const PINNED = /^ARG DNGLAB_VERSION=(\d{1,3}\.\d{1,3}\.\d{1,3})$/m.exec(readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8'))?.[1];

let dir: string;
const contexts: TestExportContext[] = [];

async function derive(source: string, config: Record<string, unknown> = {}): Promise<{ made: Array<Partial<MediaFile>>; ctx: TestExportContext }> {
  const ctx = makeTestContext();
  contexts.push(ctx);
  const file: MediaFile = { path: source, relpath: `DCIM/100/${path.basename(source)}`, size: (await stat(source).catch(() => ({ size: 0 }))).size, mtime: 0, kind: 'photo', fileRowId: 1 };
  const transformer = dngTransformer.create('lane', dngTransformer.config.parse(config));
  const made: Array<Partial<MediaFile>> = [];
  for await (const out of transformer.transform([structuredClone(file)], ctx)) made.push(out);
  return { made, ctx };
}

describe.skipIf(!HAS_DNGLAB)('the DNG transform against the real dnglab', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'aim-dng-lane-'));
    await mkdir(path.join(dir, 'card'), { recursive: true });
  });

  afterAll(async () => {
    await Promise.all([rm(dir, { recursive: true, force: true }), ...contexts.map((c) => c.cleanup()), endExiftool()]);
  });

  it('is the release the Dockerfile pins', async () => {
    expect(PINNED).toBeDefined();
    const { stdout } = await execFileAsync(await realToolFile('dnglab'), ['--version']);
    expect(stdout.trim()).toBe(`dnglab ${PINNED}`);
  });

  it.each([
    [{}],
    [{ compression: 'none', embed_original: true, preview: false }],
    [{ compression: 'lossless', embed_original: false, preview: true }],
  ])('passes a file dnglab has no decoder for through with its message, for the options %j', async (config) => {
    // A JPEG body under a RAW name: dnglab parses every option first (a rejected one would be a failure, exit 2), then finds no decoder (exit 7).
    const source = path.join(dir, 'card', 'DSC_0001.NEF');
    await writeFile(source, TINY_JPEG);
    const { made, ctx } = await derive(source, config);
    expect(made).toHaveLength(1);
    expect(made[0]!.path).toBe(source);
    expect(ctx.logs).toEqual([expect.stringMatching(/^info: dnglab cannot convert DCIM\/100\/DSC_0001\.NEF, the original goes on unconverted: No decoder found, model '/)]);
    await expect(stat(derivedPath(ctx, 'dng', 'lane', { relpath: 'DCIM/100/DSC_0001.NEF' }, '.dng'))).rejects.toThrow();
  });

  it('fails a file that is not there, as dnglab does (exit 5), rather than passing it through', async () => {
    await expect(derive(path.join(dir, 'card', 'GONE.ARW'))).rejects.toThrow(/dnglab exited with code 5/);
  });

  it('leaves a DNG alone without running dnglab', async () => {
    const source = path.join(dir, 'card', 'IMG_0001.DNG');
    await writeFile(source, 'not read');
    const { made, ctx } = await derive(source);
    expect(made).toHaveLength(1);
    expect(ctx.logs).toEqual([]);
    // The transform makes the work folder before it runs dnglab, so no folder is the proof that dnglab never ran (ledger 309).
    expect(existsSync(path.join(ctx.workDir, 'dng-lane'))).toBe(false);
  });
});

describe.skipIf(!HAS_DNGLAB || RAWS.length === 0)('the owner\'s RAW files', { timeout: 120_000 }, () => {
  const datesOf = async (file: string) => (await readDates([{ path: file, mtime: 0 }], { clockOffsetMs: 0 }))[0]!;
  const tagsOf = async (file: string) =>
    (await getExiftool().read(file)) as unknown as Partial<Record<'Make' | 'Model' | 'FileType' | 'LensModel' | 'ExposureTime' | 'FNumber' | 'ISO' | 'FocalLength' | 'Artist', unknown>>;

  it.each(RAWS)('%s becomes a DNG that exiftool reads with its capture time, make and model, or dnglab\'s refusal is logged', async (name) => {
    const source = path.join(OWNER_DIR, name);
    const { made, ctx } = await derive(source);
    if (made.length === 1) {
      // A camera dnglab does not support (yet): the original goes on and dnglab said why.
      expect(ctx.logs.join('\n')).toContain('No decoder found');
      return;
    }
    const dng = made[1]!;
    expect(dng).toMatchObject({ variant: 'dng' });
    expect(path.extname(dng.path!)).toBe('.dng');
    const [dngTags, rawTags] = await Promise.all([tagsOf(dng.path!), tagsOf(source)]);
    expect(dngTags.FileType).toBe('DNG');
    expect([dngTags.Make, dngTags.Model]).toEqual([rawTags.Make, rawTags.Model]);
    // The DNG carries the whole of the original's metadata (the copy of Task 133e), not only the camera's name: every one of these
    // the RAW has is the DNG's too.
    for (const tag of ['LensModel', 'ExposureTime', 'FNumber', 'ISO', 'FocalLength', 'Artist'] as const) {
      if (rawTags[tag] !== undefined) expect(String(dngTags[tag]), tag).toBe(String(rawTags[tag]));
    }
    expect(await datesOf(dng.path!)).toEqual(await datesOf(source));
  });

  it.each(RAWS)('%s converts with every option turned the other way', async (name) => {
    const { made } = await derive(path.join(OWNER_DIR, name), { compression: 'none', embed_original: true, preview: false });
    // Same rule as above: a DNG when dnglab knows the camera, the original alone when it does not.
    expect([1, 2]).toContain(made.length);
    if (made.length === 2) expect((await stat(made[1]!.path!)).size).toBeGreaterThan(0);
  });
});
