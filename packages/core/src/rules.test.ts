import { describe, expect, it } from 'vitest';
import { CardRulesSchema, VolumePatchSchema, parseClockOffset, resolveSettings, validateRules } from './rules.ts';
import { defaultSettings } from './settings.ts';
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
  it('clock offset is parsed', () => {
    expect(resolveSettings(makeApp(), { clock_offset: '+1h' }).clockOffsetMs).toBe(3600000);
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
  it('volume patch accepts nulls', () => {
    expect(VolumePatchSchema.safeParse({ nickname: null, clock_offset: null, rules: null }).success).toBe(true);
  });
});
