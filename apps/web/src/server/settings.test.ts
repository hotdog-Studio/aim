import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { migrateDb, settings, users } from '@aim/core/db';
import type { PluginDescription, PluginLoadError } from '@aim/core/plugins';
import { NotifierInstanceSchema, TransformInstanceSchema, defaultSettings } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import { startStubWorker } from '../../test/stub-worker.ts';
import type { StubHandler, StubReply, StubRoutes, StubWorker } from '../../test/stub-worker.ts';
import * as route from '../app/api/settings/route.ts';
import { CSRF_HEADER, SESSION_COOKIE, createSession } from './auth.ts';
import { getDb, resetDbForTests } from './db.ts';
import { readSettingsMasked, saveSettings, settingsForPage } from './settings.ts';
import { WorkerDownError, resetWorkerClientForTests } from './worker-client.ts';

const API_KEY = 'immich-secret-1a2b';

const demo: PluginDescription = {
  kind: 'exporter',
  typeId: 'demo',
  displayName: 'Demo NAS',
  schema: z.toJSONSchema(z.object({ root: z.string(), api_key: z.string().meta({ secret: true }) }), {
    io: 'input',
  }) as Record<string, unknown>,
  producesLocalCopy: true,
  supportsTest: true,
  builtin: true,
};
const described = (kind: PluginDescription['kind'], typeId: string, config: z.ZodType): PluginDescription => ({
  kind,
  typeId,
  displayName: typeId,
  schema: z.toJSONSchema(config, { io: 'input' }) as Record<string, unknown>,
  producesLocalCopy: false,
  supportsTest: kind === 'notifier',
  builtin: true,
});
// Nested objects, an array of objects and an object that allows keys it does not list.
const deep = described(
  'exporter',
  'deep',
  z.object({
    auth: z.object({ user: z.string(), password: z.string().meta({ secret: true }) }),
    targets: z.array(z.object({ name: z.string() })),
    labels: z.looseObject({ main: z.string() }),
    tags: z.array(z.string()),
  }),
);
const plugins = [
  demo,
  deep,
  described('exporter', 'cloud', z.object({ api_key: z.string().meta({ secret: true }) })),
  described('transformer', 'convert', z.object({ profile: z.string(), quality: z.number() })),
  described('notifier', 'ntfy', z.object({ topic: z.string(), token: z.string().meta({ secret: true }) })),
  described('source', 'remote', z.object({ host: z.string(), password: z.string().meta({ secret: true }) })),
  described('source', 'block', z.object({})),
];
const loadError: PluginLoadError = { file: '/config/plugins/broken.mjs', error: 'Unexpected token' };

const nas = { id: 'nas', type: 'demo', name: 'NAS', enabled: true, order: 0, config: { root: '/mnt/nas', api_key: API_KEY } };
// An instance whose type no plugin describes any more (its drop-in file was removed).
const old = {
  id: 'old',
  type: 'gone',
  name: 'Old',
  enabled: false,
  order: 1,
  config: {
    url: 'http://old.lan',
    token: 'tok-9876',
    port: 8080,
    auth: { user: 'admin', password: 'pw-5678' },
    headers: ['Bearer abc-4321'],
  },
};
/** `old.config` as GET answers it: every string at any depth masked. */
const oldMasked = {
  url: '••••.lan',
  token: '••••9876',
  port: 8080,
  auth: { user: '••••dmin', password: '••••5678' },
  headers: ['••••4321'],
};
const storedDoc = (): AppSettings => ({ ...defaultSettings(), exporters: [structuredClone(nas), structuredClone(old)] });
const withTransformAndNotifier = (): AppSettings => ({
  ...storedDoc(),
  transforms: [{ ...TransformInstanceSchema.parse({ id: 'jpg', type: 'convert', name: 'JPG' }), config: { profile: 'srgb-small', quality: 90 } }],
  notifiers: [{ ...NotifierInstanceSchema.parse({ id: 'phone', type: 'ntfy', name: 'Phone' }), config: { topic: 'aim-alerts', token: 'tok-wxyz' } }],
});

const withSource = (): AppSettings => ({
  ...storedDoc(),
  sources: [{ id: 'studio', type: 'remote', name: 'Studio NAS', enabled: true, config: { host: 'nas.lan', password: 'pw-secret-1234' } }],
});

/** The validate stub rejects a document whose first exporter config carries `reject: true`. */
const rejection = { path: 'exporters.0.config.reject', message: 'rejected' };
const marksRejection = (body: unknown): boolean =>
  (body as { exporters?: Array<{ config?: { reject?: unknown } }> }).exporters?.[0]?.config?.reject === true;

/** A worker that dies mid-request: the connection is dropped before any answer. */
const hangUp: StubHandler = (req) => {
  req.socket.destroy();
  return { status: 500 };
};

