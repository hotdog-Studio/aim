import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateDb, sessions, users } from '@aim/core/db';
import { startStubWorker } from '../../../../test/stub-worker.ts';
import type { StubWorker } from '../../../../test/stub-worker.ts';
import { SESSION_COOKIE, createSession, deleteAllSessions, deleteSession, hashToken } from '../../../server/auth.ts';
import { getDb, resetDbForTests } from '../../../server/db.ts';
import { SESSION_CHECK_MS, setTickerForTests } from '../../../server/event-guard.ts';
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

const get = (signal?: AbortSignal, cookie?: string) =>
  events.GET(
    new Request('http://localhost/api/events', {
      ...(signal ? { signal } : {}),
      ...(cookie ? { headers: { cookie } } : {}),
    }),
    { params: Promise.resolve({}) },
  );

/** A ticker the test drives by hand: `tick()` runs the checks as the timer would every SESSION_CHECK_MS (R501). */
function manualTicker() {
  const checks: Array<() => void> = [];
  let stopped = 0;
  setTickerForTests({
    every(ms, fn) {
      expect(ms).toBe(SESSION_CHECK_MS);
      checks.push(fn);
      return () => {
        stopped++;
      };
    },
  });
  return {
    tick: () => checks.forEach((fn) => fn()),
    get started() {
      return checks.length;
    },
    get stopped() {
      return stopped;
    },
  };
}

beforeEach(() => {
  vi.stubEnv('AIM_AUTH', 'off');
  resetWorkerClientForTests();
});

afterEach(async () => {
  await stub?.close();
  stub = undefined;
  resetWorkerClientForTests();
  resetDbForTests();
  setTickerForTests();
  vi.unstubAllEnvs();
  if (dbDir) await rm(dbDir, { recursive: true, force: true });
  dbDir = undefined;
});

async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
}

