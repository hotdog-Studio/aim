import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MediaFile } from '@aim/core/plugins';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { SysError } from '../sys.ts';
import type { SysErrorKind } from '../sys.ts';
import { ToolError } from './tools.ts';
import sharp from 'sharp';
import {
  advance,
  ALIGN_RATE_MS_PER_MP,
  ALIGN_TIMEOUT_MS,
  alignArgs,
  barOf,
  copyArgs,
  copyMetadata,
  FIRST_ALIGN_FACTOR,
  FIRST_ALIGN_MIN_MS,
  firstAlignBoundMs,
  incompleteBracket,
  megapixelsOf,
  SIZE_HEADER_BYTES,
  mergeDeps,
  mergeInto,
  passThrough,
  refuseKind,
  relpathWith,
  shotsOf,
  stemsOf,
  toolSaid,
  usedLine,
  yieldMerge,
} from './merge-common.ts';
import type { Labels, MergeRun } from './merge-common.ts';

const labels: Labels = { label: 'Test merge', noun: 'merge', unit: 'shots' };

let dir: string;
let ctx: TestExportContext;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'aim-merge-common-'));
  ctx = makeTestContext();
});

afterEach(async () => {
  await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
});

/** A photo of the group on disk. */
async function photo(relpath: string, patch: Partial<MediaFile> = {}): Promise<MediaFile> {
  const file = path.join(dir, 'card', ...relpath.split('/'));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, relpath);
  return { path: file, relpath, size: (await stat(file)).size, mtime: 0, kind: 'photo', fileRowId: 1, ...patch };
}

describe('the arguments', () => {
  it('aligns to TIFFs cropped to the common area, 16 control points per cell, and adds -m only when asked', () => {
    expect(alignArgs('/w/aligned-', ['/c/a.jpg', '/c/b.jpg'])).toEqual(['-a', '/w/aligned-', '-C', '-c', '16', '/c/a.jpg', '/c/b.jpg']);
    expect(alignArgs('/w/aligned-', ['/c/a.jpg'], true)).toEqual(['-m', '-a', '/w/aligned-', '-C', '-c', '16', '/c/a.jpg']);
  });

  it('adds -t 5 (the largest control point error kept) only when asked, which is the retry of a fit that failed (Task 210, D115)', () => {
    expect(alignArgs('/w/aligned-', ['/c/a.jpg'], true, true)).toEqual(['-m', '-a', '/w/aligned-', '-C', '-c', '16', '-t', '5', '/c/a.jpg']);
    expect(alignArgs('/w/aligned-', ['/c/a.jpg'], false, true)).toEqual(['-a', '/w/aligned-', '-C', '-c', '16', '-t', '5', '/c/a.jpg']);
    expect(alignArgs('/w/aligned-', ['/c/a.jpg'], true, false)).not.toContain('-t');
  });

  it('copies everything but the embedded images and the stale pixel sizes, keeping the orientation unless told to write it upright', () => {
    const kept = copyArgs('/c/a.jpg');
    expect(kept.slice(0, 3)).toEqual(['-TagsFromFile', '/c/a.jpg', '-all:all']);
    // R689: the four stale size tags, PixelXDimension and PixelYDimension too (the merge is cropped).
    expect(kept.slice(-9)).toEqual(['-x', 'ExifImageWidth', '-x', 'ExifImageHeight', '-x', 'PixelXDimension', '-x', 'PixelYDimension', '-overwrite_original']);
    expect(kept.join(' ')).toMatch(/-x PreviewImage/);
    expect(kept.join(' ')).not.toMatch(/Orientation/);
    expect(copyArgs('/c/a.jpg', 1)).toEqual([...kept.slice(0, -1), '-Orientation#=1', '-overwrite_original']);
  });
});

