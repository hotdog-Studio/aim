import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { isExporterType, isTransformerType, isNotifierType, BusyError, CAMERA_BUSY_MESSAGE } from './plugins.ts';

const exporter = { pluginKind: 'exporter', typeId: 'x', displayName: 'X', config: z.object({}), create() { return {}; } };

describe('plugin type guards', () => {
  it('accepts a valid exporter type', () => {
    expect(isExporterType(exporter)).toBe(true);
  });
  it('rejects an exporter without create', () => {
    const rest: Record<string, unknown> = { ...exporter };
    delete rest.create;
    expect(isExporterType(rest)).toBe(false);
  });
  it('checks pluginKind per guard', () => {
    expect(isTransformerType(exporter)).toBe(false);
    expect(isNotifierType({ ...exporter, pluginKind: 'notifier' })).toBe(true);
    expect(isTransformerType({ ...exporter, pluginKind: 'transformer' })).toBe(true);
  });
  it('does not throw on null, primitives or arrays', () => {
    for (const v of [null, undefined, 1, 'a', true, [], [exporter]]) {
      expect(isExporterType(v)).toBe(false);
      expect(isNotifierType(v)).toBe(false);
      expect(isTransformerType(v)).toBe(false);
    }
    expect(isExporterType({ ...exporter, config: null })).toBe(false);
  });
  it('BusyError is named', () => {
    const e = new BusyError('busy');
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe('BusyError');
  });
  it('BusyError says what the dashboard shows for a busy camera by default', () => {
    expect(new BusyError().message).toBe(CAMERA_BUSY_MESSAGE);
    expect(CAMERA_BUSY_MESSAGE).toBe('Camera busy or locked');
  });
});
