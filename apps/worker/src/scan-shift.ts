import { and, eq } from 'drizzle-orm';
import { importedFileExporters, importedFiles, jobFiles } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { SourceFile } from '@aim/core/plugins';

/**
 * A card's history across a clock or time-zone change (design 6.5). A FAT card stores local time with no zone, so a PC that
 * reads it with another zone offset than the one it read it with before sees every file's modified time moved by a whole
 * number of quarter-hours; the dedupe key (card, path, size, mtime) then no longer matches and the whole card would import
 * again. A file that matches a remembered one in card, path and size and whose time moved so is read, hashed and counted as
 * imported only when its xxh128 equals the remembered checksum: size and time alone would be a data-safety hole (a re-used
 * name with a fixed-size RAW). This file holds the pieces apart from the scan: which time differences count, which
 * remembered rows may stand for a file, and the second index row written after the proof.
 */

/** Zone offsets move in quarter-hours (a +5:45 zone is the finest one). */
export const SHIFT_STEP_MS = 900_000;
/** 26 hours: a zone change of up to 14 h either way, a day's date line, and a clock change besides. */
export const SHIFT_MAX_MS = 93_600_000;

/** Whether two times of one file differ by a clock or zone change: a non-zero, whole number of quarter-hours, at most 26 h either way. */
export function isClockShift(deltaMs: number): boolean {
  return Number.isFinite(deltaMs) && deltaMs !== 0 && Math.abs(deltaMs) <= SHIFT_MAX_MS && deltaMs % SHIFT_STEP_MS === 0;
}

/** A remembered file as the rule sees it: its time, the job that imported it and the XXH128 its row carries (null: none, the file is never matched). */
export interface ShiftRow {
  mtime: number;
  jobId: number;
  checksum: string | null;
}

/** A card's remembered files by path and size (`shiftKey`), newest time first. */
export type ShiftIndex = ReadonlyMap<string, readonly ShiftRow[]>;

export const shiftKey = (relpath: string, size: number): string => `${relpath}\0${size}`;

/**
 * The files a card's jobs IMPORTED, as `imported_files` remembers them: only a dedupe-index row whose OWN `job_files` row (same job,
 * path, size and time) is `imported` stands for a file (the proof earlier rulings settled on: R724, R728, C1-03). The index also holds
 * a merge member, a file found at the destination, a duplicate and a re-recognised file under a time of their own, none of which
 * records that this file's own bytes were imported; a row with no job is no record at all. A row with no checksum is listed with
 * `null`, so the scan can refuse on it.
 */
export function loadShiftIndex(db: Db, volumeId: string): ShiftIndex {
  const rows = db
    .select({ relpath: importedFiles.relpath, size: importedFiles.size, mtime: importedFiles.mtime, jobId: importedFiles.job_id, checksum: importedFiles.checksum })
    .from(importedFiles)
    .innerJoin(
      jobFiles,
      and(
        eq(jobFiles.job_id, importedFiles.job_id),
        eq(jobFiles.relpath, importedFiles.relpath),
        eq(jobFiles.size, importedFiles.size),
        eq(jobFiles.mtime, importedFiles.mtime),
        eq(jobFiles.status, 'imported'),
      ),
    )
    .where(eq(importedFiles.volume_id, volumeId))
    .all();
  const index = new Map<string, Map<number, ShiftRow>>();
  for (const r of rows) {
    if (r.jobId === null) continue;
    const key = shiftKey(r.relpath, r.size);
    const byTime = index.get(key) ?? new Map<number, ShiftRow>();
    byTime.set(r.mtime, { mtime: r.mtime, jobId: r.jobId, checksum: r.checksum });
    index.set(key, byTime);
  }
  return new Map([...index].map(([key, byTime]) => [key, [...byTime.values()].sort((a, b) => b.mtime - a.mtime)]));
}

/**
 * The remembered rows a listed file may be the same file as: its path and size, a time that moved by a clock shift. Empty for a file the
 * index has no such row for (no read is needed to know it is new).
 */
export function shiftCandidates(index: ShiftIndex, f: SourceFile): readonly ShiftRow[] {
  return (index.get(shiftKey(f.relpath, f.size)) ?? []).filter((row) => isClockShift(f.mtime - row.mtime));
}

/**
 * Whether the candidates could prove a file at all: some, each with a checksum, all the same checksum (the same file remembered at
 * two times after an earlier clock change). A candidate that disagrees, or has none, is a doubt, and any doubt is a new file; this is
 * decided before the file is read, so a doubtful file costs no read.
 */
export function mayProve(candidates: readonly ShiftRow[]): boolean {
  const [first] = candidates;
  return first?.checksum !== undefined && first.checksum !== null && candidates.every((c) => c.checksum === first.checksum);
}

/** The row that proves the file, given its XXH128: the first candidate when the candidates may prove it and the hash equals their checksum; else undefined (the file stays pending). */
export function shiftedTwin(candidates: readonly ShiftRow[], xxh128: string): ShiftRow | undefined {
  return mayProve(candidates) && candidates[0]?.checksum === xxh128 ? candidates[0] : undefined;
}

/** A file the scan recognised: its own key now, and the time of the remembered row that proved it. */
export interface ShiftedFile {
  relpath: string;
  size: number;
  mtime: number;
  shiftedFrom: number;
}

/**
 * Writes the second index row of each recognised file: the remembered row copied under the file's new time (its job, its time of
 * import, its checksum and body), and the instance records of the remembered row under it too, so the next plug is an exact-key hit
 * that gives the file the same instances it had, and reads nothing. Written only after the hash matched (the caller passes the
 * proven files), in one transaction, and never over a row that is there. A remembered row that has gone (a Forget history since
 * the scan) writes nothing. Returns how many index rows it wrote. It writes no `job_files` row and changes no other file.
 */
export function recordShifted(db: Db, volumeId: string, files: readonly ShiftedFile[]): number {
  return db.transaction((tx) => {
    let written = 0;
    for (const f of files) {
      const from = and(eq(importedFiles.volume_id, volumeId), eq(importedFiles.relpath, f.relpath), eq(importedFiles.size, f.size), eq(importedFiles.mtime, f.shiftedFrom));
      const row = tx.select().from(importedFiles).where(from).get();
      if (row === undefined) continue;
      written += tx.insert(importedFiles).values({ ...row, mtime: f.mtime }).onConflictDoNothing().run().changes;
      const instances = tx
        .select()
        .from(importedFileExporters)
        .where(and(eq(importedFileExporters.volume_id, volumeId), eq(importedFileExporters.relpath, f.relpath), eq(importedFileExporters.size, f.size), eq(importedFileExporters.mtime, f.shiftedFrom)))
        .all();
      for (const r of instances) tx.insert(importedFileExporters).values({ ...r, mtime: f.mtime }).onConflictDoNothing().run();
    }
    return written;
  });
}
