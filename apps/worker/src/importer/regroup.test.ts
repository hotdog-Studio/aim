import type { MediaFile } from '@aim/core/plugins';
import { TransformInstanceSchema } from '@aim/core/settings';
import type { TransformInstance } from '@aim/core/settings';
import type { PluginRegistry } from '../plugins/registry.ts';
import { retriedGroupWarnings } from './regroup.ts';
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

/** A retried row: `members` is set on the first file of a merge that settled that many members (O10). */
function retried(relpath: string, members?: number, kind: MediaFile['kind'] = 'photo'): PendingFile & { media: MediaFile } {
  const media: MediaFile = { path: `/card/${relpath}`, relpath, size: 1, mtime: 0, kind, fileRowId: 1 };
  const retry = { instances: ['nas'], landed: [], ...(members === undefined ? {} : { originalOnly: true, members }) };
  return { media, retry } as unknown as PendingFile & { media: MediaFile };
}

describe('retriedGroupWarnings (O10)', () => {
  it('names the group a retried first file carried: the first file and its members, the originals exported', () => {
    expect(retriedGroupWarnings(registry, [instance()], [retried('DCIM/A.JPG', 2), retried('DCIM/B.JPG'), retried('DCIM/C.JPG')])).toEqual([
      'Transform "Merge" (merge): retry of a merged group of 3 — the merge is not re-made; the 3 originals are exported',
    ]);
  });

  it('counts the members missing from the card: the line names the plan’s group, with only the first file left', () => {
    expect(retriedGroupWarnings(registry, [instance()], [retried('DCIM/A.JPG', 3)])).toEqual([
      'Transform "Merge" (merge): retry of a merged group of 4 — the merge is not re-made; the 4 originals are exported',
    ]);
  });

  it('counts the other groups once: one line per instance, with the first group’s size', () => {
    const files = [retried('ONE/A.JPG', 3), retried('TWO/A.JPG', 4), retried('THREE/A.JPG', 2)];
    expect(retriedGroupWarnings(registry, [instance()], files)).toEqual([
      'Transform "Merge" (merge): retry of a merged group of 4 — the merge is not re-made; the 4 originals are exported (2 more groups the same)',
    ]);
    expect(retriedGroupWarnings(registry, [instance()], [retried('ONE/A.JPG', 3), retried('TWO/A.JPG', 4)])).toEqual([
      'Transform "Merge" (merge): retry of a merged group of 4 — the merge is not re-made; the 4 originals are exported (1 more group the same)',
    ]);
  });

  it('names an instance for each first file it applies to, and says nothing for the instances that do not apply', () => {
    const photos = instance({ id: 'photos', name: 'Photos', apply_to: { kinds: ['photo'] } });
    const clips = instance({ id: 'clips', name: 'Clips', apply_to: { kinds: ['video'] } });
    expect(retriedGroupWarnings(registry, [photos, clips], [retried('DCIM/A.JPG', 1)])).toEqual([
      'Transform "Photos" (photos): retry of a merged group of 2 — the merge is not re-made; the 2 originals are exported',
    ]);
  });

  it('is silent for a retry with no merged first file, a members-free first file, and for a single-file or disabled instance', () => {
    expect(retriedGroupWarnings(registry, [instance()], [retried('ONE/A.JPG'), retried('ONE/B.JPG')])).toEqual([]);
    // A first file whose members a later retry settled has none left to report.
    expect(retriedGroupWarnings(registry, [instance()], [retried('ONE/A.JPG', 0)])).toEqual([]);
    const alone = [retried('ONE/A.JPG', 2)];
    expect(retriedGroupWarnings(registry, [instance({ type: 'single' }), instance({ enabled: false })], alone)).toEqual([]);
  });
});
