import type { JobStatus } from '@aim/core/events';
import type { UploadCheck, UploadOffsets } from '@aim/core/upload';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserIdentity, rememberJob, rememberedJob } from './browser.ts';
import { CHUNK_BYTES, PARALLEL_FILES, QUEUE_POLL_MS, RETRY_MS, UploadEngine, unreadableNote } from './engine.ts';
import { chunkTimeoutMs } from './transport.ts';
import type { EngineDeps, EngineState } from './engine.ts';
import type { PickedFile } from './entries.ts';
import { hashFile } from './hash.ts';
import type { KeptFolders } from './kept-folders.ts';
import { Transfer } from './transfer.ts';

const MiB = 1024 * 1024;
const JOB = 7;
const WINDOWS_CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const SIGNED_OUT = 'Signed out. Log in again to continue.';
const RESTARTED = 'The import service restarted; start the upload again.';
const FINISH = `POST /api/uploads/${JOB}/finish`;
const OFFSETS = `GET /api/uploads/${JOB}`;
const put = (n: number, range: string): string => `PUT /api/uploads/${JOB}/files/${n} bytes ${range}`;

/** A Storage held in a Map, as a browser's localStorage behaves. */
function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (i) => [...items.keys()][i] ?? null,
    removeItem: (key) => {
      items.delete(key);
    },
    setItem: (key, value) => {
      items.set(key, String(value));
    },
  };
}

/** A picked file of `size` bytes (a pattern set by `seed`), with the relpath a folder pick reports when given. */
function photo(name: string, size: number, opts: { seed?: number; relpath?: string; lastModified?: number } = {}): File {
  const bytes = new Uint8Array(size);
  const seed = opts.seed ?? name.length;
  for (let i = 0; i < size; i++) bytes[i] = (i + seed) % 253;
  const file = new File([bytes], name, { lastModified: opts.lastModified ?? 1_700_000_000_000 });
  if (opts.relpath !== undefined) Object.defineProperty(file, 'webkitRelativePath', { value: opts.relpath });
  return file;
}

/** Files as the pickers hand them to the engine: the relpath a folder pick reports, else the name. */
const picked = (files: readonly File[]): PickedFile[] => files.map((file) => ({ file, relpath: file.webkitRelativePath || file.name }));

/** One request as the fake saw it: the JSON body, or a chunk's range, size and type. */
interface Call {
  method: string;
  path: string;
  json?: { card: { id: string; name: string }; exporters?: string[]; files: Array<{ n: number; size: number }> };
  range?: string;
  size?: number;
  contentType?: string | null;
  signal?: AbortSignal | null;
}

type Answer = Response | Error | Promise<Response>;

const reply = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function callOf(path: string, init: RequestInit): Call {
  const headers = new Headers(init.headers);
  const call: Call = { method: init.method ?? 'GET', path, signal: init.signal };
  if (typeof init.body === 'string') call.json = JSON.parse(init.body) as Call['json'];
  if (init.body instanceof Blob) {
    call.size = init.body.size;
    call.range = headers.get('Content-Range') ?? undefined;
    call.contentType = headers.get('Content-Type');
  }
  return call;
}

/**
 * AIM as the browser sees it: the check and create calls (every picked file wanted unless `send`
 * says otherwise), the offsets (`queued` for the next `queuedGets` asks), and chunks appended as
 * the worker's registry does: only from the received offset (else 416 with it), the last byte
 * checked against the hash (`mismatches` per file). `once` answers one matching call its own way.
 */
class FakeAim {
  readonly calls: Call[] = [];
  queuedGets = 0;
  /** The next asks answer `running` but still `scanning` this many times. */
  scanningGets = 0;
  /** The job went on past receiving ("Go on without the rest"): running, phase copying. */
  movedOn = false;
  /** The job's status once it has ended (the offsets then say so). */
  ended: JobStatus | undefined;
  send: number[] | undefined;
  /** n → the error the offsets list for a file that failed on the worker. */
  readonly errors = new Map<number, string>();
  readonly sizes = new Map<number, number>();
  readonly offsets = new Map<number, number>();
  readonly done = new Set<number>();
  readonly appended = new Map<number, number>();
  readonly mismatches = new Map<number, number>();
  readonly once: Array<{ when: (c: Call) => boolean; answer: (c: Call) => Answer }> = [];
  clock: { t: number } | undefined;

  readonly fetch = (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const call = callOf(String(input), init);
    this.calls.push(call);
    const i = this.once.findIndex((o) => o.when(call));
    const answer = i >= 0 ? this.once.splice(i, 1)[0]!.answer(call) : this.answer(call);
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  };

  /** The calls so far as `METHOD path [bytes range]`. */
  log(): string[] {
    return this.calls.map((c) => [c.method, c.path, c.range].filter(Boolean).join(' '));
  }

  /** The ranges sent for file `n`, in order. */
  ranges(n: number): string[] {
    return this.calls.filter((c) => c.method === 'PUT' && c.path.endsWith(`/files/${n}`)).map((c) => c.range!);
  }

  answer(c: Call): Response {
    if (c.method === 'POST' && c.path === '/api/uploads/check') return reply(200, this.checkOf(c));
    if (c.method === 'POST' && c.path === '/api/uploads') return this.create(c);
    if (c.method === 'GET' && c.path === `/api/uploads/${JOB}`) return reply(200, this.offsetsView());
    if (c.method === 'PUT') return this.chunk(c);
    if (c.method === 'POST' && c.path === `/api/uploads/${JOB}/finish`) return new Response(null, { status: 204 });
    if (c.method === 'POST' && c.path === `/api/jobs/${JOB}/cancel`) return reply(200, {});
    return reply(404, { error: 'Not found' });
  }

  private checkOf(c: Call): UploadCheck {
    const files = c.json!.files;
    const send = this.send ?? files.map((f) => f.n);
    const bytes = files.filter((f) => send.includes(f.n)).reduce((sum, f) => sum + f.size, 0);
    return { send, skipped: [], ignored: [], bytes_to_send: bytes };
  }

  private create(c: Call): Response {
    const { send } = this.checkOf(c);
    for (const f of c.json!.files) {
      if (send.includes(f.n)) this.sizes.set(f.n, f.size);
    }
    return reply(202, { job_id: JOB, send });
  }

  private offsetsView(): UploadOffsets {
    const files = [...this.sizes.keys()].map((n) => {
      const error = this.errors.get(n);
      const row = { n, offset: this.offsets.get(n) ?? 0, done: this.done.has(n) };
      return error === undefined ? row : { ...row, error };
    });
    if (this.ended !== undefined) return { job_id: JOB, status: this.ended, phase: 'finishing', files };
    if (this.movedOn) return { job_id: JOB, status: 'running', phase: 'copying', files };
    if (this.scanningGets > 0) {
      this.scanningGets -= 1;
      return { job_id: JOB, status: 'running', phase: 'scanning', files };
    }
    if (this.queuedGets === 0) return { job_id: JOB, status: 'running', phase: 'receiving', files };
    this.queuedGets -= 1;
    return { job_id: JOB, status: 'queued', phase: 'scanning', files };
  }

  private chunk(c: Call): Response {
    if (this.clock) this.clock.t += 1000;
    const n = Number(c.path.split('/').at(-1));
    const [start, end, total] = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(c.range ?? '')!.slice(1).map(Number) as [number, number, number];
    const offset = this.offsets.get(n) ?? 0;
    if (start !== offset || total !== this.sizes.get(n)) return reply(416, { error: 'Range does not start at the received offset', offset });
    if (c.size !== end - start + 1) throw new Error(`chunk of ${c.size} bytes for ${c.range}`);
    this.appended.set(n, (this.appended.get(n) ?? 0) + c.size);
    if (end + 1 < total) {
      this.offsets.set(n, end + 1);
      return reply(200, { offset: end + 1, done: false });
    }
    const mismatches = this.mismatches.get(n) ?? 0;
    if (mismatches > 0) {
      this.mismatches.set(n, mismatches - 1);
      this.offsets.set(n, 0);
      return reply(200, { offset: 0, done: false, mismatch: true });
    }
    this.offsets.set(n, total);
    this.done.add(n);
    return reply(200, { offset: total, done: true });
  }
}

const isPut = (n?: number) => (c: Call): boolean => c.method === 'PUT' && (n === undefined || c.path.endsWith(`/files/${n}`));

