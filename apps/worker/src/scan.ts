import { eq } from 'drizzle-orm';
import { importedFiles } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { SourceFile, SourceSession } from '@aim/core/plugins';
import { isHiddenPath } from './sources/walk.ts';

export type Classification =
  | { status: 'pending' }
  | { status: 'ignored'; reason: 'file_type' | 'hidden' | 'sidecar' }
  | { status: 'skipped'; reason: 'already_imported'; previousJobId: number }
  | { status: 'failed'; reason: 'read_error'; error: string };

export interface ScannedFile extends SourceFile {
  classification: Classification;
  ext: string;
  kind: 'photo' | 'video';
  sidecars: string[];
}

export const VIDEO_EXTENSIONS = new Set(['mp4', 'mov', 'mts', 'm2ts', 'insv', 'avi', 'mkv', '3gp']);
export const SIDECAR_EXTENSIONS = new Set(['xmp', 'wav']);

/** Lower-cased text after the last '.' of the basename, or '' when there is none. */
export function extOf(relpath: string): string {
  const base = relpath.slice(relpath.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot === -1 ? '' : base.slice(dot + 1).toLowerCase();
}

/** Dedupe key for `imported_files`: the four key fields joined with NUL. */
export function dedupeKey(volumeId: string, relpath: string, size: number, mtime: number): string {
  return [volumeId, relpath, String(size), String(mtime)].join('\0');
}

/** Loads every imported-file key of a volume, mapped to the job that imported it (0 if unknown). */
export function loadImportedKeys(db: Db, volumeId: string): Map<string, number> {
  const rows = db.select().from(importedFiles).where(eq(importedFiles.volume_id, volumeId)).all();
  return new Map(
    rows.map((r) => [dedupeKey(r.volume_id, r.relpath, r.size, r.mtime), r.job_id ?? 0]),
  );
}

/** Pure classification of one file; sidecar handling is layered on top by `scanVolume`. */
export function classifyFile(
  f: SourceFile,
  opts: { volumeId: string; extensions: Set<string>; imported: Map<string, number> },
): Classification {
  if (isHiddenPath(f.relpath)) return { status: 'ignored', reason: 'hidden' };
  if (f.readError !== undefined) {
    return { status: 'failed', reason: 'read_error', error: f.readError };
  }
  if (!opts.extensions.has(extOf(f.relpath))) return { status: 'ignored', reason: 'file_type' };
  const previousJobId = opts.imported.get(dedupeKey(opts.volumeId, f.relpath, f.size, f.mtime));
  if (previousJobId !== undefined) {
    return { status: 'skipped', reason: 'already_imported', previousJobId };
  }
  return { status: 'pending' };
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Lower-cased directory + stem, used to pair sidecars with their media file. */
function stemKey(relpath: string): string {
  const dot = relpath.lastIndexOf('.');
  const slash = relpath.lastIndexOf('/');
  return (dot > slash ? relpath.slice(0, dot) : relpath).toLowerCase();
}

/**
 * Lists the volume (DCIM only when `requireDcim`), classifies every entry and attaches sidecars
 * to their pending parents. Output is sorted by relpath.
 */
export async function scanVolume(
  session: SourceSession,
  opts: {
    requireDcim: boolean;
    extensions: Set<string>;
    sidecars: boolean;
    imported: Map<string, number>;
  },
): Promise<ScannedFile[]> {
  const files: ScannedFile[] = [];
  for await (const f of session.list()) {
    if (opts.requireDcim && f.relpath.split('/')[0]?.toUpperCase() !== 'DCIM') continue;
    const ext = extOf(f.relpath);
    files.push({
      ...f,
      classification: classifyFile(f, { ...opts, volumeId: session.volumeId }),
      ext,
      kind: VIDEO_EXTENSIONS.has(ext) ? 'video' : 'photo',
      sidecars: [],
    });
  }
  files.sort((a, b) => compare(a.relpath, b.relpath));

  if (opts.sidecars) {
    const parents = new Map<string, ScannedFile>();
    for (const f of files) {
      if (opts.extensions.has(f.ext) && f.classification.status !== 'failed') {
        if (!isHiddenPath(f.relpath)) {
          const key = stemKey(f.relpath);
          if (!parents.has(key)) parents.set(key, f);
        }
      }
    }
    for (const f of files) {
      if (f.classification.status !== 'ignored' || f.classification.reason !== 'file_type')
        continue;
      if (!SIDECAR_EXTENSIONS.has(f.ext)) continue;
      const parent = parents.get(stemKey(f.relpath));
      if (parent === undefined) continue;
      f.classification = { status: 'ignored', reason: 'sidecar' };
      if (parent.classification.status === 'pending') parent.sidecars.push(f.relpath);
    }
  }
  return files;
}
