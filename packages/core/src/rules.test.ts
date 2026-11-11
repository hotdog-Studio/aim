import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CardRulesSchema, OVERRIDE_KEYS, VolumePatchSchema, parseClockOffset, resolveSettings, snapshotSettings, validateRules } from './rules.ts';
import { DEFAULT_EXTENSIONS, defaultSettings } from './settings.ts';
import type { AppSettings } from './settings.ts';

function makeApp(): AppSettings {
  const app = defaultSettings();
  app.exporters = [
    { id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 2, config: { folder_template: '{YYYY}', root: '/nas' } },
    { id: 'local', type: 'folder', name: 'Local', enabled: true, order: 1, config: { folder_template: '{date}' } },
    { id: 'off', type: 'folder', name: 'Off', enabled: false, order: 0, config: {} },
  ];
  app.transforms = [
    { id: 'jpg', type: 'convert', name: 'JPG', enabled: true, order: 1, config: {}, apply_to: { kinds: ['photo'] }, keep_original: true },
  ];
  return app;
}

describe('resolveSettings', () => {
  it('null rules gives every enabled instance sorted by order and zero offset', () => {
    const r = resolveSettings(makeApp(), null);
    expect(r.exporters.map((e) => e.id)).toEqual(['local', 'nas']);
    expect(r.transforms.map((t) => t.id)).toEqual(['jpg']);
    expect(r.clockOffsetMs).toBe(0);
    expect(r.rules).toBeNull();
  });
  it('exporters filter keeps only listed ids', () => {
    expect(resolveSettings(makeApp(), { exporters: ['nas'] }).exporters.map((e) => e.id)).toEqual(['nas']);
  });
  it('overrides land in that config only and do not mutate app', () => {
    const app = makeApp();
    const r = resolveSettings(app, { exporter_overrides: { nas: { folder_template: 'Drone/{YYYY}/{date}' } } });
    const nas = r.exporters.find((e) => e.id === 'nas')!;
    expect(nas.config).toEqual({ folder_template: 'Drone/{YYYY}/{date}', root: '/nas' });
    expect(r.exporters.find((e) => e.id === 'local')!.config).toEqual({ folder_template: '{date}' });
    expect(app.exporters[0]!.config.folder_template).toBe('{YYYY}');
  });
  it('general overrides apply', () => {
    expect(resolveSettings(makeApp(), { auto_import: false }).general.auto_import).toBe(false);
    expect(resolveSettings(makeApp(), {}).general.auto_import).toBe(true);
  });
  it('extensions replace the set', () => {
    expect(resolveSettings(makeApp(), { extensions: 'jpg,wav' }).extensions).toEqual(new Set(['jpg', 'wav']));
  });
  it('an extensions override also lands in general.extensions', () => {
    const r = resolveSettings(makeApp(), { extensions: 'jpg,wav' });
    expect(r.general.extensions).toBe('jpg,wav');
    expect(resolveSettings(makeApp(), null).general.extensions).toBe(DEFAULT_EXTENSIONS);
  });
  it('clock offset is parsed', () => {
    expect(resolveSettings(makeApp(), { clock_offset: '+1h' }).clockOffsetMs).toBe(3600000);
  });
});