/** An answer that never comes until the request is aborted; fetch then rejects with the abort's reason (a timeout's, or the default AbortError). */
const stalled = (c: Call): Promise<Response> =>
  new Promise((_resolve, reject) => {
    c.signal?.addEventListener('abort', () => reject(c.signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError')));
  });

/** Every engine a test made, disposed after it so no watch (R269) polls on in the background. */
const engines: UploadEngine[] = [];

function engineOf(aim: FakeAim, storage: Storage = memoryStorage(), deps: Partial<EngineDeps> = {}): UploadEngine {
  const engine = new UploadEngine({ fetch: aim.fetch, storage, userAgent: WINDOWS_CHROME, ...deps });
  engines.push(engine);
  return engine;
}

function record(engine: UploadEngine): EngineState[] {
  const states: EngineState[] = [];
  engine.subscribe((s) => states.push(s));
  return states;
}

/** Lets real work (hashing, the fake's answers) run until `ready()`, a macrotask at a time; the timers stay faked. */
async function until(ready: () => boolean, tries = 10_000): Promise<void> {
  if (ready() || tries === 0) return;
  await new Promise<void>((resolve) => setImmediate(resolve));
  return until(ready, tries - 1);
}

/** Under fake timers: no request for `ms - 1` ms, then at `ms` the engine asks again. */
async function quietFor(aim: FakeAim, ms: number): Promise<void> {
  const before = aim.calls.length;
  await vi.advanceTimersByTimeAsync(ms - 1);
  expect(aim.calls).toHaveLength(before);
  await vi.advanceTimersByTimeAsync(1);
  expect(aim.calls.length).toBeGreaterThan(before);
}

/** A transfer's private steps a test wraps to land a Cancel right after an answer (R266). */
type Steps = Record<'receivingOffsets' | 'reconnect', (this: Transfer, attempt: number) => Promise<unknown>>;

afterEach(() => {
  for (const engine of engines.splice(0)) engine.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('UploadEngine: picking and the check', () => {
  it('hashes the picked files one at a time, then checks them with their relpaths and hashes', async () => {
    const aim = new FakeAim();
    const storage = memoryStorage();
    const engine = engineOf(aim, storage);
    const states = record(engine);
    const a = photo('a.jpg', 10, { relpath: 'DCIM/100MSDCF/a.jpg', lastModified: 1_700_000_000_000 });
    const b = photo('b.heic', 20, { lastModified: 1_700_000_001_000 });

    await engine.pick(picked([a, b]));

    expect(states.filter((s) => s.phase === 'hashing').map((s) => s.hashed)).toEqual([0, 1, 2]);
    expect(aim.log()).toEqual(['POST /api/uploads/check']);
    const { id } = browserIdentity(storage);
    expect(aim.calls[0]!.json).toEqual({
      card: { id, name: 'Windows · Chrome' },
      files: [
        { n: 0, relpath: 'DCIM/100MSDCF/a.jpg', size: 10, mtime: 1_700_000_000_000, xxh128: await hashFile(a) },
        { n: 1, relpath: 'b.heic', size: 20, mtime: 1_700_000_001_000, xxh128: await hashFile(b) },
      ],
    });
    expect(engine.state).toMatchObject({
      phase: 'checked',
      picked: 2,
      hashed: 2,
      bytesPicked: 30,
      bytesToSend: 30,
      check: { send: [0, 1], skipped: [], ignored: [], bytes_to_send: 30 },
      card: { id, name: 'Windows · Chrome', isNew: true },
    });
    expect(engine.state.message).toBeUndefined();
  });

  it('sends each picked file under the relpath it was given, not under one the File itself reports (a dropped folder)', async () => {
    const aim = new FakeAim();
    const engine = engineOf(aim);
    await engine.pick([
      { file: photo('a.jpg', 10), relpath: 'Trip/100CANON/a.jpg' },
      { file: photo('b.jpg', 20, { relpath: 'Other/b.jpg' }), relpath: 'Trip/b.jpg' },
    ]);
    const body = aim.calls[0]!.json as unknown as { files: Array<{ relpath: string }> };
    expect(body.files.map((f) => f.relpath)).toEqual(['Trip/100CANON/a.jpg', 'Trip/b.jpg']);
  });

  it('refuses more than 10,000 files with the cap message and sends nothing', async () => {
    const aim = new FakeAim();
    const engine = engineOf(aim);
    await engine.pick(picked(Array.from({ length: 10_001 }, (_, i) => new File([], `f${i}.jpg`))));
    expect(engine.state).toMatchObject({ phase: 'idle', picked: 0, message: 'Pick at most 10,000 files at a time' });
    expect(aim.calls).toEqual([]);
  });

  it('checks again with another card or an exporter override', async () => {
    const aim = new FakeAim();
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10)]));
    await engine.setExporters(['nas']);
    const other = { id: 'b'.repeat(32), name: 'iPhone · Safari', isNew: false };
    await engine.setCard(other);
    await engine.setExporters(undefined);

    const bodies = aim.calls.map((c) => c.json!);
    expect(bodies).toHaveLength(4);
    expect(bodies[0]).not.toHaveProperty('exporters');
    expect(bodies[1]).toMatchObject({ exporters: ['nas'] });
    expect(bodies[2]).toMatchObject({ card: { id: other.id, name: other.name }, exporters: ['nas'] });
    expect(bodies[3]).not.toHaveProperty('exporters');
    expect(engine.state).toMatchObject({ phase: 'checked', card: other });
  });

  it('keeps a card or exporter change made before anything is picked, without a request', async () => {
    const aim = new FakeAim();
    const engine = engineOf(aim);
    await engine.setExporters(['nas']);
    await engine.pick(picked([photo('a.jpg', 10)]));
    expect(aim.calls).toHaveLength(1);
    expect(aim.calls[0]!.json).toMatchObject({ exporters: ['nas'] });
  });

  it('leaves a file that cannot be read out of the manifest and says so', async () => {
    const aim = new FakeAim();
    const engine = engineOf(aim);
    const unreadable = photo('gone.jpg', 10);
    vi.spyOn(unreadable, 'slice').mockImplementation(
      () => ({ arrayBuffer: () => Promise.reject(new Error('NotReadableError')) }) as unknown as Blob,
    );
    await engine.pick(picked([unreadable, photo('b.jpg', 20)]));
    expect(aim.calls[0]!.json!.files.map((f) => f.n)).toEqual([1]);
    expect(engine.state).toMatchObject({ phase: 'checked', message: '1 file could not be read and will not be sent.' });
  });

  it('says why the check was refused', async () => {
    const aim = new FakeAim();
    aim.once.push({ when: () => true, answer: () => reply(503, { error: 'Import service restarting' }) });
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10)]));
    expect(engine.state).toMatchObject({ phase: 'idle', picked: 1, message: 'Import service restarting', checkRefused: true });
    expect(engine.state.check).toBeUndefined();
  });

  it('checks the same files again on retryCheck after a refused check (R296)', async () => {
    const aim = new FakeAim();
    aim.once.push({ when: () => true, answer: () => reply(503, { error: 'Import service restarting' }) });
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10)]));

    await engine.retryCheck();

    expect(aim.log()).toEqual(['POST /api/uploads/check', 'POST /api/uploads/check']);
    expect(aim.calls[1]!.json).toEqual(aim.calls[0]!.json);
    expect(engine.state).toMatchObject({ phase: 'checked', picked: 1, checkRefused: false, message: undefined });
  });

  it('keeps the refusal when the retried check is refused again', async () => {
    const aim = new FakeAim();
    const refused = { when: () => true, answer: () => reply(401, { error: 'Unauthorized' }) };
    aim.once.push(refused, { ...refused });
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10)]));

    await engine.retryCheck();

    expect(engine.state).toMatchObject({ phase: 'idle', picked: 1, message: SIGNED_OUT, checkRefused: true });
  });

  it('forgets a refused check on Cancel', async () => {
    const aim = new FakeAim();
    aim.once.push({ when: () => true, answer: () => reply(503, { error: 'Import service restarting' }) });
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10)]));

    await engine.cancel();

    expect(engine.state).toMatchObject({ phase: 'idle', picked: 0, checkRefused: false });
  });

  it('asks nothing on retryCheck unless a check was refused', async () => {
    const aim = new FakeAim();
    const engine = engineOf(aim);
    const unreadable = photo('gone.jpg', 10);
    vi.spyOn(unreadable, 'slice').mockImplementation(
      () => ({ arrayBuffer: () => Promise.reject(new Error('NotReadableError')) }) as unknown as Blob,
    );
    await engine.retryCheck(); // nothing picked
    await engine.pick(picked([unreadable])); // idle with a note: nothing could be read, so nothing to check
    await engine.retryCheck();
    await engine.pick(picked([photo('a.jpg', 10)]));
    await engine.retryCheck(); // checked already

    expect(engine.state).toMatchObject({ phase: 'checked', checkRefused: false });
    expect(aim.log()).toEqual(['POST /api/uploads/check']);
  });

  it('starts nothing before the check has answered files to send', async () => {
    const aim = new FakeAim();
    aim.send = [];
    const engine = engineOf(aim);
    await engine.start();
    await engine.pick(picked([photo('a.jpg', 10)]));
    await engine.start();
    expect(aim.log()).toEqual(['POST /api/uploads/check']);
    expect(engine.state.phase).toBe('checked');
  });
});

