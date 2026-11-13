import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import type { JobView } from '@aim/core/events';
import { MAX_CHUNK_BYTES, safeRelpath, uploadVolumeId } from '@aim/core/upload';
import type { ManifestFile, UploadManifest } from '@aim/core/upload';
import { ChunkRangeError, ConflictError, NotFoundError, TooLargeError } from '../errors.ts';
import { hashFile } from '../hash.ts';
import { WAITING_AFTER_MS } from './patience.ts';
import { UploadRegistry } from './registry.ts';
import type { ChunkRange, RegistryDeps } from './types.ts';

const VOLUME = uploadVolumeId('a'.repeat(32));
const JOB = 7;
const MTIME = Date.UTC(2026, 9, 23, 14, 30, 1);
const WINDOW_MS = 30 * 60_000;

let dir: string;
let clock: number;
let patches: Array<[number, Partial<JobView>]>;
let logs: string[];
let jobLogs: Array<[number, string, string]>;
/** The job log refuses the line (a database that is locked or full). */
let jobLogFails = false;
let registries: UploadRegistry[];
let hashed = 0;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-uploads-'));
  clock = Date.parse('2026-11-05T10:00:00Z');
  patches = [];
  logs = [];
  jobLogs = [];
  jobLogFails = false;
  registries = [];
});

