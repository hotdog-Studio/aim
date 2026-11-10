/**
 * The tags a transform's exiftool copy must leave out of the JPEG it makes, shared by the HEIC and the RAW/MPO transforms (the
 * share copy keeps its own, longer list, `share.ts`'s `NEVER_COPIED`).
 */

/**
 * The pixel size the source's EXIF states. The JPEG is upright and may be smaller or turned against the source (a HEIC's
 * rotation or a RAW preview's size), so the source's `ExifImageWidth`/`ExifImageHeight` and `PixelXDimension`/`PixelYDimension`
 * would describe a picture that is not this one; without them exiftool leaves the JPEG's own.
 */
export const STALE_SIZE_TAGS = ['ExifImageWidth', 'ExifImageHeight', 'PixelXDimension', 'PixelYDimension'] as const;

/** `-x <tag>` for each: the tags exiftool must not copy across. */
export const exclude = (tags: readonly string[]): string[] => tags.flatMap((tag) => ['-x', tag]);

/** What `tagsFromFileArgs` leaves out of the copy and does to the `Orientation` tag. */
export interface TagsFromFileOptions {
  /** The tags exiftool must not copy across (`-x <tag>` each, in this order). */
  exclude: readonly string[];
  /**
   * `'keep'` (the default) copies `Orientation` as it is; `1` writes it upright after the copy, so the copy does not bring the
   * source's turn back (the pixels are already upright).
   */
  orientation?: 'keep' | 1;
}

/**
 * exiftool's arguments to give the file they are written to every tag of `src` but `exclude`: `-TagsFromFile <src> -all:all`, the
 * `-x` pairs, `-Orientation#=1` when `orientation` is `1`, then `-overwrite_original` (no `_original` file is left). The one shape
 * the DNG, the RAW preview, the stereo right eye, the merges and the metadata stamp's RAW twin share (Task 145).
 */
export const tagsFromFileArgs = (src: string, { exclude: skipped, orientation = 'keep' }: TagsFromFileOptions): string[] => [
  '-TagsFromFile',
  src,
  '-all:all',
  ...exclude(skipped),
  ...(orientation === 1 ? ['-Orientation#=1'] : []),
  '-overwrite_original',
];
