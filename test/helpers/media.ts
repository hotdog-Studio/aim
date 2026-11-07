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

/** The QuickTime movie header: version 0 + flags, then 96 bytes of fields; `createdAt` (epoch ms, UTC) fills creation_time. */
function mvhdBox(createdAt?: number): Buffer {
  const mvhd = Buffer.alloc(100);
  if (createdAt !== undefined) mvhd.writeUInt32BE(Math.round((createdAt - Date.UTC(1904, 0, 1)) / 1000), 4); // creation_time: seconds since 1904
  mvhd.writeUInt32BE(1000, 12); // timescale
  mvhd.writeUInt32BE(0x00010000, 20); // rate 1.0
  mvhd.writeUInt16BE(0x0100, 24); // volume 1.0
  mvhd.writeUInt32BE(0x00010000, 36); // identity matrix
  mvhd.writeUInt32BE(0x00010000, 52);
  mvhd.writeUInt32BE(0x40000000, 68);
  mvhd.writeUInt32BE(2, 96); // next track id
  return box('mvhd', mvhd);
}

/** Writes a structurally valid (not playable) MP4: ftyp(isom) + moov(mvhd). */
export async function writeTinyMp4(path: string): Promise<void> {
  const ftyp = Buffer.alloc(16);
  ftyp.write('isom', 0, 'latin1'); // major brand
  ftyp.writeUInt32BE(512, 4); // minor version
  ftyp.write('isom', 8, 'latin1');
  ftyp.write('mp41', 12, 'latin1');
  await writeFile(path, Buffer.concat([box('ftyp', ftyp), box('moov', mvhdBox())]));
}

/**
 * Writes a structurally valid (not playable) M4A: ftyp with the `M4A ` brand, which ExifTool reports as `audio/mp4`,
 * and a movie header whose creation_time is `createdAt` (epoch ms): the QuickTime CreateDate, stored as UTC.
 */
export async function writeTinyM4a(path: string, createdAt: number): Promise<void> {
  const ftyp = Buffer.alloc(16);
  ftyp.write('M4A ', 0, 'latin1'); // major brand
  ftyp.write('M4A ', 8, 'latin1');
  ftyp.write('mp42', 12, 'latin1');
  await writeFile(path, Buffer.concat([box('ftyp', ftyp), box('moov', mvhdBox(createdAt))]));
}

/** The Broadcast Wave `bext` chunk's date and time (EBU Tech 3285): `YYYY-MM-DD`, `HH:MM:SS`. */
export interface BextTags {
  date: string;
  time: string;
  /** Free text; default `AIM test take`. */
  description?: string;
}

/** The `bext` chunk (version 1, 602 bytes before the coding history): fixed-width ASCII fields, zero padded. */
function bextChunk({ date, time, description }: BextTags): Buffer {
  const body = Buffer.alloc(602);
  body.write(description ?? 'AIM test take', 0, 256, 'latin1'); // Description
  body.write('AIM', 256, 32, 'latin1'); // Originator
  body.write(date, 320, 10, 'latin1'); // OriginationDate
  body.write(time, 330, 8, 'latin1'); // OriginationTime
  body.writeUInt16LE(1, 346); // Version
  const head = Buffer.alloc(8);
  head.write('bext', 0, 'latin1');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

function riffChunk(id: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.write(id, 0, 'latin1');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body, Buffer.alloc(body.length % 2)]);
}

/**
 * Writes a structurally valid RIFF WAVE: a `fmt ` chunk (mono, 8 kHz, 16 bit PCM), an optional Broadcast Wave `bext`
 * chunk (the recorder's origination date and time) and a 4-sample `data` chunk. With no `bext` it is a plain WAV
 * that carries no date, so its date comes from the mtime.
 */
export async function writeTinyWav(path: string, opts: { bext?: BextTags } = {}): Promise<void> {
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0); // PCM
  fmt.writeUInt16LE(1, 2); // channels
  fmt.writeUInt32LE(8000, 4); // sample rate
  fmt.writeUInt32LE(16000, 8); // byte rate
  fmt.writeUInt16LE(2, 12); // block align
  fmt.writeUInt16LE(16, 14); // bits per sample
  const chunks = [riffChunk('fmt ', fmt), ...(opts.bext === undefined ? [] : [bextChunk(opts.bext)]), riffChunk('data', Buffer.alloc(8))];
  const form = Buffer.concat([Buffer.from('WAVE', 'latin1'), ...chunks]);
  const head = Buffer.alloc(8);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(form.length, 4);
  await writeFile(path, Buffer.concat([head, form]));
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
