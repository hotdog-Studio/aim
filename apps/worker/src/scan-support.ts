import { isCameraPath } from '@aim/core/media';
import type { SourceFile } from '@aim/core/plugins';
import type { ScannedFile } from './scan.ts';

/**
 * Which files of a scan are support files (R482): the ones under a card's camera folders that are neither media, a
 * sidecar nor hidden. The scan marks them `ignored` / `support` and says which instances still lack them; this is
 * that pass, apart from the scan's listing and classifying (136).
 */

/** The instances that copy every file and have no record of `f`: what `support.due` holds. */
export type DueFor = (f: SourceFile) => string[];

/** A file at the volume's top level, beside its folders. */
export const isTopLevel = (f: SourceFile): boolean => !f.relpath.includes('/');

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
function cardMembership(files: readonly ScannedFile[], nested: boolean, topLevel: boolean): (f: ScannedFile) => boolean {
  const bases = new Set(nested ? files.flatMap((f) => nestedCardBase(f.relpath) ?? []) : []);
  return (f) =>
    isCameraPath(f.relpath) ||
    (topLevel && isTopLevel(f)) ||
    (nested && (nestedCardBase(f.relpath) !== undefined || bases.has(folderOfPath(f.relpath))));
}

/**
 * Marks the files that belong to the card (`inCard`) that nothing else claimed (still `ignored` / `file_type` after the
 * sidecars were attached: not media, not a sidecar, not hidden) as support (R482). They stay `ignored`; `support.due` says
 * which of the instances that copy every file still lack them (`dueFor`).
 */
function markSupport(files: ScannedFile[], dueFor: DueFor, inCard: (f: ScannedFile) => boolean): void {
  for (const f of files) {
    const c = f.classification;
    if (c.status !== 'ignored' || c.reason !== 'file_type' || !inCard(f)) continue;
    f.classification = { status: 'ignored', reason: 'support' };
    f.support = { due: dueFor(f) };
  }
}

/** How a scan decides what is part of the card. */
export interface CardShape {
  /** With "Only camera folders" off, every file of the card is (decision 3). */
  wholeTree: boolean;
  /** A drop folder: a subfolder holding a camera root is a card of its own (decision 4). */
  nested: boolean;
}

/**
 * The support pass over a finished scan: the files in the camera roots, and, when the volume has a camera root at its
 * top level, the top-level files beside them; with `wholeTree` every file. Returns the aside entries that turned out to be
 * support (they join the scan). `dueFor`: the instances that copy every file and lack a file (`support.due`).
 */
export function markAllSupport(files: ScannedFile[], topLevel: ScannedFile[], dueFor: DueFor, shape: CardShape): ScannedFile[] {
  if (shape.wholeTree) {
    markSupport(files, dueFor, () => true);
    return [];
  }
  const rooted = hasTopLevelRoot(files);
  markSupport(files, dueFor, cardMembership(files, shape.nested, rooted));
  if (!rooted) return [];
  markSupport(topLevel, dueFor, () => true);
  return topLevel.filter((f) => f.support !== undefined);
}
