import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import type { ExporterType, NotifierType } from '@aim/core/plugins';
import { PluginRegistry } from './registry.ts';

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
    expect(reg.errors).toEqual([{ file: 'sample', error: 'Duplicate plugin type id' }]);
  });
});
