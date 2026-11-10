import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MediaFile, ResolvedGroup, Transformer } from '@aim/core/plugins';
import { resolveGroup } from '@aim/core/plugins';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { setStreamRunner, SysError } from '../sys.ts';
import type { StreamOptions, StreamResult } from '../sys.ts';
import { TransformInstanceSchema } from '@aim/core/settings';
import { PluginRegistry } from '../plugins/registry.ts';
import { formGroups } from './groups.ts';
import {
  canvasArgs,
  cappedCanvas,
  copyArgs,
  cpcleanArgs,
  cpfindArgs,
  createPanoramaTransformer,
  cropArgs,
  lensArgs,
  optimiseArgs,
  PanoramaConfigSchema,
  panoramaTransformer,
  ptoGenArgs,
  readProject,
  STEP_TIMEOUT_MS,
  STITCH_TIMEOUT_MS,
  stitchArgs,
} from './panorama.ts';
import type { PanoramaDeps } from './panorama.ts';
import { runTransforms } from './stage.ts';
import { derivedPath } from './paths.ts';

const config = (given: Record<string, unknown> = {}) => PanoramaConfigSchema.parse(given);

describe('the settings', () => {
  it('defaults to quality 92 and a canvas no wider than 16000 pixels', () => {
    expect(config()).toEqual({ quality: 92, max_width: 16000 });
  });

  it('refuses a quality out of range and a canvas too narrow to be a panorama', () => {
    for (const bad of [{ quality: 0 }, { quality: 101 }, { quality: 90.5 }, { max_width: 999 }, { max_width: 16000.5 }]) {
      expect(PanoramaConfigSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('is the built-in "panorama" type, grouped by sequence with a gap of 3 seconds from two files (R538)', () => {
    expect(panoramaTransformer).toMatchObject({ typeId: 'panorama', displayName: 'Panorama', pluginKind: 'transformer', groups: { by: 'sequence', max_gap_s: 3, min_files: 2 } });
    expect(resolveGroup(panoramaTransformer.groups!)).toEqual({ by: 'sequence', max_gap_s: 3, min_files: 2, same_camera: true });
  });
});

describe('the arguments', () => {
  it('builds the project from the pictures in the order given', () => {
    expect(ptoGenArgs('/w/p1.pto', ['/c/a.jpg', '/c/b.jpg'])).toEqual(['-o', '/w/p1.pto', '/c/a.jpg', '/c/b.jpg']);
  });

  it('finds control points with the multi-row heuristic and cleans them', () => {
    expect(cpfindArgs('/w/p1.pto', '/w/p2.pto')).toEqual(['--multirow', '-o', '/w/p2.pto', '/w/p1.pto']);
    expect(cpcleanArgs('/w/p2.pto', '/w/p3.pto')).toEqual(['-o', '/w/p3.pto', '/w/p2.pto']);
  });

  it('aligns, optimises photometry, levels the horizon and picks the projection and size', () => {
    expect(optimiseArgs('/w/p3.pto', '/w/p4.pto')).toEqual(['-q', '-a', '-m', '-l', '-s', '-o', '/w/p4.pto', '/w/p3.pto']);
  });

  it('sets an automatic canvas, a normal JPEG output at the instance quality, then crops (on a scaled canvas when asked)', () => {
    expect(canvasArgs('/w/p4.pto', '/w/p5a.pto', config({ quality: 85 }))).toEqual([
      '--canvas=AUTO', '--output-type=NORMAL', '--ldr-file=JPG', '--ldr-compression=85', '-o', '/w/p5a.pto', '/w/p4.pto',
    ]);
    expect(cropArgs('/w/p5a.pto', '/w/p5.pto')).toEqual(['--crop=AUTO', '-o', '/w/p5.pto', '/w/p5a.pto']);
    expect(cropArgs('/w/p5a.pto', '/w/p5.pto', '16000x4800')).toEqual(['--canvas=16000x4800', '--crop=AUTO', '-o', '/w/p5.pto', '/w/p5a.pto']);
  });

  it('stitches to a prefix', () => {
    expect(stitchArgs('/w/p5.pto', '/w/pano')).toEqual(['--stitching', '--prefix=/w/pano', '/w/p5.pto']);
  });

  it('copies the first picture\'s metadata but not its embedded images or pixel dimensions, and says the pixels are upright', () => {
    const args = copyArgs('/c/a.jpg');
    expect(args.slice(0, 3)).toEqual(['-TagsFromFile', '/c/a.jpg', '-all:all']);
    expect(args).toEqual(expect.arrayContaining(['-x', 'ThumbnailImage', '-x', 'JpgFromRaw', '-x', 'ExifImageWidth', '-x', 'ExifImageHeight', '-Orientation#=1', '-overwrite_original']));
  });

  it('gives a picture cut out of a RAW the RAW\'s lens and orientation', () => {
    expect(lensArgs('/c/a.cr3')).toEqual([
      '-TagsFromFile', '/c/a.cr3', '-Make', '-Model', '-LensModel', '-FocalLength', '-FocalLengthIn35mmFormat',
      '-FocalPlaneXResolution', '-FocalPlaneYResolution', '-FocalPlaneResolutionUnit', '-Orientation', '-overwrite_original',
    ]);
  });
});

describe('reading a project', () => {
  const pto = [
    '# hugin project file',
    'p f1 w1823 h663 v124  k0 E0.009 R0 S25,1788,12,621 n"TIFF_m c:LZW r:CROP"',
    'i w800 h600 f0 v52 n"a.jpg"',
    'i w800 h600 f0 v=0 n"b.jpg"',
    'i w800 h600 f0 v=0 n"c.jpg"',
    'c n0 N1 x1 y2 X3 Y4 t0',
    'c n0 N1 x1 y2 X3 Y4 t0',
    'c n1 N2 x1 y2 X3 Y4 t0',
  ].join('\n');

  it('reads the canvas, the pictures and the control points', () => {
    expect(readProject(pto)).toEqual({ canvas: { width: 1823, height: 663 }, images: 3, controlPoints: 3, joined: 3 });
  });

  it('counts the biggest set of pictures the control points join', () => {
    const split = pto.split('\n').filter((line) => !line.startsWith('c n1')).join('\n');
    expect(readProject(split)).toMatchObject({ images: 3, controlPoints: 2, joined: 2 });
    expect(readProject(pto.split('\n').filter((line) => !line.startsWith('c ')).join('\n'))).toMatchObject({ controlPoints: 0, joined: 1 });
  });

  it('leaves line constraints out: a typed point (t1 and up) or one with both ends on one picture joins nothing and counts for nothing', () => {
    const lines = ['c n0 N0 x1 y2 X3 Y4 t2', 'c n1 N1 x1 y2 X3 Y4 t0', 'c n0 N2 x1 y2 X3 Y4 t1', 'c n1 N2 x1 y2 X3 Y4'];
    expect(readProject([...pto.split('\n').filter((line) => !line.startsWith('c ')), ...lines].join('\n'))).toMatchObject({ images: 3, controlPoints: 1, joined: 2 });
  });

  it('has no canvas when the project has no panorama line, and ignores control points to pictures it does not have', () => {
    const facts = readProject('i w1 h1\nc n0 N9 x0');
    expect(facts.canvas).toBeUndefined();
    expect(facts).toMatchObject({ images: 1, controlPoints: 1, joined: 1 });
  });

  it('scales a canvas wider than the cap to the cap, keeping the aspect, and leaves a narrower one alone', () => {
    expect(cappedCanvas({ width: 32000, height: 9000 }, 16000)).toBe('16000x4500');
    expect(cappedCanvas({ width: 16001, height: 1 }, 16000)).toBe('16000x1');
    expect(cappedCanvas({ width: 16000, height: 9000 }, 16000)).toBeUndefined();
  });
});

// --- The transformer, with fake tools --------------------------------------------------------------------

interface Call {
  cmd: string;
  args: string[];
  opts: StreamOptions;
}

/** What the fake Hugin does: how many control points it finds between which pictures, and the canvas it picks. */
interface World {
  /** Pairs of picture indexes `cpfind` finds control points between. */
  pairs: Array<[number, number]>;
  /** What `cpclean` prints on stdout and on stderr. */
  cpcleanSays: string[];
  cpcleanErr: string[];
  canvas: { width: number; height: number };
}

let dir: string;
let ctx: TestExportContext;
let calls: Call[];
let world: World;
let tools: (call: Call) => Promise<StreamResult>;
let written: Array<{ file: string; args: string[] }>;
let previewsFrom: string[];
let deps: Partial<PanoramaDeps>;
const ok: StreamResult = { code: 0, stderrTail: [] };

/** The `-o` file and the input project (the last argument) of a Hugin call. */
const outputOf = (args: string[]): string => args[args.indexOf('-o') + 1]!;
const inputOf = (args: string[]): string => args.at(-1)!;

/** The fake tools, writing what the real ones write into the project files and the stitched picture. */
async function fakeTools(call: Call): Promise<StreamResult> {
  const { cmd, args } = call;
  if (cmd === 'pto_gen') {
    const images = args.slice(2);
    const lines = images.map((image) => `i w800 h600 f0 n"${image}"`);
    await writeFile(outputOf(args), ['p f2 w1000 h500 v360 k0', ...lines].join('\n'));
  } else if (cmd === 'cpfind') {
    const control = world.pairs.flatMap(([a, b]) => [1, 2].map(() => `c n${a} N${b} x1 y2 X3 Y4 t0`));
    await writeFile(outputOf(args), `${await readFile(inputOf(args), 'utf8')}\n${control.join('\n')}`);
  } else if (cmd === 'cpclean') {
    for (const line of world.cpcleanSays) call.opts.onStdoutLine?.(line);
    for (const line of world.cpcleanErr) call.opts.onStderrLine?.(line);
    await writeFile(outputOf(args), await readFile(inputOf(args), 'utf8'));
  } else if (cmd === 'autooptimiser') {
    await writeFile(outputOf(args), (await readFile(inputOf(args), 'utf8')).replace(/^p .*$/m, 'p f1 w1276 h464 v124 k0'));
  } else if (cmd === 'pano_modify') {
    const { width, height } = world.canvas;
    const scaled = /--canvas=(\d+)x(\d+)/.exec(args.join(' '));
    const canvas = args.includes('--canvas=AUTO') ? `w${width} h${height}` : scaled && `w${scaled[1]} h${scaled[2]}`;
    const text = await readFile(inputOf(args), 'utf8');
    await writeFile(outputOf(args), canvas ? text.replace(/^p f(\d+) w\d+ h\d+/m, `p f$1 ${canvas}`) : text);
  } else if (cmd === 'hugin_executor') {
    const prefix = args.find((a) => a.startsWith('--prefix='))!.slice('--prefix='.length);
    await writeFile(`${prefix}.jpg`, 'a stub panorama');
  }
  return ok;
}

const tag = (i: number): string => String(i + 1).padStart(4, '0');

/** `n` JPEGs of one sequence in DCIM/100CANON on disk, a second apart. */
async function sequence(n: number, patch: Partial<MediaFile> = {}, ext = 'JPG'): Promise<MediaFile[]> {
  return Promise.all(
    Array.from({ length: n }, async (_, i) => {
      const relpath = `DCIM/100CANON/IMG_${tag(i)}.${ext}`;
      const file = path.join(dir, 'card', ...relpath.split('/'));
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, `shot ${i}`);
      return {
        path: file,
        relpath,
        size: (await stat(file)).size,
        mtime: 0,
        kind: 'photo' as const,
        fileRowId: 1 + i,
        taken: { year: 2026, month: 5, day: 1, hour: 10, minute: 0, second: i },
        taken_at: `2026-05-01T10:00:0${i}`,
        camera: 'EOS R5',
        make: 'Canon',
        ...patch,
      };
    }),
  );
}

/** The RAW file of the same shot as the JPEG `jpeg`. */
async function rawOf(jpeg: MediaFile, ext = 'CR3'): Promise<MediaFile> {
  const relpath = jpeg.relpath.replace(/\.JPG$/, `.${ext}`);
  const file = jpeg.path.replace(/\.JPG$/, `.${ext}`);
  await writeFile(file, `raw of ${jpeg.relpath}`);
  return { ...jpeg, relpath, path: file, size: (await stat(file)).size, fileRowId: jpeg.fileRowId + 100 };
}

async function run(transformer: Transformer, group: MediaFile[]): Promise<Array<Partial<MediaFile>>> {
  const out: Array<Partial<MediaFile>> = [];
  for await (const made of transformer.transform(group.map((f) => structuredClone(f)), ctx)) out.push(made);
  return out;
}

const make = (given: Record<string, unknown> = {}, instance = 'pano-1', group?: ResolvedGroup): Transformer =>
  createPanoramaTransformer(deps).create(instance, config(given), group);

/** The folder the first picture's panorama goes in (its own stem folder, R775). */
const outputDirOf = (): string => path.dirname(derivedPath(ctx, 'panorama', 'pano-1', { relpath: 'DCIM/100CANON/IMG_0001.JPG' }, '.panorama.jpg'));

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'aim-panorama-'));
  ctx = makeTestContext();
  calls = [];
  written = [];
  previewsFrom = [];
  world = { pairs: [[0, 1], [1, 2]], cpcleanSays: [], cpcleanErr: [], canvas: { width: 1823, height: 663 } };
  tools = fakeTools;
  deps = {
    exiftoolWrite: async (file, args) => {
      written.push({ file, args });
    },
    preview: async (src, dest) => {
      previewsFrom.push(src);
      await writeFile(dest, `preview of ${path.basename(src)}`);
      return { tag: 'JpgFromRaw', width: 6000, height: 4000 };
    },
  };
  setStreamRunner(async (cmd, args, opts = {}) => {
    const call = { cmd, args, opts };
    calls.push(call);
    return tools(call);
  });
});

