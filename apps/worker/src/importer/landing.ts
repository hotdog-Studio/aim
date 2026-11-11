import { lstat } from 'node:fs/promises';
import { and, eq } from 'drizzle-orm';
import { exportResults, jobFiles, jobs, sidecarCopies } from '@aim/core/db';
import type { Db, JobFileRow } from '@aim/core/db';
import { mediaKindOf } from '@aim/core/media';
import type { MediaKind } from '@aim/core/media';
import type { ExporterInstance } from '@aim/core/settings';
import { hashFile } from '../hash.ts';
import type { PluginRegistry } from '../plugins/registry.ts';
import { stemKey } from '../scan-pairing.ts';
import { parentKeysOf } from '../sources/after-import.ts';
import type { AfterImportRow } from '../sources/after-import.ts';
import { instancesTaking } from './takes.ts';

/**
 * Whether a drop folder's file may leave it is a question of what landed where (D1, R744). This module answers it from the records the
 * importer keeps: the ids of the card's enabled instances that keep bytes and take each kind (`keepersOf`), and for a file the proof that
 * its OWN bytes are at each of them (`Landing`). Nothing here changes a row; the after-import step and the scan's listing read it.
 */

/**
 * The card's destinations that keep bytes. `kinds`: for each media kind, the ids of the enabled instances of the card whose type keeps
 * bytes and takes the kind. `places`: whether an instance, by its config, places the card's sidecar `relpath` (`ExporterType.placesSidecar`,
 * D47); false for a type that does not declare it. `replaces`: whether a later job may replace a file this instance placed (its collision rule is
 * `overwrite`, R794 1); true for an instance whose config cannot be read, so its proof is checked.
 */
export interface Keepers {
  readonly kinds: ReadonlyMap<MediaKind, readonly string[]>;
  places(instanceId: string, relpath: string): boolean;
  replaces(instanceId: string): boolean;
}

const MEDIA_KINDS: readonly MediaKind[] = ['photo', 'video', 'audio'];

/** No instance keeps anything: every file stays. */
export const NO_KEEPERS: Keepers = { kinds: new Map(), places: () => false, replaces: () => false };

/**
 * The card's keepers (R744): of its resolved enabled exporters (the per-card exporter selection applied, never the job's own list, which
 * an Import ▾ override or a Retry narrows), those whose type declares `keepsBytes`, per kind they take. A disabled instance is not in
 * `instances`; an instance of an unknown type has no type to declare it and is left out. Manifest, Webhook and Script never keep.
 */
export function keepersOf(instances: readonly ExporterInstance[], plugins: PluginRegistry): Keepers {
  const keeping = instances.filter((i) => plugins.exporters.get(i.type)?.keepsBytes === true);
  const byId = new Map(keeping.map((i) => [i.id, i]));
  return {
    kinds: new Map(MEDIA_KINDS.map((kind) => [kind, instancesTaking(keeping, plugins, kind)])),
    places: (instanceId, relpath) => {
      const instance = byId.get(instanceId);
      const type = instance === undefined ? undefined : plugins.exporters.get(instance.type);
      const config = type?.config.safeParse(instance?.config);
      return config?.success === true && type?.placesSidecar?.(config.data, relpath) === true;
    },
    replaces: (instanceId) => {
      const instance = byId.get(instanceId);
      const config = instance === undefined ? undefined : plugins.exporters.get(instance.type)?.config.safeParse(instance.config);
      // Only the collision rule `overwrite` (Folder, Media server) lets a later job replace a file; a config nobody can read is not trusted.
      return config?.success !== true || (config.data as { collision?: unknown }).collision === 'overwrite';
    },
  };
}

/** A file under a card, by the key of the dedupe index without the volume. */
export interface LandingFile {
  relpath: string;
  size: number;
  mtime: number;
}

const keyOf = (volumeId: string, f: LandingFile): string => [volumeId, f.relpath, f.size, f.mtime].join('\0');

/**
 * Whether the destination file at `location` still holds the bytes a result recorded: a regular file of exactly `size` bytes whose
 * XXH3-128 is `checksum` (read only when the sizes match). Any error, a missing file, a link or a directory is "no": the proof is refused
 * and the file stays (R794 1).
 */
