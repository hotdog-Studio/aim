import type { Dirent, Stats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { DROP_ROOT_VOLUME_ID, DROP_VOLUME_PREFIX, dropVolumeId, revisionOf } from '@aim/core/drop';
import type { DropFingerprint, DropState } from '@aim/core/drop';
import type { DeviceInfo, Source } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';
import { DirSession } from './dir-session.ts';
import { compareCodeUnits, errorText } from './walk.ts';

/** The walker's own interval when the caller names none. */
const DEFAULT_TICK_MS = 2_000;
/** A walk's log line names at most this many unreadable entries. */
const UNREADABLE_NAMED = 5;

/**
 * `maxDepth` as `walkDir` takes it (`1` = the folder's own entries, its folders left out);
 * `onUnreadable` hears of each entry the walk could not read.
 */
export interface FingerprintOptions { maxDepth?: number; onUnreadable?(relpath: string, error: string): void }

export interface DropSourceDeps {
  /** The drop folder (`AIM_DROP_DIR`). */
  dir: string;
  /** `drop_settle_s` in ms, read on every decision. */
  settleMs(): number;
  /** `drop_rescan_s` in ms, read on every decision. */
  rescanMs(): number;
  /** The walker's own interval; default 2000. */
  tickMs?(): number;
  /** The settle clock; default `Date.now`. */
  now?(): number;
  /** The stat-walk; default `fingerprintDir`. */
  fingerprint?(dir: string, opts: FingerprintOptions): Promise<DropFingerprint>;
  /** What `volumes.source_state` holds for a card: the fingerprint its last job imported. */
  storedState(volumeId: string): DropState | undefined;
  log(line: string): void;
}

/** A card the drop folder holds: a top-level folder, or the root card (the files at the top, `maxDepth` 1). */
interface Card { id: string; label: string; folder: string; maxDepth?: number }

/** What the walker last learnt of a card: its fingerprint, since when that has held and when it was taken. */
interface Walked { card: Card; fp: DropFingerprint; heldSince: number; walkedAt: number }

const isMissing = (e: unknown): boolean => (e as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';

/** Counts the entries of the folder `depth` segments below the walk's root into `fp`. */
async function addChildren(abs: string, rel: string, depth: number, fp: DropFingerprint, opts: FingerprintOptions): Promise<void> {
  let names: string[];
  try {
    names = await readdir(abs);
  } catch (e) {
    // A folder deleted mid-walk is a change the next walk sees, not an error.
    if (!isMissing(e)) opts.onUnreadable?.(rel === '' ? '.' : rel, errorText(e));
    return;
  }
  await Promise.all(names.map((name) => addEntry(path.join(abs, name), rel === '' ? name : `${rel}/${name}`, depth + 1, fp, opts)));
}

/** Counts one entry (and what a folder holds) into `fp`; a folder at `maxDepth` is left out whole. */
async function addEntry(abs: string, rel: string, depth: number, fp: DropFingerprint, opts: FingerprintOptions): Promise<void> {
  let st: Stats;
  try {
    st = await lstat(abs);
  } catch (e) {
    // Gone since the folder was listed (a Syncthing tmp file renamed into place): nothing to count.
    if (isMissing(e)) return;
    fp.count += 1;
    opts.onUnreadable?.(rel, errorText(e));
    return;
  }
  const enter = st.isDirectory();
  if (enter && opts.maxDepth !== undefined && depth >= opts.maxDepth) return;
  fp.count += 1;
  if (st.isFile()) fp.bytes += st.size;
  fp.newest = Math.max(fp.newest, Math.round(st.mtimeMs));
  if (enter) await addChildren(abs, rel, depth, fp, opts);
}

/**
 * A folder's fingerprint by lstat alone (spec: Drop source, Settling): every entry under it at any
 * depth, files and folders, hidden ones included (an in-flight `.syncthing.*.tmp` holds it back);
 * the bytes of its files; the newest mtime of any entry. A symlink is an empty entry, never
 * followed. An entry that cannot be read counts as empty and is reported to `onUnreadable`; an
 * entry gone since its folder was listed is not counted. With `maxDepth` 1 only the folder's own
 * entries count, its folders left out (the drop folder's root card).
 */
export async function fingerprintDir(dir: string, opts: FingerprintOptions): Promise<DropFingerprint> {
  const fp = { count: 0, bytes: 0, newest: 0 };
  await addChildren(dir, '', 0, fp, opts);
  return fp;
}

/** `unreadable` named in a log line, at most `UNREADABLE_NAMED` of them. */
function named(unreadable: readonly string[]): string {
  const more = unreadable.length - UNREADABLE_NAMED;
  const shown = unreadable.slice(0, UNREADABLE_NAMED).join(', ');
  return more > 0 ? `${shown} and ${more} more` : shown;
}

/**
 * The drop folder (spec: Sources, Drop source): each non-hidden top-level folder is a card
 * `drop-<folder>`, and the files at the top are the card `drop-` while one of them is not hidden
 * (R287). A walker on its own timer stat-walks the cards: a settling one on every tick, a settled
 * one every `rescanMs` (R289); it lists the top level on every tick, so a deleted folder is gone at
 * the next one (R286). `poll()` answers from the last walk at once, never waiting for a walk.
 */
export class DropSource implements Source {
  readonly kind = 'drop' as const;
  private readonly deps: DropSourceDeps;
  private readonly now: () => number;
  private readonly fingerprint: (dir: string, opts: FingerprintOptions) => Promise<DropFingerprint>;
  /** Volume id → the card's last walk, for the cards the last tick listed. */
  private readonly walked = new Map<string, Walked>();
  private walking: Promise<void> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  /** The drop folder could not be read at the last tick: logged once per streak. */
  private unreadable = false;

  constructor(deps: DropSourceDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.fingerprint = deps.fingerprint ?? fingerprintDir;
  }

  /**
   * From the last walk, at once: one device per card, `revision` its fingerprint text and `size`
   * its bytes, `settling` while it is not settled; [] before the first walk or while the drop
   * folder cannot be read.
   */
  poll(): Promise<DeviceInfo[]> {
    const walked = [...this.walked.values()].sort((a, b) => compareCodeUnits(a.card.id, b.card.id));
    return Promise.resolve(walked.map((w) => this.infoOf(w)));
  }

  /** The card's folder, read in place; the root card's session lists only the files at the top. */
  open(dev: DeviceInfo): Promise<DirSession> {
    const root = dev.id === DROP_ROOT_VOLUME_ID;
    const folder = root ? this.deps.dir : path.join(this.deps.dir, dev.id.slice(DROP_VOLUME_PREFIX.length));
    return Promise.resolve(new DirSession(dev.id, folder, () => Promise.resolve(), { kind: 'drop', maxDepth: root ? 1 : undefined }));
  }

  /** Walks at once, then every `tickMs` (again, at a new interval); the timer never keeps the process alive. */
  start(): void {
    this.stop();
    this.timer = setInterval(() => {
      this.walkNow().catch(() => undefined);
    }, this.deps.tickMs?.() ?? DEFAULT_TICK_MS);
    this.timer.unref();
    this.walkNow().catch(() => undefined);
  }

  /** Stops the timer; a walk in flight finishes. */
  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One walker tick now, or the one in flight: ticks never overlap. Never rejects. */
  walkNow(): Promise<void> {
    this.walking ??= this.tick().finally(() => {
      this.walking = undefined;
    });
    return this.walking;
  }

  private async tick(): Promise<void> {
    const cards = await this.listCards();
    const listed = new Set(cards.map((c) => c.id));
    for (const id of this.walked.keys()) if (!listed.has(id)) this.walked.delete(id);
    await Promise.all(cards.map((card) => this.visit(card)));
  }

  /** The cards the drop folder holds now; none while it cannot be read (logged once per streak). */
  private async listCards(): Promise<Card[]> {
    let entries: Dirent[];
    try {
      entries = await readdir(this.deps.dir, { withFileTypes: true });
    } catch (e) {
      if (!this.unreadable) this.deps.log(`drop: cannot read the drop folder ${this.deps.dir}: ${errorText(e)}`);
      this.unreadable = true;
      return [];
    }
    this.unreadable = false;
    const visible = entries.filter((e) => !e.name.startsWith('.'));
    const cards: Card[] = visible
      .filter((e) => e.isDirectory())
      .map((e) => ({ id: dropVolumeId(e.name), label: e.name, folder: path.join(this.deps.dir, e.name) }));
    if (visible.some((e) => e.isFile())) {
      cards.push({ id: DROP_ROOT_VOLUME_ID, label: path.basename(this.deps.dir), folder: this.deps.dir, maxDepth: 1 });
    }
    return cards;
  }

  /** Walks a card when it is due and records its fingerprint; a failed walk keeps the last one. Never rejects. */
  private async visit(card: Card): Promise<void> {
    try {
      const last = this.walked.get(card.id);
      if (last !== undefined && !this.due(last)) return;
      const fp = await this.measure(card);
      const at = this.now();
      const heldSince = last !== undefined && revisionOf(last.fp) === revisionOf(fp) ? last.heldSince : at;
      this.walked.set(card.id, { card, fp, heldSince, walkedAt: at });
    } catch (e) {
      this.deps.log(`drop: cannot walk ${card.folder}: ${messageOf(e)}`);
    }
  }

  /** The card's fingerprint now, its unreadable entries logged in one line. */
  private async measure(card: Card): Promise<DropFingerprint> {
    const unreadable: string[] = [];
    const fp = await this.fingerprint(card.folder, {
      maxDepth: card.maxDepth,
      onUnreadable: (relpath, error) => unreadable.push(`${relpath} (${error})`),
    });
    if (unreadable.length > 0) this.deps.log(`drop: ${card.folder}: unreadable, counted as empty: ${named(unreadable)}`);
    return fp;
  }

  /** Walked at this tick: a settling card always, a settled one once `rescanMs` has passed since its last walk (R289). */
  private due(w: Walked): boolean {
    return !this.settled(w) || this.now() - w.walkedAt >= this.deps.rescanMs();
  }

  /**
   * Settled: its fingerprint is the one its last job imported (R279), or a walk found it unchanged
   * `settleMs` after it was first seen so.
   */
  private settled(w: Walked): boolean {
    const stored = this.deps.storedState(w.card.id);
    if (stored !== undefined && revisionOf(stored.fingerprint) === revisionOf(w.fp)) return true;
    return w.walkedAt - w.heldSince >= this.deps.settleMs();
  }

  private infoOf(w: Walked): DeviceInfo {
    const info: DeviceInfo = {
      id: w.card.id,
      sourceKind: 'drop',
      label: w.card.label,
      model: 'Drop folder',
      fstype: 'drop',
      size: w.fp.bytes,
      revision: revisionOf(w.fp),
    };
    if (!this.settled(w)) info.settling = true;
    return info;
  }
}
