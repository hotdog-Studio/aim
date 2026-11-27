import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { migrateDb, openDb, settings } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { DEFAULT_EXTENSIONS, OLD_DEFAULT_EXTENSIONS, parseSettings } from '@aim/core/settings';
import { SettingsStore, describeRepair } from './settings-store.ts';

let db: Db;
let lines: string[];
const log = (line: string) => void lines.push(line);

beforeEach(() => {
  db = openDb(':memory:');
  migrateDb(db);
  lines = [];
});
afterEach(() => {
  db.sqlite.close();
});

const rowText = () => db.select().from(settings).where(eq(settings.key, 'app')).get()?.value;
const writeRow = (value: unknown) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  db.insert(settings)
    .values({ key: 'app', value: text })
    .onConflictDoUpdate({ target: settings.key, set: { value: text } })
    .run();
};
const exporter = (id: string, extra: object = {}) => ({ id, type: 'local', name: id, ...extra });

describe('SettingsStore', () => {
  it('seeds the row from env on first load and then the UI wins', () => {
    const first = new SettingsStore(db, { AIM_AUTO_IMPORT: 'false' }, { log });
    expect(first.load().general.auto_import).toBe(false);
    expect(JSON.parse(rowText()!).general.auto_import).toBe(false);
    const second = new SettingsStore(db, { AIM_AUTO_IMPORT: 'true' }, { log });
    expect(second.load().general.auto_import).toBe(false);
  });

  it('reload returns new JSON and fires onChange', () => {
    const store = new SettingsStore(db, {}, { log });
    store.load();
    const seen: boolean[] = [];
    const off = store.onChange((s) => seen.push(s.general.auto_import));
    writeRow({ version: 1, general: { auto_import: false } });
    expect(store.reload().general.auto_import).toBe(false);
    expect(store.get().general.auto_import).toBe(false);
    expect(seen).toEqual([false]);
    off();
    store.reload();
    expect(seen).toEqual([false]);
  });

  it('a throwing listener is logged and does not stop the others', () => {
    const store = new SettingsStore(db, {}, { log });
    store.load();
    let called = 0;
    store.onChange(() => {
      throw new Error('boom');
    });
    store.onChange(() => void called++);
    store.reload();
    expect(called).toBe(1);
    expect(lines.some((l) => l.includes('boom'))).toBe(true);
  });

  it('loads a row with an unknown key without throwing', () => {
    writeRow({ version: 1, general: { auto_import: false }, mystery: 1 });
    const store = new SettingsStore(db, {}, { log });
    expect(store.load().general.auto_import).toBe(false);
    expect(lines).toEqual([]);
  });

  it('logs a rejected env value once and seeds the default', () => {
    const store = new SettingsStore(db, { AIM_POLL_INTERVAL_S: '99' }, { log });
    expect(store.load().general.poll_interval_s).toBe(3);
    expect(JSON.parse(rowText()!).general.poll_interval_s).toBe(3);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('AIM_POLL_INTERVAL_S');
  });

  it('logs an empty AIM_INBOX_EVENTS as accepted: it seeds an empty list, which keeps nothing (decision 2)', () => {
    const store = new SettingsStore(db, { AIM_INBOX_EVENTS: '' }, { log });
    expect(store.load().general.inbox_events).toEqual([]);
    expect(JSON.parse(rowText()!).general.inbox_events).toEqual([]);
    expect(lines).toEqual(['settings: AIM_INBOX_EVENTS="" accepted as an empty list (off)']);
  });

  it('logs a non-empty AIM_INBOX_EVENTS nowhere', () => {
    const store = new SettingsStore(db, { AIM_INBOX_EVENTS: 'job.problem' }, { log });
    expect(store.load().general.inbox_events).toEqual(['job.problem']);
    expect(lines).toEqual([]);
  });

  it('replaces an invalid stored field with its default, logs it, and leaves the row untouched', () => {
    const text = JSON.stringify({ version: 1, general: { poll_interval_s: 99, auto_import: false } });
    writeRow(text);
    const store = new SettingsStore(db, {}, { log });
    const s = store.load();
    expect(s.general.poll_interval_s).toBe(3);
    expect(s.general.auto_import).toBe(false);
    expect(lines.filter((l) => l.includes('replaced'))).toHaveLength(1);
    expect(rowText()).toBe(text);
  });

  it('reads a stored earlier default extension list as the new default, logs it once and rewrites the row to the current default (R661)', () => {
    const text = JSON.stringify({ version: 1, general: { extensions: OLD_DEFAULT_EXTENSIONS, auto_import: false } });
    writeRow(text);
    const store = new SettingsStore(db, {}, { log });
    const s = store.load();
    expect(s.general.extensions).toBe(DEFAULT_EXTENSIONS);
    expect(s.general.auto_import).toBe(false);
    expect(lines).toEqual(['settings: general.extensions was the earlier default list; using the current default']);
    // The one worker write of the document besides the seed: the same document with only the list replaced.
    expect(JSON.parse(rowText()!)).toEqual({ version: 1, general: { extensions: DEFAULT_EXTENSIONS, auto_import: false } });
  });

  it('logs the earlier-default line once: a reload (after every Settings save) and a later start read the current default and say nothing', () => {
    writeRow({ version: 1, general: { extensions: OLD_DEFAULT_EXTENSIONS } });
    new SettingsStore(db, {}, { log }).load();
    expect(lines).toHaveLength(1);
    const store = new SettingsStore(db, {}, { log });
    store.load();
    store.reload();
    store.reload();
    expect(lines).toHaveLength(1);
    expect(store.get().general.extensions).toBe(DEFAULT_EXTENSIONS);
  });

  it('writes back only the migration: another repair, an unknown key and an invalid instance stay in the row as stored', () => {
    const stored = { version: 1, general: { extensions: OLD_DEFAULT_EXTENSIONS, poll_interval_s: 99 }, mystery: 1, exporters: [{ id: 'bad', name: 'x' }] };
    writeRow(stored);
    const store = new SettingsStore(db, {}, { log });
    expect(store.load().general.poll_interval_s).toBe(3);
    expect(JSON.parse(rowText()!)).toEqual({ ...stored, general: { ...stored.general, extensions: DEFAULT_EXTENSIONS } });
    // The next read still repairs the rest, and says so, but the extensions line is not among it.
    lines.length = 0;
    store.reload();
    expect(lines.filter((l) => l.includes('earlier default'))).toEqual([]);
    expect(lines.filter((l) => l.includes('replaced'))).toHaveLength(2);
  });

  it('bumps the settings revision by one with the write-back, so a Settings tab open on the old document cannot save over it', () => {
    const revisionOf = () => db.select().from(settings).where(eq(settings.key, 'app')).get()!.revision;
    writeRow({ version: 1, general: { extensions: OLD_DEFAULT_EXTENSIONS } });
    db.update(settings).set({ revision: 4 }).where(eq(settings.key, 'app')).run();
    const store = new SettingsStore(db, {}, { log });
    store.load();
    expect(revisionOf()).toBe(5);
    // Nothing to migrate any more: a reload and a later start leave it alone.
    store.reload();
    new SettingsStore(db, {}, { log }).load();
    expect(revisionOf()).toBe(5);
  });

  it('rewrites a legacy flat row in its normalised shape: the general keys move under general with the list replaced', () => {
    writeRow({ extensions: OLD_DEFAULT_EXTENSIONS, auto_import: false });
    new SettingsStore(db, {}, { log }).load();
    expect(JSON.parse(rowText()!)).toEqual({ general: { extensions: DEFAULT_EXTENSIONS, auto_import: false } });
  });

  it('leaves the revision alone when nothing was migrated, and for a customised list', () => {
    const revisionOf = () => db.select().from(settings).where(eq(settings.key, 'app')).get()!.revision;
    writeRow({ version: 1, general: { extensions: 'jpg,dng', poll_interval_s: 99 } });
    db.update(settings).set({ revision: 2 }).where(eq(settings.key, 'app')).run();
    new SettingsStore(db, {}, { log }).load();
    expect(revisionOf()).toBe(2);
  });

  it('does not overwrite a document the web saved between the read and the write-back', () => {
    const stale = JSON.stringify({ version: 1, general: { extensions: OLD_DEFAULT_EXTENSIONS } });
    const saved = JSON.stringify({ version: 1, general: { extensions: 'jpg', auto_import: false } });
    writeRow(saved);
    const store = new SettingsStore(db, {}, { log });
    expect(store['parseStored'](stale).general.extensions).toBe(DEFAULT_EXTENSIONS);
    expect(rowText()).toBe(saved);
  });

  it('still starts when the write-back fails (a locked or read-only database): the migrated list is used and the failure is logged', () => {
    writeRow({ version: 1, general: { extensions: OLD_DEFAULT_EXTENSIONS } });
    db.sqlite.exec("CREATE TRIGGER refuse_update BEFORE UPDATE ON settings BEGIN SELECT RAISE(ABORT, 'database is locked'); END");
    const store = new SettingsStore(db, {}, { log });
    expect(store.load().general.extensions).toBe(DEFAULT_EXTENSIONS);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('earlier default list');
    expect(lines[1]).toMatch(/^settings: could not write the current default extensions back \(.*database is locked/);
  });

  it('keeps a customised extension list and logs nothing', () => {
    writeRow({ version: 1, general: { extensions: 'jpg,dng' } });
    const store = new SettingsStore(db, {}, { log });
    expect(store.load().general.extensions).toBe('jpg,dng');
    expect(lines).toEqual([]);
  });

  it('drops an invalid exporter instance and keeps the valid one', () => {
    const text = JSON.stringify({ version: 1, exporters: [{ id: 'bad', name: 'x' }, exporter('good')] });
    writeRow(text);
    const store = new SettingsStore(db, {}, { log });
    expect(store.load().exporters.map((e) => e.id)).toEqual(['good']);
    expect(rowText()).toBe(text);
  });

  it('loads defaults from non-JSON row text', () => {
    writeRow('not json {');
    const store = new SettingsStore(db, {}, { log });
    expect(store.load().general.poll_interval_s).toBe(3);
    expect(lines.some((l) => l.includes('not valid JSON'))).toBe(true);
    expect(rowText()).toBe('not json {');
  });

  it.each(['[]', 'null', '42', '"text"', 'true'])('loads defaults from row text that is JSON but no document (%s), and leaves the row as it is', (text) => {
    writeRow(text);
    const store = new SettingsStore(db, {}, { log });
    expect(store.load().general.poll_interval_s).toBe(3);
    expect(store.load().exporters).toEqual([]);
    expect(lines.some((l) => l.includes('is not an object'))).toBe(true);
    expect(rowText()).toBe(text);
  });

  it('a row written after the first read wins over the seed', () => {
    const store = new SettingsStore(db, { AIM_AUTO_IMPORT: 'false' }, { log });
    const web = JSON.stringify({ version: 1, general: { auto_import: true, thumb_size: 300 } });
    writeRow(web); // the web saved between read() finding no row and seed() inserting one
    const seeded = store['seed']();
    expect(seeded.general).toMatchObject({ auto_import: true, thumb_size: 300 });
    expect(rowText()).toBe(web);
  });

  it('reload after the row is deleted re-seeds and re-inserts', () => {
    const store = new SettingsStore(db, { AIM_THUMB_SIZE: '200' }, { log });
    store.load();
    db.delete(settings).run();
    expect(rowText()).toBeUndefined();
    expect(store.reload().general.thumb_size).toBe(200);
    expect(JSON.parse(rowText()!).general.thumb_size).toBe(200);
  });

  it('reset drops the stored document, seeds a new one from env and fires onChange', () => {
    const store = new SettingsStore(db, { AIM_AUTO_IMPORT: 'false' }, { log });
    store.load();
    writeRow({ version: 1, general: { auto_import: true }, exporters: [exporter('nas')] });
    store.reload();
    const seen: boolean[] = [];
    store.onChange((s) => seen.push(s.general.auto_import));
    const reset = store.reset();
    expect(reset).toMatchObject({ general: { auto_import: false }, exporters: [] });
    expect(store.get()).toBe(reset);
    expect(JSON.parse(rowText()!)).toMatchObject({ general: { auto_import: false }, exporters: [] });
    expect(seen).toEqual([false]);
  });

  it('get loads lazily and load is idempotent', () => {
    const store = new SettingsStore(db, {}, { log });
    expect(store.get().general.auto_import).toBe(true);
    expect(store.load()).toEqual(store.get());
  });

  it('enabledExporters filters disabled and sorts by order', () => {
    writeRow({
      version: 1,
      exporters: [exporter('c', { order: 3 }), exporter('off', { order: 0, enabled: false }), exporter('a', { order: 1 })],
    });
    const store = new SettingsStore(db, {}, { log });
    const list = store.enabledExporters();
    expect(list.map((e) => e.id)).toEqual(['a', 'c']);
    expect(store.enabledExporters()).not.toBe(list);
  });
});

describe('SettingsStore.repairs (SW-A-01)', () => {
  it('is empty for a document that needed no repair, and for a first run', () => {
    const store = new SettingsStore(db, {}, { log });
    store.load();
    expect(store.repairs()).toEqual([]);
    writeRow({ version: 1, exporters: [exporter('nas', { config: { root: '/mnt/nas' } })] });
    store.reload();
    expect(store.repairs()).toEqual([]);
  });

  it('names the dropped instance by its stored name and type, and says a field fell back to its default', () => {
    writeRow({ version: 1, general: { poll_interval_s: 99 }, exporters: [{ id: 'bad', name: 'NAS', type: 'folder', config: 'oops' }] });
    const store = new SettingsStore(db, {}, { log });
    store.load();
    const repairs = store.repairs();
    expect(repairs).toHaveLength(2);
    expect(repairs.some((r) => r.startsWith('general.poll_interval_s: ') && r.endsWith('; the default is used'))).toBe(true);
    expect(repairs.some((r) => r.startsWith("Destination 'NAS' (folder) was not in use: "))).toBe(true);
    // The log keeps the full lines it always had.
    expect(lines.filter((l) => l.includes('replaced'))).toHaveLength(2);
  });

  it('numbers an instance that has no name, and says it once when it failed the schema in several ways', () => {
    writeRow({ version: 1, notifiers: [{ id: 5, name: 5 }] });
    const store = new SettingsStore(db, {}, { log });
    store.load();
    const repairs = store.repairs();
    expect(repairs.length).toBeGreaterThan(0);
    expect(new Set(repairs).size).toBe(repairs.length);
    expect(repairs.every((r) => r.startsWith('Notifier number 1 was not in use: '))).toBe(true);
  });

  it('numbers each nameless dropped entry by its place in the stored list, whatever stays between them', () => {
    writeRow({ version: 1, exporters: [{ id: 'a' }, { id: 'ok', type: 'folder', name: 'OK', config: {} }, { id: 'c' }] });
    const store = new SettingsStore(db, {}, { log });
    store.load();
    const repairs = store.repairs();
    expect(repairs.some((r) => r.startsWith('Destination number 1 was not in use: '))).toBe(true);
    expect(repairs.some((r) => r.startsWith('Destination number 3 was not in use: '))).toBe(true);
    expect(repairs.some((r) => r.startsWith('Destination number 2 '))).toBe(false);
  });

  it('follows the stored document: a reload after the owner fixed it clears them', () => {
    writeRow({ version: 1, exporters: [{ id: 'bad', name: 'x' }] });
    const store = new SettingsStore(db, {}, { log });
    store.load();
    expect(store.repairs()).toHaveLength(1);
    writeRow({ version: 1, exporters: [] });
    store.reload();
    expect(store.repairs()).toEqual([]);
  });

  it('does not count the earlier-default extensions migration, which loses nothing and is written back', () => {
    writeRow({ version: 1, general: { extensions: OLD_DEFAULT_EXTENSIONS } });
    const store = new SettingsStore(db, {}, { log });
    store.load();
    expect(store.repairs()).toEqual([]);
  });

  it('says so when the whole document could not be read and the defaults are in use', () => {
    writeRow('{not json');
    const store = new SettingsStore(db, {}, { log });
    store.load();
    expect(store.repairs()).toEqual(['stored document is not valid JSON; using defaults']);
  });
});

describe('describeRepair (SW-A-01)', () => {
  it('words a structured repair without reading any log text', () => {
    expect(describeRepair({ kind: 'instance_dropped', list: 'sources', index: 1, message: 'm', name: 'Cards', type: 'block' })).toBe("Source 'Cards' (block) was not in use: m");
    expect(describeRepair({ kind: 'instance_dropped', list: 'transforms', index: 0, message: 'm' })).toBe('Transform number 1 was not in use: m');
    expect(describeRepair({ kind: 'default_used', path: 'general.x', message: 'm' })).toBe('general.x: m; the default is used');
    expect(describeRepair({ kind: 'unreadable', message: 'stored document is not valid JSON; using defaults' })).toBe('stored document is not valid JSON; using defaults');
  });

  it('clips a long stored name', () => {
    const line = describeRepair({ kind: 'instance_dropped', list: 'exporters', index: 0, message: 'm', name: 'x'.repeat(100) });
    expect(line).toBe(`Destination '${'x'.repeat(60)}...' was not in use: m`);
  });
});

describe('SettingsStore.droppedDestinations (D58)', () => {
  const load = (doc: unknown): SettingsStore => {
    writeRow(doc);
    const store = new SettingsStore(db, {}, { log });
    store.load();
    return store;
  };

  it('is empty for a document that needed no repair, and for a first run', () => {
    expect(new SettingsStore(db, {}, { log }).droppedDestinations()).toEqual([]);
    expect(load({ version: 1, exporters: [exporter('nas', { config: { root: '/mnt/nas' } })] }).droppedDestinations()).toEqual([]);
  });

  it('names each dropped exporter by its stored name, and by its place when it has none', () => {
    const store = load({ version: 1, exporters: [{ id: 'a' }, { id: 'ok', type: 'folder', name: 'OK', config: {} }, { id: 'c', name: 'Backup NAS' }] });
    expect(store.droppedDestinations()).toEqual(['number 1', "'Backup NAS'"]);
  });

  it('names an exporter once when it failed the schema in several ways', () => {
    expect(load({ version: 1, exporters: [{ id: 5, name: 'Desk', type: 7 }] }).droppedDestinations()).toEqual(["'Desk'"]);
  });

  it('does not count a harmless repair: a dropped notifier, transform or source, or a general field that fell back to its default', () => {
    const store = load({
      version: 1,
      general: { poll_interval_s: 99 },
      notifiers: [{ id: 'n', name: 'Phone' }],
      transforms: [{ id: 't', name: 'Proxy' }],
      sources: [{ id: 's', name: 'Cards' }],
    });
    expect(store.repairs().length).toBeGreaterThanOrEqual(4);
    expect(store.droppedDestinations()).toEqual([]);
  });

  it('counts an exporters field that is not a list, and a document that could not be read, as every destination dropped', () => {
    expect(load({ version: 1, exporters: 'oops' }).droppedDestinations()).toEqual(['every destination']);
    expect(load('{not json').droppedDestinations()).toEqual(['every destination']);
  });

  it('follows the stored document: a reload after the owner saved it again lifts the hold', () => {
    const store = load({ version: 1, exporters: [{ id: 'bad', name: 'x' }] });
    expect(store.droppedDestinations()).toEqual(["'x'"]);
    writeRow({ version: 1, exporters: [] });
    store.reload();
    expect(store.droppedDestinations()).toEqual([]);
  });

  it('is not triggered by the earlier-default extensions migration', () => {
    expect(load({ version: 1, general: { extensions: OLD_DEFAULT_EXTENSIONS } }).droppedDestinations()).toEqual([]);
  });
});

describe('the seed by platform (Task 192, design 6.6)', () => {
  it('a linux seed is the document it always was, byte for byte', () => {
    const env = { AIM_AUTO_IMPORT: 'false' };
    new SettingsStore(db, env, { log, platform: 'linux' }).load();
    expect(rowText()).toBe(JSON.stringify(parseSettings({ general: { auto_import: false } })));
  });

  it('a seed with no platform is the linux seed', () => {
    new SettingsStore(db, {}, { log }).load();
    expect(rowText()).toBe(JSON.stringify(parseSettings({})));
    expect(JSON.parse(rowText()!).sources.map((s: { type: string }) => s.type)).toEqual(['block', 'ptp']);
  });

  it('a win32 seed has the volumes card reader and the wpd USB camera, and Unmount when done off', () => {
    const seeded = new SettingsStore(db, {}, { log, platform: 'win32' }).load();
    expect(seeded.sources).toEqual([
      { id: 'volumes', type: 'volumes', name: 'Card reader', enabled: true, config: {} },
      { id: 'wpd', type: 'wpd', name: 'Camera', enabled: true, config: {} },
    ]);
    expect(seeded.general.unmount_when_done).toBe(false);
    const stored = JSON.parse(rowText()!);
    expect(stored.sources.map((s: { type: string }) => s.type)).toEqual(['volumes', 'wpd']);
    expect(stored.general.unmount_when_done).toBe(false);
  });

  it('an AIM_UNMOUNT_WHEN_DONE in the environment still wins over the win32 default', () => {
    const seeded = new SettingsStore(db, { AIM_UNMOUNT_WHEN_DONE: 'true' }, { log, platform: 'win32' }).load();
    expect(seeded.general.unmount_when_done).toBe(true);
  });

  it('a darwin seed has no source and leaves Unmount when done on', () => {
    const seeded = new SettingsStore(db, {}, { log, platform: 'darwin' }).load();
    expect(seeded.sources).toEqual([]);
    expect(seeded.general.unmount_when_done).toBe(true);
  });

  it('the test reset seeds again for the platform', () => {
    const store = new SettingsStore(db, {}, { log, platform: 'win32' });
    store.load();
    writeRow({ version: 1, sources: [] });
    expect(store.reset().sources.map((s) => s.type)).toEqual(['volumes', 'wpd']);
  });

  it('a stored document is never changed by the platform: a Linux config moved to Windows keeps block and ptp and its Unmount when done', () => {
    writeRow({ version: 1, general: { unmount_when_done: true }, sources: [{ id: 'block', type: 'block', name: 'Card reader' }, { id: 'ptp', type: 'ptp', name: 'Camera' }] });
    const before = rowText();
    const loaded = new SettingsStore(db, {}, { log, platform: 'win32' }).load();
    expect(loaded.sources.map((s) => s.type)).toEqual(['block', 'ptp']);
    expect(loaded.general.unmount_when_done).toBe(true);
    expect(rowText()).toBe(before);
  });

  it('a stored document with no sources reads as the linux pair on every platform, and is not rewritten', () => {
    writeRow({ version: 1 });
    const before = rowText();
    const loaded = new SettingsStore(db, {}, { log, platform: 'win32' }).load();
    expect(loaded.sources.map((s) => s.type)).toEqual(['block', 'ptp']);
    expect(loaded.general.unmount_when_done).toBe(true);
    expect(rowText()).toBe(before);
  });
});

describe('the seed on a Linux desktop (Task 235)', () => {
  it('a linux seed with AIM_DESKTOP=1 has the volumes card reader and the camera, and Unmount when done off', () => {
    const seeded = new SettingsStore(db, { AIM_DESKTOP: '1' }, { log, platform: 'linux' }).load();
    expect(seeded.sources).toEqual([
      { id: 'volumes', type: 'volumes', name: 'Card reader', enabled: true, config: {} },
      { id: 'ptp', type: 'ptp', name: 'Camera', enabled: true, config: {} },
    ]);
    expect(seeded.general.unmount_when_done).toBe(false);
    expect(JSON.parse(rowText()!).sources.map((s: { type: string }) => s.type)).toEqual(['volumes', 'ptp']);
  });

  it('a linux desktop seed turns Unmount when done off, and an AIM_UNMOUNT_WHEN_DONE in the environment still wins', () => {
    expect(new SettingsStore(db, { AIM_DESKTOP: '1' }, { log, platform: 'linux' }).load().general.unmount_when_done).toBe(false);
    expect(JSON.parse(rowText()!).general.unmount_when_done).toBe(false);
    db.delete(settings).run();
    expect(new SettingsStore(db, { AIM_DESKTOP: '1', AIM_UNMOUNT_WHEN_DONE: 'true' }, { log, platform: 'linux' }).load().general.unmount_when_done).toBe(true);
  });

  it('without desktop mode a linux seed leaves Unmount when done on, and a stored setting is never rewritten by desktop mode', () => {
    expect(new SettingsStore(db, {}, { log, platform: 'linux' }).load().general.unmount_when_done).toBe(true);
    writeRow({ version: 1, general: { unmount_when_done: true } });
    const before = rowText();
    expect(new SettingsStore(db, { AIM_DESKTOP: '1' }, { log, platform: 'linux' }).load().general.unmount_when_done).toBe(true);
    expect(rowText()).toBe(before);
  });

  it('only exactly 1 is desktop mode: 0, true and an empty value seed block as before', () => {
    for (const value of ['0', 'true', '', ' 1']) {
      db.delete(settings).run();
      const seeded = new SettingsStore(db, { AIM_DESKTOP: value }, { log, platform: 'linux' }).load();
      expect(seeded.sources.map((s) => s.type), JSON.stringify(value)).toEqual(['block', 'ptp']);
      expect(seeded.general.unmount_when_done, JSON.stringify(value)).toBe(true);
    }
  });

  it('desktop mode seeds Windows as it always did', () => {
    const seeded = new SettingsStore(db, { AIM_DESKTOP: '1' }, { log, platform: 'win32' }).load();
    expect(seeded.sources.map((s) => s.type)).toEqual(['volumes', 'wpd']);
  });

  it('a stored block instance is not migrated or rewritten by desktop mode', () => {
    writeRow({ version: 1, sources: [{ id: 'block', type: 'block', name: 'Card reader' }, { id: 'ptp', type: 'ptp', name: 'Camera' }] });
    const before = rowText();
    const loaded = new SettingsStore(db, { AIM_DESKTOP: '1' }, { log, platform: 'linux' }).load();
    expect(loaded.sources.map((s) => s.type)).toEqual(['block', 'ptp']);
    expect(rowText()).toBe(before);
  });
});
