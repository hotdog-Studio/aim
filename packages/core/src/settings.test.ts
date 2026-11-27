import { DEFAULT_EVENTS } from './notifications.ts';
import {
  AppSettingsSchema,
  DEFAULT_EXTENSIONS,
  GeneralSettingsSchema,
  defaultGeneral,
  defaultSourceInstances,
  NotifierInstanceSchema,
  SourceInstanceSchema,
  OLD_DEFAULT_EXTENSIONS,
  TransformInstanceSchema,
  defaultSettings,
  missingDefaultExtensions,
  normaliseSettings,
  parseEnvBool,
  parseExtensions,
  parseSettings,
  settingsFromEnv,
  settingsFromEnvReport,
} from './settings.ts';

test('parseEnvBool reads true, 1, on and yes, and false, 0, off and no, in any case and with spaces; anything else is no answer', () => {
  for (const v of ['true', '1', 'on', 'yes', 'TRUE', ' On ', 'Yes']) expect(parseEnvBool(v), v).toBe(true);
  for (const v of ['false', '0', 'off', 'no', 'FALSE', ' Off ', 'No']) expect(parseEnvBool(v), v).toBe(false);
  for (const v of ['', ' ', 'maybe', '2', 'y', 'enabled']) expect(parseEnvBool(v), v).toBeUndefined();
  expect(parseEnvBool(undefined)).toBeUndefined();
});

test('settingsFromEnv drops a number that is not one (NaN, a fraction, a unit) and keeps the others', () => {
  const env = { AIM_POLL_INTERVAL_S: 'NaN', AIM_THUMB_SIZE: '160.5', AIM_MAX_CONCURRENT_JOBS: '3s', AIM_DROP_SETTLE_S: '90' };
  expect(settingsFromEnv(env)).toEqual({ drop_settle_s: 90 });
  expect(settingsFromEnvReport(env).rejected.map((r) => r.env).sort()).toEqual(['AIM_MAX_CONCURRENT_JOBS', 'AIM_POLL_INTERVAL_S', 'AIM_THUMB_SIZE']);
});

test('defaults match the spec table', () => {
  const s = defaultSettings();
  expect(s.general).toEqual({
    auto_import: true, require_dcim: true, unmount_when_done: true, extensions: DEFAULT_EXTENSIONS,
    poll_interval_s: 3, max_concurrent_jobs: 2, ask_on_new_card: false, thumbnails: true, thumb_size: 160,
    drop_settle_s: 60, drop_rescan_s: 300, upload_resume_window_s: 1800,
    inbox_events: ['job.finished', 'job.problem', 'system.error'],
  });
  expect(s.exporters).toEqual([]);
});
test('parseSettings keeps an exporter instance with an unknown type', () => {
  const s = parseSettings({ version: 1, exporters: [{ id: 'a', type: 'gone', name: 'Old', config: {} }] });
  expect(s.exporters[0].type).toBe('gone');
});
test('parseSettings migrates a legacy flat document', () => {
  expect(parseSettings({ auto_import: false }).general.auto_import).toBe(false);
});
test('parseSettings drops unknown keys without throwing', () => {
  expect(() => parseSettings({ version: 1, future_key: 1 })).not.toThrow();
});
test('parseSettings treats non-object input as defaults', () => {
  expect(parseSettings(null)).toEqual(defaultSettings());
  expect(parseSettings('x')).toEqual(defaultSettings());
});
test('settingsFromEnv reads typed values', () => {
  expect(settingsFromEnv({ AIM_AUTO_IMPORT: 'false', AIM_POLL_INTERVAL_S: '5' })).toEqual({ auto_import: false, poll_interval_s: 5 });
});
test('parseExtensions normalises', () => {
  expect([...parseExtensions('JPG, .arw mp4')]).toEqual(['jpg', 'arw', 'mp4']);
});

