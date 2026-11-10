import { readFile, rm } from 'node:fs/promises';
import sharp from 'sharp';
import { getExiftool } from './dates.ts';
import { withFormatSafeOutput } from './exiftool-fmt.ts';

/**
 * The JPEGs a camera file carries inside itself, shared by the thumbnailer and the RAW/MPO transform (Task 105): a RAW holds
 * the camera's own rendering as an embedded JPEG (`JpgFromRaw`, `PreviewImage`, `OtherImage`, `ThumbnailImage`), so no RAW
 * decoding is needed to show it. exiftool lists their sizes without reading them out, which lets the biggest be picked
 * before anything is extracted. An `.mpo` is a different case, two JPEG streams in one file, found by `jpegImages`.
 */

/** The embedded-JPEG tags, in the order that breaks a tie between two of the same size. `PreviewTIFF` is never a JPEG. */
export const PREVIEW_TAGS = ['JpgFromRaw', 'PreviewImage', 'OtherImage', 'ThumbnailImage'] as const;
export type PreviewTag = (typeof PREVIEW_TAGS)[number];

/** One embedded JPEG: its tag and its size in bytes, as exiftool reports it before extracting. */
export interface EmbeddedPreview {
  tag: PreviewTag;
  bytes: number;
}

/** What `largestPreview` found: the tag it was taken from and the decoded size of the JPEG now at `dest`. */
export interface ExtractedPreview {
  tag: PreviewTag;
  width: number;
  height: number;
}

/**
 * EXIF orientation → whether to mirror the image left to right and the clockwise turn after it
 * that shows it upright. sharp mirrors first and then turns, whatever the call order (its typings
 * say otherwise). Observed with sharp 0.35.5; re-check on a sharp bump: thumbs.test.ts pins that
 * order ("sharp, as the UPRIGHT table relies on it") and checks this table against libvips' own
 * auto-orient.
 */
export const UPRIGHT: ReadonlyMap<number, { flop: boolean; angle: number }> = new Map([
  [1, { flop: false, angle: 0 }],
  [2, { flop: true, angle: 0 }],
  [3, { flop: false, angle: 180 }],
  [4, { flop: true, angle: 180 }],
  [5, { flop: true, angle: 270 }],
  [6, { flop: false, angle: 90 }],
  [7, { flop: true, angle: 90 }],
  [8, { flop: false, angle: 270 }],
]);

/**
 * The file's own EXIF Orientation (1-8), the turn its embedded preview needs: a preview is stored as the sensor saw it and
 * usually carries none. When the file states none, or its tags cannot be read, this is undefined and the caller leaves the
 * preview's own orientation, if it has one, to apply (the thumbnailer through sharp's auto-orient, the RAW/MPO transform
 * through the orientation it reads from the preview).
 */
export async function orientationOf(src: string): Promise<number | undefined> {
  try {
    const { Orientation } = await getExiftool().read(src, { readArgs: ['-fast'] });
    return typeof Orientation === 'number' ? Orientation : undefined;
  } catch {
    return undefined; // unreadable tags: the preview's own orientation, if any, is used
  }
}

/**
 * The byte count in exiftool's placeholder for a binary tag: "(Binary data 1234567 bytes, use -b option to extract)",
 * which the library hands over as a string or as a `BinaryField` holding that string and the count.
 */
