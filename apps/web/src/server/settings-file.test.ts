import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { z } from 'zod';
import { migrateDb, users } from '@aim/core/db';
import type { PluginDescription } from '@aim/core/plugins';
import { currentPlatform } from '@aim/core/platform';
import { AppSettingsSchema } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import { SettingsFileHeadSchema, readSettingsFile } from '@aim/core/settings-file';
import { startStubWorker } from '../../test/stub-worker.ts';
import type { StubHandler, StubRoutes, StubWorker } from '../../test/stub-worker.ts';
import * as applyRoute from '../app/api/settings/file/apply/route.ts';
import * as readRoute from '../app/api/settings/file/read/route.ts';
import * as saveRoute from '../app/api/settings/file/route.ts';
import { CSRF_HEADER, SESSION_COOKIE, createSession } from './auth.ts';
import { getDb, resetDbForTests } from './db.ts';
import { readStoredSettings } from './queries.ts';
import { unlockBody } from './settings-lock.ts';
import { WEB_DOC, loadYaml } from '@test/helpers/openapi-docs.ts';

const SECRET = 'fixture-secret-7f3a';
const TYPED = 'typed-secret-9c1d';
const PASSWORD = 'correct horse battery';
const LEAKS = [SECRET, TYPED, '••••'];
/** The token a hook address carries, and an ntfy topic: neither is marked a secret, and both work as a password. */
const TOKEN = 'hook-token-b81e';
const TOPIC = 'topic-name-5c0a';

const described = (kind: PluginDescription['kind'], typeId: string, config: z.ZodType): PluginDescription => ({
  kind,
  typeId,
  displayName: typeId,
  schema: z.toJSONSchema(config, { io: 'input' }) as Record<string, unknown>,
  producesLocalCopy: false,
  supportsTest: false,
  builtin: true,
});
const plugins = [
  described('exporter', 'immich', z.object({ url: z.string(), api_key: z.string().min(1).meta({ secret: true }) })),
  described('exporter', 'restic', z.object({ repo: z.string().meta({ widget: 'dir' }), password: z.string().optional().meta({ secret: true }) })),
  described('exporter', 'folder', z.object({ root: z.string().meta({ widget: 'dir' }) })),
  described('exporter', 'mirror', z.object({ root: z.string().meta({ widget: 'dir' }), repo: z.string().meta({ widget: 'dir' }) })),
  described('transformer', 'convert', z.object({ profile: z.string() })),
  described('notifier', 'webhook', z.object({ url: z.string(), headers: z.record(z.string(), z.string()).default({}).meta({ secret: true }) })),
  described('source', 'block', z.object({})),
  described('exporter', 'webhook', z.object({ url: z.string().meta({ title: 'URL', omit_from_file: true }), token: z.string().optional().meta({ secret: true }) })),
  described('notifier', 'ntfy', z.object({ server: z.string().default('https://ntfy.sh'), topic: z.string().min(1).meta({ title: 'Topic', omit_from_file: true }) })),
  described('source', 'drop', z.object({ dir: z.string().meta({ widget: 'dir' }), after_import: z.enum(['keep', 'move', 'delete']).default('keep') })),
];

const exporter = (id: string, type: string, name: string, order: number, config: Record<string, unknown>) => ({ id, type, name, enabled: true, order, config });
const immichHome = exporter('immich-home', 'immich', 'Immich (home)', 0, { url: 'http://immich.lan', api_key: SECRET });
const resticB = exporter('restic-b', 'restic', 'Backup (restic)', 1, { repo: '/backups', password: SECRET });
const nas = exporter('nas', 'folder', 'NAS folder', 2, { root: '/mnt/nas' });
const hook = { id: 'hook', type: 'webhook', name: 'Phone', enabled: true, config: { url: 'http://hook.lan', headers: { authorization: SECRET } } };
const hookAddress = `https://hook.lan/api/webhook/${TOKEN}?token=${TOKEN}`;
const webhookHook = exporter('webhook-hook', 'webhook', 'Home hook', 6, { url: hookAddress });
const ntfyPhone = { id: 'ntfy-phone', type: 'ntfy', name: 'Phone alerts', enabled: true, config: { server: 'https://ntfy.sh', topic: TOPIC } };
const dropSource = (id: string, name: string, config: Record<string, unknown>) => ({ id, type: 'drop', name, enabled: true, config });

/** A document from parts; the defaults fill the rest, and no source: the default pair is not what these cases are about. */
const docOf = (parts: Record<string, unknown> = {}): AppSettings =>
  AppSettingsSchema.parse({
    exporters: [immichHome, resticB, nas],
    transforms: [{ id: 'jpg', type: 'convert', name: 'JPG', config: { profile: 'small' } }],
    notifiers: [hook],
    sources: [],
    ...parts,
  });

/** What the stand-in worker checks: an immich needs its key, and `reject` is refused. */
function errorsOf(body: unknown): Array<{ path: string; message: string }> {
  const doc = body as Record<string, Array<{ config: Record<string, unknown>; type: string }>>;
  return ['exporters', 'transforms', 'notifiers', 'sources'].flatMap((list) =>
    (doc[list] ?? []).flatMap((item, i) => [
      ...(item.type === 'immich' && !item.config['api_key'] ? [{ path: `${list}.${i}.config.api_key`, message: 'Required' }] : []),
      ...(list === 'exporters' && item.type === 'webhook' && !item.config['url'] ? [{ path: `${list}.${i}.config.url`, message: 'Required' }] : []),
      ...(item.type === 'ntfy' && !item.config['topic'] ? [{ path: `${list}.${i}.config.topic`, message: 'Required' }] : []),
      ...(item.config['reject'] === true ? [{ path: `${list}.${i}.config.reject`, message: 'rejected' }] : []),
    ]),
  );
}

/** A folder or a repository that starts with `D:` is not on this machine. */
function missingOf(body: unknown): Array<{ list: string; id: string; field: string; path: string }> {
  const doc = (body as { settings: Record<string, Array<{ id: string; config: Record<string, unknown> }>> }).settings;
  return ['exporters', 'transforms', 'notifiers', 'sources'].flatMap((list) =>
    (doc[list] ?? []).flatMap((item) =>
      ['root', 'repo'].flatMap((field) => {
        const value = item.config[field];
        return typeof value === 'string' && value.startsWith('D:') ? [{ list, id: item.id, field, path: value }] : [];
      }),
    ),
  );
}

interface ImportBody {
  cards: Array<{ id: string }>;
  trial: boolean;
}
const importAnswer: StubHandler = (_req, body) => {
  const { cards, trial } = body as ImportBody;
  const answered = cards.map((card) => ({ id: card.id, errors: card.id === 'BAD-CARD' ? [{ path: 'rules', message: 'rules refused' }] : [] }));
  return { status: 200, body: { written: !trial && answered.every((card) => card.errors.length === 0), cards: answered } };
};

const hangUp: StubHandler = (req) => {
  req.socket.destroy();
  return { status: 500 };
};

let stub: StubWorker | undefined;
let dbDir: string;
let cookie: string;
let csrf: string;
let answers: string[];
const logs = {} as Record<'info' | 'log' | 'warn' | 'error', MockInstance<Console['info']>>;

async function startStub(overrides: StubRoutes = {}): Promise<StubWorker> {
  await stub?.close();
  stub = await startStubWorker({
    'GET /plugins': () => ({ status: 200, body: { plugins, errors: [] } }),
    'POST /settings/validate': (_req, body) => ({ status: 200, body: { errors: errorsOf(body) } }),
    'POST /settings/missing-paths': (_req, body) => ({ status: 200, body: { missing: missingOf(body) } }),
    'POST /settings/reload': () => ({ status: 204 }),
    'POST /settings/tool-warnings': () => ({ status: 200, body: { warnings: [] } }),
    'POST /volumes/import': importAnswer,
    ...overrides,
  });
  vi.stubEnv('AIM_WORKER_URL', stub.url);
  vi.stubEnv('AIM_CONFIG_DIR', stub.configDir);
  return stub;
}

/** The stored document, written as another AIM's would be: the row moves on by one. */
function useDoc(doc: AppSettings): void {
  getDb()
    .sqlite.prepare("INSERT INTO settings (key, value, revision) VALUES ('app', ?, 1) ON CONFLICT (key) DO UPDATE SET value = excluded.value, revision = revision + 1")
    .run(JSON.stringify(doc));
}
const revisionOf = (): number => (getDb().sqlite.prepare("SELECT revision FROM settings WHERE key = 'app'").get() as { revision: number }).revision;
const storedRow = (): string => (getDb().sqlite.prepare("SELECT value FROM settings WHERE key = 'app'").get() as { value: string }).value;

interface CardFixture {
  id: string;
  nickname?: string | null;
  ignored?: boolean;
  rules?: Record<string, unknown> | null;
  label?: string | null;
}
function useCards(cards: CardFixture[]): void {
  getDb().sqlite.prepare('DELETE FROM volumes').run();
  const insert = getDb().sqlite.prepare('INSERT INTO volumes (id, label, vendor, model, fstype, size, nickname, ignored, rules) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const card of cards) {
    insert.run(card.id, card.label ?? null, 'Sony', 'A7', 'exfat', 1000, card.nickname ?? null, card.ignored === true ? 1 : 0, card.rules === undefined || card.rules === null ? null : JSON.stringify(card.rules));
  }
}

interface CallOpts {
  body?: unknown;
  csrf?: boolean;
  session?: boolean;
  raw?: string;
}
type Route = { POST: (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response> };

async function post(route: Route, url: string, o: CallOpts = {}): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (o.session !== false) headers.cookie = cookie;
  if (o.csrf !== false) headers[CSRF_HEADER] = csrf;
  const res = await route.POST(new Request(`http://localhost${url}`, { method: 'POST', headers, body: o.raw ?? JSON.stringify(o.body ?? {}) }), { params: Promise.resolve({}) });
  answers.push(await res.clone().text());
  return res;
}
const save = (body: unknown, o: CallOpts = {}) => post(saveRoute, '/api/settings/file', { ...o, body });
const read = (body: unknown, o: CallOpts = {}) => post(readRoute, '/api/settings/file/read', { ...o, body });
const apply = (body: unknown, o: CallOpts = {}) => post(applyRoute, '/api/settings/file/apply', { ...o, body });

interface Saved {
  name: string;
  file: Record<string, unknown>;
  left_out: string[];
  left_out_fields: string[];
}
/** The file this AIM would save now (as the browser holds it after the answer). */
async function savedFile(body: unknown = { secrets: false }): Promise<Saved> {
  const res = await save(body);
  expect(res.status).toBe(200);
  return (await res.json()) as Saved;
}