describe("a transform instance's group settings (R538)", () => {
  const base = { id: 't', type: 'timelapse', name: 'T' };
  it('has none unless the document gives them, and every field is optional', () => {
    expect(TransformInstanceSchema.parse(base).group).toBeUndefined();
    expect(TransformInstanceSchema.parse({ ...base, group: {} }).group).toEqual({});
    expect(TransformInstanceSchema.parse({ ...base, group: { by: 'bracket', max_gap_s: 1.5, min_files: 2, same_camera: false } }).group).toEqual({
      by: 'bracket',
      max_gap_s: 1.5,
      min_files: 2,
      same_camera: false,
    });
  });
  it.each([
    [{ by: 'burst' }],
    [{ max_gap_s: 0 }],
    [{ max_gap_s: -1 }],
    [{ min_files: 1 }],
    [{ min_files: 2.5 }],
    [{ same_camera: 'yes' }],
  ])('refuses %j', (group) => {
    expect(TransformInstanceSchema.safeParse({ ...base, group }).success).toBe(false);
  });
});

describe('hardening', () => {
  it('apply_to defaults are fresh per parse', () => {
    const base = { id: 't', type: 'convert', name: 'T' };
    const a = TransformInstanceSchema.parse(base);
    const b = TransformInstanceSchema.parse(base);
    expect(a.apply_to).toEqual({ kinds: ['photo', 'video'] });
    expect(a.apply_to.kinds).not.toBe(b.apply_to.kinds);
    a.apply_to.kinds.pop();
    expect(b.apply_to.kinds).toEqual(['photo', 'video']);
    const c = TransformInstanceSchema.parse({ ...base, apply_to: {} });
    const d = TransformInstanceSchema.parse({ ...base, apply_to: {} });
    expect(c.apply_to.kinds).not.toBe(d.apply_to.kinds);
  });

  it('apply_to accepts audio and still defaults to photos and videos', () => {
    const t = TransformInstanceSchema.parse({ id: 't', type: 'convert', name: 'T', apply_to: { kinds: ['audio'] } });
    expect(t.apply_to.kinds).toEqual(['audio']);
  });

  it('inbox_events and a notifier instance\'s events are fresh per parse, never DEFAULT_EVENTS itself', () => {
    const a = GeneralSettingsSchema.parse({});
    const b = GeneralSettingsSchema.parse({});
    expect(a.inbox_events).not.toBe(b.inbox_events);
    expect(a.inbox_events).not.toBe(DEFAULT_EVENTS);
    a.inbox_events.pop();
    expect(b.inbox_events).toEqual(['job.finished', 'job.problem', 'system.error']);
    const phone = { id: 'phone', type: 'ntfy', name: 'Phone' };
    const c = NotifierInstanceSchema.parse(phone);
    const d = NotifierInstanceSchema.parse(phone);
    expect(c.events).not.toBe(d.events);
    expect(c.events).not.toBe(DEFAULT_EVENTS);
    c.events.pop();
    expect(DEFAULT_EVENTS).toEqual(['job.finished', 'job.problem', 'system.error']);
    expect(d.events).toEqual(DEFAULT_EVENTS);
  });

  it('a stored document without inbox_events parses to the default three', () => {
    const stored = { version: 1, general: { auto_import: false } };
    expect(parseSettings(stored).general.inbox_events).toEqual(['job.finished', 'job.problem', 'system.error']);
    expect(normaliseSettings(stored)).toMatchObject({ settings: { general: { inbox_events: ['job.finished', 'job.problem', 'system.error'] } }, replaced: [] });
  });

  it('inbox_events keeps a stored choice, none included, and falls back to the default for an unknown event', () => {
    expect(parseSettings({ version: 1, general: { inbox_events: ['card.detected'] } }).general.inbox_events).toEqual(['card.detected']);
    expect(parseSettings({ version: 1, general: { inbox_events: [] } }).general.inbox_events).toEqual([]);
    const { settings, replaced } = normaliseSettings({ version: 1, general: { inbox_events: ['job.finished', 'job.exploded'], thumbnails: false } });
    expect(settings.general).toMatchObject({ inbox_events: ['job.finished', 'job.problem', 'system.error'], thumbnails: false });
    expect(replaced).toEqual([expect.stringMatching(/^replaced general\.inbox_events\.1 \(.+\) with default$/)]);
  });

  it('inbox_events seeds from AIM_INBOX_EVENTS, a comma-separated list of event names (R339)', () => {
    expect(settingsFromEnv({ AIM_INBOX_EVENTS: ' job.problem , card.detected,' })).toEqual({ inbox_events: ['job.problem', 'card.detected'] });
    expect(settingsFromEnv({ AIM_INBOX_EVENTS: '' })).toEqual({ inbox_events: [] });
    const report = settingsFromEnvReport({ AIM_INBOX_EVENTS: 'job.finished,job.exploded', AIM_THUMBNAILS: 'off' });
    expect(report.values).toEqual({ thumbnails: false });
    expect(report.rejected).toEqual([{ env: 'AIM_INBOX_EVENTS', value: 'job.finished,job.exploded', message: expect.stringMatching(/.+/) }]);
    expect(report.accepted).toEqual([]);
  });

  it('the report notes a list value that is empty or only commas as accepted: it seeds an empty list (decision 2, R398)', () => {
    for (const value of ['', ' , ,']) {
      const report = settingsFromEnvReport({ AIM_INBOX_EVENTS: value });
      expect(report.values).toEqual({ inbox_events: [] });
      expect(report.rejected).toEqual([]);
      expect(report.accepted).toEqual([{ env: 'AIM_INBOX_EVENTS', value, message: expect.stringMatching(/empty list/) }]);
    }
    expect(settingsFromEnvReport({ AIM_INBOX_EVENTS: 'job.problem', AIM_THUMBNAILS: 'off' }).accepted).toEqual([]);
  });

  it('instance ids must be unique across exporters, transforms and notifiers', () => {
    const inst = (id: string) => ({ id, type: 'x', name: id });
    expect(AppSettingsSchema.safeParse({ exporters: [inst('a')], transforms: [inst('b')], notifiers: [inst('c')] }).success).toBe(true);
    const dupInList = AppSettingsSchema.safeParse({ exporters: [inst('a'), inst('a')] });
    expect(dupInList.success).toBe(false);
    expect(dupInList.error!.issues).toEqual([expect.objectContaining({ path: ['exporters', 1, 'id'], message: 'Duplicate instance id "a"' })]);
    const dupAcross = AppSettingsSchema.safeParse({ exporters: [inst('a')], transforms: [inst('b')], notifiers: [inst('b'), inst('a')] });
    expect(dupAcross.error!.issues.map((i) => i.path)).toEqual([['notifiers', 0, 'id'], ['notifiers', 1, 'id']]);
  });

  it('settingsFromEnv drops values the field schema rejects and the report names them', () => {
    const env = { AIM_POLL_INTERVAL_S: '60', AIM_AUTO_IMPORT: 'maybe', AIM_THUMB_SIZE: 'big', AIM_MAX_CONCURRENT_JOBS: '3', AIM_THUMBNAILS: 'off' };
    expect(settingsFromEnv(env)).toEqual({ max_concurrent_jobs: 3, thumbnails: false });
    const report = settingsFromEnvReport(env);
    expect(report.values).toEqual({ max_concurrent_jobs: 3, thumbnails: false });
    expect(report.rejected.map((r) => [r.env, r.value])).toEqual([
      ['AIM_AUTO_IMPORT', 'maybe'],
      ['AIM_POLL_INTERVAL_S', '60'],
      ['AIM_THUMB_SIZE', 'big'],
    ]);
    for (const r of report.rejected) expect(r.message).not.toBe('');
  });

  it('upload_resume_window_s seeds from AIM_UPLOAD_RESUME_WINDOW_S within 60–86400 s', () => {
    expect(settingsFromEnv({ AIM_UPLOAD_RESUME_WINDOW_S: '60' })).toEqual({ upload_resume_window_s: 60 });
    const report = settingsFromEnvReport({ AIM_UPLOAD_RESUME_WINDOW_S: '59' });
    expect(report.values).toEqual({});
    expect(report.rejected.map((r) => [r.env, r.value])).toEqual([['AIM_UPLOAD_RESUME_WINDOW_S', '59']]);
  });

  it.each([
    ['drop_settle_s', 5, 3600],
    ['drop_rescan_s', 30, 86400],
  ] as const)('%s takes whole seconds from %i to %i', (key, min, max) => {
    const accepts = (n: number): boolean => GeneralSettingsSchema.safeParse({ [key]: n }).success;
    expect([min - 1, min, min + 0.5, max, max + 1].map(accepts)).toEqual([false, true, false, true, false]);
  });

  it('drop_settle_s and drop_rescan_s seed from AIM_DROP_SETTLE_S and AIM_DROP_RESCAN_S within their ranges', () => {
    expect(settingsFromEnv({ AIM_DROP_SETTLE_S: '5', AIM_DROP_RESCAN_S: '86400' })).toEqual({ drop_settle_s: 5, drop_rescan_s: 86400 });
    const report = settingsFromEnvReport({ AIM_DROP_SETTLE_S: '3601', AIM_DROP_RESCAN_S: '29' });
    expect(report.values).toEqual({});
    expect(report.rejected.map((r) => [r.env, r.value])).toEqual([
      ['AIM_DROP_SETTLE_S', '3601'],
      ['AIM_DROP_RESCAN_S', '29'],
    ]);
  });

  it('parseSettings parses a JSON string and treats invalid JSON as defaults', () => {
    expect(parseSettings('{"version":1,"general":{"auto_import":false}}').general.auto_import).toBe(false);
    expect(parseSettings('{not json')).toEqual(defaultSettings());
    expect(parseSettings('{"auto_import":false}').general.auto_import).toBe(false);
  });

  it('the legacy wrap moves only general keys and keeps top-level instance lists', () => {
    const s = parseSettings({
      auto_import: false,
      poll_interval_s: 5,
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS' }],
      transforms: [{ id: 'jpg', type: 'convert', name: 'JPG' }],
      notifiers: [{ id: 'ntfy', type: 'ntfy', name: 'Phone' }],
    });
    expect(s.general).toMatchObject({ auto_import: false, poll_interval_s: 5 });
    expect(Object.keys(s.general)).not.toContain('exporters');
    expect(s.exporters.map((e) => e.id)).toEqual(['nas']);
    expect(s.transforms.map((t) => t.id)).toEqual(['jpg']);
    expect(s.notifiers.map((n) => n.id)).toEqual(['ntfy']);
  });
});

