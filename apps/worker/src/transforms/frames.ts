import path from 'node:path';
import type { MediaFile } from '@aim/core/plugins';

/**
 * Which picture of a group a merging transform reads (R539): one image per stem, so the JPEG of a RAW+JPEG pair is one picture
 * and its RAW is not a second one. Shared by the timelapse (Task 109) and the HDR merge (Task 110).
 */

/** The lower-case extension of a relpath without its dot. */
export const extOf = (relpath: string): string => path.posix.extname(relpath).slice(1).toLowerCase();

/** The key of a picture's stem: its folder and name without the extension, so a RAW+JPEG pair is one picture. */
export const stemKey = (relpath: string): string => relpath.slice(0, relpath.length - path.posix.extname(relpath).length).toLowerCase();

/** The group's photos whose extension is in `extensions`, one per stem (the first of each, in the group's order). */
export function onePerStem(files: readonly MediaFile[], extensions: ReadonlySet<string>): MediaFile[] {
  const seen = new Set<string>();
  return files.filter((f) => {
    if (f.kind !== 'photo' || !extensions.has(extOf(f.relpath))) return false;
    const key = stemKey(f.relpath);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
