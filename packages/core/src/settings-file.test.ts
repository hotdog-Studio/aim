import { AppSettingsSchema, GeneralSettingsSchema } from './settings.ts';
import type { AppSettings, ExporterInstance, GeneralSettings, NotifierInstance, SourceInstance, TransformInstance } from './settings.ts';
import {
  SETTINGS_FILE_FORMAT,
  cardsToWrite,
  fileFieldValues,
  isNetworkPath,
  itemKey,
  itemRemovesFiles,
  markCards,
  markGeneral,
  markItems,
  mergeSettings,
  networkFolders,
  readSettingsFile,
  removingAfterImport,
} from './settings-file.ts';
import type { ItemList, MergeOptions, SettingsFile, SettingsFileCard, SettingsFileHead } from './settings-file.ts';

const NOT_A_FILE = 'This is not an AIM settings file';
const TOO_NEW = 'This file was made by a newer AIM; update this one first';

const head = (over: Partial<SettingsFileHead> = {}): SettingsFileHead => ({
  kind: 'aim-settings',
  format: SETTINGS_FILE_FORMAT,
  aim_version: '1.20.9',
  platform: 'win32',
  packaging: 'desktop',
  saved_at: '2026-12-29T10:00:00.000Z',
  secrets: false,
  ...over,
});

const exporter = (id: string, type: string, over: Partial<ExporterInstance> = {}): ExporterInstance => ({
  id,
  type,
  name: id,
  enabled: true,
  order: 0,
  config: {},
  ...over,
});
const transform = (id: string, type: string, over: Partial<TransformInstance> = {}): TransformInstance => ({
  ...exporter(id, type),
  apply_to: { kinds: ['photo', 'video'] },
  keep_original: true,
  ...over,
});
const notifier = (id: string, type: string, over: Partial<NotifierInstance> = {}): NotifierInstance => ({
  id,
  type,
  name: id,
  enabled: true,
  events: ['job.finished'],
  title: 'AIM',
  body: '{job.name}',
  config: {},
  ...over,
});
const source = (id: string, type: string, over: Partial<SourceInstance> = {}): SourceInstance => ({ id, type, name: id, enabled: true, config: {}, ...over });

const settings = (over: Partial<Pick<AppSettings, 'exporters' | 'transforms' | 'notifiers' | 'sources'>> = {}): AppSettings =>
  AppSettingsSchema.parse({ exporters: [], transforms: [], notifiers: [], sources: [], ...over });

const card = (id: string, over: Partial<SettingsFileCard> = {}): SettingsFileCard => ({
  id,
  nickname: null,
  ignored: false,
  rules: null,
  label: null,
  vendor: null,
  model: null,
  fstype: null,
  size: null,
  ...over,
});

type OpenFile = Extract<SettingsFile, { body: unknown }>;

const openFile = (): OpenFile => ({
  head: head(),
  body: { settings: settings({ exporters: [exporter('folder-a1b2c3', 'folder')] }), left_out: {}, cards: [card('card-1', { nickname: 'Front' })] },
});