export async function destinationHolds(location: string, size: number, checksum: string): Promise<boolean> {
  try {
    const found = await lstat(location);
    if (!found.isFile() || found.size !== size) return false;
    return (await hashFile(location)).xxh128 === checksum;
  } catch {
    return false;
  }
}

/**
 * How the proofs of EARLIER jobs are trusted (R794 1). `job` is the job whose after-import step this is: its own results stand (the
 * destinations it wrote are claimed until the job ends, R791), while another job's result for an instance whose collision rule is
 * `overwrite` counts only after `Landing.confirm` found the destination still holding the file's bytes. `holds` replaces the file
 * check (a test).
 */
export interface Recheck {
  readonly job: number;
  readonly holds?: typeof destinationHolds;
}

/** A `done` result for a file's original, with what is needed to look at the destination again. */
interface Proof {
  readonly job: number;
  readonly exporter: string;
  readonly location: string | null;
  /** The XXH3-128 the proof's own job row recorded for the file; null when it holds none. */
  readonly checksum: string | null;
}

/** A record that an instance placed a card sidecar, and the job that did (null in a row from before the column). */
interface SidecarRecord {
  readonly exporter: string;
  readonly job: number | null;
}

/**
 * What landed where, read from the database. Answers are kept for the life of the object, so build one per step or per scan.
 */
export class Landing {
  private readonly db: Db;
  private readonly keepers: Keepers;
  private readonly recheck: Recheck | undefined;
  private readonly proofs = new Map<string, readonly Proof[]>();
  private readonly sidecars = new Map<string, readonly SidecarRecord[]>();
  /** The earlier jobs' proofs (by file key, job and instance) whose destination was found holding the file's bytes. */
  private readonly confirmed = new Set<string>();

  /** `recheck`: set by an after-import step (it knows its job); a scan's listing leaves it out and trusts every result as before. */
  constructor(db: Db, keepers: Keepers, recheck?: Recheck) {
    this.db = db;
    this.keepers = keepers;
    this.recheck = recheck;
  }

  /** The instances that must hold a file of `kind`; none: the file stays (R744). */
  private required(kind: MediaKind): readonly string[] {
    return this.keepers.kinds.get(kind) ?? [];
  }

  /**
   * The `done` results for the file's ORIGINAL (variant '') in any job of the volume: a Retry's results add to the first job's. A `skipped`
   * result may be a size-only match, a derived file's result is not the original's, and a result from before migration 0014 (variant
   * null) cannot be told from one, so none of these count.
   */
  private proofsOf(volumeId: string, f: LandingFile): readonly Proof[] {
    const key = keyOf(volumeId, f);
    const known = this.proofs.get(key);
    if (known !== undefined) return known;
    const found = this.db
      .select({ exporter: exportResults.exporter_id, job: exportResults.job_id, location: exportResults.location, checksum: jobFiles.checksum })
      .from(exportResults)
      .innerJoin(jobFiles, and(eq(jobFiles.id, exportResults.file_rowid), eq(jobFiles.job_id, exportResults.job_id)))
      .innerJoin(jobs, eq(jobs.id, jobFiles.job_id))
      .where(
        and(
          eq(jobs.volume_id, volumeId),
          eq(jobFiles.relpath, f.relpath),
          eq(jobFiles.size, f.size),
          eq(jobFiles.mtime, f.mtime),
          eq(exportResults.status, 'done'),
          eq(exportResults.variant, ''),
        ),
      )
      .all();
    const proofs = found.flatMap((r) => (r.exporter === null || r.job === null ? [] : [{ job: r.job, exporter: r.exporter, location: r.location, checksum: r.checksum }]));
    this.proofs.set(key, proofs);
    return proofs;
  }

  /** The proof's identity for `confirmed`. */
  private static proofKey(key: string, p: Proof): string {
    return [key, p.job, p.exporter].join('\0');
  }

  /**
   * Whether an instance's results for the file (`mine`, all of one instance) still stand: any `done` original, and where an earlier job's
   * result is all there is for an instance whose collision rule is `overwrite`, one whose destination was confirmed (R794 1). A step that
   * never called `confirm` for the file refuses such a result.
   */
  private stands(key: string, mine: readonly Proof[]): boolean {
    const [first] = mine;
    if (first === undefined) return false;
    const recheck = this.recheck;
    if (recheck === undefined || !this.keepers.replaces(first.exporter)) return true;
    return mine.some((p) => p.job === recheck.job || this.confirmed.has(Landing.proofKey(key, p)));
  }

