import { constants } from 'node:fs';
import { copyFile, link, mkdir, rm, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import type { DeviceInfo, Materialized, Source, SourceCapabilities, SourceFile, SourceSession } from '@aim/core/plugins';
import { NotFoundError, messageOf } from '../errors.ts';
import { sidecarSources } from '../exporters/sidecar-paths.ts';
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

/** The file operations `placeBesideClip` uses, so a test can make one fail as a file system without hard links does. */
export interface PlaceFs {
  link(from: string, to: string): Promise<void>;
  copyFile(from: string, to: string, mode: number): Promise<void>;
  stat(file: string): Promise<{ size: number; atime: Date; mtime: Date }>;
  utimes(file: string, atime: Date, mtime: Date): Promise<void>;
  rm(file: string): Promise<void>;
}

const realFs: PlaceFs = { link, copyFile, stat, utimes, rm: (file) => rm(file) };

/** What a file system without hard links answers `link` with: the sidecar is then copied instead. */
const NO_LINKS = new Set(['EPERM', 'ENOTSUP', 'EXDEV', 'ENOSYS']);

const codeOf = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;

/** Whether something is at `dest` now: free (nothing), taken, or unknown (the file system would not say). */
async function nameState(fs: PlaceFs, dest: string): Promise<'free' | 'taken' | 'unknown'> {
  try {
    await fs.stat(dest);
    return 'taken';
  } catch (e) {
    return codeOf(e) === 'ENOENT' ? 'free' : 'unknown';
  }
}

const taken = (dest: string, cause: unknown): Error => new Error(`${path.basename(dest)} is already beside the file`, { cause });

/**
 * The copy of `from` at `dest` when the file system has no hard links: exclusive, as large as the original, with its times.
 * What AIM made at `dest` and cannot vouch for (a failed or short copy, a size that cannot be read) is removed again, the
 * original left alone. A copy that is whole but whose times could not be set is in place: the answer says so.
 * Only a `dest` this call created is ever removed: a name that is there before the copy is refused as taken, and one whose
 * state cannot be read is not removed after a failed copy either (`created`, Task 165's re-review).
 */
async function copyBeside(fs: PlaceFs, from: string, dest: string): Promise<string | undefined> {
  const undo = (): Promise<void> => fs.rm(dest).catch(() => undefined);
  const before = await nameState(fs, dest);
  if (before === 'taken') throw taken(dest, undefined);
  // Free: a failed copy may have left a partial file of ours. Unknown: it may be another's, so it stays. A copy that returned
  // (exclusive) made the file, so the checks below may remove it.
  const created = before === 'free';
  try {
    await fs.copyFile(from, dest, constants.COPYFILE_EXCL);
  } catch (e) {
    if (codeOf(e) === 'EEXIST') throw taken(dest, e); // not ours: left alone
    if (created) await undo();
    throw e;
  }
  let sizes: [{ size: number; atime: Date; mtime: Date }, { size: number }];
  try {
    sizes = await Promise.all([fs.stat(from), fs.stat(dest)]);
  } catch (e) {
    await undo();
    throw new Error(`the copy of ${path.basename(dest)} could not be verified: ${messageOf(e)}`, { cause: e });
  }
  const [original, copy] = sizes;
  if (copy.size !== original.size) {
    await undo();
    throw new Error(`the copy of ${path.basename(dest)} is not whole`);
  }
  try {
    await fs.utimes(dest, original.atime, original.mtime);
    return undefined;
  } catch (e) {
    return `its times were not kept: ${messageOf(e)}`;
  }
}

/**
 * An upload lands each file under its own number (`<work>/<n>/<relpath>`, R255), so a sidecar that arrived is moved beside the
 * clip it travels with (D15): where the exporters look for it, the clip's folder plus the sidecar's path relative to the
 * clip's, as a camera download keeps the card's folders. `clip.path` is the clip's received copy. It never leaves the clip's
 * `<work>/<n>` folder (both paths are root-relative and validated) and never replaces a file: a name that is taken is
 * refused, the sidecar stays where it arrived, and it throws (R876). It throws too when the sidecar is not there.
 * The move is a hard link and the removal of the arrived name; on a file system without hard links (EPERM, ENOTSUP, EXDEV,
 * ENOSYS) it is an exclusive copy, checked for its size, and then the removal. The arrived file is removed only after the
 * sidecar is in place; when that removal fails, or the copy's times could not be set, the sidecar still is, and the answer
 * says what was left. A copy that cannot be verified is removed (it is AIM's own) and the call throws, the arrived file kept.
 */
export async function placeBesideClip(
  arrivedAt: string,
  clip: { relpath: string; path: string },
  sidecarRelpath: string,
  fs: PlaceFs = realFs,
): Promise<string | undefined> {
  // An unmoved clip: its own folder first when the sidecar is beside it, the card's layout last: the last one is exact.
  const dest = sidecarSources(clip, sidecarRelpath).at(-1)!;
  await mkdir(path.dirname(dest), { recursive: true });
  let notes: string | undefined;
  try {
    await fs.link(arrivedAt, dest); // refuses a name that is taken, which a rename would replace
  } catch (e) {
    const code = codeOf(e);
    if (code === 'EEXIST') throw taken(dest, e);
    if (code === undefined || !NO_LINKS.has(code)) throw e;
    notes = await copyBeside(fs, arrivedAt, dest);
  }
  try {
    await fs.rm(arrivedAt);
  } catch (e) {
    notes = [notes, `the copy that arrived could not be removed: ${messageOf(e)}`].filter((n) => n !== undefined).join('; ');
  }
  return notes;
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