describe('normaliseSettings', () => {
  const inst = (id: string, extra: object = {}) => ({ id, type: 'folder', name: id, ...extra });

  it('reads a valid document, as an object or as JSON text, and reports nothing', () => {
    const doc = { version: 1, general: { auto_import: false }, exporters: [inst('nas')] };
    for (const input of [doc, JSON.stringify(doc)]) {
      const { settings, replaced } = normaliseSettings(input);
      expect(settings.general.auto_import).toBe(false);
      expect(settings.exporters.map((e) => e.id)).toEqual(['nas']);
      expect(replaced).toEqual([]);
    }
  });

  it('moves the general keys of a legacy flat document under general', () => {
    const { settings, replaced } = normaliseSettings({ auto_import: false, thumb_size: 200, exporters: [inst('nas')] });
    expect(settings.general).toMatchObject({ auto_import: false, thumb_size: 200 });
    expect(settings.exporters.map((e) => e.id)).toEqual(['nas']);
    expect(replaced).toEqual([]);
  });

  it('replaces an invalid field with its default, keeps the rest and reports the field', () => {
    const { settings, replaced } = normaliseSettings({ version: 1, general: { poll_interval_s: 99, auto_import: false } });
    expect(settings.general.poll_interval_s).toBe(3);
    expect(settings.general.auto_import).toBe(false);
    expect(replaced).toEqual([expect.stringMatching(/^replaced general\.poll_interval_s \(.+\) with default$/)]);
  });

  it('repairs a legacy flat document with an invalid general key', () => {
    const { settings, replaced } = normaliseSettings('{"poll_interval_s":0,"auto_import":false}');
    expect(settings.general).toMatchObject({ poll_interval_s: 3, auto_import: false });
    expect(replaced).toEqual([expect.stringMatching(/^replaced general\.poll_interval_s /)]);
  });

  it('drops invalid instance-list entries in one pass and keeps the valid ones', () => {
    const { settings, replaced } = normaliseSettings({
      version: 1,
      exporters: [{ id: 'bad', name: 'x' }, inst('good'), { id: 'worse' }],
      notifiers: [inst('good')],
    });
    expect(settings.exporters.map((e) => e.id)).toEqual(['good']);
    // The duplicate id only surfaces once the broken entries are gone: a second round drops it.
    expect(settings.notifiers).toEqual([]);
    expect(replaced.some((l) => l.startsWith('replaced exporters.0.type '))).toBe(true);
    expect(replaced.some((l) => l.startsWith('replaced exporters.2.'))).toBe(true);
    expect(replaced.at(-1)).toBe('replaced notifiers.0.id (Duplicate instance id "good") with default');
  });

  it('does not change the object it is given', () => {
    const doc = { version: 1, general: { poll_interval_s: 99 }, exporters: [{ id: 'bad' }] };
    const copy = structuredClone(doc);
    normaliseSettings(doc);
    expect(doc).toEqual(copy);
  });

  it('answers the defaults and says so for text that is not JSON', () => {
    expect(normaliseSettings('not json {')).toEqual({
      settings: defaultSettings(),
      replaced: ['stored document is not valid JSON; using defaults'],
      repairs: [{ kind: 'unreadable', message: 'stored document is not valid JSON; using defaults' }],
    });
  });

  it('answers the defaults and says so for JSON that is not an object', () => {
    for (const input of ['[1,2]', 'null', '"text"', [], 7]) {
      expect(normaliseSettings(input)).toEqual({
        settings: defaultSettings(),
        replaced: ['stored document is not an object; using defaults'],
        repairs: [{ kind: 'unreadable', message: 'stored document is not an object; using defaults' }],
      });
    }
  });

  it('answers the defaults with nothing reported when there is no document', () => {
    expect(normaliseSettings(undefined)).toEqual({ settings: defaultSettings(), replaced: [], repairs: [] });
  });

  describe('repairs, structured (SW-A-01)', () => {
    it('names a dropped instance by list, index, and its own name and type when they are text', () => {
      const { repairs } = normaliseSettings({ version: 1, exporters: [{ id: 'nas', name: 'NAS', type: 'folder', config: 'oops' }, inst('ok')] });
      expect(repairs).toEqual([{ kind: 'instance_dropped', list: 'exporters', index: 0, message: expect.any(String), name: 'NAS', type: 'folder' }]);
    });

    it('leaves out a name or type that is not text, and takes none from an entry that is not an object', () => {
      const { repairs } = normaliseSettings({ version: 1, notifiers: [{ id: 'a', name: 5, type: { x: 1 } }, 'junk', { id: 'c', name: '', type: 'ntfy' }] });
      expect(repairs.filter((r) => r.kind === 'instance_dropped' && r.index === 0)).not.toHaveLength(0);
      for (const r of repairs) {
        expect(r).toMatchObject({ kind: 'instance_dropped', list: 'notifiers' });
        expect(r).not.toHaveProperty('name');
        if (r.kind === 'instance_dropped' && r.index !== 2) expect(r).not.toHaveProperty('type');
      }
      expect(repairs.find((r) => r.kind === 'instance_dropped' && r.index === 2)).toMatchObject({ type: 'ntfy' });
    });

    it('gives the index in the stored list even when an earlier round already dropped entries before it', () => {
      // Round one drops entries 0 and 2; the duplicate id of entry 4 only shows in round two, when the list has shifted to three.
      const named = (id: string, name: string) => ({ id, type: 'folder', name, config: {} });
      const { repairs } = normaliseSettings({ version: 1, exporters: [{ id: 'first' }, named('dup', 'Keep'), { id: 'third' }, named('ok', 'OK'), named('dup', 'Twin')] });
      const dropped = repairs.filter((r) => r.kind === 'instance_dropped');
      expect([...new Set(dropped.map((r) => r.index))].toSorted()).toEqual([0, 2, 4]);
      expect(dropped.find((r) => r.message.startsWith('Duplicate instance id'))).toMatchObject({ index: 4, name: 'Twin' });
    });

    it('is a default_used for a field of general, and for a list that is not a list', () => {
      const { repairs } = normaliseSettings({ version: 1, general: { poll_interval_s: 99 }, exporters: 'nope' });
      expect(repairs).toEqual([
        { kind: 'default_used', path: 'general.poll_interval_s', message: expect.any(String) },
        { kind: 'default_used', path: 'exporters', message: expect.any(String) },
      ]);
    });

    it('does not list the extensions migration, which is in replaced and loses nothing', () => {
      const { replaced, repairs, migrated } = normaliseSettings({ version: 1, general: { extensions: OLD_DEFAULT_EXTENSIONS } });
      expect(migrated).toBeDefined();
      expect(replaced).toHaveLength(1);
      expect(repairs).toEqual([]);
    });

    it('has one repair for every line of replaced but the migration', () => {
      const { replaced, repairs } = normaliseSettings({ version: 1, general: { poll_interval_s: 99 }, exporters: [{ id: 'x' }], transforms: [7] });
      expect(repairs).toHaveLength(replaced.length);
    });
  });
});

