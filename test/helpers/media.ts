import { writeFile, utimes } from 'node:fs/promises';
// The worker's own instance, so the caller's endExiftool() also stops what this helper started.
import { getExiftool } from '../../apps/worker/src/dates.ts';

/** A valid 1x1 baseline JPEG; exiftool can write EXIF into it. */
export const TINY_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  'base64',
);

/** Writes the tiny JPEG, then optional EXIF tags, then optional mtime (set last: writing resets it). */
export async function writeTinyJpeg(
  path: string,
  tags?: Record<string, string | number>,
  mtime?: Date,
): Promise<void> {
  await writeFile(path, TINY_JPEG);
  if (tags !== undefined && Object.keys(tags).length > 0) {
    await getExiftool().write(path, tags, { writeArgs: ['-overwrite_original'] });
  }
  if (mtime !== undefined) await utimes(path, mtime, mtime);
}

function box(type: string, payload: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + payload.length, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, payload]);
}

/** Writes a structurally valid (not playable) MP4: ftyp(isom) + moov(mvhd). */
export async function writeTinyMp4(path: string): Promise<void> {
  const ftyp = Buffer.alloc(16);
  ftyp.write('isom', 0, 'latin1'); // major brand
  ftyp.writeUInt32BE(512, 4); // minor version
  ftyp.write('isom', 8, 'latin1');
  ftyp.write('mp41', 12, 'latin1');
  const mvhd = Buffer.alloc(100); // version 0 + flags, then 96 bytes of fields
  mvhd.writeUInt32BE(1000, 12); // timescale
  mvhd.writeUInt32BE(0x00010000, 20); // rate 1.0
  mvhd.writeUInt16BE(0x0100, 24); // volume 1.0
  mvhd.writeUInt32BE(0x00010000, 36); // identity matrix
  mvhd.writeUInt32BE(0x00010000, 52);
  mvhd.writeUInt32BE(0x40000000, 68);
  mvhd.writeUInt32BE(2, 96); // next track id
  await writeFile(path, Buffer.concat([box('ftyp', ftyp), box('moov', box('mvhd', mvhd))]));
}

/**
 * A playable MP4: 2 s of 16x16 MPEG-4 video at 1 fps, no metadata (878 bytes, made once with
 * `ffmpeg -f lavfi -i color=c=blue:s=16x16:d=2:r=1 -c:v mpeg4 -pix_fmt yuv420p -map_metadata -1
 * -fflags +bitexact -flags:v +bitexact`). Its QuickTime dates are zero like the stub's, so its date
 * comes from the mtime; unlike the stub, a real ffmpeg grabs a frame at 1 s (the image smoke test).
 */
export const TINY_CLIP = Buffer.from(
  'AAAAHGZ0eXBpc29tAAACAGlzb21pc28ybXA0MQAAAAhmcmVlAAAAI21kYXQAAAGzABAHAAABthYFGCobYHgFrwAAAbZrgRsAAAMnbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAB9AAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAnZ0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAB9AAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAABAAAAAQAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAfQAAAAAAABAAAAAAHubWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAABAAAAAgABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABmW1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAVlzdGJsAAAA2XN0c2QAAAAAAAAAAQAAAMltcDR2AAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAABAAEABIAAAASAAAAAAAAAABCkxhdmMgbXBlZzQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAAT2VzZHMAAAAAA4CAgD4AAQAEgICAMCARAAAAAAMNQAAAAGwFgICAHgAAAbABAAABtYkTAAABAAAAASAAxI2IAA0AhAIUYwaAgIABAgAAABBwYXNwAAAAAQAAAAEAAAAUYnRydAAAAAAAAw1AAAAAbAAAABhzdHRzAAAAAAAAAAEAAAACAABAAAAAABRzdHNzAAAAAAAAAAEAAAABAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAACAAAAAQAAABxzdHN6AAAAAAAAAAAAAAACAAAAFAAAAAcAAAAUc3RjbwAAAAAAAAABAAAALAAAAD11ZHRhAAAANW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAACGlsc3Q=',
  'base64',
);
