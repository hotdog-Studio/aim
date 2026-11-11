import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateDb, users } from '@aim/core/db';
import { MAX_CHUNK_BYTES, MAX_MANIFEST_BYTES } from '@aim/core/upload';
import type { UploadCheck, UploadManifest, UploadOffsets } from '@aim/core/upload';
import { startStubWorker } from '../../../test/stub-worker.ts';
import type { StubRawBody, StubRoutes, StubWorker } from '../../../test/stub-worker.ts';
import { CSRF_HEADER, SESSION_COOKIE, createSession } from '../../server/auth.ts';
import { getDb, resetDbForTests } from '../../server/db.ts';
import { MAX_BODY_BYTES } from '../../server/http.ts';
import type { RouteHandler } from '../../server/http.ts';
import { resetWorkerClientForTests, workerToken } from '../../server/worker-client.ts';
import * as chunkRoute from './uploads/[job]/files/[n]/route.ts';
import * as finishRoute from './uploads/[job]/finish/route.ts';
import * as offsetsRoute from './uploads/[job]/route.ts';
import * as checkRoute from './uploads/check/route.ts';
import * as createRoute from './uploads/route.ts';

const MiB = 1024 * 1024;
const HASH = '0123456789abcdef0123456789abcdef';
const CARD = { id: 'a1b2c3d4e5f60718293a4b5c6d7e8f90', name: 'iPhone · Safari' };
const fileOf = (n: number, relpath = `DCIM/100MSDCF/DSC${String(n).padStart(5, '0')}.ARW`) => ({
  n,
  relpath,
  size: 1000 + n,
  mtime: 1_700_000_000_000 + n,
  xxh128: HASH,
});
const MANIFEST: UploadManifest = { card: CARD, files: [fileOf(0), fileOf(1)] };
const CHECK: UploadCheck = { send: [0], skipped: [{ n: 1, job_id: 3 }], ignored: [], bytes_to_send: 1000 };
/** The manifest routes, each with the worker path it forwards to and the status it answers. */
const MANIFEST_ROUTES = [
  { url: '/api/uploads/check', route: checkRoute.POST, upstream: '/uploads/check', status: 200, reply: CHECK },
  { url: '/api/uploads', route: createRoute.POST, upstream: '/uploads', status: 202, reply: { job_id: 7, send: [0] } },
];
/** A chunk of six bytes at the start of a six-byte file. */
const RANGE = 'bytes 0-5/6';
const CHUNK_URL = '/api/uploads/7/files/0';

let stub: StubWorker | undefined;
let dbDir: string;
let cookie: string;
let csrf: string;

async function startStub(routes: StubRoutes): Promise<StubWorker> {
  stub = await startStubWorker(routes);
  vi.stubEnv('AIM_WORKER_URL', stub.url);
  vi.stubEnv('AIM_CONFIG_DIR', stub.configDir);
  return stub;
}

interface RequestOpts {
  headers?: Record<string, string>;
  body?: BodyInit | ReadableStream<Uint8Array>;
  /** false sends no session cookie. */
  session?: boolean;
  /** false sends no X-AIM-CSRF header. */
  csrf?: boolean;
  /** Aborts as Next aborts `req.signal` when the browser goes away. */
  signal?: AbortSignal;
}

/** A request as the browser sends it, with the session cookie and the CSRF header unless told otherwise. */
function requestOf(method: string, url: string, o: RequestOpts = {}): Request {
  const headers = new Headers(o.headers);
  if (o.session !== false) headers.set('cookie', cookie);
  if (o.csrf !== false) headers.set(CSRF_HEADER, csrf);
  return new Request(`http://localhost${url}`, { method, headers, body: o.body, signal: o.signal, duplex: 'half' } as RequestInit);
}

const run = (route: RouteHandler, req: Request, params: Record<string, string> = {}): Promise<Response> =>
  route(req, { params: Promise.resolve(params) });