describe('the stored extension list (Task 93)', () => {
  const stored = (extensions: string) => ({ version: 1, general: { extensions, auto_import: false } });

  it('keeps the earlier default as a constant that the new default extends', () => {
    expect(OLD_DEFAULT_EXTENSIONS).toBe('jpg,jpeg,heic,heif,png,dng,cr2,cr3,nef,arw,raf,orf,rw2,mp4,mov,mts,m2ts,insv,insp');
    expect(DEFAULT_EXTENSIONS.startsWith(`${OLD_DEFAULT_EXTENSIONS},`)).toBe(true);
    expect(DEFAULT_EXTENSIONS).not.toBe(OLD_DEFAULT_EXTENSIONS);
  });

  it('reads a stored earlier default as the new default, keeps the other keys and says so', () => {
    const { settings, replaced } = normaliseSettings(stored(OLD_DEFAULT_EXTENSIONS));
    expect(settings.general.extensions).toBe(DEFAULT_EXTENSIONS);
    expect(settings.general.auto_import).toBe(false);
    expect(replaced).toEqual(['general.extensions was the earlier default list; using the current default']);
  });

  it('migrates JSON text and a legacy flat document too', () => {
    expect(normaliseSettings(JSON.stringify(stored(OLD_DEFAULT_EXTENSIONS))).settings.general.extensions).toBe(DEFAULT_EXTENSIONS);
    expect(normaliseSettings({ extensions: OLD_DEFAULT_EXTENSIONS }).settings.general.extensions).toBe(DEFAULT_EXTENSIONS);
    expect(parseSettings(stored(OLD_DEFAULT_EXTENSIONS)).general.extensions).toBe(DEFAULT_EXTENSIONS);
  });

  it('reports the migration with the document to store in its place: the stored one with only the list replaced (R661)', () => {
    const doc = { ...stored(OLD_DEFAULT_EXTENSIONS), mystery: { kept: 1 }, exporters: [{ id: 'bad', name: 'x' }] };
    const { migrated } = normaliseSettings(JSON.stringify(doc));
    expect(typeof migrated).toBe('string');
    // The rest of the stored document is not normalised away: an unknown key and an invalid instance are still there for whoever reads the row.
    expect(JSON.parse(migrated!)).toEqual({ ...doc, general: { extensions: DEFAULT_EXTENSIONS, auto_import: false } });
    // The replacement is what a later read sees as current: it migrates nothing again.
    expect('migrated' in normaliseSettings(migrated)).toBe(false);
    expect(normaliseSettings(migrated).replaced).toEqual([expect.stringContaining('replaced exporters.0')]);
    // A parsed object and a legacy flat document are reported too.
    expect(JSON.parse(normaliseSettings(stored(OLD_DEFAULT_EXTENSIONS)).migrated!).general.extensions).toBe(DEFAULT_EXTENSIONS);
    expect(JSON.parse(normaliseSettings({ extensions: OLD_DEFAULT_EXTENSIONS }).migrated!).general.extensions).toBe(DEFAULT_EXTENSIONS);
  });

  it('leaves a customised list alone, including the old default with a type added or removed', () => {
    for (const list of [`${OLD_DEFAULT_EXTENSIONS},mxf`, 'jpg,dng', OLD_DEFAULT_EXTENSIONS.replace('insp', ''), '']) {
      const result = normaliseSettings(stored(list));
      expect(result.settings.general.extensions).toBe(list);
      expect(result.replaced).toEqual([]);
      expect('migrated' in result).toBe(false);
    }
  });

  it('leaves the current default, and a document with no extensions, with nothing reported', () => {
    expect(normaliseSettings(stored(DEFAULT_EXTENSIONS)).replaced).toEqual([]);
    expect(normaliseSettings({ version: 1, general: {} }).replaced).toEqual([]);
  });

  it('does not change the object it is given', () => {
    const doc = stored(OLD_DEFAULT_EXTENSIONS);
    normaliseSettings(doc);
    parseSettings(doc);
    expect(doc.general.extensions).toBe(OLD_DEFAULT_EXTENSIONS);
  });
});

