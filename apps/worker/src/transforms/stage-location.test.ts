import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaFile } from '@aim/core/plugins';
import { TransformInstanceSchema } from '@aim/core/settings';
import type { TransformInstance } from '@aim/core/settings';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { srgbJpeg, tagsOf, writeTags } from '../../test/helpers/share-fixtures.ts';
import { endExiftool } from '../dates.ts';
import { builtinRegistry } from '../plugins/load.ts';
import { runTransforms } from './stage.ts';

/**
 * A removed location through the stage, with the real built-in transforms: a share copy whose location was removed never gains a GPS
 * position from the metadata stamp's GPX folder, whichever of the two runs first. The original keeps being geotagged.
 */

afterAll(async () => {
  await endExiftool();
});

const TAKEN = { year: 2026, month: 10, day: 23, hour: 14, minute: 30, second: 12 };
const GPX = `<?xml version="1.0"?><gpx version="1.1" creator="test"><trk><trkseg>
<trkpt lat="51" lon="-1"><time>2026-10-23T14:30:00Z</time></trkpt>
<trkpt lat="52" lon="1"><time>2026-10-23T14:31:00Z</time></trkpt>
</trkseg></trk></gpx>`;

let dir: string;
let ctx: TestExportContext;
let tracks: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'aim-stage-location-'));
  ctx = makeTestContext();
  vi.stubEnv('AIM_ALLOWED_ROOTS', dir);
  tracks = path.join(dir, 'tracks');
  await mkdir(tracks, { recursive: true });
  await writeFile(path.join(tracks, 'day.gpx'), GPX);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
});

const instance = (id: string, type: string, config: Record<string, unknown>): TransformInstance => TransformInstanceSchema.parse({ id, type, name: id, config });

async function card(): Promise<MediaFile> {
  const file = path.join(dir, 'card', 'DCIM', 'IMG_0001.JPG');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, await srgbJpeg(64, 48));
  // The photo carries a place of its own, so the share copy has one to remove.
  await writeTags(file, ['-GPSLatitude=10', '-GPSLatitudeRef=N', '-GPSLongitude=20', '-GPSLongitudeRef=E']);
  return { path: file, relpath: 'DCIM/IMG_0001.JPG', size: (await stat(file)).size, mtime: 0, kind: 'photo', fileRowId: 1, taken: TAKEN, taken_at: '2026-10-23T14:30:12', camera: 'ILCE-7M4', make: 'Sony' };
}

const hasPlace = (tags: Record<string, unknown>): boolean => Object.keys(tags).some((k) => k.includes('GPS') && !k.startsWith('Composite:'));

/** The latitudes the file and its sidecars hold. */
async function latitudesOf(file: MediaFile): Promise<number[]> {
  const tags = await Promise.all([file.path, ...(file.derivedSidecars ?? [])].map((p) => tagsOf(p)));
  return tags.flatMap((t) => [t['GPS:GPSLatitude'], t['XMP-exif:GPSLatitude']]).filter((v): v is number => typeof v === 'number');
}

async function placesOf(file: MediaFile): Promise<string[]> {
  const found: string[] = [];
  if (hasPlace(await tagsOf(file.path))) found.push(file.path);
  for (const sidecar of file.derivedSidecars ?? []) if (hasPlace(await tagsOf(sidecar))) found.push(sidecar);
  return found;
}

describe.each([
  ['the share copy, then the stamp', ['share', 'stamp']],
  ['the stamp, then the share copy', ['stamp', 'share']],
])('%s', (_label, order) => {
  it.each([
    ['sidecar', { write: 'sidecar' }],
    ['copy', { write: 'copy' }],
  ])('never puts a position back into the location-removed share copy (stamp writes a %s)', async (_mode, write) => {
    const steps: Record<string, TransformInstance> = {
      share: instance('share', 'share', {}),
      stamp: instance('stamp', 'metadata', { artist: 'Jane', gpx_dir: tracks, gpx_overwrite: true, ...write }),
    };
    const out = await runTransforms(order.map((id) => steps[id]!), builtinRegistry(), [await card()], ctx);
    const shared = out.files.filter((f) => f.variant?.startsWith('share'));
    expect(out.failures).toEqual([]);
    expect(shared.length).toBeGreaterThan(0);
    for (const copy of shared) {
      expect(copy.locationRemoved).toBe(true);
      expect(await placesOf(copy)).toEqual([]);
    }
    // The track still geotags the originals (gpx_overwrite is on, so it replaces the camera's 10 N): the sidecar or the stamped copy.
    const others = out.files.filter((f) => !f.variant?.startsWith('share'));
    expect((await Promise.all(others.map(latitudesOf))).flat().some((lat) => Math.abs(lat - 51.2) < 0.01)).toBe(true);
  }, 20_000); // the real share (libvips) and stamp (exiftool) transforms under the lane's load (1.6 s measured)
});
