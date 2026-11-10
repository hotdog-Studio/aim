import { and, eq, isNotNull } from 'drizzle-orm';
import pLimit from 'p-limit';
import { importedFiles, jobFiles } from '@aim/core/db';
import type { MediaFile } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';
import { hashFile } from '../hash.ts';
import { sidecarCounter } from './export.ts';
import { countedFiles, indexImported, isSupport, updateJob } from './state.ts';
import type { JobState, MountedCard, PendingFile } from './state.ts';

/**
 * Identical dual-slot content is skipped (Decision 5, R545). A camera with two card slots may write every shot to both, and
 * the two copies arrive as two files with names the card does not tie together. A file whose xxh128 matches a file already
 * imported from the same camera body, in this job or an earlier one, is `skipped` / `duplicate` at every destination: no
 * exporter is given it, so nothing has to be removed afterwards.
 *
 * Only a pair of equal size can be identical, so only such files are ever read for the check: a file with a same-size
 * partner in the job, or a same-size row of its body in the dedupe index that holds a checksum. A downloaded file is read
 * from the work dir, a card's from the card, once; the camera itself is never read a second time.
 */

type Dated = PendingFile & { media: MediaFile };

/** A same-body, same-size file an earlier job indexed with its checksum. */
interface Earlier {
  readonly relpath: string;
  readonly job: number | null;
  readonly checksum: string;
}

/** The files the check looks at: dated, not settled, no support file, not a retried or known file (those were checked or are imported). */
const checkable = (st: JobState): Dated[] =>
  st.pending
    .filter((p): p is Dated => p.media !== undefined && p.final === undefined && !isSupport(p) && p.retry === undefined && p.only === undefined)
    .sort((a, b) => (a.scanned.relpath < b.scanned.relpath ? -1 : Number(a.scanned.relpath > b.scanned.relpath)));

/**
 * Which files of the job can be twins: the same size and the same body. One job is one camera (a card has one reader, a PTP
 * job spans both slots), so a file with no body is a twin of another with none (R552); across jobs only a serial matches.
 */
const groupKey = (p: Dated): string => `${p.media.body ?? ''}\n${p.media.size}`;

/**
 * The rows of the dedupe index holding the file's body and size with a checksum, other than the file itself, whose own `job_files` row
 * is `imported` (C1-03): the index also holds a merge member and a file found at the destination, whose bytes reached no destination,
 * so a file identical to one of those is a new file, not a duplicate.
 */
function earlierRows(st: JobState, p: Dated): Earlier[] {
  const { body } = p.media;
  if (body === undefined) return [];
  return st.deps.db
    .select({ volume_id: importedFiles.volume_id, relpath: importedFiles.relpath, job_id: importedFiles.job_id, checksum: importedFiles.checksum })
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
    .where(and(eq(importedFiles.body, body), eq(importedFiles.size, p.scanned.size), isNotNull(importedFiles.checksum)))
    .all()
    .filter((r) => r.volume_id !== st.job.volumeId || r.relpath !== p.scanned.relpath)
    .map((r) => ({ relpath: r.relpath, job: r.job_id, checksum: r.checksum ?? '' }));
}

/** The file's xxh128: the one it already carries (an upload's manifest), else read from where it can be read. */
async function readHash(st: JobState, p: Dated): Promise<string | undefined> {
  if (p.media.checksum !== undefined) return p.media.checksum;
  try {
    p.hash = (await hashFile(p.media.path, { signal: st.token.signal })).xxh128;
    return p.hash;
  } catch (e) {
    // The exporters meet the same unreadable file and report it; here it is only not compared.
    if (!st.token.cancelled) st.log('warn', `Could not compare ${p.scanned.relpath} with other files: ${messageOf(e)}`);
    return undefined;
  }
}

/** Skips the file: its row names the twin, its key enters the dedupe index with the checksum, and no exporter is given it. */
function skipDuplicate(st: JobState, p: Dated, hash: string, twin: { of: string; job?: number; twin?: PendingFile }): void {
  p.duplicate = twin;
  p.final = 'skipped';
  p.hash ??= hash;
  const name = twin.job === undefined ? twin.of : `${twin.of} (job ${twin.job})`;
  st.deps.db
    .update(jobFiles)
    .set({ status: 'skipped', reason: 'duplicate', error: name, previous_job_id: twin.job ?? null, checksum: hash })
    .where(eq(jobFiles.id, p.rowId))
    .run();
  // The twin of this job may still fail: the duplicate is indexed at the finish, once it landed. An earlier job's file did.
  if (twin.twin === undefined) indexImported(st, p);
}

/** Hashes the candidates a few at a time (the reads share a disk); a cancel stops the rest. */
async function hashCandidates(st: JobState, files: readonly Dated[]): Promise<Map<Dated, string>> {
  const limit = pLimit(2);
  const hashes = new Map<Dated, string>();
  await Promise.all(
    files.map((p) =>
      limit(async () => {
        if (st.token.cancelled) return;
        const hash = await readHash(st, p);
        if (hash !== undefined) hashes.set(p, hash);
      }),
    ),
  );
  return hashes;
}

/**
 * Runs once per job after the dates and before the transforms and exporters (R545). The first of a pair by relpath is
 * kept; the others are skipped, naming it. A file identical to one an earlier job imported names that job.
 */
export async function duplicatesPhase(st: JobState, card: MountedCard): Promise<void> {
  const files = checkable(st);
  const groups = Map.groupBy(files, (p) => groupKey(p));
  const hasTwin = (p: Dated): boolean => (groups.get(groupKey(p))?.length ?? 0) > 1;
  const earlier = new Map(files.map((p) => [p, earlierRows(st, p)]));
  const candidates = files.filter((p) => hasTwin(p) || (earlier.get(p)?.length ?? 0) > 0);
  if (candidates.length === 0 || st.token.cancelled) return;
  const hashes = await hashCandidates(st, candidates);
  if (st.token.cancelled) return;
  const seen = new Map<string, Dated>();
  for (const p of candidates) {
    const hash = hashes.get(p);
    if (hash === undefined) continue;
    const old = earlier.get(p)?.find((r) => r.checksum === hash);
    if (old !== undefined) {
      skipDuplicate(st, p, hash, { of: old.relpath, ...(old.job === null ? {} : { job: old.job }) });
      continue;
    }
    const key = `${groupKey(p)}\n${hash}`;
    const twin = seen.get(key);
    if (twin === undefined) seen.set(key, p);
    else skipDuplicate(st, p, hash, { of: twin.scanned.relpath, twin });
  }
  reportSkipped(st, card);
}

/** One log line, and the job's totals without the bytes that will not move. */
function reportSkipped(st: JobState, card: MountedCard): void {
  const skipped = st.pending.filter((p) => p.duplicate !== undefined);
  if (skipped.length === 0) return;
  st.log('info', `${skipped.length} ${skipped.length === 1 ? 'file is' : 'files are'} identical to ones already imported from the same camera: skipped as duplicates`);
  const extra = sidecarCounter(st, card);
  const kept = st.pending.filter((p) => p.duplicate === undefined);
  updateJob(st, { bytes_total: kept.reduce((sum, p) => sum + p.scanned.size + extra(p), 0) });
  // The live total counts the downloaded copies' real sizes, as the download phase left it.
  st.progress.totals(countedFiles(st.pending).length, kept.reduce((sum, p) => sum + (p.local?.size ?? p.scanned.size) + extra(p), 0));
}