interface ListItem {
  key: string;
  mark: string;
  name: string;
  notes: string[];
  keys: Array<{ path: string; label: string; required: boolean }>;
  values: Record<string, unknown>;
  tickable: boolean;
  ticked: boolean;
  sameName: boolean;
}
interface ListCard {
  id: string;
  mark: string;
  label: string | null;
  nickname: string | null;
  rules: unknown;
  notes: string[];
  tickable: boolean;
  ticked: boolean;
}
interface List {
  head: Record<string, unknown>;
  revision: number;
  items: ListItem[];
  general: { mark: string; changes: string[]; errors: string[] } | null;
  cards: ListCard[];
  errors: string[];
}
async function listOf(file: unknown, password?: string): Promise<List> {
  const res = await read({ file, ...(password === undefined ? {} : { password }) });
  expect(res.status).toBe(200);
  return (await res.json()) as List;
}
const itemOf = (list: List, key: string): ListItem => {
  const item = list.items.find((one) => one.key === key);
  if (item === undefined) throw new Error(`no item ${key} in the list`);
  return item;
};

const noTick = { items: [] as string[], general: false, cards: [] as string[] };
const applyBody = (file: unknown, ticked: Partial<typeof noTick>, extra: Record<string, unknown> = {}) => ({
  file,
  revision: revisionOf(),
  ticked: { ...noTick, ...ticked },
  keys: {},
  ...extra,
});
const callsOf = (s: StubWorker): string[] => s.calls.map((c) => `${c.method} ${c.path}`);
const rowIds = (list: 'exporters' | 'transforms' | 'notifiers' | 'sources'): string[] => readStoredSettings(getDb())[list].map((item) => item.id);

beforeEach(async () => {
  dbDir = await mkdtemp(path.join(tmpdir(), 'aim-web-settings-file-'));
  resetDbForTests(path.join(dbDir, 'aim.db'));
  migrateDb(getDb());
  const user = getDb().insert(users).values({ username: 'admin', password_hash: 'unused', created_at: new Date().toISOString() }).returning({ id: users.id }).get();
  const session = await createSession(getDb(), user.id, { remember: false });
  cookie = `${SESSION_COOKIE}=${session.token}`;
  csrf = session.csrf;
  answers = [];
  for (const name of ['info', 'log', 'warn', 'error'] as const) logs[name] = vi.spyOn(console, name).mockImplementation(() => undefined);
});

afterEach(async () => {
  // No answer body and no console line of any case holds a secret of the fixture, or the mask's prefix.
  const spoken = [...answers, ...Object.values(logs).flatMap((spy) => spy.mock.calls.map((args) => args.map(String).join(' ')))].join('\n');
  vi.restoreAllMocks();
  await stub?.close();
  stub = undefined;
  resetDbForTests();
  vi.unstubAllEnvs();
  await rm(dbDir, { recursive: true, force: true });
  for (const leak of LEAKS) expect(spoken, `a leak of ${leak}`).not.toContain(leak);
});

describe('saving to a file', () => {
  it('without keys: the file holds none of the secrets and lists the paths it left out, name and head as the file says', async () => {
    await startStub();
    vi.stubEnv('NEXT_PUBLIC_APP_VERSION', '1.20.9');
    useDoc(docOf());
    const saved = await savedFile();
    expect(saved.name).toMatch(/^aim-settings-\d{4}-\d{2}-\d{2}\.json$/);
    expect(saved.left_out).toEqual([]);
    expect(JSON.stringify(saved.file)).not.toContain(SECRET);
    const file = saved.file as { head: unknown; body: { settings: AppSettings; left_out: unknown } };
    expect(SettingsFileHeadSchema.parse(file.head)).toMatchObject({ aim_version: '1.20.9', platform: currentPlatform(), packaging: 'server', secrets: false });
    expect(file.body.left_out).toEqual({ 'immich-home': ['api_key'], 'restic-b': ['password'], hook: ['headers'] });
    expect(file.body.settings.exporters.map((item) => item.config)).toEqual([{ url: 'http://immich.lan' }, { repo: '/backups' }, { root: '/mnt/nas' }]);
    expect(file.body.settings.notifiers[0]?.config).toEqual({ url: 'http://hook.lan' });
    expect(readSettingsFile(JSON.stringify(saved.file)).ok).toBe(true);
  });

  it('without keys: leaves out a webhook link and an ntfy topic, which work as a password, names them in left_out and in the answer, and keeps them in the stored document', async () => {
    await startStub();
    useDoc(docOf({ exporters: [immichHome, webhookHook], notifiers: [hook, ntfyPhone] }));
    const stored = storedRow();
    const saved = await savedFile();
    const text = JSON.stringify(saved.file);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(TOPIC);
    const body = (saved.file as { body: { settings: AppSettings; left_out: unknown } }).body;
    expect(body.left_out).toEqual({ 'immich-home': ['api_key'], 'webhook-hook': ['url'], hook: ['headers'], 'ntfy-phone': ['topic'] });
    expect(body.settings.exporters.find((item) => item.id === 'webhook-hook')?.config).toEqual({});
    expect(body.settings.notifiers.find((item) => item.id === 'ntfy-phone')?.config).toEqual({ server: 'https://ntfy.sh' });
    expect(saved.left_out_fields).toEqual(['Home hook (webhook): URL', 'Phone alerts (ntfy): Topic']);
    expect(saved.left_out).toEqual([]);
    expect(storedRow()).toBe(stored);
  });

  it('without keys: names no link and no topic that was never set', async () => {
    await startStub();
    useDoc(docOf({ exporters: [immichHome, exporter('webhook-hook', 'webhook', 'Home hook', 6, {})], notifiers: [hook, { ...ntfyPhone, config: { server: 'https://ntfy.sh' } }] }));
    const saved = await savedFile();
    expect(saved.left_out_fields).toEqual([]);
    expect((saved.file as { body: { left_out: object } }).body.left_out).toEqual({ 'immich-home': ['api_key'], hook: ['headers'] });
  });

  it('with keys: the locked file keeps the link and the topic whole, and the answer lists nothing left out', async () => {
    await startStub();
    useDoc(docOf({ exporters: [immichHome, webhookHook], notifiers: [hook, ntfyPhone] }));
    const saved = await savedFile({ secrets: true, password: PASSWORD });
    const text = JSON.stringify(saved.file);
    expect(text).not.toContain(TOKEN);
    expect(saved.left_out_fields).toEqual([]);
    const file = readSettingsFile(text);
    if (!file.ok || !('locked' in file.file)) throw new Error('not a locked file');
    const body = await unlockBody(file.head, file.file.locked, PASSWORD);
    expect(body.settings.exporters.find((item) => item.id === 'webhook-hook')?.config).toEqual({ url: hookAddress });
    expect(body.settings.notifiers.find((item) => item.id === 'ntfy-phone')?.config).toEqual({ server: 'https://ntfy.sh', topic: TOPIC });
    expect(body.left_out).toEqual({});
  }, 20_000);

  it('without keys: an item id that is a property name of every object is left out under its own key', async () => {
    await startStub();
    const odd = exporter('constructor', 'immich', 'Odd', 7, { url: 'http://odd.lan', api_key: SECRET });
    const proto = exporter('__proto__', 'immich', 'Proto', 8, { url: 'http://proto.lan', api_key: SECRET });
    useDoc(docOf({ exporters: [immichHome, odd, proto] }));
    const left = ((await savedFile()).file as { body: { left_out: Record<string, string[]> } }).body.left_out;
    expect(Object.keys(left)).toEqual(['immich-home', 'constructor', '__proto__', 'hook']);
    expect(Object.hasOwn(left, '__proto__')).toBe(true);
    expect(left['constructor']).toEqual(['api_key']);
    expect(Object.getOwnPropertyDescriptor(left, '__proto__')?.value).toEqual(['api_key']);
  });

  it('names the version dev when the build carries none, and the desktop packaging when the web runs in the desktop app', async () => {
    await startStub();
    vi.stubEnv('NEXT_PUBLIC_APP_VERSION', '');
    vi.stubEnv('AIM_DESKTOP', '1');
    useDoc(docOf());
    const head = ((await savedFile()).file as { head: unknown }).head;
    expect(head).toMatchObject({ aim_version: 'dev', packaging: 'desktop' });
  });

  it('leaves out an instance whose type this AIM cannot describe, and names it', async () => {
    await startStub();
    useDoc(docOf({ exporters: [immichHome, exporter('old', 'gone', 'Old one', 1, { token: SECRET })] }));
    const saved = await savedFile();
    expect(saved.left_out).toEqual(['Old one (gone)']);
    const text = JSON.stringify(saved.file);
    expect(text).not.toContain('Old one');
    expect(text).not.toContain(SECRET);
  });

  it('does not write a key the schema does not declare, which an older version of the type may have kept', async () => {
    await startStub();
    useDoc(docOf({ exporters: [exporter('immich-home', 'immich', 'Immich (home)', 0, { url: 'http://immich.lan', api_key: SECRET, old_token: SECRET })] }));
    expect(JSON.stringify((await savedFile()).file)).not.toContain(SECRET);
  });

  it('with keys: a locked file that is only ciphertext and reads back whole with its password', async () => {
    const s = await startStub();
    useDoc(docOf());
    useCards([{ id: 'CARD-1', nickname: 'Body 1' }]);
    const saved = await savedFile({ secrets: true, password: PASSWORD });
    const text = JSON.stringify(saved.file);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('Body 1');
    expect(callsOf(s)).toEqual([]);
    const file = readSettingsFile(text);
    if (!file.ok || !('locked' in file.file)) throw new Error('not a locked file');
    expect(file.file.head).toMatchObject({ secrets: true });
    const body = await unlockBody(file.head, file.file.locked, PASSWORD);
    expect(body.settings).toEqual(readStoredSettings(getDb()));
    expect(body.left_out).toEqual({});
    expect(body.cards).toEqual([expect.objectContaining({ id: 'CARD-1', nickname: 'Body 1', ignored: false, rules: null })]);
  }, 20_000);

  it('puts into the file each card that has a nickname, the ignored flag or rules, and no other', async () => {
    await startStub();
    useDoc(docOf());
    useCards([
      { id: 'NICK', nickname: 'Body 1', label: 'EOS' },
      { id: 'IGN', ignored: true },
      { id: 'RULES', rules: { exporters: ['nas'], clock_offset: '+1h' } },
      { id: 'PLAIN' },
    ]);
    const cards = ((await savedFile()).file as { body: { cards: Array<{ id: string }> } }).body.cards;
    expect(cards.map((card) => card.id).toSorted()).toEqual(['IGN', 'NICK', 'RULES']);
    expect(cards.find((card) => card.id === 'RULES')).toMatchObject({ rules: { exporters: ['nas'], clock_offset: '+1h' }, ignored: false, nickname: null });
    expect(cards.find((card) => card.id === 'NICK')).toMatchObject({ label: 'EOS', vendor: 'Sony', model: 'A7', fstype: 'exfat', size: 1000 });
  });

  it('refuses a password of fewer than 8 characters, and a body that says neither', async () => {
    await startStub();
    useDoc(docOf());
    const short = await save({ secrets: true, password: 'short' });
    expect(short.status).toBe(400);
    expect(await short.json()).toEqual({ error: 'validation', errors: [{ path: 'password', message: 'Use at least 8 characters' }] });
    expect((await save({ secrets: true })).status).toBe(400);
    expect((await save({})).status).toBe(400);
  }, 20_000);

  it('logs one line with the counts and never a value', async () => {
    await startStub();
    useDoc(docOf());
    useCards([{ id: 'CARD-1', nickname: 'Body 1' }, { id: 'CARD-2', ignored: true }]);
    await savedFile();
    await savedFile({ secrets: true, password: PASSWORD });
    expect(logs.info.mock.calls).toEqual([
      ['Settings saved to a file: 5 items, 2 cards, without passwords and keys'],
      ['Settings saved to a file: 5 items, 2 cards, with passwords and keys'],
    ]);
  }, 20_000);

  it('answers 503 and writes nothing of the file when the worker is down, for a file without keys', async () => {
    await startStub({ 'GET /plugins': hangUp });
    useDoc(docOf());
    expect((await save({ secrets: false })).status).toBe(503);
  });
});