describe('missingDefaultExtensions', () => {
  it('is empty for the default list, in any case, order or separator', () => {
    expect(missingDefaultExtensions(DEFAULT_EXTENSIONS)).toEqual([]);
    expect(missingDefaultExtensions(DEFAULT_EXTENSIONS.toUpperCase().split(',').reverse().join(', .'))).toEqual([]);
  });

  it('names exactly the default types the list leaves out, in default order', () => {
    expect(missingDefaultExtensions(OLD_DEFAULT_EXTENSIONS)).toEqual([
      'mxf', 'braw', 'r3d', 'crm', 'nev', 'avi', 'mkv', '3gp', '360',
      'hif', 'mpo', 'gpr', 'iiq', '3fr', 'fff', 'pef', 'nrw', 'srw', 'rwl', 'x3f',
      'wav', 'bwf', 'flac', 'mp3', 'm4a',
    ]);
    expect(missingDefaultExtensions('jpg, .DNG')).toHaveLength(parseExtensions(DEFAULT_EXTENSIONS).size - 2);
    expect(missingDefaultExtensions('')).toEqual([...parseExtensions(DEFAULT_EXTENSIONS)]);
  });

  it('does not count types the list has beyond the default', () => {
    expect(missingDefaultExtensions(`${DEFAULT_EXTENSIONS},ari`)).toEqual([]);
  });
});

