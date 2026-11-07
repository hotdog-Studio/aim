import type { DeviceInfo, Materialized, Source, SourceCapabilities, SourceFile, SourceSession } from '@aim/core/plugins';
import { NotFoundError } from '../errors.ts';
import type { UploadRegistry } from '../uploads/registry.ts';
import type { Received, UploadEntry } from '../uploads/types.ts';
import { NOT_RECEIVED } from '../uploads/upload.ts';

/** A listed upload file: its number in the manifest goes with it. */
interface UploadFile extends SourceFile {
  n: number;
}

/** The manifest number of a file this session listed: the scan copies each listed file whole, `n` included. */
function numberOf(file: SourceFile): number | undefined {
  return 'n' in file && typeof file.n === 'number' ? file.n : undefined;
}

/** A copy of each listed file, so the caller never holds the session's own. */
function* copies(files: readonly UploadFile[]): Generator<SourceFile> {
  for (const file of files) yield { ...file };
}

/** `items` as the AsyncIterable a session lists, with nothing to wait for. */
function asAsync<T>(items: Iterator<T>): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve(items.next()) }),
  };
}

/** Files the browser is not sending first, each as not received; then each received file, on the object it was given as. */
async function* materialized(
  unsent: readonly SourceFile[],
  wanted: ReadonlyMap<number, SourceFile>,
  received: AsyncIterable<Received> | undefined,
): AsyncGenerator<Materialized> {
  for (const file of unsent) yield { file, error: NOT_RECEIVED };
  if (received === undefined) return;
  for await (const r of received) {
    const file = wanted.get(r.n);
    if (file !== undefined) yield 'error' in r ? { file, error: r.error } : { file, path: r.path };
  }
}

/** An upload's card is never mounted, gated by camera folders or removed: its job ends it. */
export const UPLOAD_CAPABILITIES: SourceCapabilities = { mounts: false, camera: false, cameraFolders: false, removable: false };

/**
 * One card per sending browser while its upload runs (spec: Upload source): the registry's
 * entries. Nothing to mount, nothing to gate.
 */
export class UploadSource implements Source {
  readonly kind = 'upload';
  /** The device manager never gates an upload's card; its job is started by the upload itself. */
  readonly flow = 'upload' as const;
  readonly capabilities = UPLOAD_CAPABILITIES;
  readonly instance = 'upload';
  private readonly registry: UploadRegistry;

  constructor(registry: UploadRegistry) {
    this.registry = registry;
  }

  poll(): Promise<DeviceInfo[]> {
    return Promise.resolve(
      this.registry.entries().map((e) => ({
        id: e.volumeId,
        sourceKind: this.kind,
        sourceInstance: this.instance,
        label: e.manifest.card.name,
        model: 'Upload',
        fstype: 'upload',
      })),
    );
  }

  open(dev: DeviceInfo): Promise<UploadSession> {
    const entry = this.registry.entries().find((e) => e.volumeId === dev.id);
    if (entry === undefined) return Promise.reject(new NotFoundError(`No upload for ${dev.id}`));
    return Promise.resolve(new UploadSession(this.registry, entry));
  }
}

/**
 * An upload's files as its job reads them: the manifest is the listing, and the files arrive in
 * the work dir as the browser sends them (the registry receives them).
 */
export class UploadSession implements SourceSession {
  readonly volumeId: string;
  readonly kind = 'upload' as const;
  readonly root = undefined;
  private readonly registry: UploadRegistry;
  private readonly files: readonly UploadFile[];

  constructor(registry: UploadRegistry, entry: UploadEntry) {
    this.registry = registry;
    this.volumeId = entry.volumeId;
    this.files = entry.manifest.files
      .map(({ n, relpath, size, mtime, xxh128 }) => ({ n, relpath, size, mtime, xxh128 }))
      .toSorted((a, b) => a.n - b.n);
  }

  /** An upload is never gated: there are no camera folders to look for. */
  hasCameraFolders(): Promise<boolean> {
    return Promise.resolve(true);
  }

  /** Every manifest file, with its hash, in file-number order. */
  list(): AsyncIterable<SourceFile> {
    return asAsync(copies(this.files));
  }

  materialize(): never {
    throw new Error('An upload materializes its files in batches, as the browser sends them');
  }

  /**
   * The registry's receive mapped onto the files given; one the browser is not sending is not
   * received at once. The receive starts with this call, not at the first `next()`, and ends on
   * `signal` (the job's cancel).
   */
  materializeMany(files: SourceFile[], _workDir: string, signal = new AbortController().signal): AsyncIterable<Materialized> {
    const { jobId, send } = this.entry();
    const sending = new Set(send);
    const wanted = new Map<number, SourceFile>();
    const unsent: SourceFile[] = [];
    for (const file of files) {
      const n = numberOf(file);
      if (n !== undefined && sending.has(n)) wanted.set(n, file);
      else unsent.push(file);
    }
    const received = wanted.size > 0 ? this.registry.receive(jobId, signal) : undefined;
    return materialized(unsent, wanted, received);
  }

  /** Each accepted chunk's bytes and its file, until the returned unsubscribe is called. */
  onChunk(listener: (bytes: number, relpath: string) => void): () => void {
    return this.registry.onChunk(this.entry().jobId, listener);
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  /** The upload as the registry holds it now: bound to its job by the time the job opens the card. */
  private entry(): UploadEntry {
    const entry = this.registry.entries().find((e) => e.volumeId === this.volumeId);
    if (entry === undefined) throw new NotFoundError(`No upload for ${this.volumeId}`);
    return entry;
  }
}