/** A JSON POST with its Content-Length declared, as a browser sends it. */
function postJson(route: RouteHandler, url: string, body: unknown, o: RequestOpts = {}): Promise<Response> {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const headers = { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) };
  return run(route, requestOf('POST', url, { ...o, headers, body: text }));
}

/**
 * A chunk PUT for job 7, file 0: `application/octet-stream` plus the given headers; a null header is
 * left out. A string body without a content type gets undici's `text/plain`, so a typeless chunk is a
 * Uint8Array.
 */
function chunkRequest(
  body: BodyInit | ReadableStream<Uint8Array>,
  headers: Record<string, string | null>,
  signal?: AbortSignal,
): Request {
  const all: Record<string, string | null> = { 'content-type': 'application/octet-stream', ...headers };
  const sent: Record<string, string> = {};
  for (const [name, value] of Object.entries(all)) if (value !== null) sent[name] = value;
  return requestOf('PUT', CHUNK_URL, { headers: sent, body, signal });
}

const putChunk = (body: BodyInit | ReadableStream<Uint8Array>, headers: Record<string, string | null>): Promise<Response> =>
  run(chunkRoute.PUT, chunkRequest(body, headers), { job: '7', n: '0' });

/** `total` bytes in `parts` equal pieces, the first at once and each next one `gapMs` later; `finishedAt()` is when the last was handed over. */
function slowBody(total: number, parts: number, gapMs: number): { stream: ReadableStream<Uint8Array>; finishedAt: () => number } {
  const piece = new Uint8Array(total / parts).fill(7);
  let sent = 0;
  let finishedAt = Infinity;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sent > 0) await delay(gapMs);
      controller.enqueue(piece.slice());
      sent++;
      if (sent === parts) {
        finishedAt = performance.now();
        controller.close();
      }
    },
  });
  return { stream, finishedAt: () => finishedAt };
}

beforeEach(async () => {
  // The session database lives apart from the stub's config dir, which close() removes mid-test.
  dbDir = await mkdtemp(path.join(tmpdir(), 'aim-web-uploads-'));
  resetDbForTests(path.join(dbDir, 'aim.db'));
  migrateDb(getDb());
  const user = getDb()
    .insert(users)
    .values({ username: 'admin', password_hash: 'unused', created_at: new Date().toISOString() })
    .returning({ id: users.id })
    .get();
  const session = await createSession(getDb(), user.id, { remember: false });
  cookie = `${SESSION_COOKIE}=${session.token}`;
  csrf = session.csrf;
  resetWorkerClientForTests();
});

afterEach(async () => {
  await stub?.close();
  stub = undefined;
  resetWorkerClientForTests();
  resetDbForTests();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dbDir, { recursive: true, force: true });
});

describe('upload routes', () => {
  it.each([
    { name: 'POST /api/uploads/check', route: checkRoute.POST, method: 'POST', body: JSON.stringify(MANIFEST) },
    { name: 'POST /api/uploads', route: createRoute.POST, method: 'POST', body: JSON.stringify(MANIFEST) },
    { name: 'GET /api/uploads/{job}', route: offsetsRoute.GET, method: 'GET' },
    { name: 'PUT /api/uploads/{job}/files/{n}', route: chunkRoute.PUT, method: 'PUT', body: 'abcdef' },
    { name: 'POST /api/uploads/{job}/finish', route: finishRoute.POST, method: 'POST' },
  ])('$name answers 401 without a session and never calls the worker', async ({ route, method, body }) => {
    const s = await startStub({});
    const res = await run(route, requestOf(method, '/api/uploads/x', { body, session: false }), { job: '7', n: '0' });
    expect(res.status).toBe(401);
    expect(s.calls).toEqual([]);
  });
});

