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

/** Where a file's thumbnail is kept: `<configDir>/thumbs/<jobId>/<rowid>.webp`, the worker writing it and the web serving it. */
export function thumbPath(configDir: string, jobId: number, rowid: number): string {
  return path.join(configDir, 'thumbs', String(jobId), `${rowid}.webp`);
}