describe('the file', () => {
  it('comes back equal from JSON text, open and locked', () => {
    const open = openFile();
    const read = readSettingsFile(JSON.stringify(open));
    expect(read).toEqual({ ok: true, file: open, head: open.head });

    const locked: SettingsFile = {
      head: head({ secrets: true }),
      locked: { kdf: 'scrypt', salt: 'c2FsdA==', iv: 'aXY=', tag: 'dGFn', data: 'ZGF0YQ==' },
    };
    expect(readSettingsFile(JSON.stringify(locked))).toEqual({ ok: true, file: locked, head: locked.head });
  });

  it('is refused in words when it is no AIM settings file', () => {
    const refused = { ok: false, problem: NOT_A_FILE };
    expect(readSettingsFile('')).toEqual(refused);
    expect(readSettingsFile('{not json')).toEqual(refused);
    expect(readSettingsFile('[]')).toEqual(refused);
    expect(readSettingsFile('null')).toEqual(refused);
    expect(readSettingsFile(JSON.stringify({ ...openFile(), head: head({ kind: 'other' as 'aim-settings' }) }))).toEqual(refused);
    expect(readSettingsFile(JSON.stringify({ head: head() }))).toEqual(refused);
    expect(readSettingsFile(JSON.stringify({ head: head(), body: { settings: {}, left_out: {} } }))).toEqual(refused);
    expect(readSettingsFile(JSON.stringify({ head: head({ format: 0 }), body: openFile().body }))).toEqual(refused);
    expect(readSettingsFile(JSON.stringify({ head: head({ platform: 'plan9' as 'linux' }), body: openFile().body }))).toEqual(refused);
  });

  it('refuses a file with both a body and a lock, or a lock that is not scrypt', () => {
    const both = { ...openFile(), locked: { kdf: 'scrypt', salt: 'a', iv: 'b', tag: 'c', data: 'd' } };
    expect(readSettingsFile(JSON.stringify(both))).toEqual({ ok: false, problem: NOT_A_FILE });
    const other = { head: head(), locked: { kdf: 'argon2', salt: 'a', iv: 'b', tag: 'c', data: 'd' } };
    expect(readSettingsFile(JSON.stringify(other))).toEqual({ ok: false, problem: NOT_A_FILE });
  });

  it('is refused as made by a newer AIM, even when its shape is not the one read here', () => {
    const newer = { head: { kind: 'aim-settings', format: SETTINGS_FILE_FORMAT + 1, something_new: true }, body: 'whatever' };
    expect(readSettingsFile(JSON.stringify(newer))).toEqual({ ok: false, problem: TOO_NEW });
  });

  it('refuses a head with a key the schema does not know', () => {
    const odd = { ...openFile(), head: { ...head(), extra: 1 } };
    expect(readSettingsFile(JSON.stringify(odd))).toEqual({ ok: false, problem: NOT_A_FILE });
  });

  it('drops a key it does not know in the body and still reads the file', () => {
    const open = openFile();
    const read = readSettingsFile(JSON.stringify({ ...open, body: { ...open.body, extra: 1 } }));
    expect(read).toEqual({ ok: true, file: open, head: open.head });
  });

  it('reads a saved_at with an offset and refuses one that is no date and time', () => {
    const offset = head({ saved_at: '2026-12-29T10:00:00+01:00' });
    const read = readSettingsFile(JSON.stringify({ ...openFile(), head: offset }));
    expect(read.ok && read.file.head.saved_at).toBe('2026-12-29T10:00:00+01:00');
    for (const saved_at of ['yesterday', '2026-12-29', '']) {
      expect(readSettingsFile(JSON.stringify({ ...openFile(), head: head({ saved_at }) }))).toEqual({ ok: false, problem: NOT_A_FILE });
    }
  });

  it('refuses a card nickname over 80 characters and keeps one of 80', () => {
    const withNickname = (nickname: string): string =>
      JSON.stringify({ ...openFile(), body: { ...openFile().body, cards: [card('card-1', { nickname })] } });
    expect(readSettingsFile(withNickname('n'.repeat(80))).ok).toBe(true);
    expect(readSettingsFile(withNickname('n'.repeat(81)))).toEqual({ ok: false, problem: NOT_A_FILE });
  });

  it('refuses a format that is not a number, a text one included, as no AIM settings file', () => {
    for (const format of ['2', '1', null, true]) {
      const text = JSON.stringify({ ...openFile(), head: { ...head(), format } });
      expect(readSettingsFile(text), String(format)).toEqual({ ok: false, problem: NOT_A_FILE });
    }
  });

  it('judges a format between whole numbers by its size: above this one it is newer, below it is no file', () => {
    const withFormat = (format: number): string => JSON.stringify({ ...openFile(), head: { ...head(), format } });
    expect(readSettingsFile(withFormat(1.5))).toEqual({ ok: false, problem: TOO_NEW });
    expect(readSettingsFile(withFormat(0.5))).toEqual({ ok: false, problem: NOT_A_FILE });
  });

  it('hands back the head as it stands in the text', () => {
    const text = JSON.stringify(openFile());
    const parsedHead = (JSON.parse(text) as { head: unknown }).head;
    const read = readSettingsFile(text);
    expect(read.ok && read.head).toEqual(parsedHead);
  });
});

const KEY_SCHEMA = { type: 'object', properties: { url: { type: 'string' }, api_key: { type: 'string', secret: true } } };
const PLAIN_SCHEMA = { type: 'object', properties: { root: { type: 'string' } } };
/** A type whose address works as a password: the file leaves it out without being a secret. */
const HOOK_SCHEMA = { type: 'object', properties: { url: { type: 'string', omit_from_file: true }, method: { type: 'string' } } };

/** A `schemaOf` that knows the types it is given, each with the one schema. */
const knowing = (...types: string[]) => (_list: ItemList, type: string): Record<string, unknown> | undefined => {
  if (!types.includes(type)) return undefined;
  if (type === 'hook') return HOOK_SCHEMA;
  return type === 'immich' ? KEY_SCHEMA : PLAIN_SCHEMA;
};

const marksOf = (file: AppSettings, here: AppSettings, schemaOf = knowing('immich', 'folder', 'heic', 'ntfy', 'volumes'), secrets = false) =>
  markItems({ settings: file, secrets }, here, schemaOf);

describe('itemKey', () => {
  it('joins the list and the id', () => {
    expect(itemKey('exporters', 'folder-a1b2c3')).toBe('exporters:folder-a1b2c3');
  });
});