describe('UploadEngine: sending', () => {
  it('creates the job, polls while it is queued, sends 8 MiB chunks two files at a time, then finishes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const aim = new FakeAim();
    aim.queuedGets = 1;
    const storage = memoryStorage();
    const engine = engineOf(aim, storage);
    const small = photo('small.jpg', 5 * MiB);
    const big = photo('big.mov', 9 * MiB);
    await engine.pick(picked([small, big]));
    const states = record(engine);

    const started = engine.start();
    await until(() => engine.state.phase === 'queued' && aim.calls.length === 3);
    expect(aim.log()).toEqual(['POST /api/uploads/check', 'POST /api/uploads', OFFSETS]);
    expect(aim.calls[1]!.json).toEqual(aim.calls[0]!.json);
    expect(rememberedJob(storage)).toEqual({
      jobId: JOB,
      files: [
        [0, await hashFile(small), 5 * MiB],
        [1, await hashFile(big), 9 * MiB],
      ],
    });
    await vi.advanceTimersByTimeAsync(QUEUE_POLL_MS - 1);
    expect(aim.calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    await started;

    expect(PARALLEL_FILES).toBe(2);
    expect(CHUNK_BYTES).toBe(8 * MiB);
    expect(aim.ranges(0)).toEqual(['bytes 0-5242879/5242880']);
    expect(aim.ranges(1)).toEqual(['bytes 0-8388607/9437184', 'bytes 8388608-9437183/9437184']);
    // Both files go at once: the second file's first chunk leaves before the first file's answer is used.
    expect(aim.log().slice(3, 6)).toEqual([OFFSETS, put(0, '0-5242879/5242880'), put(1, '0-8388607/9437184')]);
    expect(aim.log().at(-1)).toBe(FINISH);
    expect(aim.calls.filter(isPut()).map((c) => c.contentType)).toEqual(Array(3).fill('application/octet-stream'));
    expect(aim.appended).toEqual(new Map([[0, 5 * MiB], [1, 9 * MiB]]));
    expect(engine.state).toMatchObject({ phase: 'done', jobId: JOB, filesDone: 2, bytesSent: 14 * MiB, bytesToSend: 14 * MiB });
    expect(new Set(states.map((s) => s.phase))).toEqual(new Set(['starting', 'queued', 'receiving', 'finishing', 'done']));
    expect(rememberedJob(storage)).toBeUndefined();
    const { id, cardId } = browserIdentity(storage);
    expect(cardId).toBe(id);
  });

  it('resyncs at once to the offset a 416 answers and never appends a byte twice', async () => {
    const aim = new FakeAim();
    // The worker already holds the first 8 MiB: an earlier chunk's answer never reached the page.
    aim.once.push({
      when: isPut(0),
      answer: () => {
        aim.offsets.set(0, CHUNK_BYTES);
        aim.appended.set(0, CHUNK_BYTES);
        return reply(416, { error: 'Range does not start at the received offset', offset: CHUNK_BYTES });
      },
    });
    const engine = engineOf(aim);
    await engine.pick(picked([photo('big.mov', 9 * MiB)]));
    const states = record(engine);
    await engine.start();

    expect(aim.log().slice(2)).toEqual([OFFSETS, put(0, '0-8388607/9437184'), put(0, '8388608-9437183/9437184'), FINISH]);
    expect(aim.appended.get(0)).toBe(9 * MiB);
    expect(states.some((s) => s.phase === 'paused')).toBe(false);
    expect(engine.state.phase).toBe('done');
  });

  it('pauses on a lost answer, then after RETRY_MS[0] asks for the offsets first and goes on from them', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const aim = new FakeAim();
    // The chunk lands, but its answer is lost on the way back.
    aim.once.push({
      when: isPut(0),
      answer: (c) => {
        aim.answer(c);
        return new TypeError('fetch failed');
      },
    });
    const engine = engineOf(aim);
    await engine.pick(picked([photo('big.mov', 9 * MiB)]));

    const started = engine.start();
    await until(() => engine.state.phase === 'paused');
    expect(engine.state).toMatchObject({ message: 'Reconnecting…', reconnecting: true });
    const before = aim.calls.length;
    await vi.advanceTimersByTimeAsync(RETRY_MS[0]! - 1);
    expect(aim.calls).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(1);
    await started;

    expect(aim.log().slice(before)).toEqual([OFFSETS, put(0, '8388608-9437183/9437184'), FINISH]);
    expect(aim.appended.get(0)).toBe(9 * MiB);
    expect(engine.state.phase).toBe('done');
    expect(engine.state.message).toBeUndefined();
    expect(engine.state.reconnecting).toBe(false);
  });

  it('waits longer each time the offsets cannot be read after a 5xx', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    expect(RETRY_MS).toEqual([1000, 2000, 4000, 8000, 16000, 30000]);
    const aim = new FakeAim();
    aim.once.push({ when: isPut(0), answer: () => reply(502, { error: 'Bad gateway' }) });
    aim.once.push({ when: (c) => c.method === 'GET' && aim.calls.length > 4, answer: () => new TypeError('fetch failed') });
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10)]));

    const started = engine.start();
    await until(() => engine.state.phase === 'paused');
    await vi.advanceTimersByTimeAsync(RETRY_MS[0]!);
    await until(() => aim.calls.length === 5);
    expect(aim.log().at(-1)).toBe(OFFSETS);
    await vi.advanceTimersByTimeAsync(RETRY_MS[1]! - 1);
    expect(aim.calls).toHaveLength(5);
    expect(engine.state).toMatchObject({ phase: 'paused', message: 'Reconnecting…' });
    await vi.advanceTimersByTimeAsync(1);
    await started;

    expect(aim.log().slice(5)).toEqual([OFFSETS, put(0, '0-9/10'), FINISH]);
    expect(engine.state.phase).toBe('done');
  });

  it('waits longer after each chunk that fails in a row, and starts over once a chunk lands', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const aim = new FakeAim();
    // The offsets answer every time; the chunk itself keeps answering 502 (a proxy timing out the body).
    const badGateway = { when: isPut(0), answer: () => reply(502, { error: 'Bad gateway' }) };
    aim.once.push(badGateway, { ...badGateway }, { ...badGateway });
    aim.once.push({ when: (c) => isPut(0)(c) && c.range === 'bytes 8388608-9437183/9437184', answer: () => reply(502, { error: 'Bad gateway' }) });
    const engine = engineOf(aim);
    await engine.pick(picked([photo('big.mov', 9 * MiB)]));

    const started = engine.start();
    await until(() => engine.state.phase === 'paused');
    await quietFor(aim, RETRY_MS[0]!);
    await quietFor(aim, RETRY_MS[1]!);
    await quietFor(aim, RETRY_MS[2]!); // the first chunk lands, the second fails: the wait starts over
    expect(engine.state).toMatchObject({ phase: 'paused', message: 'Reconnecting…' });
    await quietFor(aim, RETRY_MS[0]!);
    await started;

    expect(aim.ranges(0)).toEqual([
      ...Array(4).fill('bytes 0-8388607/9437184'),
      'bytes 8388608-9437183/9437184',
      'bytes 8388608-9437183/9437184',
    ]);
    expect(aim.log().filter((line) => line === OFFSETS)).toHaveLength(5);
    expect(engine.state.phase).toBe('done');
  });

  it('never goes back to receiving when Cancel lands right after the offsets answered (R266)', async () => {
    const aim = new FakeAim();
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10)]));
    const steps = Transfer.prototype as unknown as Steps;
    const askOffsets = steps.receivingOffsets;
    vi.spyOn(steps, 'receivingOffsets').mockImplementation(async function (this: Transfer, attempt) {
      const offsets = await askOffsets.call(this, attempt);
      await engine.cancel();
      return offsets;
    });
    const states = record(engine);

    await engine.start();

    expect(states.some((s) => s.phase === 'receiving')).toBe(false);
    expect(aim.calls.some(isPut())).toBe(false);
    expect(engine.state.phase).toBe('idle');
  });

  it('never goes back to receiving when Cancel lands right after a reconnect’s offsets answered (R266)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const aim = new FakeAim();
    aim.once.push({ when: isPut(0), answer: () => new TypeError('fetch failed') });
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10)]));
    const steps = Transfer.prototype as unknown as Steps;
    const reconnect = steps.reconnect;
    vi.spyOn(steps, 'reconnect').mockImplementation(async function (this: Transfer, attempt) {
      const offsets = await reconnect.call(this, attempt);
      await engine.cancel();
      return offsets;
    });
    const states = record(engine);

    const started = engine.start();
    await until(() => engine.state.phase === 'paused');
    await vi.advanceTimersByTimeAsync(RETRY_MS[0]!);
    await started;

    const sincePaused = states.slice(states.findIndex((s) => s.phase === 'paused'));
    expect(sincePaused.some((s) => s.phase === 'receiving')).toBe(false);
    expect(aim.calls.filter(isPut())).toHaveLength(1);
    expect(engine.state.phase).toBe('idle');
  });

  it('tries finish once more after RETRY_MS[0] when its answer is lost (R266)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const aim = new FakeAim();
    aim.once.push({ when: (c) => c.path.endsWith('/finish'), answer: () => new TypeError('fetch failed') });
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10)]));

    const started = engine.start();
    await until(() => aim.log().includes(FINISH));
    expect(engine.state.phase).toBe('finishing');
    await quietFor(aim, RETRY_MS[0]!);
    await started;

    expect(aim.log().filter((line) => line === FINISH)).toHaveLength(2);
    expect(engine.state.phase).toBe('done');
  });

  it('gives up on finish after a second 5xx and ends done all the same (R266)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const aim = new FakeAim();
    const unavailable = { when: (c: Call) => c.path.endsWith('/finish'), answer: () => reply(503, { error: 'Import service restarting' }) };
    aim.once.push(unavailable, { ...unavailable });
    const storage = memoryStorage();
    const engine = engineOf(aim, storage);
    await engine.pick(picked([photo('a.jpg', 10)]));

    const started = engine.start();
    await until(() => aim.log().includes(FINISH));
    await vi.advanceTimersByTimeAsync(60_000);
    await started;

    expect(aim.log().filter((line) => line === FINISH)).toHaveLength(2);
    expect(engine.state.phase).toBe('done');
    expect(rememberedJob(storage)).toBeUndefined();
  });

  it('resends a file whose hash did not match once', async () => {
    const aim = new FakeAim();
    aim.mismatches.set(0, 1);
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 5 * MiB)]));
    await engine.start();
    expect(aim.ranges(0)).toEqual(['bytes 0-5242879/5242880', 'bytes 0-5242879/5242880']);
    expect(engine.state).toMatchObject({ phase: 'done', filesDone: 1 });
    expect(engine.state.message).toBeUndefined();
  });

  it('skips a file whose hash did not match twice, counts it in the message and still finishes', async () => {
    const aim = new FakeAim();
    aim.mismatches.set(0, 2);
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10), photo('b.jpg', 20)]));
    await engine.start();
    expect(aim.ranges(0)).toEqual(['bytes 0-9/10', 'bytes 0-9/10']);
    expect(aim.ranges(1)).toEqual(['bytes 0-19/20']);
    expect(aim.log().at(-1)).toBe(FINISH);
    expect(engine.state).toMatchObject({
      phase: 'done',
      filesDone: 1,
      message: '1 file could not be sent; the import goes on without it.',
    });
  });

  it('resends once from an offset a 416 repeats, then skips that file and goes on (R259)', async () => {
    const aim = new FakeAim();
    // The worker refuses a total that differs from the manifest's size with 416 and the unchanged offset.
    const refused = { when: isPut(0), answer: () => reply(416, { error: 'Content-Range total does not match', offset: 0 }) };
    aim.once.push(refused, { ...refused });
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10), photo('b.jpg', 20)]));
    await engine.start();
    expect(aim.ranges(0)).toEqual(['bytes 0-9/10', 'bytes 0-9/10']);
    expect(aim.ranges(1)).toEqual(['bytes 0-19/20']);
    expect(aim.log().at(-1)).toBe(FINISH);
    expect(engine.state).toMatchObject({
      phase: 'done',
      filesDone: 1,
      message: '1 file could not be sent; the import goes on without it.',
    });
  });

  it('sends no chunk for an empty file, counts it as sent and still finishes', async () => {
    const aim = new FakeAim();
    const engine = engineOf(aim);
    await engine.pick(picked([new File([], 'empty.jpg'), photo('b.jpg', 20)]));
    await engine.start();
    expect(aim.calls.filter(isPut(0))).toEqual([]);
    expect(aim.log().slice(2)).toEqual([OFFSETS, put(1, '0-19/20'), FINISH]);
    expect(engine.state).toMatchObject({ phase: 'done', filesDone: 2 });
  });

  it('pauses with the signed-out message on a 401 and sends nothing more', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const aim = new FakeAim();
    aim.once.push({ when: isPut(0), answer: () => reply(401, { error: 'Unauthorized' }) });
    const storage = memoryStorage();
    const engine = engineOf(aim, storage);
    await engine.pick(picked([photo('small.jpg', 5 * MiB), photo('big.mov', 9 * MiB)]));
    let callsWhenSignedOut = 0;
    engine.subscribe((s) => {
      if (s.message === SIGNED_OUT && callsWhenSignedOut === 0) callsWhenSignedOut = aim.calls.length;
    });
    await engine.start();
    await vi.advanceTimersByTimeAsync(60_000);

    // The other file's chunk in flight may still land; once the 401 is known nothing more is sent.
    expect(aim.log().slice(2, 4)).toEqual([OFFSETS, put(0, '0-5242879/5242880')]);
    expect(callsWhenSignedOut).toBeGreaterThan(3);
    expect(aim.calls).toHaveLength(callsWhenSignedOut);
    expect(aim.log()).not.toContain(FINISH);
    expect(aim.log().filter((line) => line === OFFSETS)).toHaveLength(1);
    expect(engine.state).toMatchObject({ phase: 'paused', jobId: JOB, message: SIGNED_OUT });
    expect(rememberedJob(storage)?.jobId).toBe(JOB);
  });

  it.each([
    ['a chunk', isPut(0), 0],
    ['the finish', (c: Call): boolean => c.method === 'POST' && c.path === `/api/uploads/${JOB}/finish`, 1],
  ])('pauses signed out when %s meets a 403 (a CSRF token of an older session) and keeps the job', async (_where, when, finishes) => {
    const aim = new FakeAim();
    aim.once.push({ when, answer: () => reply(403, { error: 'CSRF token mismatch' }) });
    const storage = memoryStorage();
    const engine = engineOf(aim, storage);
    await engine.pick(picked([photo('a.jpg', 10)]));

    await engine.start();

    expect(engine.state).toMatchObject({ phase: 'paused', jobId: JOB, message: SIGNED_OUT });
    expect(rememberedJob(storage)?.jobId).toBe(JOB);
    expect(aim.ranges(0)).toEqual(['bytes 0-9/10']);
    expect(aim.log().filter((line) => line === FINISH)).toHaveLength(finishes);
  });

  it('says the page is signed out when the create meets a 403', async () => {
    const aim = new FakeAim();
    aim.once.push({ when: (c) => c.path === '/api/uploads', answer: () => reply(403, { error: 'CSRF token mismatch' }) });
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10)]));

    await engine.start();

    expect(engine.state).toMatchObject({ phase: 'checked', message: SIGNED_OUT });
    expect(engine.state.jobId).toBeUndefined();
  });

  it('fails with the restarted message on a 404 and does not retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const aim = new FakeAim();
    aim.once.push({ when: isPut(0), answer: () => reply(404, { error: 'Not found' }) });
    const storage = memoryStorage();
    const engine = engineOf(aim, storage);
    await engine.pick(picked([photo('a.jpg', 10)]));
    await engine.start();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(aim.log().slice(2)).toEqual([OFFSETS, put(0, '0-9/10')]);
    expect(engine.state).toMatchObject({ phase: 'failed', message: RESTARTED });
    expect(rememberedJob(storage)).toBeUndefined();
  });

  it("fails with the 409's message when the offsets show the job has ended (R260)", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const aim = new FakeAim();
    aim.once.push({
      when: isPut(0),
      answer: () => {
        aim.ended = 'partial'; // "Go on without the rest" was pressed on the device row
        return reply(409, { error: 'Upload is not receiving' });
      },
    });
    const storage = memoryStorage();
    const engine = engineOf(aim, storage);
    await engine.pick(picked([photo('a.jpg', 10)]));

    const started = engine.start();
    await until(() => aim.calls.some(isPut(0)));
    await vi.advanceTimersByTimeAsync(RETRY_MS[0]!);
    await started;

    expect(aim.log().slice(2)).toEqual([OFFSETS, put(0, '0-9/10'), OFFSETS]);
    expect(engine.state).toMatchObject({ phase: 'failed', message: 'Upload is not receiving' });
    expect(rememberedJob(storage)).toBeUndefined();
  });

  it('counts a file as sent when its last chunk’s retry meets "already arriving" and the worker then finishes it (R260)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const aim = new FakeAim();
    // The last chunk's answer is lost while the worker still writes it: the offsets show nothing yet.
    aim.once.push({ when: isPut(0), answer: () => new TypeError('fetch failed') });
    // The retry meets the first copy, now written and being hashed: every byte there, not done.
    aim.once.push({
      when: isPut(0),
      answer: () => {
        aim.offsets.set(0, 10);
        return reply(409, { error: 'A chunk of a.jpg is already arriving' });
      },
    });
    // The worker finishes hashing after the next look.
    aim.once.push({
      when: (c) => c.method === 'GET' && aim.ranges(0).length === 2,
      answer: (c) => {
        const answer = aim.answer(c);
        aim.done.add(0);
        return answer;
      },
    });
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10)]));

    const started = engine.start();
    await until(() => engine.state.phase === 'paused');
    await vi.advanceTimersByTimeAsync(RETRY_MS[0]!); // the reconnect, then the 409
    await vi.advanceTimersByTimeAsync(RETRY_MS[0]!); // the row: all there, being hashed
    await vi.advanceTimersByTimeAsync(RETRY_MS[0]!); // the row: done
    await started;

    expect(aim.ranges(0)).toEqual(['bytes 0-9/10', 'bytes 0-9/10']);
    expect(aim.log().slice(4)).toEqual([OFFSETS, put(0, '0-9/10'), OFFSETS, OFFSETS, FINISH]);
    expect(engine.state).toMatchObject({ phase: 'done', filesDone: 1 });
    expect(engine.state.message).toBeUndefined();
  });

  it('skips a file whose row says it failed, counts it and goes on (R260)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const aim = new FakeAim();
    aim.once.push({
      when: isPut(0),
      answer: () => {
        aim.errors.set(0, 'checksum mismatch');
        return reply(409, { error: 'a.jpg failed: checksum mismatch' });
      },
    });
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10), photo('b.jpg', 20)]));

    const started = engine.start();
    await until(() => aim.calls.some(isPut(1)));
    await vi.advanceTimersByTimeAsync(RETRY_MS[0]!);
    await started;

    expect(aim.ranges(0)).toEqual(['bytes 0-9/10']);
    expect(aim.ranges(1)).toEqual(['bytes 0-19/20']);
    expect(aim.log().at(-1)).toBe(FINISH);
    expect(engine.state).toMatchObject({
      phase: 'done',
      filesDone: 1,
      message: '1 file could not be sent; the import goes on without it.',
    });
  });

  it('sends nothing while a resync finds the job scanning, until a later poll says receiving (R263)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const aim = new FakeAim();
    aim.once.push({
      when: isPut(0),
      answer: () => {
        aim.scanningGets = 1;
        return reply(409, { error: 'Upload is not receiving', queued: false });
      },
    });
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10)]));

    const started = engine.start();
    await until(() => aim.calls.some(isPut(0)));
    await vi.advanceTimersByTimeAsync(RETRY_MS[0]!); // the row: the job is still scanning
    await until(() => engine.state.phase === 'queued');
    const before = aim.calls.length;
    expect(aim.log().at(-1)).toBe(OFFSETS);
    await vi.advanceTimersByTimeAsync(QUEUE_POLL_MS - 1);
    expect(aim.calls).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(1);
    await started;

    expect(aim.log().slice(before)).toEqual([OFFSETS, put(0, '0-9/10'), FINISH]);
    expect(engine.state.phase).toBe('done');
  });

  it('goes by the rows when a resync finds the job past receiving: a failed row is skipped, not sent (R263)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const aim = new FakeAim();
    // "Go on without the rest" was pressed while this chunk's answer was lost.
    aim.once.push({
      when: isPut(0),
      answer: () => {
        aim.movedOn = true;
        aim.errors.set(0, 'not received');
        return new TypeError('fetch failed');
      },
    });
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10)]));

    const started = engine.start();
    await until(() => engine.state.phase === 'paused');
    await vi.advanceTimersByTimeAsync(RETRY_MS[0]!);
    await started;

    expect(aim.ranges(0)).toEqual(['bytes 0-9/10']);
    expect(aim.log().slice(4)).toEqual([OFFSETS, FINISH]);
    expect(engine.state).toMatchObject({ phase: 'done', message: '1 file could not be sent; the import goes on without it.' });
  });

  it('sends no other file once a 409’s rows show every file not received ("Go on without the rest")', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const aim = new FakeAim();
    const notReceiving = (): Response => reply(409, { error: 'Upload is not receiving' });
    // Another browser pressed "Go on without the rest": the job moved on without every file not there yet.
    aim.once.push({
      when: isPut(0),
      answer: () => {
        aim.movedOn = true;
        for (const n of [0, 1, 2]) aim.errors.set(n, 'not received');
        return notReceiving();
      },
    });
    aim.once.push({ when: isPut(1), answer: notReceiving }, { when: isPut(2), answer: notReceiving });
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10), photo('b.jpg', 20), photo('c.jpg', 30)]));

    const started = engine.start();
    await until(() => aim.calls.some(isPut(1)));
    await vi.advanceTimersByTimeAsync(10 * RETRY_MS[0]!);
    await started;

    expect(aim.calls.filter(isPut(2))).toEqual([]);
    expect(aim.log().slice(2)).toEqual([OFFSETS, put(0, '0-9/10'), put(1, '0-19/20'), OFFSETS, OFFSETS, FINISH]);
    expect(engine.state).toMatchObject({ phase: 'done', message: '3 files could not be sent; the import goes on without them.' });
  });

  it('abandons a chunk that gets no answer in time and asks for the offsets, as for a lost answer (SW-B-12)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const aim = new FakeAim();
    // The connection goes quiet: the chunk is never answered (and, being quiet, never failed by the browser either).
    aim.once.push({ when: isPut(0), answer: stalled });
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10)]));

    const started = engine.start();
    await until(() => aim.calls.some((c) => c.method === 'PUT'));
    await vi.advanceTimersByTimeAsync(chunkTimeoutMs(10, 10) - 1);
    expect(engine.state.phase).toBe('receiving');
    await vi.advanceTimersByTimeAsync(1);
    await until(() => engine.state.phase === 'paused');
    expect(engine.state).toMatchObject({ message: 'Reconnecting…', reconnecting: true });
    await quietFor(aim, RETRY_MS[0]!);
    await started;

    expect(aim.ranges(0)).toEqual(['bytes 0-9/10', 'bytes 0-9/10']);
    expect(aim.log().filter((line) => line === OFFSETS)).toHaveLength(2);
    expect(engine.state.phase).toBe('done');
  });

  describe('a 409 "already arriving" after a chunk timed out (R907)', () => {
    const arriving = { when: isPut(0), answer: () => reply(409, { error: 'A chunk of a.jpg is already arriving' }) };

    /** A 10-byte file whose first chunk stalls and times out, then meets `conflicts` 409s; `clock.t` is the engine's own clock. */
    async function afterTimeout(conflicts: number, laterClock: number): Promise<{ aim: FakeAim; engine: UploadEngine }> {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const aim = new FakeAim();
      const clock = { t: 0 };
      aim.once.push({ when: isPut(0), answer: stalled });
      for (let i = 0; i < conflicts; i++) aim.once.push({ ...arriving });
      const engine = engineOf(aim, memoryStorage(), { now: () => clock.t });
      await engine.pick(picked([photo('a.jpg', 10)]));
      const started = engine.start();
      await until(() => aim.calls.some((c) => c.method === 'PUT'));
      await vi.advanceTimersByTimeAsync(chunkTimeoutMs(10, 10));
      clock.t = laterClock; // the engine's own clock, read when a 409 comes
      await vi.advanceTimersByTimeAsync(120_000);
      await started;
      return { aim, engine };
    }

    it('waits and asks for the offsets again instead of counting them, while the worker may still hold the old request', async () => {
      const { aim, engine } = await afterTimeout(6, 1000);

      // Six 409s are more than the five that skip a file, but they came inside twice the chunk's window.
      expect(aim.ranges(0)).toHaveLength(8);
      expect(engine.state).toMatchObject({ phase: 'done', filesDone: 1 });
      expect(engine.state.message).toBeUndefined();
    });

    it('counts them again once the chunk’s window has passed twice, and skips the file after five', async () => {
      const { aim, engine } = await afterTimeout(6, 2 * chunkTimeoutMs(10, 10) + 1);

      expect(aim.ranges(0)).toHaveLength(6); // the stalled one and five 409s
      expect(engine.state).toMatchObject({ phase: 'done', filesDone: 0, message: '1 file could not be sent; the import goes on without it.' });
    });
  });

  it('forgets the window of a timed-out chunk once a chunk of that file is accepted: a later 409 counts again (R907)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const aim = new FakeAim();
    const clock = { t: 0 }; // the engine's clock never moves: the window of the first timeout would hold for ever
    aim.once.push({ when: isPut(0), answer: stalled });
    const second = (c: Call): boolean => isPut(0)(c) && c.range === 'bytes 8388608-9437183/9437184';
    for (let i = 0; i < 6; i++) aim.once.push({ when: second, answer: () => reply(409, { error: 'A chunk of big.mov is already arriving' }) });
    const engine = engineOf(aim, memoryStorage(), { now: () => clock.t });
    await engine.pick(picked([photo('big.mov', 9 * MiB)]));

    const started = engine.start();
    await until(() => aim.calls.some((c) => c.method === 'PUT'));
    await vi.advanceTimersByTimeAsync(chunkTimeoutMs(CHUNK_BYTES));
    await vi.advanceTimersByTimeAsync(120_000);
    await started;

    // The first chunk was sent again and accepted, so the window is gone: the second chunk's 409s are counted, five skip the file.
    expect(aim.ranges(0)).toEqual([
      ...Array(2).fill('bytes 0-8388607/9437184'),
      ...Array(5).fill('bytes 8388608-9437183/9437184'),
    ]);
    expect(engine.state).toMatchObject({ phase: 'done', message: '1 file could not be sent; the import goes on without it.' });
  });

  it('skips a file that can no longer be read after the pick instead of reconnecting for ever (SW-B-12)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const aim = new FakeAim();
    const gone = photo('gone.jpg', 10);
    const readable = photo('kept.jpg', 10);
    const engine = engineOf(aim);
    await engine.pick(picked([gone, readable]));

    // The file is removed or locked after the pick: its bytes cannot be read, and the browser's fetch fails like a lost connection.
    const unreadable = new Blob(['x']);
    Object.defineProperty(unreadable, 'arrayBuffer', { value: () => Promise.reject(new DOMException('The file could not be read.', 'NotReadableError')) });
    Object.defineProperty(gone, 'slice', { value: () => unreadable });
    aim.once.push({ when: isPut(0), answer: () => new TypeError('Failed to fetch') });

    await engine.start();

    expect(aim.ranges(0)).toHaveLength(1);
    expect(aim.ranges(1)).toEqual(['bytes 0-9/10']);
    expect(aim.log().filter((line) => line === OFFSETS)).toHaveLength(1);
    expect(engine.state).toMatchObject({ phase: 'done', filesDone: 1, message: '1 file could not be sent; the import goes on without it.' });
    expect(engine.state.reconnecting).toBe(false);
  });

  it('counts a file’s lost answers on their own: another file’s chunk landing meanwhile does not start its wait over (SW-B-12)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const aim = new FakeAim();
    // File 0 (two chunks) meets a 502 on its first chunk twice; file 1's chunk is answered only after the first failure.
    const badGateway = { when: (c: Call) => isPut(0)(c) && c.range === 'bytes 0-8388607/9437184', answer: () => reply(502, { error: 'Bad gateway' }) };
    aim.once.push(badGateway, { ...badGateway });
    let land = (): void => {};
    aim.once.push({
      when: isPut(1),
      answer: (c) =>
        new Promise<Response>((resolve) => {
          land = () => resolve(aim.answer(c));
        }),
    });
    const engine = engineOf(aim);
    await engine.pick(picked([photo('big.mov', 9 * MiB), photo('small.jpg', 10)]));

    const started = engine.start();
    await until(() => engine.state.phase === 'paused');
    land();
    await quietFor(aim, RETRY_MS[0]!);
    // Its second failure in a row waits RETRY_MS[1], though file 1 was accepted since the first.
    await until(() => engine.state.phase === 'paused' && aim.ranges(0).length === 2);
    await quietFor(aim, RETRY_MS[1]!);
    await started;

    expect(aim.ranges(0)).toEqual(['bytes 0-8388607/9437184', 'bytes 0-8388607/9437184', 'bytes 0-8388607/9437184', 'bytes 8388608-9437183/9437184']);
    expect(aim.ranges(1)).toEqual(['bytes 0-9/10']);
    expect(engine.state.phase).toBe('done');
  });

  it('lets two files that both lose a chunk share one wait and one look at the offsets (SW-B-12)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const aim = new FakeAim();
    aim.once.push({ when: isPut(0), answer: () => new TypeError('fetch failed') }, { when: isPut(1), answer: () => new TypeError('fetch failed') });
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10), photo('b.jpg', 10)]));

    const started = engine.start();
    await until(() => engine.state.phase === 'paused');
    await quietFor(aim, RETRY_MS[0]!);
    await started;

    expect(aim.log().filter((line) => line === OFFSETS)).toHaveLength(2); // the first, then one for both
    expect(aim.ranges(0)).toHaveLength(2);
    expect(aim.ranges(1)).toHaveLength(2);
    expect(engine.state).toMatchObject({ phase: 'done', filesDone: 2 });
  });

  it.each([
    ['404', 404],
    ['409', 409],
  ])('ends done when the finish meets a %s: the job left receiving by itself', async (_status, status) => {
    const aim = new FakeAim();
    aim.once.push({ when: (c) => c.path.endsWith('/finish'), answer: () => reply(status, { error: 'Not receiving' }) });
    const storage = memoryStorage();
    const engine = engineOf(aim, storage);
    await engine.pick(picked([photo('a.jpg', 10)]));

    await engine.start();

    expect(aim.log().filter((line) => line === FINISH)).toHaveLength(1);
    expect(engine.state.phase).toBe('done');
    expect(rememberedJob(storage)).toBeUndefined();
  });

  it('pauses signed out and keeps the job when the finish meets a 401, trying nothing again', async () => {
    const aim = new FakeAim();
    aim.once.push({ when: (c) => c.path.endsWith('/finish'), answer: () => reply(401, { error: 'Unauthorized' }) });
    const storage = memoryStorage();
    const engine = engineOf(aim, storage);
    await engine.pick(picked([photo('a.jpg', 10)]));

    await engine.start();

    expect(aim.log().filter((line) => line === FINISH)).toHaveLength(1);
    expect(engine.state).toMatchObject({ phase: 'paused', jobId: JOB, message: SIGNED_OUT });
    expect(rememberedJob(storage)?.jobId).toBe(JOB);
  });

  it('skips a file whose chunk meets five 409s in a row (R260)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const aim = new FakeAim();
    for (let i = 0; i < 5; i++) {
      aim.once.push({ when: isPut(0), answer: () => reply(409, { error: 'A chunk of a.jpg is already arriving' }) });
    }
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10)]));

    const started = engine.start();
    await until(() => aim.calls.some(isPut(0)));
    await vi.advanceTimersByTimeAsync(4 * RETRY_MS[0]!);
    await started;

    expect(aim.ranges(0)).toEqual(Array(5).fill('bytes 0-9/10'));
    expect(aim.log().at(-1)).toBe(FINISH);
    expect(engine.state).toMatchObject({ phase: 'done', message: '1 file could not be sent; the import goes on without it.' });
  });

  // The flag decides, never the words: another text with the flag polls (SW-B-14); the same words without it do not (see R260 above).
  it.each(['Upload is not receiving', 'Wait your turn'])('goes back to polling on a 409 queued (%s), then carries on', async (error) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const aim = new FakeAim();
    aim.once.push({
      when: isPut(0),
      answer: () => {
        aim.queuedGets = 1;
        return reply(409, { error, queued: true });
      },
    });
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10)]));

    const started = engine.start();
    await until(() => engine.state.phase === 'queued' && aim.calls.length === 5);
    expect(aim.log().slice(2)).toEqual([OFFSETS, put(0, '0-9/10'), OFFSETS]);
    await vi.advanceTimersByTimeAsync(QUEUE_POLL_MS);
    await started;

    expect(aim.log().slice(5)).toEqual([OFFSETS, put(0, '0-9/10'), FINISH]);
    expect(engine.state.phase).toBe('done');
  });

  it.each([
    ['done', (): void => undefined],
    [
      'failed',
      (aim: FakeAim): void => {
        aim.once.push({ when: isPut(0), answer: () => reply(404, { error: 'Not found' }) });
      },
    ],
  ])('lets an upload that ended %s go before a re-check, so no checked state names its job', async (phase, arrange) => {
    const aim = new FakeAim();
    arrange(aim);
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10)]));
    await engine.start();
    expect(engine.state).toMatchObject({ phase, jobId: JOB });
    const states = record(engine);

    await engine.setCard({ id: 'b'.repeat(32), name: 'Kitchen iPad', isNew: false });

    expect(states[0]).toMatchObject({ phase, card: { name: 'Kitchen iPad' } });
    expect(states.every((s) => s.jobId === undefined)).toBe(true);
    expect(engine.state).toMatchObject({ phase: 'checked', card: { name: 'Kitchen iPad' } });
    expect(engine.state.message).toBeUndefined();
    expect(aim.log().at(-1)).toBe('POST /api/uploads/check');
  });

  it('starts a re-checked ended upload from zero: while queued the status line never shows the last upload’s counts', async () => {
    const aim = new FakeAim();
    aim.clock = { t: 0 };
    const clock = aim.clock;
    const engine = engineOf(aim, memoryStorage(), { now: () => clock.t });
    await engine.pick(picked([photo('a.jpg', 5 * MiB)]));
    await engine.start();
    expect(engine.state).toMatchObject({ phase: 'done', filesDone: 1, bytesSent: 5 * MiB });

    await engine.setCard({ id: 'b'.repeat(32), name: 'Kitchen iPad', isNew: false });
    expect(engine.state).toMatchObject({ phase: 'checked', filesDone: 0, bytesSent: 0, rateBps: 0 });
    const states = record(engine);
    await engine.start();

    expect(states.find((s) => s.phase === 'queued')).toMatchObject({ filesDone: 0, bytesSent: 0, rateBps: 0 });
    expect(engine.state.phase).toBe('done');
  });

  it('says so when the create is refused, and Start can be pressed again', async () => {
    const aim = new FakeAim();
    aim.once.push({
      when: (c) => c.path === '/api/uploads',
      answer: () => reply(409, { error: 'An upload from this device is already running' }),
    });
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10)]));
    await engine.start();
    expect(engine.state).toMatchObject({ phase: 'checked', message: 'An upload from this device is already running' });
    expect(engine.state.jobId).toBeUndefined();

    await engine.start();
    expect(engine.state.phase).toBe('done');
  });

  it('reports the send rate from its clock', async () => {
    const aim = new FakeAim();
    aim.clock = { t: 0 };
    const clock = aim.clock;
    const engine = engineOf(aim, memoryStorage(), { now: () => clock.t });
    await engine.pick(picked([photo('a.jpg', 5 * MiB)]));
    const states = record(engine);
    await engine.start();
    // One 5 MiB chunk answered a second after the job began receiving.
    expect(states.filter((s) => s.phase === 'receiving').map((s) => s.rateBps)).toContain(5 * MiB);
  });
});

