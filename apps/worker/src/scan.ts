import { and, asc, eq, gt, inArray, isNotNull, lt, or } from 'drizzle-orm';
import { importedFileExporters, importedFiles, jobFiles, jobs, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { extOf, isCameraPath, mediaKindOf } from '@aim/core/media';
import type { MediaKind } from '@aim/core/media';
import type { SourceFile, SourceSession } from '@aim/core/plugins';
import { RULES_BY_EXT, pairedExtensions, stemKey } from './scan-pairing.ts';
import type { PairingRule } from './scan-pairing.ts';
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

/** An imported file of a volume as a drop folder's rename finds it (R345): where it was, and its job. */
export interface ImportedFile {
  relpath: string;
  jobId: number;
}

/** A volume's known files: by dedupe key, and its imported ones by size and mtime (`sizeMtimeKey`). */
export interface ImportedIndex {
  keys: Map<string, ImportedEntry>;
  /** Of two imported files with the same size and mtime, the first `imported_files` lists. */
  bySizeMtime: Map<string, ImportedFile>;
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
  const bySizeMtime = new Map<string, ImportedFile>();
  for (const r of db.select().from(importedFiles).where(eq(importedFiles.volume_id, volumeId)).all()) {
    const key = dedupeKey(r.volume_id, r.relpath, r.size, r.mtime);
    if (!keys.has(key)) keys.set(key, { jobId: r.job_id ?? 0, exporters: 'all' });
    const content = sizeMtimeKey(r.size, r.mtime);
    if (!bySizeMtime.has(content)) bySizeMtime.set(content, { relpath: r.relpath, jobId: r.job_id ?? 0 });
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
 * files by size and mtime (`loadImportedIndex`).
 */
interface ClassifyOptions {
  volumeId: string;
  extensions: Set<string>;
  imported: Map<string, ImportedEntry>;
  instances: readonly string[];
  hashes?: Map<string, string[]>;
  bySizeMtime?: Map<string, ImportedFile>;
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
 * unknown by those keys with the size and mtime of an imported file (`bySizeMtime`) was renamed
 * (R345): it is classified by that file's record, so it too runs for an instance added since.
 */
export function classifyFile(f: SourceFile, opts: ClassifyOptions): Classification {
  if (isHiddenPath(f.relpath)) return { status: 'ignored', reason: 'hidden' };
  if (f.readError !== undefined) {
    return { status: 'failed', reason: 'read_error', error: f.readError };
  }
  if (!opts.extensions.has(extOf(f.relpath))) return { status: 'ignored', reason: 'file_type' };
  const entry = knownEntry(f, opts) ?? renamedEntry(f, opts);
  if (entry === undefined) return { status: 'pending' };
  const { exporters } = entry;
  const only = exporters === 'all' ? [] : opts.instances.filter((id) => !exporters.has(id));
  if (only.length === 0) return { status: 'skipped', reason: 'already_imported', previousJobId: entry.jobId };
  return { status: 'pending', only };
}

/**
 * The entry of the imported file a renamed one (unknown by its own key) was, found by size and
 * mtime (R345): its per-instance record, so the file still runs for an instance added since its
 * import; the file's job alone (every instance counted) when the index holds no record under that name.
 */
function renamedEntry(f: SourceFile, opts: ClassifyOptions): ImportedEntry | undefined {
  const renamed = opts.bySizeMtime?.get(sizeMtimeKey(f.size, f.mtime));
  if (renamed === undefined) return undefined;
  const record = opts.imported.get(dedupeKey(opts.volumeId, renamed.relpath, f.size, f.mtime));
  return { jobId: renamed.jobId, exporters: record?.exporters ?? 'all' };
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
 * `essential` (a P2 audio channel) pairs a pending file only when `attach` is on: an upload lists none, and the channel
 * would be lost, so there it stays a media file.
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

/** A file at the volume's top level, beside its folders. */
const isTopLevel = (f: SourceFile): boolean => !f.relpath.includes('/');

/**
 * Whether the volume has a camera root at its top level (a folder of `CAMERA_ROOTS`, or a RED `.RDM` folder): only then are
 * its top-level files part of the card (R522), like a P2 card's `LASTCLIP.TXT` beside `CONTENTS`.
 */
const hasTopLevelRoot = (files: readonly SourceFile[]): boolean => files.some((f) => !isTopLevel(f) && isCameraPath(f.relpath));

/**
 * The folder holding the camera root that `relpath` lies under, below the volume's top level: a card copied into a drop
 * folder's subfolder (`holiday/DCIM/…`) has `holiday` for its top level (decision 4). Undefined when no folder above the file
 * holds a root, and for a file under a root at the volume's own top level.
 */
function nestedCardBase(relpath: string): string | undefined {
  const segments = relpath.split('/');
  for (let at = 1; at < segments.length - 1; at++) {
    if (isCameraPath(segments.slice(at).join('/'))) return segments.slice(0, at).join('/');
  }
  return undefined;
}

/** The folder a file is in (`.` is not used: a top-level file has none). */
const folderOfPath = (relpath: string): string => relpath.slice(0, Math.max(relpath.lastIndexOf('/'), 0));

/**
 * What puts a file in its card, so an unclaimed one is support: the camera roots, the volume's top-level files when it has a
 * root there (R522), and for a drop folder the files under, and beside, a root below its top level (decision 4).
 */
function cardMembership(files: readonly ScannedFile[], nested: boolean): (f: ScannedFile) => boolean {
  const topLevel = hasTopLevelRoot(files);
  const bases = new Set(nested ? files.flatMap((f) => nestedCardBase(f.relpath) ?? []) : []);
  return (f) =>
    isCameraPath(f.relpath) ||
    (topLevel && isTopLevel(f)) ||
    (nested && (nestedCardBase(f.relpath) !== undefined || bases.has(folderOfPath(f.relpath))));
}

/**
 * Marks the files that belong to the card (`inCard`) that nothing else claimed (still `ignored` / `file_type` after the
 * sidecars were attached: not media, not a sidecar, not hidden) as support (R482). They stay `ignored`; `support.due` says
 * which of the instances that copy every file (`copying`) still lack them.
 */
function markSupport(files: ScannedFile[], copying: readonly string[], opts: ClassifyOptions, inCard: (f: ScannedFile) => boolean): void {
  for (const f of files) {
    const c = f.classification;
    if (c.status !== 'ignored' || c.reason !== 'file_type' || !inCard(f)) continue;
    f.classification = { status: 'ignored', reason: 'support' };
    f.support = { due: dueInstances(f, copying, opts) };
  }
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

/** How a scan decides what is part of the card. */
interface CardShape {
  /** With "Only camera folders" off, every file of the card is (decision 3). */
  wholeTree: boolean;
  /** A drop folder: a subfolder holding a camera root is a card of its own (decision 4). */
  nested: boolean;
}

/**
 * The support pass over a finished scan: the files in the camera roots, and, when the volume has a camera root at its
 * top level, the top-level files beside them; with `wholeTree` every file. Returns the aside entries that turned out to be
 * support (they join the scan).
 */
function markAllSupport(files: ScannedFile[], topLevel: ScannedFile[], copying: readonly string[], opts: ClassifyOptions, shape: CardShape): ScannedFile[] {
  if (shape.wholeTree) {
    markSupport(files, copying, opts, () => true);
    return [];
  }
  const inCard = cardMembership(files, shape.nested);
  markSupport(files, copying, opts, inCard);
  if (!hasTopLevelRoot(files)) return [];
  markSupport(topLevel, copying, opts, () => true);
  return topLevel.filter((f) => f.support !== undefined);
}

/** The listing reports the card root itself (`.`) as unreadable: nothing on the card can be trusted. */
function isRootFailure(f: SourceFile): boolean {
  return f.readError !== undefined && (f.relpath === '.' || f.relpath === '');
}

/**
 * Lists the volume (only the camera roots when `requireDcim`, which the caller sets only for a
 * source that has camera folders: a drop folder or an upload is scanned whole), classifies every entry for the job's `instances` and
 * attaches sidecars to their pending parents, a file re-run for some instances included. Only a
 * drop folder's scan finds a renamed file by `bySizeMtime` (R345). Output is sorted by relpath.
 * Throws when the card root cannot be read.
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
    bySizeMtime?: Map<string, ImportedFile>;
    /**
     * Set to mark the support files (R482): the job's instances with `copy_all_files`, possibly none. Unset (an upload
     * sends one file at a time and has no camera folders), a file under a camera root that nothing claimed stays `file_type`.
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
  const files: ScannedFile[] = [];
  const aside: Aside = { outside: [], topLevel: [] };
  const shape: CardShape = { wholeTree: opts.wholeTree === true && !opts.requireDcim, nested: session.kind === 'drop' };
  for await (const f of session.list()) {
    if (isRootFailure(f)) throw new Error(`Cannot read the card: ${f.readError}`);
    if (!opts.requireDcim || inCameraRoots(f)) files.push(scanEntry(f, entryOpts));
    else keepAside(f, entryOpts, aside);
  }
  files.sort((a, b) => compareCodeUnits(a.relpath, b.relpath));
  const joined = attachSidecars(files, opts.extensions, opts.sidecars, aside.outside);
  const asSupport = opts.supportInstances === undefined ? [] : markAllSupport(files, aside.topLevel, opts.supportInstances, entryOpts, shape);
  const extra = [...joined, ...asSupport];
  return extra.length === 0 ? files : [...files, ...extra].sort((a, b) => compareCodeUnits(a.relpath, b.relpath));
}
