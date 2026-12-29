import { AppSettingsSchema, GeneralSettingsSchema } from './settings.ts';
import type { AppSettings, ExporterInstance, GeneralSettings, NotifierInstance, SourceInstance, TransformInstance } from './settings.ts';
import {
  SETTINGS_FILE_FORMAT,
  itemKey,
  markCards,
  markGeneral,
  markItems,
  readSettingsFile,
} from './settings-file.ts';
import type { ItemList, SettingsFile, SettingsFileCard, SettingsFileHead } from './settings-file.ts';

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

/** A `schemaOf` that knows the types it is given, each with the one schema. */
const knowing = (...types: string[]) => (_list: ItemList, type: string): Record<string, unknown> | undefined => {
  if (!types.includes(type)) return undefined;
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
    const file = [card('card-diff', { nickname: 'Old', label: 'EOS', vendor: 'Canon', model: 'R5', fstype: 'exfat', size: 1024 })];
    expect(markCards(file, here)).toEqual([{ id: 'card-diff', mark: 'same' }]);
  });

  it('reads no rules and empty rules as the same', () => {
    expect(markCards([card('card-diff', { nickname: 'Old', rules: {} })], here)).toEqual([{ id: 'card-diff', mark: 'same' }]);
  });
});
