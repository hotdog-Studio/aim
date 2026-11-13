import type { Source } from '@aim/core/plugins';
import { declared } from '../../test/helpers/entries.ts';
import { effectiveAfterImport, ignoredAfterImport } from '../sources/after-import.ts';
import type { AfterImportHook } from '../sources/after-import.ts';
import { exportSourceOf } from './export.ts';

const plain: Source = { kind: 'fake', poll: async () => [], open: async () => Promise.reject(new Error('not opened')) };

/** A source with the drop folder's hook: its instance setting is `instance`, the card's rule wins over it. */
const dropLike = (instance: 'keep' | 'move' | 'delete'): Source & AfterImportHook => ({
  ...plain,
  kind: 'drop',
  afterImportFor: (rules) => effectiveAfterImport(instance, rules?.after_import),
  afterImport: async () => Promise.reject(new Error('not run')),
});

/** The same hooks on a drop-in's source: its entry has no `flow` (the worker removes a drop-in's, `sources/instances.ts`). */
const dropIn = (instance: 'keep' | 'move' | 'delete') => declared({ ...dropLike(instance), kind: 'weird' });

describe('exportSourceOf (R668)', () => {
  it('tells nothing for a card whose source is gone or has no after-import hook', () => {
    expect(exportSourceOf(undefined, null)).toBeUndefined();
    expect(exportSourceOf(declared(plain), { after_import: 'move' })).toBeUndefined();
  });

  it('tells a drop folder card the effective policy: the card’s rule over the instance’s setting', () => {
    expect(exportSourceOf(declared(dropLike('keep')), null)).toEqual({ kind: 'drop', after_import: 'keep' });
    expect(exportSourceOf(declared(dropLike('move')), null)).toEqual({ kind: 'drop', after_import: 'move' });
    expect(exportSourceOf(declared(dropLike('move')), { after_import: 'delete' })).toEqual({ kind: 'drop', after_import: 'delete' });
    expect(exportSourceOf(declared(dropLike('delete')), { after_import: 'keep' })).toEqual({ kind: 'drop', after_import: 'keep' });
  });

  it('tells keep while a settings repair has dropped a destination (D58): no exporter links an original away, the step takes nothing', () => {
    expect(exportSourceOf(declared(dropLike('delete')), null, true)).toEqual({ kind: 'drop', after_import: 'keep' });
    expect(exportSourceOf(declared(dropLike('move')), { after_import: 'delete' }, true)).toEqual({ kind: 'drop', after_import: 'keep' });
    expect(exportSourceOf(declared(dropLike('delete')), null, false)).toEqual({ kind: 'drop', after_import: 'delete' });
    expect(exportSourceOf(declared(plain), { after_import: 'move' }, true)).toBeUndefined();
  });

  it('tells nothing for a source that is not the built-in drop folder, whatever it carries or the stored rule says (D63)', () => {
    // A drop-in source with both hooks, an upload, and a stub that only names itself a drop: none is the drop folder type (its entry has no `flow: drop`).
    expect(exportSourceOf(dropIn('move'), { after_import: 'delete' })).toBeUndefined();
    expect(exportSourceOf(dropIn('delete'), null)).toBeUndefined();
    expect(exportSourceOf(declared(dropLike('delete'), { flow: 'upload' }), null)).toBeUndefined();
    expect(exportSourceOf({ source: dropLike('delete') }, { after_import: 'delete' })).toBeUndefined();
  });
});

describe('ignoredAfterImport (D63)', () => {
  it('names the stored move or delete of a card whose source is not the drop folder, and nothing else', () => {
    expect(ignoredAfterImport(declared(plain), { after_import: 'move' })).toBe('move');
    expect(ignoredAfterImport(declared(plain), { after_import: 'delete' })).toBe('delete');
    expect(ignoredAfterImport(dropIn('move'), { after_import: 'move' })).toBe('move');
    expect(ignoredAfterImport(declared(plain), { after_import: 'keep' })).toBeUndefined();
    expect(ignoredAfterImport(declared(plain), {})).toBeUndefined();
    expect(ignoredAfterImport(declared(plain), null)).toBeUndefined();
  });

  it('names nothing for the drop folder, whose step is its own', () => {
    expect(ignoredAfterImport(declared(dropLike('keep')), { after_import: 'move' })).toBeUndefined();
    expect(ignoredAfterImport(declared(dropLike('move')), { after_import: 'delete' })).toBeUndefined();
  });
});
