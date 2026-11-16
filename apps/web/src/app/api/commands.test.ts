import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jobs, migrateDb, sessions, settings, users } from '@aim/core/db';
import type { PluginDescription } from '@aim/core/plugins';
import { AppSettingsSchema } from '@aim/core/settings';
import { startStubWorker } from '../../../test/stub-worker.ts';
import type { StubRoutes, StubWorker } from '../../../test/stub-worker.ts';
import { AUTOMATIC_HEADER, CSRF_HEADER, SESSION_COOKIE, SESSION_SHORT_MS, createSession } from '../../server/auth.ts';
import { getDb, resetDbForTests } from '../../server/db.ts';
import type { RouteHandler } from '../../server/http.ts';
import { resetWorkerClientForTests, workerToken } from '../../server/worker-client.ts';
import * as importRoute from './devices/[id]/import/route.ts';
import * as unmountRoute from './devices/[id]/unmount/route.ts';
import * as exportersTest from './exporters/test/route.ts';
import * as fsDirs from './fs/dirs/route.ts';
import * as cancelRoute from './jobs/[id]/cancel/route.ts';
import * as jobLog from './jobs/[id]/log/route.ts';
import * as retryRoute from './jobs/[id]/retry/route.ts';
import * as layoutPreview from './layout/preview/route.ts';
import * as notificationsRead from './notifications/read/route.ts';
import * as notifiersTest from './notifiers/test/route.ts';
import * as plugins from './plugins/route.ts';
import * as rcloneRemotes from './rclone/remotes/route.ts';
import * as settingsRoute from './settings/route.ts';
import * as state from './state/route.ts';
import * as thumbsClear from './thumbs/clear/route.ts';
import * as uploadChunk from './uploads/[job]/files/[n]/route.ts';
import * as uploadFinish from './uploads/[job]/finish/route.ts';
import * as uploadOffsets from './uploads/[job]/route.ts';
import * as uploadCheck from './uploads/check/route.ts';
import * as uploadCreate from './uploads/route.ts';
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
  /** A body sent as is instead of `body` JSON-encoded. */
  raw?: string;
  /** false sends no X-AIM-CSRF header; a string sends that value instead of the session's token. */
  csrf?: boolean | string;
  /** false sends no session cookie. */
  session?: boolean;
  /** Extra request headers. */
  headers?: Record<string, string>;
}

function call(route: RouteHandler, method: string, url: string, o: CallOpts = {}): Promise<Response> {
  // The Origin a same-origin browser POST carries: AIM_AUTH=off refuses a mutation without it (D9).
  const headers: Record<string, string> = { origin: 'http://localhost', ...o.headers };
  if (o.session !== false) headers.cookie = cookie;
  if (o.csrf !== false) headers[CSRF_HEADER] = typeof o.csrf === 'string' ? o.csrf : csrf;
  const init: RequestInit = { method, headers };
  const body = o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body));
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = body;
  }
  return route(new Request(`http://localhost${url}`, init), { params: Promise.resolve(o.params ?? {}) });
}

const importCard = (o: CallOpts = {}) =>
  call(importRoute.POST, 'POST', '/api/devices/fake-basic/import', { params: { id: 'fake-basic' }, ...o });