/**
 * The scenario most of the reading cases share: a file made from `remote`, read by an AIM that holds `here`. Both are without
 * passwords unless `secrets` is set.
 */
async function scenario(remote: AppSettings, here: AppSettings, opts: { secrets?: boolean; cards?: CardFixture[]; hereCards?: CardFixture[] } = {}): Promise<{ file: unknown; password?: string }> {
  useDoc(remote);
  useCards(opts.cards ?? []);
  const saved = await savedFile(opts.secrets === true ? { secrets: true, password: PASSWORD } : { secrets: false });
  useDoc(here);
  useCards(opts.hereCards ?? []);
  return opts.secrets === true ? { file: saved.file, password: PASSWORD } : { file: saved.file };
}

describe('reading a file into a list', () => {
  const immichPc = exporter('immich-pc', 'immich', 'Immich (pc)', 3, { url: 'http://pc.lan', api_key: SECRET });
  const resticOther = exporter('restic-b', 'restic', 'Backup (restic)', 1, { repo: '/other', password: SECRET });
  const nasD = exporter('nas-d', 'folder', 'NAS folder', 4, { root: 'D:\\Photos' });

  it('marks each item against what is here, and gives a box to each one that can come in', async () => {
    await startStub();
    const { file } = await scenario(docOf({ exporters: [immichHome, resticOther, nas, immichPc, nasD] }), docOf());
    const list = await listOf(file);
    expect(list.revision).toBe(revisionOf());
    expect(list.head).toEqual({ aim_version: expect.any(String), platform: currentPlatform(), packaging: 'server', saved_at: expect.any(String), secrets: false });
    expect(list.items.map((item) => [item.key, item.mark, item.tickable, item.ticked])).toEqual([
      ['exporters:immich-home', 'same', false, false],
      ['exporters:restic-b', 'replaces', true, false],
      ['exporters:nas', 'same', false, false],
      ['exporters:immich-pc', 'new', true, false],
      ['exporters:nas-d', 'new', true, true],
      ['transforms:jpg', 'same', false, false],
      ['notifiers:hook', 'same', false, false],
    ]);
  });

  it('shows the values of an item without its secrets, and no answer holds a secret or the mask', async () => {
    await startStub();
    const { file } = await scenario(docOf({ exporters: [immichHome, resticOther] }), docOf({ exporters: [immichHome] }), { secrets: true });
    const list = await listOf(file, PASSWORD);
    expect(itemOf(list, 'exporters:restic-b').values).toEqual({ repo: '/other' });
    expect(itemOf(list, 'exporters:restic-b').mark).toBe('new');
    expect(itemOf(list, 'notifiers:hook').values).toEqual({ url: 'http://hook.lan' });
  }, 20_000);

  it('gives a box per left-out key that is a single text value, required where the type cannot be saved without it', async () => {
    await startStub();
    const resticNew = exporter('restic-c', 'restic', 'Backup (second)', 5, { repo: '/second', password: SECRET });
    const { file } = await scenario(docOf({ exporters: [immichHome, immichPc, resticNew] }), docOf({ exporters: [immichHome] }));
    const list = await listOf(file);
    const needed = itemOf(list, 'exporters:immich-pc');
    expect(needed.keys).toEqual([{ path: 'api_key', label: expect.any(String), required: true, masked: true }]);
    expect([needed.tickable, needed.ticked, needed.mark]).toEqual([true, false, 'new']);
    const optional = itemOf(list, 'exporters:restic-c');
    expect(optional.keys).toEqual([{ path: 'password', label: expect.any(String), required: false, masked: true }]);
    expect([optional.tickable, optional.ticked]).toEqual([true, true]);
  });

  it('asks for the link and the topic in a box, required, and shows no token in the list', async () => {
    await startStub();
    const { file } = await scenario(docOf({ exporters: [immichHome, resticB, nas, webhookHook], notifiers: [hook, ntfyPhone] }), docOf());
    expect(JSON.stringify(file)).not.toContain(TOKEN);
    const list = await listOf(file);
    const link = itemOf(list, 'exporters:webhook-hook');
    expect(link.keys).toEqual([{ path: 'url', label: 'URL', required: true, masked: false }]);
    expect([link.mark, link.tickable, link.ticked, link.notes]).toEqual(['new', true, false, []]);
    expect(link.values).toEqual({});
    const topic = itemOf(list, 'notifiers:ntfy-phone');
    expect(topic.keys).toEqual([{ path: 'topic', label: 'Topic', required: true, masked: false }]);
    expect([topic.mark, topic.tickable, topic.ticked]).toEqual(['new', true, false]);
    expect(JSON.stringify(list)).not.toContain(TOKEN);
    expect(JSON.stringify(list)).not.toContain(TOPIC);
  });

  it('reads a file whose item id is a property name of every object, with nothing left out for it, and offers no box', async () => {
    await startStub();
    const odd = exporter('constructor', 'folder', 'Odd', 7, { root: '/odd' });
    const { file } = await scenario(docOf({ exporters: [immichHome, resticB, nas, odd] }), docOf());
    expect(Object.hasOwn((file as { body: { left_out: Record<string, string[]> } }).body.left_out, 'constructor')).toBe(false);
    const item = itemOf(await listOf(file), 'exporters:constructor');
    expect(item.keys).toEqual([]);
    expect([item.mark, item.tickable]).toEqual(['new', true]);
  });

  it('gives no box and keeps the link whole for an item from a locked file', async () => {
    await startStub();
    const { file, password } = await scenario(docOf({ exporters: [immichHome, resticB, nas, webhookHook] }), docOf(), { secrets: true });
    const link = itemOf(await listOf(file, password), 'exporters:webhook-hook');
    expect(link.keys).toEqual([]);
    expect([link.tickable, link.ticked]).toEqual([true, true]);
  }, 20_000);

  it('marks an item that differs from this machine\'s only in its link as already the same', async () => {
    await startStub();
    const elsewhere = exporter('webhook-hook', 'webhook', 'Home hook', 6, { url: 'https://other.lan/h/KEY' });
    const { file } = await scenario(docOf({ exporters: [immichHome, resticB, nas, webhookHook] }), docOf({ exporters: [immichHome, resticB, nas, elsewhere] }));
    expect(itemOf(await listOf(file), 'exporters:webhook-hook')).toMatchObject({ mark: 'same', tickable: false });
  });

  it('gives no box for a left-out secret that is not one text value, and says to set it on the Settings page', async () => {
    await startStub();
    const hookTwo = { id: 'hook-2', type: 'webhook', name: 'Second phone', enabled: true, config: { url: 'http://two.lan', headers: { authorization: SECRET } } };
    const { file } = await scenario(docOf({ notifiers: [hook, hookTwo] }), docOf());
    const two = itemOf(await listOf(file), 'notifiers:hook-2');
    expect(two.keys).toEqual([]);
    expect(two.notes).toEqual(['headers is not in the file; set it on the Settings page']);
    expect([two.tickable, two.ticked]).toEqual([true, true]);
  });

  it('puts a trial error on its item as "cannot come in", with no box, and leaves every other item as it was', async () => {
    await startStub();
    const broken = exporter('broken', 'folder', 'Broken', 5, { root: '/x', reject: true });
    const { file } = await scenario(docOf({ exporters: [immichHome, broken, immichPc] }), docOf({ exporters: [immichHome] }), { secrets: true });
    const list = await listOf(file, PASSWORD);
    const item = itemOf(list, 'exporters:broken');
    expect([item.mark, item.tickable, item.ticked, item.notes]).toEqual(['cannot_come_in', false, false, ['cannot come in: rejected']]);
    expect(itemOf(list, 'exporters:immich-pc')).toMatchObject({ mark: 'new', tickable: true, ticked: true });
  }, 20_000);

  it('notes the folder that is not on this machine, and the name another item here already has', async () => {
    await startStub();
    const { file } = await scenario(docOf({ exporters: [immichHome, resticB, nas, nasD] }), docOf());
    const item = itemOf(await listOf(file), 'exporters:nas-d');
    expect(item.notes).toEqual(['comes in switched off: D:\\Photos is not on this machine', 'another one here has the same name']);
    expect(item.sameName).toBe(true);
  });

  it('brings an item that names a network folder in switched off with a note, and the check and the trial see it switched off', async () => {
    const s = await startStub();
    const share = exporter('share-a', 'folder', 'Share', 6, { root: '\\\\nas\\photos' });
    const slashes = exporter('share-b', 'folder', 'Slashes', 7, { root: '//nas/photos' });
    const long = exporter('share-c', 'folder', 'Long form', 8, { root: '\\\\?\\UNC\\nas\\photos' });
    const drive = exporter('drive-d', 'folder', 'Drive in long form', 9, { root: '\\\\?\\C:\\photos' });
    const { file } = await scenario(docOf({ exporters: [immichHome, resticB, nas, share, slashes, long, drive] }), docOf());
    s.calls.length = 0;
    const list = await listOf(file);
    expect(itemOf(list, 'exporters:share-a')).toMatchObject({
      mark: 'new',
      tickable: true,
      ticked: true,
      notes: ['comes in switched off: \\\\nas\\photos is a network folder, which AIM did not look for (switch it on in Settings)'],
    });
    expect(itemOf(list, 'exporters:share-b').notes).toEqual(['comes in switched off: //nas/photos is a network folder, which AIM did not look for (switch it on in Settings)']);
    expect(itemOf(list, 'exporters:share-c').notes).toHaveLength(1);
    // A drive path in the long form is on this machine.
    expect(itemOf(list, 'exporters:drive-d').notes).toEqual([]);
    const sentToCheck = (s.calls.filter((call) => call.path === '/settings/validate')[0]?.body as AppSettings).exporters;
    expect(sentToCheck.filter((item) => !item.enabled).map((item) => item.id)).toEqual(['share-a', 'share-b', 'share-c']);
    const sentToTrial = s.calls.find((call) => call.path === '/settings/missing-paths')?.body as { settings: AppSettings };
    expect(sentToTrial.settings.exporters.filter((item) => !item.enabled).map((item) => item.id)).toEqual(['share-a', 'share-b', 'share-c']);
  });

  it('asks the worker about the items being loaded only, never this machine’s own, under the ids they come in with', async () => {
    const s = await startStub();
    const clash = exporter('shared', 'folder', 'A folder', 5, { root: '/mnt/x' });
    const mine = [immichHome, resticB, nas, exporter('shared', 'immich', 'Immich', 0, { url: 'http://x.lan', api_key: SECRET })];
    const { file } = await scenario(docOf({ exporters: [immichHome, resticB, nas, clash] }), docOf({ exporters: mine }));
    s.calls.length = 0;
    await listOf(file);
    const asked = s.calls.find((call) => call.path === '/settings/missing-paths')?.body as { settings: AppSettings; only: Array<{ list: string; id: string }> };
    expect(asked.only).toEqual([{ list: 'exporters', id: expect.stringMatching(/^folder-[0-9a-f]{6}$/) }]);
    expect(asked.settings.exporters.map((item) => item.id)).toContain(asked.only[0]?.id);
    expect(asked.settings.exporters.map((item) => item.id)).toContain('nas');
  });

  it('says both things of a drop folder source on a network folder that deletes: it is switched off, and it deletes', async () => {
    await startStub();
    const { file } = await scenario(docOf({ sources: [dropSource('drop-net', 'Network drop', { dir: '\\\\nas\\drop', after_import: 'delete' })] }), docOf());
    const item = itemOf(await listOf(file), 'sources:drop-net');
    expect(item.ticked).toBe(false);
    expect(item.notes).toEqual([
      'comes in switched off: \\\\nas\\drop is a network folder, which AIM did not look for (switch it on in Settings)',
      'deletes its files from the drop folder after import',
    ]);
  });

  it('asks the worker once about the folders and once for the check, and sends it the document as it would be', async () => {
    const s = await startStub();
    const { file } = await scenario(docOf({ exporters: [immichHome, nasD] }), docOf({ exporters: [immichHome] }), { secrets: true });
    s.calls.length = 0;
    await listOf(file, PASSWORD);
    expect(callsOf(s).filter((call) => call === 'POST /settings/missing-paths')).toHaveLength(1);
    const validated = s.calls.filter((call) => call.path === '/settings/validate');
    expect(validated).toHaveLength(1);
    const sent = (validated[0]?.body as AppSettings).exporters;
    expect(sent.map((item) => [item.id, item.enabled])).toEqual([['immich-home', true], ['nas-d', false]]);
  }, 20_000);

  it('gives the notes of the existing tool warnings for an item that needs a tool', async () => {
    await startStub({
      'GET /state': () => ({
        status: 200,
        body: { health: { tools: [{ name: 'rclone', found: false, neededBy: [{ kind: 'exporter', typeId: 'restic', enabled: false }] }] } },
      }),
    });
    const { file } = await scenario(docOf({ exporters: [immichHome, resticB] }), docOf({ exporters: [immichHome] }), { secrets: true });
    const notes = itemOf(await listOf(file, PASSWORD), 'exporters:restic-b').notes;
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^Needs rclone, which is not installed/);
  }, 20_000);

  it('gives no tool notes, and still reads the file, when the tools cannot be read', async () => {
    await startStub({ 'GET /state': hangUp });
    const { file } = await scenario(docOf({ exporters: [immichHome, resticB] }), docOf({ exporters: [immichHome] }), { secrets: true });
    expect(itemOf(await listOf(file, PASSWORD), 'exporters:restic-b').notes).toEqual([]);
  }, 20_000);

  it('marks an item whose type this AIM does not describe, and gives it no box', async () => {
    await startStub();
    const { file } = await scenario(docOf({ exporters: [immichHome, exporter('old', 'gone', 'Old', 1, { token: SECRET })] }), docOf({ exporters: [immichHome] }), { secrets: true });
    expect(itemOf(await listOf(file, PASSWORD), 'exporters:old')).toMatchObject({ mark: 'not_on_system', tickable: false, ticked: false, values: {} });
  }, 20_000);

  it('lists the general settings with the values that would change, and nothing when they are the same', async () => {
    await startStub();
    const remote = docOf();
    remote.general.poll_interval_s = 7;
    remote.general.thumbnails = false;
    const { file } = await scenario(remote, docOf());
    expect((await listOf(file)).general).toEqual({ mark: 'replaces', changes: ['poll_interval_s', 'thumbnails'], errors: [] });
    const same = await scenario(docOf(), docOf());
    expect((await listOf(same.file)).general).toBeNull();
  });

  it('lists the cards by their marks, each new one ticked and each replacing one not', async () => {
    await startStub();
    const { file } = await scenario(docOf(), docOf(), {
      cards: [{ id: 'NEW', nickname: 'Body 1', label: 'EOS' }, { id: 'OLD', nickname: 'From the file' }, { id: 'SAME', nickname: 'Alike' }, { id: 'BAD-CARD', nickname: 'Bad' }],
      hereCards: [{ id: 'OLD', nickname: 'From here' }, { id: 'SAME', nickname: 'Alike' }],
    });
    const cards = (await listOf(file)).cards;
    // The file lists the cards by their id.
    expect(cards.map((card) => [card.id, card.mark, card.tickable, card.ticked])).toEqual([
      ['BAD-CARD', 'cannot_come_in', false, false],
      ['NEW', 'new', true, true],
      ['OLD', 'replaces', true, false],
      ['SAME', 'same', false, false],
    ]);
    expect(cards[1]).toMatchObject({ label: 'EOS', nickname: 'Body 1', notes: [], rules: null });
    expect(cards[0]?.notes).toEqual(['cannot come in: rules refused']);
  });

  it('says on a card whose rules move or delete after import what happens to the files, and starts it unticked, new or replacing', async () => {
    await startStub();
    const { file } = await scenario(docOf(), docOf(), {
      cards: [
        { id: 'drop-del', nickname: 'Delete', rules: { after_import: 'delete' } },
        { id: 'drop-mov', nickname: 'Move', rules: { exporters: ['nas'], after_import: 'move' } },
        { id: 'drop-keep', nickname: 'Keep', rules: { after_import: 'keep' } },
        { id: 'drop-none', nickname: 'None', rules: { clock_offset: '+1h' } },
        { id: 'drop-old', nickname: 'From the file', rules: { after_import: 'delete' } },
      ],
      hereCards: [{ id: 'drop-old', nickname: 'From here' }],
    });
    const cards = (await listOf(file)).cards;
    const byId = (id: string): ListCard => cards.find((card) => card.id === id) ?? cards[0]!;
    expect(byId('drop-del')).toMatchObject({ mark: 'new', tickable: true, ticked: false, notes: ['deletes its files from the drop folder after import'] });
    expect(byId('drop-mov')).toMatchObject({ mark: 'new', tickable: true, ticked: false, notes: ['moves its files to the done folder after import'] });
    expect(byId('drop-keep')).toMatchObject({ mark: 'new', tickable: true, ticked: true, notes: [] });
    expect(byId('drop-none')).toMatchObject({ ticked: true, notes: [] });
    expect(byId('drop-old')).toMatchObject({ mark: 'replaces', tickable: true, ticked: false, notes: ['deletes its files from the drop folder after import'] });
  });

  it('puts the note on a card after what its rules no longer use', async () => {
    await startStub();
    const { file } = await scenario(docOf(), docOf(), { cards: [{ id: 'drop-x', nickname: 'X', rules: { exporters: ['ghost'], after_import: 'delete' } }] });
    expect((await listOf(file)).cards[0]?.notes).toEqual(['no longer uses "ghost"', 'sends its files nowhere until you pick a destination', 'deletes its files from the drop folder after import']);
  });

  it('says the same of a new drop folder source, and starts it unticked; a source that keeps its files starts ticked', async () => {
    await startStub();
    const remote = docOf({
      sources: [
        dropSource('drop-del', 'Delete source', { dir: '/srv/del', after_import: 'delete' }),
        dropSource('drop-mov', 'Move source', { dir: '/srv/mov', after_import: 'move' }),
        dropSource('drop-keep', 'Keep source', { dir: '/srv/keep', after_import: 'keep' }),
      ],
    });
    const { file } = await scenario(remote, docOf());
    const list = await listOf(file);
    expect(itemOf(list, 'sources:drop-del')).toMatchObject({ mark: 'new', tickable: true, ticked: false, notes: ['deletes its files from the drop folder after import'] });
    expect(itemOf(list, 'sources:drop-mov')).toMatchObject({ ticked: false, notes: ['moves its files to the done folder after import'] });
    expect(itemOf(list, 'sources:drop-keep')).toMatchObject({ ticked: true, notes: [] });
  });

  it('says it of a replacing source too, and not of an item that is already the same', async () => {
    await startStub();
    const mine = dropSource('drop-a', 'Source', { dir: '/srv/a', after_import: 'keep' });
    const same = dropSource('drop-b', 'Same', { dir: '/srv/b', after_import: 'delete' });
    const { file } = await scenario(docOf({ sources: [{ ...mine, config: { dir: '/srv/a', after_import: 'delete' } }, same] }), docOf({ sources: [mine, same] }));
    const list = await listOf(file);
    expect(itemOf(list, 'sources:drop-a')).toMatchObject({ mark: 'replaces', ticked: false, notes: ['deletes its files from the drop folder after import'] });
    expect(itemOf(list, 'sources:drop-b')).toMatchObject({ mark: 'same', tickable: false, notes: [] });
  });

  it('says which names a card’s rules no longer use, and that it sends its files nowhere until you pick a destination', async () => {
    const s = await startStub();
    const old = exporter('old', 'gone', 'Old one', 1, { token: SECRET });
    const rules = { exporters: ['old'], transforms: ['ghost'] };
    const { file, password } = await scenario(docOf({ exporters: [immichHome, old] }), docOf({ exporters: [immichHome] }), {
      secrets: true,
      cards: [{ id: 'CARD', nickname: 'Body', rules }],
    });
    s.calls.length = 0;
    const card = (await listOf(file, password)).cards[0];
    expect(card?.notes).toEqual(['no longer uses "Old one" and "ghost"', 'sends its files nowhere until you pick a destination']);
    // The card's rules as the file has them, whole, so the browser can trim them again as the ticks change.
    expect(card?.rules).toEqual(rules);
    const trial = s.calls.find((call) => call.path === '/volumes/import')?.body as { cards: Array<{ rules: unknown }>; trial: boolean };
    expect(trial.trial).toBe(true);
    expect(trial.cards[0]?.rules).toEqual({ exporters: [], transforms: [] });
  }, 20_000);

  it('refuses a locked file with no password, a wrong one, a damaged file, and a file that is not one', async () => {
    await startStub();
    const { file } = await scenario(docOf(), docOf(), { secrets: true });
    const none = await read({ file });
    expect([none.status, await none.json()]).toEqual([400, { error: 'password' }]);
    const wrong = await read({ file, password: 'not the password' });
    expect([wrong.status, await wrong.json()]).toEqual([400, { error: 'locked', message: 'Wrong password, or the file is damaged' }]);
    const damaged = { ...(file as object), head: { ...(file as { head: object }).head, aim_version: '0.0.0' } };
    expect((await (await read({ file: damaged, password: PASSWORD })).json()) as unknown).toEqual({ error: 'locked', message: 'Wrong password, or the file is damaged' });
    const other = await read({ file: { hello: 'world' } });
    expect([other.status, await other.json()]).toEqual([400, { error: 'file', message: 'This is not an AIM settings file' }]);
    const newer = await read({ file: { head: { ...(file as { head: object }).head, format: 99 } } });
    expect(await newer.json()).toEqual({ error: 'file', message: 'This file was made by a newer AIM; update this one first' });
  }, 20_000);

  it('keeps a validate error that is on no item in the list, so the list never promises a load the apply refuses', async () => {
    await startStub();
    const { file } = await scenario(docOf({ exporters: [immichHome, immichPc] }), docOf({ exporters: [immichHome] }), { secrets: true });
    expect((await listOf(file, PASSWORD)).errors).toEqual([]);
    await startStub({ 'POST /settings/validate': () => ({ status: 200, body: { errors: [{ path: 'revision', message: 'cannot be set here' }] } }) });
    const list = await listOf(file, PASSWORD);
    expect(list.errors).toEqual(['cannot be set here']);
    expect(itemOf(list, 'exporters:immich-pc')).toMatchObject({ mark: 'new', tickable: true });
  }, 20_000);

  it('puts an error on a general setting on the General row, not among the errors on no item', async () => {
    const remote = docOf({ exporters: [immichHome] });
    remote.general.thumbnails = false;
    await startStub();
    const { file } = await scenario(remote, docOf({ exporters: [immichHome] }));
    expect((await listOf(file)).general).toEqual({ mark: 'replaces', changes: ['thumbnails'], errors: [] });
    await startStub({ 'POST /settings/validate': () => ({ status: 200, body: { errors: [{ path: 'general.thumbnails', message: 'cannot be off here' }] } }) });
    const list = await listOf(file);
    expect(list.general).toEqual({ mark: 'replaces', changes: ['thumbnails'], errors: ['cannot be off here'] });
    expect(list.errors).toEqual([]);
  });

  it('gives the same list for a locked file and for one without keys, apart from the keys', async () => {
    await startStub();
    const unlocked = await scenario(docOf({ exporters: [immichHome, nasD] }), docOf({ exporters: [immichHome] }));
    const locked = await scenario(docOf({ exporters: [immichHome, nasD] }), docOf({ exporters: [immichHome] }), { secrets: true });
    const a = await listOf(unlocked.file);
    const b = await listOf(locked.file, locked.password);
    expect(a.items.map((item) => [item.key, item.mark, item.notes])).toEqual(b.items.map((item) => [item.key, item.mark, item.notes]));
  }, 20_000);
});