describe('markItems', () => {
  it('marks an item that matches nothing here as new, and says what it is', () => {
    const marks = marksOf(settings({ exporters: [exporter('folder-a', 'folder', { name: 'Photos' })] }), settings());
    expect(marks).toEqual([
      { key: 'exporters:folder-a', list: 'exporters', id: 'folder-a', type: 'folder', name: 'Photos', mark: 'new', sameName: false, idTaken: false },
    ]);
  });

  it('marks an item whose type this system does not describe as not_on_system, matched or not', () => {
    const file = settings({ exporters: [exporter('gone-a', 'gone')], notifiers: [notifier('gone-b', 'gone')] });
    const here = settings({ notifiers: [notifier('gone-b', 'gone')] });
    expect(marksOf(file, here).map((m) => [m.key, m.mark])).toEqual([
      ['exporters:gone-a', 'not_on_system'],
      ['notifiers:gone-b', 'not_on_system'],
    ]);
  });

  it('marks a match with other content as replaces and one with the same content as same', () => {
    const here = settings({ exporters: [exporter('folder-a', 'folder', { config: { root: '/a' } }), exporter('folder-b', 'folder', { config: { root: '/b' } })] });
    const file = settings({ exporters: [exporter('folder-a', 'folder', { config: { root: '/other' } }), exporter('folder-b', 'folder', { config: { root: '/b' } })] });
    expect(marksOf(file, here).map((m) => [m.id, m.mark])).toEqual([['folder-a', 'replaces'], ['folder-b', 'same']]);
  });

  it('leaves a field marked omit_from_file out of both sides when the file holds no secrets, and compares it when it does', () => {
    const hook = (url: string | undefined) => exporter('hook-a', 'hook', { config: url === undefined ? { method: 'POST' } : { url, method: 'POST' } });
    const here = settings({ exporters: [hook('https://here.lan/h/KEY')] });
    const schemaOf = knowing('hook');
    expect(markItems({ settings: settings({ exporters: [hook(undefined)] }), secrets: false }, here, schemaOf).map((m) => m.mark)).toEqual(['same']);
    expect(markItems({ settings: settings({ exporters: [hook('https://file.lan/h/OTHER')] }), secrets: true }, here, schemaOf).map((m) => m.mark)).toEqual(['replaces']);
  });

  it('judges all four lists and keeps the file order list by list', () => {
    const file = settings({
      exporters: [exporter('folder-a', 'folder')],
      transforms: [transform('heic-a', 'heic')],
      notifiers: [notifier('ntfy-a', 'ntfy')],
      sources: [source('volumes', 'volumes')],
    });
    const here = settings({ transforms: [transform('heic-a', 'heic', { keep_original: false })], sources: [source('volumes', 'volumes')] });
    expect(marksOf(file, here).map((m) => [m.list, m.id, m.mark])).toEqual([
      ['exporters', 'folder-a', 'new'],
      ['transforms', 'heic-a', 'replaces'],
      ['notifiers', 'ntfy-a', 'new'],
      ['sources', 'volumes', 'same'],
    ]);
  });

  it('needs the list, the id and the type all equal to match', () => {
    const file = settings({ exporters: [exporter('x-1', 'folder')], notifiers: [notifier('n-1', 'ntfy')] });
    const here = settings({ exporters: [exporter('x-1', 'immich')], transforms: [transform('n-1', 'heic')] });
    expect(marksOf(file, here).map((m) => [m.id, m.mark])).toEqual([['x-1', 'new'], ['n-1', 'new']]);
  });

  it('counts a different enabled flag as a change, and a different place as none', () => {
    const here = settings({ exporters: [exporter('folder-a', 'folder', { order: 0 }), exporter('folder-b', 'folder', { order: 1 })] });
    const reordered = settings({ exporters: [exporter('folder-b', 'folder', { order: 0 }), exporter('folder-a', 'folder', { order: 7 })] });
    expect(marksOf(reordered, here).map((m) => m.mark)).toEqual(['same', 'same']);
    const switched = settings({ exporters: [exporter('folder-a', 'folder', { enabled: false })] });
    expect(marksOf(switched, here).map((m) => m.mark)).toEqual(['replaces']);
  });

  it('compares the other fields of a transform and a notifier too', () => {
    const here = settings({ transforms: [transform('heic-a', 'heic', { group: { by: 'sequence' } })], notifiers: [notifier('ntfy-a', 'ntfy')] });
    const file = settings({ transforms: [transform('heic-a', 'heic', { group: { by: 'bracket' } })], notifiers: [notifier('ntfy-a', 'ntfy', { events: ['job.problem'] })] });
    expect(marksOf(file, here).map((m) => m.mark)).toEqual(['replaces', 'replaces']);
  });

  describe('how two values are compared', () => {
    const marks = (file: Partial<ExporterInstance>, here: Partial<ExporterInstance>): string[] =>
      marksOf(
        settings({ exporters: [exporter('folder-a', 'folder', file)] }),
        settings({ exporters: [exporter('folder-a', 'folder', here)] }),
      ).map((m) => m.mark);

    it('does not mind the order of the keys of an object', () => {
      expect(marks({ config: { root: '/a', deep: { x: 1, y: 2 } } }, { config: { deep: { y: 2, x: 1 }, root: '/a' } })).toEqual(['same']);
    });

    it('counts a key holding undefined as a key that is not there', () => {
      expect(marks({ config: { root: '/a', gone: undefined } }, { config: { root: '/a' } })).toEqual(['same']);
      expect(marks({ config: { root: '/a' } }, { config: { root: '/a', gone: undefined } })).toEqual(['same']);
      expect(marks({ config: { root: '/a', other: 1 } }, { config: { root: '/a' } })).toEqual(['replaces']);
    });

    it('minds the order of the items of a list', () => {
      expect(marks({ config: { roots: ['/a', '/b'] } }, { config: { roots: ['/a', '/b'] } })).toEqual(['same']);
      expect(marks({ config: { roots: ['/a', '/b'] } }, { config: { roots: ['/b', '/a'] } })).toEqual(['replaces']);
      expect(marks({ config: { roots: ['/a'] } }, { config: { roots: ['/a', '/b'] } })).toEqual(['replaces']);
    });
  });

  describe('the same, with and without secrets', () => {
    const here = settings({ exporters: [exporter('immich-a', 'immich', { config: { url: 'https://photos', api_key: 'secret-here' } })] });
    const otherKey = settings({ exporters: [exporter('immich-a', 'immich', { config: { url: 'https://photos', api_key: 'secret-file' } })] });
    const noKey = settings({ exporters: [exporter('immich-a', 'immich', { config: { url: 'https://photos' } })] });

    it('leaves the secret fields out of both sides for a file without secrets', () => {
      expect(marksOf(otherKey, here, undefined, false).map((m) => m.mark)).toEqual(['same']);
      expect(marksOf(noKey, here, undefined, false).map((m) => m.mark)).toEqual(['same']);
    });

    it('still sees a changed plain field in a file without secrets', () => {
      const moved = settings({ exporters: [exporter('immich-a', 'immich', { config: { url: 'https://elsewhere' } })] });
      expect(marksOf(moved, here, undefined, false).map((m) => m.mark)).toEqual(['replaces']);
    });

    it('compares every value for a file with secrets', () => {
      expect(marksOf(otherKey, here, undefined, true).map((m) => m.mark)).toEqual(['replaces']);
      expect(marksOf(here, here, undefined, true).map((m) => m.mark)).toEqual(['same']);
    });
  });

  describe('the flags', () => {
    it('sets sameName on a new item when another item of the list has the name under another id', () => {
      const here = settings({ exporters: [exporter('folder-a', 'folder', { name: 'Photos' })] });
      const file = settings({ exporters: [exporter('folder-z', 'folder', { name: 'Photos' })] });
      expect(marksOf(file, here)[0]).toMatchObject({ mark: 'new', sameName: true, idTaken: false });
    });

    it('compares names exactly, and only within the list', () => {
      const here = settings({ exporters: [exporter('folder-a', 'folder', { name: 'Photos' })], notifiers: [notifier('ntfy-a', 'ntfy', { name: 'Alerts' })] });
      const file = settings({ exporters: [exporter('folder-z', 'folder', { name: 'photos' })], notifiers: [notifier('ntfy-z', 'ntfy', { name: 'Photos' })] });
      expect(marksOf(file, here).map((m) => m.sameName)).toEqual([false, false]);
    });

    it('never sets sameName on a replacing item', () => {
      const here = settings({
        exporters: [exporter('folder-a', 'folder', { name: 'Photos', config: { root: '/a' } }), exporter('folder-b', 'folder', { name: 'Backup' })],
      });
      const file = settings({ exporters: [exporter('folder-a', 'folder', { name: 'Backup', config: { root: '/new' } })] });
      expect(marksOf(file, here)[0]).toMatchObject({ mark: 'replaces', sameName: false });
    });

    it('sets idTaken on a new item whose id is used here by another type', () => {
      const here = settings({ exporters: [exporter('shared-1', 'immich')] });
      const file = settings({ exporters: [exporter('shared-1', 'folder')] });
      expect(marksOf(file, here)[0]).toMatchObject({ mark: 'new', idTaken: true });
    });

    it('sets idTaken on a new item whose id is used here in another list', () => {
      const here = settings({ transforms: [transform('shared-2', 'heic')] });
      const file = settings({ notifiers: [notifier('shared-2', 'ntfy')] });
      expect(marksOf(file, here)[0]).toMatchObject({ mark: 'new', idTaken: true });
    });

    it('sets idTaken on nothing that is not new', () => {
      const here = settings({ exporters: [exporter('same-1', 'folder')] });
      const file = settings({ exporters: [exporter('same-1', 'folder')], notifiers: [notifier('gone-1', 'gone')] });
      expect(marksOf(file, here).map((m) => m.idTaken)).toEqual([false, false]);
    });
  });

  describe('across platforms', () => {
    const windowsSources = settings({ sources: [source('volumes', 'volumes'), source('wpd', 'wpd')] });
    const linuxServerSources = settings({ sources: [source('block', 'block'), source('ptp', 'ptp')] });
    const linuxKnows = knowing('volumes', 'block', 'ptp');
    const windowsKnows = knowing('volumes', 'wpd');

    it('reads a Windows file on Linux: wpd is not on the system, volumes matches', () => {
      const here = settings({ sources: [source('volumes', 'volumes'), source('ptp', 'ptp')] });
      expect(marksOf(windowsSources, here, linuxKnows).map((m) => [m.id, m.mark])).toEqual([['volumes', 'same'], ['wpd', 'not_on_system']]);
    });

    it('reads a Linux server file on Windows: block and ptp are both not on the system', () => {
      const here = settings({ sources: [source('volumes', 'volumes'), source('wpd', 'wpd')] });
      expect(marksOf(linuxServerSources, here, windowsKnows).map((m) => [m.id, m.mark])).toEqual([['block', 'not_on_system'], ['ptp', 'not_on_system']]);
    });
  });
});

