import { describe, expect, it } from 'vitest';
import { AppSettingsSchema } from '@aim/core/settings';
import { exporterRefs, overrideKeyOf, rulesContext } from './types.ts';

const settingsWith = (exporters: unknown[]) =>
  AppSettingsSchema.parse({
    exporters,
    transforms: [{ id: 'heic', type: 'heic-to-jpeg', name: 'HEIC to JPEG', order: 0 }],
    notifiers: [{ id: 'ntfy', type: 'ntfy', name: 'Phone', config: { token: 'n-secret' } }],
  });

describe('exporterRefs', () => {
  it('keeps id, type, name, enabled and order of each exporter, never its config', () => {
    const refs = exporterRefs(
      settingsWith([{ id: 'photos', type: 'immich', name: 'Immich', enabled: false, order: 0, config: { api_key: 'secret' } }]),
    );
    expect(refs).toEqual([{ id: 'photos', type: 'immich', name: 'Immich', enabled: false, order: 0 }]);
    expect(JSON.stringify(refs)).not.toContain('secret');
  });

  it('lists exporters only, sorted by order, keeping list order between equal orders', () => {
    const refs = exporterRefs(
      settingsWith([
        { id: 'c', type: 'folder', name: 'C', order: 2 },
        { id: 'a', type: 'folder', name: 'A', order: 1 },
        { id: 'b', type: 'folder', name: 'B', order: 1 },
      ]),
    );
    expect(refs.map((r) => r.id)).toEqual(['a', 'b', 'c']);
  });

  it('is empty when no exporter is configured', () => {
    expect(exporterRefs(settingsWith([]))).toEqual([]);
  });
});

describe('overrideKeyOf', () => {
  it('names the one override a card can set per exporter type', () => {
    expect(overrideKeyOf('folder')).toBe('folder_template');
    expect(overrideKeyOf('immich')).toBe('album_template');
    expect(overrideKeyOf('immich-cli')).toBe('album_template');
    expect(overrideKeyOf('rclone')).toBe('path');
    expect(overrideKeyOf('media_server')).toBe('folder_template');
  });

  it('has none for any other type, including names Object.prototype holds', () => {
    for (const type of ['s3', 'Folder', '', 'constructor', 'toString', '__proto__']) {
      expect(overrideKeyOf(type)).toBeUndefined();
    }
  });
});

describe('rulesContext (R72, R82)', () => {
  const settings = AppSettingsSchema.parse({
    general: { auto_import: false, require_dcim: true, extensions: 'jpg,wav', poll_interval_s: 5, ask_on_new_card: true },
    exporters: [
      { id: 'b2', type: 'rclone', name: 'B2', order: 2, config: { path: 'b2:photos', remote: 'b2', token: 'r-secret' } },
      { id: 'nas', type: 'folder', name: 'NAS', order: 0, config: { root: '/import', folder_template: '{YYYY}/{YYYY}-{MM}-{DD}' } },
      {
        id: 'cold',
        type: 'folder',
        name: 'Cold',
        enabled: false,
        order: 1,
        config: { folder_template: 'cold/{YYYY}', root: '/cold-root', password: 'c-secret' },
      },
      {
        id: 'photos',
        type: 'immich',
        name: 'Immich',
        order: 1,
        config: { url: 'http://immich.lan', api_key: 'i-secret', album_template: '{date} DJI', path: '/x' },
      },
      { id: 'odd', type: 'folder', name: 'Odd', order: 3, config: { folder_template: 42 } },
      { id: 'bucket', type: 's3', name: 'S3', order: 4, config: { path: 'b/x', folder_template: 'y', secret_key: 's-secret' } },
    ],
    transforms: [
      { id: 'heic', type: 'heic-to-jpeg', name: 'HEIC to JPEG', order: 1, config: { quality: 90 } },
      { id: 'dng', type: 'dng', name: 'DNG', enabled: false, order: 0 },
      { id: 'strip', type: 'exif-strip', name: 'Strip GPS', order: 0 },
    ],
    notifiers: [{ id: 'ntfy', type: 'ntfy', name: 'Phone', config: { token: 'n-secret' } }],
  });

  it('lists every exporter and transform, disabled ones too, in order, copying each type’s override default only', () => {
    expect(rulesContext(settings)).toStrictEqual({
      exporters: [
        { id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0, folder_template: '{YYYY}/{YYYY}-{MM}-{DD}' },
        // Equal orders keep list order: cold comes before photos in the settings.
        { id: 'cold', type: 'folder', name: 'Cold', enabled: false, order: 1, folder_template: 'cold/{YYYY}' },
        { id: 'photos', type: 'immich', name: 'Immich', enabled: true, order: 1, album_template: '{date} DJI' },
        { id: 'b2', type: 'rclone', name: 'B2', enabled: true, order: 2, path: 'b2:photos' },
        { id: 'odd', type: 'folder', name: 'Odd', enabled: true, order: 3 },
        { id: 'bucket', type: 's3', name: 'S3', enabled: true, order: 4 },
      ],
      transforms: [
        { id: 'dng', type: 'dng', name: 'DNG', enabled: false, order: 0 },
        { id: 'strip', type: 'exif-strip', name: 'Strip GPS', enabled: true, order: 0 },
        { id: 'heic', type: 'heic-to-jpeg', name: 'HEIC to JPEG', enabled: true, order: 1 },
      ],
      general: { auto_import: false, require_dcim: true, extensions: 'jpg,wav' },
    });
  });

  it('carries nothing else of any config, enabled or not, so no secret reaches the browser', () => {
    const text = JSON.stringify(rulesContext(settings));
    for (const leak of ['secret', 'immich.lan', '/import', '/cold-root', 'password', 'remote', 'quality', 'b/x', 'poll_interval_s', 'ntfy']) {
      expect(text).not.toContain(leak);
    }
  });

  it('offers the album override for an immich-cli instance as for immich', () => {
    const cli = AppSettingsSchema.parse({
      exporters: [
        { id: 'cli', type: 'immich-cli', name: 'Immich CLI', order: 0, config: { url: 'http://immich.lan', api_key: 'k-secret', album_template: '{date}' } },
      ],
    });
    expect(rulesContext(cli).exporters).toStrictEqual([
      { id: 'cli', type: 'immich-cli', name: 'Immich CLI', enabled: true, order: 0, album_template: '{date}' },
    ]);
  });

  it('offers the folder template override for a media server and carries none of its address or key (D20)', () => {
    const media = AppSettingsSchema.parse({
      exporters: [
        {
          id: 'jelly',
          type: 'media_server',
          name: 'Jellyfin',
          order: 0,
          config: { server: 'jellyfin', url: 'http://jelly.lan:8096', api_key: 'j-secret', folder_template: 'Videos/{YYYY}' },
        },
      ],
    });
    const context = rulesContext(media);
    expect(context.exporters).toStrictEqual([
      { id: 'jelly', type: 'media_server', name: 'Jellyfin', enabled: true, order: 0, folder_template: 'Videos/{YYYY}' },
    ]);
    expect(JSON.stringify(context)).not.toMatch(/j-secret|jelly\.lan/);
  });

  it('is two empty lists and the default behaviour for the default settings', () => {
    const defaults = AppSettingsSchema.parse({});
    expect(rulesContext(defaults)).toStrictEqual({
      exporters: [],
      transforms: [],
      general: { auto_import: true, require_dcim: true, extensions: defaults.general.extensions },
    });
  });
});