const callsOf = (s: StubWorker): string[] => s.calls.map((c) => `${c.method} ${c.path}`);
/** The body the stub's `POST /plugins/test` received. */
const sentToTest = (s: StubWorker): unknown => s.calls.find((c) => c.path === '/plugins/test')?.body;
/** A valid upload manifest of one file. */
const UPLOAD_MANIFEST = {
  card: { id: 'a1b2c3d4e5f60718293a4b5c6d7e8f90', name: 'iPhone · Safari' },
  files: [{ n: 0, relpath: 'IMG_0001.HEIC', size: 6, mtime: 1_700_000_000_000, xxh128: '0123456789abcdef0123456789abcdef' }],
};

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
      notifiersTest, notificationsRead, plugins, rcloneRemotes, state, thumbsClear, volume, volumeHistory,
      uploadCheck, uploadCreate, uploadOffsets, uploadChunk, uploadFinish,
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

  // Every mutating route the web serves for the UI; each must refuse a missing or wrong token.
  it.each([
    { name: 'POST /api/devices/{id}/import', route: importRoute.POST, method: 'POST', body: { exporters: ['nas'] } },
    { name: 'POST /api/devices/{id}/unmount', route: unmountRoute.POST, method: 'POST' },
    { name: 'POST /api/jobs/{id}/cancel', route: cancelRoute.POST, method: 'POST' },
    { name: 'POST /api/jobs/{id}/retry', route: retryRoute.POST, method: 'POST' },
    { name: 'PATCH /api/volumes/{id}', route: volume.PATCH, method: 'PATCH', body: { nickname: 'Drone' } },
    { name: 'DELETE /api/volumes/{id}', route: volume.DELETE, method: 'DELETE' },
    { name: 'DELETE /api/volumes/{id}/history', route: volumeHistory.DELETE, method: 'DELETE' },
    { name: 'POST /api/thumbs/clear', route: thumbsClear.POST, method: 'POST' },
    {
      name: 'POST /api/layout/preview',
      route: layoutPreview.POST,
      method: 'POST',
      body: { layout: { folder_template: '{YYYY}' }, root: '/import' },
    },
    { name: 'POST /api/exporters/test', route: exportersTest.POST, method: 'POST', body: { id: 'nas', type: 'folder', config: {} } },
    { name: 'POST /api/notifiers/test', route: notifiersTest.POST, method: 'POST', body: { id: 'phone', type: 'ntfy', config: {} } },
    { name: 'PUT /api/settings', route: settingsRoute.PUT, method: 'PUT', body: {} },
    { name: 'POST /api/notifications/read', route: notificationsRead.POST, method: 'POST', body: { ids: [1] } },
    { name: 'POST /api/uploads/check', route: uploadCheck.POST, method: 'POST', body: UPLOAD_MANIFEST },
    { name: 'POST /api/uploads', route: uploadCreate.POST, method: 'POST', body: UPLOAD_MANIFEST },
    { name: 'PUT /api/uploads/{job}/files/{n}', route: uploadChunk.PUT, method: 'PUT' },
    { name: 'POST /api/uploads/{job}/finish', route: uploadFinish.POST, method: 'POST' },
  ])('$name answers 403 without the right X-AIM-CSRF and never calls the worker', async ({ route, method, body }) => {
    const s = await startStub({});
    for (const given of [false, 'not-the-token'] as const) {
      const res = await call(route, method, '/api/x', { params: { id: '12' }, body, csrf: given });
      expect(res.status, String(given)).toBe(403);
      expect(await res.json()).toEqual({ error: 'CSRF token mismatch' });
    }
    expect(s.calls).toEqual([]);
  });

  it("under AIM_AUTH=off the mark-read route still answers 403 without X-AIM-CSRF, and forwards with 'off' (R65)", async () => {
    vi.stubEnv('AIM_AUTH', 'off');
    const s = await startStub({ 'POST /notifications/read': () => ({ status: 200, body: { unread: 0 } }) });
    const markRead = (o: CallOpts) => call(notificationsRead.POST, 'POST', '/api/notifications/read', { body: { up_to: 5 }, session: false, ...o });
    expect((await markRead({ csrf: false })).status).toBe(403);
    expect((await markRead({ csrf: 'not-off' })).status).toBe(403);
    expect(s.calls).toEqual([]);
    expect((await markRead({ csrf: 'off' })).status).toBe(200);
    expect(s.calls).toHaveLength(1);
  });

  it("under AIM_AUTH=off still answers 403 without X-AIM-CSRF, and forwards with 'off' (R65)", async () => {
    vi.stubEnv('AIM_AUTH', 'off');
    const s = await startStub({ 'POST /devices/fake-basic/import': () => ({ status: 202, body: { job_id: 3 } }) });
    expect((await importCard({ body: {}, session: false, csrf: false })).status).toBe(403);
    expect((await importCard({ body: {}, session: false, csrf: 'not-off' })).status).toBe(403);
    expect(s.calls).toEqual([]);
    const res = await importCard({ body: {}, session: false, csrf: 'off' });
    expect(res.status).toBe(202);
    expect(s.calls).toHaveLength(1);
  });

  it('under AIM_AUTH=off refuses a mutation from another origin or with none, before the worker is called (D9, C5-07)', async () => {
    vi.stubEnv('AIM_AUTH', 'off');
    const s = await startStub({ 'POST /devices/fake-basic/import': () => ({ status: 202, body: { job_id: 3 } }) });
    const send = (origin?: string) =>
      importRoute.POST(
        new Request('http://localhost/api/devices/fake-basic/import', {
          method: 'POST',
          headers: { 'content-type': 'application/json', [CSRF_HEADER]: 'off', ...(origin ? { origin } : {}) },
          body: '{}',
        }),
        { params: Promise.resolve({ id: 'fake-basic' }) },
      );
    for (const origin of [undefined, 'null', 'https://evil.example']) {
      const res = await send(origin);
      expect(res.status, String(origin)).toBe(403);
      expect(await res.json()).toEqual({ error: 'Origin not allowed' });
    }
    expect(s.calls).toEqual([]);
    expect((await send('http://localhost:8090')).status).toBe(403); // the Host is localhost, not localhost:8090
    expect((await send('http://localhost')).status).toBe(202);
  });

  it('sends the slid session its refresh cookie on an error answer too', async () => {
    const s = await startStub({});
    await workerToken();
    await s.close();
    const due = new Date(Date.now() + SESSION_SHORT_MS - 10 * 60_000).toISOString();
    getDb().update(sessions).set({ expires_at: due }).run();
    const res = await importCard({ body: {} });
    expect(res.status).toBe(503);
    const slid = getDb().select().from(sessions).get()!.expires_at;
    expect(Date.parse(slid)).toBeGreaterThan(Date.parse(due));
    expect(res.headers.getSetCookie()).toEqual([
      `${cookie}; Path=/; HttpOnly; SameSite=Lax; Expires=${new Date(slid).toUTCString()}`,
    ]);
  });

  it('answers 401 without a session and never calls the worker', async () => {
    const s = await startStub({ 'GET /state': () => ({ status: 200, body: {} }) });
    const res = await call(state.GET, 'GET', '/api/state', { session: false });
    expect(res.status).toBe(401);
    expect(s.calls).toEqual([]);
  });

  // The owner's D60: only a person's actions slide the session. The event hub's /api/state probes (on open
  // and on error) and the live log's poll say they are automatic; a plain load of the same route still slides.
  describe('the automatic marker (D60)', () => {
    /** A session last slid 20 minutes ago (past the 5-minute interval): the expiry a plain request would move. */
    function dueSession(): string {
      const due = new Date(Date.now() + SESSION_SHORT_MS - 20 * 60_000).toISOString();
      getDb().update(sessions).set({ expires_at: due }).run();
      return due;
    }
    const expiry = () => getDb().select().from(sessions).get()!.expires_at;
    const MARKED = { [AUTOMATIC_HEADER]: '1' };

    it('GET /api/state with the marker leaves expires_at alone and sets no cookie', async () => {
      await startStub({ 'GET /state': () => ({ status: 200, body: {} }) });
      const due = dueSession();
      const res = await call(state.GET, 'GET', '/api/state', { headers: MARKED });
      expect(res.status).toBe(200);
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(expiry()).toBe(due);
    });

    it('a plain GET /api/state still slides the session and sends the refresh cookie', async () => {
      await startStub({ 'GET /state': () => ({ status: 200, body: {} }) });
      const due = dueSession();
      const res = await call(state.GET, 'GET', '/api/state');
      expect(res.status).toBe(200);
      expect(Date.parse(expiry())).toBeGreaterThan(Date.parse(due));
      expect(res.headers.get('set-cookie')).toContain(`${SESSION_COOKIE}=`);
    });

    it('the marker does not stand in for a session: GET /api/state is still 401 and never reaches the worker', async () => {
      const s = await startStub({ 'GET /state': () => ({ status: 200, body: {} }) });
      const res = await call(state.GET, 'GET', '/api/state', { session: false, headers: MARKED });
      expect(res.status).toBe(401);
      expect(s.calls).toEqual([]);
    });

    it("the live log's poll, marked, does not slide the session either", async () => {
      getDb().insert(jobs).values({ id: 7, volume_id: 'v1', status: 'running', started_at: '2026-10-01T10:00:00Z' }).run();
      const due = dueSession();
      const res = await call(jobLog.GET, 'GET', '/api/jobs/7/log', { params: { id: '7' }, headers: MARKED });
      expect(res.status).toBe(200);
      expect(expiry()).toBe(due);
    });
  });

  it('forwards the validated import body and relays 202 { job_id }', async () => {
    const s = await startStub({ 'POST /devices/fake-basic/import': () => ({ status: 202, body: { job_id: 7 } }) });
    const res = await importCard({ body: { exporters: ['nas'], stray: true } });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ job_id: 7 });
    expect(s.calls).toEqual([{ method: 'POST', path: '/devices/fake-basic/import', body: { exporters: ['nas'] } }]);
  });

  it('forwards a bodiless import as {} and relays 202 (R63)', async () => {
    const s = await startStub({ 'POST /devices/fake-basic/import': () => ({ status: 202, body: { job_id: 8 } }) });
    const res = await importCard();
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ job_id: 8 });
    expect(s.calls).toEqual([{ method: 'POST', path: '/devices/fake-basic/import', body: {} }]);
  });

  it('answers 400 for an import body that is not JSON, and for a bodiless PATCH, and never calls the worker', async () => {
    const s = await startStub({});
    const res = await importCard({ raw: 'exporters=nas' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON body' });
    // optionalBody is the import route's alone: another route with a body schema still needs one.
    const patch = await call(volume.PATCH, 'PATCH', '/api/volumes/v1', { params: { id: 'v1' } });
    expect(patch.status).toBe(400);
    expect(await patch.json()).toEqual({ error: 'Invalid JSON body' });
    expect(s.calls).toEqual([]);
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

  it.each([
    { name: 'neither ids nor up_to', body: {} },
    { name: 'an empty ids list', body: { ids: [] } },
    { name: 'a zero up_to', body: { up_to: 0 } },
    { name: 'a fractional id', body: { ids: [1.5] } },
    { name: 'a body that is not an object', body: null },
  ])('answers 400 for a mark-read body with $name and never calls the worker', async ({ body }) => {
    const s = await startStub({});
    const res = await call(notificationsRead.POST, 'POST', '/api/notifications/read', { body });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'validation' });
    expect(s.calls).toEqual([]);
  });

  it('answers 400 for a mark-read body that is not JSON, or missing, and never calls the worker', async () => {
    const s = await startStub({});
    for (const o of [{ raw: 'ids=1' }, {}]) {
      const res = await call(notificationsRead.POST, 'POST', '/api/notifications/read', o);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid JSON body' });
    }
    expect(s.calls).toEqual([]);
  });

  it('answers 503 for mark-read when the worker is down', async () => {
    const s = await startStub({});
    await workerToken();
    await s.close();
    const res = await call(notificationsRead.POST, 'POST', '/api/notifications/read', { body: { ids: [1] } });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Import service restarting' });
  });

  it.each([
    { name: 'ids', body: { ids: [1, 2] }, unread: 3 },
    { name: 'up_to', body: { up_to: 9 }, unread: 0 },
  ])("forwards a mark-read by $name and relays the worker's { unread }", async ({ body, unread }) => {
    const s = await startStub({ 'POST /notifications/read': () => ({ status: 200, body: { unread } }) });
    const res = await call(notificationsRead.POST, 'POST', '/api/notifications/read', { body: { ...body, stray: true } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ unread });
    expect(s.calls).toEqual([{ method: 'POST', path: '/notifications/read', body }]);
  });

  it("relays the worker's 409 and its error text verbatim", async () => {
    await startStub({
      'POST /devices/fake-basic/import': () => ({ status: 409, body: { error: 'Card is still being detected' } }),
    });
    const res = await importCard({ body: {} });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Card is still being detected' });
  });

  // The picker's "Could not load the choices: <this text>": when rclone cannot start the worker answers 503 with rclone's own words.
  it("relays the rclone picker's 503 and rclone's words verbatim, not the 'service restarting' text of a worker that is down", async () => {
    const words = 'rclone rcd could not start: spawn rclone ENOENT';
    await startStub({ 'GET /rclone/remotes': () => ({ status: 503, body: { error: words } }) });
    const res = await call(rcloneRemotes.GET, 'GET', '/api/rclone/remotes', {});
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: words });
  });

  it("relays the worker's 409 and 404 for a card delete verbatim", async () => {
    await startStub({
      'DELETE /volumes/v1': () => ({ status: 409, body: { error: 'Unplug it first' } }),
      'DELETE /volumes/v2': () => ({ status: 404, body: { error: 'Unknown card v2' } }),
    });
    const present = await call(volume.DELETE, 'DELETE', '/api/volumes/v1', { params: { id: 'v1' } });
    expect(present.status).toBe(409);
    expect(await present.json()).toEqual({ error: 'Unplug it first' });
    const unknown = await call(volume.DELETE, 'DELETE', '/api/volumes/v2', { params: { id: 'v2' } });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'Unknown card v2' });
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
    { route: thumbsClear.POST, upstream: 'POST /thumbs/clear', status: 204 },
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
      route: volume.DELETE,
      upstream: 'DELETE /volumes/v1',
      status: 200,
      reply: { deleted: { files: 5 } },
      params: { id: 'v1' },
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

