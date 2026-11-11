import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { uploadVolumeId } from '@aim/core/upload';
import type { UploadManifest } from '@aim/core/upload';
import { ChunkRangeError } from '../errors.ts';
import { hashFile } from '../hash.ts';
import { UploadRegistry } from './registry.ts';
import type { ChunkRange } from './types.ts';

/**
 * R258 (Task 170): a chunk body that ends before its range does is refused, and the file's offset does not move: the `.part`
 * is cut back to the bytes the file had, so the browser sends the same chunk again. `registry.test.ts` holds the behaviour
 * among its other cases; these name the ruling and cover a short body at every position in a file.
 */

const VOLUME = uploadVolumeId('b'.repeat(32));
const JOB = 11;
const MTIME = Date.UTC(2026, 9, 23, 14, 30, 1);
const BYTES = 'hello world!';

let dir: string;
let registry: UploadRegistry | undefined;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-uploads-short-'));
});

afterEach(async () => {
  registry?.drop(JOB);
  registry = undefined;
  await rm(dir, { recursive: true, force: true });
});

const part = (): string => path.join(dir, 'work', String(JOB), '0.part');
const body = (bytes: string): Readable => Readable.from([Buffer.from(bytes)]);
const range = (start: number, end: number): ChunkRange => ({ start, end, total: BYTES.length });

/** A registry receiving one file of `BYTES`; its offset as the registry reports it. */
async function receivingOne(): Promise<{ offset: () => number; append: (at: ChunkRange, bytes: string) => ReturnType<UploadRegistry['appendChunk']> }> {
  const sample = path.join(dir, 'sample');
  await writeFile(sample, BYTES);
  const manifest: UploadManifest = {
    card: { id: 'b'.repeat(32), name: 'iPhone · Safari' },
    files: [{ n: 0, relpath: 'IMG_0001.JPG', size: BYTES.length, mtime: MTIME, xxh128: (await hashFile(sample)).xxh128 }],
  };
  const made = new UploadRegistry({
    workDirOf: (id) => path.join(dir, 'work', String(id)),
    resumeWindowMs: () => 30 * 60_000,
    now: () => Date.parse('2026-11-05T10:00:00Z'),
    updateView: () => undefined,
    jobView: () => ({ status: 'running', phase: 'receiving' }),
    log: () => undefined,
    jobLog: () => undefined,
  });
  registry = made;
  made.register(VOLUME, manifest, [0]);
  made.bind(VOLUME, JOB);
  // The receive runs for the life of the test; the afterEach drops the job.
  void (async () => {
    for await (const landed of made.receive(JOB, new AbortController().signal)) void landed;
  })().catch(() => undefined);
  return {
    offset: () => made.offsets(JOB).files[0]!.offset,
    append: (at, bytes) => made.appendChunk(JOB, 0, at, body(bytes)),
  };
}

describe('a body shorter than its range never advances the offset (R258)', () => {
  it('R258: refuses a first chunk that ends short and leaves no bytes behind', { timeout: 20_000 }, async () => {
    const upload = await receivingOne();
    await expect(upload.append(range(0, 4), 'hel')).rejects.toBeInstanceOf(ChunkRangeError);
    expect(upload.offset()).toBe(0);
    expect(existsSync(part()) ? await readFile(part(), 'utf8') : '').toBe('');
  });

  it('R258: refuses a later chunk that ends short, keeps the bytes before it and the offset where it was', { timeout: 20_000 }, async () => {
    const upload = await receivingOne();
    expect(await upload.append(range(0, 4), 'hello')).toEqual({ offset: 5, done: false });

    const short = await upload.append(range(5, 9), ' wo').catch((e: unknown) => e);
    expect(short).toBeInstanceOf(ChunkRangeError);
    // The error carries the offset the browser must resume from.
    expect(short).toHaveProperty('offset', 5);
    expect(upload.offset()).toBe(5);
    expect(await readFile(part(), 'utf8')).toBe('hello');
  });

  it('R258: refuses an empty body for a non-empty range the same way', { timeout: 20_000 }, async () => {
    const upload = await receivingOne();
    await upload.append(range(0, 4), 'hello');
    await expect(upload.append(range(5, 11), '')).rejects.toBeInstanceOf(ChunkRangeError);
    expect(upload.offset()).toBe(5);
    expect(await readFile(part(), 'utf8')).toBe('hello');
  });

  it('R258: takes the same chunk again, whole, after the short one, and the file completes', { timeout: 20_000 }, async () => {
    const upload = await receivingOne();
    await upload.append(range(0, 4), 'hello');
    await expect(upload.append(range(5, 11), ' wor')).rejects.toBeInstanceOf(ChunkRangeError);
    expect(upload.offset()).toBe(5);

    expect(await upload.append(range(5, 11), ' world!')).toEqual({ offset: 12, done: true });
  });
});