describe('snapshotSettings', () => {
  const immichSchema = z.toJSONSchema(
    z.object({ url: z.string(), api_key: z.string().meta({ secret: true }), album: z.string().optional() }),
  );
  const folderSchema = z.toJSONSchema(z.object({ folder_template: z.string(), root: z.string().optional() }));
  const schemaFor = (kind: 'exporter' | 'transformer', typeId: string): Record<string, unknown> | undefined => {
    if (kind !== 'exporter') return undefined;
    if (typeId === 'immich') return immichSchema;
    return typeId === 'folder' ? folderSchema : undefined;
  };
  function withImmich(): AppSettings {
    const app = makeApp();
    app.exporters.push({ id: 'immich', type: 'immich', name: 'Immich', enabled: true, order: 3, config: { url: 'http://immich:2283', api_key: 'abcdef123456' } });
    app.transforms[0]!.config = { token: 'xyz-98765', quality: 80 };
    return app;
  }

  it('masks secrets per plugin schema and sorts extensions', () => {
    const snap = snapshotSettings(resolveSettings(withImmich(), { extensions: 'mp4 JPG arw' }), schemaFor);
    expect(snap.exporters.find((e) => e.id === 'immich')!.config).toEqual({ url: 'http://immich:2283', api_key: '••••3456' });
    expect(snap.exporters.find((e) => e.id === 'nas')!.config).toEqual({ folder_template: '{YYYY}', root: '/nas' });
    expect(snap.extensions).toEqual(['arw', 'jpg', 'mp4']);
    expect(snap.general.extensions).toBe('mp4 JPG arw');
  });
  it('masks every string of an instance whose type has no known schema', () => {
    const snap = snapshotSettings(resolveSettings(withImmich(), null), schemaFor);
    expect(snap.transforms[0]!.config).toEqual({ token: '••••8765', quality: 80 });
  });
  it('masks secrets in per-card exporter overrides without touching the resolved settings', () => {
    const resolved = resolveSettings(withImmich(), { exporter_overrides: { immich: { api_key: 'card-key-4242', album: 'Drone' }, gone: { token: 'old-token-1111' } } });
    const snap = snapshotSettings(resolved, schemaFor);
    expect(snap.rules!.exporter_overrides).toEqual({ immich: { api_key: '••••4242', album: 'Drone' }, gone: { token: '••••1111' } });
    expect(snap.exporters.find((e) => e.id === 'immich')!.config).toEqual({ url: 'http://immich:2283', api_key: '••••4242', album: 'Drone' });
    expect(resolved.rules!.exporter_overrides!.immich!.api_key).toBe('card-key-4242');
    expect(resolved.exporters.find((e) => e.id === 'immich')!.config.api_key).toBe('card-key-4242');
  });
  it('round-trips through JSON', () => {
    const snap = snapshotSettings(resolveSettings(withImmich(), { clock_offset: '-3m' }), schemaFor);
    expect(JSON.parse(JSON.stringify(snap))).toEqual(snap);
    expect(snap.clockOffsetMs).toBe(-180000);
    expect(snapshotSettings(resolveSettings(makeApp(), null), schemaFor).rules).toBeNull();
  });
});

describe('validateRules', () => {
  it('names missing exporters, transforms and override keys', () => {
    const app = makeApp();
    expect(validateRules({ exporters: ['gone'] }, app)).toEqual(['Exporter "gone" no longer exists']);
    expect(validateRules({ transforms: ['x'], exporter_overrides: { y: {} } }, app)).toEqual([
      'Transform "x" no longer exists',
      'Exporter "y" no longer exists',
    ]);
    expect(validateRules({ exporters: ['off', 'nas'] }, app)).toEqual([]);
  });

  it('allows each exporter type only the override key the Cards form offers (R124)', () => {
    expect(Object.fromEntries(OVERRIDE_KEYS)).toEqual({
      folder: 'folder_template',
      immich: 'album_template',
      'immich-cli': 'album_template',
      rclone: 'path',
      media_server: 'folder_template',
    });
    const app = makeApp();
    app.exporters.push(
      { id: 'photos', type: 'immich', name: 'Photos', enabled: true, order: 3, config: {} },
      { id: 'cli', type: 'immich-cli', name: 'CLI', enabled: true, order: 4, config: {} },
      { id: 'b2', type: 'rclone', name: 'B2', enabled: true, order: 5, config: {} },
      { id: 'drop', type: 'my-drop-in', name: 'Drop-in', enabled: true, order: 6, config: {} },
      { id: 'jelly', type: 'media_server', name: 'Jellyfin', enabled: true, order: 7, config: {} },
    );
    const offered = {
      nas: { folder_template: 'Drone/{YYYY}' },
      photos: { album_template: '{date} DJI' },
      cli: { album_template: 'DJI' },
      b2: { path: 'b2:drone' },
      // D20: the Media server's layout is the Folder's, so a card may give it its own folder.
      jelly: { folder_template: 'Drone/{YYYY}' },
    };
    expect(validateRules({ exporter_overrides: offered }, app)).toEqual([]);
    // Secrets (the Immich API key) and the process-wide rclone bwlimit (R108) are never a card's.
    const refused = {
      nas: { folder_template: 'Drone', root: '/elsewhere' },
      photos: { api_key: 'card-key', album_template: 'x' },
      b2: { bwlimit: '1M' },
      drop: { anything: 1 },
      cli: { path: 'x', url: 'http://other' },
      jelly: { api_key: 'card-key', url: 'http://other', library: 'x' },
    };
    expect(validateRules({ exporter_overrides: refused }, app)).toEqual([
      'Override "root" is not allowed for exporter "nas"',
      'Override "api_key" is not allowed for exporter "photos"',
      'Override "bwlimit" is not allowed for exporter "b2"',
      'Override "anything" is not allowed for exporter "drop"',
      'Override "path" is not allowed for exporter "cli"',
      'Override "url" is not allowed for exporter "cli"',
      'Override "api_key" is not allowed for exporter "jelly"',
      'Override "url" is not allowed for exporter "jelly"',
      'Override "library" is not allowed for exporter "jelly"',
    ]);
  });

  it('does not flag rules that name a disabled instance (R82)', () => {
    expect(validateRules({ exporters: ['off'], exporter_overrides: { off: { folder_template: '{YYYY}' } } }, makeApp())).toEqual([]);
  });
});

