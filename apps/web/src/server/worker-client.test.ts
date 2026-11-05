import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpError } from '@aim/core/events';
import { startStubWorker } from '../../test/stub-worker.ts';
import type { StubRoutes, StubWorker } from '../../test/stub-worker.ts';
import { WorkerDownError as HttpWorkerDownError } from './errors.ts';
import {
  WorkerDownError,
  resetWorkerClientForTests,
  workerFetch,
  workerJson,
  workerStream,
  workerToken,
} from './worker-client.ts';

let stub: StubWorker | undefined;

async function start(routes: StubRoutes): Promise<StubWorker> {
  stub = await startStubWorker(routes);
  vi.stubEnv('AIM_WORKER_URL', stub.url);
  vi.stubEnv('AIM_CONFIG_DIR', stub.configDir);
  return stub;
}

const failure = (p: Promise<unknown>): Promise<unknown> => p.then(
  () => {
    throw new Error('expected a rejection');
  },
  (e: unknown) => e,
);

/** A handler that never answers, for timeouts and aborts. */
const never = () => new Promise<never>(() => {});

beforeEach(() => {
  resetWorkerClientForTests();
});

afterEach(async () => {
  await stub?.close();
  stub = undefined;
  resetWorkerClientForTests();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('WorkerDownError', () => {
  it('is the class handle() maps to 503', () => {
    expect(WorkerDownError).toBe(HttpWorkerDownError);
  });
});

describe('workerToken', () => {
  it('reads the token file trimmed and caches it', async () => {
    const s = await start({});
    const file = path.join(s.configDir, 'worker.token');
    await writeFile(file, `  ${s.token}\n`);
    expect(await workerToken()).toBe(s.token);
    await writeFile(file, 'b'.repeat(64));
    expect(await workerToken()).toBe(s.token);
  });

  it('throws WorkerDownError while the worker has not written the file yet', async () => {
    const s = await start({});
    vi.stubEnv('AIM_CONFIG_DIR', path.join(s.configDir, 'missing'));
    expect(await failure(workerToken())).toBeInstanceOf(WorkerDownError);
  });

  it('treats an empty token file as a worker still starting, and does not cache it', async () => {
    const s = await start({});
    const file = path.join(s.configDir, 'worker.token');
    await writeFile(file, '\n');
    expect(await failure(workerToken())).toBeInstanceOf(WorkerDownError);
    await writeFile(file, s.token);
    expect(await workerToken()).toBe(s.token);
  });
});

describe('workerFetch', () => {
  it('sends the bearer token, and a JSON content type only when there is a body', async () => {
    const types: Record<string, string | undefined> = {};
    const s = await start({
      'GET /state': (req) => {
        types.get = req.headers['content-type'];
        return { status: 200, body: { devices: [] } };
      },
      'POST /devices/d1/unmount': (req) => {
        types.bodiless = req.headers['content-type'];
        return { status: 204 };
      },
      'POST /layout/preview': (req) => {
        types.json = req.headers['content-type'];
        return { status: 200, body: { paths: [] } };
      },
    });

    const state = await workerFetch('/state');
    expect(state.status).toBe(200);
    expect(await state.json()).toEqual({ devices: [] });
    expect((await workerFetch('/devices/d1/unmount', { method: 'POST' })).status).toBe(204);
    const preview = await workerFetch('/layout/preview', { method: 'POST', body: JSON.stringify({ layout: {} }) });
    expect(await preview.json()).toEqual({ paths: [] });

    expect(types).toEqual({ get: undefined, bodiless: undefined, json: 'application/json' });
    expect(s.calls).toEqual([
      { method: 'GET', path: '/state', body: undefined },
      { method: 'POST', path: '/devices/d1/unmount', body: undefined },
      { method: 'POST', path: '/layout/preview', body: { layout: {} } },
    ]);
  });

  it('drops the cached token on a 401, re-reads the file and retries the request once', async () => {
    const s = await start({ 'POST /settings/validate': () => ({ status: 200, body: { errors: [] } }) });
    const file = path.join(s.configDir, 'worker.token');
    await writeFile(file, 'a'.repeat(64));
    expect(await workerToken()).toBe('a'.repeat(64)); // cached: the worker has since rotated it
    await writeFile(file, s.token);

    const res = await workerFetch('/settings/validate', { method: 'POST', body: JSON.stringify({ v: 1 }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ errors: [] });
    expect(s.calls).toEqual([
      { method: 'POST', path: '/settings/validate', body: { v: 1 } },
      { method: 'POST', path: '/settings/validate', body: { v: 1 } },
    ]);
    expect(await workerToken()).toBe(s.token);
  });

  it('answers 502 when the worker rejects the re-read token as well', async () => {
    const s = await start({ 'GET /state': () => ({ status: 401, body: { error: 'unauthorized' } }) });
    const err = await failure(workerFetch('/state'));
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ status: 502, message: 'Import service rejected the worker token' });
    expect(s.calls).toHaveLength(2);
  });

  it('throws WorkerDownError when the connection is refused', async () => {
    const s = await start({});
    await workerToken();
    await s.close();
    expect(await failure(workerFetch('/state'))).toBeInstanceOf(WorkerDownError);
  });

  it('throws WorkerDownError when the worker does not answer within timeoutMs', async () => {
    await start({ 'GET /state': never });
    expect(await failure(workerFetch('/state', { timeoutMs: 50 }))).toBeInstanceOf(WorkerDownError);
  });

  it("rethrows the caller's own abort untouched", async () => {
    const s = await start({ 'GET /state': never });
    const ac = new AbortController();
    const pending = failure(workerFetch('/state', { signal: ac.signal }));
    await vi.waitFor(() => expect(s.calls).toHaveLength(1));
    const reason = new Error('client went away');
    ac.abort(reason);
    expect(await pending).toBe(reason);
  });

  it('times out after 10 s by default and never with timeoutMs 0', async () => {
    await start({ 'GET /state': () => ({ status: 200, body: {} }) });
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await (await workerFetch('/state')).text();
    expect(timeout).toHaveBeenCalledWith(10_000);
    timeout.mockClear();
    await (await workerFetch('/state', { timeoutMs: 0 })).text();
    expect(timeout).not.toHaveBeenCalled();
  });

  it('streams an SSE response, and aborting closes the upstream request', async () => {
    const s = await start({ 'GET /events': () => ({ status: 200, sse: ['{"n":1}', '{"n":2}'] }) });
    const ac = new AbortController();
    const res = await workerFetch('/events', { signal: ac.signal, timeoutMs: 0 });
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('{"n":2}')) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    expect(text).toBe('data: {"n":1}\n\ndata: {"n":2}\n\n');
    expect(s.sseClosed).toBe(0);
    ac.abort();
    await vi.waitFor(() => expect(s.sseClosed).toBe(1));
  });
});

