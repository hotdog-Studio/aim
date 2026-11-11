import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { exportResults, jobFiles, jobs, sidecarCopies } from '@aim/core/db';
import type { Db, JobFileRow } from '@aim/core/db';
import { mediaKindOf } from '@aim/core/media';
import type { MediaKind } from '@aim/core/media';
import type { SidecarBesideRequest, SidecarPlacement } from '@aim/core/plugins';
import type { ExporterInstance } from '@aim/core/settings';
import { messageOf } from '../errors.ts';
import { hashFile } from '../hash.ts';
import type { PluginRegistry } from '../plugins/registry.ts';
import { stemKey } from '../scan-pairing.ts';
import { parentKeysOf } from '../sources/after-import.ts';
import type { AfterImportRow } from '../sources/after-import.ts';
import { destinationOf, underRoots } from './destination.ts';
import type { Destination } from './destination.ts';
import { instancesTaking } from './takes.ts';

/**
 * Whether a drop folder's file may leave it is a question of what landed where (D1, R744). This module answers it from the records the
 * importer keeps: the ids of the card's enabled instances that keep bytes and take each kind (`keepersOf`), and for a file the proof that
 * its OWN bytes are at each of them (`Landing`). Nothing here changes a row; the after-import step and the scan's listing read it.
 */

/**
 * The card's destinations that keep bytes. `kinds`: for each media kind, the ids of the enabled instances of the card whose type keeps
 * bytes and takes the kind. `places`: whether an instance, by its config, places the card's sidecar `relpath` (`ExporterType.placesSidecar`,
 * D47); false for a type that does not declare it. `destination`: where an instance puts its files now (`destinationOf`, D49, R868): what the
 * step compares an earlier job's result against. `nameOf`: the instance's name for a log line (its id when absent).
 */
export interface Keepers {
  readonly kinds: ReadonlyMap<MediaKind, readonly string[]>;
  places(instanceId: string, relpath: string): boolean;
  destination(instanceId: string): Destination;
  nameOf?(instanceId: string): string;
  /**
   * Places a card sidecar for a clip the instance recorded a copy of, through the instance's type (`ExporterType.placeSidecarBeside`, D52, R908);
   * undefined when the type cannot or its config cannot be read.
   */
  placeBeside?(instanceId: string, request: SidecarBesideRequest): Promise<SidecarPlacement> | undefined;
}

const MEDIA_KINDS: readonly MediaKind[] = ['photo', 'video', 'audio'];

/** No instance keeps anything: every file stays. */
export const NO_KEEPERS: Keepers = { kinds: new Map(), places: () => false, destination: () => ({ kind: 'identified', identity: undefined, dropIn: false }) };

/**
 * The card's keepers (R744): of its resolved enabled exporters (the per-card exporter selection applied, never the job's own list, which
 * an Import ▾ override or a Retry narrows), those whose type declares `keepsBytes`, per kind they take. A disabled instance is not in
 * `instances`; an instance of an unknown type has no type to declare it and is left out. Manifest, Webhook and Script never keep.
 */