describe('markGeneral', () => {
  const here: GeneralSettings = GeneralSettingsSchema.parse({});

  it('is same with no change', () => {
    expect(markGeneral({ ...here }, here)).toEqual({ mark: 'same', changes: [] });
  });

  it('names exactly the keys that differ, in the schema order', () => {
    const file: GeneralSettings = { ...here, thumb_size: 256, auto_import: !here.auto_import, inbox_events: ['job.problem'], extensions: 'jpg' };
    expect(markGeneral(file, here)).toEqual({ mark: 'replaces', changes: ['auto_import', 'extensions', 'thumb_size', 'inbox_events'] });
  });

  it('reads a list by its items, not its identity', () => {
    expect(markGeneral({ ...here, inbox_events: [...here.inbox_events] }, here)).toEqual({ mark: 'same', changes: [] });
  });
});

describe('markCards', () => {
  const here = [
    { id: 'card-same', nickname: 'Front', ignored: false, rules: { clock_offset: '+1h' } as const },
    { id: 'card-diff', nickname: 'Old', ignored: false, rules: null },
  ];

  it('marks a card that is not here as new', () => {
    expect(markCards([card('card-new')], here)).toEqual([{ id: 'card-new', mark: 'new' }]);
  });

  it('marks a card with the same nickname, flag and rules as same', () => {
    expect(markCards([card('card-same', { nickname: 'Front', rules: { clock_offset: '+1h' } })], here)).toEqual([{ id: 'card-same', mark: 'same' }]);
  });

  it('marks a card that differs in any of the three as replaces', () => {
    const marks = markCards(
      [
        card('card-diff', { nickname: 'New' }),
        card('card-same', { nickname: 'Front', ignored: true, rules: { clock_offset: '+1h' } }),
        card('card-diff', { nickname: 'Old', rules: { after_import: 'move' } }),
      ],
      here,
    );
    expect(marks.map((m) => m.mark)).toEqual(['replaces', 'replaces', 'replaces']);
  });

  it('takes arrays it may not change', () => {
    const fileCards = Object.freeze([card('card-same', { nickname: 'Front', rules: { clock_offset: '+1h' } })]);
    const hereCards = Object.freeze([Object.freeze({ id: 'card-same', nickname: 'Front', ignored: false, rules: null })]);
    expect(markCards(fileCards, hereCards)).toEqual([{ id: 'card-same', mark: 'replaces' }]);
  });

  it('ignores the label, the vendor and the other facts of a card', () => {
    const file = [card('card-diff', { nickname: 'Old', label: 'EOS', vendor: 'Canon', model: 'Alpha', fstype: 'exfat', size: 1024 })];
    expect(markCards(file, here)).toEqual([{ id: 'card-diff', mark: 'same' }]);
  });

  it('reads no rules and empty rules as the same', () => {
    expect(markCards([card('card-diff', { nickname: 'Old', rules: {} })], here)).toEqual([{ id: 'card-diff', mark: 'same' }]);
  });
});