describe('UploadEngine: cancel', () => {
  it("posts the job's cancel, stops sending and forgets the job", async () => {
    const aim = new FakeAim();
    aim.once.push({ when: isPut(0), answer: stalled });
    const storage = memoryStorage();
    const engine = engineOf(aim, storage);
    await engine.pick(picked([photo('a.jpg', 10)]));
    const started = engine.start();
    await until(() => aim.calls.some(isPut(0)));

    await engine.cancel();
    await started;

    expect(aim.log().slice(3)).toEqual([put(0, '0-9/10'), `POST /api/jobs/${JOB}/cancel`]);
    expect(engine.state).toMatchObject({ phase: 'idle', picked: 0, bytesSent: 0 });
    expect(engine.state.jobId).toBeUndefined();
    expect(rememberedJob(storage)).toBeUndefined();
  });

  it('drops the picked files without a request when no job exists', async () => {
    const aim = new FakeAim();
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10)]));
    await engine.cancel();
    expect(aim.log()).toEqual(['POST /api/uploads/check']);
    expect(engine.state).toMatchObject({ phase: 'idle', picked: 0 });
    expect(engine.state.check).toBeUndefined();
  });

  it('cancels the job a create answers after Cancel was pressed', async () => {
    const aim = new FakeAim();
    let answerCreate: (() => void) | undefined;
    aim.once.push({
      when: (c) => c.path === '/api/uploads',
      answer: (c) =>
        new Promise<Response>((resolve) => {
          answerCreate = () => resolve(aim.answer(c));
        }),
    });
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10)]));
    const started = engine.start();
    await until(() => answerCreate !== undefined);
    await engine.cancel();
    answerCreate!();
    await started;

    expect(aim.log().slice(1)).toEqual(['POST /api/uploads', `POST /api/jobs/${JOB}/cancel`]);
    expect(engine.state.phase).toBe('idle');
  });
});

