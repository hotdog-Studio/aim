import path from 'node:path';
import { THUMB_SIZE_MAX, THUMB_SIZE_MIN } from './settings.ts';
import { Xxh128Schema } from './upload.ts';

/** What a media file is; the extension decides. */
export type MediaKind = 'photo' | 'video' | 'audio';

/** Extensions, lower case and without the dot, of the files that are videos; every media file that is neither video nor audio is a photo. */
export const VIDEO_EXTENSIONS: ReadonlySet<string> = new Set(['mp4', 'mov', 'mts', 'm2ts', 'insv', 'avi', 'mkv', '3gp', 'mxf', 'braw', 'r3d', 'crm', 'nev', '360']);

/** Lower-cased text after the last '.' of the basename, or '' when there is none. */
export function extOf(relpath: string): string {
  const base = relpath.slice(relpath.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot === -1 ? '' : base.slice(dot + 1).toLowerCase();
}

/** Extensions, lower case and without the dot, of the files that are audio (a field recorder's takes). */
export const AUDIO_EXTENSIONS: ReadonlySet<string> = new Set(['wav', 'bwf', 'flac', 'mp3', 'm4a']);

/** Video or audio by its extension, in any case; photo otherwise. */
export function mediaKindOf(relpath: string): MediaKind {
  const ext = extOf(relpath);
  if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  return AUDIO_EXTENSIONS.has(ext) ? 'audio' : 'photo';
}

/**
 * Where field recorders write: Zoom's FOLDER01 to FOLDER10 (H1n, H2n, H5, H6 and the F-series pick one per project),
 * its STEREO / 4CH / MULTI mode folders (H4n, H5 hold FOLDER01 etc. inside them). Tascam's MUSIC (DR-05, DR-40) is left out
 * on purpose: any stick, phone or MP3 player has a Music folder, and its library would import under the defaults,
 * so a Tascam card is imported with "Only camera folders" off for it. A Tascam "SOUND" folder is confirmed by nothing.
 */
const RECORDER_ROOTS: readonly string[] = [
  ...Array.from({ length: 10 }, (_, i) => `FOLDER${String(i + 1).padStart(2, '0')}`),
  'STEREO',
  '4CH',
  'MULTI',
];

/**
 * The folders at a card's top level (a root is one or two segments) whose files are a camera's, matched
 * case-insensitively against a relpath's leading segments. A card with none of them is not a camera card
 * while "Only camera folders" is on. The audio recorders' folders are here too.
 * Keep every root at two segments at most: the mounted-card probe (dir-session) looks at a card's top level and one
 * level below it, while this check and the PTP listing take any depth (media.test.ts pins it).
 */
export const CAMERA_ROOTS: readonly string[] = [
  'DCIM', // stills and most video, every maker
  'PRIVATE/M4ROOT', // Sony XAVC S / HS / S-I video, its XML and SUB proxies
  'PRIVATE/AVCHD', // AVCHD camcorders and cameras
  'XDROOT', // Sony XDCAM / XAVC (FX6, FX9, Venice)
  'CONTENTS', // Canon Cinema EOS XF-AVC, Panasonic P2
  ...RECORDER_ROOTS,
];

const ROOT_SEGMENTS: readonly (readonly string[])[] = CAMERA_ROOTS.map((root) => root.toLowerCase().split('/'));

/**
 * True for a file under a camera root, under a RED `.RDM` folder at the top level, or a Blackmagic `.braw`
 * file at the top level. Pure: the relpath alone decides.
 */
export function isCameraPath(relpath: string): boolean {
  const segments = relpath.toLowerCase().split('/');
  const first = segments[0] ?? '';
  if (segments.length === 1) return extOf(first) === 'braw';
  if (first.endsWith('.rdm')) return true;
  return ROOT_SEGMENTS.some((root) => segments.length > root.length && root.every((segment, i) => segments[i] === segment));
}

/** Where a file's thumbnail is kept: `<configDir>/thumbs/<jobId>/<rowid>.webp`, the worker writing it and the web serving it. */
export function thumbPath(configDir: string, jobId: number, rowid: number): string {
  return path.join(configDir, 'thumbs', String(jobId), `${rowid}.webp`);
}

/**
 * Where the thumbnail of a content is kept, one file per checksum and size, shared by every row that holds the content:
 * `<configDir>/thumbs/by-checksum/<size>/<first two characters>/<checksum>.webp`. Throws a RangeError for a checksum that is not
 * 32 lower-case hex characters and for a size that is not a whole number within the `thumb_size` setting's bounds, so no path is
 * ever built from a value that was not checked.
 */
export function thumbStorePath(configDir: string, size: number, checksum: string): string {
  if (!Xxh128Schema.safeParse(checksum).success) throw new RangeError('A thumbnail is kept by a checksum of 32 lower-case hex characters');
  if (!Number.isInteger(size) || size < THUMB_SIZE_MIN || size > THUMB_SIZE_MAX) {
    throw new RangeError(`A thumbnail size is a whole number from ${THUMB_SIZE_MIN} to ${THUMB_SIZE_MAX}`);
  }
  return path.join(configDir, 'thumbs', 'by-checksum', String(size), checksum.slice(0, 2), `${checksum}.webp`);
}