describe('the time the first alignment run is given', () => {
  it('is ten times the measured rate per megapixel and frame, never under two minutes and never over the long bound', () => {
    expect(FIRST_ALIGN_FACTOR).toBe(10);
    expect(FIRST_ALIGN_MIN_MS).toBe(120_000);
    expect(ALIGN_RATE_MS_PER_MP).toBeGreaterThan(0);
    // At the floor: a small bracket is given the two minutes, not its few seconds.
    expect(FIRST_ALIGN_MIN_MS).toBeGreaterThan(Math.ceil(FIRST_ALIGN_FACTOR * ALIGN_RATE_MS_PER_MP * 2 * 3));
    expect(firstAlignBoundMs(2, 3)).toBe(FIRST_ALIGN_MIN_MS);
    // Scaled: the sum of megapixels over the frames, between the floor and the cap, and growing with both.
    const scaled = Math.ceil(FIRST_ALIGN_FACTOR * ALIGN_RATE_MS_PER_MP * 24 * 5);
    expect(scaled).toBeGreaterThan(FIRST_ALIGN_MIN_MS);
    expect(scaled).toBeLessThan(ALIGN_TIMEOUT_MS);
    expect(firstAlignBoundMs(24, 5)).toBe(scaled);
    expect(firstAlignBoundMs(24, 3)).toBeLessThan(firstAlignBoundMs(24, 5));
    expect(firstAlignBoundMs(12, 5)).toBeLessThan(firstAlignBoundMs(24, 5));
    // A fraction of a millisecond is rounded up.
    expect(firstAlignBoundMs(24.001, 5)).toBe(Math.ceil(FIRST_ALIGN_FACTOR * ALIGN_RATE_MS_PER_MP * 24.001 * 5));
    // At the cap: a bracket so large that its scaled bound passes the long one is given the long one.
    expect(firstAlignBoundMs(1000, 20)).toBe(ALIGN_TIMEOUT_MS);
  });

  it('reads the size of a picture in megapixels from its header, and gives undefined for a file it cannot read', async () => {
    const png = path.join(dir, 'two.png');
    await sharp({ create: { width: 2000, height: 1000, channels: 3, background: '#888888' } }).png().toFile(png);
    const text = path.join(dir, 'text.jpg');
    await writeFile(text, 'not a picture');
    expect(await megapixelsOf(png)).toBe(2);
    expect(await megapixelsOf(text)).toBeUndefined();
    expect(await megapixelsOf(path.join(dir, 'missing.jpg'))).toBeUndefined();
  });

  it('reads only the start of a picture: a size found there is read from a huge file, and one found beyond it is not looked for', async () => {
    const jpeg = await sharp({ create: { width: 2000, height: 1000, channels: 3, background: '#888888' } }).jpeg().toBuffer();
    const comment = Buffer.concat([Buffer.from([0xff, 0xfe, 0xff, 0xff]), Buffer.alloc(0xffff - 2, 0x61)]); // a COM segment of 64 KiB
    const comments = (bytes: number): Buffer => Buffer.concat(Array.from({ length: Math.ceil(bytes / comment.length) }, () => comment));
    const early = path.join(dir, 'early.jpg');
    await writeFile(early, Buffer.concat([jpeg.subarray(0, 2), comments(1024 * 1024), jpeg.subarray(2), Buffer.alloc(SIZE_HEADER_BYTES)]));
    const late = path.join(dir, 'late.jpg');
    await writeFile(late, Buffer.concat([jpeg.subarray(0, 2), comments(SIZE_HEADER_BYTES + 1), jpeg.subarray(2)]));
    expect(await megapixelsOf(early)).toBe(2);
    expect(await megapixelsOf(late)).toBeUndefined();
  });
});

describe('whether the group is one to merge', () => {
  it('passes a bracket the camera says is bigger than what is here, and one of fewer than two stems', async () => {
    const shots = [await photo('A/1.JPG', { bracket: { size: 5 } }), await photo('A/2.JPG'), await photo('A/3.JPG')];
    expect(incompleteBracket(shots, 3)).toBe("the camera's bracket has 5 shots and 3 are here");
    expect(incompleteBracket([await photo('A/1.JPG')], 1)).toBe('a bracket needs at least two shots');
    expect(incompleteBracket(shots.slice(1), 2)).toBeUndefined();
  });

  it('counts a RAW+JPEG pair as one stem, apart per folder and case-insensitively', async () => {
    const group = [await photo('A/1.JPG'), await photo('A/1.CR3'), await photo('A/2.jpg'), await photo('B/1.JPG')];
    expect([...stemsOf(group).keys()]).toEqual(['a/1', 'a/2', 'b/1']);
    expect(stemsOf(group).get('a/1')).toHaveLength(2);
  });

  it('refuses a group any of whose files says it is a bracket of the other kind, and no other', async () => {
    const plain = [await photo('A/1.JPG'), await photo('A/2.JPG')];
    const focus = [plain[0]!, { ...plain[1]!, bracket: { kind: 'focus' as const } }];
    expect(refuseKind(focus, 'focus')).toBe('it is a focus bracket (for the focus stack), not an exposure bracket');
    expect(refuseKind(focus, 'exposure')).toBeUndefined();
    expect(refuseKind(plain, 'focus')).toBeUndefined();
    expect(refuseKind([{ ...plain[0]!, bracket: { kind: 'exposure' } }], 'exposure')).toBe('it is an exposure bracket (for the HDR merge), not a focus bracket');
  });
});

