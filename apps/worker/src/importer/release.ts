import path from 'node:path';
import { isSupport, outputsOf } from './state.ts';
import type { JobState, MountedCard, PendingFile } from './state.ts';

/** Whether `file` is `root` or lies below it. */
function isUnder(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return !path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..';
}

/** What the job's own reads of a file, beyond the exporters', add up to: see `readsCard`. */
export interface ReleaseReads {
  /** The finish phase will read the originals again: the checksums for the dedupe index (always) and the thumbnails (an `afterExport` step). */
  readonly finishReads: boolean;
}

/** The final statuses whose original the finish phase has no reason to read: it reads what landed or was found there. */
const NO_FINISH_READ: ReadonlySet<string> = new Set(['failed', 'cancelled']);

/**
 * Whether the job still has to read the card (under `root`) for `p`, by any of the three ways it does:
 * - an exporter still gets a file from the card, any of `outputsOf(p)` under `root` while the row is unsettled (SW-B-03: not the
 *   original a transform replaced, which no exporter reads);
 * - a later instance reads the clip's sidecars beside its source, where the clip was read from before an exporter moved `path` (the
 *   `sourcePath`, SW-B-03), until every instance has settled the row;
 * - the finish phase reads the original (`p.media`) for the checksum a later import compares and for the thumbnail (C1-07), for a
 *   file that landed, was found there, or may still end so.
 * A file the job never dated, and a support file's finish reads, count for none.
 */
export function readsCard(p: PendingFile, root: string, { finishReads }: ReleaseReads): boolean {
  if (p.media === undefined) return false;
  const unsettled = p.final === undefined;
  if (unsettled && outputsOf(p).some((f) => isUnder(root, f.path))) return true;
  if (unsettled && p.scanned.sidecars.length > 0 && isUnder(root, p.localPath)) return true;
  return finishReads && !isSupport(p) && !NO_FINISH_READ.has(p.final ?? '') && isUnder(root, p.media.path);
}

/** The jobs whose card the importer has already released: one `cardReleased` call per job. */
const released = new WeakSet<JobState>();

/**
 * Tells the device manager that the job reads nothing more from the mounted card (R6): no unsettled or finishing file needs it
 * (`readsCard`), or, with `finished`, the finish phase's reads are done. Pulling the card then lets the job finish. A camera (no
 * root) is released once its downloads end instead. A drop folder is released like any card (R824): its After import step runs after
 * the job, and a folder that is gone by then only leaves its files. True once released.
 */
export function releaseCard(st: JobState, card: MountedCard, finished = false): boolean {
  if (released.has(st)) return true;
  const { root } = card.session;
  if (root === undefined) return false;
  // The checksum reads of `recordChecksums` run whether or not an `afterExport` step is set, so the finish reads always count.
  const reads: ReleaseReads = { finishReads: true };
  if (!finished && st.pending.some((p) => readsCard(p, root, reads))) return false;
  st.deps.devices.cardReleased(st.job.volumeId, st.job.id);
  released.add(st);
  return true;
}
