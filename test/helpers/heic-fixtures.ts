import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { iccProperty, imirProperty, irotProperty, nclxProperty, tinyIccProfile, withProperty } from './heic-patch.ts';

/**
 * HEIC files for the tests that run on a machine with no libheif tool (Windows): four small files the Windows HEIF encoder wrote
 * (test/fixtures/heic, the README there says how), and the variants made of them the way `transform-media.ts` makes the lane's:
 * an item property added to the finished file (`heic-patch.ts`). No encoder is needed, so these run on both machines. Every one
 * shows the lane's scene (red on the left, blue top right, green bottom right) upright.
 */
export const HEIC_FIXTURE_DIR = fileURLToPath(new URL('../fixtures/heic/', import.meta.url));

/** The colour the Windows encoder codes in, which its files do not say: BT.709 matrix, full range (H.273 matrix 1, `video_full_range_flag` 1). */
const ENCODED_AS = { primaries: 1, transfer: 13, matrix: 1 } as const;

export const WIC_HEIC_NAMES = ['plain', 'rotated', 'turnedHalf', 'turnedThree', 'mirroredVertical', 'mirroredHorizontal', 'icc', 'bare', 'grid', 'collection', 'exifRotated'] as const;
export type WicHeicName = (typeof WIC_HEIC_NAMES)[number];

interface Recipe {
  /** The committed file it starts from. */
  from: 'scene-320.heic' | 'scene-320-exif.heic' | 'scene-grid.heic' | 'scene-two.heic';
  file: string;
  /** Property boxes added to the primary image, in order, with whether each is `essential`. */
  add?: Array<{ box: Buffer; essential: boolean }>;
}

const colour = { box: nclxProperty(ENCODED_AS), essential: false };
const turned = (quarters: 1 | 2 | 3) => [colour, { box: irotProperty(quarters), essential: true }];

const RECIPES: Record<WicHeicName, Recipe> = {
  plain: { from: 'scene-320.heic', file: 'plain.heic', add: [colour] },
  rotated: { from: 'scene-320.heic', file: 'rotated.heic', add: turned(1) },
  turnedHalf: { from: 'scene-320.heic', file: 'turned-half.heic', add: turned(2) },
  turnedThree: { from: 'scene-320.heic', file: 'turned-three.heic', add: turned(3) },
  mirroredVertical: { from: 'scene-320.heic', file: 'mirrored-v.heic', add: [colour, { box: imirProperty(0), essential: true }] },
  mirroredHorizontal: { from: 'scene-320.heic', file: 'mirrored-h.heic', add: [colour, { box: imirProperty(1), essential: true }] },
  icc: { from: 'scene-320.heic', file: 'icc.heif', add: [colour, { box: iccProperty(tinyIccProfile()), essential: false }] },
  bare: { from: 'scene-320.heic', file: 'bare.hif', add: [colour] },
  grid: { from: 'scene-grid.heic', file: 'grid.heic', add: [colour] },
  collection: { from: 'scene-two.heic', file: 'collection.heic', add: [colour] },
  // Written once by exiftool with the lane's camera tags and EXIF Orientation 6, and committed: exiftool's own HEIC writing is not repeatable on this encoder's files.
  exifRotated: { from: 'scene-320-exif.heic', file: 'exif-rotated.HEIC' },
};

/** The picture size the recipe's file has before any turn. */
export const WIC_SIZES: Record<WicHeicName, { width: number; height: number }> = {
  plain: { width: 320, height: 240 },
  rotated: { width: 240, height: 320 },
  turnedHalf: { width: 320, height: 240 },
  turnedThree: { width: 240, height: 320 },
  mirroredVertical: { width: 320, height: 240 },
  mirroredHorizontal: { width: 320, height: 240 },
  icc: { width: 320, height: 240 },
  bare: { width: 320, height: 240 },
  grid: { width: 2048, height: 1536 },
  collection: { width: 320, height: 240 },
  exifRotated: { width: 320, height: 240 },
};

/** Makes one fixture in `dir` and returns its path. */
async function makeOne(dir: string, recipe: Recipe): Promise<string> {
  await mkdir(dir, { recursive: true });
  const out = path.join(dir, recipe.file);
  if (recipe.add === undefined) {
    await copyFile(path.join(HEIC_FIXTURE_DIR, recipe.from), out);
    return out;
  }
  let heic: Buffer = await readFile(path.join(HEIC_FIXTURE_DIR, recipe.from));
  for (const { box, essential } of recipe.add) heic = withProperty(heic, box, essential);
  await writeFile(out, heic);
  return out;
}

/** Makes the one fixture `name` in `dir` (under the file name the recipe gives it, or `fileName`) and returns its path. */
export const makeWicHeic = (dir: string, name: WicHeicName, fileName?: string): Promise<string> => makeOne(dir, fileName === undefined ? RECIPES[name] : { ...RECIPES[name], file: fileName });

/** Makes every fixture in `dir`, by name. */
export async function makeWicHeics(dir: string): Promise<Record<WicHeicName, string>> {
  const made = await Promise.all(WIC_HEIC_NAMES.map(async (name) => [name, await makeOne(dir, RECIPES[name])] as const));
  return Object.fromEntries(made) as Record<WicHeicName, string>;
}
