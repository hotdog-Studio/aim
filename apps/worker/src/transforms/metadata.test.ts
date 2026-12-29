import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isSidecarOutput } from '@aim/core/plugins';
import type { MediaFile, SidecarOutput } from '@aim/core/plugins';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { srgbJpeg, tagsOf, writeTags } from '../../test/helpers/share-fixtures.ts';
import { endExiftool } from '../dates.ts';
import { builtinRegistry } from '../plugins/load.ts';
import { MetadataConfigSchema, createMetadataTransformer, locate, metadataTransformer, parseGpx, stampArgs } from './metadata.ts';
import type { MetadataConfig, TrackPoint } from './metadata.ts';
import { derivedPath } from './paths.ts';

/** The ways any folder is allowed on this machine: `*`, and, on every system but macOS (where the desktop app does not run), an unset list in desktop mode. */
const ANY_FOLDER_STUBS = [
  () => vi.stubEnv('AIM_ALLOWED_ROOTS', '*'),
  ...(process.platform === 'darwin' ? [] : [() => { vi.stubEnv('AIM_ALLOWED_ROOTS', ''); vi.stubEnv('AIM_DESKTOP', '1'); }]),
];

afterAll(async () => {
  await endExiftool();
});

const TAKEN = { year: 2026, month: 10, day: 23, hour: 14, minute: 30, second: 12 };
const RELPATH = 'DCIM/100MSDCF/IMG_0001.JPG';

let dir: string;
let ctx: TestExportContext;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'aim-metadata-'));
  ctx = makeTestContext();
  vi.stubEnv('AIM_ALLOWED_ROOTS', dir);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
});

/** A real JPEG on a pretend card, taken at TAKEN. */
async function photo(relpath = RELPATH, extra: Partial<MediaFile> = {}): Promise<MediaFile> {
  const file = path.join(dir, 'card', ...relpath.split('/'));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, await srgbJpeg(64, 48));
  return { path: file, relpath, size: (await stat(file)).size, mtime: 0, kind: 'photo', fileRowId: 1, taken: TAKEN, taken_at: '2026-10-23T14:30:12', camera: 'ILCE-7M4', make: 'Sony', ...extra };
}

type Out = MediaFile | SidecarOutput;

/** What the transform yields for `file` under `config`, the way the stage calls it (a deep copy in a one-element array). */
async function run(file: MediaFile, config: Partial<MetadataConfig> = {}, type = metadataTransformer, id = 'stamp'): Promise<Out[]> {
  const transformer = type.create(id, type.config.parse(config));
  const outputs: Out[] = [];
  for await (const out of transformer.transform([structuredClone(file)], ctx)) outputs.push(out);
  return outputs;
}

const sidecarsOf = (outputs: Out[]): SidecarOutput[] => outputs.filter((o): o is SidecarOutput => isSidecarOutput(o));
const filesOf = (outputs: Out[]): MediaFile[] => outputs.filter((o): o is MediaFile => !isSidecarOutput(o));
/** The tags an exiftool argument list leaves out (`-x <tag>`), read from the list itself: a joined string also holds temp paths, and a random folder name can spell any short token. */
const excludedBy = (args: readonly string[]): string[] => args.flatMap((arg, i) => (arg === '-x' ? [args[i + 1] ?? ''] : []));
const sha = async (file: string): Promise<string> => createHash('sha256').update(await readFile(file)).digest('hex');

/** A GPX document with `points`, each `[time, lat, lon, ele?]`. */
function gpx(points: Array<[string, number, number, number?]>): string {
  const pts = points.map(([time, lat, lon, ele]) => {
    const elevation = ele === undefined ? '' : '<ele>' + ele + '</ele>';
    return `<trkpt lat="${lat}" lon="${lon}">${elevation}<time>${time}</time></trkpt>`;
  });
  return `<?xml version="1.0"?><gpx version="1.1" creator="test"><trk><name>t</name><trkseg>${pts.join('\n')}</trkseg></trk></gpx>`;
}

async function gpxDir(name: string, points: Array<[string, number, number, number?]>): Promise<string> {
  const tracks = path.join(dir, 'tracks');
  await mkdir(tracks, { recursive: true });
  await writeFile(path.join(tracks, name), gpx(points));
  return tracks;
}

describe('the config', () => {
  it('defaults to a sidecar stamp with no fields, a 300 s gap and no tracks folder', () => {
    expect(MetadataConfigSchema.parse({})).toEqual({ artist: '', copyright: '', keywords: [], job_tags: false, gpx_overwrite: false, max_gap_s: 300, write: 'sidecar', sidecar_naming: 'stem' });
    expect(metadataTransformer).toMatchObject({ pluginKind: 'transformer', typeId: 'metadata', displayName: 'Metadata stamp' });
  });

  it('is a built-in whose form shows the keywords as lines and the tracks folder as a folder picker', () => {
    const described = builtinRegistry().describe().find((d) => d.kind === 'transformer' && d.typeId === 'metadata');
    expect(described?.builtin).toBe(true);
    const properties = (described!.schema as { properties: Record<string, Record<string, unknown>> }).properties;
    expect(properties.keywords).toMatchObject({ type: 'array', items: { type: 'string' } });
    expect(properties.gpx_dir).toMatchObject({ widget: 'dir' });
    expect(properties.write).toMatchObject({ enum: ['sidecar', 'copy'] });
    expect(properties.sidecar_naming).toMatchObject({ enum: ['stem', 'full'], default: 'stem', title: 'Sidecar name' });
  });
});

describe('parseGpx', () => {
  it('reads the position, the height and the instant of each timed track point', () => {
    const points = parseGpx(gpx([['2026-10-23T14:30:00Z', 51.5, -0.12, 35.5], ['2026-10-23T14:31:00.500Z', 51.6, -0.13]]));
    expect(points).toEqual([
      { t: Date.UTC(2026, 9, 23, 14, 30, 0), lat: 51.5, lon: -0.12, ele: 35.5 },
      { t: Date.UTC(2026, 9, 23, 14, 31, 0, 500), lat: 51.6, lon: -0.13 },
    ]);
  });

  it('reads a time with a zone offset as the instant it is', () => {
    const [point] = parseGpx(gpx([['2026-10-23T15:30:00+01:00', 1, 2]]));
    expect(point!.t).toBe(Date.UTC(2026, 9, 23, 14, 30, 0));
  });

  it('skips a point with no time, no position or a position out of range, and a self-closing one', () => {
    const xml = `<gpx><trk><trkseg>
      <trkpt lat="1" lon="2"><ele>3</ele></trkpt>
      <trkpt lat="x" lon="2"><time>2026-10-23T14:30:00Z</time></trkpt>
      <trkpt lat="91" lon="2"><time>2026-10-23T14:30:00Z</time></trkpt>
      <trkpt lat="1" lon="2"/>
      <trkpt lat="3" lon="4"><time>nonsense</time></trkpt>
      <trkpt lat='5' lon='6'><time>2026-10-23T14:30:00Z</time></trkpt>
    </trkseg></trk></gpx>`;
    expect(parseGpx(xml)).toEqual([{ t: Date.UTC(2026, 9, 23, 14, 30, 0), lat: 5, lon: 6 }]);
  });

  it('gives nothing for a document with no track points', () => {
    expect(parseGpx('<gpx><wpt lat="1" lon="2"><time>2026-10-23T14:30:00Z</time></wpt></gpx>')).toEqual([]);
  });
});

describe('locate', () => {
  const at = (s: number): number => Date.UTC(2026, 9, 23, 14, 30, 0) + s * 1000;
  const points: TrackPoint[] = [
    { t: at(0), lat: 10, lon: 20, ele: 100 },
    { t: at(100), lat: 12, lon: 24, ele: 200 },
    { t: at(1000), lat: 50, lon: 60 },
  ];

  it('interpolates between the two points around the instant when both are within the gap', () => {
    expect(locate(points, at(50), 300)).toEqual({ lat: 11, lon: 22, ele: 150 });
    expect(locate(points, at(25), 300)).toEqual({ lat: 10.5, lon: 21, ele: 125 });
  });

  it('takes the point itself at its exact instant', () => {
    expect(locate(points, at(100), 300)).toEqual({ lat: 12, lon: 24, ele: 200 });
  });

  it('takes the nearest point when only one side is within the gap', () => {
    expect(locate(points, at(-200), 300)).toEqual({ lat: 10, lon: 20, ele: 100 });
    expect(locate(points, at(1100), 300)).toEqual({ lat: 50, lon: 60 });
    // 400 s after the second point and 600 s before the third: only the second is within 450 s.
    expect(locate(points, at(500), 450)).toEqual({ lat: 12, lon: 24, ele: 200 });
  });

  it('gives no position beyond the gap on either side, or from no points', () => {
    expect(locate(points, at(-301), 300)).toBeUndefined();
    expect(locate(points, at(2000), 300)).toBeUndefined();
    expect(locate(points, at(550), 300)).toBeUndefined();
    expect(locate([], at(0), 300)).toBeUndefined();
  });

  it('leaves the height out when either neighbour has none', () => {
    expect(locate(points, at(550), 600)).toEqual({ lat: 31, lon: 42 });
  });
});