function binarySize(value: unknown): number | undefined {
  if (typeof value === 'object' && value !== null) {
    const { bytes, rawValue } = value as { bytes?: unknown; rawValue?: unknown };
    if (typeof bytes === 'number') return bytes;
    return binarySize(rawValue);
  }
  if (typeof value !== 'string') return undefined;
  const digits = /^\(Binary data (\d{1,15}) bytes/.exec(value)?.[1];
  return digits === undefined ? undefined : Number(digits);
}

/**
 * The embedded JPEGs of `src` by size, biggest first (the tag order breaks a tie); none when it has none, or when its bytes
 * are no file exiftool can make sense of. A file that cannot be opened at all (gone, or no permission) rejects.
 */
export async function embeddedPreviews(src: string): Promise<EmbeddedPreview[]> {
  const tags = (await getExiftool().read(src, { readArgs: ['-fast'] })) as unknown as Record<string, unknown>;
  const found: EmbeddedPreview[] = [];
  for (const tag of PREVIEW_TAGS) {
    const bytes = binarySize(tags[tag]);
    if (bytes !== undefined && bytes > 0) found.push({ tag, bytes });
  }
  return found.sort((a, b) => b.bytes - a.bytes);
}

/**
 * Writes one embedded tag of `src` to `dest`; false when there is no such tag or the file cannot be read. exiftool reads the `-W`
 * destination as a FMT string (`%d` expands), so a `dest` with a `%` in it (a stem from a card) goes through a name without one (C4-05).
 */
export async function extractPreview(tag: PreviewTag, src: string, dest: string): Promise<boolean> {
  try {
    await rm(dest, { force: true }); // exiftool will not write over an existing file
    await withFormatSafeOutput(dest, (safe) => getExiftool().extractBinaryTag(tag, src, safe));
    return true;
  } catch {
    return false; // no such tag (exiftool reports "0 output files created"), or unreadable
  }
}

/** What the preview finder needs from exiftool; tests replace it with files they can make. */
export interface PreviewSource {
  list(src: string): Promise<EmbeddedPreview[]>;
  extract(tag: PreviewTag, src: string, dest: string): Promise<boolean>;
}

const exiftoolSource: PreviewSource = { list: embeddedPreviews, extract: extractPreview };

/** The decoded size of the JPEG at `file`; undefined when it is not a JPEG sharp can read. */
async function jpegSize(file: string): Promise<{ width: number; height: number } | undefined> {
  try {
    const { format, width, height } = await sharp(await readFile(file), { failOn: 'none' }).metadata();
    return format === 'jpeg' && width !== undefined && height !== undefined ? { width, height } : undefined;
  } catch {
    return undefined;
  }
}

/** Extracts `candidates[at]` to `dest`, or the next one when it is not a JPEG that decodes; undefined when none is. */
async function firstJpeg(candidates: EmbeddedPreview[], at: number, src: string, dest: string, source: PreviewSource): Promise<ExtractedPreview | undefined> {
  const candidate = candidates[at];
  if (candidate === undefined) return undefined;
  if (await source.extract(candidate.tag, src, dest)) {
    const size = await jpegSize(dest);
    if (size !== undefined) return { tag: candidate.tag, ...size };
  }
  return firstJpeg(candidates, at + 1, src, dest, source);
}

/**
 * The largest embedded JPEG of `src` that decodes, written to `dest` (replacing what is there); undefined, with nothing at
 * `dest`, when it has none. The size in bytes decides, as exiftool reports it before anything is read out, so a camera's
 * 1616 px `PreviewImage` is not taken over its full-size `JpgFromRaw`, nor the reverse.
 */
export async function largestPreview(src: string, dest: string, source: PreviewSource = exiftoolSource): Promise<ExtractedPreview | undefined> {
  const found = await firstJpeg(await source.list(src), 0, src, dest, source);
  if (found === undefined) await rm(dest, { force: true });
  return found;
}

// --- JPEG streams (MPO) ----------------------------------------------------------------------------------

/** Where one JPEG stream lies in a file: from its SOI marker to just after its EOI marker. */
export interface JpegSpan {
  start: number;
  end: number;
}

const MARKER = 0xff;
const SOI = 0xd8;
const EOI = 0xd9;
const SOS = 0xda;
/** The markers with no length: TEM, RST0-RST7, SOI and EOI. */
const isBare = (marker: number): boolean => marker === 0x01 || (marker >= 0xd0 && marker <= EOI);

/** The marker byte after the 0xff at `at` (more 0xff bytes are fill); its position, or -1 at the end. */
function markerAt(data: Buffer, at: number): number {
  let i = at + 1;
  while (data[i] === MARKER) i++;
  return i < data.length ? i : -1;
}

/**
 * Where the entropy-coded data after an SOS header ends: at the next marker that is not stuffing (`ff 00`), a restart
 * (`ff d0`-`ff d7`) or fill (`ff ff`). Returns the position of that marker's 0xff, or -1 at the end of the file.
 */
function scanEnd(data: Buffer, from: number): number {
  for (let i = data.indexOf(MARKER, from); i >= 0 && i + 1 < data.length; i = data.indexOf(MARKER, i + 1)) {
    const next = data[i + 1]!;
    if (next !== 0x00 && next !== MARKER && !(next >= 0xd0 && next <= 0xd7)) return i;
  }
  return -1;
}

/** The end (after EOI) of the JPEG stream that starts with the SOI at `start`; -1 when it is cut off or not a JPEG. */
function streamEnd(data: Buffer, start: number): number {
  let at = start + 2;
  while (at < data.length) {
    if (data[at] !== MARKER) return -1;
    const m = markerAt(data, at);
    if (m < 0) return -1;
    const marker = data[m]!;
    if (marker === EOI) return m + 1;
    if (isBare(marker)) {
      at = m + 1;
      continue;
    }
    if (m + 2 >= data.length) return -1;
    const afterHeader = m + 1 + data.readUInt16BE(m + 1); // a segment's length counts its own two bytes
    if (marker !== SOS) {
      at = afterHeader;
      continue;
    }
    at = scanEnd(data, afterHeader);
    if (at < 0) return -1;
  }
  return -1;
}

/**
 * The JPEG streams of a file that holds several, one after another (an MPO): each from its SOI to its EOI, found by
 * walking the marker segments by their lengths and the entropy-coded data by its byte stuffing (R536), never by looking
 * for `ff d8` bytes (the EXIF thumbnail in the first image has its own) and never through the MPF index. A stream that is
 * cut off ends the list; a file that does not start with SOI has none.
 */
export function jpegImages(data: Buffer): JpegSpan[] {
  const spans: JpegSpan[] = [];
  let start = 0;
  while (start + 2 <= data.length && data[start] === MARKER && data[start + 1] === SOI) {
    const end = streamEnd(data, start);
    if (end < 0) break;
    spans.push({ start, end });
    start = end;
    while (data[start] === 0x00) start++; // padding some writers leave between the images
  }
  return spans;
}
