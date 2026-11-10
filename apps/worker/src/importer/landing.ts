import { and, eq } from 'drizzle-orm';
import { exportResults, jobFiles, jobs, sidecarCopies } from '@aim/core/db';
import type { Db, JobFileRow } from '@aim/core/db';
import { mediaKindOf } from '@aim/core/media';
import type { MediaKind } from '@aim/core/media';
import type { ExporterInstance } from '@aim/core/settings';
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
 * D47); false for a type that does not declare it.
 */
export interface Keepers {
  readonly kinds: ReadonlyMap<MediaKind, readonly string[]>;
  places(instanceId: string, relpath: string): boolean;
}

const MEDIA_KINDS: readonly MediaKind[] = ['photo', 'video', 'audio'];

/** No instance keeps anything: every file stays. */
export const NO_KEEPERS: Keepers = { kinds: new Map(), places: () => false };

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
 * What landed where, read from the database. Answers are kept for the life of the object, so build one per step or per scan.
 */
export class Landing {
  private readonly db: Db;
  private readonly keepers: Keepers;
  private readonly originals = new Map<string, ReadonlySet<string>>();
  private readonly sidecars = new Map<string, ReadonlySet<string>>();

  constructor(db: Db, keepers: Keepers) {
    this.db = db;
    this.keepers = keepers;
  }

  /** The instances that must hold a file of `kind`; none: the file stays (R744). */
  private required(kind: MediaKind): readonly string[] {
    return this.keepers.kinds.get(kind) ?? [];
  }

  /**
   * The instances with a `done` result for the file's ORIGINAL (variant '') in any job of the volume: a Retry's results add to the first
   * job's. A `skipped` result may be a size-only match, a derived file's result is not the original's, and a result from before
   * migration 0014 (variant null) cannot be told from one, so none of these count.
   */
  private doneOriginals(volumeId: string, f: LandingFile): ReadonlySet<string> {
    const key = keyOf(volumeId, f);
    const known = this.originals.get(key);
    if (known !== undefined) return known;
    const found = this.db
      .select({ exporter: exportResults.exporter_id })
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
    const ids = new Set(found.flatMap((r) => (r.exporter === null ? [] : [r.exporter])));
    this.originals.set(key, ids);
    return ids;
  }

  /** Whether the file's own bytes are at every instance that keeps bytes and takes `kind`. */
  original(volumeId: string, f: LandingFile, kind: MediaKind): boolean {
    const required = this.required(kind);
    if (required.length === 0) return false;
    const done = this.doneOriginals(volumeId, f);
    return required.every((id) => done.has(id));
  }

  /**
   * Whether a file with these bytes (an XXH128) was imported and its own bytes landed everywhere (`original`): the proof for a
   * duplicate (C1-03) or a renamed copy matched by its content (RX-11). A row that is a merge member, was found at the destination or
   * only reached a destination as a transform's output is no twin: it was not `imported`, or has no result for its original.
   */
  twin(checksum: string | null, kind: MediaKind): boolean {
    if (checksum === null || checksum === '' || this.required(kind).length === 0) return false;
    const holders = this.db
      .select({ volume: jobs.volume_id, relpath: jobFiles.relpath, size: jobFiles.size, mtime: jobFiles.mtime })
      .from(jobFiles)
      .innerJoin(jobs, eq(jobs.id, jobFiles.job_id))
      .where(and(eq(jobFiles.checksum, checksum), eq(jobFiles.status, 'imported')))
      .all();
    return holders.some(
      (h) => h.volume !== null && h.relpath !== null && h.size !== null && h.mtime !== null && this.original(h.volume, { relpath: h.relpath, size: h.size, mtime: h.mtime }, kind),
    );
  }

  private placedSidecar(volumeId: string, f: LandingFile): ReadonlySet<string> {
    const key = keyOf(volumeId, f);
    const known = this.sidecars.get(key);
    if (known !== undefined) return known;
    const found = this.db
      .select({ exporter: sidecarCopies.exporter_id })
      .from(sidecarCopies)
      .where(and(eq(sidecarCopies.volume_id, volumeId), eq(sidecarCopies.relpath, f.relpath), eq(sidecarCopies.size, f.size), eq(sidecarCopies.mtime, f.mtime)))
      .all();
    const ids = new Set(found.map((r) => r.exporter));
    this.sidecars.set(key, ids);
    return ids;
  }

  /**
   * Whether every instance that keeps bytes, takes any of the clips' `kinds` and can place this sidecar under its config (D47) did place it
   * (R745). An instance that cannot (Immich, restic, a Folder with `sidecars` off for a non-essential file, a drop-in that does not declare
   * `placesSidecar`) does not count. No such instance, or no clip kind: the sidecar stays.
   */
  sidecar(volumeId: string, f: LandingFile, kinds: readonly MediaKind[]): boolean {
    const required = new Set(kinds.flatMap((kind) => this.required(kind)).filter((id) => this.keepers.places(id, f.relpath)));
    if (required.size === 0) return false;
    const placed = this.placedSidecar(volumeId, f);
    return [...required].every((id) => placed.has(id));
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
export function withLanding(db: Db, volumeId: string, rows: readonly JobFileRow[], keepers: Keepers): AfterImportRow[] {
  const landing = new Landing(db, keepers);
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
