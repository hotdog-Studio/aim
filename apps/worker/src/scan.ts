import path from 'node:path';
import { and, asc, eq, gt, inArray, isNotNull, lt, or } from 'drizzle-orm';
import { importedFileExporters, importedFiles, jobFiles, jobs, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { extOf, isCameraPath, mediaKindOf } from '@aim/core/media';
import type { MediaKind } from '@aim/core/media';
import type { SourceFile, SourceSession } from '@aim/core/plugins';
import { messageOf } from './errors.ts';
import { hashFile } from './hash.ts';
import { RULES_BY_EXT, pairedExtensions, stemKey } from './scan-pairing.ts';
import type { PairingRule } from './scan-pairing.ts';
import { mayProve, shiftCandidates, shiftedTwin } from './scan-shift.ts';
import type { ShiftIndex } from './scan-shift.ts';
import { isTopLevel, markAllSupport } from './scan-support.ts';
import type { CardShape } from './scan-support.ts';
import { compareCodeUnits, isHiddenPath } from './sources/walk.ts';

export type Classification =
  // `only`: a known file, re-run for the job's instances that have no record of it (GC7).
  | { status: 'pending'; only?: string[] }
  | { status: 'ignored'; reason: 'file_type' | 'hidden' | 'sidecar' | 'support' }
  | { status: 'skipped'; reason: 'already_imported'; previousJobId: number }
  // No exporter instance of the job takes the file's kind (R474); set by the importer, never by the scan.
  | { status: 'skipped'; reason: 'not_taken' }
  | { status: 'failed'; reason: 'read_error'; error: string };

export interface ScannedFile extends SourceFile {
  classification: Classification;
  ext: string;
  kind: MediaKind;
  /**
   * Set on a drop file the scan found to have the bytes of an imported file (R728: a renamed copy matched by its content): its XXH128.
   * The row records it, so the after-import step can look for a file with those bytes that landed everywhere (RX-11, D2).
   */
  contentSum?: string;
  /**
   * Set on a card file the scan found to be an imported one whose time moved by whole quarter-hours (a clock or time-zone change,
   * design 6.5): the time of the remembered row whose checksum its bytes equal. `contentSum` carries the proof's XXH128, and the
   * importer writes the file's own index row from the remembered one (`recordShifted`).
   */
  shiftedFrom?: number;
  /** Set by the importer for a file it lists again because some job imported it under its own key: the checksum that job's row carries (a duplicate's twin has the same bytes). */
  knownSum?: string;
  /** The files that travel with this one (the pairing table, `scan-pairing.ts`), in code-unit order; they may live in other folders. */
  sidecars: string[];
  /** Which of `sidecars` the camera made as a low-resolution copy of this clip; a proxy transform can use it instead of encoding one. */
  cameraProxy?: string;
  /**
   * Set on a support file: one under a camera folder that is neither media nor a sidecar (Sony's MEDIAPRO.XML, P2's
   * LASTCLIP.TXT, an AVCHD playlist). It stays `ignored` / `support` on the Files tab whatever happens to it. `due`: the
   * instances with `copy_all_files` that have no record of it yet, the ones that will copy it (none: nothing copies it).
   */
  support?: { due: readonly string[] };
}

/** Dedupe key for `imported_files` and `imported_file_exporters`: the four key fields joined with NUL. */
export function dedupeKey(volumeId: string, relpath: string, size: number, mtime: number): string {
  return [volumeId, relpath, String(size), String(mtime)].join('\0');
}

/** A known file: the job that last recorded it, and the instances that have it. */
export interface ImportedEntry {
  jobId: number;
  /** `'all'`: in `imported_files` with no per-instance row (indexed before migration 0003). */
  exporters: ReadonlySet<string> | 'all';
}

/**
 * An imported file of a volume as a drop folder's rename finds it (R345, R728): where it was, its job, and its XXH128
 * as `imported_files` recorded it (null when none was: the file is never matched by its content).
 */
export interface ImportedFile {
  relpath: string;
  jobId: number;
  checksum: string | null;
}

/** A volume's known files: by dedupe key, and its imported ones by size and mtime (`sizeMtimeKey`). */
export interface ImportedIndex {
  keys: Map<string, ImportedEntry>;
  /** Every imported file with that size and mtime, in the order `imported_files` lists them: a burst's shots share both. */
  bySizeMtime: Map<string, ImportedFile[]>;
}

/** How many content hashes a worker keeps (`ContentHashes`): a renamed 50 MB file costs a read only until it is dropped from them. */
const CONTENT_HASHES_MAX = 50_000;

/**
 * The XXH128 the scan read for a drop file, by its dedupe key (volume, relpath, size, mtime; R742). A renamed copy that is
 * skipped has no key of its own in the index, so without this every later job would read it again; with it the file is
 * read once per worker run (a restart reads it once more). Nothing is stored in the database. Bounded: the oldest entry
 * goes first.
 */
export class ContentHashes {
  private readonly hashes = new Map<string, string>();
  private readonly max: number;

  constructor(max = CONTENT_HASHES_MAX) {
    this.max = max;
  }

  get size(): number {
    return this.hashes.size;
  }

  get(key: string): string | undefined {
    return this.hashes.get(key);
  }

  set(key: string, xxh128: string): void {
    this.hashes.delete(key); // a re-set file takes the newest place
    this.hashes.set(key, xxh128);
    const oldest = this.hashes.keys().next();
    if (this.hashes.size > this.max && oldest.done !== true) this.hashes.delete(oldest.value);
  }
}

/** The key of `ImportedIndex.bySizeMtime`. */
export const sizeMtimeKey = (size: number, mtime: number): string => `${size}:${mtime}`;

/**
 * Every known file of a volume by dedupe key: the instances its per-instance rows name, with the
 * latest of their jobs; a key only in `imported_files` counts for every instance. A missing job is
 * 0. The same read of `imported_files` gives its files by size and mtime.
 */
export function loadImportedIndex(db: Db, volumeId: string): ImportedIndex {
  const recorded = new Map<string, { jobId: number; exporters: Set<string> }>();
  for (const r of db.select().from(importedFileExporters).where(eq(importedFileExporters.volume_id, volumeId)).all()) {
    const key = dedupeKey(r.volume_id, r.relpath, r.size, r.mtime);
    const entry = recorded.get(key) ?? { jobId: 0, exporters: new Set<string>() };
    entry.jobId = Math.max(entry.jobId, r.job_id ?? 0);
    entry.exporters.add(r.exporter_id);
    recorded.set(key, entry);
  }
  const keys = new Map<string, ImportedEntry>(recorded);
  const bySizeMtime = new Map<string, ImportedFile[]>();
  for (const r of db.select().from(importedFiles).where(eq(importedFiles.volume_id, volumeId)).all()) {
    const key = dedupeKey(r.volume_id, r.relpath, r.size, r.mtime);
    if (!keys.has(key)) keys.set(key, { jobId: r.job_id ?? 0, exporters: 'all' });
    const content = sizeMtimeKey(r.size, r.mtime);
    const candidates = bySizeMtime.get(content) ?? [];
    candidates.push({ relpath: r.relpath, jobId: r.job_id ?? 0, checksum: r.checksum });
    bySizeMtime.set(content, candidates);
  }
  return { keys, bySizeMtime };
}

/** The volume's known files by dedupe key (`loadImportedIndex`). */
export function loadImportedKeys(db: Db, volumeId: string): Map<string, ImportedEntry> {
  return loadImportedIndex(db, volumeId).keys;
}

/**
 * The dedupe keys of the files the volume's jobs before `jobId` listed as ignored, whatever the
 * reason, or as skipped because no exporter takes them (`not_taken`, 406): a drop folder's job lists
 * each such file once (R347). Jobs at or below the volume's `history_floor` (set by Forget history)
 * are not counted, so the next import lists them again.
 */
export function loadListedIgnored(db: Db, volumeId: string, jobId: number): Set<string> {
  const floor = db.select({ floor: volumes.history_floor }).from(volumes).where(eq(volumes.id, volumeId)).get()?.floor ?? 0;
  const rows = db
    .select({ relpath: jobFiles.relpath, size: jobFiles.size, mtime: jobFiles.mtime })
    .from(jobFiles)
    .innerJoin(jobs, eq(jobFiles.job_id, jobs.id))
    .where(
      and(
        eq(jobs.volume_id, volumeId),
        or(eq(jobFiles.status, 'ignored'), and(eq(jobFiles.status, 'skipped'), eq(jobFiles.reason, 'not_taken'))),
        gt(jobFiles.job_id, floor),
        lt(jobFiles.job_id, jobId),
      ),
    )
    .all();
  return new Set(rows.map((r) => dedupeKey(volumeId, r.relpath ?? '', r.size ?? 0, r.mtime ?? 0)));
}

/**
 * The dedupe keys of the files some job of the volume IMPORTED (R724): a `job_files` row with status `imported`,
 * or `skipped` as a `duplicate` (its twin landed: the same bytes). Every job counts, retries included, and no
 * history floor applies. Being in the dedupe index is not enough: a member a merge replaced (`skipped` / `merged`)
 * and a file found at the destination (`skipped` / `at_destination`) are indexed without their own bytes reaching a
 * destination, so the after-import step must not take them. Each key answers the checksum of its row (null: none), the XXH128 of the bytes.
 */
export function loadImportedRows(db: Db, volumeId: string): Map<string, string | null> {
  const rows = db
    .select({ relpath: jobFiles.relpath, size: jobFiles.size, mtime: jobFiles.mtime, checksum: jobFiles.checksum })
    .from(jobFiles)
    .innerJoin(jobs, eq(jobFiles.job_id, jobs.id))
    .where(
      and(
        eq(jobs.volume_id, volumeId),
        or(eq(jobFiles.status, 'imported'), and(eq(jobFiles.status, 'skipped'), eq(jobFiles.reason, 'duplicate'))),
      ),
    )
    .all();
  return new Map(rows.map((r) => [dedupeKey(volumeId, r.relpath ?? '', r.size ?? 0, r.mtime ?? 0), r.checksum]));
}

/**
 * Every XXH128 a card's job rows carry, mapped to each dedupe key it was imported under, in job
 * order and once each (R253): a phone hands over the same bytes with a new modified time on every
 * pick, and each instance's record sits under the key of the upload that exported it. Only
 * imported, partial and at-destination rows count, whose keys the index holds (R251, R25): an
 * already-imported skip or a failed row adds no key of its own.
 */
export function loadImportedHashes(db: Db, volumeId: string): Map<string, string[]> {
  const indexed = or(
    inArray(jobFiles.status, ['imported', 'partial']),
    and(eq(jobFiles.status, 'skipped'), eq(jobFiles.reason, 'at_destination')),
  );
  const rows = db
    .select({ relpath: jobFiles.relpath, size: jobFiles.size, mtime: jobFiles.mtime, checksum: jobFiles.checksum })
    .from(jobFiles)
    .innerJoin(jobs, eq(jobFiles.job_id, jobs.id))
    .where(and(eq(jobs.volume_id, volumeId), indexed, isNotNull(jobFiles.checksum)))
    .orderBy(asc(jobFiles.job_id), asc(jobFiles.id))
    .all();
  const hashes = new Map<string, string[]>();
  for (const r of rows) {
    if (r.checksum === null) continue;
    const key = dedupeKey(volumeId, r.relpath ?? '', r.size ?? 0, r.mtime ?? 0);
    const keys = hashes.get(r.checksum) ?? [];
    if (!keys.includes(key)) keys.push(key);
    hashes.set(r.checksum, keys);
  }
  return hashes;
}

/**
 * What classifying a file needs: the card, the extensions, the known files, the job's instances in
 * order, for an upload the card's hashes (`loadImportedHashes`) and for a drop folder its imported
 * files by size and mtime (`loadImportedIndex`) and the ones whose content the scan found equal (`sameContent`).
 */
interface ClassifyOptions {
  volumeId: string;
  extensions: Set<string>;
  imported: Map<string, ImportedEntry>;
  instances: readonly string[];
  hashes?: Map<string, string[]>;
  bySizeMtime?: Map<string, ImportedFile[]>;
  /** By relpath: the imported file a listed file was found to be a copy of by its bytes, which `scanVolume` reads (R728). */
  sameContent?: ReadonlyMap<string, ImportedFile>;
}

/** One entry for several keys of the same bytes: the instances any of them names (`'all'` if one counts for every instance), the latest job. */
function mergeEntries(entries: readonly ImportedEntry[]): ImportedEntry {
  const jobId = Math.max(...entries.map((e) => e.jobId));
  const exporters = new Set<string>();
  for (const e of entries) {
    if (e.exporters === 'all') return { jobId, exporters: 'all' };
    for (const id of e.exporters) exporters.add(id);
  }
  return { jobId, exporters };
}

/**
 * The index entry for a file: the entries of every key its hash was imported under and of its own
 * key, merged (R253), so an instance that has the bytes under any name counts as having them.
 * Undefined when none of those keys is known.
 */
function knownEntry(f: SourceFile, opts: ClassifyOptions): ImportedEntry | undefined {
  const hashKeys = f.xxh128 === undefined ? [] : (opts.hashes?.get(f.xxh128) ?? []);
  const keys = new Set([...hashKeys, dedupeKey(opts.volumeId, f.relpath, f.size, f.mtime)]);
  const entries = [...keys].flatMap((key) => opts.imported.get(key) ?? []);
  return entries.length === 0 ? undefined : mergeEntries(entries);
}

/**
 * Pure classification of one file; sidecar handling is layered on top by `scanVolume`. A known file
 * (by every key its hash was imported under and its own) runs only for the job's instances without
 * a record of it (`only`, in the job's order); with none missing it is already imported. A file
 * unknown by those keys with the size, mtime and basename of an imported file (`bySizeMtime`) was moved
 * (R345), and one found to have its bytes (`sameContent`, set by `scanVolume`) was renamed (R728): it is classified
 * by that file's record, so it too runs for an instance added since. The size and mtime alone prove nothing: a
 * burst's shots share both (R728).
 */
export function classifyFile(f: SourceFile, opts: ClassifyOptions): Classification {
  if (isHiddenPath(f.relpath)) return { status: 'ignored', reason: 'hidden' };
  if (f.readError !== undefined) {
    return { status: 'failed', reason: 'read_error', error: f.readError };
  }
  if (!opts.extensions.has(extOf(f.relpath))) return { status: 'ignored', reason: 'file_type' };
  const entry = knownEntry(f, opts) ?? renamedEntry(f, opts);
  if (entry === undefined) return { status: 'pending' };
  return classifyKnown(entry, opts.instances);
}

/** A file the index knows by `entry`: already imported, or pending for the job's instances that have no record of it. */
function classifyKnown(entry: ImportedEntry, instances: readonly string[]): Classification {
  const { exporters } = entry;
  const only = exporters === 'all' ? [] : instances.filter((id) => !exporters.has(id));
  if (only.length === 0) return { status: 'skipped', reason: 'already_imported', previousJobId: entry.jobId };
  return { status: 'pending', only };
}

/**
 * The entry of the imported file a moved or renamed one (unknown by its own key) was: among the imported files with its
 * size and mtime, the one with its basename, else the one `scanVolume` found with its bytes (R345, R728). Its
 * per-instance record, so the file still runs for an instance added since its import; the file's job alone (every
 * instance counted) when the index holds no record under that name.
 */
function renamedEntry(f: SourceFile, opts: ClassifyOptions): ImportedEntry | undefined {
  const candidates = opts.bySizeMtime?.get(sizeMtimeKey(f.size, f.mtime)) ?? [];
  const name = path.posix.basename(f.relpath);
  const renamed = candidates.find((c) => path.posix.basename(c.relpath) === name) ?? opts.sameContent?.get(f.relpath);
  if (renamed === undefined) return undefined;
  const record = opts.imported.get(dedupeKey(opts.volumeId, renamed.relpath, f.size, f.mtime));
  return { jobId: renamed.jobId, exporters: record?.exporters ?? 'all' };
}

/** What reading a drop file for its content needs: the session, the job's cancel, the worker's hashes and where a failed read is said. */
interface ContentCheck {
  session: SourceSession;
  signal?: AbortSignal;
  cache?: ContentHashes;
  warn?: (line: string) => void;
}

/**
 * The file's XXH128: the one this worker read before for the same key, else read now through the session and kept (R742).
 * A read that fails says so once through `warn` and gives undefined; under the job's cancel the error is thrown.
 */
async function contentHash(check: ContentCheck, entry: ScannedFile, volumeId: string): Promise<string | undefined> {
  const key = dedupeKey(volumeId, entry.relpath, entry.size, entry.mtime);
  const known = check.cache?.get(key);
  if (known !== undefined) return known;
  try {
    const { xxh128 } = await hashFile(await check.session.materialize(entry, ''), { signal: check.signal });
    check.cache?.set(key, xxh128);
    return xxh128;
  } catch (e) {
    if (check.signal?.aborted === true) throw e;
    check.warn?.(`Could not compare ${entry.relpath} with an earlier import: ${messageOf(e)}; it is imported as new`);
    return undefined;
  }
}

/**
 * For a file the name rule left pending (new by its key, no imported file of its basename with its size and mtime):
 * when an imported file with that size and mtime has a recorded checksum, reads the file once through the session and
 * classifies it again as that file's copy if its XXH128 equals one (R728). An unreadable file stays unmatched, and
 * imports (its export reports the read error); a cancel ends the scan.
 */
async function matchByContent(check: ContentCheck, entry: ScannedFile, opts: ClassifyOptions): Promise<void> {
  if (entry.classification.status !== 'pending' || entry.classification.only !== undefined) return;
  const candidates = (opts.bySizeMtime?.get(sizeMtimeKey(entry.size, entry.mtime)) ?? []).filter((c) => c.checksum !== null);
  if (candidates.length === 0) return;
  const xxh128 = await contentHash(check, entry, opts.volumeId);
  if (xxh128 === undefined) return;
  const twin = candidates.find((c) => c.checksum === xxh128);
  if (twin === undefined) return;
  entry.classification = classifyFile(entry, { ...opts, sameContent: new Map([[entry.relpath, twin]]) });
  entry.contentSum = xxh128;
}

/**
 * For a file no exact key and no name or content rule matched: when the card remembers an imported file with its path and size whose
 * time moved by whole quarter-hours (`shiftCandidates`), reads the file once through the session and takes it for that file only if
 * its XXH128 equals the remembered checksum (design 6.5). Size and time alone prove nothing. Any doubt leaves it pending: no
 * checksum on a remembered row, two remembered rows that disagree (neither costs a read), an unreadable file, a hash that differs.
 * A cancel ends the scan. A match is classified by the remembered row's own record, so the file still runs for an instance added
 * since the import, and carries the proof (`contentSum`) and the time it was remembered at (`shiftedFrom`).
 */
async function matchShifted(check: ContentCheck, entry: ScannedFile, shifted: ShiftIndex, opts: ClassifyOptions): Promise<void> {
  if (entry.classification.status !== 'pending' || entry.classification.only !== undefined) return;
  const candidates = shiftCandidates(shifted, entry);
  if (!mayProve(candidates)) return;
  const xxh128 = await contentHash(check, entry, opts.volumeId);
  if (xxh128 === undefined) return;
  const twin = shiftedTwin(candidates, xxh128);
  if (twin === undefined) return;
  const known = opts.imported.get(dedupeKey(opts.volumeId, entry.relpath, entry.size, twin.mtime)) ?? { jobId: twin.jobId, exporters: 'all' };
  entry.classification = classifyKnown(known, opts.instances);
  entry.contentSum = xxh128;
  entry.shiftedFrom = twin.mtime;
}

/**
 * True for an entry the camera-folders rule keeps: a file under a camera root (`isCameraPath`), or an
 * unreadable directory that is one, which is inventoried as failed rather than dropped unseen.
 */
function inCameraRoots(f: SourceFile): boolean {
  return isCameraPath(f.relpath) || (f.readError !== undefined && isCameraPath(`${f.relpath}/x`));
}

/** One listed entry with its classification, extension and media kind; no sidecars yet. */
function scanEntry(f: SourceFile, opts: ClassifyOptions): ScannedFile {
  const ext = extOf(f.relpath);
  return {
    ...f,
    classification: classifyFile(f, opts),
    ext,
    kind: mediaKindOf(f.relpath),
    sidecars: [],
  };
}

/**
 * Photos and videos that can own sidecars, by stem key (an audio file never does: two takes with one stem are
 * both audio). The first pending file in relpath order wins, else the first one: a RAW already imported must not
 * take the sidecar of a new JPEG.
 */
function sidecarParents(files: ScannedFile[], extensions: Set<string>): Map<string, ScannedFile> {
  const parents = new Map<string, ScannedFile>();
  for (const f of files) {
    if (!extensions.has(f.ext) || f.kind === 'audio' || f.classification.status === 'failed') continue;
    if (isHiddenPath(f.relpath)) continue;
    const key = stemKey(f.relpath);
    const current = parents.get(key);
    if (current === undefined || (current.classification.status !== 'pending' && f.classification.status === 'pending')) {
      parents.set(key, f);
    }
  }
  return parents;
}

/**
 * Whether `f` can pair at all: an ignored file of a paired extension when the `sidecars` option is on, or a pending
 * one (an importable extension) whatever the option says, whose rule says it is still a sidecar (`alsoMedia`): a voice
 * memo beside its photo, a camera proxy beside its clip, is never imported as a file of its own. A rule that is
 * `essential` (a P2 audio channel) pairs a pending file only when `attach` is on: with the clip not listing it, the
 * channel would be lost, so it stays a media file. Every source attaches, an upload's too (D15); the case is for a caller that does not.
 */
function rulesFor(f: ScannedFile, attach: boolean): readonly PairingRule[] {
  const c = f.classification;
  const ignoredType = c.status === 'ignored' && c.reason === 'file_type';
  if (!ignoredType && c.status !== 'pending') return [];
  // A pending file pairs through an `alsoMedia` rule; an essential one only when the clip lists it, else it would go nowhere.
  return (RULES_BY_EXT.get(f.ext) ?? []).filter((rule) => (ignoredType ? attach : rule.alsoMedia && (attach || !rule.essential)));
}

/** The first clip of the first rule that finds one for `f`, with the rule. */
function pairOf(f: ScannedFile, rules: readonly PairingRule[], parents: ReadonlyMap<string, ScannedFile>): { rule: PairingRule; parent: ScannedFile } | undefined {
  const lower = f.relpath.toLowerCase();
  for (const rule of rules) {
    const parent = rule.parents(lower).map((key) => parents.get(key)).find((p) => p !== undefined && p !== f);
    if (parent !== undefined) return { rule, parent };
  }
  return undefined;
}

/**
 * Marks the files the pairing table puts with a clip as sidecars (the browser upload check pairs a pick the same way); a pending clip lists them when `attach` (the
 * sidecars setting) is on, and names the first proxy as its camera proxy. A file of a type that is also media with no
 * clip is left as it is: media. `outside` are entries beyond the camera roots that may still pair with a clip inside
 * them (a Blackmagic card keeps its `.sidecar` at the top level); the ones that did are returned.
 */
export function attachSidecars(files: ScannedFile[], extensions: Set<string>, attach: boolean, outside: ScannedFile[] = []): ScannedFile[] {
  const parents = sidecarParents(files, extensions);
  const paired: ScannedFile[] = [];
  const strays = new Set(outside);
  const candidates = outside.length === 0 ? files : [...files, ...outside].sort((a, b) => compareCodeUnits(a.relpath, b.relpath));
  for (const f of candidates) {
    const found = pairOf(f, rulesFor(f, attach), parents);
    if (found === undefined) continue;
    f.classification = { status: 'ignored', reason: 'sidecar' };
    if (strays.has(f)) paired.push(f);
    if (attach && found.parent.classification.status === 'pending') {
      found.parent.sidecars.push(f.relpath);
      if (found.rule.role === 'proxy') found.parent.cameraProxy ??= f.relpath;
    }
  }
  return paired;
}

/**
 * The instances in `copying` (those with `copy_all_files`) that have no record of `f`: all of them for a file nobody
 * imported, the rest for a known one (a second import of the card finds none, a new instance finds itself).
 */
function dueInstances(f: SourceFile, copying: readonly string[], opts: ClassifyOptions): string[] {
  const exporters = knownEntry(f, opts)?.exporters;
  if (exporters === 'all') return [];
  return copying.filter((id) => exporters?.has(id) !== true);
}

/**
 * A top-level file outside the camera roots whose extension some pairing rule matches: it is kept aside, and joins the
 * scan only if it turns out to belong to a clip inside them (a Blackmagic card's `.sidecar`, whose name no root holds).
 */
function couldPairInside(f: SourceFile): boolean {
  return f.readError === undefined && isTopLevel(f) && pairedExtensions.has(extOf(f.relpath));
}

/** The entries outside the camera roots a camera-folders scan keeps aside. */
interface Aside {
  /** Those that may pair with a clip inside the roots (a Blackmagic `.sidecar`). */
  outside: ScannedFile[];
  /** Every top-level regular file, listed only as support (R522). */
  topLevel: ScannedFile[];
}

/** Keeps a top-level regular file outside the camera roots aside; anything deeper, or unreadable, is not listed. */
function keepAside(f: SourceFile, opts: ClassifyOptions, aside: Aside): void {
  if (f.readError !== undefined || !isTopLevel(f)) return;
  const entry = scanEntry(f, opts);
  aside.topLevel.push(entry);
  if (couldPairInside(f)) aside.outside.push(entry);
}

/** The listing reports the card root itself (`.`) as unreadable: nothing on the card can be trusted. */
function isRootFailure(f: SourceFile): boolean {
  return f.readError !== undefined && (f.relpath === '.' || f.relpath === '');
}

/**
 * Lists the volume (only the camera roots when `requireDcim`, which the caller sets only for a
 * source that has camera folders: a drop folder or an upload is scanned whole), classifies every entry for the job's `instances` and
 * attaches sidecars to their pending parents, a file re-run for some instances included. Only a
 * drop folder's scan finds a moved file by `bySizeMtime` (R345) and a renamed copy by its content (R728), reading the
 * file under `signal` (once per worker run: `hashCache`) only when its size and mtime match an imported file of another basename that has a checksum.
 * A file of any session with a `root` whose path and size match an imported file of the card whose time moved by whole quarter-hours
 * (`shifted`, design 6.5) is read the same way and is already imported only when its bytes are that file's.
 * Output is sorted by relpath. Throws when the card root cannot be read.
 */
export async function scanVolume(
  session: SourceSession,
  opts: {
    requireDcim: boolean;
    extensions: Set<string>;
    sidecars: boolean;
    imported: Map<string, ImportedEntry>;
    instances: readonly string[];
    hashes?: Map<string, string[]>;
    bySizeMtime?: Map<string, ImportedFile[]>;
    /** The job's cancel: a drop folder's content check stops under it. */
    signal?: AbortSignal;
    /** The worker's content hashes (R742): a file read in an earlier job is not read again. */
    hashCache?: ContentHashes;
    /**
     * A card's remembered imported files (`loadShiftIndex`): set, a file of a session with a `root` whose time moved by whole quarter-hours
     * from a remembered one of its path and size is read once and counted as imported when its bytes are that file's (design 6.5).
     * Unset (a retry's scan), the rule is off.
     */
    shifted?: ShiftIndex;
    /** Where a drop file that could not be read for its content is said (a job-log warning). */
    warn?: (line: string) => void;
    /**
     * Set to mark the support files (R482): the job's instances with `copy_all_files`, possibly none. Unset (an upload
     * has no camera folders), a file under a camera root that nothing claimed stays `file_type`.
     */
    supportInstances?: readonly string[];
    /**
     * The scan runs without the camera-folders rule on a card that has camera folders ("Only camera folders" is off):
     * every non-hidden file nothing claimed is then a support file, so a card-mirror copy is byte-complete (decision 3).
     */
    wholeTree?: boolean;
  },
): Promise<ScannedFile[]> {
  const bySizeMtime = session.kind === 'drop' ? opts.bySizeMtime : undefined;
  const entryOpts = { ...opts, volumeId: session.volumeId, bySizeMtime };
  // One read per file even without the worker's cache: a drop file the name and content rule left pending may meet the time rule next.
  const check: ContentCheck = { session, signal: opts.signal, cache: opts.hashCache ?? new ContentHashes(), warn: opts.warn };
  const shifted = session.root === undefined ? undefined : opts.shifted;
  const files: ScannedFile[] = [];
  const aside: Aside = { outside: [], topLevel: [] };
  const shape: CardShape = { wholeTree: opts.wholeTree === true && !opts.requireDcim, nested: session.kind === 'drop' };
  for await (const f of session.list(opts.signal)) {
    if (isRootFailure(f)) throw new Error(`Cannot read the card: ${f.readError}`);
    if (opts.requireDcim && !inCameraRoots(f)) {
      keepAside(f, entryOpts, aside);
      continue;
    }
    const entry = scanEntry(f, entryOpts);
    if (bySizeMtime !== undefined) await matchByContent(check, entry, entryOpts); // NOSONAR S9382: one candidate file at a time keeps the reads sequential
    if (shifted !== undefined) await matchShifted(check, entry, shifted, entryOpts); // NOSONAR S9382: one candidate file at a time keeps the reads sequential
    files.push(entry);
  }
  files.sort((a, b) => compareCodeUnits(a.relpath, b.relpath));
  const joined = attachSidecars(files, opts.extensions, opts.sidecars, aside.outside);
  const copying = opts.supportInstances;
  const asSupport = copying === undefined ? [] : markAllSupport(files, aside.topLevel, (f) => dueInstances(f, copying, entryOpts), shape);
  const extra = [...joined, ...asSupport];
  return extra.length === 0 ? files : [...files, ...extra].sort((a, b) => compareCodeUnits(a.relpath, b.relpath));
}