describe('applying the ticked items', () => {
  const immichPc = exporter('immich-pc', 'immich', 'Immich (pc)', 3, { url: 'http://pc.lan', api_key: SECRET });
  const nasD = exporter('nas-d', 'folder', 'NAS folder', 4, { root: 'D:\\Photos' });

  interface Answer {
    ok: boolean;
    revision: number;
    reloaded: boolean;
    came_in: string[];
    switched_off: Array<{ key: string; why: string }>;
    left_out: Array<{ key: string; why: string }>;
    cards: { written: boolean; count: number };
    message?: string;
  }

  it('brings in a new destination and a card, in the order: the check, the trial, the document, the reload, the cards', async () => {
    const s = await startStub();
    const { file, password } = await scenario(docOf({ exporters: [immichHome, resticB, nas, immichPc] }), docOf(), {
      secrets: true,
      cards: [{ id: 'CARD-A', nickname: 'A7', rules: { exporters: ['immich-pc'] } }],
    });
    const before = revisionOf();
    s.calls.length = 0;
    const res = await apply(applyBody(file, { items: ['exporters:immich-pc'], cards: ['CARD-A'] }, { password }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      revision: before + 1,
      reloaded: true,
      came_in: ['exporters:immich-pc'],
      switched_off: [],
      left_out: [],
      cards: { written: true, count: 1 },
    });
    expect(rowIds('exporters')).toEqual(['immich-home', 'restic-b', 'nas', 'immich-pc']);
    expect(readStoredSettings(getDb()).exporters[3]?.config).toEqual({ url: 'http://pc.lan', api_key: SECRET });
    const stepOf = (call: { path: string; body: unknown }): string => {
      if (call.path !== '/volumes/import') return call.path;
      return (call.body as ImportBody).trial ? '/volumes/import trial' : '/volumes/import write';
    };
    const steps = s.calls.filter((call) => /validate|import|reload/.test(call.path)).map((call) => stepOf(call));
    expect(steps).toEqual(['/settings/validate', '/volumes/import trial', '/settings/reload', '/volumes/import write']);
    const written = s.calls.at(-1)?.body as { cards: Array<{ id: string; rules: unknown }>; settings: AppSettings };
    expect(written.cards.map((card) => [card.id, card.rules])).toEqual([['CARD-A', { exporters: ['immich-pc'] }]]);
    expect(written.settings.exporters.map((item) => item.id)).toContain('immich-pc');
  }, 20_000);

  it('changes nothing that was not ticked: another item, the general settings, a card', async () => {
    await startStub();
    const remote = docOf({ exporters: [immichHome, resticB, nas, immichPc, nasD] });
    remote.general.poll_interval_s = 9;
    const { file, password } = await scenario(remote, docOf(), { secrets: true, cards: [{ id: 'CARD-A', nickname: 'A7' }] });
    const before = readStoredSettings(getDb());
    await apply(applyBody(file, { items: ['exporters:immich-pc'] }, { password }));
    const after = readStoredSettings(getDb());
    expect(after).toEqual({ ...before, exporters: [...before.exporters, expect.objectContaining({ id: 'immich-pc' })] });
    expect((getDb().sqlite.prepare('SELECT COUNT(*) AS n FROM volumes').get() as { n: number }).n).toBe(0);
  }, 20_000);

  it('brings an item in switched off when its folder is not on this machine, and says why', async () => {
    await startStub();
    const { file, password } = await scenario(docOf({ exporters: [immichHome, resticB, nas, nasD] }), docOf(), { secrets: true });
    const res = await apply(applyBody(file, { items: ['exporters:nas-d'] }, { password }));
    const answer = (await res.json()) as Answer;
    expect(answer.came_in).toEqual(['exporters:nas-d']);
    expect(answer.switched_off).toEqual([{ key: 'exporters:nas-d', why: 'D:\\Photos is not on this machine' }]);
    expect(readStoredSettings(getDb()).exporters.find((item) => item.id === 'nas-d')?.enabled).toBe(false);
  }, 20_000);

  it('brings a replacing item in switched off too when its new folder is not here', async () => {
    await startStub();
    const moved = exporter('nas', 'folder', 'NAS folder', 2, { root: 'D:\\Moved' });
    const { file, password } = await scenario(docOf({ exporters: [immichHome, resticB, moved] }), docOf(), { secrets: true });
    const answer = (await (await apply(applyBody(file, { items: ['exporters:nas'] }, { password }))).json()) as Answer;
    expect(answer.switched_off).toEqual([{ key: 'exporters:nas', why: 'D:\\Moved is not on this machine' }]);
    expect(readStoredSettings(getDb()).exporters[2]).toMatchObject({ id: 'nas', enabled: false, config: { root: 'D:\\Moved' } });
  }, 20_000);

  it('brings an item that names a network folder in switched off, replacing or new, and says why, and never asks about the folder', async () => {
    const s = await startStub({ 'POST /settings/missing-paths': () => ({ status: 200, body: { missing: [] } }) });
    const moved = exporter('nas', 'folder', 'NAS folder', 2, { root: '\\\\nas\\moved' });
    const share = exporter('share-a', 'folder', 'Share', 6, { root: '//nas/photos' });
    const { file, password } = await scenario(docOf({ exporters: [immichHome, resticB, moved, share] }), docOf(), { secrets: true });
    s.calls.length = 0;
    const res = await apply(applyBody(file, { items: ['exporters:nas', 'exporters:share-a'] }, { password }));
    expect(res.status).toBe(200);
    const answer = (await res.json()) as Answer;
    expect(answer.switched_off).toEqual([
      { key: 'exporters:nas', why: '\\\\nas\\moved is a network folder, which AIM did not look for (switch it on in Settings)' },
      { key: 'exporters:share-a', why: '//nas/photos is a network folder, which AIM did not look for (switch it on in Settings)' },
    ]);
    const stored = readStoredSettings(getDb()).exporters;
    expect(stored.find((item) => item.id === 'nas')).toMatchObject({ enabled: false, config: { root: '\\\\nas\\moved' } });
    expect(stored.find((item) => item.id === 'share-a')).toMatchObject({ enabled: false, config: { root: '//nas/photos' } });
    const checked = s.calls.filter((call) => call.path === '/settings/validate').map((call) => (call.body as AppSettings).exporters.filter((item) => !item.enabled).map((item) => item.id));
    expect(checked).toEqual([['nas', 'share-a']]);
  }, 20_000);

  it('leaves an item that is not ticked alone, even when it names a network folder', async () => {
    await startStub();
    const share = exporter('share-a', 'folder', 'Share', 6, { root: '//nas/photos' });
    const { file } = await scenario(docOf({ exporters: [immichHome, resticB, nas, share] }), docOf());
    const answer = (await (await apply(applyBody(file, {}))).json()) as Answer;
    expect(answer.switched_off).toEqual([]);
    expect(rowIds('exporters')).not.toContain('share-a');
  });

  it('joins the two reasons of an item that names a folder that is not here and a network folder with the line’s only semicolon', async () => {
    await startStub();
    const both = exporter('both', 'mirror', 'Mirror', 6, { root: 'D:\\Photos', repo: '//nas/backup' });
    const { file } = await scenario(docOf({ exporters: [immichHome, resticB, nas, both] }), docOf());
    const answer = (await (await apply(applyBody(file, { items: ['exporters:both'] }))).json()) as Answer;
    const why = 'D:\\Photos is not on this machine; //nas/backup is a network folder, which AIM did not look for (switch it on in Settings)';
    expect(answer.switched_off).toEqual([{ key: 'exporters:both', why }]);
    expect(answer.switched_off[0]?.why.split(';')).toHaveLength(2);
  });

  it('keeps this machine’s keys for an item a file without keys replaces, and sets a key typed for a new item', async () => {
    await startStub();
    const changed = exporter('immich-home', 'immich', 'Immich (home)', 0, { url: 'http://elsewhere.lan', api_key: 'whatever' });
    const { file } = await scenario(docOf({ exporters: [changed, resticB, nas, immichPc] }), docOf());
    const res = await apply(applyBody(file, { items: ['exporters:immich-home', 'exporters:immich-pc'] }, { keys: { 'exporters:immich-pc': { api_key: TYPED } } }));
    expect(res.status).toBe(200);
    const stored = readStoredSettings(getDb()).exporters;
    expect(stored[0]?.config).toEqual({ url: 'http://elsewhere.lan', api_key: SECRET });
    expect(stored[3]?.config).toEqual({ url: 'http://pc.lan', api_key: TYPED });
  });

  it('brings in the link and the topic as typed, and refuses the items on their boxes while nothing is typed', async () => {
    await startStub();
    const { file } = await scenario(docOf({ exporters: [immichHome, resticB, nas, webhookHook], notifiers: [hook, ntfyPhone] }), docOf());
    const before = [storedRow(), revisionOf()];
    const ticked = { items: ['exporters:webhook-hook', 'notifiers:ntfy-phone'] };
    const refused = await apply(applyBody(file, ticked));
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({
      error: 'validation',
      items: [
        { key: 'exporters:webhook-hook', errors: ['Required'] },
        { key: 'notifiers:ntfy-phone', errors: ['Required'] },
      ],
      cards: [],
      errors: [],
    });
    expect([storedRow(), revisionOf()]).toEqual(before);
    const typed = { 'exporters:webhook-hook': { url: 'https://typed.lan/h/KEY' }, 'notifiers:ntfy-phone': { topic: 'typed-topic' } };
    const res = await apply(applyBody(file, ticked, { keys: typed }));
    expect(res.status).toBe(200);
    const stored = readStoredSettings(getDb());
    expect(stored.exporters.find((item) => item.id === 'webhook-hook')?.config).toEqual({ url: 'https://typed.lan/h/KEY' });
    expect(stored.notifiers.find((item) => item.id === 'ntfy-phone')?.config).toEqual({ server: 'https://ntfy.sh', topic: 'typed-topic' });
  });

  it('keeps this machine\'s link and topic for items a file without keys replaces', async () => {
    await startStub();
    const here = docOf({ exporters: [immichHome, resticB, nas, webhookHook], notifiers: [hook, ntfyPhone] });
    const remote = docOf({
      exporters: [immichHome, resticB, nas, { ...webhookHook, name: 'Renamed hook', config: { url: 'https://remote.lan/h/OTHER' } }],
      notifiers: [hook, { ...ntfyPhone, name: 'Renamed phone', config: { server: 'https://ntfy.example', topic: 'remote-topic' } }],
    });
    const { file } = await scenario(remote, here);
    const list = await listOf(file);
    expect(itemOf(list, 'exporters:webhook-hook')).toMatchObject({ mark: 'replaces', keys: [], ticked: false });
    const res = await apply(applyBody(file, { items: ['exporters:webhook-hook', 'notifiers:ntfy-phone'] }));
    expect(res.status).toBe(200);
    const stored = readStoredSettings(getDb());
    expect(stored.exporters.find((item) => item.id === 'webhook-hook')).toMatchObject({ name: 'Renamed hook', config: { url: hookAddress } });
    expect(stored.notifiers.find((item) => item.id === 'ntfy-phone')).toMatchObject({ name: 'Renamed phone', config: { server: 'https://ntfy.example', topic: TOPIC } });
  });

  it('brings in the link whole from a locked file', async () => {
    await startStub();
    const { file, password } = await scenario(docOf({ exporters: [immichHome, resticB, nas, webhookHook] }), docOf(), { secrets: true });
    const res = await apply(applyBody(file, { items: ['exporters:webhook-hook'] }, { password }));
    expect(res.status).toBe(200);
    expect(readStoredSettings(getDb()).exporters.find((item) => item.id === 'webhook-hook')?.config).toEqual({ url: hookAddress });
  }, 20_000);

  it('refuses a new item that needs a key when none was typed, on that item, and saves nothing', async () => {
    const s = await startStub();
    const { file } = await scenario(docOf({ exporters: [immichHome, resticB, nas, immichPc] }), docOf());
    const before = [storedRow(), revisionOf()];
    s.calls.length = 0;
    const res = await apply(applyBody(file, { items: ['exporters:immich-pc'] }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'validation', items: [{ key: 'exporters:immich-pc', errors: ['Required'] }], cards: [], errors: [] });
    expect([storedRow(), revisionOf()]).toEqual(before);
    expect(callsOf(s)).not.toContain('POST /settings/reload');
  });

  it('refuses the ticked general settings on the item general, and an error on a general setting nobody ticked as one on no item', async () => {
    const remote = docOf({ exporters: [immichHome] });
    remote.general.thumbnails = false;
    await startStub({ 'POST /settings/validate': () => ({ status: 200, body: { errors: [{ path: 'general.thumbnails', message: 'cannot be off here' }] } }) });
    const { file } = await scenario(remote, docOf({ exporters: [immichHome] }));
    const before = [storedRow(), revisionOf()];
    const ticked = await apply(applyBody(file, { general: true }));
    expect(ticked.status).toBe(400);
    expect(await ticked.json()).toEqual({ error: 'validation', items: [{ key: 'general', errors: ['cannot be off here'] }], cards: [], errors: [] });
    const unticked = await apply(applyBody(file, {}));
    expect(unticked.status).toBe(400);
    expect(await unticked.json()).toEqual({ error: 'validation', items: [], cards: [], errors: [{ path: 'general.thumbnails', message: 'cannot be off here' }] });
    expect([storedRow(), revisionOf()]).toEqual(before);
  });

  it('ignores a typed key for a path it did not offer a box for', async () => {
    await startStub();
    const hookTwo = { id: 'hook-2', type: 'webhook', name: 'Second phone', enabled: true, config: { url: 'http://two.lan', headers: { authorization: SECRET } } };
    const { file } = await scenario(docOf({ notifiers: [hook, hookTwo] }), docOf());
    await apply(applyBody(file, { items: ['notifiers:hook-2'] }, { keys: { 'notifiers:hook-2': { headers: TYPED, elsewhere: TYPED } } }));
    const stored = readStoredSettings(getDb()).notifiers.find((item) => item.id === 'hook-2');
    expect(stored?.config).toEqual({ url: 'http://two.lan' });
  });

  it('says what was left out: a secret that has no box, and a name a card’s rules no longer use', async () => {
    await startStub();
    const hookTwo = { id: 'hook-2', type: 'webhook', name: 'Second phone', enabled: true, config: { url: 'http://two.lan', headers: { authorization: SECRET } } };
    const { file } = await scenario(docOf({ notifiers: [hook, hookTwo] }), docOf({ exporters: [immichHome] }), {
      cards: [{ id: 'CARD', nickname: 'Body', rules: { exporters: ['restic-b', 'immich-home'] } }],
    });
    const answer = (await (await apply(applyBody(file, { items: ['notifiers:hook-2'], cards: ['CARD'] }))).json()) as Answer;
    expect(answer.left_out).toEqual([
      { key: 'notifiers:hook-2', why: 'headers is not in the file; set it on the Settings page' },
      { key: 'cards:CARD', why: 'no longer uses "Backup (restic)"' },
    ]);
    const written = readStoredSettings(getDb());
    expect(written.notifiers.map((item) => item.id)).toContain('hook-2');
  });

  it('says both lines of a card’s trimmed rules in its left-out reason, joined with a semicolon, when its last destination is left out', async () => {
    await startStub();
    const { file } = await scenario(docOf({ exporters: [immichHome, resticB] }), docOf({ exporters: [immichHome] }), {
      cards: [{ id: 'CARD', nickname: 'Body', rules: { exporters: ['restic-b'] } }],
    });
    const answer = (await (await apply(applyBody(file, { cards: ['CARD'] }))).json()) as Answer;
    expect(answer.left_out).toEqual([{ key: 'cards:CARD', why: 'no longer uses "Backup (restic)"; sends its files nowhere until you pick a destination' }]);
  });

  it('gives an item whose id is used here by an item of another type a new id, and the cards’ rules follow it', async () => {
    const s = await startStub();
    const clash = exporter('shared', 'folder', 'A folder', 5, { root: '/mnt/x' });
    const { file, password } = await scenario(docOf({ exporters: [immichHome, clash] }), docOf({ exporters: [exporter('shared', 'immich', 'Immich', 0, { url: 'http://x.lan', api_key: SECRET })] }), {
      secrets: true,
      cards: [{ id: 'CARD', rules: { exporters: ['shared'] } }],
    });
    const list = await listOf(file, password);
    expect(itemOf(list, 'exporters:shared')).toMatchObject({ mark: 'new', idTaken: true });
    s.calls.length = 0;
    const res = await apply(applyBody(file, { items: ['exporters:shared'], cards: ['CARD'] }, { password }));
    expect(res.status).toBe(200);
    const stored = readStoredSettings(getDb()).exporters;
    expect(stored.map((item) => item.id)).toEqual(['shared', expect.stringMatching(/^folder-[0-9a-f]{6}$/)]);
    expect(stored[0]?.type).toBe('immich');
    const written = s.calls.at(-1)?.body as { cards: Array<{ rules: { exporters: string[] } }> };
    expect(written.cards[0]?.rules.exporters).toEqual([stored[1]?.id]);
  }, 20_000);

  it('takes a name out of a card’s rules when it is an unticked file item whose id another item here already has, so the card never copies to that one', async () => {
    const s = await startStub();
    const clash = exporter('shared', 'folder', 'A folder', 5, { root: '/mnt/x' });
    const mine = exporter('shared', 'immich', 'Immich', 1, { url: 'http://x.lan', api_key: SECRET });
    const { file, password } = await scenario(docOf({ exporters: [immichHome, clash] }), docOf({ exporters: [immichHome, mine] }), {
      secrets: true,
      cards: [{ id: 'CARD', rules: { exporters: ['shared', 'immich-home'] } }],
    });
    s.calls.length = 0;
    const res = await apply(applyBody(file, { cards: ['CARD'] }, { password }));
    expect(res.status).toBe(200);
    const answer = (await res.json()) as Answer;
    expect(answer.left_out).toEqual([{ key: 'cards:CARD', why: 'no longer uses "A folder"' }]);
    const written = s.calls.at(-1)?.body as { cards: Array<{ rules: { exporters: string[] } }> };
    expect(written.cards[0]?.rules.exporters).toEqual(['immich-home']);
  }, 20_000);

  it('answers 409 with a new list when the revision has moved, and writes nothing', async () => {
    const s = await startStub();
    const { file, password } = await scenario(docOf({ exporters: [immichHome, resticB, nas, immichPc] }), docOf(), { secrets: true });
    const stale = applyBody(file, { items: ['exporters:immich-pc'] }, { password });
    useDoc(docOf());
    const row = storedRow();
    s.calls.length = 0;
    const res = await apply(stale);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; list: List };
    expect(body.error).toBe('stale');
    expect(body.list.revision).toBe(revisionOf());
    expect(body.list.items.find((item) => item.key === 'exporters:immich-pc')?.mark).toBe('new');
    expect(storedRow()).toBe(row);
    expect(callsOf(s)).not.toContain('POST /settings/reload');
  }, 20_000);

  it('answers 400 with the check’s errors on their items, and the cards’ on theirs, and saves nothing', async () => {
    await startStub();
    const broken = exporter('broken', 'folder', 'Broken', 5, { root: '/x', reject: true });
    const { file, password } = await scenario(docOf({ exporters: [immichHome, resticB, nas, broken] }), docOf(), {
      secrets: true,
      cards: [{ id: 'BAD-CARD', nickname: 'Bad' }, { id: 'GOOD', nickname: 'Good' }],
    });
    const before = [storedRow(), revisionOf()];
    const res = await apply(applyBody(file, { items: ['exporters:broken'], cards: ['BAD-CARD', 'GOOD'] }, { password }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'validation',
      items: [{ key: 'exporters:broken', errors: ['rejected'] }],
      cards: [{ id: 'BAD-CARD', errors: ['rules refused'] }],
      errors: [],
    });
    expect([storedRow(), revisionOf()]).toEqual(before);
  }, 20_000);

  it('leaves the document as it was when the worker is down before the write', async () => {
    await startStub();
    const { file, password } = await scenario(docOf({ exporters: [immichHome, resticB, nas, immichPc] }), docOf(), { secrets: true });
    const before = [storedRow(), revisionOf()];
    await startStub({ 'POST /settings/validate': hangUp });
    const res = await apply(applyBody(file, { items: ['exporters:immich-pc'] }, { password }));
    expect(res.status).toBe(503);
    expect([storedRow(), revisionOf()]).toEqual(before);
  }, 20_000);

  it('answers 503 too when the worker is down at the very first call, and saves nothing', async () => {
    await startStub();
    const { file, password } = await scenario(docOf({ exporters: [immichHome, resticB, nas, immichPc] }), docOf(), { secrets: true });
    const body = applyBody(file, { items: ['exporters:immich-pc'] }, { password });
    const before = storedRow();
    await startStub({ 'GET /plugins': hangUp });
    expect((await apply(body)).status).toBe(503);
    expect(storedRow()).toBe(before);
  }, 20_000);

  it('says the cards did not come in when the worker is lost after the document was written', async () => {
    await startStub();
    const { file, password } = await scenario(docOf({ exporters: [immichHome, resticB, nas, immichPc] }), docOf(), {
      secrets: true,
      cards: [{ id: 'CARD-A', nickname: 'A7' }],
    });
    const before = revisionOf();
    await startStub({
      'POST /volumes/import': (req, body) => ((body as ImportBody).trial ? importAnswer(req, body) : hangUp(req, body)),
    });
    const res = await apply(applyBody(file, { items: ['exporters:immich-pc'], cards: ['CARD-A'] }, { password }));
    expect(res.status).toBe(200);
    const answer = (await res.json()) as Answer;
    expect(answer).toMatchObject({ ok: true, revision: before + 1, cards: { written: false, count: 1 }, message: 'The settings came in; the cards did not. Load the file again for the cards.' });
    expect(rowIds('exporters')).toContain('immich-pc');
  }, 20_000);

  it('logs which card the worker refused at the real write, with its errors, and tells the person the cards did not come in', async () => {
    await startStub();
    const { file, password } = await scenario(docOf({ exporters: [immichHome, resticB, nas, immichPc] }), docOf(), {
      secrets: true,
      cards: [{ id: 'CARD-A', nickname: 'A7' }],
    });
    await startStub({
      'POST /volumes/import': (req, body) =>
        (body as ImportBody).trial ? importAnswer(req, body) : { status: 200, body: { written: false, cards: [{ id: 'CARD-A', errors: [{ path: 'rules', message: 'a card connected meanwhile' }, { path: 'rules.line\nbreak', message: 'one\r\ntwo' }, { path: 'name', message: 'spoofed\u202Etxt.exe and\u2028another line, with café' }, { path: 'long', message: 'x'.repeat(300) }] }] } },
    });
    logs.error.mockClear();
    const res = await apply(applyBody(file, { items: ['exporters:immich-pc'], cards: ['CARD-A'] }, { password }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as Answer).cards).toEqual({ written: false, count: 1 });
    // The worker's words stay readable; what could split or forge a line (a line break, a control character, a bidirectional override) becomes a space, and a long message is cut with a mark.
    expect(logs.error.mock.calls).toEqual([
      [
        'The settings came in, but the cards could not be written:',
        `CARD-A: rules: a card connected meanwhile; CARD-A: rules.line break: one two; CARD-A: name: spoofed txt.exe and another line, with café; CARD-A: long: ${'x'.repeat(200)}…`,
      ],
    ]);
  }, 20_000);

  it('reads an unlocked file as holding no keys whatever its head says: a replacing item keeps this machine’s key', async () => {
    await startStub();
    const changed = exporter('immich-home', 'immich', 'Immich (home)', 0, { url: 'http://elsewhere.lan', api_key: 'whatever' });
    const { file } = await scenario(docOf({ exporters: [changed, resticB, nas] }), docOf());
    (file as { head: { secrets: boolean } }).head.secrets = true;
    expect(((await listOf(file)).head as { secrets: boolean }).secrets).toBe(false);
    const res = await apply(applyBody(file, { items: ['exporters:immich-home'] }));
    expect(res.status).toBe(200);
    expect(readStoredSettings(getDb()).exporters[0]?.config).toEqual({ url: 'http://elsewhere.lan', api_key: SECRET });
  });

  it('answers 409 with a new list when the row moves after the early check and before the write, and writes nothing', async () => {
    await startStub();
    const { file, password } = await scenario(docOf({ exporters: [immichHome, resticB, nas, immichPc] }), docOf(), { secrets: true });
    const body = applyBody(file, { items: ['exporters:immich-pc'] }, { password });
    const moved = docOf({ exporters: [immichHome] });
    let moves = 0;
    const s = await startStub({
      'POST /settings/validate': (_req, doc) => {
        if (moves++ === 0) useDoc(moved);
        return { status: 200, body: { errors: errorsOf(doc) } };
      },
    });
    const res = await apply(body);
    expect(res.status).toBe(409);
    const answer = (await res.json()) as { error: string; list: List };
    expect(answer.error).toBe('stale');
    expect(answer.list.revision).toBe(revisionOf());
    expect(JSON.parse(storedRow())).toEqual(moved);
    expect(callsOf(s)).not.toContain('POST /settings/reload');
  }, 20_000);

  it('brings the general settings in when they are ticked, says so, and finds them in the stored document', async () => {
    await startStub();
    const remote = docOf();
    remote.general.poll_interval_s = 9;
    const { file, password } = await scenario(remote, docOf(), { secrets: true });
    const before = revisionOf();
    const answer = (await (await apply(applyBody(file, { general: true }, { password }))).json()) as Answer;
    expect(answer).toMatchObject({ ok: true, revision: before + 1, came_in: ['general'] });
    expect(readStoredSettings(getDb()).general.poll_interval_s).toBe(9);
    expect(logs.info.mock.calls.at(-1)).toEqual([expect.stringContaining(': 1 items and 0 cards in, 0 switched off, 0 left out')]);
  }, 20_000);

  it('does not write the document when only cards are ticked, or nothing: the stored revision comes back and the worker is not asked to reload', async () => {
    await startStub();
    const { file, password } = await scenario(docOf({ exporters: [immichHome, resticB, nas, immichPc] }), docOf(), { secrets: true, cards: [{ id: 'CARD-A', nickname: 'A7' }] });
    const before = [storedRow(), revisionOf()];
    const s = await startStub();
    const cardsOnly = (await (await apply(applyBody(file, { cards: ['CARD-A'] }, { password }))).json()) as Answer;
    expect(cardsOnly).toMatchObject({ ok: true, revision: before[1], reloaded: true, came_in: [], cards: { written: true, count: 1 } });
    const nothing = (await (await apply(applyBody(file, {}, { password }))).json()) as Answer;
    expect(nothing).toMatchObject({ ok: true, revision: before[1], reloaded: true, came_in: [], cards: { written: true, count: 0 } });
    expect([storedRow(), revisionOf()]).toEqual(before);
    expect(callsOf(s)).not.toContain('POST /settings/reload');
    expect(s.calls.filter((call) => call.path === '/volumes/import' && !(call.body as ImportBody).trial)).toHaveLength(1);
  }, 20_000);

  it('is harmless to load the same file twice', async () => {
    await startStub();
    const { file, password } = await scenario(docOf({ exporters: [immichHome, resticB, nas, immichPc, nasD] }), docOf(), {
      secrets: true,
      cards: [{ id: 'CARD-A', nickname: 'A7', rules: { exporters: ['immich-pc'] } }],
    });
    const ticked = { items: ['exporters:immich-pc', 'exporters:nas-d'], cards: ['CARD-A'] };
    await apply(applyBody(file, ticked, { password }));
    const once = readStoredSettings(getDb());
    const second = await apply(applyBody(file, ticked, { password }));
    expect(second.status).toBe(200);
    expect(readStoredSettings(getDb())).toEqual(once);
  }, 20_000);

  it('writes the log line of a load, with counts and the file’s version and platform, never a value', async () => {
    await startStub();
    const { file, password } = await scenario(docOf({ exporters: [immichHome, resticB, nas, immichPc, nasD] }), docOf(), {
      secrets: true,
      cards: [{ id: 'CARD-A', nickname: 'A7' }],
    });
    logs.info.mockClear();
    await apply(applyBody(file, { items: ['exporters:immich-pc', 'exporters:nas-d'], cards: ['CARD-A'] }, { password }));
    const head = (file as { head: { aim_version: string; platform: string } }).head;
    expect(logs.info.mock.calls).toEqual([[`Settings loaded from a file made by AIM ${head.aim_version} on ${head.platform}: 2 items and 1 cards in, 1 switched off, 0 left out`]]);
  }, 20_000);

  it('refuses a locked file with no password, as the read does, and saves nothing', async () => {
    await startStub();
    const { file } = await scenario(docOf({ exporters: [immichHome, immichPc] }), docOf(), { secrets: true });
    const res = await apply(applyBody(file, { items: ['exporters:immich-pc'] }));
    expect([res.status, await res.json()]).toEqual([400, { error: 'password' }]);
  }, 20_000);
});