describe('mergeSettings', () => {
  const schemaOf = knowing('immich', 'folder', 'heic', 'ntfy', 'volumes', 'hook');
  const options = (over: Partial<MergeOptions> = {}): MergeOptions => ({
    schemaOf,
    switchOff: new Set(),
    keys: {},
    newId: (type) => `${type}-new1`,
    ...over,
  });
  const merge = (here: AppSettings, file: AppSettings, items: string[], over: Partial<MergeOptions> = {}, secrets = false, general = false) =>
    mergeSettings(here, { settings: file, left_out: {}, cards: [], secrets }, { items, general }, options(over));

  it('keeps a replacing item at its place and takes everything else from the file, with this machine\'s secret when the file has none', () => {
    const here = settings({
      exporters: [
        exporter('immich-a', 'immich', { name: 'Old', order: 5, config: { url: 'http://old', api_key: 'secret-here' } }),
        exporter('folder-b', 'folder', { order: 6 }),
      ],
    });
    const file = settings({ exporters: [exporter('immich-a', 'immich', { name: 'New', order: 9, enabled: false, config: { url: 'http://new' } })] });
    const out = merge(here, file, ['exporters:immich-a']);
    expect(out.settings.exporters.map((e) => e.id)).toEqual(['immich-a', 'folder-b']);
    expect(out.settings.exporters[0]).toEqual({
      id: 'immich-a',
      type: 'immich',
      name: 'New',
      enabled: false,
      order: 5,
      config: { url: 'http://new', api_key: 'secret-here' },
    });
    expect(out.ids).toEqual({});
  });

  it('keeps this machine\'s value of a field marked omit_from_file for a replacing item from a file without secrets', () => {
    const here = settings({ exporters: [exporter('hook-a', 'hook', { config: { url: 'https://here.lan/h/KEY', method: 'POST' } })] });
    const file = settings({ exporters: [exporter('hook-a', 'hook', { name: 'New', config: { method: 'PUT' } })] });
    const out = merge(here, file, ['exporters:hook-a']);
    expect(out.settings.exporters[0]?.config).toEqual({ url: 'https://here.lan/h/KEY', method: 'PUT' });
  });

  it('sets a typed value at a path marked omit_from_file on a new item from a file without secrets', () => {
    const file = settings({ exporters: [exporter('hook-a', 'hook', { config: { method: 'POST' } })] });
    const out = merge(settings(), file, ['exporters:hook-a'], { keys: { 'exporters:hook-a': { url: 'https://typed.lan/h/KEY' } } });
    expect(out.settings.exporters[0]?.config).toEqual({ method: 'POST', url: 'https://typed.lan/h/KEY' });
  });

  it('takes the whole config of a replacing item from a file that holds secrets', () => {
    const here = settings({ exporters: [exporter('immich-a', 'immich', { config: { url: 'http://old', api_key: 'secret-here' } })] });
    const file = settings({ exporters: [exporter('immich-a', 'immich', { config: { url: 'http://new', api_key: 'file-key' } })] });
    const out = merge(here, file, ['exporters:immich-a'], { keys: { 'exporters:immich-a': { api_key: 'typed' } } }, true);
    expect(out.settings.exporters[0]?.config).toEqual({ url: 'http://new', api_key: 'file-key' });
  });

  it('does not use a typed key for a replacing item', () => {
    const here = settings({ exporters: [exporter('immich-a', 'immich', { config: { url: 'http://old' } })] });
    const file = settings({ exporters: [exporter('immich-a', 'immich', { config: { url: 'http://new' } })] });
    const out = merge(here, file, ['exporters:immich-a'], { keys: { 'exporters:immich-a': { api_key: 'typed' } } });
    expect(out.settings.exporters[0]?.config).toEqual({ url: 'http://new' });
  });

  it('puts a new item after the list\'s own items, in the file\'s order, and an exporter one order above the highest here', () => {
    const here = settings({ exporters: [exporter('folder-a', 'folder', { order: 0 }), exporter('folder-b', 'folder', { order: 3 })], sources: [source('volumes', 'volumes')] });
    const file = settings({
      exporters: [exporter('folder-c', 'folder', { order: 0 }), exporter('folder-d', 'folder', { order: 0 })],
      sources: [source('volumes-2', 'volumes')],
    });
    const out = merge(here, file, ['exporters:folder-d', 'exporters:folder-c', 'sources:volumes-2']);
    expect(out.settings.exporters.map((e) => [e.id, e.order])).toEqual([['folder-a', 0], ['folder-b', 3], ['folder-c', 4], ['folder-d', 5]]);
    expect(out.settings.sources.map((s) => s.id)).toEqual(['volumes', 'volumes-2']);
  });

  it('orders a new transform after the others too', () => {
    const here = settings({ transforms: [transform('heic-a', 'heic', { order: 2 })] });
    const file = settings({ transforms: [transform('heic-b', 'heic', { order: 0 })] });
    expect(merge(here, file, ['transforms:heic-b']).settings.transforms.map((t) => [t.id, t.order])).toEqual([['heic-a', 2], ['heic-b', 3]]);
  });

  it('brings a new item in as the file has it, switched on or off', () => {
    const file = settings({ notifiers: [notifier('ntfy-a', 'ntfy'), notifier('ntfy-b', 'ntfy', { enabled: false })] });
    const out = merge(settings(), file, ['notifiers:ntfy-a', 'notifiers:ntfy-b']);
    expect(out.settings.notifiers.map((n) => [n.id, n.enabled])).toEqual([['ntfy-a', true], ['ntfy-b', false]]);
  });

  it('brings an enabled new item in switched off when its key is in switchOff', () => {
    const file = settings({ exporters: [exporter('folder-a', 'folder'), exporter('folder-b', 'folder')] });
    const out = merge(settings(), file, ['exporters:folder-a', 'exporters:folder-b'], { switchOff: new Set(['exporters:folder-a']) });
    expect(out.settings.exporters.map((e) => [e.id, e.enabled])).toEqual([['folder-a', false], ['folder-b', true]]);
  });

  it('brings a replacing item in switched off too when its key is in switchOff, and keeps one that is not in it as the file has it', () => {
    const here = settings({ exporters: [exporter('folder-a', 'folder', { order: 2 }), exporter('folder-b', 'folder', { order: 3 })] });
    const file = settings({ exporters: [exporter('folder-a', 'folder', { name: 'Moved' }), exporter('folder-b', 'folder', { name: 'Moved too' })] });
    const out = merge(here, file, ['exporters:folder-a', 'exporters:folder-b'], { switchOff: new Set(['exporters:folder-a']) });
    expect(out.settings.exporters.map((e) => [e.id, e.name, e.enabled, e.order])).toEqual([['folder-a', 'Moved', false, 2], ['folder-b', 'Moved too', true, 3]]);
  });

  it('gives a new item whose id is used here a new id, and says which', () => {
    const here = settings({ notifiers: [notifier('shared-1', 'ntfy')] });
    const file = settings({ exporters: [exporter('shared-1', 'folder', { name: 'Photos' })] });
    const out = merge(here, file, ['exporters:shared-1'], { switchOff: new Set(['exporters:shared-1']) });
    expect(out.ids).toEqual({ 'shared-1': 'folder-new1' });
    expect(out.settings.exporters.map((e) => [e.id, e.name, e.enabled])).toEqual([['folder-new1', 'Photos', false]]);
    expect(out.settings.notifiers.map((n) => n.id)).toEqual(['shared-1']);
  });

  it('maps an item whose id is a property name of every object, and a card\'s rules follow it', () => {
    const here = settings({ exporters: [exporter('__proto__', 'immich')] });
    const file = settings({ exporters: [exporter('__proto__', 'folder', { config: { root: '/r' } })] });
    const out = merge(here, file, ['exporters:__proto__']);
    expect(Object.hasOwn(out.ids, '__proto__')).toBe(true);
    expect(out.ids['__proto__']).toBe('folder-new1');
    const rules = { exporters: ['__proto__'] };
    const written = cardsToWrite([card('card-1', { rules })], ['card-1'], { exporters: new Set(['folder-new1']), transforms: new Set() }, out.ids);
    expect(written[0]?.card.rules).toEqual({ exporters: ['folder-new1'] });
  });

  it('gives a new item of another type under the same id a new id too', () => {
    const here = settings({ exporters: [exporter('thing', 'immich')] });
    const file = settings({ exporters: [exporter('thing', 'folder')] });
    const out = merge(here, file, ['exporters:thing']);
    expect(out.settings.exporters.map((e) => [e.id, e.type])).toEqual([['thing', 'immich'], ['folder-new1', 'folder']]);
  });

  it('asks for another id when the one made is used here or in the file or was made before', () => {
    const here = settings({ notifiers: [notifier('shared-1', 'ntfy'), notifier('shared-2', 'ntfy')], sources: [source('folder-a', 'volumes')] });
    const file = settings({ exporters: [exporter('shared-1', 'folder'), exporter('shared-2', 'folder'), exporter('folder-b', 'folder')] });
    const made = ['folder-a', 'folder-b', 'folder-c', 'folder-c', 'folder-d'];
    const out = merge(here, file, ['exporters:shared-1', 'exporters:shared-2', 'exporters:folder-b'], { newId: () => made.shift() ?? 'none' });
    expect(out.ids).toEqual({ 'shared-1': 'folder-c', 'shared-2': 'folder-d' });
    expect(out.settings.exporters.map((e) => e.id)).toEqual(['folder-c', 'folder-d', 'folder-b']);
  });

  it('gives up after a hundred ids that are all used', () => {
    const here = settings({ notifiers: [notifier('shared-1', 'ntfy')] });
    const file = settings({ exporters: [exporter('shared-1', 'folder')] });
    let asked = 0;
    const newId = () => {
      asked += 1;
      return 'shared-1';
    };
    expect(() => merge(here, file, ['exporters:shared-1'], { newId })).toThrow(Error);
    expect(asked).toBe(100);
  });

  it('sets a typed key at its path on a new item from a file without secrets', () => {
    const file = settings({ exporters: [exporter('immich-a', 'immich', { config: { url: 'http://new' } })] });
    const out = merge(settings(), file, ['exporters:immich-a'], { keys: { 'exporters:immich-a': { api_key: 'typed' } } });
    expect(out.settings.exporters[0]?.config).toEqual({ url: 'http://new', api_key: 'typed' });
  });

  it('ignores a typed key that is not a secret path of the type, an empty one and one for a file that holds secrets', () => {
    const file = settings({ exporters: [exporter('immich-a', 'immich', { config: { url: 'http://new' } })] });
    const typed = { 'exporters:immich-a': { url: 'http://other', 'nested.token': 'x', api_key: '' } };
    expect(merge(settings(), file, ['exporters:immich-a'], { keys: typed }).settings.exporters[0]?.config).toEqual({ url: 'http://new' });
    const withSecrets = settings({ exporters: [exporter('immich-a', 'immich', { config: { url: 'http://new', api_key: 'in-file' } })] });
    const out = merge(settings(), withSecrets, ['exporters:immich-a'], { keys: { 'exporters:immich-a': { api_key: 'typed' } } }, true);
    expect(out.settings.exporters[0]?.config).toEqual({ url: 'http://new', api_key: 'in-file' });
  });

  it('keeps a typed key under the file\'s key when the item gets a new id', () => {
    const here = settings({ notifiers: [notifier('immich-a', 'ntfy')] });
    const file = settings({ exporters: [exporter('immich-a', 'immich', { config: { url: 'u' } })] });
    const out = merge(here, file, ['exporters:immich-a'], { keys: { 'exporters:immich-a': { api_key: 'typed' } } });
    expect(out.settings.exporters[0]).toMatchObject({ id: 'immich-new1', config: { url: 'u', api_key: 'typed' } });
  });

  it('leaves an item that is not ticked, and an item the file does not hold, as they are byte for byte', () => {
    const here = settings({
      exporters: [exporter('folder-a', 'folder', { config: { root: '/a' } }), exporter('folder-z', 'folder', { order: 4 })],
      notifiers: [notifier('ntfy-a', 'ntfy')],
      sources: [source('volumes', 'volumes', { config: { root: '/v' } })],
    });
    const file = settings({
      exporters: [exporter('folder-a', 'folder', { name: 'Changed', config: { root: '/changed' } }), exporter('folder-n', 'folder')],
      notifiers: [notifier('ntfy-a', 'ntfy', { name: 'Changed' })],
      sources: [source('volumes', 'volumes', { name: 'Changed' })],
    });
    const out = merge(here, file, ['exporters:folder-n']);
    expect(JSON.stringify(out.settings.exporters.slice(0, 2))).toBe(JSON.stringify(here.exporters));
    expect(JSON.stringify(out.settings.notifiers)).toBe(JSON.stringify(here.notifiers));
    expect(JSON.stringify(out.settings.sources)).toBe(JSON.stringify(here.sources));
    expect(JSON.stringify(out.settings.general)).toBe(JSON.stringify(here.general));
    expect(out.settings.exporters.map((e) => e.id)).toEqual(['folder-a', 'folder-z', 'folder-n']);
  });

  it('never brings in an item whose type this system cannot describe', () => {
    const file = settings({ exporters: [exporter('mystery-a', 'mystery'), exporter('folder-a', 'folder')] });
    const out = merge(settings(), file, ['exporters:mystery-a', 'exporters:folder-a']);
    expect(out.settings.exporters.map((e) => e.id)).toEqual(['folder-a']);
  });

  it('does not change what it is given', () => {
    const here = settings({ exporters: [exporter('immich-a', 'immich', { config: { url: 'old', api_key: 'k' } })] });
    const file = settings({ exporters: [exporter('immich-a', 'immich', { config: { url: 'new' } }), exporter('folder-n', 'folder')] });
    const before = [JSON.stringify(here), JSON.stringify(file)];
    merge(here, file, ['exporters:immich-a', 'exporters:folder-n'], {}, false, true);
    expect([JSON.stringify(here), JSON.stringify(file)]).toEqual(before);
  });

  it('replaces the general settings whole when they are ticked, and leaves them when not', () => {
    const fileGeneral = GeneralSettingsSchema.parse({ auto_import: false, thumb_size: 200 });
    const here = { ...settings(), general: GeneralSettingsSchema.parse({ thumb_size: 100 }) };
    const file = { ...settings(), general: fileGeneral };
    expect(merge(here, file, [], {}, false, true).settings.general).toEqual(fileGeneral);
    expect(merge(here, file, []).settings.general).toEqual(here.general);
  });

  it('throws when the result has a duplicate id, saying where', () => {
    const file = { ...settings(), exporters: [exporter('same', 'folder')], sources: [source('same', 'volumes')] };
    expect(() => merge(settings(), file, ['exporters:same', 'sources:same'])).toThrow('sources.0.id: Duplicate instance id "same"');
  });
});