describe('the bar and the log', () => {
  it('reports each byte of the group once, however many times it is moved, and never backwards', async () => {
    const group = [await photo('A/1.JPG'), await photo('A/2.JPG')];
    const bar = barOf(group);
    expect(bar).toEqual({ total: group[0]!.size + group[1]!.size, reported: 0, current: 'A/1.JPG' });
    advance(bar, ctx, 0.5);
    advance(bar, ctx, 0.25);
    advance(bar, ctx, 1);
    expect(ctx.progressCalls.reduce((sum, [bytes]) => sum + bytes, 0)).toBe(bar.total);
    expect(ctx.progressCalls).toHaveLength(2);
  });

  it('logs one info line naming the first file and the rest, and moves the bar to the end', async () => {
    const group = [await photo('A/1.JPG'), await photo('A/2.JPG'), await photo('A/3.JPG')];
    const bar = barOf(group);
    expect(passThrough(labels, group, 'because', bar, ctx)).toBeUndefined();
    expect(ctx.logs).toEqual(['info: Test merge: A/1.JPG and 2 more are left as they are: because']);
    expect(bar.reported).toBe(bar.total);
  });

  it('says which pictures a merge used, singular and plural', async () => {
    const [a, b] = [await photo('A/1.JPG'), await photo('A/2.CR3')];
    const jpeg = { member: a, image: a.path, from: 'jpeg' as const };
    const preview = { member: b, image: '/w/p.jpg', from: 'preview' as const };
    expect(usedLine(labels, a, [jpeg, jpeg])).toBe('Test merge: A/1.JPG from 2 shots (camera JPEGs)');
    expect(usedLine(labels, a, [jpeg, preview])).toBe('Test merge: A/1.JPG from 2 shots (1 camera JPEG and 1 RAW preview)');
    expect(usedLine(labels, a, [preview, preview, jpeg])).toBe('Test merge: A/1.JPG from 3 shots (1 camera JPEG and 2 RAW previews)');
  });

  it('names the output by the first file\'s folder and stem', async () => {
    expect(relpathWith(await photo('DCIM/100/IMG_1.CR3'), '.hdr.jpg')).toBe('DCIM/100/IMG_1.hdr.jpg');
  });
});

describe('the metadata', () => {
  it('writes the copy arguments for the first file onto the output', async () => {
    const first = await photo('A/1.JPG');
    const written: Array<{ file: string; args: string[] }> = [];
    await copyMetadata(mergeDeps({ exiftoolWrite: async (file, args) => void written.push({ file, args }) }), labels, [first], '/o/x.jpg', ctx, 1);
    expect(written).toEqual([{ file: '/o/x.jpg', args: copyArgs(first.path, 1) }]);
    expect(ctx.logs).toEqual([]);
  });

  it('warns, and goes on, when exiftool cannot copy it', async () => {
    const first = await photo('A/1.JPG');
    const deps = mergeDeps({
      exiftoolWrite: async () => {
        throw new Error('no exiftool');
      },
    });
    await copyMetadata(deps, labels, [first], '/o/x.jpg', ctx);
    expect(ctx.logs).toEqual(['warn: Test merge: the metadata of A/1.JPG could not be copied onto the merge, which has none of it: no exiftool']);
  });

  it('falls back to the next member of the shot when exiftool cannot read the best source (R687, the best metadata available)', async () => {
    const [raw, jpeg] = [await photo('A/1.NEF'), await photo('A/1.JPG')];
    const written: string[][] = [];
    const deps = mergeDeps({
      exiftoolWrite: async (_file, args) => {
        if (args.includes(raw.path)) throw new Error('File format error');
        written.push(args);
      },
    });
    await copyMetadata(deps, labels, [raw, jpeg], '/o/x.jpg', ctx);
    expect(written).toEqual([copyArgs(jpeg.path)]);
    expect(ctx.logs).toEqual(['warn: Test merge: the metadata of A/1.NEF could not be copied onto the merge (File format error); that of A/1.JPG was copied instead']);
  });

  it('names the best source and its failure when no member of the shot can be copied', async () => {
    const [raw, jpeg] = [await photo('A/1.NEF'), await photo('A/1.JPG')];
    const tried: string[] = [];
    const deps = mergeDeps({
      exiftoolWrite: async (_file, args) => {
        tried.push(args[1]!);
        throw new Error(`cannot read ${path.basename(args[1]!)}`);
      },
    });
    await copyMetadata(deps, labels, [raw, jpeg], '/o/x.jpg', ctx);
    expect(tried).toEqual([raw.path, jpeg.path]);
    expect(ctx.logs).toEqual(['warn: Test merge: the metadata of A/1.NEF could not be copied onto the merge, which has none of it: cannot read 1.NEF']);
  });
});

