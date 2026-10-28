import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateDb, users } from '@aim/core/db';
import { startStubWorker } from '../../../test/stub-worker.ts';
import type { StubRoutes, StubWorker } from '../../../test/stub-worker.ts';
import { CSRF_HEADER, SESSION_COOKIE, createSession } from '../../server/auth.ts';
import { getDb, resetDbForTests } from '../../server/db.ts';
import type { RouteHandler } from '../../server/http.ts';
import { resetWorkerClientForTests, workerToken } from '../../server/worker-client.ts';
import * as importRoute from './devices/[id]/import/route.ts';
import * as unmountRoute from './devices/[id]/unmount/route.ts';
import * as exportersTest from './exporters/test/route.ts';
import * as fsDirs from './fs/dirs/route.ts';
import * as cancelRoute from './jobs/[id]/cancel/route.ts';
import * as retryRoute from './jobs/[id]/retry/route.ts';
import * as layoutPreview from './layout/preview/route.ts';
import * as notifiersTest from './notifiers/test/route.ts';
import * as plugins from './plugins/route.ts';
import * as rcloneRemotes from './rclone/remotes/route.ts';
import * as state from './state/route.ts';
import * as volume from './volumes/[id]/route.ts';
import * as volumeHistory from './volumes/[id]/history/route.ts';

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
  params?: Record<string, string>;
  body?: unknown;
  /** false sends no X-AIM-CSRF header. */
  csrf?: boolean;
  /** false sends no session cookie. */
  session?: boolean;
}

function call(route: RouteHandler, method: string, url: string, o: CallOpts = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (o.session !== false) headers.cookie = cookie;
  if (o.csrf !== false) headers[CSRF_HEADER] = csrf;
  if (o.body !== undefined) headers['content-type'] = 'application/json';
  const init: RequestInit = { method, headers };
  if (o.body !== undefined) init.body = JSON.stringify(o.body);
  return route(new Request(`http://localhost${url}`, init), { params: Promise.resolve(o.params ?? {}) });
}

const importCard = (o: CallOpts = {}) =>
  call(importRoute.POST, 'POST', '/api/devices/fake-basic/import', { params: { id: 'fake-basic' }, ...o });

