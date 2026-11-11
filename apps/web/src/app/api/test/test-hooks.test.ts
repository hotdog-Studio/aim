import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateDb, users } from '@aim/core/db';
import { startStubWorker } from '../../../../test/stub-worker.ts';
import type { StubRoutes, StubWorker } from '../../../../test/stub-worker.ts';
import { CSRF_HEADER, SESSION_COOKIE, createSession, hashPassword } from '../../../server/auth.ts';
import { getDb, resetDbForTests } from '../../../server/db.ts';
import type { RouteHandler } from '../../../server/http.ts';
import { globalLoginLimiter, loginLimiter } from '../../../server/rate-limit.ts';
import { resetWorkerClientForTests } from '../../../server/worker-client.ts';
import * as loginRoute from '../auth/login/route.ts';
import * as plugRoute from './plug/route.ts';
import * as resetRoute from './reset/route.ts';
import * as seedRoute from './seed/route.ts';
import * as unplugRoute from './unplug/route.ts';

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

interface CallOpts {
  body?: unknown;
  /** false sends no X-AIM-CSRF header; a string sends that value instead of the session's token. */
  csrf?: boolean | string;
  /** false sends no session cookie. */
  session?: boolean;
}

function post(route: RouteHandler, o: CallOpts = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (o.session !== false) headers.cookie = cookie;
  if (o.csrf !== false) headers[CSRF_HEADER] = typeof o.csrf === 'string' ? o.csrf : csrf;
  const init: RequestInit = { method: 'POST', headers };
  if (o.body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(o.body);
  }
  return route(new Request('http://localhost/api/test/x', init), { params: Promise.resolve({}) });
}

const SEED_BODY = { at: '2026-03-01T12:00:00.000Z', step_min: 5, jobs: [{ volume: 'v1', count: 2, status: 'partial' }], notifications: [{ count: 3 }] };

const HOOKS = [
  { name: 'POST /api/test/plug', route: plugRoute.POST, worker: 'POST /test/plug', body: { name: 'basic' } },
  { name: 'POST /api/test/unplug', route: unplugRoute.POST, worker: 'POST /test/unplug', body: { name: 'basic' } },
  { name: 'POST /api/test/reset', route: resetRoute.POST, worker: 'POST /test/reset', body: undefined },
  { name: 'POST /api/test/seed', route: seedRoute.POST, worker: 'POST /test/seed', body: SEED_BODY },
];

beforeEach(async () => {
  dbDir = await mkdtemp(path.join(tmpdir(), 'aim-web-test-hooks-'));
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
  await rm(dbDir, { recursive: true, force: true });
});

describe('test-hook routes (AIM_TEST_HOOKS, R153)', () => {
  it('run on the nodejs runtime', () => {
    expect([plugRoute, unplugRoute, resetRoute, seedRoute].map((r) => r.runtime)).toEqual(['nodejs', 'nodejs', 'nodejs', 'nodejs']);
  });

  it.each(HOOKS)('$name answers 404 unless AIM_TEST_HOOKS is 1, and never calls the worker', async ({ route, worker, body }) => {
    const s = await startStub({ [worker]: () => ({ status: 204 }) });
    for (const value of [undefined, '0', 'true', '']) {
      if (value === undefined) vi.stubEnv('AIM_TEST_HOOKS', undefined);
      else vi.stubEnv('AIM_TEST_HOOKS', value);
      for (const session of [true, false]) {
        const res = await post(route, { body, session });
        expect(res.status, `${value} ${session}`).toBe(404);
        expect(await res.json()).toEqual({ error: 'Not found' });
      }
    }
    expect(s.calls).toEqual([]);
  });

  it.each(HOOKS)("$name forwards to the worker's hook and relays its 204", async ({ route, worker, body }) => {
    vi.stubEnv('AIM_TEST_HOOKS', '1');
    const s = await startStub({ [worker]: () => ({ status: 204 }) });
    const res = await post(route, { body });
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    const [method, workerPath] = worker.split(' ');
    expect(s.calls).toEqual([{ method, path: workerPath, body }]);
  });

  it.each(HOOKS)('$name answers 403 without the right X-AIM-CSRF and never calls the worker', async ({ route, worker, body }) => {
    vi.stubEnv('AIM_TEST_HOOKS', '1');
    const s = await startStub({ [worker]: () => ({ status: 204 }) });
    for (const given of [false, 'not-the-token'] as const) {
      const res = await post(route, { body, csrf: given });
      expect(res.status, String(given)).toBe(403);
      expect(await res.json()).toEqual({ error: 'CSRF token mismatch' });
    }
    expect(s.calls).toEqual([]);
  });

  it('answers 401 without a session and never calls the worker', async () => {
    vi.stubEnv('AIM_TEST_HOOKS', '1');
    const s = await startStub({ 'POST /test/plug': () => ({ status: 204 }) });
    const res = await post(plugRoute.POST, { body: { name: 'basic' }, session: false });
    expect(res.status).toBe(401);
    expect(s.calls).toEqual([]);
  });

  it('forwards only the card name, and answers 400 for a body without one', async () => {
    vi.stubEnv('AIM_TEST_HOOKS', '1');
    const s = await startStub({ 'POST /test/plug': () => ({ status: 204 }) });
    expect((await post(plugRoute.POST, { body: { name: 'basic', stray: true } })).status).toBe(204);
    const res = await post(plugRoute.POST, { body: { card: 'basic' } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'validation', errors: [{ path: 'name' }] });
    expect(s.calls).toEqual([{ method: 'POST', path: '/test/plug', body: { name: 'basic' } }]);
  });

  it("relays the worker's 404 and 409 with their error text", async () => {
    vi.stubEnv('AIM_TEST_HOOKS', '1');
    await startStub({
      'POST /test/plug': () => ({ status: 409, body: { error: 'Card "basic" is already plugged in' } }),
      'POST /test/unplug': () => ({ status: 404, body: { error: 'Card "gone" is not plugged in' } }),
    });
    const plugged = await post(plugRoute.POST, { body: { name: 'basic' } });
    expect(plugged.status).toBe(409);
    expect(await plugged.json()).toEqual({ error: 'Card "basic" is already plugged in' });
    const unplugged = await post(unplugRoute.POST, { body: { name: 'gone' } });
    expect(unplugged.status).toBe(404);
    expect(await unplugged.json()).toEqual({ error: 'Card "gone" is not plugged in' });
  });
});