describe('cardsToWrite', () => {
  const present = { exporters: new Set(['folder-a', 'folder-new1']), transforms: new Set(['heic-a']) };

  it('writes the ticked cards in the file\'s order, as the file has them', () => {
    const cards = [card('card-1', { nickname: 'One', label: 'EOS' }), card('card-2', { nickname: 'Two' }), card('card-3', { rules: { clock_offset: '+1h' } })];
    const out = cardsToWrite(cards, ['card-3', 'card-1'], present, {});
    expect(out).toEqual([
      { card: cards[0], taken: [] },
      { card: cards[2], taken: [] },
    ]);
  });

  it('names an item that got a new id by the new id, in the lists and the overrides', () => {
    const rules = { exporters: ['folder-a', 'shared-1'], transforms: ['heic-a'], exporter_overrides: { 'shared-1': { folder_template: '{MM}' } } };
    const out = cardsToWrite([card('card-1', { rules })], ['card-1'], present, { 'shared-1': 'folder-new1' });
    expect(out[0]?.card.rules).toEqual({ exporters: ['folder-a', 'folder-new1'], transforms: ['heic-a'], exporter_overrides: { 'folder-new1': { folder_template: '{MM}' } } });
    expect(out[0]?.taken).toEqual([]);
    expect(rules.exporters).toEqual(['folder-a', 'shared-1']);
  });

  it('takes out a destination that was not ticked and so is not here, and says so', () => {
    const rules = { exporters: ['folder-a', 'folder-b'], transforms: ['heic-b'], exporter_overrides: { 'folder-b': { path: 'x' } } };
    const out = cardsToWrite([card('card-1', { rules, nickname: 'Front' })], ['card-1'], present, {});
    expect(out).toEqual([{ card: { ...card('card-1', { nickname: 'Front' }), rules: { exporters: ['folder-a'], transforms: [] } }, taken: ['folder-b', 'heic-b'] }]);
  });

  it('keeps a card with no rules without rules', () => {
    expect(cardsToWrite([card('card-1')], ['card-1'], present, {})).toEqual([{ card: card('card-1'), taken: [] }]);
  });

  it('does not rename a name that is a property of every object', () => {
    const rules = { exporters: ['constructor'] };
    expect(cardsToWrite([card('card-1', { rules })], ['card-1'], present, {})[0]?.taken).toEqual(['constructor']);
  });
});