describe('parseClockOffset', () => {
  it('parses units', () => {
    expect(parseClockOffset('+1h')).toBe(3600000);
    expect(parseClockOffset('-3m')).toBe(-180000);
    expect(parseClockOffset('+5s')).toBe(5000);
    expect(parseClockOffset('')).toBe(0);
    expect(parseClockOffset(undefined)).toBe(0);
    expect(parseClockOffset(null)).toBe(0);
  });
  it('throws on garbage', () => {
    expect(() => parseClockOffset('1h')).toThrow(RangeError);
  });
});

describe('schemas', () => {
  it('rejects unknown keys and bad offsets', () => {
    expect(CardRulesSchema.safeParse({ bogus: 1 }).success).toBe(false);
    expect(CardRulesSchema.safeParse({ clock_offset: '1h' }).success).toBe(false);
    expect(CardRulesSchema.safeParse({ clock_offset: '+1h' }).success).toBe(true);
  });
  it.each(['keep', 'move', 'delete'])('accepts the per-card after_import rule %s, alone', (value) => {
    expect(CardRulesSchema.parse({ after_import: value })).toEqual({ after_import: value });
    expect(VolumePatchSchema.parse({ rules: { after_import: value } }).rules).toEqual({ after_import: value });
  });
  it('refuses an after_import that is not keep, move or delete', () => {
    expect(CardRulesSchema.safeParse({ after_import: 'archive' }).success).toBe(false);
    expect(CardRulesSchema.safeParse({ after_import: true }).success).toBe(false);
  });
  it('leaves after_import out of the resolved settings: it belongs to the drop source, not the pipeline', () => {
    const r = resolveSettings(makeApp(), { after_import: 'delete' });
    expect(r.rules).toEqual({ after_import: 'delete' });
    expect(Object.keys(r.general)).not.toContain('after_import');
  });
  it('volume patch accepts nulls', () => {
    expect(VolumePatchSchema.safeParse({ nickname: null, clock_offset: null, rules: null }).success).toBe(true);
  });
  it('volume patch turns an empty nickname into null', () => {
    expect(VolumePatchSchema.parse({ nickname: '' }).nickname).toBeNull();
    expect(VolumePatchSchema.parse({ nickname: 'Drone' }).nickname).toBe('Drone');
    expect(VolumePatchSchema.parse({}).nickname).toBeUndefined();
    expect(VolumePatchSchema.safeParse({ nickname: 'x'.repeat(81) }).success).toBe(false);
  });
});