afterEach(async () => {
  setStreamRunner(null);
  await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
});

describe('panorama transformer', () => {
  it('stitches the pictures: every original first, then one picture named after the first, dated at it', async () => {
    const group = await sequence(3);
    const out = await run(make(), group);
    expect(out.slice(0, 3).map((f) => f.path)).toEqual(group.map((f) => f.path));
    expect(out).toHaveLength(4);
    const stitched = out[3]!;
    expect(stitched).toMatchObject({ relpath: 'DCIM/100CANON/IMG_0001.panorama.jpg', variant: 'panorama', kind: 'photo', taken: group[0]!.taken, taken_at: group[0]!.taken_at });
    expect(stitched.path).toBe(derivedPath(ctx, 'panorama', 'pano-1', { relpath: 'DCIM/100CANON/IMG_0001.JPG' }, '.panorama.jpg'));
    expect(await readFile(stitched.path!, 'utf8')).toBe('a stub panorama');
    expect(stitched.size).toBe('a stub panorama'.length);
  });

  it('runs the six tools in order with the project threaded through, in a scratch folder removed after', async () => {
    const group = await sequence(3);
    const out = (await run(make({ quality: 80 }), group)).at(-1)!;
    const scratch = `${out.path}.work`;
    const p = (n: number | string): string => path.join(scratch, `pano-${n}.pto`);
    expect(calls.map((c) => [c.cmd, c.args])).toEqual([
      ['pto_gen', ptoGenArgs(p(1), group.map((f) => f.path))],
      ['cpfind', cpfindArgs(p(1), p(2))],
      ['cpclean', cpcleanArgs(p(2), p(3))],
      ['autooptimiser', optimiseArgs(p(3), p(4))],
      ['pano_modify', canvasArgs(p(4), p('5a'), config({ quality: 80 }))],
      ['pano_modify', cropArgs(p('5a'), p(5))],
      ['hugin_executor', stitchArgs(p(5), path.join(scratch, 'pano'))],
    ]);
    await expect(stat(scratch)).rejects.toThrow();
    expect(await readdir(outputDirOf())).toEqual(['IMG_0001.panorama.jpg']);
  });

  it('gives every step a time limit, the stitch the longest', async () => {
    await run(make(), await sequence(3));
    expect(calls.map((c) => c.opts.timeoutMs)).toEqual([STEP_TIMEOUT_MS, STEP_TIMEOUT_MS, STEP_TIMEOUT_MS, STEP_TIMEOUT_MS, STEP_TIMEOUT_MS, STEP_TIMEOUT_MS, STITCH_TIMEOUT_MS]);
    expect(STITCH_TIMEOUT_MS).toBeGreaterThan(STEP_TIMEOUT_MS);
  });

  it('copies the first picture\'s metadata onto the panorama', async () => {
    const group = await sequence(3);
    const stitched = (await run(make(), group)).at(-1)!;
    expect(written).toEqual([{ file: stitched.path, args: copyArgs(group[0]!.path) }]);
  });

  it('copies the metadata from the RAW of the first picture, though its JPEG sorts first (R687)', async () => {
    const jpegs = await sequence(3);
    const nef = await rawOf(jpegs[0]!, 'NEF');
    const stitched = (await run(make(), [jpegs[0]!, nef, jpegs[1]!, jpegs[2]!])).at(-1)!;
    expect(written).toEqual([{ file: stitched.path, args: copyArgs(nef.path) }]);
  });

  it('keeps a panorama whose metadata cannot be copied, with a warning that says why', async () => {
    deps.exiftoolWrite = async () => {
      throw new Error('exiftool: disk full');
    };
    const out = await run(make(), await sequence(3));
    expect(out.at(-1)!.variant).toBe('panorama');
    expect(ctx.logs.some((l) => l.startsWith('warn: Panorama: the metadata of DCIM/100CANON/IMG_0001.JPG could not be copied') && l.endsWith('disk full'))).toBe(true);
  });

  it('says what it used in the job log', async () => {
    await run(make(), await sequence(3));
    expect(ctx.logs).toEqual(['info: Panorama: DCIM/100CANON/IMG_0001.JPG from 3 pictures (camera JPEGs)']);
  });

  it('reports each step as it starts and the sequence\'s bytes as the steps end, summing to its size', async () => {
    const group = await sequence(3);
    await run(make(), group);
    const starts = ctx.progressCalls.filter(([bytes]) => bytes === 0).map(([, text]) => text);
    expect(starts).toEqual([
      'Step 1 of 6 (project): DCIM/100CANON/IMG_0001.JPG',
      'Step 2 of 6 (control points): DCIM/100CANON/IMG_0001.JPG',
      'Step 3 of 6 (cleaning control points): DCIM/100CANON/IMG_0001.JPG',
      'Step 4 of 6 (positions): DCIM/100CANON/IMG_0001.JPG',
      'Step 5 of 6 (canvas and crop): DCIM/100CANON/IMG_0001.JPG',
      'Step 6 of 6 (stitching): DCIM/100CANON/IMG_0001.JPG',
    ]);
    const moved = ctx.progressCalls.filter(([bytes]) => bytes > 0);
    expect(moved).toHaveLength(6);
    expect(moved.reduce((sum, [bytes]) => sum + bytes, 0)).toBe(group.reduce((sum, f) => sum + f.size, 0));
  });

  it('takes one picture per stem: the JPEG of a RAW+JPEG pair, the RAW left out', async () => {
    const jpegs = await sequence(3);
    const pairs = [jpegs[0]!, await rawOf(jpegs[0]!), jpegs[1]!, await rawOf(jpegs[1]!), jpegs[2]!, await rawOf(jpegs[2]!)];
    const out = await run(make(), pairs);
    // Only the pictures it used are handed back (R570): the RAWs beside them are left as they are by the stage.
    expect(out.slice(0, 3).map((f) => f.path)).toEqual(jpegs.map((f) => f.path));
    expect(out).toHaveLength(4);
    expect(calls[0]!.args.slice(2)).toEqual(jpegs.map((f) => f.path));
    expect(previewsFrom).toEqual([]);
  });

  it('puts the panorama on the first file of the group, a RAW if that opens it, and dates it at that file', async () => {
    const jpegs = await sequence(3);
    const group = [await rawOf(jpegs[0]!), jpegs[0]!, jpegs[1]!, jpegs[2]!];
    const out = await run(make(), group);
    expect(out.slice(0, -1).map((f) => f.path)).toEqual(jpegs.map((f) => f.path));
    expect(out.at(-1)!.relpath).toBe('DCIM/100CANON/IMG_0001.panorama.jpg');
    expect(out.at(-1)!.path).toBe(derivedPath(ctx, 'panorama', 'pano-1', { relpath: 'DCIM/100CANON/IMG_0001.CR3' }, '.panorama.jpg'));
    expect(written[0]!.args[1]).toBe(group[0]!.path);
  });

  it('takes the largest embedded preview of a RAW with no JPEG beside it, gives it the RAW\'s lens and orientation, and records which it used', async () => {
    const jpegs = await sequence(3);
    const lone = await rawOf(jpegs[1]!);
    const out = await run(make(), [jpegs[0]!, lone, jpegs[2]!]);
    expect(out.slice(0, 3).map((f) => f.path)).toEqual([jpegs[0]!.path, lone.path, jpegs[2]!.path]);
    expect(previewsFrom).toEqual([lone.path]);
    expect(calls[0]!.args.slice(2)).toEqual([jpegs[0]!.path, expect.stringMatching(/preview-1\.jpg$/), jpegs[2]!.path]);
    expect(written[0]).toEqual({ file: calls[0]!.args[3], args: lensArgs(lone.path) });
    expect(ctx.logs.at(-1)).toBe('info: Panorama: DCIM/100CANON/IMG_0001.JPG from 3 pictures (2 camera JPEGs and 1 RAW preview)');
  });

  it('warns, and goes on, when a RAW\'s lens cannot be copied onto its preview', async () => {
    deps.exiftoolWrite = async (file, args) => {
      if (args[1]!.endsWith('.CR3')) throw new Error('no such tag');
      written.push({ file, args });
    };
    const jpegs = await sequence(3);
    const out = await run(make(), [jpegs[0]!, await rawOf(jpegs[1]!), jpegs[2]!]);
    expect(out.at(-1)!.variant).toBe('panorama');
    expect(ctx.logs[0]).toMatch(/^warn: Panorama: the lens and orientation of DCIM\/100CANON\/IMG_0002\.CR3 could not be copied onto its preview.*no such tag$/);
  });

  it('leaves the sequence alone, handing nothing back, when a RAW has no embedded JPEG', async () => {
    deps.preview = async () => undefined;
    const jpegs = await sequence(3);
    const group = [jpegs[0]!, await rawOf(jpegs[1]!), jpegs[2]!];
    const out = await run(make(), group);
    expect(out).toHaveLength(0);
    expect(calls).toEqual([]);
    expect(ctx.logs).toEqual([expect.stringMatching(/^info: Panorama: DCIM\/100CANON\/IMG_0001\.JPG and 2 more are left as they are: DCIM\/100CANON\/IMG_0002\.CR3 gives no picture/)]);
    expect(ctx.progressCalls.reduce((sum, [bytes]) => sum + bytes, 0)).toBe(group.reduce((sum, f) => sum + f.size, 0));
    await expect(readdir(outputDirOf())).resolves.toEqual([]);
  });

  it('leaves a video in the sequence, and the sequence with it, alone', async () => {
    const group = await sequence(3);
    group[1] = { ...group[1]!, kind: 'video', relpath: 'DCIM/100CANON/IMG_0002.MOV' };
    const out = await run(make(), group);
    expect(out).toHaveLength(0);
    expect(ctx.logs[0]).toMatch(/IMG_0002\.MOV gives no picture/);
  });

  it('leaves one picture alone, a RAW+JPEG pair being one picture', async () => {
    const [jpeg] = await sequence(1);
    const out = await run(make(), [jpeg!, await rawOf(jpeg!)]);
    expect(out).toHaveLength(0);
    expect(calls).toEqual([]);
    expect(ctx.logs[0]).toMatch(/a panorama needs at least two different pictures/);
  });

  it('leaves a sequence alone, saying why, when a name holds a double quote or a line break (a Hugin project cannot)', async () => {
    const group = await sequence(3);
    const quoted = group.map((f, i) => (i === 1 ? { ...f, path: path.join(path.dirname(f.path), 'IMG "2".JPG') } : f));
    expect(await run(make(), quoted)).toHaveLength(0);
    const folded = group.map((f, i) => (i === 2 ? { ...f, path: `${f.path}\n` } : f));
    expect(await run(make(), folded)).toHaveLength(0);
    expect(calls).toEqual([]);
    expect(ctx.logs).toHaveLength(2);
    expect(ctx.logs.every((l) => l.includes('a double quote or a line break in a name cannot be written into a Hugin project'))).toBe(true);
  });

  it('stitches pictures whose names and folders hold spaces and other punctuation', async () => {
    const group = (await sequence(3)).map((f) => ({ ...f, relpath: f.relpath.replace('100CANON', '100 CANON (2)').replace('IMG_', 'My pano #') }));
    const out = await run(make(), group);
    expect(out.at(-1)!.relpath).toBe('DCIM/100 CANON (2)/My pano #0001.panorama.jpg');
  });

  it('stitches two pictures', async () => {
    world.pairs = [[0, 1], [0, 1]];
    const out = await run(make(), await sequence(2));
    expect(out).toHaveLength(3);
  });

  it('forms its sequences by a gap of 3 seconds from two files (R538)', async () => {
    const group = await sequence(3);
    const far = (await sequence(2)).map((f, i) => ({ ...f, relpath: `DCIM/100CANON/IMG_009${i}.JPG`, taken: { ...f.taken!, minute: 30, second: i * 10 } }));
    const groups = formGroups([...group, ...far], resolveGroup(panoramaTransformer.groups!));
    expect(groups.map((g) => g.length)).toEqual([3]);
  });

  it('scales a canvas wider than max_width down in the crop pass and says so', async () => {
    world.canvas = { width: 32000, height: 9000 };
    const out = (await run(make({ max_width: 16000 }), await sequence(3))).at(-1)!;
    const crop = calls.filter((c) => c.cmd === 'pano_modify')[1]!;
    expect(crop.args).toContain('--canvas=16000x4500');
    expect(crop.args).toContain('--crop=AUTO');
    expect(ctx.logs).toContain('info: Panorama: DCIM/100CANON/IMG_0001.JPG: the canvas would be 32000 pixels wide, scaled down to 16000x4500');
    expect(out.variant).toBe('panorama');
  });

  it('leaves a canvas within max_width as Hugin chose it', async () => {
    await run(make(), await sequence(3));
    const crop = calls.filter((c) => c.cmd === 'pano_modify')[1]!;
    expect(crop.args.some((a) => a.startsWith('--canvas='))).toBe(false);
    expect(ctx.logs.some((l) => l.includes('scaled down'))).toBe(false);
  });
});

