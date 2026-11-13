import type { Source } from '@aim/core/plugins';
import { entryOf } from '../../src/sources/entries.ts';
import type { SourceEntry } from '../../src/sources/entries.ts';

const NONE = { mounts: false, camera: false, cameraFolders: false, removable: false };

/** What each of the worker's own source kinds declares, for the inline test sources that name a kind and nothing else. */
const BY_KIND: Record<string, Partial<Omit<SourceEntry, 'source'>>> = {
  block: { capabilities: { mounts: true, camera: false, cameraFolders: true, removable: true } },
  ptp: { capabilities: { mounts: false, camera: true, cameraFolders: true, removable: true } },
  ptpip: { capabilities: { mounts: false, camera: true, cameraFolders: true, removable: true } },
  wpd: { capabilities: { mounts: false, camera: true, cameraFolders: true, removable: true } },
  fake: { capabilities: { mounts: false, camera: false, cameraFolders: true, removable: true } },
  drop: { capabilities: NONE, flow: 'drop' },
  upload: { capabilities: NONE, flow: 'upload' },
};

/** A test source as an entry: named for its kind, with the capabilities and flow that kind declares (`over` wins). */
export function declared(source: Source, over: Partial<Omit<SourceEntry, 'source'>> = {}): SourceEntry {
  return entryOf(source, { ...BY_KIND[source.kind], ...over });
}