describe('source instances', () => {
  it('a document without sources parses to the two defaults, block and ptp, both on', () => {
    const { sources } = parseSettings({ version: 1 });
    expect(sources.map((s) => [s.id, s.type, s.name, s.enabled, s.config])).toEqual([
      ['block', 'block', 'Card reader', true, {}],
      ['ptp', 'ptp', 'Camera', true, {}],
    ]);
    expect(defaultSettings().sources).toEqual(sources);
    expect(normaliseSettings(undefined).settings.sources).toEqual(sources);
  });
  it('a legacy flat document gets them too, and each parse gets its own array', () => {
    const a = parseSettings({ auto_import: false });
    const b = parseSettings({ auto_import: false });
    expect(a.sources).toHaveLength(2);
    expect(a.sources).not.toBe(b.sources);
    a.sources.pop();
    expect(b.sources).toHaveLength(2);
  });
  it('a stored list is kept as it is, even when empty', () => {
    expect(parseSettings({ sources: [] }).sources).toEqual([]);
    const s = parseSettings({ sources: [{ id: 'nas', type: 'rclone', name: 'Studio NAS' }] });
    expect(s.sources).toEqual([{ id: 'nas', type: 'rclone', name: 'Studio NAS', enabled: true, config: {} }]);
  });
  it('an instance has no order, and keeps a type nobody provides', () => {
    const s = SourceInstanceSchema.parse({ id: 'x', type: 'gone', name: 'Old', order: 3, config: { a: 1 } });
    expect(s).toEqual({ id: 'x', type: 'gone', name: 'Old', enabled: true, config: { a: 1 } });
  });
  it('an instance needs an id, a type and a name', () => {
    for (const bad of [{ type: 't', name: 'n' }, { id: 'i', name: 'n' }, { id: 'i', type: 't' }, { id: '', type: 't', name: 'n' }]) {
      expect(SourceInstanceSchema.safeParse(bad).success).toBe(false);
    }
  });
  it('ids are unique across all four lists', () => {
    const doc = {
      exporters: [{ id: 'a', type: 'folder', name: 'A' }],
      sources: [{ id: 'a', type: 'block', name: 'B' }],
    };
    const result = AppSettingsSchema.safeParse(doc);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(['sources', 0, 'id']);
    expect(AppSettingsSchema.safeParse({ sources: [{ id: 'block', type: 'block', name: 'A' }, { id: 'block', type: 'ptp', name: 'B' }] }).success).toBe(false);
  });
  it('normaliseSettings drops an invalid source entry, keeping the others', () => {
    const { settings, replaced } = normaliseSettings({ sources: [{ id: 'ok', type: 'block', name: 'Ok' }, { id: 'bad', type: '', name: 'Bad' }] });
    expect(settings.sources.map((s) => s.id)).toEqual(['ok']);
    expect(replaced.join(' ')).toContain('sources.1');
  });
});