describe('pictures that do not form a panorama pass through (R599)', () => {
  const FIRST = 'DCIM/100CANON/IMG_0001.JPG';
  /** The one warning a declined sequence leaves, for `reason`: it names the first file and how many more were left. */
  const warning = (more: number, reason: string): string => `warn: Panorama: ${FIRST} and ${more} more are left as they are, they do not form a panorama: ${reason}`;

  /** Runs a sequence that must be declined: nothing is handed back (the stage leaves every original as it is, R570), nothing throws, no work file is left. */
  async function declined(group: MediaFile[]): Promise<void> {
    expect(await run(make(), group)).toEqual([]);
    expect(ctx.progressCalls.reduce((sum, [bytes]) => sum + bytes, 0)).toBe(group.reduce((sum, f) => sum + f.size, 0));
    await expect(readdir(outputDirOf())).resolves.toEqual([]);
  }

  it('lets the pictures through with one warning in Hugin\'s words when cpfind finds no control points', async () => {
    world.pairs = [];
    // What the real cpclean prints for frames that share nothing (Hugin 2022.0, lane run): statistics and the unconnected pairs on
    // stdout, "at least 3 control point" on stderr, which `runTool` hands over as it is written (ledger 111), so Hugin's own
    // refusal is the reason quoted.
    world.cpcleanSays = [
      'Step 1: Do image pair control point checking...',
      'Skipping whole panorama checking because of unconnected image groups',
      '',
      'Removed 0 control points in step 1',
      'Skipped step 2 because of unconnected image pairs',
      '',
      'Written output to p2.pto',
    ];
    world.cpcleanErr = ['Panorama should contain at least 3 control point'];
    await declined(await sequence(3));
    expect(ctx.logs).toEqual([warning(2, 'too few control points to join the pictures (0 control points, 1 of 3 pictures joined): Panorama should contain at least 3 control point')]);
    expect(calls.map((c) => c.cmd)).toEqual(['pto_gen', 'cpfind', 'cpclean']);
  });

  it('does not quote cpclean\'s statistics as the reason, only what it says about unconnected pictures', async () => {
    world.pairs = [[0, 1]];
    world.cpcleanSays = ['Removed 2 control points in step 1', 'Removed 1 control points in step 2', 'Written output to p3.pto'];
    await declined(await sequence(3));
    expect(ctx.logs).toEqual([warning(2, 'too few control points to join the pictures (2 control points, 2 of 3 pictures joined)')]);
  });

  it('lets the pictures through when the control points join only some of them', async () => {
    world.pairs = [[0, 1]];
    await declined(await sequence(3));
    expect(ctx.logs).toHaveLength(1);
    expect(ctx.logs[0]).toMatch(/\(2 control points, 2 of 3 pictures joined\)$/);
    expect(calls.map((c) => c.cmd)).not.toContain('autooptimiser');
  });

  it('does not count line constraints toward the 3 control points (two real points and a few line points on one picture are 2)', async () => {
    world.pairs = [[0, 1]];
    tools = async (call) => {
      const result = await fakeTools(call);
      if (call.cmd === 'cpclean') {
        const file = outputOf(call.args);
        await writeFile(file, `${await readFile(file, 'utf8')}\nc n0 N0 x1 y2 X3 Y4 t2\nc n1 N1 x1 y2 X3 Y4 t1\nc n0 N1 x1 y2 X3 Y4 t3`);
      }
      return result;
    };
    await declined(await sequence(2));
    expect(ctx.logs).toEqual([warning(1, 'too few control points to join the pictures (2 control points, 2 of 2 pictures joined)')]);
    expect(calls.map((c) => c.cmd)).not.toContain('autooptimiser');
  });

  it('lets two pictures through when the whole sequence has fewer control points than the minimum of 3 Hugin\'s cpclean asks for, and stitches them with 4', async () => {
    world.pairs = [[0, 1]];
    await declined(await sequence(2));
    expect(ctx.logs[0]).toMatch(/\(2 control points, 2 of 2 pictures joined\)/);
    ctx.logs.length = 0;
    world.pairs = [[0, 1], [0, 1]];
    expect((await run(make(), await sequence(2))).at(-1)!.variant).toBe('panorama');
    expect(ctx.logs.some((l) => l.startsWith('warn:'))).toBe(false);
  });

  it('lets the pictures through when fewer than two are left in the optimised project', async () => {
    tools = async (call) => {
      if (call.cmd === 'autooptimiser') {
        await writeFile(outputOf(call.args), 'p f1 w1276 h464 v124 k0\ni w800 h600 f0 n"only.JPG"');
        return ok;
      }
      return fakeTools(call);
    };
    await declined(await sequence(3));
    expect(ctx.logs).toEqual([warning(2, 'only 1 picture is left in the optimised project (a panorama needs at least 2)')]);
    expect(calls.map((c) => c.cmd)).not.toContain('pano_modify');
  });

  it('reads the instance\'s min_files as the fewest pictures the optimised project must hold (deferred 16), never below 2', async () => {
    const five = await sequence(5);
    world.pairs = [[0, 1], [1, 2], [2, 3], [3, 4]];
    // The optimiser leaves three of the five pictures.
    tools = async (call) => {
      if (call.cmd !== 'autooptimiser') return fakeTools(call);
      await writeFile(outputOf(call.args), ['p f1 w1276 h464 v124 k0', ...['a', 'b', 'c'].map((n) => `i w800 h600 f0 n"${n}.JPG"`)].join('\n'));
      return ok;
    };
    const min = (min_files: number): ResolvedGroup => ({ by: 'sequence', max_gap_s: 3, min_files, same_camera: true });

    // The instance asks for 4: three left is not a panorama of its kind.
    expect(await run(make({}, 'pano-1', min(4)), five)).toEqual([]);
    expect(ctx.logs).toEqual([warning(4, 'only 3 pictures are left in the optimised project (a panorama needs at least 4)')]);
    expect(calls.map((c) => c.cmd)).not.toContain('pano_modify');

    // Asking for 3, or for nothing (the type's default 2), three left stitch.
    for (const group of [min(3), undefined]) {
      ctx.logs.length = 0;
      expect((await run(make({}, 'pano-1', group), five)).at(-1)!.variant).toBe('panorama');
      expect(ctx.logs.filter((l) => l.startsWith('warn:'))).toEqual([]);
    }
    // A min_files below the floor of 2 (a hand-written settings file) is still 2: one picture is no panorama.
    tools = async (call) => {
      if (call.cmd !== 'autooptimiser') return fakeTools(call);
      await writeFile(outputOf(call.args), 'p f1 w1276 h464 v124 k0\ni w800 h600 f0 n"only.JPG"');
      return ok;
    };
    ctx.logs.length = 0;
    expect(await run(make({}, 'pano-1', min(1)), five)).toEqual([]);
    expect(ctx.logs).toEqual([warning(4, 'only 1 picture is left in the optimised project (a panorama needs at least 2)')]);
  });

  it('is given the instance\'s group settings by the stage: min_files 4 declines a sequence the optimiser cuts to three', async () => {
    const registry = new PluginRegistry();
    registry.register(createPanoramaTransformer(deps));
    const five = await sequence(5);
    world.pairs = [[0, 1], [1, 2], [2, 3], [3, 4]];
    tools = async (call) => {
      if (call.cmd !== 'autooptimiser') return fakeTools(call);
      await writeFile(outputOf(call.args), ['p f1 w1276 h464 v124 k0', ...['a', 'b', 'c'].map((n) => `i w800 h600 f0 n"${n}.JPG"`)].join('\n'));
      return ok;
    };
    const instance = (group: Record<string, unknown>) => TransformInstanceSchema.parse({ id: 'pano-1', type: 'panorama', name: 'Panorama', group });

    const strict = await runTransforms([instance({ min_files: 4 })], registry, five, ctx);
    expect(strict.files).toEqual(five);
    expect(strict.failures).toEqual([]);
    expect(ctx.logs.filter((l) => l.startsWith('warn:'))).toEqual([warning(4, 'only 3 pictures are left in the optimised project (a panorama needs at least 4)')]);

    ctx.logs.length = 0;
    const lenient = await runTransforms([instance({ min_files: 3 })], registry, five, ctx);
    expect(lenient.files.map((f) => f.variant)).toEqual([undefined, 'panorama', undefined, undefined, undefined, undefined]);
  });

  it('lets the pictures through when pano_modify cannot frame them: a canvas that fails, a canvas with no size, a crop that fails', async () => {
    const exitsOn = (match: (args: string[]) => boolean) => async (call: Call): Promise<StreamResult> => {
      if (call.cmd === 'pano_modify' && match(call.args)) throw new SysError(call.cmd, call.args, 1, 'pano_modify: cannot work out the area');
      return fakeTools(call);
    };
    tools = exitsOn((args) => args.includes('--canvas=AUTO'));
    await declined(await sequence(3));
    expect(ctx.logs).toEqual([warning(2, 'pano_modify exited with code 1: pano_modify: cannot work out the area')]);

    ctx.logs.length = 0;
    ctx.progressCalls.length = 0;
    tools = exitsOn((args) => args.includes('--crop=AUTO'));
    await declined(await sequence(3));
    expect(ctx.logs).toEqual([warning(2, 'pano_modify exited with code 1: pano_modify: cannot work out the area')]);

    ctx.logs.length = 0;
    ctx.progressCalls.length = 0;
    tools = async (call) => {
      if (call.cmd === 'pano_modify' && call.args.includes('--canvas=AUTO')) {
        await writeFile(outputOf(call.args), 'i w800 h600 f0 n"a.JPG"');
        return ok;
      }
      return fakeTools(call);
    };
    await declined(await sequence(3));
    expect(ctx.logs).toEqual([warning(2, 'Hugin worked out no canvas for the pictures')]);
    expect(calls.map((c) => c.cmd)).not.toContain('hugin_executor');
  });
});