let stub: StubWorker | undefined;
let dbDir: string;
let cookie: string;
let csrf: string;

async function startStub(overrides: StubRoutes = {}): Promise<StubWorker> {
  stub = await startStubWorker({
    'GET /plugins': () => ({ status: 200, body: { plugins, errors: [loadError] } }),
    'POST /settings/validate': (_req, body) => ({
      status: 200,
      body: { errors: marksRejection(body) ? [rejection] : [] },
    }),
    'POST /settings/reload': () => ({ status: 204 }),
    'POST /settings/tool-warnings': () => ({ status: 200, body: { warnings: [] } }),
    ...overrides,
  });
  vi.stubEnv('AIM_WORKER_URL', stub.url);
  vi.stubEnv('AIM_CONFIG_DIR', stub.configDir);
  return stub;
}

const writeRow = (doc: unknown, revision = 0): void => {
  getDb().insert(settings).values({ key: 'app', value: JSON.stringify(doc), revision }).run();
};
const rowText = (): string | undefined => getDb().select().from(settings).get()?.value;
const revisionOf = (): number | undefined => getDb().select().from(settings).get()?.revision;
const row = (): unknown => JSON.parse(rowText() ?? 'null');
const callsOf = (s: StubWorker) => s.calls.map((c) => `${c.method} ${c.path}`);

interface CallOpts {
  body?: unknown;
  /** false sends no X-AIM-CSRF header. */
  csrf?: boolean;
  /** false sends no session cookie. */
  session?: boolean;
}

function call(method: 'GET' | 'PUT', o: CallOpts = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (o.session !== false) headers.cookie = cookie;
  if (o.csrf !== false) headers[CSRF_HEADER] = csrf;
  const init: RequestInit = { method, headers };
  if (o.body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(o.body);
  }
  return route[method](new Request('http://localhost/api/settings', init), { params: Promise.resolve({}) });
}

beforeEach(async () => {
  // The database lives apart from the stub's config dir, which close() removes.
  dbDir = await mkdtemp(path.join(tmpdir(), 'aim-web-settings-'));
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
  vi.restoreAllMocks();
  await stub?.close();
  stub = undefined;
  resetWorkerClientForTests();
  resetDbForTests();
  vi.unstubAllEnvs();
  await rm(dbDir, { recursive: true, force: true });
});

describe('readSettingsMasked', () => {
  it("masks each secret by its type's schema and returns the plugin list and load errors", async () => {
    const s = await startStub();
    writeRow(storedDoc());
    const read = await readSettingsMasked(getDb());
    expect(read.settings.exporters[0]).toEqual({ ...nas, config: { root: '/mnt/nas', api_key: '••••1a2b' } });
    expect(read.settings.general).toEqual(defaultSettings().general);
    expect(read.plugins).toEqual(plugins);
    expect(read.plugin_errors).toEqual([loadError]);
    expect(callsOf(s)).toEqual(['GET /plugins']);
  });

  it('masks every string at any depth of an instance whose type is unknown', async () => {
    await startStub();
    writeRow(storedDoc());
    const read = await readSettingsMasked(getDb());
    expect(read.settings.exporters[1]).toEqual({ ...old, config: oldMasked });
    const text = JSON.stringify(read);
    for (const secret of [API_KEY, 'tok-9876', 'pw-5678', 'Bearer abc-4321']) expect(text).not.toContain(secret);
  });

  it('masks transform and notifier instances by the schema of their own kind', async () => {
    await startStub();
    writeRow(withTransformAndNotifier());
    const read = await readSettingsMasked(getDb());
    expect(read.settings.transforms[0]?.config).toEqual({ profile: 'srgb-small', quality: 90 });
    expect(read.settings.notifiers[0]?.config).toEqual({ topic: 'aim-alerts', token: '••••wxyz' });
  });

  it('masks source instances by the schema of their own kind', async () => {
    await startStub();
    writeRow(withSource());
    const read = await readSettingsMasked(getDb());
    expect(read.settings.sources[0]?.config).toEqual({ host: 'nas.lan', password: '••••1234' });
  });

  it('never sends a source secret to the browser', async () => {
    await startStub();
    writeRow(withSource());
    expect(JSON.stringify(await readSettingsMasked(getDb()))).not.toContain('pw-secret');
  });

  it('reads the defaults before the worker has seeded the row', async () => {
    await startStub();
    expect((await readSettingsMasked(getDb())).settings).toEqual(defaultSettings());
  });

  it("drops config keys a known type's schema does not declare, at every depth it declares", async () => {
    await startStub();
    const doc = withTransformAndNotifier();
    doc.exporters[0]!.config = { ...nas.config, legacy_token: 'stray-7777' };
    doc.exporters.push({
      id: 'deep',
      type: 'deep',
      name: 'Deep',
      enabled: true,
      order: 2,
      config: {
        auth: { user: 'u', password: 'pw-1234', session: 'stray-5555' },
        targets: [{ name: 'a', key: 'stray-4444' }, 'not-an-object'],
        labels: { main: 'm', extra: 'kept' }, // the schema allows keys it does not list
        tags: ['x'],
        dropped: { nested: 'stray-3333' },
      },
    });
    doc.transforms[0]!.config = { ...doc.transforms[0]!.config, cache: 'stray-2222' };
    doc.notifiers[0]!.config = { ...doc.notifiers[0]!.config, password: 'stray-1111' };
    writeRow(doc);
    const read = await readSettingsMasked(getDb());
    expect(read.settings.exporters.map((e) => e.config)).toEqual([
      { root: '/mnt/nas', api_key: '••••1a2b' },
      oldMasked, // an unknown type keeps every key, masked (UNKNOWN_CONFIG_SCHEMA)
      {
        auth: { user: 'u', password: '••••1234' },
        targets: [{ name: 'a' }, 'not-an-object'],
        labels: { main: 'm', extra: 'kept' },
        tags: ['x'],
      },
    ]);
    expect(read.settings.transforms[0]?.config).toEqual({ profile: 'srgb-small', quality: 90 });
    expect(read.settings.notifiers[0]?.config).toEqual({ topic: 'aim-alerts', token: '••••wxyz' });
    expect(JSON.stringify(read)).not.toContain('stray-');
  });

  it('lets the next save drop the undeclared keys it no longer returns', async () => {
    await startStub();
    writeRow({ ...storedDoc(), exporters: [{ ...nas, config: { ...nas.config, legacy_token: 'stray-7777' } }] });
    const { settings: masked } = await readSettingsMasked(getDb());
    expect(await saveSettings(getDb(), masked)).toEqual({ ok: true, reloaded: true, revision: 1 });
    expect((row() as AppSettings).exporters[0]?.config).toEqual(nas.config);
  });
});