  /** Whether the file's own bytes are at every instance that keeps bytes and takes `kind`. */
  original(volumeId: string, f: LandingFile, kind: MediaKind): boolean {
    const required = this.required(kind);
    if (required.length === 0) return false;
    const key = keyOf(volumeId, f);
    const proofs = this.proofsOf(volumeId, f);
    return required.every((id) =>
      this.stands(
        key,
        proofs.filter((p) => p.exporter === id),
      ),
    );
  }

  /**
   * Looks again at the destinations of the EARLIER jobs' proofs for the file, for each instance of `kind` whose collision rule is
   * `overwrite` and that has no result of this job (R794 1): a later job under `overwrite` may have replaced the file there. The proof
   * stands only if the destination is a regular file of the recorded size whose hash equals the checksum the proof's job row recorded;
   * no checksum, a missing file or a read error refuses it. Sequential: hashing is the cost, and one file at a time keeps the step quiet.
   */
  async confirm(volumeId: string, f: LandingFile, kind: MediaKind): Promise<void> {
    const recheck = this.recheck;
    if (recheck === undefined) return;
    const key = keyOf(volumeId, f);
    const holds = recheck.holds ?? destinationHolds;
    const proofs = this.proofsOf(volumeId, f);
    for (const id of this.required(kind)) {
      const mine = proofs.filter((p) => p.exporter === id);
      if (!this.keepers.replaces(id) || mine.some((p) => p.job === recheck.job)) continue;
      for (const p of mine) {
        if (p.location === null || p.checksum === null || p.checksum === '') continue;
        if (await holds(p.location, f.size, p.checksum).catch(() => false)) this.confirmed.add(Landing.proofKey(key, p)); // NOSONAR S9382 one destination at a time, hashing is the cost; a failed look refuses the proof
      }
    }
  }

  /** The imported files that hold the bytes `checksum` names: the candidates of a twin. */
  private holdersOf(checksum: string | null): { volume: string; file: LandingFile }[] {
    if (checksum === null || checksum === '') return [];
    const holders = this.db
      .select({ volume: jobs.volume_id, relpath: jobFiles.relpath, size: jobFiles.size, mtime: jobFiles.mtime })
      .from(jobFiles)
      .innerJoin(jobs, eq(jobs.id, jobFiles.job_id))
      .where(and(eq(jobFiles.checksum, checksum), eq(jobFiles.status, 'imported')))
      .all();
    return holders.flatMap((h) => (h.volume === null || h.relpath === null || h.size === null || h.mtime === null ? [] : [{ volume: h.volume, file: { relpath: h.relpath, size: h.size, mtime: h.mtime } }]));
  }

  /** `confirm` for the twin holders of `checksum` (a duplicate, a renamed copy matched by its content). */
  async confirmTwins(checksum: string | null, kind: MediaKind): Promise<void> {
    for (const h of this.holdersOf(checksum)) await this.confirm(h.volume, h.file, kind); // NOSONAR S9382 sequential, see confirm
  }

  /**
   * Whether a file with these bytes (an XXH128) was imported and its own bytes landed everywhere (`original`): the proof for a
   * duplicate (C1-03) or a renamed copy matched by its content (RX-11). A row that is a merge member, was found at the destination or
   * only reached a destination as a transform's output is no twin: it was not `imported`, or has no result for its original.
   */
  twin(checksum: string | null, kind: MediaKind): boolean {
    if (this.required(kind).length === 0) return false;
    return this.holdersOf(checksum).some((h) => this.original(h.volume, h.file, kind));
  }

  private placedSidecar(volumeId: string, f: LandingFile): readonly SidecarRecord[] {
    const key = keyOf(volumeId, f);
    const known = this.sidecars.get(key);
    if (known !== undefined) return known;
    const found = this.db
      .select({ exporter: sidecarCopies.exporter_id, job: sidecarCopies.job_id })
      .from(sidecarCopies)
      .where(and(eq(sidecarCopies.volume_id, volumeId), eq(sidecarCopies.relpath, f.relpath), eq(sidecarCopies.size, f.size), eq(sidecarCopies.mtime, f.mtime)))
      .all();
    this.sidecars.set(key, found);
    return found;
  }