describe('a sequence the tools fail on is still a failure', () => {
  /** Runs a group that must fail and returns what it handed back before the throw. */
  async function failing(group: MediaFile[]): Promise<{ handed: Array<Partial<MediaFile>>; error: Error }> {
    const handed: Array<Partial<MediaFile>> = [];
    try {
      for await (const made of make().transform(group.map((f) => structuredClone(f)), ctx)) handed.push(made);
    } catch (e) {
      return { handed, error: e as Error };
    }
    throw new Error('the sequence did not fail');
  }

  it('fails the group with the optimiser\'s own words when autooptimiser refuses the project', async () => {
    tools = async (call) => {
      if (call.cmd === 'autooptimiser') throw new SysError(call.cmd, call.args, 1, 'Panorama have to have control points to optimise positions');
      return fakeTools(call);
    };
    const { handed, error } = await failing(await sequence(3));
    expect(error.message).toBe('autooptimiser exited with code 1: Panorama have to have control points to optimise positions');
    expect(handed).toEqual([]);
    await expect(readdir(outputDirOf())).resolves.toEqual([]);
  });

  it('fails the group when the stitch fails, removing what it left', async () => {
    tools = async (call) => {
      if (call.cmd === 'hugin_executor') {
        await writeFile(`${call.args[1]!.slice('--prefix='.length)}.jpg`, 'half');
        throw new SysError('hugin_executor', call.args, 1, 'enblend: error: unsupported image');
      }
      return fakeTools(call);
    };
    const { handed, error } = await failing(await sequence(3));
    expect(error.message).toMatch(/hugin_executor exited with code 1: enblend: error: unsupported image/);
    expect(handed).toEqual([]);
    await expect(readdir(outputDirOf())).resolves.toEqual([]);
    expect(ctx.logs.filter((l) => l.startsWith('warn:'))).toEqual([]);
  });

  it('fails the group when the stitch writes no picture', async () => {
    tools = async (call) => (call.cmd === 'hugin_executor' ? ok : fakeTools(call));
    const { error } = await failing(await sequence(3));
    expect(error.message).toBe('hugin_executor wrote no picture');
  });

  it('fails the group when a tool is missing, saying so', async () => {
    tools = async (call) => {
      if (call.cmd === 'cpfind') throw new Error('cpfind not found');
      return fakeTools(call);
    };
    const { error } = await failing(await sequence(3));
    expect(error.message).toBe('cpfind not found');
    await expect(readdir(outputDirOf())).resolves.toEqual([]);
  });

  it('fails the group when a tool runs out of time, and when pano_modify does', async () => {
    tools = async (call) => {
      if (call.cmd === 'cpfind') throw new SysError(call.cmd, call.args, null, '', 'cpfind timed out after 1200000ms', 'timeout');
      return fakeTools(call);
    };
    expect((await failing(await sequence(3))).error.message).toMatch(/cpfind timed out after 1200000ms/);
    tools = async (call) => {
      if (call.cmd === 'pano_modify') throw new SysError(call.cmd, call.args, null, '', 'pano_modify timed out after 1200000ms', 'timeout');
      return fakeTools(call);
    };
    expect((await failing(await sequence(3))).error.message).toMatch(/pano_modify timed out after 1200000ms/);
    expect(ctx.logs.filter((l) => l.startsWith('warn:'))).toEqual([]);
  });

  it('fails the group when pano_modify crashes (killed by a signal), which is not a refusal', async () => {
    tools = async (call) => {
      if (call.cmd === 'pano_modify') throw new SysError(call.cmd, call.args, null, 'Segmentation fault', `${call.cmd} failed`);
      return fakeTools(call);
    };
    const { error } = await failing(await sequence(3));
    expect(error.message).toBe('pano_modify could not run: Segmentation fault');
  });

  it('fails the group when a picture is gone, without running a tool', async () => {
    const group = await sequence(3);
    await rm(group[1]!.path);
    const { error } = await failing(group);
    expect(error.message).toMatch(/ENOENT/);
    expect(calls).toEqual([]);
  });
});