describe('POST /api/uploads/check and POST /api/uploads', () => {
  it.each(MANIFEST_ROUTES)("$url forwards the manifest and relays the worker's $status", async ({ url, route, upstream, status, reply }) => {
    const s = await startStub({ [`POST ${upstream}`]: () => ({ status, body: reply }) });
    const res = await postJson(route, url, { ...MANIFEST, stray: true });
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual(reply);
    expect(s.calls).toEqual([{ method: 'POST', path: upstream, body: MANIFEST }]);
  });

  it('forwards a manifest past the 1 MiB JSON cap whole', async () => {
    const files = Array.from({ length: 10_000 }, (_, n) => fileOf(n));
    const manifest = { card: CARD, files };
    expect(JSON.stringify(manifest).length).toBeGreaterThan(MAX_BODY_BYTES);
    const s = await startStub({ 'POST /uploads/check': () => ({ status: 200, body: CHECK }) });
    const res = await postJson(checkRoute.POST, '/api/uploads/check', manifest);
    expect(res.status).toBe(200);
    expect(s.calls).toEqual([{ method: 'POST', path: '/uploads/check', body: manifest }]);
  });

  it.each(MANIFEST_ROUTES)('$url answers 413 for a 5 MB manifest and never calls the worker', async ({ url, route }) => {
    const s = await startStub({});
    const big = JSON.stringify({ ...MANIFEST, padding: 'x'.repeat(5_000_000) });
    expect(big.length).toBeGreaterThan(MAX_MANIFEST_BYTES);
    const res = await postJson(route, url, big);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'Body too large' });
    expect(s.calls).toEqual([]);
  });

  it.each(MANIFEST_ROUTES)('$url answers 400 naming files.0.relpath for an unsafe relpath and never calls the worker', async ({ url, route }) => {
    const s = await startStub({});
    const res = await postJson(route, url, { card: CARD, files: [fileOf(0, '../../etc/passwd')] });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'validation', errors: [{ path: 'files.0.relpath', message: 'Unsafe path' }] });
    expect(s.calls).toEqual([]);
  });

  it("relays the worker's 409 for a second upload from the same card", async () => {
    const error = 'An upload from this device is already running';
    await startStub({ 'POST /uploads': () => ({ status: 409, body: { error } }) });
    const res = await postJson(createRoute.POST, '/api/uploads', MANIFEST);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error });
  });

  it.each(MANIFEST_ROUTES)('$url gives the worker 30 s', async ({ url, route, upstream, status, reply }) => {
    await startStub({ [`POST ${upstream}`]: () => ({ status, body: reply }) });
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    expect((await postJson(route, url, MANIFEST)).status).toBe(status);
    expect(timeout.mock.calls).toEqual([[30_000]]);
  });
});