describe('what a tool said', () => {
  it('gives the message of a tool that exited non-zero or timed out, and nothing for a missing tool or another error', () => {
    const tool = (message: string, kind: SysErrorKind, code: number | null): ToolError =>
      new ToolError(message, { tool: 'align_image_stack', kind, code, stderr: '' }, new SysError('align_image_stack', [], code, '', undefined, kind));
    const failed = tool('align_image_stack exited with code 1', 'exit', 1);
    const timedOut = tool('align_image_stack timed out after 5s', 'timeout', null);
    // A message that SAYS "timed out" but whose kind is another one is not a timeout (ledger 94).
    const misleading = tool('align_image_stack could not run: it timed out waiting for a lock', 'failed', null);
    const missing = new Error('align_image_stack not found');
    expect(toolSaid(failed)).toBe('align_image_stack exited with code 1');
    expect(toolSaid(timedOut)).toBe('align_image_stack timed out after 5s');
    expect(toolSaid(misleading)).toBeUndefined();
    expect(toolSaid(tool('align_image_stack aborted', 'aborted', null))).toBeUndefined();
    expect(toolSaid(missing)).toBeUndefined();
    expect(toolSaid(new Error('boom'))).toBeUndefined();
    expect(toolSaid('boom')).toBeUndefined();
  });
});

describe('the shots', () => {
  const deps = (previews: string[], extract = true) =>
    mergeDeps({
      preview: async (src, dest) => {
        previews.push(src);
        if (!extract) return undefined;
        await writeFile(dest, 'preview');
        return { tag: 'JpgFromRaw', width: 100, height: 100 };
      },
    });

  it('takes one picture per stem, the JPEG of a RAW+JPEG pair, else the RAW\'s preview, in the group\'s order', async () => {
    const previews: string[] = [];
    const group = [await photo('A/1.CR3'), await photo('A/1.JPG'), await photo('A/2.CR3'), await photo('A/3.png')];
    const { shots, unusable } = await shotsOf({ deps: deps(previews), labels, ctx }, group, dir);
    expect(unusable).toEqual([]);
    expect(shots.map((s) => [s.member.relpath, s.from])).toEqual([['A/1.JPG', 'jpeg'], ['A/2.CR3', 'preview'], ['A/3.png', 'jpeg']]);
    expect(shots[0]!.image).toBe(group[1]!.path);
    expect(shots[1]!.image).toBe(path.join(dir, 'preview-1.jpg'));
    expect(previews).toEqual([group[2]!.path]);
  });

  it('names the stems that give no picture: a RAW with no embedded JPEG, a format the tools cannot decode', async () => {
    const previews: string[] = [];
    const group = [await photo('A/1.JPG'), await photo('A/2.CR3'), await photo('A/3.heic')];
    const { shots, unusable } = await shotsOf({ deps: deps(previews, false), labels, ctx }, group, dir);
    expect(shots.map((s) => s.member.relpath)).toEqual(['A/1.JPG']);
    expect(unusable).toEqual(['A/2.CR3', 'A/3.heic']);
  });

  it('runs the prepare hook on each extracted preview, with its RAW, and on no JPEG', async () => {
    const prepared: Array<[string, string]> = [];
    const group = [await photo('A/1.JPG'), await photo('A/2.CR3')];
    await shotsOf({ deps: deps([]), labels, ctx, prepare: async (raw, image) => void prepared.push([raw.relpath, image]) }, group, dir);
    expect(prepared).toEqual([['A/2.CR3', path.join(dir, 'preview-1.jpg')]]);
  });

  it('throws as the job is cancelled, before taking a picture', async () => {
    const previews: string[] = [];
    ctx.cancel();
    await expect(shotsOf({ deps: deps(previews), labels, ctx }, [await photo('A/1.CR3')], dir)).rejects.toThrow(/Test merge cancelled/);
    expect(previews).toEqual([]);
  });
});