describe('settingsForPage (R79)', () => {
  it('is the masked settings while the worker answers', async () => {
    await startStub();
    writeRow(storedDoc());
    expect(await settingsForPage(getDb())).toEqual(await readSettingsMasked(getDb()));
  });

  it('is null when the worker is down or answers an error, since nothing can be masked', async () => {
    const s = await startStub({ 'GET /plugins': () => ({ status: 500, body: { error: 'boom' } }) });
    writeRow(storedDoc());
    expect(await settingsForPage(getDb())).toBeNull();
    await s.close();
    expect(await settingsForPage(getDb())).toBeNull();
  });

  it('lets any other failure through', async () => {
    await startStub();
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('unexpected'));
    try {
      await expect(settingsForPage(getDb())).rejects.toThrow('unexpected');
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('saveSettings', () => {
  it('stores the original key when the masked value comes back', async () => {
    const s = await startStub();
    writeRow(storedDoc());
    const { settings: masked } = await readSettingsMasked(getDb());
    s.calls.length = 0;
    expect(await saveSettings(getDb(), masked)).toEqual({ ok: true, reloaded: true, revision: 1 });
    expect(row()).toEqual(storedDoc());
    expect(s.calls[1]?.body).toEqual(storedDoc()); // the worker validates the merged document
  });

  it('restores transform and notifier secrets by the schema of their own kind', async () => {
    await startStub();
    writeRow(withTransformAndNotifier());
    const { settings: masked } = await readSettingsMasked(getDb());
    expect(await saveSettings(getDb(), masked)).toEqual({ ok: true, reloaded: true, revision: 1 });
    expect(row()).toEqual(withTransformAndNotifier());
  });

  it('restores a source secret from the stored instance', async () => {
    await startStub();
    writeRow(withSource());
    const { settings: masked } = await readSettingsMasked(getDb());
    expect(await saveSettings(getDb(), masked)).toEqual({ ok: true, reloaded: true, revision: 1 });
    expect((row() as AppSettings).sources[0]?.config).toEqual({ host: 'nas.lan', password: 'pw-secret-1234' });
  });

  it('has the worker validate the sources it saves, and answers its field errors without writing', async () => {
    const dirError = { path: 'sources.0.config.dir', message: 'Inside the drop folder' };
    const s = await startStub({ 'POST /settings/validate': () => ({ status: 200, body: { errors: [dirError] } }) });
    writeRow(storedDoc());
    const incoming = { ...storedDoc(), sources: [{ id: 'inbox', type: 'drop', name: 'Inbox', enabled: true, config: { dir: '/import/in' } }] };
    expect(await saveSettings(getDb(), incoming)).toEqual({ ok: false, errors: [dirError] });
    expect(s.calls[1]?.body).toEqual(incoming);
    expect(row()).toEqual(storedDoc());
  });

  it('stores a new key typed over the mask, and the other fields as sent', async () => {
    await startStub();
    writeRow(storedDoc());
    const incoming = storedDoc();
    incoming.exporters[0]!.config = { root: '/mnt/other', api_key: 'brand-new-key' };
    expect(await saveSettings(getDb(), incoming)).toEqual({ ok: true, reloaded: true, revision: 1 });
    expect(row()).toEqual(incoming);
  });

  it('restores the masked strings of an unknown-type instance at any depth from the stored one', async () => {
    await startStub();
    writeRow(storedDoc());
    const incoming = storedDoc();
    incoming.exporters[1]!.config = { ...structuredClone(oldMasked), port: 9090, headers: ['••••4321', 'X-Plain: yes'] };
    expect(await saveSettings(getDb(), incoming)).toEqual({ ok: true, reloaded: true, revision: 1 });
    expect((row() as typeof incoming).exporters[1]!.config).toEqual({
      ...old.config,
      port: 9090,
      headers: ['Bearer abc-4321', 'X-Plain: yes'],
    });
  });

  it('never stores a masked value for a new instance, which has nothing to restore from', async () => {
    await startStub();
    writeRow(storedDoc());
    const incoming = storedDoc();
    incoming.exporters.push(
      { ...structuredClone(nas), id: 'copy', name: 'Copy', config: { root: '/mnt/c', api_key: '••••1a2b' } },
      {
        ...structuredClone(old),
        id: 'fresh',
        name: 'Fresh',
        config: { host: 'h.lan', token: '••••9876', auth: { password: '••••5678' }, headers: ['••••4321', 'X-Plain: yes'] },
      },
    );
    expect(await saveSettings(getDb(), incoming)).toEqual({ ok: true, reloaded: true, revision: 1 });
    const saved = (row() as typeof incoming).exporters;
    expect(saved[2]!.config).toEqual({ root: '/mnt/c' });
    expect(saved[3]!.config).toEqual({ host: 'h.lan', auth: {}, headers: ['X-Plain: yes'] });
  });

  it("restores nothing from an instance whose type changed: another type's secret is never copied in", async () => {
    await startStub();
    writeRow(storedDoc());
    const incoming = storedDoc();
    incoming.exporters[0] = { ...structuredClone(nas), type: 'cloud', config: { api_key: '••••1a2b' } };
    incoming.exporters[1] = { ...structuredClone(old), type: 'vanished', config: { token: '••••9876', port: 8080 } };
    expect(await saveSettings(getDb(), incoming)).toEqual({ ok: true, reloaded: true, revision: 1 });
    const saved = (row() as typeof incoming).exporters;
    expect(saved.map((e) => [e.type, e.config])).toEqual([
      ['cloud', {}],
      ['vanished', { port: 8080 }],
    ]);
  });

  it('inserts the row when the worker has not seeded it yet', async () => {
    const s = await startStub();
    expect(rowText()).toBeUndefined();
    expect(await saveSettings(getDb(), { general: { auto_import: false } })).toEqual({ ok: true, reloaded: true, revision: 1 });
    expect(row()).toEqual({ ...defaultSettings(), general: { ...defaultSettings().general, auto_import: false } });
    expect(callsOf(s)).toEqual(['GET /plugins', 'POST /settings/validate', 'POST /settings/reload', 'POST /settings/tool-warnings']);
  });

  it('reports a reload the worker missed apart: the document is written, reloaded: false (R85)', async () => {
    const s = await startStub({ 'POST /settings/reload': hangUp });
    writeRow(storedDoc());
    const incoming = { ...storedDoc(), general: { ...defaultSettings().general, thumbnails: false } };
    expect(await saveSettings(getDb(), incoming)).toEqual({ ok: true, reloaded: false, revision: 1 });
    expect(row()).toEqual(incoming);
    expect(callsOf(s)).toEqual(['GET /plugins', 'POST /settings/validate', 'POST /settings/reload']);
  });

  it.each([
    { down: 'GET /plugins', calls: ['GET /plugins'] },
    { down: 'POST /settings/validate', calls: ['GET /plugins', 'POST /settings/validate'] },
  ])('throws WorkerDownError and writes nothing when the worker is down for $down', async ({ down, calls }) => {
    const s = await startStub({ [down]: hangUp });
    writeRow(storedDoc());
    const incoming = { ...storedDoc(), general: { ...defaultSettings().general, thumbnails: false } };
    await expect(saveSettings(getDb(), incoming)).rejects.toBeInstanceOf(WorkerDownError);
    expect(row()).toEqual(storedDoc());
    expect(callsOf(s)).toEqual(calls);
  });

  it.each([
    { reply: 'a 500', answer: (): StubReply => ({ status: 500, body: { error: 'boom' } }), logged: 'boom' },
    { reply: 'a 401 for the token', answer: (): StubReply => ({ status: 401, body: { error: 'unauthorized' } }), logged: 'rejected the worker token' },
  ])('answers reloaded: false for $reply to the reload too, and logs it: the row is written, so the save is no failure (R85)', async ({ answer, logged }) => {
    await startStub({ 'POST /settings/reload': answer });
    const logs = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    writeRow(storedDoc());
    const incoming = { ...storedDoc(), general: { ...defaultSettings().general, thumbnails: false } };
    expect(await saveSettings(getDb(), incoming)).toEqual({ ok: true, reloaded: false, revision: 1 });
    expect(row()).toEqual(incoming);
    expect(logs).toHaveBeenCalledOnce();
    expect(String(logs.mock.calls[0]?.join(' '))).toContain(logged);
  });

  it('answers reloaded: false for a reload that fails any other way, and logs why', async () => {
    await startStub();
    const logs = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    writeRow(storedDoc());
    const incoming = { ...storedDoc(), general: { ...defaultSettings().general, thumbnails: false } };
    const realFetch = globalThis.fetch;
    // GET /plugins and validate reach the stub; the reload meets a bug, not the worker.
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) =>
      String(input).endsWith('/settings/reload') ? Promise.reject(new Error('unexpected')) : realFetch(input, init),
    );
    expect(await saveSettings(getDb(), incoming)).toEqual({ ok: true, reloaded: false, revision: 1 });
    expect(row()).toEqual(incoming);
    expect(String(logs.mock.calls[0]?.join(' '))).toContain('unexpected');
  });

  it('answers the schema errors with dotted paths and never calls the worker', async () => {
    const s = await startStub();
    const result = await saveSettings(getDb(), { general: { poll_interval_s: 99 }, exporters: [{ id: 'x' }] });
    expect(result).toEqual({
      ok: false,
      errors: [
        { path: 'general.poll_interval_s', message: expect.any(String) },
        { path: 'exporters.0.type', message: expect.any(String) },
        { path: 'exporters.0.name', message: expect.any(String) },
      ],
    });
    expect(s.calls).toEqual([]);
  });
});

describe('/api/settings', () => {
  it('runs on the nodejs runtime', () => {
    expect(route.runtime).toBe('nodejs');
  });

  it('GET answers the masked settings, the plugins and their load errors', async () => {
    await startStub();
    writeRow(storedDoc());
    const res = await call('GET');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { settings: { exporters: Array<{ config: unknown }> }; plugins: unknown; plugin_errors: unknown };
    expect(body.settings.exporters[0]?.config).toEqual({ root: '/mnt/nas', api_key: '••••1a2b' });
    expect(body.plugins).toEqual(plugins);
    expect(body.plugin_errors).toEqual([loadError]);
  });

  it('GET answers 503 when the worker is down for the plugin list: nothing can be masked without it', async () => {
    await startStub({ 'GET /plugins': hangUp });
    writeRow(storedDoc());
    const res = await call('GET');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Import service restarting' });
  });

  it('GET answers the worker’s own error status when it refuses the plugin list', async () => {
    await startStub({ 'GET /plugins': () => ({ status: 500, body: { error: 'boom' } }) });
    writeRow(storedDoc());
    const res = await call('GET');
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain(API_KEY);
  });

  it('reads a corrupt row as the defaults, and a PUT writes a good document over it', async () => {
    const s = await startStub();
    getDb().insert(settings).values({ key: 'app', value: '{"general": {"auto_import": ' }).run();
    const read = await call('GET');
    expect(read.status).toBe(200);
    expect(((await read.json()) as { settings: AppSettings }).settings).toEqual(defaultSettings());
    const incoming = { ...defaultSettings(), general: { ...defaultSettings().general, auto_import: false } };
    const put = await call('PUT', { body: incoming });
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ ok: true, reloaded: true, revision: 1 });
    expect(row()).toEqual(incoming);
    expect(callsOf(s)).toEqual(['GET /plugins', 'GET /plugins', 'POST /settings/validate', 'POST /settings/reload', 'POST /settings/tool-warnings']);
  });

  it('reads a row that is valid JSON but not a settings document as the defaults, field by field', async () => {
    await startStub();
    writeRow({ general: { auto_import: 'yes', poll_interval_s: 7 }, exporters: 'none' });
    const read = (await (await call('GET')).json()) as { settings: AppSettings };
    expect(read.settings.general).toEqual({ ...defaultSettings().general, poll_interval_s: 7 });
    expect(read.settings.exporters).toEqual([]);
  });

  it('GET and PUT answer 401 without a session and never call the worker', async () => {
    const s = await startStub();
    expect((await call('GET', { session: false })).status).toBe(401);
    expect((await call('PUT', { session: false, body: storedDoc() })).status).toBe(401);
    expect(s.calls).toEqual([]);
    expect(rowText()).toBeUndefined();
  });

  it('PUT answers 403 without X-AIM-CSRF and never calls the worker', async () => {
    const s = await startStub();
    const res = await call('PUT', { csrf: false, body: storedDoc() });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'CSRF token mismatch' });
    expect(s.calls).toEqual([]);
    expect(rowText()).toBeUndefined();
  });

  it('PUT keeps the stored key for the masked value: one validate, then one reload', async () => {
    const s = await startStub();
    writeRow(storedDoc());
    const { settings: masked } = (await (await call('GET')).json()) as { settings: unknown };
    s.calls.length = 0;
    const res = await call('PUT', { body: masked });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, reloaded: true, revision: 1 });
    expect(row()).toEqual(storedDoc());
    expect(callsOf(s)).toEqual(['GET /plugins', 'POST /settings/validate', 'POST /settings/reload', 'POST /settings/tool-warnings']);
  });

  it('answers the worker’s tool warnings with a save, after the reload; none when it has none (Task 190)', async () => {
    const lines = ['DNG is on but needs dnglab, which is not installed.'];
    const s = await startStub({ 'POST /settings/tool-warnings': () => ({ status: 200, body: { warnings: lines } }) });
    writeRow(storedDoc());
    const incoming = { ...storedDoc(), general: { ...defaultSettings().general, thumbnails: false } };
    expect(await saveSettings(getDb(), incoming)).toEqual({ ok: true, reloaded: true, revision: 1, warnings: lines });
    expect(callsOf(s)).toEqual(['GET /plugins', 'POST /settings/validate', 'POST /settings/reload', 'POST /settings/tool-warnings']);
    expect(s.calls.at(-1)?.body).toEqual(expect.objectContaining({ general: expect.objectContaining({ thumbnails: false }) }));
  });

  it('PUT answers the warnings next to ok; a worker that cannot say leaves the save as it was (Task 190)', async () => {
    const lines = ['Panorama is on but needs cpfind, which is not installed.'];
    await startStub({ 'POST /settings/tool-warnings': () => ({ status: 200, body: { warnings: lines } }) });
    writeRow(storedDoc());
    const { settings: masked } = (await (await call('GET')).json()) as { settings: unknown };
    expect(await (await call('PUT', { body: masked })).json()).toEqual({ ok: true, reloaded: true, revision: 1, warnings: lines });
    await stub?.close();
    await startStub({ 'POST /settings/tool-warnings': () => ({ status: 500, body: { error: 'boom' } }) });
    const again = await call('PUT', { body: masked });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true, reloaded: true, revision: 2 });
  });

  it('lets an unexpected failure of the warnings call be seen in the log, the way a failed reload is; the save stands (Task 190)', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await startStub({ 'POST /settings/tool-warnings': () => ({ status: 500, body: { error: 'boom' } }) });
    writeRow(storedDoc());
    const incoming = { ...storedDoc(), general: { ...defaultSettings().general, thumbnails: false } };
    expect(await saveSettings(getDb(), incoming)).toEqual({ ok: true, reloaded: true, revision: 1 });
    expect(logged).toHaveBeenCalledTimes(1);
    expect(String(logged.mock.calls[0]?.[0])).toContain('tool warnings');
  });

  it('logs nothing when the worker is simply down for the warnings call (Task 190)', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await startStub({ 'POST /settings/tool-warnings': hangUp });
    writeRow(storedDoc());
    const incoming = { ...storedDoc(), general: { ...defaultSettings().general, thumbnails: false } };
    expect(await saveSettings(getDb(), incoming)).toEqual({ ok: true, reloaded: true, revision: 1 });
    expect(logged).not.toHaveBeenCalled();
  });

  it('asks for no warnings when the reload missed, and ignores an answer that is not a list of lines (Task 190)', async () => {
    const s = await startStub({ 'POST /settings/reload': hangUp, 'POST /settings/tool-warnings': () => ({ status: 200, body: { warnings: ['x'] } }) });
    writeRow(storedDoc());
    const incoming = { ...storedDoc(), general: { ...defaultSettings().general, thumbnails: false } };
    expect(await saveSettings(getDb(), incoming)).toEqual({ ok: true, reloaded: false, revision: 1 });
    expect(callsOf(s)).not.toContain('POST /settings/tool-warnings');
    await s.close();
    await startStub({ 'POST /settings/tool-warnings': () => ({ status: 200, body: { warnings: ['ok line', 4, null] } }) });
    expect(await saveSettings(getDb(), { ...incoming, general: { ...incoming.general, thumbnails: true } })).toEqual({ ok: true, reloaded: true, revision: 2, warnings: ['ok line'] });
  });

  it('PUT answers 400 with the field path for poll_interval_s 99 and the worker sees no reload', async () => {
    const s = await startStub();
    writeRow(storedDoc());
    const res = await call('PUT', { body: { ...storedDoc(), general: { poll_interval_s: 99 } } });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'validation',
      errors: [{ path: 'general.poll_interval_s', message: expect.any(String) }],
    });
    expect(s.calls).toEqual([]); // no validate, and so no reload
    expect(row()).toEqual(storedDoc());
  });

  it("PUT answers 400 with the worker's validation errors and writes nothing", async () => {
    const s = await startStub();
    writeRow(storedDoc());
    const incoming = storedDoc();
    incoming.exporters[0]!.config = { ...nas.config, reject: true };
    const res = await call('PUT', { body: incoming });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'validation', errors: [rejection] });
    expect(row()).toEqual(storedDoc());
    expect(callsOf(s)).toEqual(['GET /plugins', 'POST /settings/validate']);
  });

  it('PUT answers 503 and leaves the row unchanged when the worker goes down during validate', async () => {
    await startStub({ 'POST /settings/validate': hangUp });
    writeRow(storedDoc());
    const res = await call('PUT', { body: { ...storedDoc(), general: { auto_import: false } } });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Import service restarting' });
    expect(row()).toEqual(storedDoc());
  });

  it('PUT answers 503 and leaves the row unchanged when the worker is down for the plugin list', async () => {
    await startStub({ 'GET /plugins': hangUp });
    writeRow(storedDoc());
    const res = await call('PUT', { body: { ...storedDoc(), general: { auto_import: false } } });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Import service restarting' });
    expect(row()).toEqual(storedDoc());
  });

  it('PUT answers 200 reloaded: false when the reload fails, the row keeps the new document, and a retry reloads (R85)', async () => {
    let reloadUp = false;
    const s = await startStub({
      'POST /settings/reload': (req, body) => (reloadUp ? { status: 204 } : hangUp(req, body)),
    });
    writeRow(storedDoc());
    const incoming = { ...storedDoc(), general: { ...defaultSettings().general, auto_import: false } };
    const res = await call('PUT', { body: incoming });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, reloaded: false, revision: 1 });
    expect(row()).toEqual(incoming);
    reloadUp = true;
    const retry = await call('PUT', { body: incoming });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ ok: true, reloaded: true, revision: 2 });
    expect(row()).toEqual(incoming);
    expect(callsOf(s).filter((c) => c === 'POST /settings/reload')).toHaveLength(2);
  });
});

