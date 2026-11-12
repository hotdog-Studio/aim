import type { Source } from '@aim/core/plugins';
import { effectiveAfterImport } from '../sources/after-import.ts';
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

describe('exportSourceOf (R668)', () => {
  it('tells nothing for a card whose source is gone or has no after-import hook', () => {
    expect(exportSourceOf(undefined, null)).toBeUndefined();
    expect(exportSourceOf(plain, { after_import: 'move' })).toBeUndefined();
  });

  it('tells a drop folder card the effective policy: the card’s rule over the instance’s setting', () => {
    expect(exportSourceOf(dropLike('keep'), null)).toEqual({ kind: 'drop', after_import: 'keep' });
    expect(exportSourceOf(dropLike('move'), null)).toEqual({ kind: 'drop', after_import: 'move' });
    expect(exportSourceOf(dropLike('move'), { after_import: 'delete' })).toEqual({ kind: 'drop', after_import: 'delete' });
    expect(exportSourceOf(dropLike('delete'), { after_import: 'keep' })).toEqual({ kind: 'drop', after_import: 'keep' });
  });

  it('tells keep while a settings repair has dropped a destination (D58): no exporter links an original away, the step takes nothing', () => {
    expect(exportSourceOf(dropLike('delete'), null, true)).toEqual({ kind: 'drop', after_import: 'keep' });
    expect(exportSourceOf(dropLike('move'), { after_import: 'delete' }, true)).toEqual({ kind: 'drop', after_import: 'keep' });
    expect(exportSourceOf(dropLike('delete'), null, false)).toEqual({ kind: 'drop', after_import: 'delete' });
    expect(exportSourceOf(plain, { after_import: 'move' }, true)).toBeUndefined();
  });
});
