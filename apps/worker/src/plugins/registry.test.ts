import { z } from 'zod';
import { describe, expect, it, vi } from 'vitest';
import type { NotifyEvent } from '@aim/core/notifications';
import type { ExporterType, NotifierType, SourceType } from '@aim/core/plugins';
import { AppSettingsSchema } from '@aim/core/settings';
import { fileURLToPath } from 'node:url';
import { PluginRegistry } from './registry.ts';
import { builtinRegistry, loadDropIns, reportLoadErrors } from './load.ts';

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

  it('reports an unknown type', () => {
    const reg = new PluginRegistry();
    expect(reg.validateInstanceConfig('exporter', 'nope', {})).toBe('unknown_type');
    reg.register(sampleExporter);
    expect(reg.validateInstanceConfig('notifier', 'sample', {})).toBe('unknown_type');
  });

  it('validates an instance config against the type schema', () => {
    const reg = new PluginRegistry();
    reg.register(sampleExporter);
    expect(reg.exporters.get('sample')).toBe(sampleExporter);
    expect(reg.validateInstanceConfig('exporter', 'sample', { path: '/import/a' })).toEqual([]);
    const errors = reg.validateInstanceConfig('exporter', 'sample', { path: '', depth: 1.5 });
    expect(errors).not.toBe('unknown_type');
    expect((errors as Array<{ path: string }>).map((e) => e.path).sort()).toEqual([
      'depth',
      'path',
    ]);
    for (const e of errors as Array<{ message: string }>) expect(e.message).toBeTruthy();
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

  it('refuses a second source type with the same id and validates a source config', () => {
    const reg = new PluginRegistry();
    reg.register(sampleSource, true);
    reg.register(sampleSource, false, 'second.mjs');
    expect(reg.errors).toEqual([{ file: 'second.mjs', error: 'Duplicate plugin type id "sample"' }]);
    expect(reg.isBuiltin(sampleSource)).toBe(true);
    expect(reg.validateInstanceConfig('source', 'sample', { dir: '/a' })).toEqual([]);
    expect(reg.validateInstanceConfig('source', 'sample', { dir: '' })).toEqual([expect.objectContaining({ path: 'dir' })]);
    expect(reg.validateInstanceConfig('source', 'gone', {})).toBe('unknown_type');
  });

  it('asks a source type to validate a config that passed its schema, with the settings being saved (R491)', () => {
    const reg = new PluginRegistry();
    const validate = vi.fn((config: { dir: string }) => [{ path: 'dir', message: `no ${config.dir}` }]);
    reg.register({ ...sampleSource, validate });
    const settings = AppSettingsSchema.parse({});
    expect(reg.validateInstanceConfig('source', 'sample', { dir: '/a' }, settings)).toEqual([{ path: 'dir', message: 'no /a' }]);
    expect(validate).toHaveBeenCalledWith({ dir: '/a' }, settings);
  });

  it('does not ask a source type to validate a config its schema refused, or without settings', () => {
    const reg = new PluginRegistry();
    const validate = vi.fn(() => [{ path: 'dir', message: 'never' }]);
    reg.register({ ...sampleSource, validate });
    expect(reg.validateInstanceConfig('source', 'sample', { dir: '' }, AppSettingsSchema.parse({}))).toEqual([expect.objectContaining({ path: 'dir', message: expect.not.stringMatching(/never/) })]);
    expect(reg.validateInstanceConfig('source', 'sample', { dir: '/a' })).toEqual([]);
    expect(validate).not.toHaveBeenCalled();
  });

  it('reports a source type whose validate throws as a config problem instead of throwing', () => {
    const reg = new PluginRegistry();
    reg.register({ ...sampleSource, validate: () => { throw new Error('boom'); } });
    expect(reg.validateInstanceConfig('source', 'sample', { dir: '/a' }, AppSettingsSchema.parse({}))).toEqual([{ path: '', message: 'Could not be checked: boom' }]);
  });

  it('reports a source type whose validate answers badly as a config problem, never a malformed list', () => {
    const answers: unknown[] = ['no problems', { path: 'dir', message: 'x' }, [{ message: 1 }], [{ path: 'dir' }], [null], [{ path: 'dir', message: 'ok' }, 'text']];
    const bad = [{ path: '', message: 'Could not be checked: validate answered badly' }];
    for (const answer of answers) {
      const reg = new PluginRegistry();
      reg.register({ ...sampleSource, validate: (() => answer) as never });
      expect(reg.validateInstanceConfig('source', 'sample', { dir: '/a' }, AppSettingsSchema.parse({}))).toEqual(bad);
    }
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
    expect([...reg.transformers.keys()]).toEqual(['flaky-transform', 'proxy-transform']);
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
  it('registers the card reader, the camera, the drop folder and an rclone remote as built-in sources with their capabilities', () => {
    const reg = builtinRegistry();
    const sources = reg.describe().filter((d) => d.kind === 'source');
    expect(sources.map((d) => [d.typeId, d.builtin, d.capabilities])).toEqual([
      ['block', true, { mounts: true, camera: false, cameraFolders: true, removable: true }],
      ['ptp', true, { mounts: false, camera: true, cameraFolders: true, removable: true }],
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
    expect(properties.root).toMatchObject({ type: 'string', default: '/import', widget: 'dir' });
    expect(properties.videos_root).toMatchObject({ type: 'string', widget: 'dir' });
    expect(reg.errors).toEqual([]);
  });
});