describe('POST /api/test/seed (SH-07)', () => {
  it('forwards the whole body and relays the 200 of the worker with its ids', async () => {
    vi.stubEnv('AIM_TEST_HOOKS', '1');
    const written = { jobs: { count: 2, first_id: 1, last_id: 2 }, notifications: { count: 3, first_id: 1, last_id: 3 } };
    const s = await startStub({ 'POST /test/seed': () => ({ status: 200, body: written }) });
    const res = await post(seedRoute.POST, { body: SEED_BODY });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(written);
    expect(s.calls).toEqual([{ method: 'POST', path: '/test/seed', body: SEED_BODY }]);
  });

  it('relays the 400 of the worker with its field paths', async () => {
    vi.stubEnv('AIM_TEST_HOOKS', '1');
    const errors = [{ path: 'jobs.0.status', message: 'Invalid option' }];
    await startStub({ 'POST /test/seed': () => ({ status: 400, body: { errors } }) });
    const res = await post(seedRoute.POST, { body: { at: 'x' } });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ errors });
  });
});

describe('POST /api/test/reset and the login limiters (R179)', { timeout: 20_000 }, () => {
  const PASSWORD = 'correct horse';
  const LOCKED_IP = '10.9.0.1';
  const OTHER_IP = '10.9.0.2';

  const logIn = (ip: string): Promise<Response> =>
    loginRoute.POST(
      new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
        body: JSON.stringify({ username: 'admin', password: PASSWORD }),
      }),
      { params: Promise.resolve({}) },
    );

  /** One failure past the per-ip limit for `ip`. */
  const lockOut = (ip: string): void => {
    for (let i = 0; i < 6; i++) loginLimiter.fail(ip);
  };

  beforeEach(async () => {
    getDb().update(users).set({ password_hash: await hashPassword(PASSWORD) }).run();
  });

  afterEach(() => {
    loginLimiter.clear();
    globalLoginLimiter.clear();
  });

  it('lifts a per-ip lockout once the worker has reset', async () => {
    vi.stubEnv('AIM_TEST_HOOKS', '1');
    const s = await startStub({ 'POST /test/reset': () => ({ status: 204 }) });
    lockOut(LOCKED_IP);
    expect((await logIn(LOCKED_IP)).status).toBe(429);
    expect((await post(resetRoute.POST)).status).toBe(204);
    expect(s.calls).toEqual([{ method: 'POST', path: '/test/reset', body: undefined }]);
    expect(loginLimiter.blocked(LOCKED_IP)).toBe(false);
    expect((await logIn(LOCKED_IP)).status).toBe(200);
  });

  it('lifts the global lockout too', async () => {
    vi.stubEnv('AIM_TEST_HOOKS', '1');
    await startStub({ 'POST /test/reset': () => ({ status: 204 }) });
    for (let i = 0; i < 51; i++) globalLoginLimiter.fail('*');
    expect((await logIn(OTHER_IP)).status).toBe(429);
    expect((await post(resetRoute.POST)).status).toBe(204);
    expect(globalLoginLimiter.tracked).toBe(0);
    expect((await logIn(OTHER_IP)).status).toBe(200);
  });

  it('leaves the limiters alone when no reset ran: hooks off, no CSRF, or the worker refused', async () => {
    const s = await startStub({ 'POST /test/reset': () => ({ status: 500, body: { error: 'boom' } }) });
    lockOut(LOCKED_IP);
    vi.stubEnv('AIM_TEST_HOOKS', undefined);
    expect((await post(resetRoute.POST)).status).toBe(404);
    vi.stubEnv('AIM_TEST_HOOKS', '1');
    expect((await post(resetRoute.POST, { csrf: false })).status).toBe(403);
    expect((await post(resetRoute.POST)).status).toBe(500);
    expect(s.calls).toHaveLength(1);
    expect(loginLimiter.blocked(LOCKED_IP)).toBe(true);
    expect((await logIn(LOCKED_IP)).status).toBe(429);
  });
});