describe('removingAfterImport and itemRemovesFiles', () => {
  it('say move and delete, and nothing for keep, no rule or any other value', () => {
    expect(removingAfterImport('move')).toBe('move');
    expect(removingAfterImport('delete')).toBe('delete');
    for (const other of ['keep', undefined, null, 'Delete', 1]) expect(removingAfterImport(other)).toBeUndefined();
  });

  it('read only a source\'s after_import setting', () => {
    expect(itemRemovesFiles('sources', { dir: '/drop', after_import: 'delete' })).toBe('delete');
    expect(itemRemovesFiles('sources', { dir: '/drop', after_import: 'keep' })).toBeUndefined();
    expect(itemRemovesFiles('sources', { dir: '/drop' })).toBeUndefined();
    expect(itemRemovesFiles('exporters', { after_import: 'delete' })).toBeUndefined();
    expect(itemRemovesFiles('notifiers', { after_import: 'move' })).toBeUndefined();
  });
});

describe('isNetworkPath', () => {
  it.each(['\\\\nas\\photos', '\\\\nas\\photos\\2026', '//nas/photos', '//nas/photos/2026', '\\\\?\\UNC\\nas\\photos', '\\\\.\\UNC\\nas\\photos', '//?/unc/nas/photos', '  \\\\nas\\photos  ', '\\\\nas', '//',
      '\\??\\UNC\\host\\share', '\\??\\unc\\host\\share', '/??/UNC/host/share', '\\\\?\\GLOBALROOT\\Device\\Mup\\host\\share', '\\\\.\\pipe\\x', '\\\\?\\Volume{0123}\\photos', '\\/nas/photos', '/\\nas\\photos', '//?\\UNC/nas/photos'])(
    'is true for %j',
    (value) => {
      expect(isNetworkPath(value)).toBe(true);
    },
  );

  it.each(['\\\\?\\C:\\photos', '\\\\.\\C:\\photos', '//?/C:/photos', '\\??\\C:\\photos', '/??/c:/photos', '\\\\?/d:/photos', 'C:\\photos', 'D:/photos', '/mnt/nas/photos', '/photos', 'photos/2026', '', 's3:bucket/path', '\\photos'])(
    'is false for %j',
    (value) => {
      expect(isNetworkPath(value)).toBe(false);
    },
  );
});