describe('workerJson', () => {
  it('resolves the parsed body, and undefined for a 204', async () => {
    await start({
      'GET /plugins': () => ({ status: 200, body: { plugins: [], errors: [] } }),
      'POST /settings/reload': () => ({ status: 204 }),
    });
    expect(await workerJson('/plugins')).toEqual({ plugins: [], errors: [] });
    expect(await workerJson('/settings/reload', { method: 'POST' })).toBeUndefined();
  });

  it.each([
    { status: 409, body: { error: 'Import in progress' }, message: 'Import in progress' },
    { status: 400, body: { errors: [{ path: 'rules', message: 'Unknown exporter "x"' }] }, message: 'validation' },
    { status: 500, body: { detail: 'boom' }, message: 'Worker returned 500' },
    { status: 503, body: undefined, message: 'Worker returned 503' },
  ])('throws HttpError $status with message $message and the worker body', async ({ status, body, message }) => {
    await start({ 'POST /jobs/1/retry': () => ({ status, body }) });
    const err = await failure(workerJson('/jobs/1/retry', { method: 'POST' }));
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ status, message, body });
  });

  it('resolves or throws with the text of a body that is not JSON', async () => {
    await start({});
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('plain words', { status: 200 }))
      .mockResolvedValueOnce(new Response('<h1>Bad gateway</h1>', { status: 502 }));
    expect(await workerJson('/state')).toBe('plain words');
    const err = await failure(workerJson('/state'));
    expect(err).toMatchObject({ status: 502, message: 'Worker returned 502', body: '<h1>Bad gateway</h1>' });
  });

  it('throws WorkerDownError when the body is cut off, but rethrows a caller abort', async () => {
    await start({});
    const cutOff = () =>
      new Response(new ReadableStream({ start: (c) => c.error(new TypeError('terminated')) }), { status: 200 });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(cutOff()).mockResolvedValueOnce(cutOff());
    expect(await failure(workerJson('/state'))).toBeInstanceOf(WorkerDownError);
    const ac = new AbortController();
    ac.abort();
    expect(await failure(workerJson('/state', { signal: ac.signal }))).toBeInstanceOf(TypeError);
  });
});

