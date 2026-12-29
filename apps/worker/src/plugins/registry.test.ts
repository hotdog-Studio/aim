import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { describe, expect, it, vi } from 'vitest';
import type { NotifyEvent } from '@aim/core/notifications';
import type { ExporterType, NotifierType, SourceType, TransformerType } from '@aim/core/plugins';
import { AppSettingsSchema } from '@aim/core/settings';
import { fileURLToPath } from 'node:url';
import { defaultImportRoot } from '@aim/core/platform';
import { BUILTIN_TRANSFORMERS } from '../transforms/index.ts';
import { PluginRegistry } from './registry.ts';
import { builtinRegistry, loadDropIns, reportLoadErrors } from './load.ts';

const sampleTransformer: TransformerType = {
  pluginKind: 'transformer',
  typeId: 'tsample',
  displayName: 'Sample transformer',
  config: z.object({ lut: z.string() }),
  create: () => ({ transform: async function* () {} }),
};

const sampleExporter: ExporterType = {
  pluginKind: 'exporter',
  typeId: 'sample',
  displayName: 'Sample',
  config: z.object({ path: z.string().min(1), depth: z.number().int().default(1) }),
  producesLocalCopy: true,
  create: () => ({
    validate: async () => [],
    export: async function* () {},
  }),
};

const sampleNotifier: NotifierType = {
  pluginKind: 'notifier',
  typeId: 'sample',
  displayName: 'Sample notifier',
  config: z.object({ url: z.string() }),
  create: () => ({
    validate: async () => [],
    test: async () => ({ ok: true, message: 'ok' }),
    send: async () => {},
  }),
};

const sampleSource: SourceType = {
  pluginKind: 'source',
  typeId: 'sample',
  displayName: 'Sample source',
  config: z.object({ dir: z.string().min(1) }),
  capabilities: { mounts: false, camera: true, cameraFolders: false, removable: true },
  create: () => ({ kind: 'sample', poll: async () => [], open: async () => Promise.reject(new Error('unused')) }),
};

