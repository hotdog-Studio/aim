import { existsSync, readdirSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { afterAll, describe, expect, it } from 'vitest';
import { RAW_EXTENSIONS } from '@aim/core/layout';
import type { MediaFile } from '@aim/core/plugins';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { endExiftool, getExiftool, readDates } from '../dates.ts';
import { embeddedPreviews } from '../previews.ts';
import { previewJpegTransformer } from './preview-jpeg.ts';

/**
 * The RAW and MPO transform over the owner's own camera files (Task 105), which no tool can make: a real RAW from a
 * camera, with the maker's real embedded preview, and a real 3D photo. The generated cases (a DNG with a PreviewImage, an
 * MPO built from bytes) run in `preview-jpeg.test.ts`; this file runs one case per file the owner has put in
 * `test/fixtures/media/` (its README says how to name them) and is skipped for each that is absent.
 */
const OWNER_DIR = fileURLToPath(new URL('../../../../test/fixtures/media/', import.meta.url));
const ownerFiles = (): string[] => (existsSync(OWNER_DIR) ? readdirSync(OWNER_DIR).filter((name) => /^(raw-.+|3d)\.[a-z0-9]+$/i.test(name)) : []);
const isRawName = (name: string): boolean => RAW_EXTENSIONS.has(path.extname(name).slice(1).toLowerCase());
const RAWS = ownerFiles().filter(isRawName);
const MPOS = ownerFiles().filter((name) => path.extname(name).toLowerCase() === '.mpo');

/** The work dirs of the cases, removed at the end (the JPEGs are read after the transform ran). */
const contexts: TestExportContext[] = [];

afterAll(async () => {
  await Promise.all([...contexts.map((c) => c.cleanup()), endExiftool()]);
});

async function derive(name: string, config: Record<string, unknown>): Promise<{ made: Array<Partial<MediaFile>>; source: MediaFile; ctx: TestExportContext }> {
  const ctx = makeTestContext();
  contexts.push(ctx);
  const file = path.join(OWNER_DIR, name);
  const source: MediaFile = { path: file, relpath: `DCIM/${name}`, size: (await stat(file)).size, mtime: 0, kind: 'photo', fileRowId: 1 };
  const transformer = previewJpegTransformer.create('lane', previewJpegTransformer.config.parse(config));
  const made: Array<Partial<MediaFile>> = [];
  for await (const out of transformer.transform([structuredClone(source)], ctx)) made.push(out);
  return { made, source, ctx };
}

const datesOf = async (file: string) => (await readDates([{ path: file, mtime: 0 }], { clockOffsetMs: 0 }))[0]!;

describe.skipIf(RAWS.length === 0)('the owner\'s RAW files', () => {
  it.each(RAWS)('%s gives its largest embedded preview as an upright JPEG with its capture time, or passes through', async (name) => {
    const source = path.join(OWNER_DIR, name);
    const { made, ctx } = await derive(name, {});
    if (made.length === 1) {
      // Too small a preview (or none) for the default 1600 px: the original only, and the job log said why (ledger 255).
      expect(made[0]!.path).toBe(source);
      expect(ctx.logs).toEqual([expect.stringMatching(/^info: .*(no embedded JPEG preview in |the largest embedded preview of ).*pass through unconverted$/)]);
      return;
    }
    const jpeg = made[1]!;
    expect(jpeg).toMatchObject({ variant: 'jpeg' });
    const meta = await sharp(jpeg.path!).metadata();
    expect(meta.format).toBe('jpeg');
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeGreaterThanOrEqual(1600);
    expect(((await getExiftool().read(jpeg.path!)) as unknown as { Orientation?: number }).Orientation).toBe(1);
    expect(await datesOf(jpeg.path!)).toEqual(await datesOf(source));
  });

  it.each(RAWS)('%s converts at min_long_edge 1 with the largest preview it has', async (name) => {
    const { made } = await derive(name, { min_long_edge: 1 });
    // A RAW with no embedded JPEG at all stays a pass-through; any other gives its JPEG.
    const has = (await embeddedPreviews(path.join(OWNER_DIR, name))).length > 0;
    expect(made).toHaveLength(has ? 2 : 1);
  });
});

describe.skipIf(MPOS.length === 0)('the owner\'s 3D photos', () => {
  it.each(MPOS)('%s gives its left eye, and with both_eyes the right as well', async (name) => {
    const { made } = await derive(name, { both_eyes: true });
    expect(made.map((m) => m.variant)).toEqual([undefined, 'jpeg', 'jpeg-right']);
    const [left, right] = await Promise.all([sharp(made[1]!.path!).metadata(), sharp(made[2]!.path!).metadata()]);
    expect([left.format, right.format]).toEqual(['jpeg', 'jpeg']);
    expect([right.width, right.height]).toEqual([left.width, left.height]);
  });
});