describe('the settings revision (Task 134b)', () => {
  const edited = (): AppSettings => ({ ...storedDoc(), general: { ...defaultSettings().general, thumbnails: false } });
  /** A write by someone else while this save waits on the worker: the stored document moves on. */
  const moveRow = (): void => {
    getDb()
      .update(settings)
      .set({ value: JSON.stringify({ ...storedDoc(), general: { ...defaultSettings().general, auto_import: false } }), revision: 7 })
      .run();
  };

  it('reads the stored revision with the masked document: 0 before any row, then the row’s', async () => {
    await startStub();
    expect((await readSettingsMasked(getDb())).revision).toBe(0);
    writeRow(storedDoc(), 4);
    expect((await readSettingsMasked(getDb())).revision).toBe(4);
  });

  it('writes a save of the current revision and bumps it by one', async () => {
    const s = await startStub();
    writeRow(storedDoc(), 3);
    expect(await saveSettings(getDb(), { ...edited(), revision: 3 })).toEqual({ ok: true, reloaded: true, revision: 4 });
    expect(row()).toEqual(edited()); // the revision is the column's, never part of the document
    expect(revisionOf()).toBe(4);
    expect(callsOf(s)).toEqual(['GET /plugins', 'POST /settings/validate', 'POST /settings/reload', 'POST /settings/tool-warnings']);
    expect(s.calls[1]?.body).toEqual(edited()); // nor does the worker see it
  });

  it('answers a stale revision with the current masked document and revision, writing nothing and calling no validate or reload', async () => {
    const s = await startStub();
    writeRow(storedDoc(), 5);
    const result = await saveSettings(getDb(), { ...edited(), revision: 4 });
    expect(result).toEqual({
      ok: false,
      stale: true,
      settings: (await readSettingsMasked(getDb())).settings,
      revision: 5,
    });
    expect(JSON.stringify(result)).not.toContain(API_KEY);
    expect(row()).toEqual(storedDoc());
    expect(revisionOf()).toBe(5);
    expect(callsOf(s).filter((c) => c !== 'GET /plugins')).toEqual([]);
  });

  it('answers a revision ahead of the stored one as stale too', async () => {
    await startStub();
    writeRow(storedDoc(), 2);
    expect(await saveSettings(getDb(), { ...edited(), revision: 3 })).toMatchObject({ ok: false, stale: true, revision: 2 });
    expect(row()).toEqual(storedDoc());
  });

  it('keeps today’s unconditional write for a save without a revision, and bumps the revision', async () => {
    await startStub();
    writeRow(storedDoc(), 9);
    expect(await saveSettings(getDb(), edited())).toEqual({ ok: true, reloaded: true, revision: 10 });
    expect(row()).toEqual(edited());
  });

  it('writes revision 1 into a missing row for revision 0 and calls revision 3 stale there (current 0)', async () => {
    await startStub();
    expect(await saveSettings(getDb(), { ...edited(), revision: 3 })).toMatchObject({ ok: false, stale: true, revision: 0 });
    expect(rowText()).toBeUndefined();
    expect(await saveSettings(getDb(), { ...edited(), revision: 0 })).toEqual({ ok: true, reloaded: true, revision: 1 });
    expect(revisionOf()).toBe(1);
  });

  it.each([-1, 1.5, '1', null, Number.NaN])('refuses the revision %j as a field error, before any worker call', async (bad) => {
    const s = await startStub();
    writeRow(storedDoc(), 1);
    expect(await saveSettings(getDb(), { ...edited(), revision: bad })).toEqual({
      ok: false,
      errors: [{ path: 'revision', message: 'Must be a non-negative integer' }],
    });
    expect(s.calls).toEqual([]);
    expect(row()).toEqual(storedDoc());
  });

  it('closes the window after the worker’s validate: a row that moved meanwhile makes the write fail as stale, with no reload', async () => {
    const s = await startStub({
      'POST /settings/validate': () => {
        moveRow();
        return { status: 200, body: { errors: [] } };
      },
    });
    writeRow(storedDoc(), 3);
    const result = await saveSettings(getDb(), { ...edited(), revision: 3 });
    expect(result).toMatchObject({ ok: false, stale: true, revision: 7 });
    expect((result as { settings: AppSettings }).settings.general.auto_import).toBe(false);
    expect(revisionOf()).toBe(7); // the other writer's, untouched
    expect((row() as AppSettings).general.thumbnails).toBe(true);
    expect(callsOf(s)).not.toContain('POST /settings/reload');
  });

  it('closes the same window for a missing row that appears meanwhile (revision 0)', async () => {
    await startStub({
      'POST /settings/validate': () => {
        writeRow(storedDoc(), 1);
        return { status: 200, body: { errors: [] } };
      },
    });
    expect(await saveSettings(getDb(), { ...edited(), revision: 0 })).toMatchObject({ ok: false, stale: true, revision: 1 });
    expect(row()).toEqual(storedDoc());
  });

  describe('over HTTP', () => {
    it('GET answers the revision beside the document, the plugins and their errors', async () => {
      await startStub();
      writeRow(storedDoc(), 6);
      const body = (await (await call('GET')).json()) as { revision: number };
      expect(body.revision).toBe(6);
    });

    it('PUT answers 409 { error: "stale", settings, revision } for a revision that is behind', async () => {
      const s = await startStub();
      writeRow(storedDoc(), 6);
      const res = await call('PUT', { body: { ...edited(), revision: 5 } });
      expect(res.status).toBe(409);
      const body = (await res.json()) as { error: string; settings: AppSettings; revision: number };
      expect(body.error).toBe('stale');
      expect(body.revision).toBe(6);
      expect(body.settings.exporters[0]?.config).toEqual({ root: '/mnt/nas', api_key: '••••1a2b' });
      expect(JSON.stringify(body)).not.toContain(API_KEY);
      expect(row()).toEqual(storedDoc());
      expect(callsOf(s)).not.toContain('POST /settings/reload');
    });

    it('PUT answers 200 with the new revision for the current one, and 409 for the same body sent again', async () => {
      await startStub();
      writeRow(storedDoc(), 6);
      const res = await call('PUT', { body: { ...edited(), revision: 6 } });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, reloaded: true, revision: 7 });
      expect((await call('PUT', { body: { ...edited(), revision: 6 } })).status).toBe(409);
    });

    it('PUT answers 400 for a revision that is not a non-negative integer', async () => {
      await startStub();
      writeRow(storedDoc(), 6);
      const res = await call('PUT', { body: { ...edited(), revision: -2 } });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'validation', errors: [{ path: 'revision', message: 'Must be a non-negative integer' }] });
    });
  });
});