describe('cancelling', () => {
  it('stops between steps, with nothing handed back and nothing left', async () => {
    tools = async (call) => {
      await fakeTools(call);
      if (call.cmd === 'cpclean') ctx.cancel();
      return ok;
    };
    const out: Array<Partial<MediaFile>> = [];
    await expect(
      (async () => {
        for await (const made of make().transform((await sequence(3)).map((f) => structuredClone(f)), ctx)) out.push(made);
      })(),
    ).rejects.toThrow(/cancelled/);
    expect(out).toHaveLength(0);
    expect(calls.map((c) => c.cmd)).toEqual(['pto_gen', 'cpfind', 'cpclean']);
    await expect(readdir(outputDirOf())).resolves.toEqual([]);
  });

  it('stops a running tool, and leaves nothing behind', async () => {
    tools = async (call) => {
      await fakeTools(call);
      if (call.cmd === 'hugin_executor') {
        ctx.cancel();
        throw new SysError(call.cmd, call.args, null, '', `${call.cmd} aborted`);
      }
      return ok;
    };
    await expect(run(make(), await sequence(3))).rejects.toThrow(/hugin_executor cancelled/);
    await expect(readdir(outputDirOf())).resolves.toEqual([]);
  });

  it('hands back no panorama, and removes it, when the job is cancelled as the stitch finishes', async () => {
    tools = async (call) => {
      await fakeTools(call);
      if (call.cmd === 'hugin_executor') ctx.cancel();
      return ok;
    };
    const out = await run(make(), await sequence(3));
    expect(out.every((f) => f.variant === undefined)).toBe(true);
    await expect(readdir(outputDirOf())).resolves.toEqual([]);
  });

  it('makes nothing when the job was cancelled before it started', async () => {
    ctx.cancel();
    expect(await run(make(), await sequence(3))).toHaveLength(0);
    expect(calls).toEqual([]);
  });
});

describe('where it writes', () => {
  it('keeps two instances, two folders and two variants of one stem apart', async () => {
    const a = await sequence(3);
    const b = a.map((f) => ({ ...f, relpath: f.relpath.replace('100CANON', '101CANON') }));
    const c = a.map((f) => ({ ...f, variant: 'stamped' }));
    const paths = [
      (await run(make(), a)).at(-1)!.path,
      (await run(make(), b)).at(-1)!.path,
      (await run(make({}, 'pano-2'), a)).at(-1)!.path,
      (await run(make(), c)).at(-1)!.path,
    ];
    expect(new Set(paths).size).toBe(4);
  });

  it('overwrites its panorama when run again, never suffixing it', async () => {
    const group = await sequence(3);
    const first = (await run(make(), group)).at(-1)!.path;
    const second = (await run(make(), group)).at(-1)!.path;
    expect(second).toBe(first);
  });
});
