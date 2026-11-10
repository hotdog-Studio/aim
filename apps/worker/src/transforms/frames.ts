import path from 'node:path';
import { RAW_EXTENSIONS } from '@aim/core/layout';
import type { MediaFile } from '@aim/core/plugins';

/**
 * Which picture of a group a merging transform reads (R539): one image per stem, so the JPEG of a RAW+JPEG pair is one picture
 * and its RAW is not a second one. Shared by the timelapse (Task 109) and the HDR merge (Task 110).
 */

/** The lower-case extension of a relpath without its dot. */
export const extOf = (relpath: string): string => path.posix.extname(relpath).slice(1).toLowerCase();

/** The key of a picture's stem: its folder and name without the extension, so a RAW+JPEG pair is one picture. */
export const stemKey = (relpath: string): string => relpath.slice(0, relpath.length - path.posix.extname(relpath).length).toLowerCase();

/** Whether a relpath is a RAW (by the extension class the scan and the grouping use). */
export const isRaw = (relpath: string): boolean => RAW_EXTENSIONS.has(extOf(relpath));

/**
 * The files of one shot (a RAW+JPEG pair, the same folder and name), best source of metadata first (R687): the RAW members by
 * relpath, then the others by relpath. The RAW carries the most (the lens, the position, the maker's notes).
 */
export function sourcesOf(shot: readonly MediaFile[]): MediaFile[] {
  const byRelpath = [...shot].sort((a, b) => (a.relpath < b.relpath ? -1 : Number(a.relpath > b.relpath)));
  const raws = byRelpath.filter((f) => f.kind === 'photo' && isRaw(f.relpath));
  return [...raws, ...byRelpath.filter((f) => !raws.includes(f))];
}

/** The best source of a shot (R687): its RAW member (the first by relpath of two), else the first member by relpath. */
export const bestSourceOf = (shot: readonly MediaFile[]): MediaFile => sourcesOf(shot)[0]!;

/** The members of the group's first shot: the files that share the first file's stem. */
export const firstShotOf = (group: readonly MediaFile[]): MediaFile[] => group.filter((f) => stemKey(f.relpath) === stemKey(group[0]!.relpath));

/** The sources a merge copies its metadata from, best first: the first shot's members in the order of `sourcesOf` (R687). */
export const firstShotSources = (group: readonly MediaFile[]): MediaFile[] => sourcesOf(firstShotOf(group));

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