beforeEach(async () => {
  // The session database lives apart from the stub's config dir, which close() removes mid-test.
  dbDir = await mkdtemp(path.join(tmpdir(), 'aim-web-commands-'));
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

describe('command routes', () => {
  it('run on the nodejs runtime', () => {
    const routes = [
      importRoute, unmountRoute, exportersTest, fsDirs, cancelRoute, retryRoute, layoutPreview,
      notifiersTest, plugins, rcloneRemotes, state, volume, volumeHistory,
    ];
    expect(routes.map((r) => r.runtime)).toEqual(Array(routes.length).fill('nodejs'));
  });

  it('answers 403 without X-AIM-CSRF and never calls the worker', async () => {
    const s = await startStub({ 'POST /devices/fake-basic/import': () => ({ status: 202, body: { job_id: 1 } }) });
    const res = await importCard({ body: { exporters: ['nas'] }, csrf: false });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'CSRF token mismatch' });
    expect(s.calls).toEqual([]);
  });

  it('answers 401 without a session and never calls the worker', async () => {
    const s = await startStub({ 'GET /state': () => ({ status: 200, body: {} }) });
    const res = await call(state.GET, 'GET', '/api/state', { session: false });
    expect(res.status).toBe(401);
    expect(s.calls).toEqual([]);
  });

  it('forwards the validated import body and relays 202 { job_id }', async () => {
    const s = await startStub({ 'POST /devices/fake-basic/import': () => ({ status: 202, body: { job_id: 7 } }) });
    const res = await importCard({ body: { exporters: ['nas'], stray: true } });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ job_id: 7 });
    expect(s.calls).toEqual([{ method: 'POST', path: '/devices/fake-basic/import', body: { exporters: ['nas'] } }]);
  });

  it('answers 400 for a body that fails the schema and never calls the worker', async () => {
    const s = await startStub({});
    const res = await importCard({ body: { exporters: 'nas' } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'validation', errors: [{ path: 'exporters' }] });
    expect(s.calls).toEqual([]);
  });

  it("answers 503 'Import service restarting' when the worker is down", async () => {
    const s = await startStub({});
    await workerToken();
    await s.close();
    const res = await importCard({ body: {} });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Import service restarting' });
  });

  it("relays the worker's 409 and its error text verbatim", async () => {
    await startStub({
      'POST /devices/fake-basic/import': () => ({ status: 409, body: { error: 'Card is still being detected' } }),
    });
    const res = await importCard({ body: {} });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Card is still being detected' });
  });

  it("relays the worker's 400 { errors } with status 400", async () => {
    const errors = [{ path: 'rules', message: 'Unknown exporter "gone"' }];
    await startStub({ 'PATCH /volumes/v1': () => ({ status: 400, body: { errors } }) });
    const res = await call(volume.PATCH, 'PATCH', '/api/volumes/v1', {
      params: { id: 'v1' },
      body: { rules: { exporters: ['gone'] } },
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ errors });
  });

  it('relays GET /api/state JSON without needing a CSRF header', async () => {
    const snapshot = { devices: [{ id: 'd1', state: 'waiting' }], jobs: [], queue: [], paused: false };
    await startStub({ 'GET /state': () => ({ status: 200, body: snapshot }) });
    const res = await call(state.GET, 'GET', '/api/state', { csrf: false });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(snapshot);
  });

  it('forwards the fs/dirs path query, and omits it when absent', async () => {
    const s = await startStub({ 'GET /fs/dirs': () => ({ status: 200, body: { path: null, dirs: [] } }) });
    expect((await call(fsDirs.GET, 'GET', '/api/fs/dirs?path=/import')).status).toBe(200);
    expect((await call(fsDirs.GET, 'GET', '/api/fs/dirs')).status).toBe(200);
    expect(s.calls.map((c) => c.path)).toEqual(['/fs/dirs?path=%2Fimport', '/fs/dirs']);
  });

  it.each([
    { route: exportersTest, url: '/api/exporters/test', kind: 'exporter' },
    { route: notifiersTest, url: '/api/notifiers/test', kind: 'notifier' },
  ])('$url sends kind $kind to /plugins/test', async ({ route, url, kind }) => {
    const result = { ok: true, message: 'Connected' };
    const s = await startStub({ 'POST /plugins/test': () => ({ status: 200, body: result }) });
    const plugin = { type: 'folder', config: { root: '/x' } };
    const res = await call(route.POST, 'POST', url, { body: { kind: 'other', ...plugin } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(result);
    expect(s.calls).toEqual([{ method: 'POST', path: '/plugins/test', body: { kind, ...plugin } }]);
  });

  it('relays the unmount 204 with no body and sends the worker no body or content type', async () => {
    let contentType: string | undefined = 'unset';
    const s = await startStub({
      'POST /devices/fake-basic/unmount': (req) => {
        contentType = req.headers['content-type'];
        return { status: 204 };
      },
    });
    const res = await call(unmountRoute.POST, 'POST', '/api/devices/fake-basic/unmount', {
      params: { id: 'fake-basic' },
    });
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
    expect(contentType).toBeUndefined();
    expect(s.calls).toEqual([{ method: 'POST', path: '/devices/fake-basic/unmount', body: undefined }]);
  });

  // Each of these is served at '/api' + the worker path.
  it.each([
    { route: plugins.GET, upstream: 'GET /plugins', status: 200, reply: { plugins: [], errors: [] } },
    { route: rcloneRemotes.GET, upstream: 'GET /rclone/remotes', status: 200, reply: { remotes: ['local'] } },
    {
      route: layoutPreview.POST,
      upstream: 'POST /layout/preview',
      status: 200,
      reply: { paths: [], tree: {} },
      body: { layout: { folder_template: '{YYYY}' }, root: '/import' },
    },
    { route: cancelRoute.POST, upstream: 'POST /jobs/12/cancel', status: 204, params: { id: '12' } },
    { route: retryRoute.POST, upstream: 'POST /jobs/12/retry', status: 202, reply: { job_id: 13 }, params: { id: '12' } },
    {
      route: volume.PATCH,
      upstream: 'PATCH /volumes/v1',
      status: 200,
      reply: { id: 'v1', nickname: 'Drone' },
      params: { id: 'v1' },
      body: { nickname: 'Drone' },
    },
    {
      route: volumeHistory.DELETE,
      upstream: 'DELETE /volumes/v1/history',
      status: 200,
      reply: { deleted: 5 },
      params: { id: 'v1' },
    },
  ])('forwards to $upstream and relays it', async ({ route, upstream, status, reply, params, body }) => {
    const [method, target] = upstream.split(' ') as [string, string];
    const s = await startStub({ [upstream]: () => ({ status, body: reply }) });
    const res = await call(route, method, `/api${target}`, { params, body });
    expect(res.status).toBe(status);
    expect(reply === undefined ? res.body : await res.json()).toEqual(reply ?? null);
    expect(s.calls).toEqual([{ method, path: target, body }]);
  });

  it('encodes the id as one worker path segment', async () => {
    const s = await startStub({});
    await call(unmountRoute.POST, 'POST', '/api/devices/x/unmount', { params: { id: 'a/b c' } });
    expect(s.calls.map((c) => c.path)).toEqual(['/devices/a%2Fb%20c/unmount']);
  });
});