describe('GET /api/uploads/{job}', () => {
  it('relays the offsets without needing a CSRF header', async () => {
    const offsets: UploadOffsets = { job_id: 7, status: 'running', phase: 'receiving', files: [{ n: 0, offset: 1024, done: false }] };
    const s = await startStub({ 'GET /uploads/7': () => ({ status: 200, body: offsets }) });
    const res = await run(offsetsRoute.GET, requestOf('GET', '/api/uploads/7', { csrf: false }), { job: '7' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(offsets);
    expect(s.calls).toEqual([{ method: 'GET', path: '/uploads/7', body: undefined }]);
  });
});

describe('POST /api/uploads/{job}/finish', () => {
  it('forwards a bodiless POST and relays the 204', async () => {
    const s = await startStub({ 'POST /uploads/7/finish': () => ({ status: 204 }) });
    const res = await run(finishRoute.POST, requestOf('POST', '/api/uploads/7/finish'), { job: '7' });
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
    expect(s.calls).toEqual([{ method: 'POST', path: '/uploads/7/finish', body: undefined }]);
  });
});

describe('PUT /api/uploads/{job}/files/{n}', () => {
  it('streams a 3 MiB chunk to the worker as it arrives, with its headers, and relays the answer', async () => {
    const total = 3 * MiB;
    let seen: Record<string, string | undefined> = {};
    const s = await startStub({
      'PUT /uploads/7/files/0': (req) => {
        const h = req.headers;
        seen = { type: h['content-type'], range: h['content-range'], length: h['content-length'] };
        return { status: 200, body: { offset: total, done: true } };
      },
    });
    const body = slowBody(total, 6, 40);
    const range = `bytes 0-${total - 1}/${total}`;
    const res = await putChunk(body.stream, { 'content-range': range, 'content-length': String(total) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ offset: total, done: true });
    expect(seen).toEqual({ type: 'application/octet-stream', range, length: String(total) });
    // The stub keeps a raw body's length and timing, never its bytes.
    expect(s.calls).toEqual([
      { method: 'PUT', path: '/uploads/7/files/0', body: { bytes: total, firstChunkAt: expect.any(Number), lastChunkAt: expect.any(Number) } },
    ]);
    const raw = s.calls[0]!.body as Required<StubRawBody>;
    // Buffered, the worker would see the first byte only after the browser sent the last one.
    expect(raw.firstChunkAt).toBeLessThan(body.finishedAt());
    expect(raw.lastChunkAt - raw.firstChunkAt).toBeGreaterThanOrEqual(100);
  });

  it('forwards a chunk of exactly MAX_CHUNK_BYTES', async () => {
    const s = await startStub({ 'PUT /uploads/7/files/0': () => ({ status: 200, body: { offset: MAX_CHUNK_BYTES, done: false } }) });
    const range = `bytes 0-${MAX_CHUNK_BYTES - 1}/${2 * MAX_CHUNK_BYTES}`;
    const res = await putChunk(new Uint8Array(MAX_CHUNK_BYTES), { 'content-range': range, 'content-length': String(MAX_CHUNK_BYTES) });
    expect(res.status).toBe(200);
    expect(s.calls).toMatchObject([{ method: 'PUT', body: { bytes: MAX_CHUNK_BYTES } }]);
  });

  it.each([
    { range: null },
    { range: '' },
    { range: 'bytes 0-5' },
    { range: 'bytes=0-5/6' },
    { range: 'bytes 0-5/*' },
    { range: 'items 0-5/6' },
    { range: 'bytes -5/6' },
    { range: 'bytes 5-0/6' },
    { range: 'bytes 0-6/6' },
    { range: 'bytes 0 - 5/6' },
  ])('answers 400 for Content-Range $range and never calls the worker', async ({ range }) => {
    const s = await startStub({});
    const res = await putChunk('abcdef', { 'content-range': range, 'content-length': '6' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Content-Range must be 'bytes <start>-<end>/<total>'" });
    expect(s.calls).toEqual([]);
  });

  it('answers 411 without a Content-Length and 413 past MAX_CHUNK_BYTES, before reading the body', async () => {
    const s = await startStub({});
    const missing = chunkRequest('abcdef', { 'content-range': RANGE, 'content-length': null });
    const unreadable = chunkRequest('abcdef', { 'content-range': RANGE, 'content-length': 'six' });
    const tooLarge = chunkRequest('abcdef', { 'content-range': RANGE, 'content-length': String(MAX_CHUNK_BYTES + 1) });
    const answers = await Promise.all([missing, unreadable, tooLarge].map((req) => run(chunkRoute.PUT, req, { job: '7', n: '0' })));
    expect(answers.map((r) => r.status)).toEqual([411, 411, 413]);
    expect(await answers[0]!.json()).toEqual({ error: 'Content-Length required' });
    expect(await answers[2]!.json()).toEqual({ error: 'Chunk too large' });
    expect([missing, unreadable, tooLarge].map((r) => r.bodyUsed)).toEqual([false, false, false]);
    expect(s.calls).toEqual([]);
  });

  it.each([
    { length: '5', why: 'one byte short of the range' },
    { length: '7', why: 'one byte past the range' },
    { length: '0', why: 'empty' },
  ])('answers 400 when Content-Length is $why (SW-B-11 b) and never calls the worker', async ({ length }) => {
    const s = await startStub({});
    const req = chunkRequest('abcdef', { 'content-range': RANGE, 'content-length': length });
    const res = await run(chunkRoute.PUT, req, { job: '7', n: '0' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Content-Length must equal the size of the Content-Range' });
    expect(req.bodyUsed).toBe(false);
    expect(s.calls).toEqual([]);
  });

  it.each(['text/plain', 'application/json', 'multipart/form-data; boundary=x'])(
    'answers 415 for a %s chunk and never calls the worker (R256)',
    async (type) => {
      const s = await startStub({});
      const res = await putChunk('abcdef', { 'content-type': type, 'content-range': RANGE, 'content-length': '6' });
      expect(res.status).toBe(415);
      expect(await res.json()).toEqual({ error: 'Chunks must be sent as application/octet-stream' });
      expect(s.calls).toEqual([]);
    },
  );

  it('forwards a chunk sent without a content type as application/octet-stream (R256)', async () => {
    let type: string | undefined;
    const s = await startStub({
      'PUT /uploads/7/files/0': (req) => {
        type = req.headers['content-type'];
        return { status: 200, body: { offset: 6, done: true } };
      },
    });
    const req = chunkRequest(new Uint8Array(6), { 'content-type': null, 'content-range': RANGE, 'content-length': '6' });
    expect(req.headers.has('content-type')).toBe(false);
    const res = await run(chunkRoute.PUT, req, { job: '7', n: '0' });
    expect(res.status).toBe(200);
    expect(type).toBe('application/octet-stream');
    expect(s.calls).toMatchObject([{ method: 'PUT', body: { bytes: 6 } }]);
  });

  it('ends quietly with a 499 when the browser goes away mid-chunk, and the worker request ends too (R257)', async () => {
    const total = 3 * MiB;
    const s = await startStub({ 'PUT /uploads/7/files/0': () => ({ status: 200, body: { offset: total, done: true } }) });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const browser = new AbortController();
    const piece = new Uint8Array(MiB).fill(7);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await delay(20);
        if (sent < 2) {
          controller.enqueue(piece.slice());
          sent++;
          return;
        }
        // The phone sleeps after two of three pieces: Next aborts req.signal and the body fails.
        browser.abort();
        controller.error(new Error('aborted'));
      },
    });
    const range = `bytes 0-${total - 1}/${total}`;
    const req = chunkRequest(body, { 'content-range': range, 'content-length': String(total) }, browser.signal);
    const res = await run(chunkRoute.PUT, req, { job: '7', n: '0' });
    expect(res.status).toBe(499);
    expect(res.body).toBeNull();
    expect(logged).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(s.calls).toHaveLength(1));
    const raw = s.calls[0]!.body as StubRawBody;
    expect(raw.aborted).toBe(true);
    expect(raw.bytes).toBeLessThan(total);
  });

  it.each([
    { status: 416, body: { error: 'Chunk does not start at the received offset', offset: 1024 } },
    { status: 409, body: { error: 'Upload is not receiving', queued: true } },
    { status: 404, body: { error: 'Job 7 not found' } },
    { status: 413, body: { error: 'Chunk too large' } },
  ])("relays the worker's $status and its body unchanged", async ({ status, body }) => {
    await startStub({ 'PUT /uploads/7/files/0': () => ({ status, body }) });
    const res = await putChunk('abcdef', { 'content-range': RANGE, 'content-length': '6' });
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual(body);
  });

  it('gives the worker no timeout', async () => {
    await startStub({ 'PUT /uploads/7/files/0': () => ({ status: 200, body: { offset: 6, done: true } }) });
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    expect((await putChunk('abcdef', { 'content-range': RANGE, 'content-length': '6' })).status).toBe(200);
    expect(timeout).not.toHaveBeenCalled();
  });

  it('encodes the job and the file number as worker path segments', async () => {
    const s = await startStub({});
    await run(chunkRoute.PUT, chunkRequest('abcdef', { 'content-range': RANGE, 'content-length': '6' }), { job: '7/../x', n: '0 1' });
    expect(s.calls.map((c) => c.path)).toEqual(['/uploads/7%2F..%2Fx/files/0%201']);
  });

  it("answers 503 'Import service restarting' when the worker is down", async () => {
    const s = await startStub({});
    await workerToken();
    await s.close();
    const res = await putChunk('abcdef', { 'content-range': RANGE, 'content-length': '6' });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Import service restarting' });
  });
});
