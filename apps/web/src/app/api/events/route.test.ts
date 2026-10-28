import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateDb } from '@aim/core/db';
import { startStubWorker } from '../../../../test/stub-worker.ts';
import type { StubWorker } from '../../../../test/stub-worker.ts';
import { getDb, resetDbForTests } from '../../../server/db.ts';
import { resetWorkerClientForTests, workerToken } from '../../../server/worker-client.ts';
import * as events from './route.ts';

let stub: StubWorker | undefined;
let dbDir: string | undefined;

async function startStub(frames: string[]): Promise<StubWorker> {
  stub = await startStubWorker({ 'GET /events': () => ({ status: 200, sse: frames }) });
  vi.stubEnv('AIM_WORKER_URL', stub.url);
  vi.stubEnv('AIM_CONFIG_DIR', stub.configDir);
  return stub;
}

const get = (signal?: AbortSignal) =>
  events.GET(new Request('http://localhost/api/events', signal ? { signal } : {}), { params: Promise.resolve({}) });

beforeEach(() => {
  vi.stubEnv('AIM_AUTH', 'off');
  resetWorkerClientForTests();
});

afterEach(async () => {
  await stub?.close();
  stub = undefined;
  resetWorkerClientForTests();
  resetDbForTests();
  vi.unstubAllEnvs();
  if (dbDir) await rm(dbDir, { recursive: true, force: true });
  dbDir = undefined;
});

async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
}

describe('GET /api/events', () => {
  it('runs on the nodejs runtime', () => {
    expect(events.runtime).toBe('nodejs');
  });

  it('relays the worker frames with SSE headers', async () => {
    await startStub(['{"a":1}', '{"b":2}']);
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('{"b":2}\n\n')) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    await reader.cancel();
    expect(text).toBe('data: {"a":1}\n\ndata: {"b":2}\n\n');
  });

  it('closes the upstream stream when the client aborts', async () => {
    const s = await startStub(['{"a":1}']);
    const ac = new AbortController();
    const res = await get(ac.signal);
    const reader = res.body!.getReader();
    await reader.read();
    ac.abort();
    await waitFor(() => s.sseClosed === 1);
    expect(s.sseClosed).toBe(1);
    await reader.cancel().catch(() => undefined);
  });

  it("answers 503 'Import service restarting' when the worker is down", async () => {
    const s = await startStub([]);
    await workerToken();
    await s.close();
    const res = await get();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Import service restarting' });
  });

  it('answers 401 without a session', async () => {
    vi.stubEnv('AIM_AUTH', '');
    dbDir = await mkdtemp(path.join(tmpdir(), 'aim-web-events-'));
    resetDbForTests(path.join(dbDir, 'aim.db'));
    migrateDb(getDb());
    const s = await startStub(['{}']);
    const res = await get();
    expect(res.status).toBe(401);
    expect(s.calls).toEqual([]);
  });
});