describe('PluginRegistry', () => {
  it('starts empty', () => {
    const reg = new PluginRegistry();
    expect(reg.describe()).toEqual([]);
    expect(reg.errors).toEqual([]);
  });

  it('reports an unknown type', async () => {
    const reg = new PluginRegistry();
    expect(await reg.validateInstanceConfig('exporter', 'nope', {})).toBe('unknown_type');
    reg.register(sampleExporter);
    expect(await reg.validateInstanceConfig('notifier', 'sample', {})).toBe('unknown_type');
  });

  it('validates an instance config against the type schema', async () => {
    const reg = new PluginRegistry();
    reg.register(sampleExporter);
    expect(reg.exporters.get('sample')).toBe(sampleExporter);
    expect(await reg.validateInstanceConfig('exporter', 'sample', { path: '/import/a' })).toEqual([]);
    const errors = await reg.validateInstanceConfig('exporter', 'sample', { path: '', depth: 1.5 });
    expect(errors).not.toBe('unknown_type');
    expect((errors as Array<{ path: string }>).map((e) => e.path).sort()).toEqual([
      'depth',
      'path',
    ]);
    for (const e of errors as Array<{ message: string }>) expect(e.message).toBeTruthy();
  });

  it('describes an exporter type\'s hint, and leaves it out for one that has none and for other kinds', () => {
    const reg = new PluginRegistry();
    reg.register({ ...sampleExporter, hint: 'Put this last' }, true);
    reg.register({ ...sampleExporter, typeId: 'plain' }, true);
    reg.register(sampleNotifier);
    const described = reg.describe();
    expect(described.find((d) => d.typeId === 'sample' && d.kind === 'exporter')?.hint).toBe('Put this last');
    expect(described.find((d) => d.typeId === 'plain')).not.toHaveProperty('hint');
    expect(described.find((d) => d.kind === 'notifier')).not.toHaveProperty('hint');
  });

  it('describes registered types with an input JSON schema', () => {
    const reg = new PluginRegistry();
    reg.register(sampleExporter, true);
    reg.register(sampleNotifier);
    const described = reg.describe();
    expect(described).toHaveLength(2);
    const exporter = described.find((d) => d.kind === 'exporter')!;
    expect(exporter).toMatchObject({
      kind: 'exporter',
      typeId: 'sample',
      displayName: 'Sample',
      producesLocalCopy: true,
      supportsTest: false,
      builtin: true,
    });
    const properties = exporter.schema.properties as Record<string, unknown>;
    expect(Object.keys(properties).sort()).toEqual(['depth', 'path']);
    // io: 'input' — a field with a default is optional on input
    expect(exporter.schema.required).toEqual(['path']);
    expect(described.find((d) => d.kind === 'notifier')).toMatchObject({
      typeId: 'sample',
      builtin: false,
    });
  });

  it('keeps the first of two types with the same id and records an error', () => {
    const reg = new PluginRegistry();
    const second: ExporterType = { ...sampleExporter, displayName: 'Second' };
    reg.register(sampleExporter);
    reg.register(second);
    expect(reg.exporters.get('sample')?.displayName).toBe('Sample');
    expect(reg.errors).toEqual([
      { file: 'builtin', error: 'Duplicate plugin type id "sample"' },
    ]);
  });

  it('names the drop-in file on a duplicate registered from disk', () => {
    const reg = new PluginRegistry();
    reg.register(sampleExporter);
    reg.register(sampleExporter, false, '/plugins/dup.mjs');
    expect(reg.errors).toEqual([
      { file: '/plugins/dup.mjs', error: 'Duplicate plugin type id "sample"' },
    ]);
  });

  it('marks secret properties in the described schema', () => {
    const reg = new PluginRegistry();
    reg.register({
      ...sampleNotifier,
      typeId: 'secretive',
      config: z.object({ token: z.string().meta({ secret: true }), name: z.string() }),
    });
    const props = reg.describe()[0]!.schema.properties as Record<string, Record<string, unknown>>;
    expect(props.token!.secret).toBe(true);
    expect(props.name!.secret).toBeUndefined();
  });

  it('omits a type whose schema cannot be described and records an error', () => {
    const reg = new PluginRegistry();
    reg.register(sampleExporter);
    reg.register({ ...sampleNotifier, typeId: 'dated', config: z.object({ at: z.date() }) });
    const described = reg.describe();
    expect(described.map((d) => d.typeId)).toEqual(['sample']);
    expect(reg.errors).toHaveLength(1);
    expect(reg.errors[0]!.file).toBe('builtin');
    expect(reg.errors[0]!.error).toContain('"dated"');
    // describing again must not pile up repeated errors
    reg.describe();
    expect(reg.errors).toHaveLength(1);
  });

  it('schemaOf renders one type’s input schema, the very one describe() shows', () => {
    const reg = new PluginRegistry();
    reg.register(sampleExporter);
    reg.register(sampleNotifier);
    expect(reg.schemaOf('exporter', 'sample')).toEqual(reg.describe().find((d) => d.kind === 'exporter')!.schema);
    expect(reg.schemaOf('notifier', 'sample')).toEqual(reg.describe().find((d) => d.kind === 'notifier')!.schema);
  });

  it('schemaOf is undefined for an unknown type and for one whose schema cannot be rendered, the latter recorded once', () => {
    const reg = new PluginRegistry();
    reg.register({ ...sampleNotifier, typeId: 'dated', config: z.object({ at: z.date() }) });
    expect(reg.schemaOf('exporter', 'nope')).toBeUndefined();
    expect(reg.errors).toEqual([]);
    expect(reg.schemaOf('notifier', 'dated')).toBeUndefined();
    expect(reg.schemaOf('notifier', 'dated')).toBeUndefined();
    expect(reg.errors).toHaveLength(1);
    expect(reg.errors[0]!.error).toContain('"dated"');
  });

  it('keeps source types in their own list, apart from a notifier with the same id', () => {
    const reg = new PluginRegistry();
    reg.register(sampleNotifier);
    reg.register(sampleSource);
    expect(reg.sources.get('sample')).toBe(sampleSource);
    expect(reg.notifiers.get('sample')).toBe(sampleNotifier);
    expect(reg.get('source', 'sample')).toBe(sampleSource);
    expect(reg.get('notifier', 'sample')).toBe(sampleNotifier);
    expect(reg.errors).toEqual([]);
  });

  it('describes sources after the notifiers, with their capabilities', () => {
    const reg = new PluginRegistry();
    reg.register(sampleSource);
    reg.register(sampleNotifier);
    reg.register(sampleExporter);
    expect(reg.describe().map((d) => d.kind)).toEqual(['exporter', 'notifier', 'source']);
    const described = reg.describe().find((d) => d.kind === 'source');
    expect(described).toMatchObject({
      typeId: 'sample',
      displayName: 'Sample source',
      builtin: false,
      producesLocalCopy: false,
      supportsTest: false,
      capabilities: { mounts: false, camera: true, cameraFolders: false, removable: true },
    });
    expect(described?.schema.properties).toMatchObject({ dir: { type: 'string' } });
    expect(reg.describe().find((d) => d.kind === 'exporter')).not.toHaveProperty('capabilities');
  });

  it('describes a grouped transform type with its group defaults, and any other type without', () => {
    const reg = new PluginRegistry();
    reg.register(sampleTransformer);
    reg.register({ ...sampleTransformer, typeId: 'grouped-true', groups: true });
    reg.register({ ...sampleTransformer, typeId: 'grouped-object', groups: { by: 'sequence', min_files: 24 } });
    const byId = new Map(reg.describe().map((d) => [d.typeId, d]));
    expect(byId.get('tsample')).not.toHaveProperty('groups');
    expect(byId.get('grouped-true')?.groups).toBe(true);
    expect(byId.get('grouped-object')?.groups).toEqual({ by: 'sequence', min_files: 24 });
  });

  it('refuses a second source type with the same id and validates a source config', async () => {
    const reg = new PluginRegistry();
    reg.register(sampleSource, true);
    reg.register(sampleSource, false, 'second.mjs');
    expect(reg.errors).toEqual([{ file: 'second.mjs', error: 'Duplicate plugin type id "sample"' }]);
    expect(reg.isBuiltin(sampleSource)).toBe(true);
    expect(await reg.validateInstanceConfig('source', 'sample', { dir: '/a' })).toEqual([]);
    expect(await reg.validateInstanceConfig('source', 'sample', { dir: '' })).toEqual([expect.objectContaining({ path: 'dir' })]);
    expect(await reg.validateInstanceConfig('source', 'gone', {})).toBe('unknown_type');
  });

  it('asks a source type to validate a config that passed its schema, with the settings being saved', async () => {
    const reg = new PluginRegistry();
    const validate = vi.fn((config: { dir: string }) => [{ path: 'dir', message: `no ${config.dir}` }]);
    reg.register({ ...sampleSource, validate });
    const settings = AppSettingsSchema.parse({});
    expect(await reg.validateInstanceConfig('source', 'sample', { dir: '/a' }, settings)).toEqual([{ path: 'dir', message: 'no /a' }]);
    expect(validate).toHaveBeenCalledWith({ dir: '/a' }, settings, undefined);
  });

  it('asks an exporter type to validate a config that passed its schema, with the settings being saved', async () => {
    const reg = new PluginRegistry();
    const validate = vi.fn((config: { path: string }) => [{ path: 'path', message: `no ${config.path}` }]);
    reg.register({ ...sampleExporter, validate });
    const settings = AppSettingsSchema.parse({});
    expect(await reg.validateInstanceConfig('exporter', 'sample', { path: '/a' }, settings)).toEqual([{ path: 'path', message: 'no /a' }]);
    expect(validate).toHaveBeenCalledWith({ path: '/a', depth: expect.anything() }, settings, undefined);
    // Not asked without settings, nor for a config the schema refused; a throw is a problem of the config as a whole.
    validate.mockClear();
    expect(await reg.validateInstanceConfig('exporter', 'sample', { path: '/a' })).toEqual([]);
    expect(await reg.validateInstanceConfig('exporter', 'sample', { path: '' }, settings)).toEqual([expect.objectContaining({ path: 'path' })]);
    expect(validate).not.toHaveBeenCalled();
    validate.mockImplementation(() => {
      throw new Error('boom');
    });
    expect(await reg.validateInstanceConfig('exporter', 'sample', { path: '/a' }, settings)).toEqual([
      { path: '', message: 'Could not be checked: boom' },
    ]);
  });

  it('does not ask a source type to validate a config its schema refused, or without settings', async () => {
    const reg = new PluginRegistry();
    const validate = vi.fn(() => [{ path: 'dir', message: 'never' }]);
    reg.register({ ...sampleSource, validate });
    expect(await reg.validateInstanceConfig('source', 'sample', { dir: '' }, AppSettingsSchema.parse({}))).toEqual([expect.objectContaining({ path: 'dir', message: expect.not.stringMatching(/never/) })]);
    expect(await reg.validateInstanceConfig('source', 'sample', { dir: '/a' })).toEqual([]);
    expect(validate).not.toHaveBeenCalled();
  });

  it('reports a source type whose validate throws as a config problem instead of throwing', async () => {
    const reg = new PluginRegistry();
    reg.register({ ...sampleSource, validate: () => { throw new Error('boom'); } });
    expect(await reg.validateInstanceConfig('source', 'sample', { dir: '/a' }, AppSettingsSchema.parse({}))).toEqual([{ path: '', message: 'Could not be checked: boom' }]);
  });

  it('reports a source type whose validate answers badly as a config problem, never a malformed list', async () => {
    const answers: unknown[] = ['no problems', { path: 'dir', message: 'x' }, [{ message: 1 }], [{ path: 'dir' }], [null], [{ path: 'dir', message: 'ok' }, 'text']];
    const bad = [{ path: '', message: 'Could not be checked: validate answered badly' }];
    for (const answer of answers) {
      const reg = new PluginRegistry();
      reg.register({ ...sampleSource, validate: (() => answer) as never });
      expect(await reg.validateInstanceConfig('source', 'sample', { dir: '/a' }, AppSettingsSchema.parse({}))).toEqual(bad);
    }
  });

  it('asks a transformer type to validate a config that passed its schema, awaiting an async hook', async () => {
    const reg = new PluginRegistry();
    const validate = vi.fn(async (config: { lut: string }) => [{ path: 'lut', message: `outside ${config.lut}` }]);
    reg.register({ ...sampleTransformer, validate });
    const settings = AppSettingsSchema.parse({});
    expect(await reg.validateInstanceConfig('transformer', 'tsample', { lut: '/x' }, settings)).toEqual([{ path: 'lut', message: 'outside /x' }]);
    expect(validate).toHaveBeenCalledWith({ lut: '/x' }, settings, undefined);
    // The schema first, and the hook only with settings.
    expect(await reg.validateInstanceConfig('transformer', 'tsample', { lut: 1 }, settings)).toEqual([expect.objectContaining({ path: 'lut' })]);
    expect(await reg.validateInstanceConfig('transformer', 'tsample', { lut: '/x' })).toEqual([]);
    expect(validate).toHaveBeenCalledTimes(1);
  });

  it('hands the instance\'s switch to a type\'s validate hook as its third argument, for every kind that has one', async () => {
    const reg = new PluginRegistry();
    const settings = AppSettingsSchema.parse({});
    const source = vi.fn(() => []);
    const transformer = vi.fn(() => []);
    reg.register({ ...sampleSource, validate: source });
    reg.register({ ...sampleTransformer, validate: transformer });
    await reg.validateInstanceConfig('source', 'sample', { dir: '/a' }, settings, { enabled: false });
    await reg.validateInstanceConfig('transformer', 'tsample', { lut: '/x' }, settings, { enabled: true });
    expect(source).toHaveBeenCalledWith({ dir: '/a' }, settings, { enabled: false });
    expect(transformer).toHaveBeenCalledWith({ lut: '/x' }, settings, { enabled: true });
  });

  it('awaits an async source hook, and reports a rejected hook as a config problem instead of throwing', async () => {
    const reg = new PluginRegistry();
    const rejecting = { ...sampleSource, typeId: 'rejects', validate: () => Promise.reject(new Error('late boom')) };
    const async_ = { ...sampleSource, typeId: 'async', validate: async () => [{ path: 'dir', message: 'later' }] };
    reg.register(rejecting);
    reg.register(async_);
    const settings = AppSettingsSchema.parse({});
    expect(await reg.validateInstanceConfig('source', 'async', { dir: '/a' }, settings)).toEqual([{ path: 'dir', message: 'later' }]);
    expect(await reg.validateInstanceConfig('source', 'rejects', { dir: '/a' }, settings)).toEqual([{ path: '', message: 'Could not be checked: late boom' }]);
  });

  it('exposes a type by kind and id through get', () => {
    const reg = new PluginRegistry();
    reg.register(sampleExporter);
    expect(reg.get('exporter', 'sample')).toBe(sampleExporter);
    expect(reg.get('notifier', 'sample')).toBeUndefined();
  });
});