/**
 * The reply schemas of docs/openapi.yaml are written by hand: each one has the property names (and the required ones) of a real answer, so
 * a field renamed in the code and not in the document fails here.
 */
describe('the reply schemas of docs/openapi.yaml', { timeout: 20_000 }, () => {
  type Schema = { properties?: Record<string, unknown>; required?: string[]; oneOf?: Schema[] };
  const schemas = (): Record<string, Schema> => (loadYaml(WEB_DOC) as { components: { schemas: Record<string, Schema> } }).components.schemas;
  /** The schema's properties are the answer's keys and the `optional` ones; its required list is the answer's keys (or `required`). */
  function expectShape(name: string, answer: object, optional: string[] = [], schema: Schema | undefined = schemas()[name], required?: string[]): void {
    const keys = Object.keys(answer).toSorted();
    expect(Object.keys(schema?.properties ?? {}).toSorted(), `${name} properties`).toEqual([...keys, ...optional].toSorted());
    expect((schema?.required ?? []).toSorted(), `${name} required`).toEqual(required ?? keys);
  }

  it('name the keys the save, the list, an item, a card, the apply and a refusal answer with', async () => {
    const immichPc = exporter('immich-pc', 'immich', 'Immich (pc)', 3, { url: 'http://pc.lan', api_key: SECRET });
    const remote = docOf({ exporters: [immichHome, resticB, nas, immichPc] });
    remote.general.poll_interval_s = 9;
    await startStub();
    const { file, password } = await scenario(remote, docOf(), { secrets: true, cards: [{ id: 'CARD-A', nickname: 'A7', label: 'EOS' }] });
    expectShape('SettingsFileSaveReply', await savedFile());

    const list = await listOf(file, password);
    expectShape('SettingsFileList', list);
    expectShape('head of the list', list.head, [], schemas()['SettingsFileList']?.properties?.['head'] as Schema);
    const general = schemas()['SettingsFileList']?.properties?.['general'] as Schema;
    expectShape('general of the list', list.general ?? {}, [], general.oneOf?.find((one) => one.properties !== undefined));
    expectShape('SettingsFileItem', itemOf(list, 'exporters:immich-pc'));
    expectShape('SettingsFileCard', list.cards[0] ?? {});

    // The first apply loses the worker at the cards; its answer carries the message.
    const lost = await startStub({ 'POST /volumes/import': (req, body) => ((body as ImportBody).trial ? importAnswer(req, body) : hangUp(req, body)) });
    const ticked = { items: ['exporters:immich-pc'], cards: ['CARD-A'] };
    const withMessage = (await (await apply(applyBody(file, ticked, { password }))).json()) as object;
    expect(Object.keys(withMessage)).toContain('message');
    await lost.close();
    await startStub();
    const plain = (await (await apply(applyBody(file, { general: true, cards: ['CARD-A'] }, { password }))).json()) as object;
    expectShape('SettingsFileApplyReply', plain, ['message']);
    expectShape('SettingsFileApplyReply', Object.fromEntries(Object.entries(withMessage).filter(([key]) => key !== 'message')), ['message']);

    const broken = exporter('broken', 'folder', 'Broken', 5, { root: '/x', reject: true });
    useDoc(docOf());
    const refused = await scenario(docOf({ exporters: [immichHome, resticB, nas, broken] }), docOf(), { secrets: true });
    const refusal = (await (await apply(applyBody(refused.file, { items: ['exporters:broken'] }, { password: refused.password }))).json()) as object;
    expectShape('SettingsFileRefusal', refusal, ['message'], undefined, ['error']);
  });

  it('name the keys an item’s key box, a switched-off entry, a left-out entry and the 409 answer carry', async () => {
    const immichPc = exporter('immich-pc', 'immich', 'Immich (pc)', 3, { url: 'http://pc.lan', api_key: SECRET });
    const nasD = exporter('nas-d', 'folder', 'NAS folder', 4, { root: 'D:\\Photos' });
    const hookTwo = { id: 'hook-2', type: 'webhook', name: 'Second phone', enabled: true, config: { url: 'http://two.lan', headers: { authorization: SECRET } } };
    await startStub();

    // A file without keys offers a box for the key of a new destination.
    const open = await scenario(docOf({ exporters: [immichHome, resticB, nas, immichPc], notifiers: [hook, hookTwo] }), docOf());
    const box = itemOf(await listOf(open.file), 'exporters:immich-pc').keys[0];
    expect(box, 'a key box on the item').toBeDefined();
    const items = (schemas()['SettingsFileItem']?.properties?.['keys'] as { items: Schema }).items;
    expectShape('key box of an item', box ?? {}, [], items);

    // The same file applied with no key typed leaves the notifier's headers out.
    const typed = (await (await apply(applyBody(open.file, { items: ['notifiers:hook-2'] }))).json()) as { left_out: object[] };
    expect(typed.left_out).toHaveLength(1);
    const applyReply = schemas()['SettingsFileApplyReply']?.properties ?? {};
    expectShape('left-out entry of the apply answer', typed.left_out[0] ?? {}, [], (applyReply['left_out'] as { items: Schema }).items);

    // A folder that is not on this machine comes in switched off.
    useDoc(docOf());
    const folder = await scenario(docOf({ exporters: [immichHome, resticB, nas, nasD] }), docOf(), { secrets: true });
    const off = (await (await apply(applyBody(folder.file, { items: ['exporters:nas-d'] }, { password: folder.password }))).json()) as { switched_off: object[] };
    expect(off.switched_off).toHaveLength(1);
    expectShape('switched-off entry of the apply answer', off.switched_off[0] ?? {}, [], (applyReply['switched_off'] as { items: Schema }).items);

    // A revision that has moved answers 409 with the error and a new list.
    const stale = applyBody(folder.file, { items: ['exporters:nas-d'] }, { password: folder.password });
    useDoc(docOf({ exporters: [immichHome] }));
    const res = await apply(stale);
    expect(res.status).toBe(409);
    const conflict = (await res.json()) as object;
    const applyPath = (loadYaml(WEB_DOC) as { paths: Record<string, { post: { responses: Record<string, { content: { 'application/json': { schema: Schema } } }> } }> }).paths['/api/settings/file/apply'];
    expectShape('the 409 answer of the apply', conflict, [], applyPath?.post.responses['409']?.content['application/json'].schema);
  });
});