describe('UploadEngine: resuming after a reload (R250)', () => {
  it('finds the remembered job paused, then sends only what has not arrived', async () => {
    const small = photo('small.jpg', 5 * MiB);
    const big = photo('big.mov', 9 * MiB);
    const sameSize = photo('other.mov', 9 * MiB, { seed: 99 });
    const storage = memoryStorage();
    const files: Array<[number, string, number]> = [
      [0, await hashFile(small), 5 * MiB],
      [1, await hashFile(big), 9 * MiB],
    ];
    rememberJob({ jobId: JOB, files }, storage);
    const aim = new FakeAim();
    aim.sizes.set(0, 5 * MiB).set(1, 9 * MiB);
    aim.offsets.set(0, 5 * MiB).set(1, CHUNK_BYTES);
    aim.done.add(0);

    const engine = engineOf(aim, storage);
    expect(aim.calls).toEqual([]); // nothing is asked before restore(): the provider calls it once mounted
    await Promise.all([engine.restore(), engine.restore()]);
    expect(aim.log()).toEqual([OFFSETS]);
    expect(engine.state).toMatchObject({
      phase: 'paused',
      jobId: JOB,
      picked: 0,
      filesDone: 1,
      bytesSent: 5 * MiB + CHUNK_BYTES,
      bytesToSend: 14 * MiB,
      check: { send: [0, 1] },
    });

    await engine.resume(JOB, picked([sameSize, photo('note.txt', 3), big, small]));

    expect(aim.log().slice(1)).toEqual([OFFSETS, put(1, '8388608-9437183/9437184'), FINISH]);
    expect(engine.state).toMatchObject({ phase: 'done', picked: 4, hashed: 4, filesDone: 2 });
    expect(rememberedJob(storage)).toBeUndefined();
  });

  it('goes back to idle when the card changes after a resumed upload failed: it has no manifest to check again', async () => {
    const a = photo('a.jpg', 10);
    const storage = memoryStorage();
    rememberJob({ jobId: JOB, files: [[0, await hashFile(a), 10]] }, storage);
    const aim = new FakeAim();
    aim.sizes.set(0, 10);
    aim.once.push({ when: isPut(0), answer: () => reply(404, { error: 'Not found' }) });
    const engine = engineOf(aim, storage);
    await engine.restore();
    await engine.resume(JOB, picked([a]));
    expect(engine.state).toMatchObject({ phase: 'failed', jobId: JOB, message: RESTARTED });
    const states = record(engine);

    await engine.setCard({ id: 'b'.repeat(32), name: 'Kitchen iPad', isNew: false });

    expect(engine.state).toMatchObject({ phase: 'idle', picked: 0, filesDone: 0, bytesSent: 0, card: { name: 'Kitchen iPad' } });
    expect(engine.state.jobId).toBeUndefined();
    expect(states.every((s) => s.jobId === undefined)).toBe(true);
    expect(aim.log()).not.toContain('POST /api/uploads/check');
  });

  it('stays paused and says so when none of the re-picked files is in the upload', async () => {
    const storage = memoryStorage();
    rememberJob({ jobId: JOB, files: [[0, 'a'.repeat(32), 10]] }, storage);
    const aim = new FakeAim();
    aim.sizes.set(0, 10);
    const engine = engineOf(aim, storage);
    await engine.restore();

    await engine.resume(JOB, picked([photo('a.jpg', 10)]));

    expect(aim.log()).toEqual([OFFSETS]);
    expect(engine.state).toMatchObject({
      phase: 'paused',
      jobId: JOB,
      picked: 0,
      message: 'None of these files are in the paused upload; pick the same photos again.',
    });
  });

  it.each([
    ['moved on past receiving ("Go on without the rest")', (aim: FakeAim) => {
      aim.movedOn = true;
    }],
    ['is gone', (aim: FakeAim) => {
      aim.once.push({ when: () => true, answer: () => reply(404, { error: 'Not found' }) });
    }],
  ])('goes back to idle, the job forgotten, when a waiting job %s before the re-pick (R269)', async (_case, end) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const storage = memoryStorage();
    rememberJob({ jobId: JOB, files: [[0, 'a'.repeat(32), 10]] }, storage);
    const aim = new FakeAim();
    aim.sizes.set(0, 10);
    const engine = engineOf(aim, storage);
    await engine.restore();
    expect(engine.state).toMatchObject({ phase: 'paused', jobId: JOB, picked: 0 });

    await quietFor(aim, QUEUE_POLL_MS); // still receiving: the prompt stays
    expect(engine.state.phase).toBe('paused');
    end(aim);
    await quietFor(aim, QUEUE_POLL_MS);

    expect(engine.state.phase).toBe('idle');
    expect(engine.state.jobId).toBeUndefined();
    expect(rememberedJob(storage)).toBeUndefined();
    const calls = aim.calls.length;
    await vi.advanceTimersByTimeAsync(10 * QUEUE_POLL_MS);
    expect(aim.calls).toHaveLength(calls);
    expect(aim.log().every((line) => line === OFFSETS)).toBe(true);
  });

  it.each([
    ['Cancel', (engine: UploadEngine) => engine.cancel()],
    ['a teardown', (engine: UploadEngine) => {
      engine.dispose();
      return Promise.resolve();
    }],
  ])('stops watching a waiting job on %s (R269)', async (_case, stop) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const storage = memoryStorage();
    rememberJob({ jobId: JOB, files: [[0, 'a'.repeat(32), 10]] }, storage);
    const aim = new FakeAim();
    aim.sizes.set(0, 10);
    const engine = engineOf(aim, storage);
    await engine.restore();
    await quietFor(aim, QUEUE_POLL_MS);

    await stop(engine);
    const calls = aim.calls.length;
    await vi.advanceTimersByTimeAsync(10 * QUEUE_POLL_MS);

    expect(aim.calls).toHaveLength(calls);
    expect(aim.log().filter((line) => line === OFFSETS)).toHaveLength(2);
  });

  it('says the page is signed out and stops watching when the waiting job answers 401 (R269)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const storage = memoryStorage();
    rememberJob({ jobId: JOB, files: [[0, 'a'.repeat(32), 10]] }, storage);
    const aim = new FakeAim();
    aim.sizes.set(0, 10);
    const engine = engineOf(aim, storage);
    await engine.restore();
    aim.once.push({ when: () => true, answer: () => reply(401, { error: 'Unauthorized' }) });

    await quietFor(aim, QUEUE_POLL_MS);

    expect(engine.state).toMatchObject({ phase: 'paused', jobId: JOB, picked: 0, message: SIGNED_OUT });
    expect(rememberedJob(storage)?.jobId).toBe(JOB);
    const calls = aim.calls.length;
    await vi.advanceTimersByTimeAsync(10 * QUEUE_POLL_MS);
    expect(aim.calls).toHaveLength(calls);
  });

  it.each([401, 403])('says the page is signed out at once when the first look at the remembered job meets a %i (SW-B-12)', async (status) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const storage = memoryStorage();
    rememberJob({ jobId: JOB, files: [[0, 'a'.repeat(32), 10]] }, storage);
    const aim = new FakeAim();
    aim.once.push({ when: () => true, answer: () => reply(status, { error: 'Unauthorized' }) });
    const engine = engineOf(aim, storage);

    await engine.restore();

    // Not after the first poll two seconds later: the prompt to pick the photos again already carries the reason.
    expect(engine.state).toMatchObject({ phase: 'paused', jobId: JOB, picked: 0, message: SIGNED_OUT });
    expect(rememberedJob(storage)?.jobId).toBe(JOB);
  });

  it.each([
    ['is gone', () => reply(404, { error: 'Not found' })],
    ['has ended', () => reply(200, { job_id: JOB, status: 'success', phase: 'finishing', files: [] })],
  ])('forgets a remembered job that %s', async (_case, answer) => {
    const storage = memoryStorage();
    rememberJob({ jobId: JOB, files: [[0, 'a'.repeat(32), 10]] }, storage);
    const aim = new FakeAim();
    aim.once.push({ when: () => true, answer });
    const engine = engineOf(aim, storage);
    await engine.restore();
    expect(engine.state.phase).toBe('idle');
    expect(engine.state.jobId).toBeUndefined();
    expect(rememberedJob(storage)).toBeUndefined();
  });
});