export function keepersOf(instances: readonly ExporterInstance[], plugins: PluginRegistry): Keepers {
  const keeping = instances.filter((i) => plugins.exporters.get(i.type)?.keepsBytes === true);
  const byId = new Map(keeping.map((i) => [i.id, i]));
  // An instance's destination is worked out once for the step: a drop-in's identity hashes its config, and every proof check asks (Note 4).
  const destinations = new Map<string, Destination>();
  return {
    kinds: new Map(MEDIA_KINDS.map((kind) => [kind, instancesTaking(keeping, plugins, kind)])),
    places: (instanceId, relpath) => {
      const instance = byId.get(instanceId);
      const type = instance === undefined ? undefined : plugins.exporters.get(instance.type);
      const config = type?.config.safeParse(instance?.config);
      return config?.success === true && type?.placesSidecar?.(config.data, relpath) === true;
    },
    destination: (instanceId) => {
      const known = destinations.get(instanceId);
      if (known !== undefined) return known;
      const instance = byId.get(instanceId);
      const now: Destination = instance === undefined ? { kind: 'identified', identity: undefined, dropIn: false } : destinationOf(instance, plugins);
      destinations.set(instanceId, now);
      return now;
    },
    nameOf: (instanceId) => byId.get(instanceId)?.name ?? instanceId,
    placeBeside: (instanceId, request) => {
      const instance = byId.get(instanceId);
      const type = instance === undefined ? undefined : plugins.exporters.get(instance.type);
      const config = type?.config.safeParse(instance?.config);
      return config?.success === true ? type?.placeSidecarBeside?.(config.data, request) : undefined;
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

/** What a destination file must still be: a regular file of the recorded size and this hash. A record with no hash cannot say (R895). */
export interface Expected { readonly xxh128: string }

/**
 * Whether the destination file at `location` still is what a record says: a regular file of exactly `size` bytes whose XXH3-128 is `expect.xxh128`
 * (read only when the sizes match). Any error, a missing file, a link, a folder or a cancelled read is "no": the proof is refused and the file stays
 * (R794 1, R869). `signal` stops the hash (R871).
 */
export async function destinationHolds(location: string, size: number, expect: Expected, signal?: AbortSignal): Promise<boolean> {
  try {
    const found = await lstat(location);
    if (!found.isFile() || found.size !== size) return false;
    return (await hashFile(location, { signal })).xxh128 === expect.xxh128;
  } catch {
    return false;
  }
}

/**
 * What the step may do to copy an owed sidecar to a destination that lacks it (D52, R889): where the card's file is in the drop folder, the
 * time to record, and a way to say what it did or why it did not. Left out, the step copies nothing.
 */
export interface TopUp {
  /** The path in the drop folder of the card's file `relpath`; undefined when it is not known. */
  fileOf(relpath: string): string | undefined;
  /** The time a copy is recorded at, as ISO-8601 text (`sidecar_copies.copied_at`). */
  now(): string;
  log(level: 'info' | 'warn', line: string): void;
}

/** A clip the step takes that an earlier job imported (or a duplicate of one): its file key and the checksum a twin is found by. */
export interface ClipRef {
  readonly file: LandingFile;
  readonly checksum: string | null;
}

/**
 * How the proofs of EARLIER jobs are trusted (R794 1, D48, D49). `job` is the job whose after-import step this is: its own results stand (the
 * destinations it wrote are claimed until the job ends, R791; a settings change applies to the next job), while an earlier job's result stands
 * only for the destination the instance has now (`Keepers.destination`) and, at a local one (Folder, Media server), only after
 * `Landing.confirm` found the file still there. `claim` takes a location for the step's job before it is read (R871): false when another job
 * holds it, and the proof is refused. `signal` is the job's cancel signal (R871). `holds` replaces the file check (a test). `refuseEarlier`: no
 * job signal is known (the step runs outside its job), so no earlier job's proof or record is trusted (R893). `topUp`: the step may copy an owed
 * sidecar an earlier job never placed (D52).
 */
export interface Recheck {
  readonly job: number;
  readonly claim?: (location: string) => Promise<boolean>;
  readonly signal?: AbortSignal;
  readonly holds?: typeof destinationHolds;
  readonly refuseEarlier?: boolean;
  readonly topUp?: TopUp;
}

/** A `done` result for a file's original, with what is needed to look at the destination again. */
interface Proof {
  readonly job: number;
  readonly exporter: string;
  readonly location: string | null;
  /** `export_results.destination`: where the result landed, for the destinations a path does not name (R870). */
  readonly destination: string | null;
  /** The XXH3-128 the proof's own job row recorded for the file; null when it holds none. */
  readonly checksum: string | null;
}

/** A record that an instance placed a card sidecar (`sidecar_copies`), and the job that did (null in a row from before the column). */
interface SidecarRecord {
  readonly exporter: string;
  readonly job: number | null;
  readonly location: string | null;
  readonly xxh128: string | null;
  readonly destination: string | null;
}

/** Whether a sidecar must go with its clips: some instance can place it (`owed`), and whether every such instance's record stands (`landed`). */
export interface SidecarVerdict {
  readonly owed: boolean;
  readonly landed: boolean;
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
  /** The earlier jobs' records (proofs and sidecars, by file key, job and instance) whose destination was found as recorded. */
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
      .select({ exporter: exportResults.exporter_id, job: exportResults.job_id, location: exportResults.location, destination: exportResults.destination, checksum: jobFiles.checksum })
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
    const proofs = found.flatMap((r) => (r.exporter === null || r.job === null ? [] : [{ job: r.job, exporter: r.exporter, location: r.location, destination: r.destination, checksum: r.checksum }]));
    this.proofs.set(key, proofs);
    return proofs;
  }

  /** The record's identity for `confirmed`. */
  private static confirmedKey(kind: string, key: string, job: number | null, exporter: string): string {
    return [kind, key, job, exporter].join('\0');
  }

  /**
   * Whether an earlier job's record at instance `id` stands for the destination the instance has now (D49, R870): a local one when its
   * `location` lies under a root of the instance (and, after `confirm`, still holds the file); a named one (rclone, restic, Immich) when the
   * recorded destination is the instance's identity now (a drop-in's sidecar record also needs the location it was placed at, R892). `confirmedAs`
   * tells whether the file was found as recorded.
   */
  private standsNow(id: string, where: { location: string | null; destination: string | null }, confirmedAs: boolean, sidecar = false): boolean {
    const now = this.keepers.destination(id);
    if (now.kind === 'identified') return now.identity !== undefined && where.destination === now.identity && !(sidecar && now.dropIn && where.location === null);
    if (where.location === null) return false;
    if (now.roots !== undefined && !underRoots(now.roots, where.location)) return false;
    return confirmedAs;
  }

  /**
   * Whether the instance's results for the file (`mine`, all of one instance) still stand: any `done` original; and, for a step (`recheck`),
   * where only an earlier job's result is there, one that stands for the destination now (`standsNow`) and was found as recorded (R794 1,
   * R868). A step that never called `confirm` for the file refuses such a result at a local destination.
   */
  private stands(key: string, mine: readonly Proof[]): boolean {
    const [first] = mine;
    if (first === undefined) return false;
    const recheck = this.recheck;
    if (recheck === undefined) return true;
    return mine.some((p) => p.job === recheck.job || this.earlierStands(recheck, p.exporter, p, this.confirmed.has(Landing.confirmedKey('original', key, p.job, p.exporter))));
  }

  /** Whether an EARLIER job's record stands: never when no job signal is known (R893), else as `standsNow` says. */
  private earlierStands(recheck: Recheck, id: string, where: { location: string | null; destination: string | null }, confirmedAs: boolean, sidecar = false): boolean {
    return recheck.refuseEarlier !== true && this.standsNow(id, where, confirmedAs, sidecar);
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
   * Looks at `location` once more for a record of an earlier job: claims it for the step's job first (R871), then compares the file with what
   * was recorded. False (and nothing read) when the job was cancelled, another job holds the location, or the file differs.
   */
  private async lookAt(location: string, size: number, expect: Expected): Promise<boolean> {
    const recheck = this.recheck;
    if (recheck === undefined || recheck.signal?.aborted === true) return false;
    try {
      if (recheck.claim !== undefined && !(await recheck.claim(location))) return false;
      return await (recheck.holds ?? destinationHolds)(location, size, expect, recheck.signal);
    } catch {
      return false;
    }
  }

  /**
   * Looks again, at each local instance (Folder, Media server) of `kind`, at the destinations of the EARLIER jobs' proofs for the file (R794 1,
   * R868): a later job, another instance on the same root or a person may have replaced the file there, whatever the instance's own collision
   * rule says. The proof stands only if the destination is a regular file of the recorded size whose hash equals the checksum the proof's job
   * row recorded; no checksum, a missing file, a location outside the instance's roots, a read error or a cancel refuses it. Sequential:
   * hashing is the cost, and one file at a time keeps the step quiet.
   */
  async confirm(volumeId: string, f: LandingFile, kind: MediaKind): Promise<void> {
    const recheck = this.recheck;
    if (recheck === undefined || recheck.refuseEarlier === true) return;
    const key = keyOf(volumeId, f);
    const proofs = this.proofsOf(volumeId, f);
    for (const id of this.required(kind)) {
      const now = this.keepers.destination(id);
      const mine = proofs.filter((p) => p.exporter === id);
      if (now.kind !== 'local' || mine.some((p) => p.job === recheck.job)) continue;
      await this.confirmProofs(id, key, f, now.roots, mine); // NOSONAR S9382 one destination at a time, hashing is the cost
    }
  }

  /** `confirm` for one instance: looks at each of its earlier proofs `mine` (a file of the recorded size whose hash equals the checksum) and keeps the ones that stand. */
  private async confirmProofs(id: string, key: string, f: LandingFile, roots: readonly string[] | undefined, mine: readonly Proof[]): Promise<void> {
    for (const p of mine) {
      if (p.location === null || p.checksum === null || p.checksum === '') continue;
      if (roots !== undefined && !underRoots(roots, p.location)) continue;
      if (await this.lookAt(p.location, f.size, { xxh128: p.checksum })) this.confirmed.add(Landing.confirmedKey('original', key, p.job, id)); // NOSONAR S9382 one proof at a time, hashing is the cost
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
      .select({ exporter: sidecarCopies.exporter_id, job: sidecarCopies.job_id, location: sidecarCopies.location, xxh128: sidecarCopies.xxh128, destination: sidecarCopies.destination })
      .from(sidecarCopies)
      .where(and(eq(sidecarCopies.volume_id, volumeId), eq(sidecarCopies.relpath, f.relpath), eq(sidecarCopies.size, f.size), eq(sidecarCopies.mtime, f.mtime)))
      .all();
    this.sidecars.set(key, found);
    return found;
  }

  /** The instances that keep bytes, take any of the clips' `kinds` and can place the sidecar under their config (D47). */
  private capable(f: LandingFile, kinds: readonly MediaKind[]): string[] {
    return [...new Set(kinds.flatMap((kind) => this.required(kind)).filter((id) => this.keepers.places(id, f.relpath)))];
  }

  /**
   * Looks again at the destinations of the EARLIER jobs' records of a card sidecar at each capable local instance, as `confirm` does for a
   * clip (D48, R869): a regular file of the recorded size and hash. A record without a location or without a hash is not looked at and stays
   * refused (R895: the modified time alone cannot tell a copy from another file).
   */
  async confirmSidecar(volumeId: string, f: LandingFile, kinds: readonly MediaKind[]): Promise<void> {
    const recheck = this.recheck;
    if (recheck === undefined || recheck.refuseEarlier === true) return;
    const key = keyOf(volumeId, f);
    const records = this.placedSidecar(volumeId, f);
    for (const id of this.capable(f, kinds)) {
      const now = this.keepers.destination(id);
      const mine = records.filter((r) => r.exporter === id);
      if (now.kind !== 'local' || mine.some((r) => r.job === recheck.job)) continue;
      for (const r of mine) {
        if (r.location === null || r.xxh128 === null || r.xxh128 === '' || (now.roots !== undefined && !underRoots(now.roots, r.location))) continue;
        if (await this.lookAt(r.location, f.size, { xxh128: r.xxh128 })) this.confirmed.add(Landing.confirmedKey('sidecar', key, r.job, id)); // NOSONAR S9382 one destination at a time, hashing is the cost
      }
    }
  }

  /**
   * Whether the sidecar is owed (some instance that keeps bytes, takes any of the clips' `kinds` and can place it under its config did or was to,
   * D47) and whether every such instance placed it (R745): an instance that cannot (Immich, restic, a Folder with `sidecars` off for a
   * non-essential file, a drop-in that does not declare `placesSidecar`) does not count. No such instance: not owed, the sidecar stays alone and
   * holds nothing back. For a step, an earlier job's record stands only as an earlier job's proof does (`standsNow`), a local one after
   * `confirmSidecar`; a record without a location is refused (D48, R869).
   */
  sidecarVerdict(volumeId: string, f: LandingFile, kinds: readonly MediaKind[]): SidecarVerdict {
    const required = this.capable(f, kinds);
    if (required.length === 0) return { owed: false, landed: false };
    return { owed: true, landed: required.every((id) => this.recordStands(volumeId, f, id)) };
  }

  /** Whether instance `id` has a record of the sidecar that stands: the step's own job's, or an earlier job's that stands now (`earlierStands`). */
  private recordStands(volumeId: string, f: LandingFile, id: string): boolean {
    const key = keyOf(volumeId, f);
    const recheck = this.recheck;
    return this.placedSidecar(volumeId, f).some(
      (r) => r.exporter === id && (recheck === undefined || r.job === recheck.job || this.earlierStands(recheck, id, r, this.confirmed.has(Landing.confirmedKey('sidecar', key, r.job, id)), true)),
    );
  }

  /**
   * The copy of a clip at instance `id` that an earlier proof stands for (the clip's own, else a twin's with its bytes): where a sidecar is placed
   * beside (D52, R889). The proof must stand as any earlier proof does (the destination now, found as recorded). Undefined when none does.
   */
  private clipCopy(volumeId: string, clips: readonly ClipRef[], id: string): { clip: LandingFile; location: string } | undefined {
    const recheck = this.recheck;
    if (recheck === undefined) return undefined;
    for (const clip of clips) {
      for (const candidate of [{ volume: volumeId, file: clip.file }, ...this.holdersOf(clip.checksum)]) {
        const key = keyOf(candidate.volume, candidate.file);
        const proof = this.proofsOf(candidate.volume, candidate.file).find(
          (p) => p.exporter === id && p.location !== null && (p.job === recheck.job || this.earlierStands(recheck, id, p, this.confirmed.has(Landing.confirmedKey('original', key, p.job, id)))),
        );
        if (proof?.location !== null && proof?.location !== undefined) return { clip: clip.file, location: proof.location };
      }
    }
    return undefined;
  }

  /**
   * Copies an OWED card sidecar to each capable instance that holds no standing record of it, beside the copy of the clip an earlier job placed
   * there (D52, R889), so a clip imported before (or a duplicate of one) can leave the drop folder with its sidecars. The instance's type does the
   * placing (R908: Folder, Media server and rclone; restic and Immich take no sidecars, D47) where its own export would (R909). A type that cannot,
   * a clip whose own proof does not stand, a sidecar that changed or is gone, a name another job holds, one that is taken or a failed copy leaves the sidecar
   * unproven, and the log says why. The copy never goes over an existing name; it is recorded in `sidecar_copies` with its location, the hash when the type
   * gives one, the instance's identity (rclone) and the job. Nothing is copied for a cancelled job, without the step's hook, or when no job signal is known (R893).
   */
  async topUp(volumeId: string, f: LandingFile, clips: readonly ClipRef[], kinds: readonly MediaKind[]): Promise<void> {
    const recheck = this.recheck;
    const top = recheck?.topUp;
    if (recheck === undefined || top === undefined || recheck.refuseEarlier === true) return;
    for (const id of this.capable(f, kinds)) {
      if (recheck.signal?.aborted === true) return;
      if (this.recordStands(volumeId, f, id)) continue;
      await this.copyBeside(recheck, top, volumeId, f, clips, id); // NOSONAR S9382 one destination at a time
    }
  }

  /**
   * One instance's part of `topUp`: the instance's own type places the sidecar beside the clip's recorded copy (`Keepers.placeBeside`; the step
   * touches no destination itself, R908), and the placement is recorded.
   */
  private async copyBeside(recheck: Recheck, top: TopUp, volumeId: string, f: LandingFile, clips: readonly ClipRef[], id: string): Promise<void> {
    const label = this.keepers.nameOf?.(id) ?? id;
    const skip = (why: string): void => top.log('warn', `${f.relpath} was not copied to "${label}": ${why}; the clip and its sidecars stay in the drop folder`);
    const beside = this.clipCopy(volumeId, clips, id);
    if (beside === undefined) return skip('the clip’s own copy there is not proven now');
    const from = top.fileOf(f.relpath);
    if (from === undefined || !(await this.isStillTheFile(from, f))) return skip('it is gone from the drop folder or changed since the job read it');
    const request: SidecarBesideRequest = {
      clip: { relpath: beside.clip.relpath, location: beside.location, kind: mediaKindOf(beside.clip.relpath) },
      sidecar: { relpath: f.relpath, path: from, size: f.size, mtime: f.mtime },
      signal: recheck.signal,
      log: (level, line) => top.log(level, line),
    };
    let placed: SidecarPlacement;
    try {
      const placing = this.keepers.placeBeside?.(id, request);
      if (placing === undefined) return skip('that destination cannot place a sidecar beside a clip');
      placed = await placing;
    } catch (err) {
      return skip(messageOf(err));
    }
    try {
      const now = this.keepers.destination(id);
      this.record(volumeId, f, id, top.now(), recheck.job, placed, now.kind === 'identified' ? (now.identity ?? null) : null);
    } catch (err) {
      // The file is there, but nothing says so: the sidecar stays unproven, and a name that is taken is never written over.
      top.log('warn', `${f.relpath} copied but not recorded at "${label}" (${placed.location}: ${messageOf(err)}); the pair stays in the drop folder`);
      return;
    }
    top.log('info', `Copied ${f.relpath} beside ${path.basename(beside.location)} at "${label}" (${placed.location}), as the pair leaves the drop folder`);
  }

  /** Whether `from` is still a plain file of the size and time the job read for the sidecar. */
  private async isStillTheFile(from: string, f: LandingFile): Promise<boolean> {
    try {
      const found = await lstat(from);
      return found.isFile() && found.size === f.size && Math.round(found.mtimeMs) === f.mtime;
    } catch {
      return false;
    }
  }

  /** Records a sidecar the step copied (the latest placement stands, as `recordSidecars` does for a job's own), and forgets what was known of it. */
  private record(volumeId: string, f: LandingFile, id: string, at: string, job: number, placed: SidecarPlacement, destination: string | null): void {
    const row = { job_id: job, copied_at: at, location: placed.location, xxh128: placed.xxh128 ?? null, destination };
    this.db
      .insert(sidecarCopies)
      .values({ volume_id: volumeId, relpath: f.relpath, size: f.size, mtime: f.mtime, exporter_id: id, ...row })
      .onConflictDoUpdate({
        target: [sidecarCopies.volume_id, sidecarCopies.relpath, sidecarCopies.size, sidecarCopies.mtime, sidecarCopies.exporter_id],
        set: row,
      })
      .run();
    this.sidecars.delete(keyOf(volumeId, f));
  }

  /** Whether the sidecar is owed and every instance that must hold it does (`sidecarVerdict`). */
  sidecar(volumeId: string, f: LandingFile, kinds: readonly MediaKind[]): boolean {
    return this.sidecarVerdict(volumeId, f, kinds).landed;
  }
}

/** For each stem key, the kinds of the (non-ignored) rows' files with that stem: the clips a sidecar pairs with. */
function clipKinds(rows: readonly JobFileRow[]): Map<string, MediaKind[]> {
  const clips = new Map<string, MediaKind[]>();
  for (const r of rows) {
    if (r.relpath === null || r.status === 'ignored') continue;
    const key = stemKey(r.relpath);
    clips.set(key, [...(clips.get(key) ?? []), mediaKindOf(r.relpath)]);
  }
  return clips;
}

/** The kinds of the clips of `rows` a sidecar pairs with (the pairing table's stem keys). */
function parentKinds(relpath: string, clips: ReadonlyMap<string, MediaKind[]>): MediaKind[] {
  return [...new Set(parentKeysOf(relpath).flatMap((key) => clips.get(key) ?? []))];
}

/**
 * The rows the after-import step is handed: each job row with whether its own bytes are proven at every destination that keeps them
 * (`AfterImportRow.landed`). An `imported` row by its original's results; a skipped row already imported by its own key's results, else
 * by a twin of its bytes (a renamed copy matched by content, RX-11); a duplicate by a twin (C1-03); a sidecar by the records of the
 * instances that placed it, for the kinds of the clips it pairs with in the rows, with whether it is `owed` (D48). Any other row is not proven.
 */
export function withLanding(db: Db, volumeId: string, rows: readonly JobFileRow[], keepers: Keepers, landing: Landing = new Landing(db, keepers)): AfterImportRow[] {
  const clips = clipKinds(rows);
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
    if (status === 'ignored' && reason === 'sidecar') return { ...base, ...landing.sidecarVerdict(volumeId, file, parentKinds(relpath, clips)) };
    return { ...base, landed: false };
  });
}

/**
 * `withLanding` for the step of the job `recheck.job` (R794 1, R868, R869): before the rows are judged, the destinations behind an EARLIER
 * job's proof or sidecar record at a local instance are looked at again (`Landing.confirm`, `confirmSidecar`), so a file whose copy was
 * replaced stays. A proof of the step's own job needs no look; an earlier one also has to be for the destination the instance has now.
 */
export async function withVerifiedLanding(db: Db, volumeId: string, rows: readonly JobFileRow[], keepers: Keepers, recheck: Recheck): Promise<AfterImportRow[]> {
  const landing = new Landing(db, keepers, recheck);
  const clips = clipKinds(rows);
  for (const r of rows) {
    const { relpath, size, mtime, status, reason, checksum } = r;
    if (relpath === null || size === null || mtime === null) continue;
    const file = { relpath, size, mtime };
    const kind = mediaKindOf(relpath);
    const imported = status === 'imported';
    const reImported = status === 'skipped' && reason === 'already_imported';
    if (imported || reImported) await landing.confirm(volumeId, file, kind); // NOSONAR S9382 one file at a time, hashing is the cost
    if ((reImported && !landing.original(volumeId, file, kind)) || (status === 'skipped' && reason === 'duplicate')) await landing.confirmTwins(checksum, kind); // NOSONAR S9382 same
    if (status === 'ignored' && reason === 'sidecar') await landing.confirmSidecar(volumeId, file, parentKinds(relpath, clips)); // NOSONAR S9382 same
  }
  if (recheck.topUp !== undefined) await topUpSidecars(landing, volumeId, rows, clips);
  return withLanding(db, volumeId, rows, keepers, landing);
}

/**
 * The clips of `rows` a sidecar pairs with when every one of them is a clip the step takes that the job did not import itself (imported before,
 * or a duplicate) and whose own bytes are proven: the clips the sidecar may be copied beside (D52). Undefined when any pairs otherwise, or none does.
 */
function clipsOf(landing: Landing, volumeId: string, rows: readonly JobFileRow[], sidecar: string): ClipRef[] | undefined {
  const keys = new Set(parentKeysOf(sidecar));
  const parents = rows.filter((c) => c.relpath !== null && c.status !== 'ignored' && keys.has(stemKey(c.relpath)));
  const refs: ClipRef[] = [];
  for (const c of parents) {
    const { relpath, size, mtime, checksum, reason } = c;
    if (relpath === null || size === null || mtime === null || c.status !== 'skipped' || (reason !== 'already_imported' && reason !== 'duplicate')) return undefined;
    const file = { relpath, size, mtime };
    const kind = mediaKindOf(relpath);
    const landed = (reason === 'already_imported' && landing.original(volumeId, file, kind)) || landing.twin(checksum, kind);
    if (!landed) return undefined;
    refs.push({ file, checksum });
  }
  return refs.length > 0 ? refs : undefined;
}

/** `Landing.topUp` for each sidecar row whose clips are all ones the step takes that the job did not import (D52, R889). */
async function topUpSidecars(landing: Landing, volumeId: string, rows: readonly JobFileRow[], clips: ReadonlyMap<string, MediaKind[]>): Promise<void> {
  for (const r of rows) {
    const { relpath, size, mtime } = r;
    if (r.status !== 'ignored' || r.reason !== 'sidecar' || relpath === null || size === null || mtime === null) continue;
    const taking = clipsOf(landing, volumeId, rows, relpath);
    if (taking !== undefined) await landing.topUp(volumeId, { relpath, size, mtime }, taking, parentKinds(relpath, clips)); // NOSONAR S9382 one sidecar at a time
  }
}
