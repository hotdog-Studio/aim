import type { Source, SourceCapabilities } from '@aim/core/plugins';

/** A source with none of the capabilities: read in place, never gated, never "Safe to remove". */
export const NO_CAPABILITIES: SourceCapabilities = { mounts: false, camera: false, cameraFolders: false, removable: false };

/**
 * The two sources whose cards need more than capabilities say, because the device manager runs a
 * machinery for them: a `drop` folder settles, is fingerprinted and remembers what it imported
 * (`devices-drop.ts`); an `upload` card is never gated and its job is started by the upload itself.
 * Only the worker's own sources have one.
 */
export type SourceFlow = 'drop' | 'upload';

/**
 * A source as the device manager holds it: the instance it belongs to, the name that instance shows
 * ("Studio NAS"), and what its type declares. `name` is the instance's current name (a rename
 * changes it in place); the rest never changes for the life of the source object.
 */
export interface SourceEntry {
  source: Source;
  /** The instance id (settings `sources[].id`); `DeviceInfo.sourceInstance` of its cards. */
  instance: string;
  name: string;
  capabilities: SourceCapabilities;
  flow?: SourceFlow;
  /** Starts a source with a life of its own (a drop folder's walker); called once when the entry is in use. */
  start?: () => void;
  /** Stops it; resolves once it has ended. Never rejects. */
  stop?: () => Promise<void>;
}

/** What a source of the worker's own may carry beside the `Source` members. */
interface Described extends Source {
  instance?: string;
  capabilities?: SourceCapabilities;
  flow?: SourceFlow;
  start?(): void;
  stop?(): Promise<void>;
}

/** A source as an entry: an instance named for its kind, with the capabilities and flow the source itself declares (none, for a bare one). */
export function entryOf(source: Source, over: Partial<Omit<SourceEntry, 'source'>> = {}): SourceEntry {
  const described: Described = source;
  const entry: SourceEntry = {
    source,
    instance: over.instance ?? described.instance ?? source.kind,
    name: over.name ?? source.kind,
    capabilities: over.capabilities ?? described.capabilities ?? NO_CAPABILITIES,
  };
  const flow = over.flow ?? described.flow;
  if (flow !== undefined) entry.flow = flow;
  if (typeof described.start === 'function') entry.start = () => described.start?.();
  if (typeof described.stop === 'function') entry.stop = () => described.stop?.() ?? Promise.resolve();
  return entry;
}

export function isEntry(x: Source | SourceEntry): x is SourceEntry {
  return 'source' in x && typeof x.source === 'object';
}

/** Sources and entries, as a test or `WorkerOptions.sources` gives them. */
export type SourceList = ReadonlyArray<Source | SourceEntry>;