describe('UploadEngine: import what arrived (D13)', () => {
  const CANCEL = `POST /api/jobs/${JOB}/cancel`;
  const isFinish = (c: Call): boolean => c.method === 'POST' && c.path === `/api/uploads/${JOB}/finish`;

  /** A started upload with file 0 in flight (its chunk never answers), as a send of many files is at any moment. */
  async function receiving(storage: Storage, kept?: KeptFolders) {
    const aim = new FakeAim();
    aim.once.push({ when: isPut(0), answer: stalled });
    const engine = engineOf(aim, storage, kept === undefined ? {} : { keptFolders: kept });
    await engine.pick(picked([photo('a.jpg', 10), photo('b.jpg', 10)]), kept === undefined ? {} : { from: 'folder-1' });
    const started = engine.start();
    await until(() => aim.calls.some(isPut(0)));
    return { aim, engine, started };
  }

  it('finishes the job with what arrived instead of cancelling it: the file in flight is aborted and left out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const storage = memoryStorage();
    const { aim, engine, started } = await receiving(storage);
    const inflight = aim.calls.find(isPut(0))!;

    await engine.importArrived();
    await started;

    expect(inflight.signal?.aborted).toBe(true);
    expect(aim.log()).not.toContain(CANCEL);
    expect(aim.log().filter((line) => line === FINISH)).toHaveLength(1);
    expect(engine.state).toMatchObject({ phase: 'done', jobId: JOB, message: undefined });
    expect(rememberedJob(storage)).toBeUndefined();
    const calls = aim.calls.length;
    await vi.advanceTimersByTimeAsync(60_000); // every wait a stray step could be in
    expect(aim.calls).toHaveLength(calls); // nothing is sent after it, not even the other file's next chunk
  });

  it('works while the job is still queued: nothing has arrived, the finish is posted all the same', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const aim = new FakeAim();
    aim.queuedGets = 1000;
    const engine = engineOf(aim);
    await engine.pick(picked([photo('a.jpg', 10)]));
    const started = engine.start();
    await until(() => engine.state.phase === 'queued');

    await engine.importArrived();
    await vi.advanceTimersByTimeAsync(QUEUE_POLL_MS);
    await started;

    expect(aim.log().filter((line) => line === FINISH)).toHaveLength(1);
    expect(engine.state.phase).toBe('done');
  });

  it('works on a reloaded page that waits for its photos to be picked again', async () => {
    const storage = memoryStorage();
    rememberJob({ jobId: JOB, files: [[0, 'a'.repeat(32), 10]] }, storage);
    const aim = new FakeAim();
    aim.sizes.set(0, 10);
    const engine = engineOf(aim, storage);
    await engine.restore();
    expect(engine.state).toMatchObject({ phase: 'paused', jobId: JOB, picked: 0 });

    await engine.importArrived();

    expect(aim.log()).toEqual([OFFSETS, FINISH]);
    expect(engine.state.phase).toBe('done');
    expect(rememberedJob(storage)).toBeUndefined();
  });

  it('watches a reloaded page again after a failed press, so the job ending elsewhere is noticed (R269)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const storage = memoryStorage();
    rememberJob({ jobId: JOB, files: [[0, 'a'.repeat(32), 10]] }, storage);
    const aim = new FakeAim();
    aim.sizes.set(0, 10);
    const engine = engineOf(aim, storage);
    await engine.restore();
    // The first finish is slow enough that the first watch wakes meanwhile, sees the phase finishing and ends.
    let answer: (() => void) | undefined;
    aim.once.push({
      when: isFinish,
      answer: () =>
        new Promise<Response>((resolve) => {
          answer = () => resolve(reply(503, { error: 'Import service restarting' }));
        }),
    });
    aim.once.push({ when: isFinish, answer: () => reply(503, { error: 'Import service restarting' }) });
    const finishing = engine.importArrived();
    await vi.advanceTimersByTimeAsync(QUEUE_POLL_MS + 1);
    answer!();
    await vi.advanceTimersByTimeAsync(RETRY_MS[0]! + 1);
    await finishing;
    expect(engine.state).toMatchObject({ phase: 'paused', jobId: JOB, picked: 0, message: 'Import service restarting' });

    aim.movedOn = true; // "Go on without the rest" from another browser
    await vi.advanceTimersByTimeAsync(2 * QUEUE_POLL_MS);

    expect(engine.state.phase).toBe('idle');
    expect(engine.state.jobId).toBeUndefined();
    expect(rememberedJob(storage)).toBeUndefined();
  });

  it('sends nothing when no job exists: before a pick, or after one', async () => {
    const aim = new FakeAim();
    const engine = engineOf(aim);
    await engine.importArrived();
    await engine.pick(picked([photo('a.jpg', 10)]));
    await engine.importArrived();
    expect(aim.log()).toEqual(['POST /api/uploads/check']);
    expect(engine.state.phase).toBe('checked');
  });

  it('does not stamp the kept folder as sent: the rest of it was not sent', async () => {
    const touched: string[] = [];
    const kept: KeptFolders = {
      list: () => Promise.resolve([]),
      keep: () => Promise.reject(new Error('not used')),
      forget: () => Promise.resolve(),
      touch: (id) => {
        touched.push(id);
        return Promise.resolve();
      },
    };
    const { engine, started } = await receiving(memoryStorage(), kept);

    await engine.importArrived();
    await started;

    expect(engine.state.phase).toBe('done');
    expect(touched).toEqual([]);
  });

  it('Cancel after it ends in idle and cancels no job (the job is over)', async () => {
    const { aim, engine, started } = await receiving(memoryStorage());
    await engine.importArrived();
    await started;
    await engine.cancel();
    expect(aim.log()).not.toContain(CANCEL);
    expect(engine.state).toMatchObject({ phase: 'idle', picked: 0 });
  });

  it('tries the finish once more after RETRY_MS[0] when its answer is lost', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { aim, engine, started } = await receiving(memoryStorage());
    aim.once.push({ when: isFinish, answer: () => new TypeError('fetch failed') });

    const finishing = engine.importArrived();
    await until(() => aim.log().includes(FINISH));
    expect(engine.state.phase).toBe('finishing');
    await quietFor(aim, RETRY_MS[0]!);
    await finishing;
    await started;

    expect(aim.log().filter((line) => line === FINISH)).toHaveLength(2);
    expect(engine.state.phase).toBe('done');
  });

  it('says so and can be pressed again when the finish cannot be delivered twice, the job kept', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const storage = memoryStorage();
    const { aim, engine, started } = await receiving(storage);
    const unavailable = { when: isFinish, answer: () => reply(503, { error: 'Import service restarting' }) };
    aim.once.push(unavailable, { ...unavailable });

    const finishing = engine.importArrived();
    await vi.advanceTimersByTimeAsync(60_000);
    await finishing;
    await started;

    expect(engine.state).toMatchObject({ phase: 'paused', jobId: JOB, message: 'Import service restarting' });
    expect(rememberedJob(storage)?.jobId).toBe(JOB);
    // Pressed again, with the service back, it goes through.
    await engine.importArrived();
    expect(engine.state).toMatchObject({ phase: 'done', message: undefined });
    expect(rememberedJob(storage)).toBeUndefined();
  });

  it('pauses signed out on a 401 and keeps the job', async () => {
    const storage = memoryStorage();
    const { aim, engine, started } = await receiving(storage);
    aim.once.push({ when: isFinish, answer: () => reply(401, { error: 'Unauthorized' }) });

    await engine.importArrived();
    await started;

    expect(engine.state).toMatchObject({ phase: 'paused', jobId: JOB, message: SIGNED_OUT });
    expect(rememberedJob(storage)?.jobId).toBe(JOB);
  });

  it('takes a 409 as the job having left receiving by itself: done', async () => {
    const { aim, engine, started } = await receiving(memoryStorage());
    aim.once.push({ when: isFinish, answer: () => reply(409, { error: 'Not receiving' }) });

    await engine.importArrived();
    await started;

    expect(engine.state.phase).toBe('done');
  });

  it('is ignored when Cancel lands while the finish is on its way', async () => {
    const { aim, engine, started } = await receiving(memoryStorage());
    let answer: (() => void) | undefined;
    aim.once.push({
      when: isFinish,
      answer: (c) =>
        new Promise<Response>((resolve) => {
          answer = () => resolve(aim.answer(c));
        }),
    });

    const finishing = engine.importArrived();
    await until(() => answer !== undefined);
    await engine.cancel();
    answer!();
    await finishing;
    await started;

    expect(engine.state).toMatchObject({ phase: 'idle', picked: 0 });
  });
});

