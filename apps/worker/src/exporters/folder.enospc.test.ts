import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FileResult, MediaFile } from '@aim/core/plugins';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { FolderConfigSchema, folderExporter } from './folder.ts';

/**
 * SC-08 (Task 170): the disk fills during a copy. The pre-check passed (`folder.test.ts`, `edge-cases.test.ts` stub `statfs`), then
 * the destination's write stream fails with ENOSPC part-way through a file. That file fails with the destination's error, never the
 * `read error:` prefix of a source problem (so the importer keeps it retryable, not a `read_error`), its `.part` is removed, and the
 * next file is still attempted. The spec asks for a tiny tmpfs or quota dir; the loop lane's vfat image does that for real, and this
 * is the same fault injected at the write stream.
 */

const MTIME = Date.UTC(2026, 9, 23, 14, 30, 12);
const TAKEN = { year: 2026, month: 10, day: 23, hour: 14, minute: 30, second: 12 };
/** More than two read chunks (64 KiB each), so the write fails after the first chunk is on disk. */
const BIG = randomBytes(200 * 1024);

let dir: string;
let card: string;
let root: string;
let nextRowId = 1;
let ctx: TestExportContext;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-folder-enospc-'));
  card = path.join(dir, 'card');
  root = path.join(dir, 'import');
  ctx = makeTestContext();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.cleanup();
  await rm(dir, { recursive: true, force: true });
});

async function cardFile(name: string, content: Buffer): Promise<MediaFile> {
  const relpath = `DCIM/100MSDCF/${name}`;
  const file = path.join(card, ...relpath.split('/'));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  await utimes(file, MTIME / 1000, MTIME / 1000);
  return { path: file, relpath, size: content.length, mtime: MTIME, taken: TAKEN, kind: 'photo', fileRowId: nextRowId++ };
}

async function runExport(files: MediaFile[]): Promise<FileResult[]> {
  const results: FileResult[] = [];
  const exporter = folderExporter.create('nas', FolderConfigSchema.parse({ root }));
  for await (const r of exporter.export(files, ctx)) results.push(r);
  return results;
}

const dated = (...names: string[]) => path.join(root, '2026', '2026-10-23', ...names);

/**
 * Every write stream created for a path holding `only` takes its first chunk, then fails with ENOSPC, as a destination that fills
 * under a second writer does. The stream is the real one, so the `.part` exists on disk with the first chunk when it fails.
 */
function fillDiskDuring(only: string) {
  const create = fs.createWriteStream;
  return vi.spyOn(fs, 'createWriteStream').mockImplementation((file, options) => {
    const stream = create(file, options);
    if (!String(file).includes(only)) return stream;
    const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
    let writes = 0;
    stream.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
      writes += 1;
      if (writes === 1) return write(chunk, ...rest);
      stream.destroy(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', errno: -28, syscall: 'write' }));
      return false;
    }) as typeof stream.write;
    return stream;
  });
}

describe('a destination that fills during a copy (SC-08)', () => {
  it('SC-08: fails the file with the destination’s error, not a read error, and leaves no .part behind', { timeout: 20_000 }, async () => {
    const spy = fillDiskDuring('BIG_0001');
    const [result] = await runExport([await cardFile('BIG_0001.JPG', BIG)]);

    // The write really started: the first chunk was written to a `.part` before the error.
    expect(spy.mock.calls.map(([file]) => String(file))).toEqual([expect.stringContaining('.part')]);
    expect(result).toMatchObject({ status: 'failed' });
    expect(result!.error).toMatch(/ENOSPC/);
    expect(result!.error).not.toMatch(/^read error/);
    expect(await readdir(dated()).catch(() => [])).toEqual([]);
  });

  it('SC-08: goes on to the next file, which lands, and the card’s file is untouched', { timeout: 20_000 }, async () => {
    fillDiskDuring('BIG_0001');
    const big = await cardFile('BIG_0001.JPG', BIG);
    const small = await cardFile('SMALL_0002.JPG', Buffer.from('a small photo'));

    const results = await runExport([big, small]);

    expect(results.map((r) => [r.file.relpath, r.status])).toEqual([
      ['DCIM/100MSDCF/BIG_0001.JPG', 'failed'],
      ['DCIM/100MSDCF/SMALL_0002.JPG', 'done'],
    ]);
    expect(await readdir(dated())).toEqual(['SMALL_0002.JPG']);
    expect(fs.readFileSync(big.path).equals(BIG)).toBe(true);
  });

  it('SC-08: the file is retryable once there is room: the same export again lands it whole', { timeout: 20_000 }, async () => {
    const spy = fillDiskDuring('BIG_0001');
    const big = await cardFile('BIG_0001.JPG', BIG);
    const [failed] = await runExport([big]);
    expect(failed).toMatchObject({ status: 'failed' });

    spy.mockRestore();
    const [retried] = await runExport([big]);
    expect(retried).toMatchObject({ status: 'done' });
    expect(fs.readFileSync(dated('BIG_0001.JPG')).equals(BIG)).toBe(true);
    expect(await readdir(dated())).toEqual(['BIG_0001.JPG']);
  });
});
