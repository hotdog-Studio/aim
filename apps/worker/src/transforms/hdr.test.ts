import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MediaFile, Transformer } from '@aim/core/plugins';
import { resolveGroup } from '@aim/core/plugins';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { setStreamRunner, SysError } from '../sys.ts';
import type { StreamOptions, StreamResult } from '../sys.ts';
import { formGroups } from './groups.ts';
import { ALIGN_TIMEOUT_MS, FIRST_ALIGN_MIN_MS, firstAlignBoundMs } from './merge-common.ts';
import { alignArgs, copyArgs, createHdrTransformer, enfuseArgs, HdrConfigSchema, hdrTransformer } from './hdr.ts';
import type { HdrDeps } from './hdr.ts';
import { derivedPath } from './paths.ts';

const config = (given: Record<string, unknown> = {}) => HdrConfigSchema.parse(given);

describe('the settings', () => {
  it('defaults to JPEG at quality 92', () => {
    expect(config()).toEqual({ format: 'jpeg', quality: 92 });
  });

  it('refuses another format and a quality out of range', () => {
    for (const bad of [{ format: 'png' }, { quality: 0 }, { quality: 101 }, { quality: 90.5 }]) {
      expect(HdrConfigSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('is the built-in "hdr" type, grouped by bracket from three files (R538)', () => {
    expect(hdrTransformer).toMatchObject({ typeId: 'hdr', displayName: 'HDR merge', pluginKind: 'transformer', groups: { by: 'bracket', min_files: 3 } });
    expect(resolveGroup(hdrTransformer.groups!)).toEqual({ by: 'bracket', min_files: 3, same_camera: true });
  });
});

describe('the arguments', () => {
  it('aligns to TIFFs with a prefix, cropped to the common area, 16 control points per cell', () => {
    expect(alignArgs('/w/aligned-', ['/c/a.jpg', '/c/b.jpg'])).toEqual(['-a', '/w/aligned-', '-C', '-c', '16', '/c/a.jpg', '/c/b.jpg']);
  });

  it('blends by exposure into a JPEG at the instance quality', () => {
    expect(enfuseArgs(['/w/a.tif', '/w/b.tif'], '/o/x.hdr.jpg', config({ quality: 85 }))).toEqual([
      '-o', '/o/x.hdr.jpg', '--exposure-weight=1', '--saturation-weight=0.2', '--contrast-weight=0', '--compression=85', '/w/a.tif', '/w/b.tif',
    ]);
  });

  it('blends into a 16-bit Deflate TIFF for the tiff format', () => {
    expect(enfuseArgs(['/w/a.tif'], '/o/x.hdr.tif', config({ format: 'tiff' }))).toEqual([
      '-o', '/o/x.hdr.tif', '--exposure-weight=1', '--saturation-weight=0.2', '--contrast-weight=0', '--depth=16', '--compression=deflate', '/w/a.tif',
    ]);
  });

  it('copies the first frame\'s metadata but not its embedded images or pixel dimensions, and keeps its orientation', () => {
    const args = copyArgs('/c/a.jpg');
    expect(args.slice(0, 3)).toEqual(['-TagsFromFile', '/c/a.jpg', '-all:all']);
    expect(args).toEqual(expect.arrayContaining(['-x', 'ThumbnailImage', '-x', 'JpgFromRaw', '-x', 'ExifImageWidth', '-x', 'ExifImageHeight', '-overwrite_original']));
    expect(args.join(' ')).not.toMatch(/Orientation/);
  });
});

// --- The transformer, with fake tools --------------------------------------------------------------------

interface Call {
  cmd: string;
  args: string[];
  opts: StreamOptions;
}

let dir: string;
let ctx: TestExportContext;
let calls: Call[];
let tools: (call: Call) => Promise<StreamResult>;
let written: Array<{ file: string; args: string[] }>;
let previewsFrom: string[];
let deps: Partial<HdrDeps>;
const ok: StreamResult = { code: 0, stderrTail: [] };

/** The fake tools: align_image_stack writes one `aligned-000N.tif` per picture, enfuse writes the output named after `-o`. */
async function fakeTools(call: Call): Promise<StreamResult> {
  if (call.cmd === 'align_image_stack') {
    const prefix = call.args[call.args.indexOf('-a') + 1]!;
    const at = call.args.indexOf('16') + 1;
    const inputs = call.args.slice(call.args[at] === '-t' ? at + 2 : at);
    await Promise.all(inputs.map((_, i) => writeFile(`${prefix}${String(i).padStart(4, '0')}.tif`, `aligned ${i}`)));
  } else if (call.cmd === 'enfuse') {
    await writeFile(call.args[call.args.indexOf('-o') + 1]!, 'merged');
  }
  return ok;
}

const tag = (i: number): string => String(i + 1).padStart(4, '0');

/** `n` JPEGs of one bracket in DCIM/100CANON on disk, one second apart-less (the same second), as the dates phase leaves them. */
async function bracket(n: number, patch: Partial<MediaFile> = {}, ext = 'JPG'): Promise<MediaFile[]> {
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
        taken: { year: 2026, month: 5, day: 1, hour: 10, minute: 0, second: 7 },
        taken_at: '2026-05-01T10:00:07',
        camera: 'EOS R5',
        make: 'Canon',
        bracket: { kind: 'exposure' as const, ev: i - 1 },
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

const make = (given: Record<string, unknown> = {}, instance = 'hdr-1'): Transformer => createHdrTransformer(deps).create(instance, config(given));

/** The folder the first shot's merge goes in (its own stem folder, R775). */
const outDirOf = (): string => path.dirname(derivedPath(ctx, 'hdr', 'hdr-1', { relpath: 'DCIM/100CANON/IMG_0001.JPG' }, '.hdr.jpg'));

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'aim-hdr-'));
  ctx = makeTestContext();
  calls = [];
  written = [];
  previewsFrom = [];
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

describe('hdr transformer', () => {
  it('aligns the three shots and blends them: every original first, then one picture named after the first, dated at it', async () => {
    const group = await bracket(3);
    const out = await run(make(), group);
    expect(out.slice(0, 3).map((f) => f.path)).toEqual(group.map((f) => f.path));
    expect(out).toHaveLength(4);
    const merged = out[3]!;
    expect(merged).toMatchObject({ relpath: 'DCIM/100CANON/IMG_0001.hdr.jpg', variant: 'hdr', kind: 'photo', taken: group[0]!.taken, taken_at: group[0]!.taken_at });
    expect(merged.path).toBe(derivedPath(ctx, 'hdr', 'hdr-1', { relpath: 'DCIM/100CANON/IMG_0001.JPG' }, '.hdr.jpg'));
    expect(await readFile(merged.path!, 'utf8')).toBe('merged');
    expect(merged.size).toBe('merged'.length);
  });

  it('runs align_image_stack on the shots in order, then enfuse on what it aligned, in a scratch folder removed after', async () => {
    const group = await bracket(3);
    const out = (await run(make(), group)).at(-1)!;
    expect(calls.map((c) => c.cmd)).toEqual(['align_image_stack', 'enfuse']);
    const scratch = `${out.path}.work`;
    expect(calls[0]!.args).toEqual(alignArgs(path.join(scratch, 'aligned-'), group.map((f) => f.path)));
    const aligned = [0, 1, 2].map((i) => path.join(scratch, `aligned-000${i}.tif`));
    expect(calls[1]!.args).toEqual(enfuseArgs(aligned, out.path!, config()));
    await expect(stat(scratch)).rejects.toThrow();
  });

  it('gives the TIFF format a .hdr.tif of its own name and the 16-bit arguments', async () => {
    const group = await bracket(3);
    const merged = (await run(make({ format: 'tiff' }), group)).at(-1)!;
    expect(merged.relpath).toBe('DCIM/100CANON/IMG_0001.hdr.tif');
    expect(path.basename(merged.path!)).toBe('IMG_0001.hdr.tif');
    expect(calls[1]!.args).toContain('--depth=16');
  });

  it('copies the first shot\'s metadata onto the merge', async () => {
    const group = await bracket(3);
    const merged = (await run(make(), group)).at(-1)!;
    expect(written).toEqual([{ file: merged.path, args: copyArgs(group[0]!.path) }]);
  });

  it('copies the metadata from the RAW of the first shot, though its JPEG sorts first and gives the pixels (R687)', async () => {
    const jpegs = await bracket(3);
    const nef = await rawOf(jpegs[0]!, 'NEF');
    const group = [jpegs[0]!, nef, jpegs[1]!, await rawOf(jpegs[1]!, 'NEF'), jpegs[2]!, await rawOf(jpegs[2]!, 'NEF')];
    const merged = (await run(make(), group)).at(-1)!;
    expect(written).toEqual([{ file: merged.path, args: copyArgs(nef.path) }]);
    // The pixels stay the camera JPEGs' (R539).
    expect(calls[0]!.args.slice(calls[0]!.args.indexOf('16') + 1)).toEqual(jpegs.map((f) => f.path));
  });

  it('takes one picture per stem: the JPEG of a RAW+JPEG pair, the RAW left out, and says so in the log', async () => {
    const jpegs = await bracket(3);
    const pairs = [jpegs[0]!, await rawOf(jpegs[0]!), jpegs[1]!, await rawOf(jpegs[1]!), jpegs[2]!, await rawOf(jpegs[2]!)];
    const out = await run(make(), pairs);
    // Only the pictures it used are handed back (R570): the RAWs beside them are left as they are by the stage.
    expect(out.slice(0, 3).map((f) => f.path)).toEqual(jpegs.map((f) => f.path));
    expect(out).toHaveLength(4);
    expect(calls[0]!.args.slice(calls[0]!.args.indexOf('16') + 1)).toEqual(jpegs.map((f) => f.path));
    expect(previewsFrom).toEqual([]);
    expect(ctx.logs.at(-1)).toBe('info: HDR merge: DCIM/100CANON/IMG_0001.JPG from 3 shots (camera JPEGs)');
  });

  it('merges a RAW+JPEG bracket from the grouping to the merge: six files form one group, the three JPEGs are used and the RAWs are left (R574, R570)', async () => {
    const jpegs = await bracket(3);
    const raws = await Promise.all(jpegs.map((f) => rawOf(f)));
    const groups = formGroups([...jpegs, ...raws], resolveGroup(hdrTransformer.groups!));
    expect(groups).toHaveLength(1);
    expect(groups[0]).toHaveLength(6);
    const out = await run(make(), groups[0]!);
    expect(out.slice(0, 3).map((f) => f.path)).toEqual(jpegs.map((f) => f.path));
    expect(out).toHaveLength(4);
    expect(out[3]).toMatchObject({ relpath: 'DCIM/100CANON/IMG_0001.hdr.jpg', variant: 'hdr' });
    expect(out.some((f) => raws.some((r) => r.path === f.path))).toBe(false);
    expect(calls[0]!.args.slice(calls[0]!.args.indexOf('16') + 1)).toEqual(jpegs.map((f) => f.path));
    expect(previewsFrom).toEqual([]);
  });

  it('keeps the merge, without the first frame\'s metadata and with a warning, when exiftool cannot copy it', async () => {
    deps.exiftoolWrite = async () => {
      throw new Error('exiftool: Error reading the source file');
    };
    const group = await bracket(3);
    const out = await run(make(), group);
    expect(out).toHaveLength(4);
    expect(out[3]).toMatchObject({ variant: 'hdr', relpath: 'DCIM/100CANON/IMG_0001.hdr.jpg' });
    expect(await readFile(out[3]!.path!, 'utf8')).toBe('merged');
    expect(ctx.logs).toEqual([
      'warn: HDR merge: the metadata of DCIM/100CANON/IMG_0001.JPG could not be copied onto the merge, which has none of it: exiftool: Error reading the source file',
      'info: HDR merge: DCIM/100CANON/IMG_0001.JPG from 3 shots (camera JPEGs)',
    ]);
  });

  it('puts the merge on the first file of the group, a RAW if that opens it, and dates it at that file', async () => {
    const jpegs = await bracket(3);
    const group = [await rawOf(jpegs[0]!), jpegs[0]!, jpegs[1]!, jpegs[2]!];
    const out = await run(make(), group);
    const merged = out.at(-1)!;
    // The JPEG of the first pair was used, not its RAW; the merge is still the first file's (the RAW's) and named after it.
    expect(out.slice(0, -1).map((f) => f.path)).toEqual(jpegs.map((f) => f.path));
    expect(merged.relpath).toBe('DCIM/100CANON/IMG_0001.hdr.jpg');
    expect(merged.path).toBe(derivedPath(ctx, 'hdr', 'hdr-1', { relpath: 'DCIM/100CANON/IMG_0001.CR3' }, '.hdr.jpg'));
    expect(written[0]!.args[1]).toBe(group[0]!.path);
  });

  it('takes the largest embedded preview of a RAW with no JPEG beside it, and records which it used', async () => {
    const jpegs = await bracket(3);
    const lone = await rawOf(jpegs[1]!);
    const out = await run(make(), [jpegs[0]!, lone, jpegs[2]!]);
    expect(out.slice(0, 3).map((f) => f.path)).toEqual([jpegs[0]!.path, lone.path, jpegs[2]!.path]);
    expect(previewsFrom).toEqual([lone.path]);
    const inputs = calls[0]!.args.slice(calls[0]!.args.indexOf('16') + 1);
    expect(inputs).toEqual([jpegs[0]!.path, expect.stringMatching(/preview-1\.jpg$/), jpegs[2]!.path]);
    expect(ctx.logs.at(-1)).toBe('info: HDR merge: DCIM/100CANON/IMG_0001.JPG from 3 shots (2 camera JPEGs and 1 RAW preview)');
  });

  it('leaves the bracket alone, handing nothing back, when a RAW has no embedded JPEG', async () => {
    deps.preview = async () => undefined;
    const jpegs = await bracket(3);
    const lone = await rawOf(jpegs[1]!);
    const group = [jpegs[0]!, lone, jpegs[2]!];
    const out = await run(make(), group);
    expect(out).toHaveLength(0);
    expect(calls).toEqual([]);
    expect(ctx.logs).toEqual([expect.stringMatching(/^info: HDR merge: DCIM\/100CANON\/IMG_0001\.JPG and 2 more are left as they are: DCIM\/100CANON\/IMG_0002\.CR3 gives no picture/)]);
    expect(ctx.progressCalls.reduce((sum, [bytes]) => sum + bytes, 0)).toBe(group.reduce((sum, f) => sum + f.size, 0));
    await expect(readdir(outDirOf())).resolves.toEqual([]);
  });

  it('leaves a bracket the camera says is bigger than what is here, an incomplete one, alone', async () => {
    const group = await bracket(3, { bracket: { kind: 'exposure', size: 5 } });
    const out = await run(make(), group);
    expect(out).toHaveLength(0);
    expect(calls).toEqual([]);
    expect(ctx.logs).toEqual(["info: HDR merge: DCIM/100CANON/IMG_0001.JPG and 2 more are left as they are: the camera's bracket has 5 shots and 3 are here"]);
  });

  it('leaves a focus bracket alone: blending the exposures of focus steps is not an HDR (R578)', async () => {
    const group = await bracket(3, { bracket: { kind: 'focus' } });
    const out = await run(make(), group);
    expect(out).toHaveLength(0);
    expect(calls).toEqual([]);
    expect(ctx.logs).toEqual(['info: HDR merge: DCIM/100CANON/IMG_0001.JPG and 2 more are left as they are: it is a focus bracket (for the focus stack), not an exposure bracket']);
  });

  it('leaves a group alone when one of its files says it is a focus bracket, a mixed group too', async () => {
    const group = await bracket(3);
    group[1] = { ...group[1]!, bracket: { kind: 'focus', index: 2 } };
    expect(await run(make(), group)).toHaveLength(0);
    expect(calls).toEqual([]);
    expect(ctx.logs[0]).toMatch(/not an exposure bracket$/);
  });

  it('merges shots that carry no bracket kind (a sequence group of unmarked shots)', async () => {
    const out = await run(make(), await bracket(3, { bracket: undefined }));
    expect(out).toHaveLength(4);
    expect(out[3]!.variant).toBe('hdr');
  });

  it('leaves one shot alone, a RAW+JPEG pair being one shot', async () => {
    const [jpeg] = await bracket(1);
    const out = await run(make(), [jpeg!, await rawOf(jpeg!)]);
    expect(out).toHaveLength(0);
    expect(calls).toEqual([]);
    expect(ctx.logs[0]).toMatch(/a bracket needs at least two shots/);
  });

  it('merges two shots when the group settings allowed a two-shot group', async () => {
    const out = await run(make(), await bracket(2));
    expect(out).toHaveLength(3);
    expect(out[2]!.variant).toBe('hdr');
  });

  it('forms the brackets by the same second and exposure compensation when the files carry nothing else (R538)', async () => {
    const group = await bracket(3);
    const stray = (await bracket(1)).map((f) => ({ ...f, relpath: 'DCIM/100CANON/IMG_0099.JPG', taken: { ...f.taken!, second: 30 } }));
    const groups = formGroups([...group, ...stray], resolveGroup(hdrTransformer.groups!));
    expect(groups.map((g) => g.length)).toEqual([3]);
  });

  it('leaves the bracket alone and shows the tool\'s own words when align_image_stack cannot align it', async () => {
    tools = async (call) => {
      throw new SysError(call.cmd, call.args, 1, 'Error: could not find any control points');
    };
    const group = await bracket(3);
    const out = await run(make(), group);
    expect(out).toHaveLength(0);
    expect(calls.map((c) => c.cmd)).toEqual(['align_image_stack', 'align_image_stack']);
    expect(ctx.logs).toHaveLength(2);
    expect(ctx.logs.at(-1)).toMatch(/left as they are: align_image_stack exited with code 1: Error: could not find any control points; the retry with -t 5 failed too/);
    await expect(readdir(outDirOf())).resolves.toEqual([]);
  });

  it('treats an alignment that ran out of time as one that failed, after one more run that ran out of time too', async () => {
    tools = async (call) => {
      throw new SysError(call.cmd, call.args, null, '', 'align_image_stack timed out after 1200000ms', 'timeout');
    };
    const out = await run(make(), await bracket(3));
    expect(out).toHaveLength(0);
    expect(ctx.logs).toHaveLength(2);
    expect(ctx.logs.at(-1)).toMatch(/align_image_stack timed out after 1200000ms; the retry with -t 5 timed out too/);
    expect(calls.map((c) => c.cmd)).toEqual(['align_image_stack', 'align_image_stack']);
  });

  it('gives align_image_stack a time limit', async () => {
    await run(make(), await bracket(3));
    expect(calls[0]!.opts.timeoutMs).toBe(20 * 60 * 1000);
  });

  it('leaves the bracket alone when align_image_stack writes fewer pictures than it was given', async () => {
    tools = async (call) => {
      if (call.cmd === 'align_image_stack') await writeFile(`${call.args[1]!}0000.tif`, 'one');
      return ok;
    };
    const out = await run(make(), await bracket(3));
    expect(out).toHaveLength(0);
    expect(ctx.logs.at(-1)).toMatch(/align_image_stack wrote 1 aligned pictures for 3; the retry with -t 5 failed too/);
    expect(calls.map((c) => c.cmd)).toEqual(['align_image_stack', 'align_image_stack']);
  });

  describe('the alignment run the old way first and once more with -t 5 when it does not succeed (Task 210, D115, D125)', () => {
    const failsBy = (call: Call, said = 'Error: An error occurred during optimization'): SysError => new SysError(call.cmd, call.args, 255, said);
    const timesOut = (call: Call): SysError => new SysError(call.cmd, call.args, null, '', 'align_image_stack timed out after 1200000ms', 'timeout');
    const alignCalls = (): Call[] => calls.filter((c) => c.cmd === 'align_image_stack');
    /** Writes `n` of the aligned pictures the call was asked for, as a first run that exits 0 but wrote too few. */
    const writesOnly = async (call: Call, n: number): Promise<StreamResult> => {
      const prefix = call.args[call.args.indexOf('-a') + 1]!;
      await Promise.all(Array.from({ length: n }, (_, i) => writeFile(`${prefix}${String(i).padStart(4, '0')}.tif`, `aligned ${i}`)));
      return ok;
    };

    it('runs once, without -t, when the first run succeeds', async () => {
      const out = await run(make(), await bracket(3));
      expect(out).toHaveLength(4);
      expect(alignCalls()).toHaveLength(1);
      expect(alignCalls()[0]!.args).not.toContain('-t');
      expect(ctx.logs.some((l) => l.includes('retried'))).toBe(false);
      expect(ctx.logs.some((l) => l.includes('once more'))).toBe(false);
    });

    it('runs again with -t 5 when the first run fails, goes on with what the second made, and says in the log which merge was retried and why', async () => {
      tools = async (call) => {
        if (call.cmd === 'align_image_stack' && alignCalls().length === 1) throw failsBy(call);
        return fakeTools(call);
      };
      const group = await bracket(3);
      const out = await run(make(), group);
      expect(out).toHaveLength(4);
      expect(out[3]!.variant).toBe('hdr');
      expect(calls.map((c) => c.cmd)).toEqual(['align_image_stack', 'align_image_stack', 'enfuse']);
      const prefix = alignCalls()[0]!.args[alignCalls()[0]!.args.indexOf('-a') + 1]!;
      expect(alignCalls()[0]!.args).toEqual(alignArgs(prefix, group.map((f) => f.path)));
      expect(alignCalls()[1]!.args).toEqual(alignArgs(prefix, group.map((f) => f.path), true));
      expect(alignCalls()[1]!.args).toContain('-t');
      expect(alignCalls()[1]!.opts.timeoutMs).toBe(20 * 60 * 1000);
      const said = ctx.logs.filter((l) => l.includes('retried with -t 5'));
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(/^info: HDR merge: align_image_stack exited with code 255: Error: An error occurred during optimization; the alignment was retried with -t 5, which worked$/);
    });

    it('runs again with -t 5 when the first run ran out of time, under the same bound', async () => {
      tools = async (call) => {
        if (call.cmd === 'align_image_stack' && alignCalls().length === 1) throw timesOut(call);
        return fakeTools(call);
      };
      const out = await run(make(), await bracket(3));
      expect(out).toHaveLength(4);
      expect(alignCalls()).toHaveLength(2);
      expect(alignCalls()[1]!.args).toContain('-t');
      expect(alignCalls().map((c) => c.opts.timeoutMs)).toEqual([20 * 60 * 1000, 20 * 60 * 1000]);
      expect(ctx.logs.find((l) => l.includes('retried with -t 5'))).toContain('timed out after 1200000ms');
    });

    it('gives the first run a bound scaled to the pictures and the retry the long one, and says the first bound once, in seconds, before the first run', async () => {
      deps.megapixels = async () => 24;
      const bound = firstAlignBoundMs(24, 3);
      let saidBefore: string[] = [];
      tools = async (call) => {
        if (call.cmd === 'align_image_stack' && alignCalls().length === 1) {
          saidBefore = [...ctx.logs];
          throw timesOut(call);
        }
        return fakeTools(call);
      };
      const out = await run(make(), await bracket(3));
      expect(out).toHaveLength(4);
      expect(bound).toBeGreaterThan(FIRST_ALIGN_MIN_MS);
      expect(bound).toBeLessThan(ALIGN_TIMEOUT_MS);
      expect(alignCalls().map((c) => c.opts.timeoutMs)).toEqual([bound, ALIGN_TIMEOUT_MS]);
      expect(saidBefore).toEqual([`info: HDR merge: aligning 3 shots of up to 24 MP; the first run is given ${Math.ceil(bound / 1000)} s`]);
      expect(ctx.logs.filter((l) => l.includes('is given'))).toHaveLength(1);
      expect(ctx.logs.find((l) => l.includes('once more with -t 5'))).toBe(`info: HDR merge: align_image_stack timed out after ${bound}ms; running the alignment once more with -t 5`);
    });

    it('keeps the long bound for the first run when the size of a picture cannot be read', async () => {
      deps.megapixels = async () => undefined;
      tools = async (call) => {
        if (call.cmd === 'align_image_stack' && alignCalls().length === 1) throw failsBy(call);
        return fakeTools(call);
      };
      await run(make(), await bracket(3));
      expect(alignCalls().map((c) => c.opts.timeoutMs)).toEqual([ALIGN_TIMEOUT_MS, ALIGN_TIMEOUT_MS]);
      expect(ctx.logs.some((l) => l.includes('is given'))).toBe(false);
    });

    it('does not run again when the job is cancelled during the first run', async () => {
      tools = async (call) => {
        ctx.cancel();
        throw failsBy(call);
      };
      await expect(run(make(), await bracket(3))).rejects.toThrow(/cancelled/);
      expect(alignCalls()).toHaveLength(1);
    });

    it('takes an abort that lands as the time bound is reached for a cancel: the runner says it timed out, the job says it was cancelled, one call', async () => {
      tools = async (call) => {
        ctx.cancel();
        throw timesOut(call);
      };
      await expect(run(make(), await bracket(3))).rejects.toThrow(/cancelled/);
      expect(alignCalls()).toHaveLength(1);
    });

    it('does not run again when align_image_stack is not installed', async () => {
      tools = async (call) => {
        throw new Error(`${call.cmd} not found`);
      };
      await expect(run(make(), await bracket(3))).rejects.toThrow('align_image_stack not found');
      expect(alignCalls()).toHaveLength(1);
      expect(ctx.logs.some((l) => l.includes('once more'))).toBe(false);
    });

    it('runs again with -t 5 when the first run exits 0 with too few pictures, and goes on when the second writes them all', async () => {
      tools = async (call) => {
        if (call.cmd === 'align_image_stack' && alignCalls().length === 1) return writesOnly(call, 1);
        return fakeTools(call);
      };
      const out = await run(make(), await bracket(3));
      expect(out).toHaveLength(4);
      expect(alignCalls()).toHaveLength(2);
      expect(alignCalls()[1]!.args).toContain('-t');
      expect(ctx.logs.find((l) => l.includes('retried with -t 5'))).toContain('align_image_stack wrote 1 aligned pictures for 3');
      // The first run's picture is not the second's: enfuse is given the three the second wrote.
      expect(calls.find((c) => c.cmd === 'enfuse')!.args.filter((a) => a.endsWith('.tif'))).toHaveLength(3);
    });

    it('reports the first outcome with the retry\'s when the second also writes too few', async () => {
      tools = async (call) => {
        if (call.cmd === 'align_image_stack') return writesOnly(call, alignCalls().length === 1 ? 1 : 2);
        return ok;
      };
      const out = await run(make(), await bracket(3));
      expect(out).toHaveLength(0);
      expect(alignCalls()).toHaveLength(2);
      expect(ctx.logs).toHaveLength(2);
      expect(ctx.logs.at(-1)).toMatch(/left as they are: align_image_stack wrote 1 aligned pictures for 3; the retry with -t 5 failed too \(align_image_stack wrote 2 aligned pictures for 3\)/);
    });

    it('reports the first failure and says the retry failed or timed out too when both do not succeed', async () => {
      tools = async (call) => {
        throw alignCalls().length === 1 ? failsBy(call, 'Error: first words') : timesOut(call);
      };
      await run(make(), await bracket(3));
      expect(alignCalls()).toHaveLength(2);
      expect(ctx.logs.at(-1)).toMatch(/left as they are: align_image_stack exited with code 255: Error: first words; the retry with -t 5 timed out too \(align_image_stack timed out after 1200000ms\)/);
    });

    it('does not take what a failed first run left as the second run\'s pictures', async () => {
      tools = async (call) => {
        if (call.cmd !== 'align_image_stack') return fakeTools(call);
        if (alignCalls().length === 1) {
          const prefix = call.args[call.args.indexOf('-a') + 1]!;
          await writeFile(`${prefix}0003.tif`, 'left over 3');
          throw failsBy(call);
        }
        return fakeTools(call);
      };
      expect(await run(make(), await bracket(3))).toHaveLength(4);
      expect(calls.find((c) => c.cmd === 'enfuse')!.args.some((a) => a.endsWith('aligned-0003.tif'))).toBe(false);
    });

    it('says that the second run is about to start before it starts, and that it worked after it', async () => {
      let saidBefore = false;
      tools = async (call) => {
        if (call.cmd !== 'align_image_stack') return fakeTools(call);
        if (alignCalls().length === 1) throw failsBy(call);
        saidBefore = ctx.logs.some((l) => l.includes('once more with -t 5'));
        return fakeTools(call);
      };
      await run(make(), await bracket(3));
      expect(saidBefore).toBe(true);
      const said = ctx.logs.filter((l) => l.includes('with -t 5'));
      expect(said).toHaveLength(2);
      expect(said[0]).toBe('info: HDR merge: align_image_stack exited with code 255: Error: An error occurred during optimization; running the alignment once more with -t 5');
      expect(said[1]).toMatch(/^info: HDR merge: .*; the alignment was retried with -t 5, which worked$/);
    });

    it('says it before the second run when both runs fail too, so a run of up to 20 minutes is not silent', async () => {
      tools = async (call) => {
        throw failsBy(call);
      };
      await run(make(), await bracket(3));
      expect(ctx.logs).toHaveLength(2);
      expect(ctx.logs[0]).toMatch(/running the alignment once more with -t 5$/);
      expect(ctx.logs[1]).toMatch(/left as they are: .*the retry with -t 5 failed too/);
    });

    it('does not start the second run when the job is cancelled between the two runs', async () => {
      const log = ctx.log;
      ctx.log = (level, message) => {
        log(level, message);
        if (message.includes('once more with -t 5')) ctx.cancel();
      };
      tools = async (call) => {
        throw failsBy(call);
      };
      await expect(run(make(), await bracket(3))).rejects.toThrow(/cancelled/);
      expect(alignCalls()).toHaveLength(1);
    });

    it('reports a cancel that lands during the second run as a cancel: two calls, no "which worked", no "failed too"', async () => {
      tools = async (call) => {
        if (alignCalls().length > 1) ctx.cancel();
        throw failsBy(call);
      };
      await expect(run(make(), await bracket(3))).rejects.toThrow(/cancelled/);
      expect(alignCalls()).toHaveLength(2);
      expect(ctx.logs.some((l) => l.includes('which worked') || l.includes('failed too'))).toBe(false);
    });

    it('does not count a failed first run\'s pictures toward a second run that wrote too few', async () => {
      // The first run wrote all three and exited non-zero; the second wrote one. Without clearing, the three would read as enough.
      tools = async (call) => {
        if (call.cmd !== 'align_image_stack') return fakeTools(call);
        const prefix = call.args[call.args.indexOf('-a') + 1]!;
        if (alignCalls().length === 1) {
          await Promise.all([0, 1, 2].map((i) => writeFile(`${prefix}000${i}.tif`, `first ${i}`)));
          throw failsBy(call);
        }
        await writeFile(`${prefix}0000.tif`, 'second 0');
        return ok;
      };
      const out = await run(make(), await bracket(3));
      expect(out).toHaveLength(0);
      expect(ctx.logs.at(-1)).toMatch(/failed too \(align_image_stack wrote 1 aligned pictures for 3\)/);
      expect(calls.some((c) => c.cmd === 'enfuse')).toBe(false);
    });
  });

  it('fails the bracket when enfuse fails, removing what it left and handing nothing back', async () => {
    tools = async (call) => {
      if (call.cmd === 'enfuse') {
        await writeFile(call.args[call.args.indexOf('-o') + 1]!, 'half');
        throw new SysError('enfuse', call.args, 1, 'enfuse: error: unsupported image');
      }
      return fakeTools(call);
    };
    const out: Array<Partial<MediaFile>> = [];
    await expect(
      (async () => {
        for await (const made of make().transform((await bracket(3)).map((f) => structuredClone(f)), ctx)) out.push(made);
      })(),
    ).rejects.toThrow(/enfuse exited with code 1: enfuse: error: unsupported image/);
    expect(out).toHaveLength(0);
    await expect(readdir(outDirOf())).resolves.toEqual([]);
  });

  it('fails the bracket when a tool is missing, saying so', async () => {
    tools = async (call) => {
      throw new Error(`${call.cmd} not found`);
    };
    await expect(run(make(), await bracket(3))).rejects.toThrow('align_image_stack not found');
    await expect(readdir(outDirOf())).resolves.toEqual([]);
  });

  it('fails the bracket when a shot is gone, without running a tool', async () => {
    const group = await bracket(3);
    await rm(group[1]!.path);
    await expect(run(make(), group)).rejects.toThrow(/ENOENT/);
    expect(calls).toEqual([]);
  });

  it('yields no merge after a cancel, and leaves nothing behind', async () => {
    tools = async (call) => {
      await fakeTools(call);
      ctx.cancel();
      throw new SysError(call.cmd, call.args, null, '', `${call.cmd} aborted`);
    };
    const out: Array<Partial<MediaFile>> = [];
    await expect(
      (async () => {
        for await (const made of make().transform((await bracket(3)).map((f) => structuredClone(f)), ctx)) out.push(made);
      })(),
    ).rejects.toThrow(/cancelled/);
    expect(out).toHaveLength(0);
    await expect(readdir(outDirOf())).resolves.toEqual([]);
  });

  it('hands back no merge, and removes it, when the job is cancelled as the merge finishes', async () => {
    tools = async (call) => {
      await fakeTools(call);
      if (call.cmd === 'enfuse') ctx.cancel();
      return ok;
    };
    const out = await run(make(), await bracket(3));
    expect(out.every((f) => f.variant === undefined)).toBe(true);
    await expect(readdir(outDirOf())).resolves.toEqual([]);
  });

  it('makes nothing when the job was cancelled before it started', async () => {
    ctx.cancel();
    expect(await run(make(), await bracket(3))).toHaveLength(0);
    expect(calls).toEqual([]);
  });

  it('reports the bracket\'s bytes as the work goes, summing to its size', async () => {
    const group = await bracket(3);
    await run(make(), group);
    expect(ctx.progressCalls.reduce((sum, [bytes]) => sum + bytes, 0)).toBe(group.reduce((sum, f) => sum + f.size, 0));
    expect(ctx.progressCalls.length).toBeGreaterThan(1);
    expect(ctx.progressCalls.every(([, current]) => current === group[0]!.relpath)).toBe(true);
  });

  it('keeps two instances, two folders and two variants of one stem apart', async () => {
    const a = await bracket(3);
    const b = a.map((f) => ({ ...f, relpath: f.relpath.replace('100CANON', '101CANON') }));
    const c = a.map((f) => ({ ...f, variant: 'stamped' }));
    const paths = [
      (await run(make(), a)).at(-1)!.path,
      (await run(make(), b)).at(-1)!.path,
      (await run(make({}, 'hdr-2'), a)).at(-1)!.path,
      (await run(make(), c)).at(-1)!.path,
    ];
    expect(new Set(paths).size).toBe(4);
  });

  it('overwrites its merge when run again, never suffixing it', async () => {
    const group = await bracket(3);
    const first = (await run(make(), group)).at(-1)!.path;
    const second = (await run(make(), group)).at(-1)!.path;
    expect(second).toBe(first);
  });
});