describe('stampArgs', () => {
  const stamp = { artist: 'Jane Doe', copyright: '(c) 2026 Jane', keywords: ['alpha', 'aim:job=7'] };

  it('writes XMP Creator, Rights and one removed-then-added Subject per keyword for a sidecar, then overwrite_original', () => {
    expect(stampArgs(stamp, false)).toEqual([
      '-XMP-dc:Creator=Jane Doe',
      '-XMP-dc:Rights=(c) 2026 Jane',
      '-XMP-dc:Subject-=alpha',
      '-XMP-dc:Subject+=alpha',
      '-XMP-dc:Subject-=aim:job=7',
      '-XMP-dc:Subject+=aim:job=7',
      '-overwrite_original',
    ]);
  });

  it('writes the position into XMP-exif for a sidecar, a negative one with its reference', () => {
    expect(stampArgs({ ...stamp, artist: '', copyright: '', keywords: [], fix: { lat: -33.5, lon: 151.25, ele: -12.5 } }, false)).toEqual([
      '-XMP-exif:GPSLatitude=-33.5',
      '-XMP-exif:GPSLongitude=151.25',
      '-XMP-exif:GPSAltitude=12.5',
      '-XMP-exif:GPSAltitudeRef#=1',
      '-overwrite_original',
    ]);
  });

  it('adds the EXIF Artist and Copyright and writes the EXIF GPS IFD, unsigned with its reference letters, for a copy', () => {
    expect(stampArgs({ ...stamp, keywords: [], fix: { lat: -33.5, lon: 151.25, ele: 12 } }, true)).toEqual([
      '-XMP-dc:Creator=Jane Doe',
      '-EXIF:Artist=Jane Doe',
      '-XMP-dc:Rights=(c) 2026 Jane',
      '-EXIF:Copyright=(c) 2026 Jane',
      '-GPSLatitude=33.5',
      '-GPSLatitudeRef=S',
      '-GPSLongitude=151.25',
      '-GPSLongitudeRef=E',
      '-GPSAltitude=12',
      '-GPSAltitudeRef#=0',
      '-overwrite_original',
    ]);
  });

  it('gives no arguments, not even overwrite_original, when there is nothing to write', () => {
    expect(stampArgs({ artist: '', copyright: '', keywords: [] }, false)).toEqual([]);
  });
});

describe('a sidecar stamp', () => {
  it('yields the original, then an .xmp sidecar in the work dir, and writes nothing to the original', async () => {
    const file = await photo();
    const before = await sha(file.path);
    const outputs = await run(file, { artist: 'Jane Doe' });

    expect(outputs).toHaveLength(2);
    expect(outputs[0]).toMatchObject({ relpath: file.relpath, path: file.path });
    const [sidecar] = sidecarsOf(outputs);
    expect(sidecar).toEqual({ path: derivedPath(ctx, 'metadata', 'stamp', { relpath: 'DCIM/100MSDCF/IMG_0001.JPG' }, '.xmp'), role: 'sidecar' });
    expect(filesOf(outputs)).toHaveLength(1);
    expect(await sha(file.path)).toBe(before);
    expect(ctx.progressCalls).toEqual([[file.size, file.relpath]]);
  }, 15_000); // a real exiftool under the lane's load (0.9 s measured)

  it('writes the artist, the copyright and the keywords, rendered per file, into the sidecar', async () => {
    const file = await photo();
    const [sidecar] = sidecarsOf(
      await run(file, {
        artist: 'Jane Doe ({card})',
        copyright: '© {YYYY} Jane Doe',
        keywords: ['{card}', 'camera {camera}', '', 'plain', 'plain'],
      }),
    );
    const tags = await tagsOf(sidecar!.path);
    expect(tags['XMP-dc:Creator']).toBe('Jane Doe (TEST)');
    expect(tags['XMP-dc:Rights']).toBe('© 2026 Jane Doe');
    expect(tags['XMP-dc:Subject']).toEqual(['TEST', 'camera ILCE-7M4', 'plain']);
  });

  it('adds the job id and the card’s nickname with job_tags, the label when the card has no nickname', async () => {
    const file = await photo();
    ctx.volume = { ...ctx.volume, nickname: 'Studio A' };
    const [named] = sidecarsOf(await run(file, { job_tags: true, keywords: ['x'] }));
    expect((await tagsOf(named!.path))['XMP-dc:Subject']).toEqual(['x', 'aim:job=1', 'Studio A']);

    ctx.volume = { id: 'fake-test', label: 'TEST' };
    const [labelled] = sidecarsOf(await run(file, { job_tags: true }));
    expect((await tagsOf(labelled!.path))['XMP-dc:Subject']).toEqual(['aim:job=1', 'TEST']);
  });

  it('uses the label when the nickname is blank', async () => {
    ctx.volume = { id: 'fake-test', label: 'TEST', nickname: '  ' };
    const [sidecar] = sidecarsOf(await run(await photo(), { job_tags: true }));
    expect((await tagsOf(sidecar!.path))['XMP-dc:Subject']).toEqual(['aim:job=1', 'TEST']);
  });

  it('strips control characters and line breaks from the values it writes', async () => {
    const calls: string[][] = [];
    const type = createMetadataTransformer({ exiftoolWrite: (_f, args) => Promise.resolve(void calls.push(args)), hasPosition: () => Promise.resolve(false) });
    const file = await photo(RELPATH, { camera: 'ILCE\n-7M4\u0000\r\nx' });
    await run(file, { artist: 'Jane\nDoe {camera}', keywords: ['{camera}'] }, type);
    expect(calls).toEqual([['-XMP-dc:Creator=Jane Doe ILCE -7M4 x', '-XMP-dc:Subject-=ILCE -7M4 x', '-XMP-dc:Subject+=ILCE -7M4 x', '-overwrite_original']]);
  });

  it('passes the arguments to exiftool for the sidecar file, once', async () => {
    const calls: Array<[string, string[]]> = [];
    const type = createMetadataTransformer({ exiftoolWrite: (f, args) => Promise.resolve(void calls.push([f, args])) });
    const [sidecar] = sidecarsOf(await run(await photo(), { artist: 'Jane' }, type));
    expect(calls).toEqual([[sidecar!.path, ['-XMP-dc:Creator=Jane', '-overwrite_original']]]);
  });

  it('overwrites a sidecar of an earlier run at the same path', async () => {
    const file = await photo();
    const [first] = sidecarsOf(await run(file, { artist: 'First' }));
    const [second] = sidecarsOf(await run(file, { artist: 'Second' }));
    expect(second!.path).toBe(first!.path);
    expect((await tagsOf(second!.path))['XMP-dc:Creator']).toBe('Second');
  });

  it('keeps two instances’ sidecars, two folders’ and two source types’ apart', async () => {
    const jpg = await photo('DCIM/100/IMG_1.JPG');
    const other = await photo('DCIM/101/IMG_1.JPG');
    const raw = await photo('DCIM/100/IMG_1.CR3', { kind: 'photo' });
    const paths = [
      ...sidecarsOf(await run(jpg, { artist: 'a' })),
      ...sidecarsOf(await run(other, { artist: 'a' })),
      ...sidecarsOf(await run(raw, { artist: 'a' })),
    ].map((s) => s.path);
    expect(paths).toEqual(['DCIM/100/IMG_1.JPG', 'DCIM/101/IMG_1.JPG', 'DCIM/100/IMG_1.CR3'].map((relpath) => derivedPath(ctx, 'metadata', 'stamp', { relpath }, '.xmp')));
    expect(new Set(paths).size).toBe(3);
    const second = metadataTransformer.create('other', MetadataConfigSchema.parse({ artist: 'a' }));
    const out: Out[] = [];
    for await (const o of second.transform([structuredClone(jpg)], ctx)) out.push(o);
    expect(sidecarsOf(out)[0]!.path).toContain(`${path.sep}metadata-other${path.sep}`);
  });

  it('stamps a video too, and passes an audio file through', async () => {
    const clip = await photo('PRIVATE/M4ROOT/CLIP/C0001.MP4', { kind: 'video' });
    expect(sidecarsOf(await run(clip, { artist: 'Jane' }))).toHaveLength(1);
    const audio = await photo('AUDIO/REC0001.WAV', { kind: 'audio' });
    expect(await run(audio, { artist: 'Jane' })).toHaveLength(1);
  });

  it('passes a file through, saying so once, when there is nothing to write', async () => {
    const a = await photo('DCIM/100/A.JPG');
    const b = await photo('DCIM/100/B.JPG');
    expect(await run(a, {})).toHaveLength(1);
    expect(await run(b, {})).toHaveLength(1);
    // One instance lives for one job: two `run` calls here are two instances, so the line is said per instance.
    expect(ctx.logs.filter((l) => l.includes('nothing to write'))).toHaveLength(2);

    const transformer = metadataTransformer.create('same', MetadataConfigSchema.parse({}));
    for (const f of [a, b]) for await (const out of transformer.transform([f], ctx)) void out;
    expect(ctx.logs.filter((l) => l.includes('nothing to write'))).toHaveLength(3);
  });

  it('fails the file whose exiftool write fails, leaving no half-made sidecar', async () => {
    const type = createMetadataTransformer({ exiftoolWrite: () => Promise.reject(new Error('exiftool: boom')) });
    const file = await photo();
    await expect(run(file, { artist: 'Jane' }, type)).rejects.toThrow('boom');
    expect(existsSync(derivedPath(ctx, 'metadata', 'stamp', { relpath: 'DCIM/100MSDCF/IMG_0001.JPG' }, '.xmp'))).toBe(false);
  });

  it('fails a template the file cannot render (a date token on an undated file)', async () => {
    const file = await photo(RELPATH, { taken: undefined, taken_at: undefined });
    await expect(run(file, { copyright: '© {YYYY}' })).rejects.toThrow(/capture date/);
  });

  it('makes nothing once the job is cancelled', async () => {
    const file = await photo();
    ctx.cancel();
    expect(await run(file, { artist: 'Jane' })).toHaveLength(1);
  });

  it('removes the sidecar and throws when the job is cancelled while exiftool writes', async () => {
    const type = createMetadataTransformer({
      exiftoolWrite: () => {
        ctx.cancel();
        return Promise.resolve();
      },
    });
    await expect(run(await photo(), { artist: 'Jane' }, type)).rejects.toThrow('cancelled');
    expect(existsSync(derivedPath(ctx, 'metadata', 'stamp', { relpath: 'DCIM/100MSDCF/IMG_0001.JPG' }, '.xmp'))).toBe(false);
  });
});