  /**
   * Whether every instance that keeps bytes, takes any of the clips' `kinds` and can place this sidecar under its config (D47) did place it
   * (R745). An instance that cannot (Immich, restic, a Folder with `sidecars` off for a non-essential file, a drop-in that does not declare
   * `placesSidecar`) does not count. No such instance, or no clip kind: the sidecar stays. A record has no destination to look at again, so
   * where the instance's collision rule is `overwrite` only a record of this very job stands (R794 1): a later job may have replaced it.
   */
  sidecar(volumeId: string, f: LandingFile, kinds: readonly MediaKind[]): boolean {
    const required = new Set(kinds.flatMap((kind) => this.required(kind)).filter((id) => this.keepers.places(id, f.relpath)));
    if (required.size === 0) return false;
    const placed = this.placedSidecar(volumeId, f);
    const recheck = this.recheck;
    return [...required].every((id) => placed.some((p) => p.exporter === id && (recheck === undefined || !this.keepers.replaces(id) || p.job === recheck.job)));
  }
}

/** The kinds of the clips of `rows` a sidecar pairs with (the pairing table's stem keys). */
function parentKinds(relpath: string, clips: ReadonlyMap<string, MediaKind[]>): MediaKind[] {
  return [...new Set(parentKeysOf(relpath).flatMap((key) => clips.get(key) ?? []))];
}

/**
 * The rows the after-import step is handed: each job row with whether its own bytes are proven at every destination that keeps them
 * (`AfterImportRow.landed`). An `imported` row by its original's results; a skipped row already imported by its own key's results, else
 * by a twin of its bytes (a renamed copy matched by content, RX-11); a duplicate by a twin (C1-03); a sidecar by the records of the
 * instances that placed it, for the kinds of the clips it pairs with in the rows. Any other row is not proven.
 */
export function withLanding(db: Db, volumeId: string, rows: readonly JobFileRow[], keepers: Keepers, landing: Landing = new Landing(db, keepers)): AfterImportRow[] {
  const clips = new Map<string, MediaKind[]>();
  for (const r of rows) {
    if (r.relpath === null || r.status === 'ignored') continue;
    const key = stemKey(r.relpath);
    clips.set(key, [...(clips.get(key) ?? []), mediaKindOf(r.relpath)]);
  }
  return rows.map((r) => {
    const { relpath, size, mtime, status, reason, checksum } = r;
    const base = { relpath, size, mtime, status, reason };
    if (relpath === null || size === null || mtime === null) return { ...base, landed: false };
    const file = { relpath, size, mtime };
    const kind = mediaKindOf(relpath);
    if (status === 'imported') return { ...base, landed: landing.original(volumeId, file, kind) };
    if (status === 'skipped' && reason === 'already_imported') {
      return { ...base, landed: landing.original(volumeId, file, kind) || landing.twin(checksum, kind) };
    }
    if (status === 'skipped' && reason === 'duplicate') return { ...base, landed: landing.twin(checksum, kind) };
    if (status === 'ignored' && reason === 'sidecar') return { ...base, landed: landing.sidecar(volumeId, file, parentKinds(relpath, clips)) };
    return { ...base, landed: false };
  });
}

/**
 * `withLanding` for the step of the job `recheck.job` (R794 1): before the rows are judged, the destinations behind an EARLIER job's proof
 * for an instance that may replace files (collision `overwrite`) are looked at again (`Landing.confirm`), so a file whose copy a later job
 * replaced stays. A proof of the step's own job needs no look.
 */
export async function withVerifiedLanding(db: Db, volumeId: string, rows: readonly JobFileRow[], keepers: Keepers, recheck: Recheck): Promise<AfterImportRow[]> {
  const landing = new Landing(db, keepers, recheck);
  for (const r of rows) {
    const { relpath, size, mtime, status, reason, checksum } = r;
    if (relpath === null || size === null || mtime === null) continue;
    const file = { relpath, size, mtime };
    const kind = mediaKindOf(relpath);
    const imported = status === 'imported';
    const reImported = status === 'skipped' && reason === 'already_imported';
    if (imported || reImported) await landing.confirm(volumeId, file, kind); // NOSONAR S9382 one file at a time, hashing is the cost
    if ((reImported && !landing.original(volumeId, file, kind)) || (status === 'skipped' && reason === 'duplicate')) await landing.confirmTwins(checksum, kind); // NOSONAR S9382 same
  }
  return withLanding(db, volumeId, rows, keepers, landing);
}
