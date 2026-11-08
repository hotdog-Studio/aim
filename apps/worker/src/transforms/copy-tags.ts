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