describe('the output', () => {
  const runOf = (group: MediaFile[], out: string): MergeRun => ({ group, out, relpath: 'A/1.test.jpg', variant: 'test', bar: barOf(group), ctx });

  it('gives the work a fresh scratch folder beside the output, removes it after, and builds the merged file on the first file', async () => {
    const group = [await photo('A/1.JPG', { taken_at: '2026-05-01T10:00:07', make: 'Canon' }), await photo('A/2.JPG')];
    const out = path.join(ctx.workDir, 'x', 'A', '1.test.jpg');
    await mkdir(`${out}.work`, { recursive: true });
    await writeFile(path.join(`${out}.work`, 'stale'), 'left from a crashed run');
    let seen: string[] = [];
    const merged = await mergeInto(runOf(group, out), async (scratch) => {
      expect(scratch).toBe(`${out}.work`);
      seen = await readdir(scratch);
      await writeFile(out, 'merged');
      return [group[0]!];
    });
    expect(seen).toEqual([]);
    expect(merged).toMatchObject({ used: [group[0]], file: { path: out, relpath: 'A/1.test.jpg', size: 6, kind: 'photo', variant: 'test', taken_at: '2026-05-01T10:00:07', make: 'Canon' } });
    await expect(stat(`${out}.work`)).rejects.toThrow();
    expect(ctx.progressCalls.reduce((sum, [bytes]) => sum + bytes, 0)).toBe(group[0]!.size + group[1]!.size);
  });

  it('leaves nothing at the output when the work passes the group through or throws', async () => {
    const group = [await photo('A/1.JPG')];
    const out = path.join(ctx.workDir, 'x', 'A', '1.test.jpg');
    await expect(mergeInto(runOf(group, out), async () => {
      await writeFile(out, 'half');
      return undefined;
    })).resolves.toBeUndefined();
    await expect(stat(out)).rejects.toThrow();
    await expect(mergeInto(runOf(group, out), async () => {
      await writeFile(out, 'half');
      throw new Error('tool failed');
    })).rejects.toThrow('tool failed');
    await expect(stat(out)).rejects.toThrow();
    await expect(stat(`${out}.work`)).rejects.toThrow();
  });

  it('fails the group, naming the file, when a member is gone, before touching the output', async () => {
    const group = [await photo('A/1.JPG')];
    await rm(group[0]!.path);
    let ran = false;
    await expect(mergeInto(runOf(group, path.join(ctx.workDir, 'o.jpg')), async () => {
      ran = true;
      return [];
    })).rejects.toThrow(/ENOENT/);
    expect(ran).toBe(false);
  });

  it('yields the used members then the merge, and nothing for a group that passes through or a job cancelled before it starts', async () => {
    const group = [await photo('A/1.JPG'), await photo('A/2.JPG')];
    const file = { ...group[0]!, relpath: 'A/1.test.jpg', path: path.join(ctx.workDir, 'm.jpg') };
    const collect = async (derive: () => Promise<{ file: MediaFile; used: MediaFile[] } | undefined>): Promise<string[]> => {
      const seen: string[] = [];
      for await (const f of yieldMerge(group, ctx, derive)) seen.push(f.relpath);
      return seen;
    };
    expect(await collect(async () => ({ file, used: [group[1]!] }))).toEqual(['A/2.JPG', 'A/1.test.jpg']);
    expect(await collect(async () => undefined)).toEqual([]);
  });

  it('hands back no merge, and removes it, when the job is cancelled as the merge finishes; and derives nothing when it was cancelled before', async () => {
    const group = [await photo('A/1.JPG')];
    const made = path.join(ctx.workDir, 'm.jpg');
    await writeFile(made, 'merged');
    const seen: string[] = [];
    for await (const f of yieldMerge(group, ctx, async () => {
      ctx.cancel();
      return { file: { ...group[0]!, path: made }, used: group };
    })) seen.push(f.relpath);
    expect(seen).toEqual(['A/1.JPG']);
    await expect(stat(made)).rejects.toThrow();
    let derived = false;
    for await (const f of yieldMerge(group, ctx, async () => {
      derived = true;
      return undefined;
    })) seen.push(f.relpath);
    expect(derived).toBe(false);
  });
});
