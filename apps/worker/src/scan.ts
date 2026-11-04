import { eq } from 'drizzle-orm';
import { importedFileExporters, importedFiles } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { extOf, mediaKindOf } from '@aim/core/media';
import type { SourceFile, SourceSession } from '@aim/core/plugins';
import { compareCodeUnits, isHiddenPath } from './sources/walk.ts';

export type Classification =
  // `only`: a known file, re-run for the job's instances that have no record of it (GC7).
  | { status: 'pending'; only?: string[] }
  | { status: 'ignored'; reason: 'file_type' | 'hidden' | 'sidecar' }
  | { status: 'skipped'; reason: 'already_imported'; previousJobId: number }
  | { status: 'failed'; reason: 'read_error'; error: string };

export interface ScannedFile extends SourceFile {
  classification: Classification;
  ext: string;
  kind: 'photo' | 'video';
  sidecars: string[];
}

export const SIDECAR_EXTENSIONS = new Set(['xmp', 'wav']);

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
 * Every known file of a volume by dedupe key: the instances its per-instance rows name, with the
 * latest of their jobs; a key only in `imported_files` counts for every instance. A missing job is 0.
 */
export function loadImportedKeys(db: Db, volumeId: string): Map<string, ImportedEntry> {
  const recorded = new Map<string, { jobId: number; exporters: Set<string> }>();
  for (const r of db.select().from(importedFileExporters).where(eq(importedFileExporters.volume_id, volumeId)).all()) {
    const key = dedupeKey(r.volume_id, r.relpath, r.size, r.mtime);
    const entry = recorded.get(key) ?? { jobId: 0, exporters: new Set<string>() };
    entry.jobId = Math.max(entry.jobId, r.job_id ?? 0);
    entry.exporters.add(r.exporter_id);
    recorded.set(key, entry);
  }
  const keys = new Map<string, ImportedEntry>(recorded);
  for (const r of db.select().from(importedFiles).where(eq(importedFiles.volume_id, volumeId)).all()) {
    const key = dedupeKey(r.volume_id, r.relpath, r.size, r.mtime);
    if (!keys.has(key)) keys.set(key, { jobId: r.job_id ?? 0, exporters: 'all' });
  }
  return keys;
}

/** What classifying a file needs: the card, the extensions, the known files and the job's instances in order. */
interface ClassifyOptions {
  volumeId: string;
  extensions: Set<string>;
  imported: Map<string, ImportedEntry>;
  instances: readonly string[];
}

/**
 * Pure classification of one file; sidecar handling is layered on top by `scanVolume`. A known file
 * runs only for the job's instances without a record of it (`only`, in the job's order); with none
 * missing it is already imported.
 */
export function classifyFile(f: SourceFile, opts: ClassifyOptions): Classification {
  if (isHiddenPath(f.relpath)) return { status: 'ignored', reason: 'hidden' };
  if (f.readError !== undefined) {
    return { status: 'failed', reason: 'read_error', error: f.readError };
  }
  if (!opts.extensions.has(extOf(f.relpath))) return { status: 'ignored', reason: 'file_type' };
  const entry = opts.imported.get(dedupeKey(opts.volumeId, f.relpath, f.size, f.mtime));
  if (entry === undefined) return { status: 'pending' };
  const { exporters } = entry;
  const only = exporters === 'all' ? [] : opts.instances.filter((id) => !exporters.has(id));
  if (only.length === 0) return { status: 'skipped', reason: 'already_imported', previousJobId: entry.jobId };
  return { status: 'pending', only };
}

/** Lower-cased directory + stem, used to pair sidecars with their media file. */
function stemKey(relpath: string): string {
  const dot = relpath.lastIndexOf('.');
  const slash = relpath.lastIndexOf('/');
  return (dot > slash ? relpath.slice(0, dot) : relpath).toLowerCase();
}

/** True when the top-level directory is DCIM, in any letter case. */
function inDcim(relpath: string): boolean {
  return relpath.split('/')[0]?.toUpperCase() === 'DCIM';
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
 * Media files that can own sidecars, by stem key. The first pending file in relpath order
 * wins, else the first one: a RAW already imported must not take the sidecar of a new JPEG.
 */
function sidecarParents(files: ScannedFile[], extensions: Set<string>): Map<string, ScannedFile> {
  const parents = new Map<string, ScannedFile>();
  for (const f of files) {
    if (!extensions.has(f.ext) || f.classification.status === 'failed') continue;
    if (isHiddenPath(f.relpath)) continue;
    const key = stemKey(f.relpath);
    const current = parents.get(key);
    if (current === undefined || (current.classification.status !== 'pending' && f.classification.status === 'pending')) {
      parents.set(key, f);
    }
  }
  return parents;
}

/** Marks sidecar-type files that share a media file's stem; a pending parent lists them. */
function attachSidecars(files: ScannedFile[], extensions: Set<string>): void {
  const parents = sidecarParents(files, extensions);
  for (const f of files) {
    if (f.classification.status !== 'ignored' || f.classification.reason !== 'file_type') continue;
    if (!SIDECAR_EXTENSIONS.has(f.ext)) continue;
    const parent = parents.get(stemKey(f.relpath));
    if (parent === undefined) continue;
    f.classification = { status: 'ignored', reason: 'sidecar' };
    if (parent.classification.status === 'pending') parent.sidecars.push(f.relpath);
  }
}

/** The listing reports the card root itself (`.`) as unreadable: nothing on the card can be trusted. */
function isRootFailure(f: SourceFile): boolean {
  return f.readError !== undefined && (f.relpath === '.' || f.relpath === '');
}

/**
 * Lists the volume (DCIM only when `requireDcim`), classifies every entry for the job's `instances`
 * and attaches sidecars to their pending parents, a file re-run for some instances included. Output
 * is sorted by relpath. Throws when the card root cannot be read.
 */
export async function scanVolume(
  session: SourceSession,
  opts: {
    requireDcim: boolean;
    extensions: Set<string>;
    sidecars: boolean;
    imported: Map<string, ImportedEntry>;
    instances: readonly string[];
  },
): Promise<ScannedFile[]> {
  const entryOpts = { ...opts, volumeId: session.volumeId };
  const files: ScannedFile[] = [];
  for await (const f of session.list()) {
    if (isRootFailure(f)) throw new Error(`Cannot read the card: ${f.readError}`);
    if (opts.requireDcim && !inDcim(f.relpath)) continue;
    files.push(scanEntry(f, entryOpts));
  }
  files.sort((a, b) => compareCodeUnits(a.relpath, b.relpath));
  if (opts.sidecars) attachSidecars(files, opts.extensions);
  return files;
}
