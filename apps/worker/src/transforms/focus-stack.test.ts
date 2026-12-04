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
import { alignArgs, createFocusStackTransformer, enfuseArgs, FocusStackConfigSchema, focusStackTransformer } from './focus-stack.ts';
import type { FocusStackDeps } from './focus-stack.ts';
import { formGroups } from './groups.ts';
import { copyArgs } from './hdr.ts';
import { ALIGN_TIMEOUT_MS, FIRST_ALIGN_MIN_MS, firstAlignBoundMs } from './merge-common.ts';
import { derivedPath } from './paths.ts';

const config = (given: Record<string, unknown> = {}) => FocusStackConfigSchema.parse(given);

describe('the settings', () => {
  it('defaults to JPEG at quality 92', () => {
    expect(config()).toEqual({ format: 'jpeg', quality: 92 });
  });

  it('refuses another format and a quality out of range', () => {
    for (const bad of [{ format: 'png' }, { quality: 0 }, { quality: 101 }, { quality: 90.5 }]) {
      expect(FocusStackConfigSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('is the built-in "focus-stack" type, grouped by bracket from three files (R538)', () => {
    expect(focusStackTransformer).toMatchObject({ typeId: 'focus-stack', displayName: 'Focus stacking', pluginKind: 'transformer', groups: { by: 'bracket', min_files: 3 } });
    expect(resolveGroup(focusStackTransformer.groups!)).toEqual({ by: 'bracket', min_files: 3, same_camera: true });
  });

  it('lets an instance group by sequence instead', () => {
    expect(resolveGroup(focusStackTransformer.groups!, { by: 'sequence' })).toMatchObject({ by: 'sequence', min_files: 3 });
  });
});

describe('the arguments', () => {
  it('aligns with -m (the magnification change of a focus step) to TIFFs, cropped to the common area, 16 control points per cell', () => {
    expect(alignArgs('/w/aligned-', ['/c/a.jpg', '/c/b.jpg'])).toEqual(['-m', '-a', '/w/aligned-', '-C', '-c', '16', '/c/a.jpg', '/c/b.jpg']);
  });

  it('adds -t 5 only for the retry (Task 210, D115): Hugin 2025 cannot fit the magnification with its default control point error limit of 3 pixels', () => {
    expect(alignArgs('/w/aligned-', ['/c/a.jpg', '/c/b.jpg'], true)).toEqual(['-m', '-a', '/w/aligned-', '-C', '-c', '16', '-t', '5', '/c/a.jpg', '/c/b.jpg']);
  });

  it('blends by contrast alone, with hard masks and a 5 pixel window, into a JPEG at the instance quality', () => {
    expect(enfuseArgs(['/w/a.tif', '/w/b.tif'], '/o/x.stacked.jpg', config({ quality: 85 }))).toEqual([
      '-o', '/o/x.stacked.jpg', '--exposure-weight=0', '--saturation-weight=0', '--contrast-weight=1', '--hard-mask', '--contrast-window-size=5', '--compression=85', '/w/a.tif', '/w/b.tif',
    ]);
  });

  it('blends into a 16-bit Deflate TIFF for the tiff format', () => {
    expect(enfuseArgs(['/w/a.tif'], '/o/x.stacked.tif', config({ format: 'tiff' }))).toEqual([
      '-o', '/o/x.stacked.tif', '--exposure-weight=0', '--saturation-weight=0', '--contrast-weight=1', '--hard-mask', '--contrast-window-size=5', '--depth=16', '--compression=deflate', '/w/a.tif',
    ]);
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
let deps: Partial<FocusStackDeps>;
const ok: StreamResult = { code: 0, stderrTail: [] };

/** The fake tools: align_image_stack writes one `aligned-000N.tif` per picture, enfuse writes the output named after `-o`. */
async function fakeTools(call: Call): Promise<StreamResult> {
  if (call.cmd === 'align_image_stack') {
    const prefix = call.args[call.args.indexOf('-a') + 1]!;
    const inputs = inputsOf(call);
    await Promise.all(inputs.map((_, i) => writeFile(`${prefix}${String(i).padStart(4, '0')}.tif`, `aligned ${i}`)));
  } else if (call.cmd === 'enfuse') {
    await writeFile(call.args[call.args.indexOf('-o') + 1]!, 'stacked');
  }
  return ok;
}

const tag = (i: number): string => String(i + 1).padStart(4, '0');
/** The pictures `align_image_stack` was given: after `-c 16` and, on the retry, `-t 5`. */
const inputsOf = (call: Call): string[] => {
  const at = call.args.indexOf('-c') + 2;
  return call.args.slice(call.args[at] === '-t' ? at + 2 : at);
};

/** `n` JPEGs of one focus bracket in DCIM/100OLYMP, as the dates phase leaves them: one second, the maker's focus tags read. */
async function bracket(n: number, patch: Partial<MediaFile> = {}, ext = 'JPG'): Promise<MediaFile[]> {
  return Promise.all(
    Array.from({ length: n }, async (_, i) => {
      const relpath = `DCIM/100OLYMP/P${tag(i)}.${ext}`;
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
        taken: { year: 2026, month: 5, day: 1, hour: 10, minute: 0, second: 7 + i },
        taken_at: `2026-05-01T10:00:${String(7 + i).padStart(2, '0')}`,
        camera: 'OM-1',
        make: 'OM Digital Solutions',
        bracket: { kind: 'focus' as const, index: i + 1, size: n },
        ...patch,
      };
    }),
  );
}

/** The RAW file of the same shot as the JPEG `jpeg`. */
async function rawOf(jpeg: MediaFile, ext = 'ORF'): Promise<MediaFile> {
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

const make = (given: Record<string, unknown> = {}, instance = 'fs-1'): Transformer => createFocusStackTransformer(deps).create(instance, config(given));

/** The folder the first shot's stack goes in (its own stem folder, R775). */
const outDirOf = (): string => path.dirname(derivedPath(ctx, 'focus-stack', 'fs-1', { relpath: 'DCIM/100OLYMP/P0001.JPG' }, '.stacked.jpg'));

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'aim-focus-stack-'));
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
      return { tag: 'JpgFromRaw', width: 5184, height: 3888 };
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

describe('focus-stack transformer', () => {
  it('aligns the shots and blends them: every original first, then one picture named after the first, dated at it', async () => {
    const group = await bracket(4);
    const out = await run(make(), group);
    expect(out.slice(0, 4).map((f) => f.path)).toEqual(group.map((f) => f.path));
    expect(out).toHaveLength(5);
    const stacked = out[4]!;
    expect(stacked).toMatchObject({ relpath: 'DCIM/100OLYMP/P0001.stacked.jpg', variant: 'stacked', kind: 'photo', taken: group[0]!.taken, taken_at: group[0]!.taken_at });
    expect(stacked.path).toBe(derivedPath(ctx, 'focus-stack', 'fs-1', { relpath: 'DCIM/100OLYMP/P0001.JPG' }, '.stacked.jpg'));
    expect(await readFile(stacked.path!, 'utf8')).toBe('stacked');
    expect(stacked.size).toBe('stacked'.length);
  });

  it('runs align_image_stack -m on the shots in order, then enfuse with hard masks on what it aligned, in a scratch folder removed after', async () => {
    const group = await bracket(3);
    const out = (await run(make(), group)).at(-1)!;
    expect(calls.map((c) => c.cmd)).toEqual(['align_image_stack', 'enfuse']);
    const scratch = `${out.path}.work`;
    expect(calls[0]!.args).toEqual(alignArgs(path.join(scratch, 'aligned-'), group.map((f) => f.path)));
    expect(calls[0]!.args[0]).toBe('-m');
    const aligned = [0, 1, 2].map((i) => path.join(scratch, `aligned-000${i}.tif`));
    expect(calls[1]!.args).toEqual(enfuseArgs(aligned, out.path!, config()));
    expect(calls[1]!.args).toContain('--hard-mask');
    await expect(stat(scratch)).rejects.toThrow();
  });

  it('gives the TIFF format a .stacked.tif of its own name and the 16-bit arguments', async () => {
    const stacked = (await run(make({ format: 'tiff' }), await bracket(3))).at(-1)!;
    expect(stacked.relpath).toBe('DCIM/100OLYMP/P0001.stacked.tif');
    expect(path.basename(stacked.path!)).toBe('P0001.stacked.tif');
    expect(calls[1]!.args).toContain('--depth=16');
  });

  it('copies the first shot\'s metadata onto the stack, orientation included (neither tool turns the picture)', async () => {
    const group = await bracket(3);
    const stacked = (await run(make(), group)).at(-1)!;
    expect(written).toEqual([{ file: stacked.path, args: copyArgs(group[0]!.path) }]);
    expect(written[0]!.args.join(' ')).not.toMatch(/Orientation/);
  });

  it('copies the metadata from the RAW of the first shot, though its JPEG sorts first (R687)', async () => {
    const jpegs = await bracket(3);
    const nef = await rawOf(jpegs[0]!, 'NEF');
    const stacked = (await run(make(), [jpegs[0]!, nef, jpegs[1]!, jpegs[2]!])).at(-1)!;
    expect(written).toEqual([{ file: stacked.path, args: copyArgs(nef.path) }]);
  });

  it('takes one picture per stem: the JPEG of a RAW+JPEG pair, the RAW left out, and says so in the log', async () => {
    const jpegs = await bracket(3);
    const pairs = [jpegs[0]!, await rawOf(jpegs[0]!), jpegs[1]!, await rawOf(jpegs[1]!), jpegs[2]!, await rawOf(jpegs[2]!)];
    const out = await run(make(), pairs);
    // Only the pictures it used are handed back (R570): the RAWs beside them are left as they are by the stage.
    expect(out.slice(0, 3).map((f) => f.path)).toEqual(jpegs.map((f) => f.path));
    expect(out).toHaveLength(4);
    expect(inputsOf(calls[0]!)).toEqual(jpegs.map((f) => f.path));
    expect(previewsFrom).toEqual([]);
    expect(ctx.logs.at(-1)).toBe('info: Focus stack: DCIM/100OLYMP/P0001.JPG from 3 shots (camera JPEGs)');
  });

  it('stacks a RAW+JPEG bracket from the grouping to the stack: six files form one group, the three JPEGs are used and the RAWs are left (R574, R570)', async () => {
    const jpegs = await bracket(3);
    const raws = await Promise.all(jpegs.map((f) => rawOf(f)));
    const groups = formGroups([...jpegs, ...raws], resolveGroup(focusStackTransformer.groups!));
    expect(groups).toHaveLength(1);
    expect(groups[0]).toHaveLength(6);
    const out = await run(make(), groups[0]!);
    expect(out.slice(0, 3).map((f) => f.path)).toEqual(jpegs.map((f) => f.path));
    expect(out).toHaveLength(4);
    expect(out[3]).toMatchObject({ relpath: 'DCIM/100OLYMP/P0001.stacked.jpg', variant: 'stacked' });
    expect(out.some((f) => raws.some((r) => r.path === f.path))).toBe(false);
  });

  it('forms a bracket from the makers\' focus tags and not from the exposure compensation fallback', async () => {
    const group = await bracket(4);
    const stray = (await bracket(1)).map((f) => ({ ...f, relpath: 'DCIM/100OLYMP/P0099.JPG', bracket: { kind: 'focus' as const, index: 1, size: 4 }, taken: { ...f.taken!, second: 40 } }));
    const groups = formGroups([...group, ...stray], resolveGroup(focusStackTransformer.groups!));
    expect(groups.map((g) => g.length)).toEqual([4]);
  });

  it('forms a sequence group of shots that carry no bracketing tags when the instance groups by sequence', async () => {
    const group = await bracket(4, { bracket: undefined });
    const groups = formGroups(group, resolveGroup(focusStackTransformer.groups!, { by: 'sequence', max_gap_s: 3 }));
    expect(groups.map((g) => g.length)).toEqual([4]);
    expect((await run(make(), groups[0]!)).at(-1)).toMatchObject({ variant: 'stacked' });
  });

  it('puts the stack on the first file of the group, a RAW if that opens it, and dates it at that file', async () => {
    const jpegs = await bracket(3);
    const group = [await rawOf(jpegs[0]!), jpegs[0]!, jpegs[1]!, jpegs[2]!];
    const out = await run(make(), group);
    const stacked = out.at(-1)!;
    expect(out.slice(0, -1).map((f) => f.path)).toEqual(jpegs.map((f) => f.path));
    expect(stacked.relpath).toBe('DCIM/100OLYMP/P0001.stacked.jpg');
    expect(stacked.path).toBe(derivedPath(ctx, 'focus-stack', 'fs-1', { relpath: 'DCIM/100OLYMP/P0001.ORF' }, '.stacked.jpg'));
    expect(written[0]!.args[1]).toBe(group[0]!.path);
  });

  it('takes the largest embedded preview of a RAW with no JPEG beside it, and records which it used', async () => {
    const jpegs = await bracket(3);
    const lone = await rawOf(jpegs[1]!);
    const out = await run(make(), [jpegs[0]!, lone, jpegs[2]!]);
    expect(out.slice(0, 3).map((f) => f.path)).toEqual([jpegs[0]!.path, lone.path, jpegs[2]!.path]);
    expect(previewsFrom).toEqual([lone.path]);
    expect(inputsOf(calls[0]!)).toEqual([jpegs[0]!.path, expect.stringMatching(/preview-1\.jpg$/), jpegs[2]!.path]);
    expect(ctx.logs.at(-1)).toBe('info: Focus stack: DCIM/100OLYMP/P0001.JPG from 3 shots (2 camera JPEGs and 1 RAW preview)');
  });

  it('leaves the bracket alone, handing nothing back, when a RAW has no embedded JPEG', async () => {
    deps.preview = async () => undefined;
    const jpegs = await bracket(3);
    const lone = await rawOf(jpegs[1]!);
    const group = [jpegs[0]!, lone, jpegs[2]!];
    const out = await run(make(), group);
    expect(out).toHaveLength(0);
    expect(calls).toEqual([]);
    expect(ctx.logs).toEqual([expect.stringMatching(/^info: Focus stack: DCIM\/100OLYMP\/P0001\.JPG and 2 more are left as they are: DCIM\/100OLYMP\/P0002\.ORF gives no picture/)]);
    expect(ctx.progressCalls.reduce((sum, [bytes]) => sum + bytes, 0)).toBe(group.reduce((sum, f) => sum + f.size, 0));
    await expect(readdir(outDirOf())).resolves.toEqual([]);
  });

  it('leaves a bracket the camera says is bigger than what is here, an incomplete one, alone', async () => {
    const group = await bracket(3, {}).then((g) => g.map((f) => ({ ...f, bracket: { kind: 'focus' as const, size: 8 } })));
    const out = await run(make(), group);
    expect(out).toHaveLength(0);
    expect(calls).toEqual([]);
    expect(ctx.logs).toEqual(["info: Focus stack: DCIM/100OLYMP/P0001.JPG and 2 more are left as they are: the camera's bracket has 8 shots and 3 are here"]);
  });

  it('leaves one shot alone, a RAW+JPEG pair being one shot', async () => {
    const [jpeg] = await bracket(1);
    const out = await run(make(), [jpeg!, await rawOf(jpeg!)]);
    expect(out).toHaveLength(0);
    expect(calls).toEqual([]);
    expect(ctx.logs[0]).toMatch(/a bracket needs at least two shots/);
  });

  it('leaves an exposure bracket alone: contrast blending of different exposures is not a stack', async () => {
    const group = (await bracket(3)).map((f, i) => ({ ...f, bracket: { kind: 'exposure' as const, ev: i - 1 } }));
    const out = await run(make(), group);
    expect(out).toHaveLength(0);
    expect(calls).toEqual([]);
    expect(ctx.logs).toEqual(['info: Focus stack: DCIM/100OLYMP/P0001.JPG and 2 more are left as they are: it is an exposure bracket (for the HDR merge), not a focus bracket']);
  });

  it('leaves a mixed group alone: one exposure shot among focus shots (a sequence group) says it is not a focus bracket', async () => {
    const group = await bracket(4);
    group[2] = { ...group[2]!, bracket: { kind: 'exposure', ev: -1 } };
    const out = await run(make(), group);
    expect(out).toHaveLength(0);
    expect(calls).toEqual([]);
    expect(ctx.logs).toEqual(['info: Focus stack: DCIM/100OLYMP/P0001.JPG and 3 more are left as they are: it is an exposure bracket (for the HDR merge), not a focus bracket']);
  });

  it('stacks shots that carry no bracket kind (a sequence group of unmarked shots)', async () => {
    const out = await run(make(), await bracket(3, { bracket: undefined }));
    expect(out).toHaveLength(4);
    expect(out[3]!.variant).toBe('stacked');
  });

  it('stacks two shots when the group settings allowed a two-shot group', async () => {
    const out = await run(make(), await bracket(2));
    expect(out).toHaveLength(3);
    expect(out[2]!.variant).toBe('stacked');
  });

  it('leaves the bracket alone and shows the tool\'s own words when align_image_stack cannot align it', async () => {
    tools = async (call) => {
      throw new SysError(call.cmd, call.args, 1, 'Error: could not find any control points');
    };
    const out = await run(make(), await bracket(3));
    expect(out).toHaveLength(0);
    expect(calls.map((c) => c.cmd)).toEqual(['align_image_stack', 'align_image_stack']);
    expect(ctx.logs).toHaveLength(2);
    expect(ctx.logs.at(-1)).toMatch(/left as they are: align_image_stack exited with code 1: Error: could not find any control points; the retry with -t 5 failed too/);
    await expect(readdir(outDirOf())).resolves.toEqual([]);
  });

  describe('the alignment run the old way first and once more with -t 5 when it fails or times out (Task 210, D115, D125)', () => {
    const failsBy = (call: Call, said = 'Error: An error occurred during optimization'): SysError => new SysError(call.cmd, call.args, 255, said);
    const alignCalls = (): Call[] => calls.filter((c) => c.cmd === 'align_image_stack');

    it('runs once, without -t, when the first run succeeds', async () => {
      const out = await run(make(), await bracket(3));
      expect(out).toHaveLength(4);
      expect(alignCalls()).toHaveLength(1);
      expect(alignCalls()[0]!.args).not.toContain('-t');
      expect(ctx.logs.some((l) => l.includes('retried'))).toBe(false);
      expect(ctx.logs.some((l) => l.includes('once more'))).toBe(false);
    });

    it('runs again with -t 5 when the first run fails, goes on with what the second made, and says so in the log', async () => {
      tools = async (call) => {
        if (call.cmd === 'align_image_stack' && alignCalls().length === 1) throw failsBy(call);
        return fakeTools(call);
      };
      const group = await bracket(3);
      const out = await run(make(), group);
      expect(out).toHaveLength(4);
      expect(out[3]!.variant).toBe('stacked');
      expect(alignCalls()).toHaveLength(2);
      const prefix = alignCalls()[0]!.args[alignCalls()[0]!.args.indexOf('-a') + 1]!;
      expect(alignCalls()[0]!.args).toEqual(alignArgs(prefix, group.map((f) => f.path)));
      expect(alignCalls()[1]!.args).toEqual(alignArgs(prefix, group.map((f) => f.path), true));
      expect(alignCalls()[1]!.args).toContain('-t');
      expect(calls.map((c) => c.cmd)).toEqual(['align_image_stack', 'align_image_stack', 'enfuse']);
      expect(ctx.logs.filter((l) => l.includes('retried with -t 5'))).toHaveLength(1);
      expect(ctx.logs.find((l) => l.includes('retried with -t 5'))).toContain('An error occurred during optimization');
      expect(alignCalls()[1]!.opts.timeoutMs).toBe(20 * 60 * 1000);
    });

    it('reports the first failure and says the retry failed too when both fail', async () => {
      tools = async (call) => {
        throw failsBy(call, alignCalls().length === 1 ? 'Error: first words' : 'Error: second words');
      };
      const out = await run(make(), await bracket(3));
      expect(out).toHaveLength(0);
      expect(alignCalls()).toHaveLength(2);
      expect(ctx.logs).toHaveLength(2);
      expect(ctx.logs.at(-1)).toMatch(/left as they are: align_image_stack exited with code 255: Error: first words; the retry with -t 5 failed too/);
    });

    it('does not run again when the job is cancelled during the first run', async () => {
      tools = async (call) => {
        ctx.cancel();
        throw failsBy(call);
      };
      await expect(run(make(), await bracket(3))).rejects.toThrow(/cancelled/);
      expect(alignCalls()).toHaveLength(1);
    });

    const timesOut = (call: Call): SysError => new SysError(call.cmd, call.args, null, '', 'align_image_stack timed out after 1200000ms', 'timeout');

    it('runs again with -t 5 when the first run ran out of time (D125), under the same time bound, and says so in the log', async () => {
      tools = async (call) => {
        if (call.cmd === 'align_image_stack' && alignCalls().length === 1) throw timesOut(call);
        return fakeTools(call);
      };
      const out = await run(make(), await bracket(3));
      expect(out).toHaveLength(4);
      expect(alignCalls()).toHaveLength(2);
      expect(alignCalls()[0]!.args).not.toContain('-t');
      expect(alignCalls()[1]!.args).toContain('-t');
      expect(alignCalls().map((c) => c.opts.timeoutMs)).toEqual([20 * 60 * 1000, 20 * 60 * 1000]);
      expect(ctx.logs.filter((l) => l.includes('retried with -t 5'))).toHaveLength(1);
      expect(ctx.logs.find((l) => l.includes('retried with -t 5'))).toContain('timed out after 1200000ms');
    });

    describe('the first run is given a bound scaled to the pictures, the retry the long one', () => {
      const bound = firstAlignBoundMs(24, 5);
      const sizesAre = (sizeOf: (image: string) => number | undefined): void => {
        deps.megapixels = async (image) => sizeOf(image);
      };

      it('gives the first run the scaled bound and says it once, in seconds, before that run starts', async () => {
        sizesAre(() => 24);
        let saidBefore: string[] = [];
        tools = async (call) => {
          if (call.cmd === 'align_image_stack') saidBefore = [...ctx.logs];
          return fakeTools(call);
        };
        const out = await run(make(), await bracket(5));
        expect(out).toHaveLength(6);
        expect(alignCalls().map((c) => c.opts.timeoutMs)).toEqual([bound]);
        expect(bound).toBeGreaterThan(FIRST_ALIGN_MIN_MS);
        expect(bound).toBeLessThan(ALIGN_TIMEOUT_MS);
        expect(saidBefore).toEqual([`info: Focus stack: aligning 5 shots of up to 24 MP; the first run is given ${Math.ceil(bound / 1000)} s`]);
        expect(ctx.logs.filter((l) => l.includes('is given'))).toHaveLength(1);
      });

      it('retries a first run that ran out of its bound with -t 5 under the long bound, and the log says it timed out after the bound', async () => {
        sizesAre(() => 24);
        tools = async (call) => {
          if (call.cmd === 'align_image_stack' && alignCalls().length === 1) throw timesOut(call);
          return fakeTools(call);
        };
        const out = await run(make(), await bracket(5));
        expect(out).toHaveLength(6);
        expect(alignCalls().map((c) => c.opts.timeoutMs)).toEqual([bound, ALIGN_TIMEOUT_MS]);
        expect(alignCalls()[0]!.args).not.toContain('-t');
        expect(alignCalls()[1]!.args).toContain('-t');
        expect(ctx.logs.filter((l) => l.includes('with -t 5'))).toEqual([
          `info: Focus stack: align_image_stack timed out after ${bound}ms; running the alignment once more with -t 5`,
          `info: Focus stack: align_image_stack timed out after ${bound}ms; the alignment was retried with -t 5, which worked`,
        ]);
      });

      it('sizes the bound by the largest picture of the run', async () => {
        sizesAre((image) => (image.endsWith('P0003.JPG') ? 24 : 2));
        await run(make(), await bracket(5));
        expect(alignCalls().map((c) => c.opts.timeoutMs)).toEqual([bound]);
      });

      it('reads the pictures one at a time, so a long bracket never holds its pictures in memory together', async () => {
        let open = 0;
        let mostOpen = 0;
        const reads: string[] = [];
        deps.megapixels = async (image) => {
          open += 1;
          mostOpen = Math.max(mostOpen, open);
          reads.push(path.basename(image));
          await new Promise((resolve) => setImmediate(resolve));
          open -= 1;
          return 24;
        };
        await run(make(), await bracket(5));
        expect(reads).toEqual(['P0001.JPG', 'P0002.JPG', 'P0003.JPG', 'P0004.JPG', 'P0005.JPG']);
        expect(mostOpen).toBe(1);
        expect(alignCalls().map((c) => c.opts.timeoutMs)).toEqual([bound]);
      });

      it('stops reading at the first picture whose size cannot be read, which already gives the first run the long bound', async () => {
        const reads: string[] = [];
        deps.megapixels = async (image) => {
          reads.push(path.basename(image));
          return image.endsWith('P0002.JPG') ? undefined : 24;
        };
        await run(make(), await bracket(5));
        expect(reads).toEqual(['P0001.JPG', 'P0002.JPG']);
        expect(alignCalls().map((c) => c.opts.timeoutMs)).toEqual([ALIGN_TIMEOUT_MS]);
      });

      it('does not run again when the job is cancelled during a first run that has the scaled bound, and throws the cancel', async () => {
        sizesAre(() => 24);
        tools = async (call) => {
          ctx.cancel();
          throw failsBy(call);
        };
        await expect(run(make(), await bracket(5))).rejects.toThrow(/cancelled/);
        expect(alignCalls().map((c) => c.opts.timeoutMs)).toEqual([bound]);
        expect(ctx.logs.some((l) => l.includes('once more with -t 5'))).toBe(false);
      });

      it('keeps the long bound for the first run, and says nothing of a bound, when the size of a picture cannot be read', async () => {
        sizesAre((image) => (image.endsWith('P0002.JPG') ? undefined : 24));
        tools = async (call) => {
          if (call.cmd === 'align_image_stack' && alignCalls().length === 1) throw failsBy(call);
          return fakeTools(call);
        };
        await run(make(), await bracket(5));
        expect(alignCalls().map((c) => c.opts.timeoutMs)).toEqual([ALIGN_TIMEOUT_MS, ALIGN_TIMEOUT_MS]);
        expect(ctx.logs.some((l) => l.includes('is given'))).toBe(false);
      });
    });

    it('hands a given alignment bound to both runs, the first and the retry, and the default stays 20 minutes', async () => {
      tools = async (call) => {
        if (call.cmd === 'align_image_stack' && alignCalls().length === 1) throw timesOut(call);
        return fakeTools(call);
      };
      const given = createFocusStackTransformer({ ...deps, alignTimeoutMs: 60_000 }).create('fs-1', config());
      await run(given, await bracket(3));
      expect(alignCalls().map((c) => c.opts.timeoutMs)).toEqual([60_000, 60_000]);
      calls.length = 0;
      await run(make(), await bracket(3));
      expect(alignCalls().map((c) => c.opts.timeoutMs)).toEqual([ALIGN_TIMEOUT_MS, ALIGN_TIMEOUT_MS]);
      expect(ALIGN_TIMEOUT_MS).toBe(20 * 60 * 1000);
    });

    it('cuts the first run, whose size-scaled bound is longer than a given alignment bound, at the given one, and says so', async () => {
      deps.megapixels = async () => 24;
      tools = async (call) => {
        if (call.cmd === 'align_image_stack' && alignCalls().length === 1) throw timesOut(call);
        return fakeTools(call);
      };
      expect(firstAlignBoundMs(24, 5)).toBeGreaterThan(60_000);
      const given = createFocusStackTransformer({ ...deps, alignTimeoutMs: 60_000 }).create('fs-1', config());
      await run(given, await bracket(5));
      expect(alignCalls().map((c) => c.opts.timeoutMs)).toEqual([60_000, 60_000]);
      expect(ctx.logs.filter((l) => l.includes('is given'))).toEqual(['info: Focus stack: aligning 5 shots of up to 24 MP; the first run is given 60 s']);
    });

    it('reports the first timeout and says the retry timed out too when both run out of time', async () => {
      tools = async (call) => {
        throw timesOut(call);
      };
      const out = await run(make(), await bracket(3));
      expect(out).toHaveLength(0);
      expect(alignCalls()).toHaveLength(2);
      expect(ctx.logs).toHaveLength(2);
      expect(ctx.logs.at(-1)).toMatch(/left as they are: align_image_stack timed out after 1200000ms; the retry with -t 5 timed out too/);
    });

    it('reports the first failure when it timed out and the retry failed, and the first timeout when it failed and the retry timed out', async () => {
      tools = async (call) => {
        throw alignCalls().length === 1 ? timesOut(call) : failsBy(call, 'Error: second words');
      };
      await run(make(), await bracket(3));
      expect(ctx.logs.at(-1)).toMatch(/left as they are: align_image_stack timed out after 1200000ms; the retry with -t 5 failed too \(align_image_stack exited with code 255: Error: second words\)/);
      calls.length = 0;
      ctx.logs.length = 0;
      tools = async (call) => {
        throw alignCalls().length === 1 ? failsBy(call, 'Error: first words') : timesOut(call);
      };
      await run(make(), await bracket(3));
      expect(ctx.logs.at(-1)).toMatch(/left as they are: align_image_stack exited with code 255: Error: first words; the retry with -t 5 timed out too/);
    });

    it('takes an abort that lands as the time bound is reached for a cancel: the runner says it timed out, the job says it was cancelled, one call', async () => {
      tools = async (call) => {
        ctx.cancel();
        throw timesOut(call);
      };
      await expect(run(make(), await bracket(3))).rejects.toThrow(/cancelled/);
      expect(alignCalls()).toHaveLength(1);
    });

    it('does not take what a timed-out first run left as the second run\'s pictures', async () => {
      tools = async (call) => {
        if (call.cmd !== 'align_image_stack') return fakeTools(call);
        if (alignCalls().length === 1) {
          await writeFile(`${call.args[call.args.indexOf('-a') + 1]!}0003.tif`, 'left over 3');
          throw timesOut(call);
        }
        return fakeTools(call);
      };
      expect(await run(make(), await bracket(3))).toHaveLength(4);
      expect(calls.find((c) => c.cmd === 'enfuse')!.args.some((a) => a.endsWith('aligned-0003.tif'))).toBe(false);
    });

    it('runs again with -t 5 when the first run exits 0 with too few pictures (D125), and goes on when the second writes them all', async () => {
      tools = async (call) => {
        if (call.cmd === 'align_image_stack' && alignCalls().length === 1) {
          await writeFile(`${call.args[call.args.indexOf('-a') + 1]!}0000.tif`, 'one');
          return ok;
        }
        return fakeTools(call);
      };
      const out = await run(make(), await bracket(3));
      expect(out).toHaveLength(4);
      expect(alignCalls()).toHaveLength(2);
      expect(alignCalls()[1]!.args).toContain('-t');
      expect(ctx.logs.find((l) => l.includes('retried with -t 5'))).toContain('align_image_stack wrote 1 aligned pictures for 3');
    });

    it('does not run again when align_image_stack is not installed', async () => {
      tools = async (call) => {
        throw new Error(`${call.cmd} not found`);
      };
      await expect(run(make(), await bracket(3))).rejects.toThrow('align_image_stack not found');
      expect(alignCalls()).toHaveLength(1);
      expect(ctx.logs.some((l) => l.includes('once more'))).toBe(false);
    });

    it("does not take what a failed first run left as the second run's pictures", async () => {
      // The first run writes a fourth picture and fails; the second writes three. Counted together they would be four for three.
      tools = async (call) => {
        if (call.cmd !== 'align_image_stack') return fakeTools(call);
        const prefix = call.args[call.args.indexOf('-a') + 1]!;
        if (alignCalls().length === 1) {
          await writeFile(`${prefix}0000.tif`, 'left over 0');
          await writeFile(`${prefix}0003.tif`, 'left over 3');
          throw failsBy(call);
        }
        return fakeTools(call);
      };
      const out = await run(make(), await bracket(3));
      expect(out).toHaveLength(4);
      const enfuse = calls.find((c) => c.cmd === 'enfuse')!;
      expect(enfuse.args.filter((a) => a.endsWith('.tif'))).toHaveLength(3);
      expect(enfuse.args.some((a) => a.endsWith('aligned-0003.tif'))).toBe(false);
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
      expect(said[0]).toBe('info: Focus stack: align_image_stack exited with code 255: Error: An error occurred during optimization; running the alignment once more with -t 5');
      expect(said[1]).toMatch(/^info: Focus stack: .*; the alignment was retried with -t 5, which worked$/);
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

  it('gives align_image_stack a time limit', async () => {
    await run(make(), await bracket(3));
    expect(calls[0]!.opts.timeoutMs).toBe(20 * 60 * 1000);
  });

  it('leaves the bracket alone when align_image_stack writes fewer pictures than it was given', async () => {
    tools = async (call) => {
      if (call.cmd === 'align_image_stack') await writeFile(`${call.args[call.args.indexOf('-a') + 1]!}0000.tif`, 'one');
      return ok;
    };
    const out = await run(make(), await bracket(3));
    expect(out).toHaveLength(0);
    expect(ctx.logs.at(-1)).toMatch(/align_image_stack wrote 1 aligned pictures for 3; the retry with -t 5 failed too/);
    expect(calls.map((c) => c.cmd)).toEqual(['align_image_stack', 'align_image_stack']);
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

  it('fails the bracket when enfuse is missing, after a good alignment', async () => {
    tools = async (call) => {
      if (call.cmd === 'enfuse') throw new Error('enfuse not found');
      return fakeTools(call);
    };
    await expect(run(make(), await bracket(3))).rejects.toThrow('enfuse not found');
    await expect(readdir(outDirOf())).resolves.toEqual([]);
  });

  it('keeps the stack, without the first frame\'s metadata and with a warning, when exiftool cannot copy it', async () => {
    deps.exiftoolWrite = async () => {
      throw new Error('exiftool: Error reading the source file');
    };
    const out = await run(make(), await bracket(3));
    expect(out).toHaveLength(4);
    expect(out[3]).toMatchObject({ variant: 'stacked' });
    expect(ctx.logs).toEqual([
      'warn: Focus stack: the metadata of DCIM/100OLYMP/P0001.JPG could not be copied onto the stack, which has none of it: exiftool: Error reading the source file',
      'info: Focus stack: DCIM/100OLYMP/P0001.JPG from 3 shots (camera JPEGs)',
    ]);
  });

  it('fails the bracket when a shot is gone, without running a tool', async () => {
    const group = await bracket(3);
    await rm(group[1]!.path);
    await expect(run(make(), group)).rejects.toThrow(/ENOENT/);
    expect(calls).toEqual([]);
  });

  it('yields no stack after a cancel, and leaves nothing behind', async () => {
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

  it('hands back no stack, and removes it, when the job is cancelled as the blend finishes', async () => {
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
    const b = a.map((f) => ({ ...f, relpath: f.relpath.replace('100OLYMP', '101OLYMP') }));
    const c = a.map((f) => ({ ...f, variant: 'stamped' }));
    const paths = [
      (await run(make(), a)).at(-1)!.path,
      (await run(make(), b)).at(-1)!.path,
      (await run(make({}, 'fs-2'), a)).at(-1)!.path,
      (await run(make(), c)).at(-1)!.path,
    ];
    expect(new Set(paths).size).toBe(4);
  });

  it('overwrites its stack when run again, never suffixing it', async () => {
    const group = await bracket(3);
    const first = (await run(make(), group)).at(-1)!.path;
    const second = (await run(make(), group)).at(-1)!.path;
    expect(second).toBe(first);
  });
});