/** Lets pending promise callbacks and the event loop's I/O turn run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

/** Reads until the stream ends; resolves with the text that arrived. */
async function drain(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  for (let r = await reader.read(); !r.done; r = await reader.read()) text += decoder.decode(r.value, { stream: true });
  return text;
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

  it('passes a ping data event through like any frame: the route filters no event by type', async () => {
    await startStub(['{"type":"state"}', '{"type":"ping"}', '{"type":"future-event"}']);
    const res = await get();
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('future-event')) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    await reader.cancel();
    expect(text).toBe('data: {"type":"state"}\n\ndata: {"type":"ping"}\n\ndata: {"type":"future-event"}\n\n');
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

  it('keeps the stream open across checks under AIM_AUTH=off, where the anonymous session has no row to lose', async () => {
    const s = await startStub(['{"a":1}']);
    const ticker = manualTicker();
    const res = await get();
    const reader = res.body!.getReader();
    await reader.read();
    let ended = false;
    const next = reader.read().then((r) => {
      ended = r.done;
    });
    ticker.tick();
    await settle();
    expect(ended).toBe(false);
    expect(s.sseClosed).toBe(0);
    await reader.cancel();
    await next;
  });

  // C5-01: a revoked or expired session loses its stream within one ping.
  describe('with the login on', () => {
    let cookie: string;
    let token: string;
    let userId: number;

    beforeEach(async () => {
      vi.stubEnv('AIM_AUTH', '');
      dbDir = await mkdtemp(path.join(tmpdir(), 'aim-web-events-'));
      resetDbForTests(path.join(dbDir, 'aim.db'));
      migrateDb(getDb());
      userId = getDb()
        .insert(users)
        .values({ username: 'admin', password_hash: 'unused', created_at: new Date().toISOString() })
        .returning({ id: users.id })
        .get().id;
      token = (await createSession(getDb(), userId, { remember: false })).token;
      cookie = `${SESSION_COOKIE}=${token}`;
    });

    it('keeps relaying across checks while the session stands, and stops checking once the client cancels', async () => {
      const s = await startStub(['{"a":1}']);
      const ticker = manualTicker();
      const res = await get(undefined, cookie);
      const reader = res.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: {"a":1}\n\n');
      let ended = false;
      const next = reader.read().then((r) => {
        ended = r.done;
      });
      ticker.tick();
      ticker.tick();
      await settle();
      expect(ended).toBe(false);
      expect(s.sseClosed).toBe(0);
      await reader.cancel();
      await next;
      expect(ticker.stopped).toBe(1);
    });

    it.each([
      ['logout', () => deleteSession(getDb(), hashToken(token))],
      ['"Log out everywhere"', () => deleteAllSessions(getDb(), userId)],
      ['expiry', () => getDb().update(sessions).set({ expires_at: new Date(Date.now() - 1000).toISOString() }).run()],
      ['an unparsable expiry', () => getDb().update(sessions).set({ expires_at: 'not a date' }).run()],
    ])('ends the stream cleanly at the next check after %s, and closes the worker stream', async (_name, revoke) => {
      const s = await startStub(['{"a":1}']);
      const ticker = manualTicker();
      const res = await get(undefined, cookie);
      expect(ticker.started).toBe(1);
      const reader = res.body!.getReader();
      await reader.read();
      await revoke();
      const rest = drain(reader);
      ticker.tick();
      expect(await rest).toBe('');
      await waitFor(() => s.sseClosed === 1);
      expect(s.sseClosed).toBe(1);
      expect(ticker.stopped).toBe(1);
      ticker.tick(); // a late tick after the close does nothing
      expect(ticker.stopped).toBe(1);
    });

    it('fails closed: a session check that throws ends the stream instead of crashing the timer', async () => {
      const s = await startStub(['{"a":1}']);
      const ticker = manualTicker();
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const res = await get(undefined, cookie);
      const reader = res.body!.getReader();
      await reader.read();
      (getDb() as unknown as { $client: { close(): void } }).$client.close(); // the lookup now throws
      const rest = drain(reader);
      expect(() => ticker.tick()).not.toThrow();
      expect(await rest).toBe('');
      await waitFor(() => s.sseClosed === 1);
      expect(s.sseClosed).toBe(1);
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('session check failed'), expect.anything());
      logged.mockRestore();
    });

    it("does not end another session's stream when one session is revoked", async () => {
      await startStub(['{"a":1}']);
      const ticker = manualTicker();
      const other = await createSession(getDb(), userId, { remember: false });
      const res = await get(undefined, `${SESSION_COOKIE}=${other.token}`);
      const reader = res.body!.getReader();
      await reader.read();
      await deleteSession(getDb(), hashToken(token));
      let ended = false;
      const next = reader.read().then((r) => {
        ended = r.done;
      });
      ticker.tick();
      await settle();
      expect(ended).toBe(false);
      await reader.cancel();
      await next;
    });

    // The owner's D60: only a person's actions slide the session. D55's watchdog makes reconnects routine,
    // so a connect must not push expires_at out, or an idle tab would never expire (final review CW-1).
    it.each([false, true])('a connect does not slide the session (remember: %s)', async (remember) => {
      await startStub(['{"a":1}']);
      manualTicker();
      getDb().delete(sessions).run();
      // Last slid 20 minutes ago: past the 5-minute slide interval, so a plain request would slide it.
      const old = await createSession(getDb(), userId, { remember, now: new Date(Date.now() - 20 * 60_000) });
      const res = await get(undefined, `${SESSION_COOKIE}=${old.token}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(getDb().select().from(sessions).get()!.expires_at).toBe(old.expiresAt);
      await res.body!.cancel();
    });

    it('a connect with no valid session is still refused', async () => {
      const s = await startStub(['{"a":1}']);
      const res = await get(undefined, `${SESSION_COOKIE}=not-a-token`);
      expect(res.status).toBe(401);
      expect(s.calls).toEqual([]);
    });

    it('stops checking when the client goes away', async () => {
      const s = await startStub(['{"a":1}']);
      const ticker = manualTicker();
      const ac = new AbortController();
      const res = await get(ac.signal, cookie);
      const reader = res.body!.getReader();
      await reader.read();
      ac.abort();
      await waitFor(() => s.sseClosed === 1);
      await reader.read().catch(() => undefined);
      ticker.tick(); // must not throw on a stream that already failed
      expect(ticker.stopped).toBe(1);
    });
  });
});
