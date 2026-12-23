import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { isExporterType, isTransformerType, isNotifierType, isSourceType, takesOf, resolveGroup, BusyError, CAMERA_BUSY_MESSAGE, DEFAULT_TAKES, EJECT_IN_USE_MESSAGE, EJECT_IN_USE_MESSAGE_LINUX } from './plugins.ts';

const exporter = { pluginKind: 'exporter', typeId: 'x', displayName: 'X', config: z.object({}), create() { return {}; } };

describe('takesOf', () => {
  it('is photos and videos for a type that declares nothing, and for an unknown type', () => {
    expect([takesOf(exporter), takesOf(undefined), DEFAULT_TAKES]).toEqual([['photo', 'video'], ['photo', 'video'], ['photo', 'video']]);
  });
  it('is what the type declares', () => {
    expect(takesOf({ takes: ['audio'] })).toEqual(['audio']);
  });
  it('falls back to the default for a drop-in whose takes is no list', () => {
    expect(takesOf({ takes: 'audio' as unknown as [] })).toEqual(['photo', 'video']);
  });
  it('calls a takes function with the instance config', () => {
    const type = { takes: (config: { photos: boolean }) => (config.photos ? ['photo', 'video'] : ['video']) };
    expect([takesOf(type, { photos: false }), takesOf(type, { photos: true })]).toEqual([['video'], ['photo', 'video']]);
  });
  it('takes the default for a takes function when there is no parsed config, or when it answers no list or throws', () => {
    const answers = (takes: unknown): unknown => takesOf({ takes }, {});
    expect([
      takesOf({ takes: () => ['audio'] }),
      answers(() => 'audio'),
      answers(() => {
        throw new Error('boom');
      }),
    ]).toEqual([DEFAULT_TAKES, DEFAULT_TAKES, DEFAULT_TAKES]);
  });
});

