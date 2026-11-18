import type { Dirent, Stats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { DROP_ROOT_VOLUME_ID, DROP_VOLUME_PREFIX, dropVolumeId, parseRevision, revisionOf } from '@aim/core/drop';
import type { AfterImport, DropFingerprint, DropState } from '@aim/core/drop';
import type { JobStatus } from '@aim/core/events';
import type { DeviceInfo, Source, SourceCapabilities, SourceFile } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';
import { trueWithin } from '../timing.ts';
import { DEFAULT_DONE_DIR, effectiveAfterImport, entriesToHandle, keptRows, runAfterImport, sidecarsOfClips } from './after-import.ts';
import type { AfterImportEntry, AfterImportHook, AfterImportOutcome, AfterImportRow } from './after-import.ts';
import { DirSession } from './dir-session.ts';
import type { ManagerHooks } from './hooks.ts';
import { compareCodeUnits, errorText, walkDir } from './walk.ts';
import { cannotWriteText, canWrite, isWriteTestFile } from './write-test.ts';
import type { WriteCheck } from './write-test.ts';

/** The walker's own interval when the caller names none. */
const DEFAULT_TICK_MS = 2_000;
/** A walk's log line names at most this many unreadable entries. */
const UNREADABLE_NAMED = 5;
/**
 * A walk lists or stats at most this many entries at once, so a large folder settling leaves the
 * threadpool to the importer's reads and copies.
 */
const WALK_LANES = 16;
/**
 * The drop folder's listing may fail this many ticks in a row (a share's transient EIO) before
 * its cards go; until then they stay as their last walks left them (R349).
 */
const FAILED_LISTINGS_KEPT = 3;
/**
 * The marker file: a card folder holding it at its top level is complete, said by whatever put the
 * files there (a sync script, a tool), and is settled on the tick that sees it. Hidden, so it is
 * never a card and never a file of a job; AIM never removes it by itself: it goes only with a card
 * folder the after-import step emptied (R700).
 */
export const DROP_READY_MARKER = '.aim-ready';
/** How long `stop()` waits for a walk in flight (a hung network share) before it resolves anyway (R353). */
const WALK_STOP_CAP_MS = 10_000;

/**
 * `maxDepth` as `walkDir` takes it (`1` = the folder's own entries, its folders left out);
 * `onUnreadable` hears of each entry the walk could not read.
 */
export interface FingerprintOptions { maxDepth?: number; onUnreadable?(relpath: string, error: string): void }

export interface DropSourceDeps {
  /** The drop folder (`AIM_DROP_DIR`, or the instance's `dir`). */
  dir: string;
  /** The source instance's id; default `drop`. */
  instance?: string;
  /** `drop_settle_s` in ms, read on every decision. */
  settleMs(): number;
  /** `drop_rescan_s` in ms, read on every decision. */
  rescanMs(): number;
  /** The walker's own interval, read before each tick; default 2000. */
  tickMs?(): number;
  /**
   * The settle clock; default `performance.now`, monotonic, so a wall-clock jump never settles a
   * folder early or late. Only the time between two of its readings counts (R348).
   */
  now?(): number;
  /** The stat-walk; default `fingerprintDir`. Rejecting with ENOENT means the card folder is gone. */
  fingerprint?(dir: string, opts: FingerprintOptions): Promise<DropFingerprint>;
  /**
   * Continuous mode, for a folder that keeps receiving files (a camera pushing over FTP): the
   * milliseconds between two polls of each card. A file is ready once its size and mtime have held
   * for two polls, and a job lists only the ready files. Unset, a card settles by its fingerprint.
   */
  continuousMs?: number;
  /** Continuous mode's listing of a card's files, hidden ones left out; default `listFiles`. */
  files?(dir: string, opts: { maxDepth?: number }): Promise<SourceFile[]>;
  /** What `volumes.source_state` holds for a card: the fingerprint its last job imported. */
  storedState(volumeId: string): DropState | undefined;
  /** The instance's `after_import`: what a job's end does to the files it landed; default `keep`. */
  afterImport?: AfterImport;
  /** The instance's done folder name under `dir`; default `.aim-done`. */
  doneDir?: string;
  /** Whether `dir` can be written to; default `canWrite` (a file made and removed, D116). */
  canWrite?(dir: string): Promise<WriteCheck>;
  log(line: string): void;
}

/** A card the drop folder holds: a top-level folder, or the root card (the files at the top, `maxDepth` 1). */
interface Card { id: string; label: string; folder: string; maxDepth?: number }

/**
 * What listing the drop folder came to: its `cards`; `keep`, it could not be listed and the cards
 * stay as their last walks left them (R349); or `none`, it could not be listed and every card goes.
 */
type Listing = { kind: 'cards'; cards: Card[] } | { kind: 'keep' } | { kind: 'none' };

/**
 * What the walker last learnt of a card: its fingerprint, since when that has held, when it was
 * taken, and the relpaths the walk could not read (in code-unit order).
 */
interface Walked { card: Card; fp: DropFingerprint; heldSince: number; walkedAt: number; unreadable: readonly string[]; receiving?: Receiving; marked?: boolean }

/**
 * Whether `fp` is the folder as the job opened it (`jobRevision`) minus `taken`: the same count and bytes (R703), and a
 * newest mtime no newer than the job's (R721). A file that arrived raises the count, one that left without the step taking it lowers it, and
 * one rewritten in place at the same size keeps both but raises the newest mtime, so each is caught. The step does not raise the
 * newest mtime (it removes entries; the link fast path writes back the source's own mtime), so it can only fall, or at worst
 * rise by a sub-millisecond rounding: one extra job, which R721 accepts.
 */
function isOpenedMinus(fp: DropFingerprint, jobRevision: string | undefined, taken: { count: number; bytes: number }): boolean {
  const opened = jobRevision === undefined ? undefined : parseRevision(jobRevision);
  return opened !== undefined && fp.count === opened.count - taken.count && fp.bytes === opened.bytes - taken.bytes && fp.newest <= opened.newest;
}

/**
 * What continuous mode knows of a card's files: `seen`, each file's size and mtime at the last
 * poll; `ready`, those that were the same at the poll before; `settling`, the rest; `compared`,
 * whether there was a poll before (the first one can call nothing ready).
 */
interface Receiving { seen: ReadonlyMap<string, string>; ready: ReadonlyMap<string, SourceFile>; settling: number; compared: boolean }

/** A card as the poll reports it; a continuous card's `note` says what it is receiving. */
export interface DropDeviceInfo extends DeviceInfo { note?: string }

/** An entry a walk met: its path, its relpath under the walk's root ('' for the root) and its depth (the root's own entries are 1). */
interface Entry { abs: string; rel: string; depth: number }

/** An entry a walk could not read, and why. */
interface Unreadable { relpath: string; error: string }

const isMissing = (e: unknown): boolean => (e as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';

const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((s, i) => s === b[i]);

const cardsText = (n: number): string => (n === 1 ? '1 card' : `${n} cards`);

const unreadableText = (u: Unreadable): string => `${u.relpath} (${u.error})`;

/** Runs `each` over `items` in at most `lanes` lanes, each a recursive `next()` that takes the next item once its last one has ended. */
async function drain<T>(items: readonly T[], lanes: number, each: (item: T) => Promise<void>): Promise<void> {
  let at = 0;
  const next = async (): Promise<void> => {
    if (at >= items.length) return;
    const item = items[at];
    at += 1;
    await each(item);
    return next();
  };
  await Promise.all(Array.from({ length: Math.min(lanes, items.length) }, () => next()));
}

/** Lists a folder's entries into `found`, one level below it; rejects with ENOENT when the walk's own root is gone. */
async function listInto(folder: Entry, found: Entry[], opts: FingerprintOptions): Promise<void> {
  let names: string[];
  try {
    names = await readdir(folder.abs);
  } catch (e) {
    // The root gone: the card vanished since the drop folder was listed, and is no card to measure (R351).
    if (isMissing(e) && folder.depth === 0) throw e;
    // A folder below it deleted mid-walk is a change the next walk sees, not an error.
    if (!isMissing(e)) opts.onUnreadable?.(folder.rel === '' ? '.' : folder.rel, errorText(e));
    return;
  }
  for (const name of names) {
    found.push({ abs: path.join(folder.abs, name), rel: folder.rel === '' ? name : `${folder.rel}/${name}`, depth: folder.depth + 1 });
  }
}

/** Counts one entry into `fp`; a folder joins `folders` to be walked next, or is left out whole at `maxDepth`. */
async function addEntry(entry: Entry, fp: DropFingerprint, opts: FingerprintOptions, folders: Entry[]): Promise<void> {
  let st: Stats;
  try {
    st = await lstat(entry.abs);
  } catch (e) {
    // Gone since the folder was listed (a Syncthing tmp file renamed into place): nothing to count.
    if (isMissing(e)) return;
    fp.count += 1;
    opts.onUnreadable?.(entry.rel, errorText(e));
    return;
  }
  // The file the write test makes is nobody's data: the fingerprint never counts it (D116).
  if (isWriteTestFile(path.basename(entry.abs), st)) return;
  const enter = st.isDirectory();
  if (enter && opts.maxDepth !== undefined && entry.depth >= opts.maxDepth) return;
  fp.count += 1;
  if (st.isFile()) fp.bytes += st.size;
  // A folder's mtime moves when an entry in it is renamed: left out, a rename changes nothing (R345).
  if (enter) folders.push(entry);
  else fp.newest = Math.max(fp.newest, Math.round(st.mtimeMs));
}

/**
 * Counts what `folders` hold into `fp`, a level at a time: lists them, stats the entries they
 * hold, then walks the folders among those. Never more than `WALK_LANES` calls in flight.
 */
async function walkLevel(folders: readonly Entry[], fp: DropFingerprint, opts: FingerprintOptions): Promise<void> {
  if (folders.length === 0) return;
  const entries: Entry[] = [];
  await drain(folders, WALK_LANES, (folder) => listInto(folder, entries, opts));
  const deeper: Entry[] = [];
  await drain(entries, WALK_LANES, (entry) => addEntry(entry, fp, opts, deeper));
  return walkLevel(deeper, fp, opts);
}

/**
 * A folder's fingerprint by lstat alone (spec: Drop source, Settling): every entry under it at any
 * depth, files and folders, hidden ones included (an in-flight `.syncthing.*.tmp` holds it back);
 * the bytes of its files; the newest mtime of any entry that is not a folder, so a pure rename
 * anywhere under it, which moves only a folder's mtime, changes nothing (R345). A symlink is an
 * empty entry, never followed. An entry that cannot be read counts as empty and is reported to
 * `onUnreadable`; an entry gone since its folder was listed is not counted; the folder itself gone
 * rejects with ENOENT (R351). With `maxDepth` 1 only the folder's own entries count, its folders
 * left out (the drop folder's root card). At most `WALK_LANES` lstat (or readdir) calls are in
 * flight at once, however large the folder.
 */
export async function fingerprintDir(dir: string, opts: FingerprintOptions): Promise<DropFingerprint> {
  const fp = { count: 0, bytes: 0, newest: 0 };
  await walkLevel([{ abs: dir, rel: '', depth: 0 }], fp, opts);
  return fp;
}

/** The files of a card, hidden ones (an in-flight `.pureftpd-upload.*`) left out; `maxDepth` as `walkDir` takes it. */
export async function listFiles(dir: string, opts: { maxDepth?: number }): Promise<SourceFile[]> {
  const files: SourceFile[] = [];
  for await (const f of walkDir(dir, { skipHidden: true, maxDepth: opts.maxDepth })) files.push(f);
  return files;
}

/** Whether the card's folder holds the marker file at its top level: a regular file, not a folder or a link; unreadable counts as absent. */
async function hasMarker(folder: string): Promise<boolean> {
  try {
    return (await lstat(path.join(folder, DROP_READY_MARKER))).isFile();
  } catch {
    return false;
  }
}

/** What a poll saw of a file: held for two polls, it is ready. */
const stampOf = (f: SourceFile): string => `${f.size}:${f.mtime}`;

/** A file as the batch it was offered in knows it. */
const offeredKey = (f: SourceFile): string => `${f.relpath}\0${stampOf(f)}`;

/** The unreadable entries a listing holds; one of the card's folder itself gone rejects with ENOENT, as a fingerprint walk does (R351). */
function unreadableIn(files: readonly SourceFile[]): Unreadable[] {
  const found = files.filter((f) => f.readError !== undefined);
  if (found.some((f) => f.relpath === '.' && f.readError === 'ENOENT')) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  // A folder below deleted mid-listing is a change the next poll sees, not an error.
  return found.filter((f) => f.readError !== 'ENOENT').map((f) => ({ relpath: f.relpath, error: f.readError! }));
}

/** The files `last` saw unchanged since are ready; the others are settling. */
function receivingOf(files: readonly SourceFile[], last: Receiving | undefined): Receiving {
  const seen = new Map<string, string>();
  const ready = new Map<string, SourceFile>();
  let settling = 0;
  for (const f of files) {
    if (f.readError !== undefined) continue;
    seen.set(f.relpath, stampOf(f));
    if (last?.seen.get(f.relpath) === stampOf(f)) ready.set(f.relpath, f);
    else settling += 1;
  }
  return { seen, ready, settling, compared: last !== undefined };
}

/** The ready files as a fingerprint: their number, bytes and newest mtime. */
function fingerprintOf(ready: ReadonlyMap<string, SourceFile>): DropFingerprint {
  const fp = { count: ready.size, bytes: 0, newest: 0 };
  for (const f of ready.values()) {
    fp.bytes += f.size;
    fp.newest = Math.max(fp.newest, f.mtime);
  }
  return fp;
}

/** `unreadable` named in a log line, at most `UNREADABLE_NAMED` of them. */
function named(unreadable: readonly string[]): string {
  const more = unreadable.length - UNREADABLE_NAMED;
  const shown = unreadable.slice(0, UNREADABLE_NAMED).join(', ');
  return more > 0 ? `${shown} and ${more} more` : shown;
}

/** Read in place and never gated by DCIM: nothing to mount, nothing to remove, "Imported" once done. */
export const DROP_CAPABILITIES: SourceCapabilities = { mounts: false, camera: false, cameraFolders: false, removable: false };

/**
 * The drop folder (spec: Sources, Drop source): each non-hidden top-level folder is a card
 * `drop-<folder>`, and the files at the top are the card `drop-` while one of them is not hidden
 * (R287). A walker on its own timer stat-walks the cards, one after another: a settling one on
 * every tick, a settled one every `rescanMs` (R289); it lists the top level on every tick, so a
 * deleted folder is gone at the next one (R286), while a listing that fails keeps the cards for up
 * to `FAILED_LISTINGS_KEPT` ticks (R349). `poll()` answers from the last walk at once, never
 * waiting for a walk.
 */
export class DropSource implements Source, ManagerHooks, AfterImportHook {
  readonly kind = 'drop';
  /** The device manager gives a drop folder's cards the folder treatment (settling, fingerprints, `devices-drop.ts`). */
  readonly flow = 'drop' as const;
  readonly capabilities = DROP_CAPABILITIES;
  readonly instance: string;
  private readonly deps: DropSourceDeps;
  private readonly now: () => number;
  private readonly fingerprint: (dir: string, opts: FingerprintOptions) => Promise<DropFingerprint>;
  /** Volume id → the card's last walk, for the cards the last tick listed. */
  private readonly walked = new Map<string, Walked>();
  /**
   * Card id → how often the after-import step has refreshed the card's record (R729). A tick's walk stores
   * its result only when this still reads as it did when the walk began: a walk that began before the step
   * moved files would otherwise end after the step's record and replace it with a mid-move fingerprint.
   */
  private readonly generation = new Map<string, number>();
  private walking: Promise<void> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The ticks in a row whose listing of the drop folder failed; the first of a streak is logged. */
  private failedListings = 0;
  /** Why the last write test of the drop folder failed; undefined while it passed (or was not made). */
  private unwritable: string | undefined;
  /** When the scan-time write test last ran (the settle clock); the next waits for `rescanMs`, whatever the ticks do (R1251). */
  private testedAt: number | undefined;
  /** Continuous mode: card id → the files (`offeredKey`) a job opened the card with, so the poll counts only the others as ready for the next batch. */
  private readonly offered = new Map<string, ReadonlySet<string>>();
  /** Continuous mode: the cards whose ready files changed without a file no job has had, so the poll kept their revision (R543); one line is logged per such change. */
  private readonly heldBack = new Set<string>();

  constructor(deps: DropSourceDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => performance.now());
    this.fingerprint = deps.fingerprint ?? fingerprintDir;
    this.instance = deps.instance ?? this.kind;
  }

  /**
   * From the last walk, at once: one device per card, `revision` its fingerprint text and `size`
   * its bytes, `settling` while it is not settled; [] before the first walk, while the drop folder
   * is missing, and once it has failed to list for more than `FAILED_LISTINGS_KEPT` ticks.
   */
  poll(): Promise<DeviceInfo[]> {
    const walked = [...this.walked.values()].sort((a, b) => compareCodeUnits(a.card.id, b.card.id));
    return Promise.resolve(walked.map((w) => this.infoOf(w)));
  }

  /**
   * The card's folder, read in place; the root card's session lists only the files at the top. A
   * continuous card's session lists only the files that are ready, and only while their size and
   * mtime still read as they did at the last poll, so a file being written is never imported.
   */
  open(dev: DeviceInfo): Promise<DirSession> {
    const root = dev.id === DROP_ROOT_VOLUME_ID;
    const folder = root ? this.deps.dir : path.join(this.deps.dir, dev.id.slice(DROP_VOLUME_PREFIX.length));
    const ready = this.deps.continuousMs === undefined ? undefined : this.readyOnly(dev.id);
    // The marker is no file of the job, wherever the card's top level is.
    const include = (file: SourceFile): boolean => file.relpath !== DROP_READY_MARKER && (ready === undefined || ready(file));
    return Promise.resolve(new DirSession(dev.id, folder, () => Promise.resolve(), { kind: 'drop', maxDepth: root ? 1 : undefined, include }));
  }

  /**
   * A card's job ended (the manager tells every source). One that did not succeed leaves the files it
   * was opened with as ready for the next batch, as they are still to import (376); the note then
   * counts them again.
   */
  jobEnded(info: DeviceInfo, status: JobStatus): void {
    if (status !== 'success') this.offered.delete(info.id);
  }

  /**
   * The policy for a card: its rule's `after_import` over this instance's setting (`keep` when neither
   * says). The device manager asks it at a job's end, and the link fast path reads it too (Task 138).
   */
  afterImportFor(rules: { after_import?: AfterImport } | null | undefined): AfterImport {
    return effectiveAfterImport(this.deps.afterImport, rules?.after_import);
  }

  /** Whether the drop folder can be written to: a card's `move` or `delete` rule is refused while it cannot. */
  async isWritable(): Promise<boolean> {
    return (await (this.deps.canWrite ?? canWrite)(this.deps.dir)).ok;
  }

  /**
   * Tests that the drop folder can be written to, and keeps what it found: one log line when it cannot (with the reason, and again only
   * when the reason changes) and one when it can again. Called only for a step that moves or deletes: a source that only reads is never tested.
   */
  private async testWrite(): Promise<WriteCheck> {
    const check = await (this.deps.canWrite ?? canWrite)(this.deps.dir);
    const before = this.unwritable;
    this.unwritable = check.ok ? undefined : check.reason;
    if (!check.ok && before !== check.reason) {
      this.deps.log(`drop: ${cannotWriteText(this.deps.dir, check.reason)}; nothing is moved or deleted there until it can be written to`);
    } else if (check.ok && before !== undefined) {
      this.deps.log(`drop: ${this.deps.dir} can be written to again`);
    }
    return check;
  }

  /** The card's folder under the drop folder: the drop folder itself for the root card. */
  private cardFolder(info: DeviceInfo): string {
    return info.id === DROP_ROOT_VOLUME_ID ? this.deps.dir : path.join(this.deps.dir, info.id.slice(DROP_VOLUME_PREFIX.length));
  }

  /**
   * The files in the card's folder that pair with `clips` as sidecars (`AfterImportHook.groupSidecars`, R883). The root card is the files at the
   * top of the drop folder only; a card is its folder, all the way down.
   */
  async groupSidecars(info: DeviceInfo, clips: readonly string[]): Promise<AfterImportEntry[]> {
    return await sidecarsOfClips(this.cardFolder(info), info.id !== DROP_ROOT_VOLUME_ID, clips);
  }

  /** The path of the card's file `relpath` in the drop folder (`AfterImportHook.fileOf`, D52: the step copies an owed sidecar from it). */
  fileOf(info: DeviceInfo, relpath: string): string {
    return path.join(this.cardFolder(info), ...relpath.split('/'));
  }

  /**
   * The after-import step for a card whose job `rows` say what landed: moves or deletes those files
   * under the card's folder and the emptied folders with them, then walks what is left. The outcome's
   * `revision`, the fingerprint of what is left, is set only when nothing arrived meanwhile: the folder
   * now holds exactly what the job opened (`jobRevision`) minus what the step took, files already gone
   * included (R703), and no file is newer than the job saw (R721). Otherwise the job's own revision stands, so the next walk sees the change and a new
   * job imports the newcomer; with no `jobRevision` (R312) nothing may be stored. A card folder removed
   * leaves the dashboard at the next poll. Never rejects.
   */
  async afterImport(info: DeviceInfo, rows: readonly AfterImportRow[], policy: Exclude<AfterImport, 'keep'>, jobRevision?: string): Promise<AfterImportOutcome> {
    const root = info.id === DROP_ROOT_VOLUME_ID;
    // A folder that cannot be written to now takes nothing: the files stay where they are and the job says why (D116).
    const check = await this.testWrite();
    if (!check.ok) return this.refusedStep(rows, policy, check.reason);
    // A walk that began before the step must not store its result either way; `walkedAfter` bumps again when it refreshes the record, but a card
    // the step removed (or one it cannot walk) has no record to refresh, and a late walk would bring it back.
    this.bumpGeneration(info.id);
    const outcome = await runAfterImport({
      dropDir: this.deps.dir,
      doneDir: this.deps.doneDir ?? DEFAULT_DONE_DIR,
      card: root ? '' : info.id.slice(DROP_VOLUME_PREFIX.length),
      policy,
      entries: entriesToHandle(rows, policy),
      kept: keptRows(rows, policy),
      // A card that keeps receiving files keeps its folder, as the camera's FTP login points into it.
      removeCardFolder: !root && this.deps.continuousMs === undefined,
    });
    if (outcome.handled === 0) return outcome;
    return { ...outcome, revision: await this.walkedAfter(info.id, outcome, jobRevision) };
  }

  /** What the step reports when the folder failed its write test: nothing handled, every file it would have taken stays. */
  private refusedStep(rows: readonly AfterImportRow[], policy: Exclude<AfterImport, 'keep'>, reason: string): AfterImportOutcome {
    const stays = entriesToHandle(rows, policy).length;
    const why = cannotWriteText(this.deps.dir, reason);
    const filesStay = stays === 1 ? '1 file stays' : `${stays} files stay`;
    return {
      handled: 0, stayed: stays, error: why, kept: keptRows(rows, policy), done: [], split: [], cardRemoved: false,
      taken: { count: 0, bytes: 0 }, takenFiles: { count: 0, bytes: 0 }, gone: 0,
      summary: `After import: ${why}; ${filesStay}`,
    };
  }

  /**
   * The walker's record of the card made to match the folder once the step has changed it, and the
   * revision to store when nothing arrived (see `afterImport`); undefined when the card is gone.
   */
  private async walkedAfter(id: string, outcome: AfterImportOutcome, jobRevision: string | undefined): Promise<string | undefined> {
    const last = this.walked.get(id);
    if (last === undefined) return undefined;
    if (outcome.cardRemoved) {
      this.forget(id);
      return undefined;
    }
    try {
      const continuous = last.receiving !== undefined;
      const next = continuous ? this.pollAfter(last, new Set(outcome.done)) : await this.walkFolder(last.card, last);
      this.bumpGeneration(id); // a tick's walk still in flight began before this record and must not replace it
      this.walked.set(id, next);
      // A continuous card's fingerprint counts its ready files only, so only the files taken count against it.
      const taken = continuous ? outcome.takenFiles : outcome.taken;
      return isOpenedMinus(next.fp, jobRevision, taken) ? revisionOf(next.fp) : undefined;
    } catch (e) {
      if (isMissing(e)) this.forget(id);
      else this.deps.log(`drop: cannot walk ${last.card.folder} after the import: ${messageOf(e)}`);
      return undefined;
    }
  }

  /** A continuous card's last poll without the files the step took away: what is ready now, and its fingerprint. */
  private pollAfter(last: Walked, taken: ReadonlySet<string>): Walked {
    const receiving = last.receiving!;
    const kept = <T>(map: ReadonlyMap<string, T>): Map<string, T> => new Map([...map].filter(([relpath]) => !taken.has(relpath)));
    const ready = kept(receiving.ready);
    return { ...last, fp: fingerprintOf(ready), receiving: { ...receiving, ready, seen: kept(receiving.seen) } };
  }

  private bumpGeneration(id: string): void {
    this.generation.set(id, (this.generation.get(id) ?? 0) + 1);
  }

  /** Forgets a card the walker no longer holds. */
  private forget(id: string): void {
    this.walked.delete(id);
    this.offered.delete(id);
    this.heldBack.delete(id);
  }

  /** The filter of a continuous card's session, which also records the files ready now as offered to a job. */
  private readyOnly(id: string): (file: SourceFile) => boolean {
    const ready = this.walked.get(id)?.receiving?.ready;
    this.offered.set(id, new Set([...(ready?.values() ?? [])].map((file) => offeredKey(file))));
    return (file) => {
      const held = this.walked.get(id)?.receiving?.ready.get(file.relpath);
      return held !== undefined && stampOf(held) === stampOf(file);
    };
  }

  /**
   * Walks at once, then every `tickMs`, read before each tick so a new interval applies from the
   * next one (R354); called again, starts over. The timer never keeps the process alive.
   */
  start(): void {
    clearTimeout(this.timer);
    this.walkNow().catch(() => undefined);
    this.schedule();
  }

  /** Sets the next tick `tickMs` from now; each tick sets the one after it. */
  private schedule(): void {
    this.timer = setTimeout(() => {
      this.walkNow().catch(() => undefined);
      this.schedule();
    }, this.deps.tickMs?.() ?? DEFAULT_TICK_MS);
    this.timer.unref();
  }

  /**
   * Stops the timer; resolves once a walk in flight has ended, so the shutdown closes the database
   * only after the walk's last read of the stored fingerprints, or after `WALK_STOP_CAP_MS` when it
   * has not (a hung share), logged (R353). Never rejects.
   */
  async stop(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.walking === undefined) return;
    const ended = await trueWithin(this.walking.then(() => true), WALK_STOP_CAP_MS);
    if (!ended) this.deps.log(`drop: walk still running after ${WALK_STOP_CAP_MS / 1000} s, shutting down anyway`);
  }

  /** One walker tick now, or the one in flight: ticks never overlap. Never rejects. */
  walkNow(): Promise<void> {
    this.walking ??= this.tick().finally(() => {
      this.walking = undefined;
    });
    return this.walking;
  }

  private async tick(): Promise<void> {
    const listing = await this.listCards();
    // The drop folder could not be listed: its cards stay as their last walks left them (R349).
    if (listing.kind === 'keep') return;
    const cards = listing.kind === 'cards' ? listing.cards : [];
    const listed = new Set(cards.map((c) => c.id));
    for (const id of this.walked.keys()) {
      if (!listed.has(id)) this.forget(id);
    }
    // Before a scan of a source that moves or deletes: its folder is proven writable first, and when it is not the scan still runs (the import
    // happens) and only the step that would take files is held back (D116).
    if (this.takesFiles() && cards.some((card) => this.isDue(card)) && this.testDue()) {
      this.testedAt = this.now();
      await this.testWrite();
    }
    // One card after another, so a tick keeps no more than one walk's calls in flight.
    await drain(cards, 1, (card) => this.visit(card));
  }

  /**
   * Whether the scan-time write test is due: at most one per rescan interval, so a synced drop folder (Syncthing, a cloud client) does not see a hidden
   * file made and removed every few seconds. The save-time test and the step's own test are not limited (R1251).
   */
  private testDue(): boolean {
    return this.testedAt === undefined || this.now() - this.testedAt >= this.deps.rescanMs();
  }

  /** Whether this instance's own setting moves or deletes what a job imported (a card's rule may say so too: the step tests the folder again). */
  private takesFiles(): boolean {
    return this.deps.afterImport !== undefined && this.deps.afterImport !== 'keep';
  }

  /** Whether the card's walk is due at this tick. */
  private isDue(card: Card): boolean {
    const last = this.walked.get(card.id);
    return last === undefined || this.due(last);
  }

  /** The cards the drop folder holds now; while it cannot be listed, what `unlisted` decides. */
  private async listCards(): Promise<Listing> {
    let entries: Dirent[];
    try {
      entries = await readdir(this.deps.dir, { withFileTypes: true });
    } catch (e) {
      return this.unlisted(e);
    }
    this.failedListings = 0;
    const visible = entries.filter((e) => !e.name.startsWith('.'));
    const cards: Card[] = visible
      .filter((e) => e.isDirectory())
      .map((e) => ({ id: dropVolumeId(e.name), label: e.name, folder: path.join(this.deps.dir, e.name) }));
    if (visible.some((e) => e.isFile())) {
      cards.push({ id: DROP_ROOT_VOLUME_ID, label: path.basename(this.deps.dir), folder: this.deps.dir, maxDepth: 1 });
    }
    return { kind: 'cards', cards };
  }

  /**
   * After a failed listing of the drop folder: `keep` its cards for up to `FAILED_LISTINGS_KEPT`
   * ticks in a row, then `none`; `none` at once when the drop folder is missing, as a deleted card
   * folder goes at once (R286). The first failure of a streak is logged, and so are cards dropped
   * after being kept.
   */
  private unlisted(e: unknown): Listing {
    this.failedListings += 1;
    const cards = this.walked.size;
    const keep = cards > 0 && !isMissing(e) && this.failedListings <= FAILED_LISTINGS_KEPT;
    const where = `the drop folder ${this.deps.dir}: ${errorText(e)}`;
    if (this.failedListings === 1) {
      const kept = keep ? `; keeping its ${cardsText(cards)} for up to ${FAILED_LISTINGS_KEPT} ticks` : '';
      this.deps.log(`drop: cannot read ${where}${kept}`);
    } else if (!keep && cards > 0) {
      this.deps.log(`drop: still cannot read ${where}; dropping its ${cardsText(cards)} until it can be read`);
    }
    return { kind: keep ? 'keep' : 'none' };
  }

  /**
   * Walks a card when it is due and records its fingerprint; a failed walk keeps the last one, and
   * a card folder gone since the listing is skipped until the next listing drops it (R351). Never
   * rejects.
   */
  private async visit(card: Card): Promise<void> {
    try {
      const last = this.walked.get(card.id);
      if (last !== undefined && !this.due(last)) return;
      const began = this.generation.get(card.id);
      const next = this.deps.continuousMs === undefined ? await this.walkFolder(card, last) : await this.pollFiles(card, last);
      // The after-import step refreshed the card while this walk ran: its record is the newer, and this walk may have seen the folder mid-move (R729).
      if (this.generation.get(card.id) === began) this.walked.set(card.id, next);
    } catch (e) {
      if (!isMissing(e)) this.deps.log(`drop: cannot walk ${card.folder}: ${messageOf(e)}`);
    }
  }

  /** A card settling by its fingerprint: when it first held its present value, and the walk's unreadable entries. */
  private async walkFolder(card: Card, last: Walked | undefined): Promise<Walked> {
    const { fp, unreadable } = await this.measure(card, last?.unreadable ?? []);
    const at = this.now();
    const heldSince = last !== undefined && revisionOf(last.fp) === revisionOf(fp) ? last.heldSince : at;
    return { card, fp, heldSince, walkedAt: at, unreadable, marked: await hasMarker(card.folder) };
  }

  /**
   * A continuous card, polled: a file whose size and mtime read as they did at the last poll is
   * ready (R-continuous); the card's fingerprint is that of its ready files, so it changes when a
   * file becomes ready, never while one is still being written.
   */
  private async pollFiles(card: Card, last: Walked | undefined): Promise<Walked> {
    const files = await (this.deps.files ?? listFiles)(card.folder, { maxDepth: card.maxDepth });
    const unreadable = this.reportUnreadable(card, unreadableIn(files), last?.unreadable ?? []);
    const receiving = receivingOf(files, last?.receiving);
    const at = this.now();
    return { card, fp: this.readyFingerprint(card, receiving, last), heldSince: at, walkedAt: at, unreadable, receiving };
  }

  /**
   * The fingerprint of the ready files, except when they changed without a file that no job has had:
   * the card is then not offered again, because a job would only find every file already imported
   * (R543, 376). Its last fingerprint stands and one line is logged until the files change in a way
   * that matters.
   */
  private readyFingerprint(card: Card, receiving: Receiving, last: Walked | undefined): DropFingerprint {
    const fp = fingerprintOf(receiving.ready);
    const offered = this.offered.get(card.id);
    const nothingNew = offered !== undefined && last !== undefined && [...receiving.ready.values()].every((f) => offered.has(offeredKey(f)));
    if (!nothingNew || revisionOf(fp) === revisionOf(last.fp)) {
      this.heldBack.delete(card.id);
      return fp;
    }
    if (!this.heldBack.has(card.id)) {
      this.heldBack.add(card.id);
      this.deps.log(`drop: ${card.folder}: its files changed but every one was already imported, so no job is started`);
    }
    return last.fp;
  }

  /**
   * The card's fingerprint now, and the relpaths the walk could not read. Those are logged in one
   * line when they differ from `before`, the last walk's, and once when none is left.
   */
  private async measure(card: Card, before: readonly string[]): Promise<{ fp: DropFingerprint; unreadable: string[] }> {
    const found: Unreadable[] = [];
    const fp = await this.fingerprint(card.folder, {
      maxDepth: card.maxDepth,
      onUnreadable: (relpath, error) => found.push({ relpath, error }),
    });
    return { fp, unreadable: this.reportUnreadable(card, found, before) };
  }

  /** The relpaths `found` could not read, in code-unit order; logged in one line when they differ from `before`, and once when none is left. */
  private reportUnreadable(card: Card, found: Unreadable[], before: readonly string[]): string[] {
    found.sort((a, b) => compareCodeUnits(a.relpath, b.relpath));
    const unreadable = found.map((u) => u.relpath);
    if (!sameList(unreadable, before)) {
      this.deps.log(
        unreadable.length > 0
          ? `drop: ${card.folder}: unreadable, counted as empty: ${named(found.map((unreadable) => unreadableText(unreadable)))}`
          : `drop: ${card.folder}: every entry is readable again`,
      );
    }
    return unreadable;
  }

  /**
   * Walked at this tick: a continuous card every `continuousMs`; a settling card always, a settled
   * one once `rescanMs` has passed since its last walk (R289).
   */
  private due(w: Walked): boolean {
    const every = this.deps.continuousMs;
    if (every !== undefined) return this.now() - w.walkedAt >= every;
    return !this.settled(w) || this.now() - w.walkedAt >= this.deps.rescanMs();
  }

  /**
   * Settled: the folder holds the marker file (`.aim-ready`), whatever its fingerprint and however
   * long it has been held; its fingerprint is the one its last job imported (R279); or a walk found
   * it unchanged `settleMs` after it was first seen so. A continuous card is settled once it has been polled
   * twice: what is not ready is settled file by file.
   */
  private settled(w: Walked): boolean {
    if (w.receiving !== undefined) return w.receiving.compared;
    if (w.marked === true) return true;
    const stored = this.deps.storedState(w.card.id);
    if (stored !== undefined && revisionOf(stored.fingerprint) === revisionOf(w.fp)) return true;
    return w.walkedAt - w.heldSince >= this.deps.settleMs();
  }

  /**
   * What a continuous card says it is receiving: the files ready for the next batch (the ready
   * ones no job has opened the card with) and those still settling; nothing when none is settling
   * or the card has been polled once only.
   */
  private noteOf(w: Walked): string | undefined {
    const r = w.receiving;
    if (r === undefined || !r.compared || r.settling === 0) return undefined;
    const offered = this.offered.get(w.card.id);
    const waiting = [...r.ready.values()].filter((f) => offered?.has(offeredKey(f)) !== true).length;
    return `Receiving — ${waiting} ready, ${r.settling} settling`;
  }

  private infoOf(w: Walked): DropDeviceInfo {
    const info: DropDeviceInfo = {
      id: w.card.id,
      sourceKind: 'drop',
      sourceInstance: this.instance,
      label: w.card.label,
      model: 'Drop folder',
      fstype: 'drop',
      size: w.fp.bytes,
      revision: revisionOf(w.fp),
    };
    if (!this.settled(w)) info.settling = true;
    const note = this.noteOf(w);
    if (note !== undefined) info.note = note;
    return info;
  }
}
