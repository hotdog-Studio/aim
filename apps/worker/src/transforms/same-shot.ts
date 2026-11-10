import type { ExportContext, MediaFile } from '@aim/core/plugins';
import { PREVIEW_TAGS } from '../previews.ts';
import { exclude, STALE_SIZE_TAGS, tagsFromFileArgs } from './copy-tags.ts';
import { bestSourceOf, isRaw, stemKey } from './frames.ts';

/**
 * The files of one shot (R686, R687): the RAW and the JPEG of a pair, the same folder and name. Two halves: the stage finds a
 * file's shot-mates (`sameShotOf`, set as `ExportContext.sameShot`), and the metadata stamp starts a JPEG's sidecar or copy from the
 * RAW among them (`rawTwin`, `twinSidecarArgs`, `twinCopyArgs`). Moved out of `metadata.ts` in Task 145 (R732).
 */

// --- Finding a file's shot-mates (the stage) ---------------------------------------------------------------

/** A job's originals by `stemKey`: the lookup `sameShotOf` reads. */
export type OriginalsByStem = ReadonlyMap<string, readonly MediaFile[]>;

/** The job's originals by stem, indexed once: the files with no `derivedFrom`. */
export const originalsByStem = (files: readonly MediaFile[]): OriginalsByStem =>
  Map.groupBy(
    files.filter((f) => f.derivedFrom === undefined),
    (f) => stemKey(f.relpath),
  );

/** Where each derived file came from, by the relpath it has: the links `rootOf` follows (a derived file may share its source's relpath). */
export const derivedParents = (files: readonly MediaFile[]): ReadonlyMap<string, string> => {
  const parents = new Map<string, string>();
  for (const f of files) if (f.derivedFrom !== undefined) parents.set(f.relpath, f.derivedFrom);
  return parents;
};

/**
 * The relpath of the ORIGINAL a derived file came from (R731): its `derivedFrom`, followed through the derived files in between
 * (a plugin may have named an intermediate anything) until it names an original. An original wins a relpath a derived file shares
 * with it (a same-extension derived file keeps its source's relpath), and a loop ends the walk.
 */
export function rootOf(derivedFrom: string, originals: OriginalsByStem, parents: ReadonlyMap<string, string>): string {
  const seen = new Set<string>();
  let at = derivedFrom;
  while (!(originals.get(stemKey(at)) ?? []).some((o) => o.relpath === at)) {
    const next = parents.get(at);
    if (next === undefined || seen.has(at)) break;
    seen.add(at);
    at = next;
  }
  return at;
}

/**
 * R686: the other originals that share `file`'s folder and stem (`stemKey`, as the pairing of a RAW+JPEG groups them), copies the
 * plugin may not change. A derived file takes its ROOT original's shot (R731: `derivedFrom` followed to the first original, whatever
 * the derived files in between are named), and no file is its own twin: an original is not among its own shot-mates, nor is the
 * root of a derived file.
 */
export function sameShotOf(file: MediaFile, originals: OriginalsByStem, parents: ReadonlyMap<string, string>): MediaFile[] {
  const root = file.derivedFrom === undefined ? file.relpath : rootOf(file.derivedFrom, originals, parents);
  const shot = originals.get(stemKey(root)) ?? [];
  return shot.filter((o) => o.relpath !== root).map((o) => structuredClone(o));
}

// --- The RAW twin (the metadata stamp) ---------------------------------------------------------------------

/** What a JPEG's own pixels contradict: the previews and sizes of the RAW (R689's list) and its orientation. */
const NOT_FROM_THE_TWIN = [...PREVIEW_TAGS, ...STALE_SIZE_TAGS, 'Orientation'];

/**
 * exiftool's arguments to start a sidecar from the RAW `twin`: every tag XMP can hold (`-xmp:all<all` maps the EXIF lens, camera and
 * GPS tags to their XMP names; `-all:all` would skip them, they have no home in an `.xmp`), without the previews, the sizes and the
 * orientation. `-wm cg` creates tags and never overwrites one: the sidecar already holds the camera's own `.xmp`, which wins.
 */
export const twinSidecarArgs = (twin: string): string[] => ['-wm', 'cg', '-TagsFromFile', twin, '-xmp:all<all', ...exclude([...NOT_FROM_THE_TWIN, 'ImageWidth', 'ImageHeight']), '-overwrite_original'];

/** exiftool's arguments to give the copy of a JPEG the RAW `twin`'s tags: the RAW's value wins a conflict, the JPEG keeps its own orientation and sizes. */
export const twinCopyArgs = (twin: string): string[] => tagsFromFileArgs(twin, { exclude: NOT_FROM_THE_TWIN });

/** The other originals of `file`'s shot, for an original (R686); a derived file has none, it must not take back what its maker dropped. */
export const shotMatesOf = (file: MediaFile, ctx: ExportContext): readonly MediaFile[] => (file.derivedFrom === undefined ? (ctx.sameShot ?? []) : []);

/** The RAW of a photo's shot (R687), or undefined: the file is no photo, is a RAW itself, or has no RAW twin. */
export function rawTwin(file: MediaFile, shot: readonly MediaFile[]): MediaFile | undefined {
  const photos = shot.filter((f) => f.kind === 'photo');
  if (file.kind !== 'photo' || isRaw(file.relpath) || photos.length === 0) return undefined;
  const best = bestSourceOf(photos);
  return isRaw(best.relpath) ? best : undefined;
}