describe('who may call', () => {
  it('answers 401 without a session on all three, and never calls the worker', async () => {
    const s = await startStub();
    useDoc(docOf());
    expect((await save({ secrets: false }, { session: false })).status).toBe(401);
    expect((await read({ file: {} }, { session: false })).status).toBe(401);
    expect((await apply({}, { session: false })).status).toBe(401);
    expect(s.calls).toEqual([]);
  });

  it('answers 403 without the CSRF token on all three, and never calls the worker', async () => {
    const s = await startStub();
    useDoc(docOf());
    expect((await save({ secrets: false }, { csrf: false })).status).toBe(403);
    expect((await read({ file: {} }, { csrf: false })).status).toBe(403);
    expect((await apply({}, { csrf: false })).status).toBe(403);
    expect(s.calls).toEqual([]);
  });

  it('answers 413 for a body over 8 MiB on the read and the apply, and takes one under it', async () => {
    const s = await startStub();
    const filler = 'x'.repeat(8 * 1024 * 1024 + 1);
    expect((await read({ file: { filler } })).status).toBe(413);
    expect((await apply({ file: { filler } })).status).toBe(413);
    const big = 'x'.repeat(2 * 1024 * 1024);
    expect((await read({ file: { big } })).status).toBe(400);
    expect(s.calls).toEqual([]);
  });

  it('keeps the save to the usual 1 MiB, and answers 400 to an apply body that is not the shape', async () => {
    await startStub();
    expect((await save({ secrets: false, pad: 'x'.repeat(1024 * 1024 + 1) })).status).toBe(413);
    const res = await apply({ file: {}, revision: -1, ticked: {}, keys: {} });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('validation');
  });

  it('runs all three on the nodejs runtime', () => {
    expect([saveRoute.runtime, readRoute.runtime, applyRoute.runtime]).toEqual(['nodejs', 'nodejs', 'nodejs']);
  });
});