describe('loadDropIns', () => {
  const dir = fileURLToPath(new URL('../../test/fixtures/plugins', import.meta.url));

  it('registers good drop-ins and captures failures per file', async () => {
    const reg = new PluginRegistry();
    await loadDropIns(dir, reg);
    expect(reg.exporters.get('good-drop-in')?.displayName).toBe('Good drop-in');
    expect(reg.describe().find((d) => d.typeId === 'good-drop-in')?.builtin).toBe(false);
    expect([...reg.transformers.keys()]).toEqual(['flaky-transform', 'proxy-transform', 'slow-transform']);
    expect([...reg.sources.keys()]).toEqual(['dir-source']);
    expect(reg.sources.get('dir-source')?.capabilities).toEqual({ mounts: false, camera: false, cameraFolders: false, removable: false });
    expect(reg.errors).toHaveLength(2);
    const byFile = (name: string) => reg.errors.filter((e) => e.file.endsWith(name));
    expect(byFile('missing-create.mjs')).toHaveLength(1);
    expect(byFile('throws-on-import.mjs')[0]!.error).toContain('boom at import');
    expect(reg.errors.some((e) => e.file.endsWith('notes.txt'))).toBe(false);
  });

  it('reports each load error as one system.error event', async () => {
    const reg = new PluginRegistry();
    await loadDropIns(dir, reg);
    const events: NotifyEvent[] = [];
    const at = '2026-10-29T10:00:00.000Z';
    reportLoadErrors(reg, (ev) => events.push(ev), new Date(at));
    expect(events).toHaveLength(2);
    expect(events).toEqual(
      reg.errors.map((e) => ({ name: 'system.error', at, message: `Plugin ${e.file}: ${e.error}` })),
    );
    expect(events.some((ev) => ev.message?.endsWith('throws-on-import.mjs: boom at import'))).toBe(true);
  });

  it('treats a missing directory as empty', async () => {
    const reg = new PluginRegistry();
    await expect(loadDropIns(`${dir}/does-not-exist`, reg)).resolves.toBeUndefined();
    expect(reg.errors).toEqual([]);
  });

  it('records a duplicate drop-in against its file', async () => {
    const reg = new PluginRegistry();
    await loadDropIns(dir, reg);
    await loadDropIns(dir, reg);
    const dup = reg.errors.find((e) => e.error === 'Duplicate plugin type id "good-drop-in"');
    expect(dup?.file.endsWith('good-exporter.mjs')).toBe(true);
  });
});