describe('fileFieldValues and networkFolders', () => {
  const schema = {
    type: 'object',
    properties: {
      root: { type: 'string', widget: 'dir' },
      note: { type: 'string' },
      outputs: { type: 'array', items: { type: 'object', properties: { dir: { type: 'string', widget: 'dir' } } } },
      key_file: { anyOf: [{ type: 'string', widget: 'file' }, { type: 'null' }] },
    },
  };

  it('finds each folder and file field that is set, by its dotted field, in lists and unions too', () => {
    const config = { root: '/a', note: '/not-a-field', outputs: [{ dir: '/b' }, { dir: '/c' }], key_file: '/k' };
    expect(fileFieldValues(config, schema)).toEqual([
      { field: 'root', value: '/a' },
      { field: 'outputs.0.dir', value: '/b' },
      { field: 'outputs.1.dir', value: '/c' },
      { field: 'key_file', value: '/k' },
    ]);
    expect(fileFieldValues({}, schema)).toEqual([]);
  });

  it('names the values of those fields that are a network folder, and no other value', () => {
    const config = { root: '\\\\nas\\photos', note: '//nas/not-a-field', outputs: [{ dir: '/here' }, { dir: '//nas/more' }], key_file: null };
    expect(networkFolders(config, schema)).toEqual(['\\\\nas\\photos', '//nas/more']);
    expect(networkFolders({ root: '\\\\?\\C:\\photos' }, schema)).toEqual([]);
  });
});