afterEach(async () => {
  for (const r of registries) r.drop(JOB);
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

const workDir = (): string => path.join(dir, 'work', String(JOB));
/** The live view a job has while it receives. */
const RECEIVING: Pick<JobView, 'status' | 'phase'> = { status: 'running', phase: 'receiving' };

function make(windowMs = WINDOW_MS, jobView: RegistryDeps['jobView'] = () => RECEIVING): UploadRegistry {
  const registry = new UploadRegistry({
    workDirOf: (id) => path.join(dir, 'work', String(id)),
    resumeWindowMs: () => windowMs,
    now: () => clock,
    updateView: (id, patch) => patches.push([id, patch]),
    jobView,
    log: (line) => logs.push(line),
    jobLog: (id, level, line) => {
      if (jobLogFails) throw new Error('database is locked');
      jobLogs.push([id, level, line]);
    },
  });
  registries.push(registry);
  return registry;
}

/** XXH128 of `bytes`, as the browser computes it and `hashFile` writes it. */
async function hashOf(bytes: string): Promise<string> {
  const file = path.join(dir, `hash-${hashed++}`);
  await writeFile(file, bytes);
  return (await hashFile(file)).xxh128;
}

/** A manifest of `files` (numbered in order), each with the bytes it should have. */
async function manifestOf(files: Array<{ relpath: string; bytes: string }>): Promise<UploadManifest> {
  const entries: ManifestFile[] = await Promise.all(
    files.map(async ({ relpath, bytes }, n) => ({ n, relpath, size: Buffer.byteLength(bytes), mtime: MTIME, xxh128: await hashOf(bytes) })),
  );
  return { card: { id: 'a'.repeat(32), name: 'iPhone · Safari' }, files: entries };
}

/** Registered, bound to JOB and receiving every file of the manifest; `results` is the receive's whole output. */
async function receiving(files: Array<{ relpath: string; bytes: string }>, registry = make()) {
  const manifest = await manifestOf(files);
  registry.register(VOLUME, manifest, manifest.files.map((f) => f.n));
  registry.bind(VOLUME, JOB);
  const controller = new AbortController();
  const results = collect(registry.receive(JOB, controller.signal));
  return { registry, manifest, controller, results };
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

const body = (bytes: string): Readable => Readable.from([Buffer.from(bytes)]);
const range = (start: number, end: number, total: number): ChunkRange => ({ start, end, total });
const part = (n: number): string => path.join(workDir(), `${n}.part`);
/** What file `n` holds so far: '' before its `.part` exists. */
const partBytes = (n: number): Promise<string> => (existsSync(part(n)) ? readFile(part(n), 'utf8') : Promise.resolve(''));

/** What `p` rejects with. */
function rejectionOf(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => e,
  );
}

/** Moves the fake clock and the fake timers together. */
async function advance(ms: number): Promise<void> {
  clock += ms;
  await vi.advanceTimersByTimeAsync(ms);
}

/** A chunk body the test writes by hand, once the registry is reading it (its pipeline has started the flow). */
async function sending(registry: UploadRegistry, n: number, at: ChunkRange) {
  const stream = new PassThrough();
  const flowing = once(stream, 'resume');
  const answer = registry.appendChunk(JOB, n, at, stream);
  await flowing;
  return { stream, answer };
}

/** Writes `bytes` to `stream` one at a time, `everyMs` apart on the fake clock, then ends it (recursive, not a loop of awaits). */
async function trickle(stream: PassThrough, bytes: string, everyMs: number): Promise<void> {
  stream.write(bytes.slice(0, 1));
  if (bytes.length === 1) {
    stream.end();
    return;
  }
  await advance(everyMs);
  return trickle(stream, bytes.slice(1), everyMs);
}

describe('UploadRegistry', () => {
  it('lists a registered volume, binds it to its job and refuses a second upload for the volume', async () => {
    const registry = make();
    const manifest = await manifestOf([{ relpath: 'IMG_0001.JPG', bytes: 'hello' }]);
    registry.register(VOLUME, manifest, [0]);
    expect(registry.entries()).toEqual([{ volumeId: VOLUME, manifest, send: [0], jobId: 0 }]);
    expect(registry.entryOf(JOB)).toBeUndefined();

    registry.bind(VOLUME, JOB);
    expect(registry.entryOf(JOB)).toMatchObject({ volumeId: VOLUME, jobId: JOB });
    expect(() => registry.register(VOLUME, manifest, [0])).toThrow(ConflictError);
    expect(() => registry.offsets(99)).toThrow(NotFoundError);
  });

  it('lands a file sent in two chunks at <workDir>/<n>/<relpath> with the manifest mtime, and yields its path', async () => {
    const { registry, results } = await receiving([{ relpath: 'DCIM/IMG_0001.JPG', bytes: 'hello' }]);

    expect(await registry.appendChunk(JOB, 0, range(0, 2, 5), body('hel'))).toEqual({ offset: 3, done: false });
    expect(await registry.appendChunk(JOB, 0, range(3, 4, 5), body('lo'))).toEqual({ offset: 5, done: true });

    const landed = path.join(workDir(), '0', 'DCIM', 'IMG_0001.JPG');
    expect(await results).toEqual([{ n: 0, relpath: 'DCIM/IMG_0001.JPG', path: landed }]);
    expect(await readFile(landed, 'utf8')).toBe('hello');
    expect((await stat(landed)).mtimeMs).toBe(MTIME);
    expect(existsSync(part(0))).toBe(false);
  });

  it('refuses a chunk that does not start at the offset and appends nothing (review focus 1)', async () => {
    const { registry } = await receiving([{ relpath: 'IMG_0001.JPG', bytes: 'hello' }]);

    const early = await rejectionOf(registry.appendChunk(JOB, 0, range(3, 4, 5), body('lo')));
    expect(early).toBeInstanceOf(ChunkRangeError);
    expect(early).toHaveProperty('offset', 0);
    expect(registry.offsets(JOB).files).toEqual([{ n: 0, offset: 0, done: false }]);

    await registry.appendChunk(JOB, 0, range(0, 2, 5), body('hel'));
    // The answer was lost and the browser sends the same chunk again.
    const repeat = await rejectionOf(registry.appendChunk(JOB, 0, range(0, 2, 5), body('hel')));
    expect(repeat).toBeInstanceOf(ChunkRangeError);
    expect(repeat).toHaveProperty('offset', 3);
    expect(await partBytes(0)).toBe('hel');
  });

  it('refuses a body longer than its range, or a chunk over MAX_CHUNK_BYTES, as too large', async () => {
    const big = 'x'.repeat(8);
    const { registry } = await receiving([{ relpath: 'IMG_0001.JPG', bytes: 'hello' }]);

    await expect(registry.appendChunk(JOB, 0, range(0, 2, 5), body('hello'))).rejects.toBeInstanceOf(TooLargeError);
    expect(registry.offsets(JOB).files[0]).toMatchObject({ offset: 0, done: false });
    expect(await partBytes(0)).toBe('');
    await expect(registry.appendChunk(JOB, 0, range(0, MAX_CHUNK_BYTES, MAX_CHUNK_BYTES + 1), body(big))).rejects.toBeInstanceOf(
      TooLargeError,
    );
    // The file goes on from where it stood.
    expect(await registry.appendChunk(JOB, 0, range(0, 4, 5), body('hello'))).toEqual({ offset: 5, done: true });
  });

  it('refuses a range whose total is not the manifest size', async () => {
    const { registry } = await receiving([{ relpath: 'IMG_0001.JPG', bytes: 'hello' }]);

    const e = await rejectionOf(registry.appendChunk(JOB, 0, range(0, 2, 6), body('hel')));
    expect(e).toBeInstanceOf(ChunkRangeError);
    expect(e).toHaveProperty('offset', 0);
  });

  it('keeps the offset when the body errors part way, and takes the same chunk again (a phone that slept)', async () => {
    const { registry, results } = await receiving([{ relpath: 'IMG_0001.JPG', bytes: 'hello' }]);
    // The web aborts the request when the phone sleeps: two bytes arrive, then the stream errors.
    let sent = false;
    const aborted = new Readable({
      read() {
        if (sent) {
          this.destroy(new Error('aborted'));
          return;
        }
        sent = true;
        this.push('he');
      },
    });

    await expect(registry.appendChunk(JOB, 0, range(0, 4, 5), aborted)).rejects.toThrow('aborted');
    expect(registry.offsets(JOB).files[0]).toMatchObject({ offset: 0, done: false });
    expect(await partBytes(0)).toBe('');
    // A body that ends cleanly but short of its range is refused the same way.
    await expect(registry.appendChunk(JOB, 0, range(0, 4, 5), body('hel'))).rejects.toBeInstanceOf(ChunkRangeError);

    expect(await registry.appendChunk(JOB, 0, range(0, 4, 5), body('hello'))).toEqual({ offset: 5, done: true });
    expect(await results).toEqual([expect.objectContaining({ n: 0, path: expect.any(String) })]);
  });

  it('discards a file whose bytes do not hash to the manifest, then fails it at the second mismatch (review focus 2)', async () => {
    const { registry, results } = await receiving([{ relpath: 'IMG_0001.JPG', bytes: 'hello' }]);

    expect(await registry.appendChunk(JOB, 0, range(0, 4, 5), body('jello'))).toEqual({ offset: 0, done: false, mismatch: true });
    expect(existsSync(part(0))).toBe(false);
    expect(registry.offsets(JOB).files).toEqual([{ n: 0, offset: 0, done: false }]);

    expect(await registry.appendChunk(JOB, 0, range(0, 4, 5), body('jello'))).toEqual({ offset: 0, done: false, mismatch: true });
    expect(await results).toEqual([{ n: 0, relpath: 'IMG_0001.JPG', error: 'checksum mismatch' }]);
    expect(registry.offsets(JOB).files).toEqual([{ n: 0, offset: 0, done: false, error: 'checksum mismatch' }]);
    expect(existsSync(path.join(workDir(), '0', 'IMG_0001.JPG'))).toBe(false);
  });

  it('marks the view waiting after 60 s without a chunk and clears it with the next chunk (R248c)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const started = clock;
    const { registry } = await receiving([{ relpath: 'IMG_0001.JPG', bytes: 'hello' }]);

    await advance(WAITING_AFTER_MS - 1000);
    expect(patches).toEqual([]);
    await advance(1000);
    expect(patches).toEqual([
      [JOB, { waiting: { reason: 'browser', gives_up_at: new Date(started + WINDOW_MS).toISOString() } }],
    ]);

    await advance(10_000);
    await registry.appendChunk(JOB, 0, range(0, 2, 5), body('hel'));
    expect(patches.at(-1)).toEqual([JOB, { waiting: undefined }]);
    expect(Object.keys(patches.at(-1)?.[1] ?? {})).toEqual(['waiting']);

    // The browser goes quiet again: 60 s after that chunk, not at the window's end, the row says so.
    await advance(WAITING_AFTER_MS - 1000);
    expect(patches).toHaveLength(2);
    await advance(1000);
    expect(patches.at(-1)).toEqual([
      JOB,
      { waiting: { reason: 'browser', gives_up_at: new Date(started + 70_000 + WINDOW_MS).toISOString() } },
    ]);
  });

  it('never marks the view waiting while a slow chunk’s bytes keep arriving across the 60 s mark (R264)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // Seven bytes, one every 20 s: one chunk in flight for two minutes, as over a slow uplink.
    const bytes = 'abcdefg';
    const { registry, results } = await receiving([{ relpath: 'IMG_0001.JPG', bytes }]);
    const { stream, answer } = await sending(registry, 0, range(0, 6, 7));

    await trickle(stream, bytes, 20_000);
    expect(await answer).toEqual({ offset: 7, done: true });
    expect(patches).toEqual([]);
    expect(await results).toEqual([expect.objectContaining({ n: 0, path: expect.any(String) })]);
  });

  it('clears waiting with the first bytes of a chunk, before the chunk completes (R264)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { registry } = await receiving([{ relpath: 'IMG_0001.JPG', bytes: 'hello' }]);
    await advance(WAITING_AFTER_MS);
    expect(patches.map(([, patch]) => Object.keys(patch.waiting ?? {}))).toEqual([['reason', 'gives_up_at']]);
    const { stream, answer } = await sending(registry, 0, range(0, 4, 5));

    stream.write('h');
    expect(patches.at(-1)).toEqual([JOB, { waiting: undefined }]);
    stream.end('ello');
    expect(await answer).toEqual({ offset: 5, done: true });
    expect(patches).toHaveLength(2);
  });

  it('counts the window only while receiving, then goes on without the files not sent (R242)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // Two and a half minutes: no multiple of the 60 s waiting check.
    const windowMs = 150_000;
    const registry = make(windowMs);
    const manifest = await manifestOf([
      { relpath: 'IMG_0001.JPG', bytes: 'hello' },
      { relpath: 'IMG_0002.JPG', bytes: 'world' },
    ]);
    registry.register(VOLUME, manifest, [0, 1]);
    registry.bind(VOLUME, JOB);
    // Queued behind other jobs for longer than the window: nothing gives up.
    await advance(700_000);
    expect(patches).toEqual([]);

    const receivedAt = clock;
    const results = collect(registry.receive(JOB, new AbortController().signal));
    await advance(60_000);
    await registry.appendChunk(JOB, 0, range(0, 4, 5), body('hello'));
    await advance(60_000);
    const givesUpAt = receivedAt + 60_000 + windowMs;
    expect(patches.at(-1)).toEqual([JOB, { waiting: { reason: 'browser', gives_up_at: new Date(givesUpAt).toISOString() } }]);
    await advance(windowMs - 60_000 - 1000);
    expect(registry.offsets(JOB).files[1]).toEqual({ n: 1, offset: 0, done: false });
    await advance(1000);
    expect(clock).toBe(givesUpAt);

    expect(await results).toEqual([
      expect.objectContaining({ n: 0, path: expect.any(String) }),
      { n: 1, relpath: 'IMG_0002.JPG', error: 'not received' },
    ]);
    expect(patches.at(-1)).toEqual([JOB, { waiting: undefined }]);
    // The job page explains the files left out, not the worker's log alone (SW-B-12).
    expect(jobLogs).toEqual([[JOB, 'warn', 'No chunk for 3 min; going on without the files not received']]);
    await expect(registry.appendChunk(JOB, 1, range(0, 4, 5), body('world'))).rejects.toThrow('Upload is not receiving');
  });

  it('settles the files not received even when the job log refuses the give-up line (R904)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    jobLogFails = true;
    const registry = make(150_000);
    const manifest = await manifestOf([{ relpath: 'IMG_0001.JPG', bytes: 'hello' }]);
    registry.register(VOLUME, manifest, [0]);
    registry.bind(VOLUME, JOB);
    const results = collect(registry.receive(JOB, new AbortController().signal));

    // The patience timer's callback must not throw out of the timer, and must not leave the file unsettled.
    await advance(150_000);

    expect(await results).toEqual([{ n: 0, relpath: 'IMG_0001.JPG', error: 'not received' }]);
    expect(logs.some((line) => line.includes('could not write the give-up line to the job log') && line.includes('database is locked'))).toBe(true);
  });

  it('finish() marks every file not done as not received at once and ends the receive', async () => {
    const { registry, results } = await receiving([
      { relpath: 'IMG_0001.JPG', bytes: 'hello' },
      { relpath: 'IMG_0002.JPG', bytes: 'world' },
    ]);
    await registry.appendChunk(JOB, 0, range(0, 4, 5), body('hello'));
    await registry.appendChunk(JOB, 1, range(0, 1, 5), body('wo'));

    registry.finish(JOB);
    expect(await results).toEqual([
      expect.objectContaining({ n: 0, path: expect.any(String) }),
      { n: 1, relpath: 'IMG_0002.JPG', error: 'not received' },
    ]);
    expect(registry.offsets(JOB).files).toEqual([
      { n: 0, offset: 5, done: true },
      { n: 1, offset: 2, done: false, error: 'not received' },
    ]);
    // The browser calls finish again: nothing changes.
    expect(() => registry.finish(JOB)).not.toThrow();
  });

  it('ends a receive whose upload was finished while queued as soon as it starts', async () => {
    const registry = make();
    const manifest = await manifestOf([{ relpath: 'IMG_0001.JPG', bytes: 'hello' }]);
    registry.register(VOLUME, manifest, [0]);
    registry.bind(VOLUME, JOB);
    registry.finish(JOB);

    expect(await collect(registry.receive(JOB, new AbortController().signal))).toEqual([
      { n: 0, relpath: 'IMG_0001.JPG', error: 'not received' },
    ]);
  });

  it('refuses a chunk before receive() and after drop()', async () => {
    const registry = make();
    const manifest = await manifestOf([{ relpath: 'IMG_0001.JPG', bytes: 'hello' }]);
    registry.register(VOLUME, manifest, [0]);
    registry.bind(VOLUME, JOB);

    const early = await rejectionOf(registry.appendChunk(JOB, 0, range(0, 4, 5), body('hello')));
    expect(early).toBeInstanceOf(ConflictError);
    expect(early).toHaveProperty('message', 'Upload is not receiving');

    registry.drop(JOB);
    await expect(registry.appendChunk(JOB, 0, range(0, 4, 5), body('hello'))).rejects.toBeInstanceOf(NotFoundError);
    expect(() => registry.offsets(JOB)).toThrow(NotFoundError);
    expect(registry.entries()).toEqual([]);
  });

  it('ends the receive on its signal; later chunks are refused', async () => {
    const { registry, controller, results } = await receiving([{ relpath: 'IMG_0001.JPG', bytes: 'hello' }]);

    controller.abort();
    expect(await results).toEqual([]);
    await expect(registry.appendChunk(JOB, 0, range(0, 4, 5), body('hello'))).rejects.toThrow('Upload is not receiving');
  });

  it('refuses a second chunk for a file while one is in flight', async () => {
    const { registry } = await receiving([{ relpath: 'IMG_0001.JPG', bytes: 'hello' }]);
    const slow = new PassThrough();
    const first = registry.appendChunk(JOB, 0, range(0, 2, 5), slow);

    await expect(registry.appendChunk(JOB, 0, range(0, 2, 5), body('hel'))).rejects.toBeInstanceOf(ConflictError);
    slow.end('hel');
    expect(await first).toEqual({ offset: 3, done: false });
  });

  it("reports each accepted chunk's bytes to its listeners until they unsubscribe", async () => {
    const { registry } = await receiving([{ relpath: 'DCIM/IMG_0001.JPG', bytes: 'hello' }]);
    const heard: Array<[number, string]> = [];
    const unsubscribe = registry.onChunk(JOB, (bytes, relpath) => heard.push([bytes, relpath]));

    await registry.appendChunk(JOB, 0, range(0, 2, 5), body('hel'));
    await rejectionOf(registry.appendChunk(JOB, 0, range(0, 2, 5), body('hel')));
    unsubscribe();
    await registry.appendChunk(JOB, 0, range(3, 4, 5), body('lo'));
    expect(heard).toEqual([[3, 'DCIM/IMG_0001.JPG']]);
  });

  it('stages each file by its number, so two with one relpath both land (R255)', async () => {
    const { registry, results } = await receiving([
      { relpath: 'IMG_0001.JPG', bytes: 'first' },
      { relpath: 'IMG_0001.JPG', bytes: 'other' },
    ]);
    await Promise.all([
      registry.appendChunk(JOB, 0, range(0, 4, 5), body('first')),
      registry.appendChunk(JOB, 1, range(0, 4, 5), body('other')),
    ]);

    const landed = (await results).map((r) => ('path' in r ? r.path : r.error)).sort((a, b) => a.localeCompare(b));
    expect(landed).toEqual([path.join(workDir(), '0', 'IMG_0001.JPG'), path.join(workDir(), '1', 'IMG_0001.JPG')]);
    expect(await readFile(landed[1], 'utf8')).toBe('other');
  });

  it('lands a file with no bytes as soon as the receive starts', async () => {
    const { results } = await receiving([{ relpath: 'EMPTY.JPG', bytes: '' }]);
    expect(await results).toEqual([{ n: 0, relpath: 'EMPTY.JPG', path: path.join(workDir(), '0', 'EMPTY.JPG') }]);
  });

  it('marks a file it cannot put in place as that error, answering the chunk all the same', async () => {
    const { registry, results } = await receiving([{ relpath: 'IMG_0001.JPG', bytes: 'hello' }]);
    // Something already holds the name, as a full disk or an over-long name would stop the rename.
    await mkdir(path.join(workDir(), '0', 'IMG_0001.JPG', 'taken'), { recursive: true });

    expect(await registry.appendChunk(JOB, 0, range(0, 4, 5), body('hello'))).toEqual({ offset: 5, done: true });
    const [result] = await results;
    expect(result).toMatchObject({ n: 0, relpath: 'IMG_0001.JPG', error: expect.any(String) });
    expect(registry.offsets(JOB).files[0]).toMatchObject({ offset: 5, done: true, error: expect.any(String) });
  });

  it('reports the job status and phase from its live view', async () => {
    const { registry } = await receiving([{ relpath: 'IMG_0001.JPG', bytes: 'hello' }], make(WINDOW_MS, (id) => (id === JOB ? RECEIVING : undefined)));
    expect(registry.offsets(JOB)).toEqual({
      job_id: JOB,
      status: 'running',
      phase: 'receiving',
      files: [{ n: 0, offset: 0, done: false }],
    });
  });

  it('answers 404 for the offsets of an upload whose job has no live view any more (R293)', async () => {
    const registry = make(WINDOW_MS, () => undefined);
    const manifest = await manifestOf([{ relpath: 'IMG_0001.JPG', bytes: 'hello' }]);
    registry.register(VOLUME, manifest, [0]);
    registry.bind(VOLUME, JOB);
    // A queued job that was cancelled: its view goes before the registry drops the upload.
    expect(() => registry.offsets(JOB)).toThrow(new NotFoundError(`No upload for job ${JOB}`));
  });
});

describe.runIf(process.platform === 'linux')('UploadRegistry on Linux (Linux only: ENAMETOOLONG at ext4 and PATH_MAX; Windows has its own limit)', () => {
  it('marks a file whose path is too long for the filesystem as that error (ENAMETOOLONG)', async () => {
    // SW-B-11 (a): no segment can pass 255 bytes now (the cap is 240), so it is the whole path: 17 segments of 239 characters make a
    // relpath of 4085 (inside the manifest's 4096), and the work dir in front of it passes PATH_MAX (4096).
    const relpath = `${Array.from({ length: 17 }, () => 'a'.repeat(239)).join('/')}/x.JPG`;
    expect(relpath.length).toBeLessThan(4096);
    expect(safeRelpath(relpath)).toBe(relpath);
    const { registry, results } = await receiving([{ relpath, bytes: 'hello' }]);

    expect(await registry.appendChunk(JOB, 0, range(0, 4, 5), body('hello'))).toEqual({ offset: 5, done: true });
    expect(await results).toEqual([{ n: 0, relpath, error: expect.stringContaining('ENAMETOOLONG') }]);
  });
});
