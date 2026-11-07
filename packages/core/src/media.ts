import path from 'node:path';

/** What a media file is; the extension decides. */
export type MediaKind = 'photo' | 'video';

/** Extensions, lower case and without the dot, of the files that are videos; every other media file is a photo. */
export const VIDEO_EXTENSIONS: ReadonlySet<string> = new Set(['mp4', 'mov', 'mts', 'm2ts', 'insv', 'avi', 'mkv', '3gp', 'mxf', 'braw', 'r3d', 'crm', 'nev', '360']);

/** Lower-cased text after the last '.' of the basename, or '' when there is none. */
export function extOf(relpath: string): string {
  const base = relpath.slice(relpath.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot === -1 ? '' : base.slice(dot + 1).toLowerCase();
}

/** Video by a video extension, in any case; photo otherwise. */
export function mediaKindOf(relpath: string): MediaKind {
  return VIDEO_EXTENSIONS.has(extOf(relpath)) ? 'video' : 'photo';
}

/**
 * The folders at a card's top level (a root is one or two segments) whose files are a camera's, matched
 * case-insensitively against a relpath's leading segments. A card with none of them is not a camera card
 * while "Only camera folders" is on. A recorder's folder is appended here (the audio recorders', later).
 */
export const CAMERA_ROOTS: readonly string[] = [
  'DCIM', // stills and most video, every maker
  'PRIVATE/M4ROOT', // Sony XAVC S / HS / S-I video, its XML and SUB proxies
  'PRIVATE/AVCHD', // AVCHD camcorders and cameras
  'XDROOT', // Sony XDCAM / XAVC (FX6, FX9, Venice)
  'CONTENTS', // Canon Cinema EOS XF-AVC, Panasonic P2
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