describe('worker timeouts (R64)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // A plugin test can take seconds against a slow remote, and an unmount can exceed 10 s.
  it.each([
    { url: '/api/exporters/test', route: exportersTest.POST, upstream: 'POST /plugins/test', body: { type: 'immich', config: {} } },
    { url: '/api/notifiers/test', route: notifiersTest.POST, upstream: 'POST /plugins/test', body: { type: 'ntfy', config: {} } },
    { url: '/api/devices/fake-basic/unmount', route: unmountRoute.POST, upstream: 'POST /devices/fake-basic/unmount', params: { id: 'fake-basic' } },
    // C5-05: the worker answers after rm -r thumbs/ and an UPDATE over every row, or a card's rows are deleted.
    { url: '/api/thumbs/clear', route: thumbsClear.POST, upstream: 'POST /thumbs/clear' },
    { url: '/api/volumes/v1', route: volume.DELETE, method: 'DELETE', upstream: 'DELETE /volumes/v1', params: { id: 'v1' } },
    { url: '/api/volumes/v1/history', route: volumeHistory.DELETE, method: 'DELETE', upstream: 'DELETE /volumes/v1/history', params: { id: 'v1' } },
    // The first call starts rclone's service, which a busy PC takes seconds over; the worker waits up to 20 s for it.
    { url: '/api/rclone/remotes', route: rcloneRemotes.GET, method: 'GET', upstream: 'GET /rclone/remotes' },
  ])('$url gives the worker 30 s', async ({ url, route, upstream, body, params, method }) => {
    await startStub({ [upstream]: () => ({ status: 200, body: { ok: true, message: 'Connected' } }) });
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const res = await call(route, method ?? 'POST', url, { body, params });
    expect(res.status).toBe(200);
    expect(timeout.mock.calls).toEqual([[30_000]]);
  });

  it('keeps the 10 s default on the other routes', async () => {
    await startStub({ 'POST /jobs/12/cancel': () => ({ status: 204 }) });
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await call(cancelRoute.POST, 'POST', '/api/jobs/12/cancel', { params: { id: '12' } });
    expect(timeout.mock.calls).toEqual([[10_000]]);
  });
});