describe('plugin type guards', () => {
  it('accepts a valid exporter type', () => {
    expect(isExporterType(exporter)).toBe(true);
  });
  it('rejects an exporter without create', () => {
    const rest: Record<string, unknown> = { ...exporter };
    delete rest.create;
    expect(isExporterType(rest)).toBe(false);
  });
  it('accepts an exporter type with a validate hook, sync or async, and refuses one whose validate is not a function', () => {
    expect(isExporterType({ ...exporter, validate: () => [] })).toBe(true);
    expect(isExporterType({ ...exporter, validate: async () => [] })).toBe(true);
    expect(isExporterType({ ...exporter, validate: 'yes' })).toBe(false);
  });
  it('accepts an exporter type with a hint, and refuses one whose hint is not a string', () => {
    expect(isExporterType({ ...exporter, hint: 'Put this last' })).toBe(true);
    expect(isExporterType({ ...exporter, hint: 42 })).toBe(false);
  });
  it('accepts an exporter type that declares keepsBytes, and refuses one whose keepsBytes is not a boolean', () => {
    expect(isExporterType({ ...exporter, keepsBytes: true })).toBe(true);
    expect(isExporterType({ ...exporter, keepsBytes: false })).toBe(true);
    expect(isExporterType({ ...exporter, keepsBytes: 'yes' })).toBe(false);
  });
  it('accepts an exporter type that declares placesSidecar as a function, and refuses any other value', () => {
    expect(isExporterType({ ...exporter, placesSidecar: () => true })).toBe(true);
    expect(isExporterType({ ...exporter, placesSidecar: true })).toBe(false);
  });
  it('accepts an exporter type that declares placeSidecarBeside as a function, and refuses any other value', () => {
    expect(isExporterType({ ...exporter, placeSidecarBeside: async () => ({ location: '/x' }) })).toBe(true);
    expect(isExporterType({ ...exporter, placeSidecarBeside: true })).toBe(false);
  });
  it('checks pluginKind per guard', () => {
    expect(isTransformerType(exporter)).toBe(false);
    expect(isNotifierType({ ...exporter, pluginKind: 'notifier' })).toBe(true);
    expect(isTransformerType({ ...exporter, pluginKind: 'transformer' })).toBe(true);
  });
  it('accepts a transformer type with a validate hook, sync or async, and refuses one whose validate is not a function', () => {
    const transformer = { ...exporter, pluginKind: 'transformer' };
    expect(isTransformerType({ ...transformer, validate: () => [] })).toBe(true);
    expect(isTransformerType({ ...transformer, validate: async () => [] })).toBe(true);
    expect(isTransformerType({ ...transformer, validate: 'yes' })).toBe(false);
  });
  it('accepts a transformer type whose groups is true or valid defaults, and refuses any other value', () => {
    const transformer = { ...exporter, pluginKind: 'transformer' };
    expect(isTransformerType({ ...transformer, groups: true })).toBe(true);
    expect(isTransformerType({ ...transformer, groups: { by: 'sequence', min_files: 24 } })).toBe(true);
    expect(isTransformerType({ ...transformer, groups: {} })).toBe(true);
    for (const groups of [false, 'yes', 1, null, { by: 'burst' }, { max_gap_s: 0 }, { min_files: 1 }]) {
      expect(isTransformerType({ ...transformer, groups })).toBe(false);
    }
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
  it('says, for an eject another program held up, the Windows sentence on Windows and a neutral one on Linux', () => {
    expect(EJECT_IN_USE_MESSAGE).toBe('Windows could not eject this card: another program is using it');
    expect(EJECT_IN_USE_MESSAGE_LINUX).toBe('AIM could not eject this card: another program is using it');
    expect(EJECT_IN_USE_MESSAGE_LINUX).not.toMatch(/windows/i);
  });
});

describe('isSourceType', () => {
  const capabilities = { mounts: false, camera: false, cameraFolders: false, removable: false };
  const source = { pluginKind: 'source', typeId: 'x', displayName: 'X', config: z.object({}), capabilities, create() { return {}; } };

  it('accepts a valid source type', () => {
    expect(isSourceType(source)).toBe(true);
  });
  it('refuses a source type without capabilities', () => {
    const rest: Record<string, unknown> = { ...source };
    delete rest.capabilities;
    expect(isSourceType(rest)).toBe(false);
  });
  it('refuses capabilities that are not four booleans', () => {
    expect(isSourceType({ ...source, capabilities: { ...capabilities, camera: 'yes' } })).toBe(false);
    expect(isSourceType({ ...source, capabilities: { mounts: true, camera: false } })).toBe(false);
    expect(isSourceType({ ...source, capabilities: null })).toBe(false);
  });
  it('accepts a source type with a validate hook, and refuses one whose validate is not a function', () => {
    expect(isSourceType({ ...source, validate: () => [] })).toBe(true);
    expect(isSourceType({ ...source, validate: 'yes' })).toBe(false);
  });
  it('refuses a source type without create, and is not any other kind', () => {
    const rest: Record<string, unknown> = { ...source };
    delete rest.create;
    expect(isSourceType(rest)).toBe(false);
    expect(isExporterType(source)).toBe(false);
    expect(isSourceType(exporter)).toBe(false);
  });
  it('does not throw on null, primitives or arrays', () => {
    for (const v of [null, undefined, 1, 'a', true, [], [source]]) expect(isSourceType(v)).toBe(false);
  });
});

describe('resolveGroup', () => {
  it("gives a type with groups: true the plan's values, a 2 s gap included", () => {
    expect(resolveGroup(true)).toEqual({ by: 'sequence', max_gap_s: 2, min_files: 3, same_camera: true });
  });
  it('leaves the gap automatic for a type that names none, and takes the rest from the plan', () => {
    expect(resolveGroup({ by: 'sequence', min_files: 24 })).toEqual({ by: 'sequence', min_files: 24, same_camera: true });
    expect(resolveGroup({})).toEqual({ by: 'sequence', min_files: 3, same_camera: true });
  });
  it("lets the instance's fields override the type's one by one", () => {
    expect(resolveGroup({ by: 'sequence', max_gap_s: 5, min_files: 24 }, { min_files: 10, same_camera: false })).toEqual({
      by: 'sequence',
      max_gap_s: 5,
      min_files: 10,
      same_camera: false,
    });
    expect(resolveGroup(true, { by: 'folder', max_gap_s: 9 })).toEqual({ by: 'folder', max_gap_s: 9, min_files: 3, same_camera: true });
  });
});