describe('builtinRegistry', () => {
  it('registers the webhook, the script, the manifest, the media server and restic as built-in exporters with a Test button, after rclone', () => {
    const exporters = builtinRegistry().describe().filter((d) => d.kind === 'exporter');
    expect(exporters.map((d) => d.typeId)).toEqual(['folder', 'immich', 'immich-cli', 'rclone', 'webhook', 'script', 'manifest', 'media_server', 'restic']);
    expect(exporters.slice(4).map((d) => [d.builtin, d.supportsTest, d.producesLocalCopy])).toEqual([[true, true, false], [true, true, false], [true, true, false], [true, true, true], [true, true, false]]);
  });

  it('declares wantsSha1 on the built-in exporters that read a SHA-1, and sendsDerivedXmp on Immich alone', () => {
    const { exporters } = builtinRegistry();
    const declaring = (flag: 'wantsSha1' | 'sendsDerivedXmp'): string[] => [...exporters.values()].filter((t) => t[flag] === true).map((t) => t.typeId);
    expect(declaring('wantsSha1')).toEqual(['immich', 'webhook', 'script', 'manifest']);
    expect(declaring('sendsDerivedXmp')).toEqual(['immich']);
  });

  it('declares keepsBytes on the exporters that keep a copy of the file, and on Manifest, Webhook and Script none', () => {
    const { exporters } = builtinRegistry();
    const keeping = [...exporters.values()].filter((t) => t.keepsBytes === true).map((t) => t.typeId);
    expect(keeping).toEqual(['folder', 'immich', 'immich-cli', 'rclone', 'media_server', 'restic']);
    const silent = [...exporters.values()].filter((t) => t.keepsBytes !== true).map((t) => t.typeId);
    expect(silent).toEqual(['webhook', 'script', 'manifest']);
  });

  it('declares placesSidecar on Folder, Media server and rclone alone, by their config and the sidecar', () => {
    const { exporters } = builtinRegistry();
    expect([...exporters.values()].filter((t) => t.placesSidecar !== undefined).map((t) => t.typeId)).toEqual(['folder', 'rclone', 'media_server']);
    const places = (typeId: string, config: object, relpath: string): boolean | undefined => {
      const type = exporters.get(typeId)!;
      return type.placesSidecar?.(type.config.parse(config), relpath);
    };
    const mediaServer = { server: 'plex', url: 'http://plex.lan:32400', api_key: 'k', library: '1' };
    // An essential file (a P2 clip's audio channel) is always placed; the rest follow the sidecars option (and copy_all_files for the Folder).
    expect([
      places('folder', { sidecars: false }, 'CONTENTS/AUDIO/0001AB00.MXF'),
      places('folder', { sidecars: false }, 'DCIM/A.xmp'),
      places('folder', { sidecars: true }, 'DCIM/A.xmp'),
      places('folder', { sidecars: false, copy_all_files: true }, 'DCIM/A.WAV'),
      places('rclone', { remote: 'nas', sidecars: false }, 'DCIM/A.xmp'),
      places('rclone', { remote: 'nas', sidecars: true }, 'DCIM/A.xmp'),
      places('rclone', { remote: 'nas', sidecars: false }, 'CONTENTS/AUDIO/0001AB00.MXF'),
      places('media_server', { ...mediaServer, sidecars: false }, 'DCIM/A.xmp'),
      places('media_server', { ...mediaServer, sidecars: true }, 'DCIM/A.xmp'),
    ]).toEqual([true, false, true, true, false, true, true, false, true]);
  });

  it('describes the manifest with its hint and no other built-in exporter with one', () => {
    const exporters = builtinRegistry().describe().filter((d) => d.kind === 'exporter');
    expect(exporters.filter((d) => d.hint !== undefined).map((d) => [d.typeId, d.hint])).toEqual([
      ['manifest', "Put this instance last in the order so it can list every earlier destination's results"],
    ]);
  });

  it('registers the card reader, the camera, the network camera, the drop folder and an rclone remote as built-in sources with their capabilities', () => {
    const reg = builtinRegistry();
    const sources = reg.describe().filter((d) => d.kind === 'source');
    expect(sources.map((d) => [d.typeId, d.builtin, d.capabilities])).toEqual([
      ['block', true, { mounts: true, camera: false, cameraFolders: true, removable: true }],
      ['ptp', true, { mounts: false, camera: true, cameraFolders: true, removable: true }],
      ['ptpip', true, { mounts: false, camera: true, cameraFolders: true, removable: true }],
      ['drop', true, { mounts: false, camera: false, cameraFolders: false, removable: false }],
      ['rclone', true, { mounts: false, camera: false, cameraFolders: false, removable: false }],
    ]);
    expect(sources.find((d) => d.typeId === 'drop')?.schema.properties).toMatchObject({ dir: { type: 'string', widget: 'dir' } });
    expect(reg.sources.has('fake')).toBe(false);
    expect(reg.sources.has('upload')).toBe(false);
    expect(reg.errors).toEqual([]);
  });

  it('describes the rclone source with a remote select, a path, the cards mode and the settle time', () => {
    const rclone = builtinRegistry().describe().find((d) => d.kind === 'source' && d.typeId === 'rclone');
    expect(rclone?.schema.properties).toMatchObject({
      remote: { type: 'string', options: 'rclone/remotes' },
      path: { type: 'string', default: '' },
      cards: { enum: ['folders', 'whole'], default: 'folders' },
      settle_s: { type: 'integer', minimum: 1, maximum: 3600, default: 60 },
    });
  });

  it('registers the built-in transformers as it does the exporters: builtin, described, no errors', () => {
    expect(builtinRegistry().transformers.size).toBe(BUILTIN_TRANSFORMERS.length);
    const stub: TransformerType = { ...sampleTransformer, typeId: 'stub-builtin', displayName: 'Stub' };
    const reg = builtinRegistry({}, [stub]);
    expect(reg.transformers.get('stub-builtin')).toBe(stub);
    expect(reg.isBuiltin(stub)).toBe(true);
    expect(reg.describe().find((d) => d.kind === 'transformer' && d.typeId === 'stub-builtin')).toMatchObject({
      displayName: 'Stub',
      builtin: true,
      producesLocalCopy: false,
      supportsTest: false,
    });
    expect(reg.errors).toEqual([]);
  });

  it('registers the folder exporter as a built-in and describes it without errors', () => {
    const reg = builtinRegistry();
    const folder = reg.describe().find((d) => d.kind === 'exporter' && d.typeId === 'folder');
    expect(folder).toMatchObject({
      displayName: 'Folder',
      builtin: true,
      producesLocalCopy: true,
      supportsTest: true,
    });
    const properties = folder!.schema.properties as Record<string, unknown>;
    expect(properties.root).toMatchObject({ type: 'string', default: defaultImportRoot(process.env), widget: 'dir' });
    expect(properties.videos_root).toMatchObject({ type: 'string', widget: 'dir' });
    expect(reg.errors).toEqual([]);
  });
});

describe('the docs of the save-time check\'s context', () => {
  const PLUGINS = fileURLToPath(new URL('../../../../docs/plugins.md', import.meta.url));
  const flat = async (): Promise<string> => (await readFile(PLUGINS, 'utf8')).replaceAll(/\s+/g, ' ');

  it('shows context?: { enabled: boolean } in the validate signature of an exporter, a transformer and a source type', async () => {
    const docs = await flat();
    const signature = 'validate?(config: z.infer<C>, settings: AppSettings, context?: { enabled: boolean }): Problems | Promise<Problems>;';
    expect(docs.split(signature)).toHaveLength(4);
  });

  it('says in the prose of each kind that the third argument is { enabled: boolean }', async () => {
    const docs = await flat();
    expect(docs).toContain('The hook\'s third argument, `context`, says whether the instance is switched on (`{ enabled: boolean }`)');
    expect(docs).toContain('a third argument `{ enabled: boolean }` says whether the instance is switched on');
    expect(docs).toContain('`context` is `{ enabled: boolean }`, whether the instance is switched on');
  });
});