describe('plugin tests of a saved instance (R66)', () => {
  const SECRET = 'secret-1a2b';
  const MASKED = '••••1a2b';
  const schema = { type: 'object', properties: { url: { type: 'string' }, api_key: { type: 'string', secret: true } } };
  const plugin = (kind: 'exporter' | 'notifier', typeId: string): PluginDescription => ({
    kind,
    typeId,
    displayName: typeId,
    schema,
    producesLocalCopy: false,
    supportsTest: true,
    builtin: true,
  });
  const plugins = [plugin('exporter', 'immich'), plugin('exporter', 'cloud'), plugin('notifier', 'ntfy'), plugin('notifier', 'gotify')];
  const routes = [
    { url: '/api/exporters/test', route: exportersTest, kind: 'exporter', id: 'photos', type: 'immich', otherType: 'cloud', otherListId: 'phone' },
    { url: '/api/notifiers/test', route: notifiersTest, kind: 'notifier', id: 'phone', type: 'ntfy', otherType: 'gotify', otherListId: 'photos' },
  ] as const;

  beforeEach(() => {
    const doc = AppSettingsSchema.parse({
      exporters: [
        { id: 'photos', type: 'immich', name: 'Photos', config: { url: 'http://immich.lan', api_key: SECRET } },
        // A type the worker no longer describes: every string of its config counts as secret.
        { id: 'legacy', type: 'gone', name: 'Legacy', config: { token: 'tok-9876', auth: { password: 'pw-5678' }, port: 1 } },
      ],
      notifiers: [{ id: 'phone', type: 'ntfy', name: 'Phone', config: { url: 'https://ntfy.sh/aim', api_key: SECRET } }],
    });
    getDb().insert(settings).values({ key: 'app', value: JSON.stringify(doc) }).run();
  });

  const pluginStub = () =>
    startStub({
      'GET /plugins': () => ({ status: 200, body: { plugins, errors: [] } }),
      'POST /plugins/test': () => ({ status: 200, body: { ok: true, message: 'Connected' } }),
    });
  it.each(routes)('$url restores the masked secret from the stored instance $id', async ({ route, url, kind, id, type }) => {
    const s = await pluginStub();
    const res = await call(route.POST, 'POST', url, { body: { id, type, config: { url: 'http://new.lan', api_key: MASKED } } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, message: 'Connected' });
    expect(callsOf(s)).toEqual(['GET /plugins', 'POST /plugins/test']);
    expect(sentToTest(s)).toEqual({ kind, type, config: { url: 'http://new.lan', api_key: SECRET } });
  });

  it.each(routes)('$url drops the masked value when the stored instance has another type', async ({ route, url, kind, id, otherType }) => {
    const s = await pluginStub();
    const res = await call(route.POST, 'POST', url, { body: { id, type: otherType, config: { url: 'u', api_key: MASKED } } });
    expect(res.status).toBe(200);
    expect(sentToTest(s)).toEqual({ kind, type: otherType, config: { url: 'u' } });
  });

  it.each(routes)("$url looks only in its own kind's list", async ({ route, url, kind, type, otherListId }) => {
    const s = await pluginStub();
    await call(route.POST, 'POST', url, { body: { id: otherListId, type, config: { url: 'u', api_key: MASKED } } });
    expect(sentToTest(s)).toEqual({ kind, type, config: { url: 'u' } });
  });

  it.each(routes)('$url passes the config through as sent without an id', async ({ route, url, kind, type }) => {
    const s = await pluginStub();
    const config = { url: 'http://new.lan', api_key: MASKED };
    const res = await call(route.POST, 'POST', url, { body: { type, config } });
    expect(res.status).toBe(200);
    expect(callsOf(s)).toEqual(['POST /plugins/test']);
    expect(sentToTest(s)).toEqual({ kind, type, config });
  });

  it('restores every masked string of an instance whose type the worker does not describe', async () => {
    const s = await pluginStub();
    const config = { token: '••••9876', auth: { password: '••••5678' }, port: 2, extra: 'plain' };
    await call(exportersTest.POST, 'POST', '/api/exporters/test', { body: { id: 'legacy', type: 'gone', config } });
    expect(sentToTest(s)).toEqual({
      kind: 'exporter',
      type: 'gone',
      config: { token: 'tok-9876', auth: { password: 'pw-5678' }, port: 2, extra: 'plain' },
    });
  });

  it("relays the worker's answer when the test fails", async () => {
    await startStub({
      'GET /plugins': () => ({ status: 200, body: { plugins, errors: [] } }),
      'POST /plugins/test': () => ({ status: 400, body: { errors: [{ path: 'url', message: 'Required' }] } }),
    });
    const res = await call(notifiersTest.POST, 'POST', '/api/notifiers/test', { body: { id: 'phone', type: 'ntfy', config: {} } });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ errors: [{ path: 'url', message: 'Required' }] });
  });

  it("answers 503 when the worker is down for the plugin list, before any test", async () => {
    const s = await pluginStub();
    await workerToken();
    await s.close();
    const res = await call(exportersTest.POST, 'POST', '/api/exporters/test', { body: { id: 'photos', type: 'immich', config: {} } });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Import service restarting' });
  });
});