describe('sidecar_naming', () => {
  const XMP = (settings: string): string =>
    `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" crs:Exposure2012="${settings}"/></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
  const where = (sidecar: SidecarOutput): string => path.relative(ctx.workDir, sidecar.path).split(path.sep).join('/');

  it('writes <stem>.xmp by default and when asked for stem', async () => {
    const file = await photo('DCIM/100/IMG_0001.CR3');
    const expected = derivedPath(ctx, 'metadata', 'stamp', { relpath: file.relpath }, '.xmp');
    expect(sidecarsOf(await run(file, { artist: 'Jane' }))[0]!.path).toBe(expected);
    expect(sidecarsOf(await run(file, { artist: 'Jane', sidecar_naming: 'stem' }))[0]!.path).toBe(expected);
    expect(path.basename(expected)).toBe('IMG_0001.xmp');
  });

  it('writes <file>.<ext>.xmp, as darktable does, with full, keeping the extension as the card spells it', async () => {
    const raw = await photo('DCIM/100/IMG_0001.CR3');
    const [sidecar] = sidecarsOf(await run(raw, { artist: 'Jane Doe', sidecar_naming: 'full' }));
    expect(sidecar!.path).toBe(derivedPath(ctx, 'metadata', 'stamp', { relpath: raw.relpath }, '.CR3.xmp'));
    expect(sidecar).toMatchObject({ role: 'sidecar' });
    expect((await tagsOf(sidecar!.path))['XMP-dc:Creator']).toBe('Jane Doe');
    const lower = await photo('DCIM/100/IMG_0002.jpg');
    expect(sidecarsOf(await run(lower, { artist: 'Jane', sidecar_naming: 'full' }))[0]!.path).toBe(derivedPath(ctx, 'metadata', 'stamp', { relpath: lower.relpath }, '.jpg.xmp'));
    expect(where(sidecarsOf(await run(lower, { artist: 'Jane', sidecar_naming: 'full' }))[0]!)).toContain('/jpg@lll/');
  });

  it('gives a RAW+JPEG pair two sidecars of different names with full, where stem makes both IMG_0001.xmp', async () => {
    const [raw, jpg] = [await photo('DCIM/100/IMG_0001.CR3'), await photo('DCIM/100/IMG_0001.JPG')];
    const names = async (sidecar_naming: 'stem' | 'full') =>
      [...sidecarsOf(await run(raw, { artist: 'Jane', sidecar_naming })), ...sidecarsOf(await run(jpg, { artist: 'Jane', sidecar_naming }))].map((s) => path.basename(s.path));
    expect(await names('stem')).toEqual(['IMG_0001.xmp', 'IMG_0001.xmp']);
    expect(await names('full')).toEqual(['IMG_0001.CR3.xmp', 'IMG_0001.JPG.xmp']);
  });

  it('writes nothing different for a stamped copy: the name is a sidecar\'s', async () => {
    const [, copy] = filesOf(await run(await photo(), { write: 'copy', artist: 'Jane', sidecar_naming: 'full' }));
    expect(path.basename(copy!.path)).toBe('IMG_0001.JPG');
  });

  describe('the seed reads whichever of the two names the camera or an earlier stamp left', () => {
    const cardXmp = async (name: string, exposure: string): Promise<void> => {
      await writeFile(path.join(dir, 'card', 'DCIM', '100MSDCF', name), XMP(exposure));
    };

    it.each([
      ['stem', 'IMG_0001.xmp'],
      ['stem', 'IMG_0001.JPG.xmp'],
      ['full', 'IMG_0001.xmp'],
      ['full', 'IMG_0001.JPG.xmp'],
    ] as const)('with %s naming, starts from the card\'s %s', async (sidecar_naming, name) => {
      const file = await photo(RELPATH, { sidecars: [`DCIM/100MSDCF/${name}`] });
      await cardXmp(name, '+0.65');
      const [sidecar] = sidecarsOf(await run(file, { artist: 'Jane', sidecar_naming }));
      const tags = await tagsOf(sidecar!.path);
      expect(tags['XMP-crs:Exposure2012']).toBe('+0.65');
      expect(tags['XMP-dc:Creator']).toBe('Jane');
    });

    it('does not start from the xmp of another file, whichever name it has', async () => {
      const file = await photo(RELPATH, { sidecars: ['DCIM/100MSDCF/IMG_0002.JPG.xmp', 'DCIM/100MSDCF/IMG_0001.CR3.xmp'] });
      await cardXmp('IMG_0002.JPG.xmp', '+1');
      await cardXmp('IMG_0001.CR3.xmp', '+2');
      const [sidecar] = sidecarsOf(await run(file, { artist: 'Jane', sidecar_naming: 'full' }));
      expect((await tagsOf(sidecar!.path))['XMP-crs:Exposure2012']).toBeUndefined();
    });

    it('starts a second instance from the first one\'s sidecar whichever name each writes', async () => {
      const file = await photo();
      const [first] = sidecarsOf(await run(file, { keywords: ['from-first'], sidecar_naming: 'stem' }, metadataTransformer, 'a'));
      const [second] = sidecarsOf(await run({ ...file, derivedSidecars: [first!.path] }, { keywords: ['from-second'], sidecar_naming: 'full' }, metadataTransformer, 'b'));
      expect(path.basename(second!.path)).toBe('IMG_0001.JPG.xmp');
      expect([...((await tagsOf(second!.path))['XMP-dc:Subject'] as string[])].sort((a, b) => a.localeCompare(b))).toEqual(['from-first', 'from-second']);
      const [third] = sidecarsOf(await run({ ...file, derivedSidecars: [second!.path] }, { keywords: ['from-third'], sidecar_naming: 'stem' }, metadataTransformer, 'c'));
      expect([...((await tagsOf(third!.path))['XMP-dc:Subject'] as string[])].sort((a, b) => a.localeCompare(b))).toEqual(['from-first', 'from-second', 'from-third']);
    });

    it('does not start from its own earlier sidecar on a rerun, with full as with stem', async () => {
      const file = await photo();
      const [first] = sidecarsOf(await run(file, { keywords: ['once'], sidecar_naming: 'full' }, metadataTransformer, 'a'));
      const [again] = sidecarsOf(await run({ ...file, derivedSidecars: [first!.path] }, { keywords: ['once'], sidecar_naming: 'full' }, metadataTransformer, 'a'));
      expect(again!.path).toBe(first!.path);
      expect((await tagsOf(again!.path))['XMP-dc:Subject']).toBe('once');
    });
  });
});

describe('a derived file of the same extension as its source', () => {
  /** The photo and a smaller JPEG derived from it, which shares its relpath and extension, as a share copy or a HEIC conversion does. */
  async function pairWithDerived(): Promise<{ original: MediaFile; derived: MediaFile }> {
    const original = await photo();
    const small = path.join(dir, 'work', 'share', 'IMG_0001.JPG');
    await mkdir(path.dirname(small), { recursive: true });
    await writeFile(small, await srgbJpeg(32, 24));
    const derived: MediaFile = { ...original, path: small, size: (await stat(small)).size, variant: 'share', derivedFrom: original.relpath };
    delete derived.sidecars;
    return { original, derived };
  }

  it('keeps the two sidecars apart: the camera’s merged .xmp of the original is not overwritten by the derived file’s', async () => {
    const { original, derived } = await pairWithDerived();
    const camera = path.join(dir, 'card', 'DCIM', '100MSDCF', 'IMG_0001.xmp');
    await writeFile(camera, '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" crs:Exposure2012="+0.65"/></rdf:RDF></x:xmpmeta><?xpacket end="w"?>');
    const [first] = sidecarsOf(await run({ ...original, sidecars: ['DCIM/100MSDCF/IMG_0001.xmp'] }, { artist: 'Jane' }));
    const [second] = sidecarsOf(await run(derived, { artist: 'Jane' }));
    expect(first!.path).not.toBe(second!.path);
    expect(first!.path).toContain(`${path.sep}original${path.sep}`);
    expect(second!.path).toContain(`${path.sep}share${path.sep}`);
    expect((await tagsOf(first!.path))['XMP-crs:Exposure2012']).toBe('+0.65');
    expect((await tagsOf(second!.path))['XMP-crs:Exposure2012']).toBeUndefined();
  });

  it('keeps the two stamped copies apart, each holding its own picture', async () => {
    const { original, derived } = await pairWithDerived();
    const [, first] = filesOf(await run(original, { write: 'copy', artist: 'Jane' }));
    const [, second] = filesOf(await run(derived, { write: 'copy', artist: 'Jane' }));
    expect(first!.path).not.toBe(second!.path);
    expect((await tagsOf(first!.path))['File:ImageWidth']).toBe(64);
    expect((await tagsOf(second!.path))['File:ImageWidth']).toBe(32);
    expect((await tagsOf(second!.path))['XMP-dc:Creator']).toBe('Jane');
  });
});

describe('two stamp instances on one file', () => {
  it('starts the second sidecar from the first’s, so what the first said is kept', async () => {
    const file = await photo();
    const [first] = sidecarsOf(await run(file, { keywords: ['from-first'], artist: 'First' }, metadataTransformer, 'a'));
    // The stage lists the first sidecar on the file the second instance is given.
    const [second] = sidecarsOf(await run({ ...file, derivedSidecars: [first!.path] }, { keywords: ['from-second'] }, metadataTransformer, 'b'));
    expect(second!.path).not.toBe(first!.path);
    const tags = await tagsOf(second!.path);
    expect([...(tags['XMP-dc:Subject'] as string[])].sort((a, b) => a.localeCompare(b))).toEqual(['from-first', 'from-second']);
    expect(tags['XMP-dc:Creator']).toBe('First');
  });

  it('starts a rerun of one instance from the card, not from its own earlier sidecar', async () => {
    const file = await photo();
    const [first] = sidecarsOf(await run(file, { keywords: ['once'] }, metadataTransformer, 'a'));
    const [again] = sidecarsOf(await run({ ...file, derivedSidecars: [first!.path] }, { keywords: ['once'] }, metadataTransformer, 'a'));
    expect(again!.path).toBe(first!.path);
    expect((await tagsOf(again!.path))['XMP-dc:Subject']).toBe('once');
  });
});

describe('a camera’s own .xmp', () => {
  const CAMERA_XMP = `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" crs:Exposure2012="+0.65" crs:Contrast2012="12" xmp:Rating="4">
<dc:creator><rdf:Seq><rdf:li>Camera maker</rdf:li></rdf:Seq></dc:creator>
<dc:subject><rdf:Bag><rdf:li>existing</rdf:li></rdf:Bag></dc:subject>
</rdf:Description></rdf:RDF></x:xmpmeta>
<?xpacket end="w"?>
`;

  async function pair(): Promise<{ file: MediaFile; xmp: string }> {
    const xmp = path.join(dir, 'card', 'DCIM', '100MSDCF', 'IMG_0001.xmp');
    const file = await photo(RELPATH, { sidecars: ['DCIM/100MSDCF/IMG_0001.xmp'] });
    await writeFile(xmp, CAMERA_XMP);
    return { file, xmp };
  }

  it('is copied and the stamp merged into the copy: its develop settings, rating and keywords stay', async () => {
    const { file, xmp } = await pair();
    const [sidecar] = sidecarsOf(await run(file, { artist: 'Jane Doe', keywords: ['new', 'existing'] }));
    const tags = await tagsOf(sidecar!.path);
    expect(tags['XMP-crs:Exposure2012']).toBe('+0.65');
    expect(tags['XMP-crs:Contrast2012']).toBe(12);
    expect(tags['XMP-xmp:Rating']).toBe(4);
    expect(tags['XMP-dc:Creator']).toBe('Jane Doe');
    expect([...(tags['XMP-dc:Subject'] as string[])].sort((a, b) => a.localeCompare(b))).toEqual(['existing', 'new']);
    expect(await readFile(xmp, 'utf8')).toBe(CAMERA_XMP);
  });

  it('is not used when it belongs to another stem, or cannot be found', async () => {
    const { file } = await pair();
    const other = { ...file, sidecars: ['DCIM/100MSDCF/IMG_0002.xmp'] };
    const [stranger] = sidecarsOf(await run(other, { artist: 'Jane' }));
    expect((await tagsOf(stranger!.path))['XMP-crs:Exposure2012']).toBeUndefined();
    await rm(path.join(dir, 'card', 'DCIM', '100MSDCF', 'IMG_0001.xmp'));
    const [gone] = sidecarsOf(await run(file, { artist: 'Jane' }));
    expect((await tagsOf(gone!.path))['XMP-dc:Creator']).toBe('Jane');
  });
});

describe('geotagging from a GPX track', () => {
  const TRACK: Array<[string, number, number, number?]> = [
    ['2026-10-23T14:30:00Z', 51, -1, 100],
    ['2026-10-23T14:31:00Z', 52, 1, 200],
  ];

  it('geotags a photo inside the track, interpolated between the points around its capture time', async () => {
    const tracks = await gpxDir('day.gpx', TRACK);
    const [sidecar] = sidecarsOf(await run(await photo(), { gpx_dir: tracks }));
    const tags = await tagsOf(sidecar!.path);
    // 12 s into a 60 s leg.
    expect(tags['XMP-exif:GPSLatitude']).toBeCloseTo(51.2, 5);
    expect(tags['XMP-exif:GPSLongitude']).toBeCloseTo(-0.6, 5);
    expect(tags['XMP-exif:GPSAltitude']).toBeCloseTo(120, 1);
  });

  it('leaves a photo outside the track alone: no position in the sidecar, and no sidecar when nothing else is stamped', async () => {
    const tracks = await gpxDir('day.gpx', TRACK);
    const late = await photo(RELPATH, { taken: { ...TAKEN, hour: 18 }, taken_at: '2026-10-23T18:30:12' });
    expect(sidecarsOf(await run(late, { gpx_dir: tracks }))).toEqual([]);
    const [stamped] = sidecarsOf(await run(late, { gpx_dir: tracks, artist: 'Jane' }));
    const tags = await tagsOf(stamped!.path);
    expect(Object.keys(tags).filter((k) => k.includes('GPS'))).toEqual([]);
    expect(tags['XMP-dc:Creator']).toBe('Jane');
  });

  it('reads the capture clock in the context’s zone, with the card’s clock offset already in it', async () => {
    const tracks = await gpxDir('day.gpx', [['2026-10-23T13:30:00Z', 40, 10], ['2026-10-23T13:31:00Z', 40, 10]]);
    // 14:30:12 on the wall in Europe/London on 23 October (BST, UTC+1) is 13:30:12Z.
    ctx.tz = 'Europe/London';
    const [sidecar] = sidecarsOf(await run(await photo(), { gpx_dir: tracks }));
    expect((await tagsOf(sidecar!.path))['XMP-exif:GPSLatitude']).toBeCloseTo(40, 5);
    // The same wall clock in UTC is an hour from the track: outside the gap.
    ctx.tz = 'UTC';
    expect(sidecarsOf(await run(await photo(), { gpx_dir: tracks }))).toEqual([]);
  });

  it('takes the gap from max_gap_s', async () => {
    const tracks = await gpxDir('day.gpx', [['2026-10-23T14:20:12Z', 5, 6], ['2026-10-23T14:20:13Z', 5, 6]]);
    // The nearest point is 599 s before the photo.
    expect(sidecarsOf(await run(await photo(), { gpx_dir: tracks, max_gap_s: 300 }))).toEqual([]);
    expect(sidecarsOf(await run(await photo(), { gpx_dir: tracks, max_gap_s: 600 }))).toHaveLength(1);
  });

  it('reads every .gpx of the folder together, and says so once when a file or the folder cannot be read', async () => {
    const tracks = await gpxDir('a.gpx', [['2026-10-23T14:00:00Z', 1, 1]]);
    await writeFile(path.join(tracks, 'b.GPX'), gpx([['2026-10-23T14:30:10Z', 9, 9], ['2026-10-23T14:30:14Z', 9, 9]]));
    await writeFile(path.join(tracks, 'notes.txt'), 'not a track');
    const [sidecar] = sidecarsOf(await run(await photo(), { gpx_dir: tracks }));
    expect((await tagsOf(sidecar!.path))['XMP-exif:GPSLatitude']).toBeCloseTo(9, 5);

    const transformer = metadataTransformer.create('x', MetadataConfigSchema.parse({ gpx_dir: tracks, artist: 'Jane' }));
    await rm(tracks, { recursive: true });
    for (const name of ['A', 'B']) for await (const out of transformer.transform([await photo(`DCIM/100/${name}.JPG`)], ctx)) void out;
    expect(ctx.logs.filter((l) => l.includes('could not be read'))).toHaveLength(1);
  });

  describe('a derived file whose transform removed the location', () => {
    /** A share copy of the photo: derived, no sidecar of its own, and `locationRemoved` as the share transform marks it. */
    const shareCopy = async (patch: Partial<MediaFile> = {}): Promise<MediaFile> => {
      const original = await photo();
      const copy: MediaFile = { ...original, variant: 'share', derivedFrom: original.relpath, ...patch };
      delete copy.sidecars;
      return copy;
    };

    it('is not geotagged by the track, in its sidecar or in a stamped copy, even with gpx_overwrite on', async () => {
      const tracks = await gpxDir('day.gpx', TRACK);
      const file = await shareCopy({ locationRemoved: true });
      const [sidecar] = sidecarsOf(await run(file, { gpx_dir: tracks, gpx_overwrite: true, artist: 'Jane' }));
      expect(Object.keys(await tagsOf(sidecar!.path)).filter((k) => k.includes('GPS'))).toEqual([]);
      const [, copy] = filesOf(await run(file, { gpx_dir: tracks, gpx_overwrite: true, write: 'copy', artist: 'Jane' }));
      expect(Object.keys(await tagsOf(copy!.path)).filter((k) => k.includes('GPS'))).toEqual([]);
    });

    it('writes no sidecar at all when the track was the only thing to stamp', async () => {
      const tracks = await gpxDir('day.gpx', TRACK);
      expect(sidecarsOf(await run(await shareCopy({ locationRemoved: true }), { gpx_dir: tracks }))).toEqual([]);
    });

    it('still geotags a derived file whose location was kept (the marker is absent)', async () => {
      const tracks = await gpxDir('day.gpx', TRACK);
      const [sidecar] = sidecarsOf(await run(await shareCopy(), { gpx_dir: tracks }));
      expect((await tagsOf(sidecar!.path))['XMP-exif:GPSLatitude']).toBeCloseTo(51.2, 5);
    });
  });

  describe('a file that has a position of its own', () => {
    const OWN = ['-GPSLatitude=10', '-GPSLatitudeRef=N', '-GPSLongitude=20', '-GPSLongitudeRef=E'];

    it('keeps it: the track does not geotag the file, and the job log says so once', async () => {
      const tracks = await gpxDir('day.gpx', TRACK);
      const file = await photo();
      await writeTags(file.path, OWN);
      const [sidecar] = sidecarsOf(await run(file, { gpx_dir: tracks, artist: 'Jane' }));
      expect(Object.keys(await tagsOf(sidecar!.path)).filter((k) => k.includes('GPS'))).toEqual([]);
      expect(ctx.logs.filter((l) => l.includes('keeps it'))).toHaveLength(1);
    });

    it('is geotagged by the track when gpx_overwrite is on', async () => {
      const tracks = await gpxDir('day.gpx', TRACK);
      const file = await photo();
      await writeTags(file.path, OWN);
      const [sidecar] = sidecarsOf(await run(file, { gpx_dir: tracks, gpx_overwrite: true }));
      expect((await tagsOf(sidecar!.path))['XMP-exif:GPSLatitude']).toBeCloseTo(51.2, 5);
    });

    it('is read only when the track covers the file, and with the camera’s .xmp that the sidecar starts from', async () => {
      const tracks = await gpxDir('day.gpx', TRACK);
      const asked: string[][] = [];
      const type = createMetadataTransformer({ exiftoolWrite: () => Promise.resolve(), hasPosition: (files) => Promise.resolve(void asked.push(files)).then(() => false) });
      const late = await photo(RELPATH, { taken: { ...TAKEN, hour: 18 }, taken_at: '2026-10-23T18:30:12' });
      await run(late, { gpx_dir: tracks, artist: 'Jane' }, type);
      expect(asked).toEqual([]);
      const camera = path.join(dir, 'card', 'DCIM', '100MSDCF', 'IMG_0001.xmp');
      const covered = await photo(RELPATH, { sidecars: ['DCIM/100MSDCF/IMG_0001.xmp'] });
      await writeFile(camera, '<x:xmpmeta xmlns:x="adobe:ns:meta/"/>');
      await run(covered, { gpx_dir: tracks }, type);
      expect(asked).toEqual([[covered.path, camera]]);
    });

    it('is read from the file itself for a stamped copy', async () => {
      const tracks = await gpxDir('day.gpx', TRACK);
      const file = await photo();
      await writeTags(file.path, OWN);
      const [, copy] = filesOf(await run(file, { gpx_dir: tracks, write: 'copy', artist: 'Jane' }));
      const tags = await tagsOf(copy!.path);
      expect(tags['GPS:GPSLatitude']).toBe(10);
    });
  });

  it('does not geotag a file with no capture time, saying so once', async () => {
    const tracks = await gpxDir('day.gpx', TRACK);
    const undated = await photo(RELPATH, { taken: undefined, taken_at: undefined });
    const transformer = metadataTransformer.create('x', MetadataConfigSchema.parse({ gpx_dir: tracks, artist: 'Jane' }));
    for (const f of [undated, { ...undated, relpath: 'DCIM/100MSDCF/IMG_0002.JPG' }]) for await (const out of transformer.transform([f], ctx)) void out;
    expect(ctx.logs.filter((l) => l.includes('no capture time'))).toHaveLength(1);
  });
});

describe('write: copy', () => {
  it('stamps a copy as variant "stamped" and leaves the original’s bytes unchanged', async () => {
    const file = await photo();
    const before = await sha(file.path);
    const tracks = await gpxDir('day.gpx', [['2026-10-23T14:30:00Z', -33, 151], ['2026-10-23T14:31:00Z', -34, 152]]);
    const outputs = await run(file, { write: 'copy', artist: 'Jane Doe', copyright: '© {YYYY}', keywords: ['k1'], gpx_dir: tracks });

    expect(sidecarsOf(outputs)).toEqual([]);
    expect(outputs).toHaveLength(2);
    const copy = filesOf(outputs)[1]!;
    expect(copy).toMatchObject({ relpath: file.relpath, variant: 'stamped', kind: 'photo' });
    expect(copy.path).toBe(derivedPath(ctx, 'metadata', 'stamp', { relpath: 'DCIM/100MSDCF/IMG_0001.JPG' }, '.JPG'));
    expect(copy.size).toBe((await stat(copy.path)).size);
    expect(await sha(file.path)).toBe(before);
    const tags = await tagsOf(copy.path);
    expect(tags['XMP-dc:Creator']).toBe('Jane Doe');
    expect(tags['IFD0:Artist']).toBe('Jane Doe');
    expect(tags['IFD0:Copyright']).toBe('© 2026');
    expect(tags['XMP-dc:Subject']).toBe('k1');
    // 12 s into the leg: south and east.
    expect(tags['GPS:GPSLatitude']).toBeCloseTo(33.2, 5);
    expect(tags['GPS:GPSLatitudeRef']).toBe('S');
    expect(tags['GPS:GPSLongitudeRef']).toBe('E');
  });

  it('keeps the source’s variant in the copy’s, so a stamped share copy is still a share copy', async () => {
    const original = await photo();
    const small = path.join(dir, 'work', 'share', 'IMG_0001.JPG');
    await mkdir(path.dirname(small), { recursive: true });
    await writeFile(small, await srgbJpeg(32, 24));
    const derived: MediaFile = { ...original, path: small, size: (await stat(small)).size, variant: 'share', derivedFrom: original.relpath };
    const [, copy] = filesOf(await run(derived, { write: 'copy', artist: 'Jane' }));
    expect(copy).toMatchObject({ variant: 'share-stamped', derivedFrom: original.relpath });
    expect(copy!.path).toContain(`${path.sep}share${path.sep}`);
    const [, plain] = filesOf(await run(original, { write: 'copy', artist: 'Jane' }));
    expect(plain!.variant).toBe('stamped');
  });

  it('lets a track replace the camera’s own position in the copy when gpx_overwrite is on, and keeps it when off', async () => {
    const tracks = await gpxDir('day.gpx', [['2026-10-23T14:30:00Z', 51, -1, 100], ['2026-10-23T14:31:00Z', 52, 1, 200]]);
    const file = await photo();
    await writeTags(file.path, ['-GPSLatitude=10', '-GPSLatitudeRef=N', '-GPSLongitude=20', '-GPSLongitudeRef=E']);
    const [, kept] = filesOf(await run(file, { gpx_dir: tracks, write: 'copy', artist: 'Jane' }));
    expect((await tagsOf(kept!.path))['GPS:GPSLatitude']).toBe(10);
    const [, replaced] = filesOf(await run(file, { gpx_dir: tracks, write: 'copy', gpx_overwrite: true }));
    const tags = await tagsOf(replaced!.path);
    // 12 s into a 60 s leg.
    expect(tags['GPS:GPSLatitude']).toBeCloseTo(51.2, 5);
    expect(tags['GPS:GPSLongitude']).toBeCloseTo(0.6, 5);
    expect(tags['GPS:GPSLongitudeRef']).toBe('W');
  });

  it('writes to the copy only: exiftool is given the work-dir path, never the original', async () => {
    const calls: string[] = [];
    const type = createMetadataTransformer({ exiftoolWrite: (f) => Promise.resolve(void calls.push(f)) });
    const file = await photo();
    await run(file, { write: 'copy', artist: 'Jane' }, type);
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toBe(file.path);
    expect(calls[0]!.startsWith(ctx.workDir)).toBe(true);
  });

  it('writes a stamped copy of a video with XMP fields alone: no EXIF Artist, Copyright or GPS tags', async () => {
    const calls: string[][] = [];
    const tracks = await gpxDir('day.gpx', [['2026-10-23T14:30:00Z', -33, 151], ['2026-10-23T14:31:00Z', -34, 152]]);
    const type = createMetadataTransformer({ exiftoolWrite: (_f, args) => Promise.resolve(void calls.push(args)), hasPosition: () => Promise.resolve(false) });
    const clip = await photo('PRIVATE/M4ROOT/CLIP/C0001.MP4', { kind: 'video' });
    await run(clip, { write: 'copy', artist: 'Jane', copyright: 'Mine', gpx_dir: tracks }, type);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.some((a) => a.startsWith('-EXIF:') || a.startsWith('-GPSLatitude='))).toBe(false);
    expect(calls[0]).toEqual(expect.arrayContaining(['-XMP-dc:Creator=Jane', '-XMP-dc:Rights=Mine', expect.stringMatching(/^-XMP-exif:GPSLatitude=-33\./)]));
  });

  it('removes a half-made copy when the write fails', async () => {
    const type = createMetadataTransformer({ exiftoolWrite: () => Promise.reject(new Error('cannot write this format')) });
    await expect(run(await photo(), { write: 'copy', artist: 'Jane' }, type)).rejects.toThrow('cannot write');
    expect(existsSync(derivedPath(ctx, 'metadata', 'stamp', { relpath: 'DCIM/100MSDCF/IMG_0001.JPG' }, '.JPG'))).toBe(false);
  });
});

describe('the best metadata of the shot', () => {
  const RAW_TAGS = ['-Make=NIKON', '-Model=Z 6', '-LensModel=NIKKOR Z 24-70', '-Artist=Raw Artist', '-GPSLatitude=51.5', '-GPSLatitudeRef=N', '-GPSLongitude=0.1', '-GPSLongitudeRef=W', '-Orientation#=6', '-ExifImageWidth=6000'];
  const CARD_XMP = `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:tiff="http://ns.adobe.com/tiff/1.0/" crs:Exposure2012="+0.65" tiff:Make="Photographer's Make">
<dc:creator><rdf:Seq><rdf:li>Camera maker</rdf:li></rdf:Seq></dc:creator>
</rdf:Description></rdf:RDF></x:xmpmeta>
<?xpacket end="w"?>
`;

  /** The RAW of the shot of IMG_0001.JPG: exiftool needs a real picture to write tags into, so it is a JPEG's bytes under a RAW name. */
  async function raw(tags: readonly string[] = RAW_TAGS, relpath = 'DCIM/100MSDCF/IMG_0001.NEF', extra: Partial<MediaFile> = {}): Promise<MediaFile> {
    const file = await photo(relpath.replace(/\.[^.]+$/, '.tmp.jpg'));
    await writeTags(file.path, tags);
    const final = path.join(path.dirname(file.path), path.basename(relpath));
    await rename(file.path, final);
    return { ...file, path: final, relpath, fileRowId: 2, ...extra };
  }

  /** What the transform yields for `file` when the stage hands it `sameShot`. */
  async function runShot(file: MediaFile, sameShot: MediaFile[] | undefined, config: Partial<MetadataConfig> = {}, type = metadataTransformer): Promise<Out[]> {
    const transformer = type.create('stamp', type.config.parse(config));
    const outputs: Out[] = [];
    for await (const out of transformer.transform([structuredClone(file)], { ...ctx, sameShot })) outputs.push(out);
    return outputs;
  }

  it('seeds the sidecar of a JPEG from its RAW twin: the lens, the position and the camera, before the stamp\'s own fields', async () => {
    const [jpg, nef] = [await photo(), await raw()];
    const [sidecar] = sidecarsOf(await runShot(jpg, [nef], { artist: 'Jane Doe' }));
    const tags = await tagsOf(sidecar!.path);
    expect(tags['XMP-exifEX:LensModel']).toBe('NIKKOR Z 24-70');
    expect(tags['XMP-tiff:Make']).toBe('NIKON');
    expect(tags['XMP-tiff:Model']).toBe('Z 6');
    expect(tags['XMP-exif:GPSLatitude']).toBe(51.5);
    expect(tags['XMP-exif:GPSLongitude']).toBe(-0.1);
    // The stamp's own field replaces the RAW's artist; the RAW's pixel size and orientation describe the RAW, not the JPEG.
    expect(tags['XMP-dc:Creator']).toBe('Jane Doe');
    expect(tags['XMP-tiff:Orientation']).toBeUndefined();
    expect(tags['XMP-exif:PixelXDimension']).toBeUndefined();
    expect(tags['XMP-exif:ExifImageWidth']).toBeUndefined();
  }, 15_000); // a real exiftool under the lane's load (0.9 s measured)

  it('lets the camera\'s own .xmp win over the RAW\'s tags, and fills what it lacks from the RAW', async () => {
    const nef = await raw();
    await writeFile(path.join(dir, 'card', 'DCIM', '100MSDCF', 'IMG_0001.xmp'), CARD_XMP);
    const jpg = await photo(RELPATH, { sidecars: ['DCIM/100MSDCF/IMG_0001.xmp'] });
    const [sidecar] = sidecarsOf(await runShot(jpg, [nef], { keywords: ['k'] }));
    const tags = await tagsOf(sidecar!.path);
    expect(tags['XMP-crs:Exposure2012']).toBe('+0.65');
    expect(tags['XMP-dc:Creator']).toBe('Camera maker');
    expect(tags['XMP-tiff:Make']).toBe("Photographer's Make");
    expect(tags['XMP-tiff:Model']).toBe('Z 6');
    expect(tags['XMP-exifEX:LensModel']).toBe('NIKKOR Z 24-70');
  });

  it('leaves a JPEG without a RAW twin as it was: no twin, an empty shot, a twin that is no RAW, a video', async () => {
    const jpg = await photo();
    const heic = await photo('DCIM/100MSDCF/IMG_0001.HEIC');
    const clip = await raw(RAW_TAGS, 'DCIM/100MSDCF/IMG_0001.NEF', { kind: 'video' });
    for (const shot of [undefined, [], [heic], [clip]]) {
      const [sidecar] = sidecarsOf(await runShot(jpg, shot, { artist: 'Jane' }));
      const tags = await tagsOf(sidecar!.path);
      expect(Object.keys(tags).filter((k) => k.startsWith('XMP-') && k !== 'XMP-x:XMPToolkit').sort((a, b) => a.localeCompare(b))).toEqual(['XMP-dc:Creator']);
    }
  });

  it('takes nothing from a RAW twin for a derived file: a share copy that dropped the position must not get it back', async () => {
    const [jpg, nef] = [await photo(), await raw()];
    const share: MediaFile = { ...jpg, variant: 'share', derivedFrom: jpg.relpath };
    delete share.sidecars;
    const [sidecar] = sidecarsOf(await runShot(share, [nef], { artist: 'Jane' }));
    const tags = await tagsOf(sidecar!.path);
    expect(tags['XMP-exif:GPSLatitude']).toBeUndefined();
    expect(tags['XMP-exifEX:LensModel']).toBeUndefined();
    const [, copy] = filesOf(await runShot(share, [nef], { artist: 'Jane', write: 'copy' }));
    expect((await tagsOf(copy!.path))['ExifIFD:LensModel']).toBeUndefined();
  });

  it('stamps a copy of a JPEG with the RAW\'s tags, the RAW winning a conflict, the JPEG keeping its own orientation and pixel size', async () => {
    const nef = await raw();
    const jpg = await photo();
    await writeTags(jpg.path, ['-Artist=Jpeg Artist', '-LensModel=Jpeg lens', '-Orientation#=1', '-ExifImageWidth=64']);
    const before = await sha(jpg.path);
    const [, copy] = filesOf(await runShot(jpg, [nef], { write: 'copy', copyright: 'Mine' }));
    const tags = await tagsOf(copy!.path);
    expect(tags['ExifIFD:LensModel']).toBe('NIKKOR Z 24-70');
    expect(tags['IFD0:Artist']).toBe('Raw Artist');
    expect(tags['IFD0:Make']).toBe('NIKON');
    expect(tags['GPS:GPSLatitude']).toBe(51.5);
    expect(tags['GPS:GPSLongitudeRef']).toBe('W');
    expect(tags['IFD0:Orientation']).toBe(1);
    expect(tags['ExifIFD:ExifImageWidth']).toBe(64);
    expect(tags['XMP-dc:Rights']).toBe('Mine');
    expect(copy).toMatchObject({ variant: 'stamped', relpath: jpg.relpath });
    // The camera's JPEG itself is never rewritten.
    expect(await sha(jpg.path)).toBe(before);
  });

  it('seeds both members of a pair from the one card .xmp, whichever member the scan gave it to', async () => {
    const [jpg, nef] = [await photo(), await raw()];
    await writeFile(path.join(dir, 'card', 'DCIM', '100MSDCF', 'IMG_0001.xmp'), CARD_XMP);
    // The scan gives the card's IMG_0001.xmp to ONE member: here the RAW, there the JPEG.
    const onRaw = { ...nef, sidecars: ['DCIM/100MSDCF/IMG_0001.xmp'] };
    const onJpg = { ...jpg, sidecars: ['DCIM/100MSDCF/IMG_0001.xmp'] };
    const [fromRaw] = sidecarsOf(await runShot(jpg, [onRaw], { keywords: ['k'] }));
    const [forRaw] = sidecarsOf(await runShot(nef, [onJpg], { keywords: ['k'] }));
    const [own] = sidecarsOf(await runShot(onRaw, [jpg], { keywords: ['k'] }));
    for (const sidecar of [fromRaw, forRaw, own]) {
      const tags = await tagsOf(sidecar!.path);
      expect(tags['XMP-crs:Exposure2012']).toBe('+0.65');
      expect(tags['XMP-dc:Creator']).toBe('Camera maker');
    }
    expect(await readFile(path.join(dir, 'card', 'DCIM', '100MSDCF', 'IMG_0001.xmp'), 'utf8')).toBe(CARD_XMP);
  });

  it('does not seed from a card .xmp the twin holds under its own full name', async () => {
    const [jpg, nef] = [await photo(), await raw()];
    await writeFile(path.join(dir, 'card', 'DCIM', '100MSDCF', 'IMG_0001.NEF.xmp'), CARD_XMP);
    const [sidecar] = sidecarsOf(await runShot(jpg, [{ ...nef, sidecars: ['DCIM/100MSDCF/IMG_0001.NEF.xmp'] }], { keywords: ['k'] }));
    expect((await tagsOf(sidecar!.path))['XMP-crs:Exposure2012']).toBeUndefined();
  });

  it('counts the RAW\'s position as the file\'s own: a track does not replace it unless gpx_overwrite is on', async () => {
    const tracks = await gpxDir('day.gpx', [['2026-10-23T14:30:00Z', 40, 10], ['2026-10-23T14:31:00Z', 41, 11]]);
    const [jpg, nef] = [await photo(), await raw()];
    const [kept] = sidecarsOf(await runShot(jpg, [nef], { gpx_dir: tracks, keywords: ['k'] }));
    expect((await tagsOf(kept!.path))['XMP-exif:GPSLatitude']).toBe(51.5);
    const [replaced] = sidecarsOf(await runShot(jpg, [nef], { gpx_dir: tracks, gpx_overwrite: true }));
    expect((await tagsOf(replaced!.path))['XMP-exif:GPSLatitude']).toBeCloseTo(40.2, 5);
  });

  it('passes exiftool the RAW\'s tags minus the previews, the stale sizes and the orientation, as a tags-from-file copy', async () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const type = createMetadataTransformer({ exiftoolWrite: (file, args) => Promise.resolve(void calls.push({ file, args })) });
    const [jpg, nef] = [await photo(), await raw()];
    await runShot(jpg, [nef], { artist: 'Jane' }, type);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.args.slice(0, 5)).toEqual(['-wm', 'cg', '-TagsFromFile', nef.path, '-xmp:all<all']);
    expect(excludedBy(calls[0]!.args)).toEqual(expect.arrayContaining(['PreviewImage', 'JpgFromRaw', 'ExifImageWidth', 'PixelYDimension', 'ImageWidth', 'Orientation']));
    expect(calls[0]!.args.at(-1)).toBe('-overwrite_original');
    expect(calls[1]!.args).toContain('-XMP-dc:Creator=Jane');
    calls.length = 0;
    await runShot(jpg, [nef], { artist: 'Jane', write: 'copy' }, type);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.args.slice(0, 3)).toEqual(['-TagsFromFile', nef.path, '-all:all']);
    expect(excludedBy(calls[0]!.args)).toEqual(expect.arrayContaining(['Orientation', 'PixelXDimension']));
    // No create-only write mode: neither the flag nor its value is an argument (a whole argument, never a piece of a path).
    expect(calls[0]!.args).not.toContain('-wm');
    expect(calls[0]!.args).not.toContain('cg');
    expect(calls[0]!.file).toBe(calls[1]!.file);
    expect(calls[0]!.file.startsWith(ctx.workDir)).toBe(true);
  });

  it('warns, and still stamps, when exiftool cannot read the RAW', async () => {
    const calls: string[][] = [];
    const type = createMetadataTransformer({
      exiftoolWrite: (_file, args) => (args.includes('-TagsFromFile') ? Promise.reject(new Error('File format error')) : Promise.resolve(void calls.push(args))),
    });
    const [jpg, nef] = [await photo(), await raw()];
    const outputs = await runShot(jpg, [nef], { artist: 'Jane' }, type);
    expect(sidecarsOf(outputs)).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(ctx.logs).toEqual([`warn: Metadata stamp: the tags of ${nef.relpath} could not be copied into the sidecar of ${jpg.relpath}, which has only the stamp: File format error`]);
  });

  it('says so for a stamped copy too, and keeps the copy', async () => {
    const type = createMetadataTransformer({
      exiftoolWrite: (_file, args) => (args.includes('-TagsFromFile') ? Promise.reject(new Error('File format error')) : Promise.resolve()),
    });
    const [jpg, nef] = [await photo(), await raw()];
    const outputs = await runShot(jpg, [nef], { artist: 'Jane', write: 'copy' }, type);
    expect(filesOf(outputs)).toHaveLength(2);
    expect(ctx.logs).toEqual([`warn: Metadata stamp: the tags of ${nef.relpath} could not be copied into the copy of ${jpg.relpath}, which has only the stamp: File format error`]);
  });

  it('says the twin warning once per job and reason: three pairs failing alike are one line, a new reason is another', async () => {
    let reason = 'File format error';
    const type = createMetadataTransformer({
      exiftoolWrite: (_file, args) => (args.includes('-TagsFromFile') ? Promise.reject(new Error(reason)) : Promise.resolve()),
    });
    const transformer = type.create('stamp', type.config.parse({ artist: 'Jane' }));
    const pairs = await Promise.all(
      [1, 2, 3].map(async (n) => ({
        jpg: await photo(`DCIM/100MSDCF/IMG_000${n}.JPG`, { fileRowId: n }),
        nef: await raw(RAW_TAGS, `DCIM/100MSDCF/IMG_000${n}.NEF`),
      })),
    );
    for (const { jpg, nef } of pairs.slice(0, 2)) for await (const out of transformer.transform([structuredClone(jpg)], { ...ctx, sameShot: [nef] })) void out;
    expect(ctx.logs).toEqual([`warn: Metadata stamp: the tags of ${pairs[0]!.nef.relpath} could not be copied into the sidecar of ${pairs[0]!.jpg.relpath}, which has only the stamp: File format error`]);
    reason = 'Another error';
    const { jpg, nef } = pairs[2]!;
    for await (const out of transformer.transform([structuredClone(jpg)], { ...ctx, sameShot: [nef] })) void out;
    expect(ctx.logs).toHaveLength(2);
    expect(ctx.logs[1]).toContain('Another error');
  }, 15_000); // a real exiftool under the lane's load (1.0 s measured)
});

describe('validate and create', () => {
  const problems = (config: Record<string, unknown>) => metadataTransformer.validate!(MetadataConfigSchema.parse(config), {} as never);

  it('accepts no tracks folder and an existing folder under the allowed roots', async () => {
    vi.stubEnv('AIM_ALLOWED_ROOTS', dir);
    const tracks = await gpxDir('day.gpx', []);
    expect(await problems({})).toEqual([]);
    expect(await problems({ gpx_dir: '' })).toEqual([]);
    expect(await problems({ gpx_dir: tracks })).toEqual([]);
    expect(() => metadataTransformer.create('x', MetadataConfigSchema.parse({ gpx_dir: tracks }))).not.toThrow();
  });

  it('rejects a folder outside AIM_ALLOWED_ROOTS, a relative or missing one, and a file', async () => {
    const roots = path.join(dir, 'roots');
    await mkdir(roots, { recursive: true });
    vi.stubEnv('AIM_ALLOWED_ROOTS', roots);
    const outside = await gpxDir('day.gpx', []);
    expect(await problems({ gpx_dir: outside })).toEqual([{ path: 'gpx_dir', message: 'Must be under AIM_ALLOWED_ROOTS' }]);
    expect(await problems({ gpx_dir: 'tracks' })).toEqual([{ path: 'gpx_dir', message: 'Must be an absolute path' }]);
    expect(await problems({ gpx_dir: path.join(roots, 'nope') })).toEqual([{ path: 'gpx_dir', message: 'Folder not found' }]);
    await writeFile(path.join(roots, 'file.gpx'), 'x');
    expect(await problems({ gpx_dir: path.join(roots, 'file.gpx') })).toEqual([{ path: 'gpx_dir', message: 'Not a folder' }]);
  });

  it('saves a switched-off stamp whose tracks folder is missing, and tells a switched-on one it is not found', async () => {
    const roots = path.join(dir, 'roots');
    await mkdir(roots, { recursive: true });
    vi.stubEnv('AIM_ALLOWED_ROOTS', roots);
    const missing = path.join(roots, 'nope');
    const config = MetadataConfigSchema.parse({ gpx_dir: missing });
    expect(await metadataTransformer.validate!(config, {} as never, { enabled: false })).toEqual([]);
    expect(await metadataTransformer.validate!(config, {} as never, { enabled: true })).toEqual([{ path: 'gpx_dir', message: 'Folder not found' }]);
    // A file named as the folder is "Not a folder" only once the stamp is switched on.
    await writeFile(path.join(roots, 'file.gpx'), 'x');
    const file = MetadataConfigSchema.parse({ gpx_dir: path.join(roots, 'file.gpx') });
    expect(await metadataTransformer.validate!(file, {} as never, { enabled: false })).toEqual([]);
    expect(await metadataTransformer.validate!(file, {} as never, { enabled: true })).toEqual([{ path: 'gpx_dir', message: 'Not a folder' }]);
  });

  it('still refuses a relative tracks folder and one outside the allowed roots while switched off, and a missing folder at create()', async () => {
    const roots = path.join(dir, 'roots');
    await mkdir(roots, { recursive: true });
    vi.stubEnv('AIM_ALLOWED_ROOTS', roots);
    const off = { enabled: false };
    const outside = await gpxDir('day.gpx', []);
    expect(await metadataTransformer.validate!(MetadataConfigSchema.parse({ gpx_dir: 'tracks' }), {} as never, off)).toEqual([{ path: 'gpx_dir', message: 'Must be an absolute path' }]);
    expect(await metadataTransformer.validate!(MetadataConfigSchema.parse({ gpx_dir: outside }), {} as never, off)).toEqual([{ path: 'gpx_dir', message: 'Must be under AIM_ALLOWED_ROOTS' }]);
    expect(() => metadataTransformer.create('x', MetadataConfigSchema.parse({ gpx_dir: path.join(roots, 'nope') }))).toThrow('gpx_dir: Folder not found');
  });

  it('refuses the config folder as the tracks folder when any folder is allowed', async () => {
    const configDir = path.join(dir, 'cfg');
    await mkdir(path.join(configDir, 'tracks'), { recursive: true });
    vi.stubEnv('AIM_CONFIG_DIR', configDir);
    for (const stub of ANY_FOLDER_STUBS) {
      stub();
      const refused = [{ path: 'gpx_dir', message: 'Must be under AIM_ALLOWED_ROOTS' }];
      expect(await problems({ gpx_dir: configDir })).toEqual(refused);
      expect(await problems({ gpx_dir: path.join(configDir, 'tracks') })).toEqual(refused);
      expect(() => metadataTransformer.create('x', MetadataConfigSchema.parse({ gpx_dir: configDir }))).toThrow('gpx_dir: Must be under AIM_ALLOWED_ROOTS');
    }
  });

  it('takes a tracks folder anywhere when any folder is allowed, a relative one still refused', async () => {
    const outside = await gpxDir('day.gpx', []);
    vi.stubEnv('AIM_ALLOWED_ROOTS', '*');
    expect(await problems({ gpx_dir: outside })).toEqual([]);
    expect(await problems({ gpx_dir: 'tracks' })).toEqual([{ path: 'gpx_dir', message: 'Must be an absolute path' }]);
    // An unset list is any folder in the desktop app, which runs on every system but macOS.
    if (process.platform !== 'darwin') {
      vi.stubEnv('AIM_ALLOWED_ROOTS', '');
      vi.stubEnv('AIM_DESKTOP', '1');
      expect(() => metadataTransformer.create('x', MetadataConfigSchema.parse({ gpx_dir: outside }))).not.toThrow();
      vi.stubEnv('AIM_DESKTOP', undefined);
    }
    vi.stubEnv('AIM_ALLOWED_ROOTS', `*${path.delimiter}${path.join(dir, 'roots')}`);
    expect(await problems({ gpx_dir: outside })).toEqual([{ path: 'gpx_dir', message: 'Must be under AIM_ALLOWED_ROOTS' }]);
  });

  it('refuses at create() with the same message', async () => {
    vi.stubEnv('AIM_ALLOWED_ROOTS', path.join(dir, 'roots'));
    const outside = await gpxDir('day.gpx', []);
    expect(() => metadataTransformer.create('x', MetadataConfigSchema.parse({ gpx_dir: outside }))).toThrow('gpx_dir: Must be under AIM_ALLOWED_ROOTS');
  });
});

describe('the docs of a switched-off stamp', () => {
  it('say that its GPX folder may be missing when it is saved and is checked when it is switched on', async () => {
    const docs = (await readFile(new URL('../../../../docs/operations.md', import.meta.url), 'utf8')).replaceAll(/\s+/g, ' ');
    expect(docs).toContain('A switched-off stamp is saved even when its folder is missing; the check runs when it is switched on.');
  });
});