describe('workerStream', () => {
  const CHUNK = '/uploads/7/files/0';
  const RAW = { 'content-type': 'application/octet-stream' };
  /** A stream body of `text`, as a route's `req.body` is. */
  const streamOf = (text: string): ReadableStream<Uint8Array> =>
    new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(text));
        c.close();
      },
    });

  it("streams the body with the bearer token and the caller's headers, and passes the answer back as is", async () => {
    const seen: Record<string, string | undefined> = {};
    const s = await start({
      [`PUT ${CHUNK}`]: (req) => {
        seen.auth = req.headers.authorization;
        seen.type = req.headers['content-type'];
        return { status: 416, body: { error: 'Chunk does not start at the received offset', offset: 4 } };
      },
    });
    const res = await workerStream(CHUNK, { method: 'PUT', headers: RAW, body: streamOf('abcdef') });
    expect(res.status).toBe(416);
    expect(await res.json()).toEqual({ error: 'Chunk does not start at the received offset', offset: 4 });
    expect(seen).toEqual({ auth: `Bearer ${s.token}`, type: 'application/octet-stream' });
    expect(s.calls).toMatchObject([{ method: 'PUT', path: CHUNK, body: { bytes: 6 } }]);
  });

  it('answers 502 on a 401 without sending the body again, and reads the token file afresh next time', async () => {
    const s = await start({ [`PUT ${CHUNK}`]: () => ({ status: 200, body: { offset: 6, done: true } }) });
    const file = path.join(s.configDir, 'worker.token');
    await writeFile(file, 'a'.repeat(64));
    expect(await workerToken()).toBe('a'.repeat(64)); // cached: the worker has since rotated it
    await writeFile(file, s.token);

    const err = await failure(workerStream(CHUNK, { method: 'PUT', headers: RAW, body: streamOf('abcdef') }));
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ status: 502, message: 'Import service rejected the worker token' });
    expect(s.calls).toHaveLength(1);
    expect(await workerToken()).toBe(s.token);
  });

  it('throws WorkerDownError when the connection is refused', async () => {
    const s = await start({});
    await workerToken();
    await s.close();
    expect(await failure(workerStream(CHUNK, { method: 'PUT', headers: RAW, body: streamOf('abcdef') }))).toBeInstanceOf(WorkerDownError);
  });

  it("rethrows the caller's own abort untouched", async () => {
    const s = await start({ [`PUT ${CHUNK}`]: never });
    const ac = new AbortController();
    const pending = failure(workerStream(CHUNK, { method: 'PUT', headers: RAW, body: streamOf('abcdef'), signal: ac.signal }));
    await vi.waitFor(() => expect(s.calls).toHaveLength(1));
    const reason = new Error('the browser went away');
    ac.abort(reason);
    expect(await pending).toBe(reason);
  });
});