describe('UploadEngine: the screen wake lock', () => {
  type Sentinel = { released: boolean; release: () => Promise<void> };

  /** A visible page whose browser grants every screen wake lock asked for: `sentinels` in order. */
  function grantWakeLocks() {
    const sentinels: Sentinel[] = [];
    const request = vi.fn((type: string): Promise<Sentinel> => {
      expect(type).toBe('screen');
      const sentinel: Sentinel = {
        released: false,
        release: vi.fn((): Promise<void> => {
          sentinel.released = true;
          return Promise.resolve();
        }),
      };
      sentinels.push(sentinel);
      return Promise.resolve(sentinel);
    });
    vi.stubGlobal('navigator', { userAgent: WINDOWS_CHROME, wakeLock: { request } });
    const page = Object.assign(new EventTarget(), { visibilityState: 'visible', querySelector: () => null });
    vi.stubGlobal('document', page);
    return { sentinels, request, page };
  }

  it('holds it while receiving, asks again when the page shows, and lets go at the end', async () => {
    const { sentinels, request, page } = grantWakeLocks();
    const aim = new FakeAim();
    let answerChunk: (() => void) | undefined;
    aim.once.push({
      when: isPut(0),
      answer: (c) =>
        new Promise<Response>((resolve) => {
          answerChunk = () => resolve(aim.answer(c));
        }),
    });
    const engine = engineOf(aim, memoryStorage(), { wakeLock: true });
    await engine.pick(picked([photo('a.jpg', 10)]));
    expect(request).not.toHaveBeenCalled();

    const started = engine.start();
    await until(() => answerChunk !== undefined && sentinels.length === 1);
    expect(engine.state.phase).toBe('receiving');
    expect(request).toHaveBeenCalledWith('screen');
    sentinels[0]!.released = true; // the browser let go while the page was hidden
    page.dispatchEvent(new Event('visibilitychange'));
    await until(() => sentinels.length === 2);
    answerChunk!();
    await started;

    expect(engine.state.phase).toBe('done');
    expect(request).toHaveBeenCalledTimes(2);
    expect(sentinels[1]!.release).toHaveBeenCalled();
  });

  it('stops listening for the page showing once the engine is disposed (Task 127b, item 12)', async () => {
    const { sentinels, request, page } = grantWakeLocks();
    const aim = new FakeAim();
    let answerChunk: (() => void) | undefined;
    aim.once.push({
      when: isPut(0),
      answer: (c) =>
        new Promise<Response>((resolve) => {
          answerChunk = () => resolve(aim.answer(c));
        }),
    });
    const engine = engineOf(aim, memoryStorage(), { wakeLock: true });
    await engine.pick(picked([photo('a.jpg', 10)]));
    const started = engine.start();
    await until(() => answerChunk !== undefined && sentinels.length === 1);

    engine.dispose();
    sentinels[0]!.released = true; // the browser let go while the page was hidden
    page.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    expect(request).toHaveBeenCalledTimes(1);

    answerChunk!();
    await started;
  });

  it('listens again once the engine is restored after a dispose (a double-run provider effect)', async () => {
    const { sentinels, request, page } = grantWakeLocks();
    const aim = new FakeAim();
    let answerChunk: (() => void) | undefined;
    aim.once.push({
      when: isPut(0),
      answer: (c) =>
        new Promise<Response>((resolve) => {
          answerChunk = () => resolve(aim.answer(c));
        }),
    });
    const engine = engineOf(aim, memoryStorage(), { wakeLock: true });
    // Mount, cleanup, mount again: the provider's effect disposes the engine and restores it at once.
    engine.dispose();
    await engine.restore();
    await engine.pick(picked([photo('a.jpg', 10)]));
    const started = engine.start();
    await until(() => answerChunk !== undefined && sentinels.length === 1);

    sentinels[0]!.released = true; // the browser let go while the page was hidden
    page.dispatchEvent(new Event('visibilitychange'));
    await until(() => sentinels.length === 2);
    expect(request).toHaveBeenCalledTimes(2);

    answerChunk!();
    await started;
  });

  it('keeps holding it while it reconnects, whatever the message line says meanwhile (R294)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { sentinels } = grantWakeLocks();
    const aim = new FakeAim();
    // File 1 twice fails its checksum; its second answer is held until file 0's lost answer has started the reconnect.
    aim.mismatches.set(1, 2);
    let loseChunk0: (() => void) | undefined;
    let answerChunk1: (() => void) | undefined;
    aim.once.push(
      {
        when: isPut(0),
        answer: () =>
          new Promise<Response>((_resolve, reject) => {
            loseChunk0 = () => reject(new TypeError('fetch failed'));
          }),
      },
      {
        when: (c) => isPut(1)(c) && aim.calls.filter(isPut(1)).length === 2,
        answer: (c) =>
          new Promise<Response>((resolve) => {
            answerChunk1 = () => resolve(aim.answer(c));
          }),
      },
    );
    const engine = engineOf(aim, memoryStorage(), { wakeLock: true });
    await engine.pick(picked([photo('a.jpg', 10), photo('b.jpg', 10)]));
    const started = engine.start();
    await until(() => loseChunk0 !== undefined && answerChunk1 !== undefined && sentinels.length === 1);

    loseChunk0!();
    await until(() => engine.state.phase === 'paused');
    // The skip note replaces "Reconnecting…" while the shared reconnect still waits.
    answerChunk1!();
    await until(() => engine.state.message !== 'Reconnecting…');
    expect(sentinels[0]!.release).not.toHaveBeenCalled();
    expect(engine.state).toMatchObject({ phase: 'paused', reconnecting: true, message: '1 file could not be sent; the import goes on without it.' });

    await vi.advanceTimersByTimeAsync(RETRY_MS[0]!);
    await started;
    expect(engine.state.phase).toBe('done');
  });
});

