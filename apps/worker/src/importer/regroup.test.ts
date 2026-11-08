import type { MediaFile } from '@aim/core/plugins';
import { TransformInstanceSchema } from '@aim/core/settings';
import type { TransformInstance } from '@aim/core/settings';
import type { PluginRegistry } from '../plugins/registry.ts';
import { shrunkGroupWarnings } from './regroup.ts';
import type { PendingFile } from './state.ts';

/** A registry that knows one grouped type (by folder, two files at least) and one single-file type. */
const registry = {
  transformers: new Map([
    ['merger', { groups: { by: 'folder', min_files: 2 } }],
    ['single', {}],
  ]),
} as unknown as PluginRegistry;

const instance = (patch: Record<string, unknown> = {}): TransformInstance =>
  TransformInstanceSchema.parse({ id: 'merge', type: 'merger', name: 'Merge', ...patch });

/** A retried row: `merged` is the members its original job merged into it. */
function retried(relpath: string, merged?: number): PendingFile & { media: MediaFile } {
  const media: MediaFile = { path: `/card/${relpath}`, relpath, size: 1, mtime: 0, kind: 'photo', fileRowId: 1 };
  return { media, retry: { instances: ['nas'], landed: [], ...(merged === undefined ? {} : { merged }) } } as unknown as PendingFile & { media: MediaFile };
}

describe('shrunkGroupWarnings (R581)', () => {
  it('names a retried first file that comes alone, with the counts', () => {
    expect(shrunkGroupWarnings(registry, [instance()], [retried('DCIM/A.JPG', 2)])).toEqual([
      'Transform "Merge" (merge): retry over 1 of 3 members — the merge is not re-made; the original is exported',
    ]);
  });

  it('says the merge is re-made when a smaller group forms, and counts the other groups once', () => {
    const files = [retried('ONE/A.JPG', 3), retried('ONE/B.JPG'), retried('TWO/A.JPG', 4), retried('THREE/A.JPG', 2)];
    expect(shrunkGroupWarnings(registry, [instance()], files)).toEqual([
      'Transform "Merge" (merge): retry over 2 of 4 members — the merge is re-made over the members present (2 more groups the same)',
    ]);
  });

  it('is silent when the group is whole again, for a file that was never merged, and for a single-file or disabled instance', () => {
    const whole = [retried('ONE/A.JPG', 1), retried('ONE/B.JPG')];
    expect(shrunkGroupWarnings(registry, [instance()], whole)).toEqual([]);
    expect(shrunkGroupWarnings(registry, [instance()], [retried('ONE/A.JPG')])).toEqual([]);
    const alone = [retried('ONE/A.JPG', 2)];
    expect(shrunkGroupWarnings(registry, [instance({ type: 'single' }), instance({ enabled: false })], alone)).toEqual([]);
  });
});
