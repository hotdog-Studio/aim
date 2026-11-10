import { createHash } from 'node:crypto';
import path from 'node:path';
import type { ExportContext, MediaFile } from '@aim/core/plugins';

/** The most bytes a path segment may hold (the Global Constraints' path-safety cap; file systems allow 255). */
const MAX_SEGMENT_BYTES = 240;

/** A path segment safe inside the work dir. */
export const slug = (text: string): string => text.replaceAll(/[^\w.-]+/g, '_');

/**
 * An INJECTIVE path segment for a name that came from a card (C4-02): `slug` is lossy (`Zoë` and `Zoé` are both `Zo_`, every
 * all-CJK name is `_`), so a segment with anything replaced also carries `~` and 8 hex digits of the original text. `~` is outside
 * the kept set, so a name that was already clean can never read as a hashed one, and two names differing only outside
 * `[A-Za-z0-9._-]` (or in case, where slug keeps it) get different segments. A clean name is written as it is, unless it is longer
 * than 240 bytes: that one is cut and hashed too, so the segment (suffix included) never passes the cap.
 */
export function safeSegment(text: string): string {
  const clean = slug(text);
  if (clean === text && clean.length <= MAX_SEGMENT_BYTES) return clean;
  // `slug` leaves only ASCII, so a character is a byte and any cut is on a code-point boundary: slug and suffix stay within the cap.
  const suffix = `~${createHash('sha256').update(text).digest('hex').slice(0, 8)}`;
  return `${clean.slice(0, MAX_SEGMENT_BYTES - suffix.length)}${suffix}`;
}

/** A relpath's folders (no empty, `.` or `..` parts, so nothing climbs out of the work dir), its stem and its extension (no dot). */
export function splitRelpath(relpath: string): { folders: string[]; stem: string; ext: string } {
  const parts = relpath.split('/').filter((p) => p !== '' && p !== '.' && p !== '..');
  const { name, ext } = path.parse(parts.pop() ?? 'file');
  return { folders: parts, stem: name, ext: ext.slice(1) };
}

/** The extension segment of a source with no extension: `slug` can never produce an `@`, so no real extension is mistaken for it. */
export const NO_EXTENSION = '@none';

/**
 * The folder segment for a source extension. An all-upper-case one (`JPG`, `CR3`, `360`) is written as it is; any other (`jpg`,
 * `Jpg`) gets `@` and a mask of its letters' case (`jpg@lll`, `Jpg@ull`), so `IMG_1.JPG` and `IMG_1.jpg` (which share one folder
 * on a file system that ignores case, such as a FAT card's copy or an NTFS drive) differ by more than case (ledger 270).
 */
function extensionSegment(ext: string): string {
  if (ext === '') return NO_EXTENSION;
  const segment = safeSegment(ext);
  if (segment.includes('~')) return segment; // had a character replaced: already told apart by its hash
  if (segment === segment.toUpperCase()) return segment;
  const mask = [...segment].filter((c) => c.toLowerCase() !== c.toUpperCase()).map((c) => (c === c.toUpperCase() ? 'u' : 'l'));
  return `${segment}@${mask.join('')}`;
}

/**
 * Where a file derived from `file` goes inside the job's work dir (R564), the one computation every built-in transform shares:
 * `<workDir>/<typeId>-<instanceId>/<file's folders>/<SOURCE EXT>/<file's variant or 'original'>/<stem><ext>` (`<SOURCE EXT>` as
 * `extensionSegment` writes it).
 *
 * `ext` is the whole suffix appended to the stem, dot included (`.mp4`, `.xmp`, `.right.jpg`, `.timelapse.mp4`), so the derived
 * name stays `<stem>.<ext>` and editing software relinks. The path is the same every run (the caller overwrites, never
 * suffixes) and is apart per
 * - instance (a proxy and a compatible copy of one clip both exist),
 * - folder (two cards' `IMG_0001.JPG`),
 * - source extension (`CLIP.MOV` and `CLIP.AVI` in one folder; `IMG_1.JPG` and `IMG_1.jpg` too, by more than case; a file with
 *   none is `@none`, which no extension can be),
 * - variant (the stage hands later instances the earlier ones' derived files, and a derived file of the same extension shares
 *   its source's relpath: a `.jpg` share copy of a `.jpg` original is the same stem and extension).
 * Every part but the stem and `ext` is slugged (a folder or an extension that had a character replaced also carries a short hash of
 * its original text, `safeSegment`, so two names that differ only outside ASCII never share a path, C4-02); the caller creates the folder (`mkdir(path.dirname(out), { recursive: true })`).
 */
export function derivedPath(ctx: Pick<ExportContext, 'workDir'>, typeId: string, instanceId: string, file: Pick<MediaFile, 'relpath' | 'variant'>, ext: string): string {
  const { folders, stem, ext: sourceExt } = splitRelpath(file.relpath);
  return path.join(ctx.workDir, `${typeId}-${slug(instanceId)}`, ...folders.map(safeSegment), extensionSegment(sourceExt), slug(file.variant ?? '') || 'original', `${stem}${ext}`);
}