describe('UploadEngine: kept folders (R671)', () => {
  /** A KeptFolders whose touches are recorded; `touch` may be made to fail. */
  function recorded(fail = false): KeptFolders & { touched: string[] } {
    const touched: string[] = [];
    return {
      touched,
      list: () => Promise.resolve([]),
      keep: () => Promise.reject(new Error('not used')),
      forget: () => Promise.resolve(),
      touch: (id) => {
        touched.push(id);
        return fail ? Promise.reject(new Error('IndexedDB is blocked')) : Promise.resolve();
      },
    };
  }

  it('touches the folder an upload came from when that upload finishes, and not before', async () => {
    const aim = new FakeAim();
    const kept = recorded();
    const engine = engineOf(aim, memoryStorage(), { keptFolders: kept });
    const states = record(engine);

    await engine.pick(picked([photo('a.jpg', 10)]), { from: 'folder-1' });
    await engine.start();

    expect(engine.state.phase).toBe('done');
    expect(kept.touched).toEqual(['folder-1']);
    expect(states.map((s) => s.phase)).toContain('finishing');
  });

  it('does not touch a folder while the upload is still sending', async () => {
    const aim = new FakeAim();
    aim.once.push({ when: isPut(0), answer: stalled });
    const kept = recorded();
    const engine = engineOf(aim, memoryStorage(), { keptFolders: kept });
    await engine.pick(picked([photo('a.jpg', 10)]), { from: 'folder-1' });

    void engine.start();
    await until(() => engine.state.phase === 'receiving');

    expect(kept.touched).toEqual([]);
  });

  it('touches nothing for a pick that did not come from a kept folder', async () => {
    const aim = new FakeAim();
    const kept = recorded();
    const engine = engineOf(aim, memoryStorage(), { keptFolders: kept });

    await engine.pick(picked([photo('a.jpg', 10)]));
    await engine.start();

    expect(engine.state.phase).toBe('done');
    expect(kept.touched).toEqual([]);
  });

  it('a later pick without a folder forgets the earlier one', async () => {
    const aim = new FakeAim();
    const kept = recorded();
    const engine = engineOf(aim, memoryStorage(), { keptFolders: kept });

    await engine.pick(picked([photo('a.jpg', 10)]), { from: 'folder-1' });
    await engine.pick(picked([photo('b.jpg', 10)]));
    await engine.start();

    expect(engine.state.phase).toBe('done');
    expect(kept.touched).toEqual([]);
  });

  it('Cancel drops the folder with the picked files', async () => {
    const aim = new FakeAim();
    const kept = recorded();
    const engine = engineOf(aim, memoryStorage(), { keptFolders: kept });

    await engine.pick(picked([photo('a.jpg', 10)]), { from: 'folder-1' });
    await engine.cancel();
    await engine.pick(picked([photo('b.jpg', 10)]));
    await engine.start();

    expect(engine.state.phase).toBe('done');
    expect(kept.touched).toEqual([]);
  });

  it('touches once: the folder is let go when it has been touched', async () => {
    const aim = new FakeAim();
    const kept = recorded();
    const engine = engineOf(aim, memoryStorage(), { keptFolders: kept });

    await engine.pick(picked([photo('a.jpg', 10)]), { from: 'folder-1' });
    await engine.start();
    await engine.setExporters(['nas']); // an ended upload re-checked, then started again
    await engine.start();

    expect(kept.touched).toEqual(['folder-1']);
  });

  it('an upload that fails leaves the folder untouched', async () => {
    const aim = new FakeAim();
    aim.once.push({ when: (c) => c.method === 'POST' && c.path === '/api/uploads', answer: () => reply(500, { error: 'No' }) });
    const kept = recorded();
    const engine = engineOf(aim, memoryStorage(), { keptFolders: kept });

    await engine.pick(picked([photo('a.jpg', 10)]), { from: 'folder-1' });
    await engine.start();

    expect(engine.state.phase).toBe('checked');
    expect(kept.touched).toEqual([]);
  });

  it('a touch that fails does not disturb the finished upload', async () => {
    const aim = new FakeAim();
    const kept = recorded(true);
    const engine = engineOf(aim, memoryStorage(), { keptFolders: kept });

    await engine.pick(picked([photo('a.jpg', 10)]), { from: 'folder-1' });
    await engine.start();
    await until(() => kept.touched.length === 1);

    expect(engine.state).toMatchObject({ phase: 'done', filesDone: 1 });
  });

  it('shows the folders it was given as its own', () => {
    const kept = recorded();
    expect(engineOf(new FakeAim(), memoryStorage(), { keptFolders: kept }).keptFolders).toBe(kept);
  });

  it('exports its one note for files that could not be read, which the panel shows too (R739)', () => {
    expect(unreadableNote(1)).toBe('1 file could not be read and will not be sent.');
    expect(unreadableNote(3)).toBe('3 files could not be read and will not be sent.');
  });
});