describe('defaults per platform (Task 192)', () => {
  it('linux keeps the two instances it always had, and the document a parse gives is the same as before', () => {
    expect(defaultSourceInstances('linux')).toEqual([
      { id: 'block', type: 'block', name: 'Card reader', enabled: true, config: {} },
      { id: 'ptp', type: 'ptp', name: 'Camera', enabled: true, config: {} },
    ]);
    expect(defaultSourceInstances('linux')).toEqual(parseSettings({}).sources);
    expect(defaultGeneral('linux')).toEqual({});
  });
  it('win32 seeds the card reader of the volumes type and the USB camera of the wpd type (Task 205), and turns Unmount when done off', () => {
    expect(defaultSourceInstances('win32')).toEqual([
      { id: 'volumes', type: 'volumes', name: 'Card reader', enabled: true, config: {} },
      { id: 'wpd', type: 'wpd', name: 'Camera', enabled: true, config: {} },
    ]);
    expect(defaultGeneral('win32')).toEqual({ unmount_when_done: false });
  });
  it('darwin seeds no source, and changes no general setting', () => {
    expect(defaultSourceInstances('darwin')).toEqual([]);
    expect(defaultGeneral('darwin')).toEqual({});
  });
  it('a call gets its own array and its own objects', () => {
    const a = defaultSourceInstances('win32');
    a[0]!.name = 'changed';
    expect(defaultSourceInstances('win32')[0]?.name).toBe('Card reader');
  });
  it('the platform never reaches a parse of a stored document: no sources stays the two linux defaults, and unmount_when_done stays on', () => {
    expect(parseSettings({ version: 1 }).sources.map((s) => s.type)).toEqual(['block', 'ptp']);
    expect(normaliseSettings({ version: 1 }).settings.sources.map((s) => s.type)).toEqual(['block', 'ptp']);
    expect(parseSettings({ version: 1 }).general.unmount_when_done).toBe(true);
  });
});

