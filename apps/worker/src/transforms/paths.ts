import { createHash } from 'node:crypto';
import path from 'node:path';
import type { ExportContext, MediaFile } from '@aim/core/plugins';

/** The most bytes a path segment may hold (the Global Constraints' path-safety cap; file systems allow 255). */
const MAX_SEGMENT_BYTES = 240;

/**
 * Whether the work dir's file system ignores case (R786): the worker probes it once at start-up (`detectWorkDirCase`, lifecycle.ts) and
 * sets it here; a test sets it to drive both modes. Only then does a cased folder or stem get a hash of its own (R775, R784): on a
 * case-sensitive file system, which every ordinary Linux install has, the work path keeps its cased names, which restic snapshots,
 * the job UI and the manifest show. Starts case-sensitive.
 */
let caseInsensitive = false;

/** Sets the mode `derivedPath` works in. */
export function setWorkDirCaseInsensitive(value: boolean): void {
  caseInsensitive = value;
}

/** The mode `derivedPath` works in. */
export const isWorkDirCaseInsensitive = (): boolean => caseInsensitive;

/** A path segment safe inside the work dir. */
export const slug = (text: string): string => text.replaceAll(/[^\w.-]+/g, '_');

/** `~` and 8 hex digits of `text`: the suffix that tells a changed, cut or case-folded name from every other. */
const hashSuffix = (text: string): string => `~${createHash('sha256').update(text).digest('hex').slice(0, 8)}`;

/** `clean` (the slug of `text`, all ASCII, so a character is a byte) cut so it and the suffix of `text` stay within the cap. */
const hashed = (clean: string, text: string): string => {
  const suffix = hashSuffix(text);
  return `${clean.slice(0, MAX_SEGMENT_BYTES - suffix.length)}${suffix}`;
};

/**
 * An INJECTIVE path segment for a folder name that came from a card (C4-02, R775): `slug` is lossy (`Zoë` and `Zoé` are both `Zo_`,
 * every all-CJK name is `_`), and the work dir may sit on a file system that ignores case (`DCIM` and `dcim` are one folder there). So a
 * segment that had a character replaced, is over 240 bytes or (only on a work dir that ignores case, R786) holds an upper-case ASCII letter also carries `~` and 8 hex digits of the
 * original text (the slug is cut so the whole stays within 240 bytes). `~` is outside the kept set, so a name that was already clean
 * can never read as a hashed one. A lower-case clean name is written as it is.
 */
export function safeSegment(text: string): string {
  const clean = slug(text);
  return clean === text && clean.length <= MAX_SEGMENT_BYTES && !(caseInsensitive && /[A-Z]/.test(clean)) ? clean : hashed(clean, text);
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
  const segment = slug(ext);
  if (segment !== ext || segment.length > MAX_SEGMENT_BYTES) return hashed(segment, ext); // had a character replaced: told apart by its hash
  if (segment === segment.toUpperCase()) return segment;
  const mask = [...segment].filter((c) => c.toLowerCase() !== c.toUpperCase()).map((c) => (c === c.toUpperCase() ? 'u' : 'l'));
  return `${segment}@${mask.join('')}`;
}

/**
 * Where a file derived from `file` goes inside the job's work dir (R564), the one computation every built-in transform shares:
 * `<workDir>/<typeId>-<instanceId>/<file's folders>/<SOURCE EXT>/<file's variant or 'original'>/[<~stem hash>/]<stem><ext>` (`<SOURCE EXT>`
 * as `extensionSegment` writes it; the stem's own folder only when the stem holds a cased letter, `stemParts`).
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
/** The UTF-8 prefix of `text` of at most `bytes` bytes, cut on a code-point boundary. */
function cutBytes(text: string, bytes: number): string {
  let used = 0;
  let kept = '';
  for (const char of text) {
    used += Buffer.byteLength(char);
    if (used > bytes) break;
    kept += char;
  }
  return kept;
}

/**
 * The file name a derived file gets, and a folder in front of it when needed. The name stays `<stem><ext>` (the exporters and the
 * Immich CLI name the asset by it, and editing software relinks by it) unless it passes 240 bytes: then the stem is cut on a code-point
 * boundary and ends in the hash suffix of the whole stem, extension included in the budget. On a work dir whose file system ignores case (R786) a stem
 * with a cased letter (R775: two stems that differ only in case are one file there) goes in a folder named by the hash suffix of the stem, so
 * its own name is not changed.
 */
function stemParts(stem: string, ext: string): { folder: string[]; name: string } {
  if (Buffer.byteLength(stem) + Buffer.byteLength(ext) > MAX_SEGMENT_BYTES) {
    const suffix = hashSuffix(stem);
    const room = Math.max(0, MAX_SEGMENT_BYTES - Buffer.byteLength(ext) - suffix.length);
    return { folder: [], name: `${cutBytes(stem, room)}${suffix}${ext}` };
  }
  return { folder: caseInsensitive && stem !== stem.toLowerCase() ? [hashSuffix(stem)] : [], name: `${stem}${ext}` };
}

export function derivedPath(ctx: Pick<ExportContext, 'workDir'>, typeId: string, instanceId: string, file: Pick<MediaFile, 'relpath' | 'variant'>, ext: string): string {
  const { folders, stem, ext: sourceExt } = splitRelpath(file.relpath);
  const { folder, name } = stemParts(stem, ext);
  return path.join(ctx.workDir, `${typeId}-${slug(instanceId)}`, ...folders.map((segment) => safeSegment(segment)), extensionSegment(sourceExt), slug(file.variant ?? '') || 'original', ...folder, name);
}