describe('defaults on a Linux desktop (Task 235, 236)', () => {
  it('linux in desktop mode turns Unmount when done off, as Windows does: the desktop mounted the card and the user may be looking at it', () => {
    expect(defaultGeneral('linux', true)).toEqual({ unmount_when_done: false });
  });
  it('desktop mode changes no general default elsewhere or when it is off', () => {
    expect(defaultGeneral('linux', false)).toEqual({});
    expect(defaultGeneral('linux')).toEqual({});
    expect(defaultGeneral('win32', true)).toEqual({ unmount_when_done: false });
    expect(defaultGeneral('darwin', true)).toEqual({});
  });
  it('linux in desktop mode seeds the card reader of the volumes type where block was, and the camera as before', () => {
    expect(defaultSourceInstances('linux', true)).toEqual([
      { id: 'volumes', type: 'volumes', name: 'Card reader', enabled: true, config: {} },
      { id: 'ptp', type: 'ptp', name: 'Camera', enabled: true, config: {} },
    ]);
  });
  it('desktop mode changes nothing for the other platforms or when it is off', () => {
    expect(defaultSourceInstances('linux', false)).toEqual(defaultSourceInstances('linux'));
    expect(defaultSourceInstances('win32', true)).toEqual(defaultSourceInstances('win32'));
    expect(defaultSourceInstances('darwin', true)).toEqual([]);
  });
  it('a parse of a stored document never reads desktop mode: no sources is still the two linux defaults', () => {
    expect(parseSettings({ version: 1 }).sources.map((s) => s.type)).toEqual(['block', 'ptp']);
  });
});
