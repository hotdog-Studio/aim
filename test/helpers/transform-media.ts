import { execFile } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { crc32, deflateSync } from 'node:zlib';
// The worker's own instance, so the caller's endExiftool() also stops what this helper started.
import { getExiftool } from '../../apps/worker/src/dates.ts';
import { TINY_JPEG } from './media.ts';

/**
 * Media for the transforms' Linux lane, made by the lane's own tools, ffmpeg and heif-enc (R535): nothing here is
 * committed as a binary. Task 130 collects the generators of the other transforms beside these.
 */
const execFileAsync = promisify(execFile);

const QUIET = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y'];
const MAX_BUFFER = 16 * 1024 * 1024;

/** Runs the lane's ffmpeg with `args` (after the quiet options); rejects with its stderr. */
export async function ffmpeg(args: string[]): Promise<void> {
  await execFileAsync('ffmpeg', [...QUIET, ...args], { maxBuffer: MAX_BUFFER });
}

/** One stream of `ffprobe -show_streams`, the fields the lane checks. */
export interface ProbedStream {
  codec_type: string;
  codec_name: string;
  height?: number;
  pix_fmt?: string;
  r_frame_rate: string;
  avg_frame_rate: string;
  channels?: number;
  color_transfer?: string;
  tags?: Record<string, string>;
}
export interface Probed {
  streams: ProbedStream[];
  format: { format_name: string; duration: string; tags?: Record<string, string> };
}

/** `ffprobe` on a file: its streams and container. */
export async function ffprobe(file: string): Promise<Probed> {
  const { stdout } = await execFileAsync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file], { maxBuffer: MAX_BUFFER });
  return JSON.parse(stdout) as Probed;
}

/** The size of every video packet of a file, in order: two files with equal lists hold the same encoded video. */
export async function videoPacketSizes(file: string): Promise<number[]> {
  const { stdout } = await execFileAsync(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=size', '-of', 'csv=p=0', file],
    { maxBuffer: MAX_BUFFER },
  );
  // A transport stream prints `size,` and blank lines between packets: keep the leading digits of the lines that have any.
  return stdout
    .split('\n')
    .map((line) => /^\d+/.exec(line.trim())?.[0])
    .filter((digits) => digits !== undefined)
    .map(Number);
}

/** A 1280x720 test pattern of `rate` fps and a sine tone, `seconds` long. */
const pattern = (rate: number, seconds: number, tone = 'sample_rate=44100'): string[] => [
  '-f', 'lavfi', '-i', `testsrc2=size=1280x720:rate=${rate}:duration=${seconds}`,
  '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}:${tone}`,
];

const X265_QUIET = ['-x265-params', 'log-level=error'];
const HLG = ['-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc'];

/** The kinds of clip the video transform is proven on. */
export const CLIP_NAMES = ['h264', 'hevc10', 'hlg', 'vfr', 'timecode', 'mjpeg', 'avchd'] as const;
export type ClipName = (typeof CLIP_NAMES)[number];

/** The ffmpeg arguments that make each clip (output last). */
const CLIPS: Record<ClipName, { file: string; args: string[] }> = {
  // 8-bit H.264 and stereo AAC at 30 fps.
  h264: { file: 'h264.mp4', args: [...pattern(30, 2), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2'] },
  // 10-bit HEVC.
  hevc10: { file: 'hevc10.mp4', args: [...pattern(30, 2), '-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', ...X265_QUIET, '-c:a', 'aac', '-ac', '2'] },
  // HLG: the HEVC clip tagged BT.2020 with the hybrid log-gamma transfer.
  hlg: { file: 'hlg.mp4', args: [...pattern(30, 2), '-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', ...X265_QUIET, ...HLG, '-c:a', 'aac', '-ac', '2'] },
  // A variable frame rate: 60 fps for the first second, then every fourth frame, timestamps kept.
  vfr: {
    file: 'vfr.mp4',
    args: [...pattern(60, 3), '-vf', String.raw`select=expr='lt(n\,60)+not(mod(n\,4))'`, '-fps_mode', 'passthrough', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2'],
  },
  // A timecode track.
  timecode: { file: 'timecode.mp4', args: [...pattern(30, 2), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2', '-timecode', '01:02:03:04'] },
  // The 3DS's Motion-JPEG AVI with mono PCM.
  mjpeg: {
    file: 'mjpeg.AVI',
    args: ['-f', 'lavfi', '-i', 'testsrc2=size=640x480:rate=16:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2:sample_rate=16000', '-c:v', 'mjpeg', '-q:v', '5', '-c:a', 'pcm_s16le', '-ac', '1'],
  },
  // An AVCHD stream: H.264 and AC-3 in an MPEG transport stream.
  avchd: { file: 'avchd.MTS', args: [...pattern(25, 2), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'ac3', '-ac', '2', '-f', 'mpegts'] },
};

/** Makes one clip in `dir` and returns its path. */
export async function makeClip(dir: string, name: ClipName): Promise<string> {
  const { file, args } = CLIPS[name];
  await mkdir(dir, { recursive: true });
  const out = path.join(dir, file);
  await ffmpeg([...args, out]);
  return out;
}

/** Makes every clip in `dir` (in parallel), by name. */
export async function makeClips(dir: string): Promise<Record<ClipName, string>> {
  const made = await Promise.all(CLIP_NAMES.map(async (name) => [name, await makeClip(dir, name)] as const));
  return Object.fromEntries(made) as Record<ClipName, string>;
}

/**
 * `count` numbered JPEG frames (`IMG_0001.JPG`...) of a moving test pattern, `width` x `height`, in `dir` (made with the lane's
 * ffmpeg in one run; `ext` names them): the frames of a timelapse. Returns their paths in order.
 */
export async function makeFrames(dir: string, count: number, size = { width: 640, height: 480 }, ext = 'JPG'): Promise<string[]> {
  await mkdir(dir, { recursive: true });
  await ffmpeg(['-f', 'lavfi', '-i', `testsrc2=size=${size.width}x${size.height}:rate=1`, '-frames:v', String(count), '-start_number', '1', path.join(dir, `IMG_%04d.${ext}`)]);
  return Array.from({ length: count }, (_, i) => path.join(dir, `IMG_${String(i + 1).padStart(4, '0')}.${ext}`));
}

/** What a decoded video stream shows: its codec, size, pixel format, rate and the number of frames actually decoded. */
export interface VideoFacts {
  codec_name: string;
  width: number;
  height: number;
  pix_fmt: string;
  r_frame_rate: string;
  nb_read_frames: number;
}

/** The first video stream of a file, with every frame counted by decoding it. */
export async function videoFacts(file: string): Promise<VideoFacts> {
  const { stdout } = await execFileAsync(
    'ffprobe',
    ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height,pix_fmt,r_frame_rate,nb_read_frames', '-of', 'json', file],
    { maxBuffer: MAX_BUFFER },
  );
  const stream = (JSON.parse(stdout) as { streams: Array<Record<string, string | number>> }).streams[0]!;
  return { ...stream, nb_read_frames: Number(stream.nb_read_frames) } as unknown as VideoFacts;
}

/** A `.cube` that changes nothing (a 2x2x2 identity table). */
export async function writeIdentityLut(file: string): Promise<void> {
  const rows = [0, 1].flatMap((b) => [0, 1].flatMap((g) => [0, 1].map((r) => `${r} ${g} ${b}`)));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, ['LUT_3D_SIZE 2', ...rows, ''].join('\n'));
}

// --- HEIC and HEIF (Task 104) ------------------------------------------------------------------------------
// Made by the lane's own `heif-enc` (libheif-examples) over a PNG written here, then given what heif-enc 1.15 cannot
// write by patching the primary image's item properties (a rotation, a colour description) and by exiftool (EXIF, XMP).

/** The scene every lane HEIC shows: red on the left, blue top right, green bottom right, so a wrong turn is visible. */
export const SCENE = { width: 320, height: 240 } as const;
type Rgb = readonly [number, number, number];
const RED: Rgb = [220, 30, 30];
const BLUE: Rgb = [30, 30, 220];
const GREEN: Rgb = [30, 200, 30];

/** The scene's colour at a pixel, 8-bit. */
export const sceneColour = (x: number, y: number): Rgb => {
  if (x < SCENE.width / 2) return RED;
  return y < SCENE.height / 2 ? BLUE : GREEN;
};

function pngChunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, crc]);
}

/** The scene as an RGB PNG of 8 or 16 bits per sample (heif-enc makes a 10-bit HEIC of a 16-bit one). */
export function scenePng(depth: 8 | 16): Buffer {
  const bytes = depth / 8;
  const { width, height } = SCENE;
  const stride = 1 + width * 3 * bytes;
  const rows = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      for (const [c, sample] of sceneColour(x, y).entries()) {
        const at = y * stride + 1 + (x * 3 + c) * bytes;
        if (depth === 8) rows[at] = sample;
        else rows.writeUInt16BE(sample * 257, at);
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = depth;
  header[9] = 2; // truecolour
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(rows)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** One ISO base media box: where it starts, its type and where it ends. */
interface Box {
  start: number;
  type: string;
  end: number;
}

/** The boxes lying side by side between `from` and `to`. */
function boxesIn(buf: Buffer, from: number, to: number): Box[] {
  const boxes: Box[] = [];
  for (let at = from; at + 8 <= to; ) {
    const size = buf.readUInt32BE(at);
    if (size < 8) throw new Error(`HEIC: a box of size ${size} at ${at}`);
    boxes.push({ start: at, type: buf.toString('latin1', at + 4, at + 8), end: at + size });
    at += size;
  }
  return boxes;
}

function boxNamed(boxes: Box[], type: string): Box {
  const found = boxes.find((b) => b.type === type);
  if (found === undefined) throw new Error(`HEIC: no ${type} box`);
  return found;
}

const u32 = (value: number): Buffer => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value, 0);
  return out;
};
const u16 = (value: number): Buffer => {
  const out = Buffer.alloc(2);
  out.writeUInt16BE(value, 0);
  return out;
};

/** A box of `type` holding `payload`. */
const boxOf = (type: string, ...payload: Buffer[]): Buffer => {
  const body = Buffer.concat(payload);
  return Buffer.concat([u32(8 + body.length), Buffer.from(type, 'latin1'), body]);
};

/** The `irot` property: the image is shown turned `quarterTurns` quarter turns anticlockwise. */
export const irotProperty = (quarterTurns: 1 | 2 | 3): Buffer => boxOf('irot', Buffer.from([quarterTurns]));

/** The `colr` property with an `nclx` colour description (H.273 code points). */
export const nclxProperty = (colour: Colour): Buffer =>
  boxOf('colr', Buffer.from('nclx', 'latin1'), u16(colour.primaries), u16(colour.transfer), u16(colour.matrix), Buffer.from([0x80]));

/** The `colr` property holding an ICC profile. */
export const iccProperty = (profile: Buffer): Buffer => boxOf('colr', Buffer.from('prof', 'latin1'), profile);

/** Where the ipma box keeps the property associations of `itemId`: the count's position and where the entry ends. */
function ipmaEntry(buf: Buffer, ipma: Box, itemId: number): { countAt: number; end: number; wide: boolean } {
  const version = buf[ipma.start + 8]!;
  const wide = (buf.readUIntBE(ipma.start + 9, 3) & 1) === 1;
  const idSize = version === 0 ? 2 : 4;
  const entries = buf.readUInt32BE(ipma.start + 12);
  let at = ipma.start + 16;
  for (let i = 0; i < entries; i++) {
    const id = idSize === 2 ? buf.readUInt16BE(at) : buf.readUInt32BE(at);
    const next = at + idSize + 1 + buf[at + idSize]! * (wide ? 2 : 1);
    if (id === itemId) return { countAt: at + idSize, end: next, wide };
    at = next;
  }
  throw new Error(`HEIC: item ${itemId} has no property associations`);
}

/** Adds `delta` to every absolute offset an `iloc` box holds: the file after the grown `meta` box moved by it. */
function shiftOffsets(buf: Buffer, iloc: Box, delta: number): void {
  const version = buf[iloc.start + 8]!;
  const sizes = buf.readUInt16BE(iloc.start + 12);
  const [offsetSize, lengthSize, baseSize] = [sizes >> 12, (sizes >> 8) & 15, (sizes >> 4) & 15];
  const indexSize = version === 0 ? 0 : sizes & 15;
  const idSize = version < 2 ? 2 : 4;
  let at = iloc.start + 14;
  const items = version < 2 ? buf.readUInt16BE(at) : buf.readUInt32BE(at);
  at += idSize;
  for (let i = 0; i < items; i++) {
    at += idSize;
    const absolute = version === 0 || (buf.readUInt16BE(at) & 15) === 0;
    at += version === 0 ? 2 : 4; // the construction method (versions 1 and 2) and the data reference index
    const baseAt = at;
    at += baseSize;
    const extents = buf.readUInt16BE(at);
    at += 2;
    for (let e = 0; e < extents; e++) {
      at += indexSize;
      if (absolute && baseSize === 0) buf.writeUIntBE(buf.readUIntBE(at, offsetSize) + delta, at, offsetSize);
      at += offsetSize + lengthSize;
    }
    if (absolute && baseSize > 0) buf.writeUIntBE(buf.readUIntBE(baseAt, baseSize) + delta, baseAt, baseSize);
  }
}

/**
 * The HEIC with one more item property (`property`, a whole box) on its primary image. Every size that holds the
 * change grows with it and the `iloc` offsets that moved are shifted, so libheif and ExifTool read it as if the
 * encoder had written it. heif-enc 1.15 cannot write a rotation or a colour description; phones and cameras do.
 */
export function withProperty(heic: Buffer, property: Buffer, essential: boolean): Buffer {
  const meta = boxNamed(boxesIn(heic, 0, heic.length), 'meta');
  const children = boxesIn(heic, meta.start + 12, meta.end); // a full box: four bytes of version and flags
  const pitm = boxNamed(children, 'pitm');
  const primary = heic[pitm.start + 8] === 0 ? heic.readUInt16BE(pitm.start + 12) : heic.readUInt32BE(pitm.start + 12);
  const iprp = boxNamed(children, 'iprp');
  const inner = boxesIn(heic, iprp.start + 8, iprp.end);
  const ipco = boxNamed(inner, 'ipco');
  const ipma = boxNamed(inner, 'ipma');
  if (ipco.end !== ipma.start) throw new Error('HEIC: ipma does not follow ipco');
  const index = boxesIn(heic, ipco.start + 8, ipco.end).length + 1;
  const entry = ipmaEntry(heic, ipma, primary);
  const flag = essential ? 1 : 0;
  const association = entry.wide ? u16((flag << 15) | index) : Buffer.from([(flag << 7) | index]);
  const grown = Buffer.concat([
    heic.subarray(0, ipco.end),
    property,
    heic.subarray(ipma.start, entry.end),
    association,
    heic.subarray(entry.end),
  ]);
  const delta = property.length + association.length;
  grown[entry.countAt + property.length] = grown[entry.countAt + property.length]! + 1;
  grown.writeUInt32BE(ipco.end - ipco.start + property.length, ipco.start);
  grown.writeUInt32BE(ipma.end - ipma.start + association.length, ipma.start + property.length);
  grown.writeUInt32BE(iprp.end - iprp.start + delta, iprp.start);
  grown.writeUInt32BE(meta.end - meta.start + delta, meta.start);
  shiftOffsets(grown, boxNamed(children, 'iloc'), delta);
  return grown;
}

/** An ICC profile of a header and one tag (a copyright): ExifTool reads it and a copy can be told by it. */
export function tinyIccProfile(): Buffer {
  const profile = Buffer.alloc(156);
  profile.writeUInt32BE(profile.length, 0);
  profile.writeUInt32BE(0x02400000, 8); // version 2.4
  profile.write('mntr', 12, 'latin1'); // device class: display
  profile.write('RGB ', 16, 'latin1');
  profile.write('XYZ ', 20, 'latin1');
  profile.write('acsp', 36, 'latin1');
  profile.writeUInt32BE(0x0000f6d6, 68); // the D50 illuminant
  profile.writeUInt32BE(0x00010000, 72);
  profile.writeUInt32BE(0x0000d32d, 76);
  // One tag, the copyright: a `text` element at 144.
  profile.writeUInt32BE(1, 128);
  profile.write('cprt', 132, 'latin1');
  profile.writeUInt32BE(144, 136);
  profile.writeUInt32BE(12, 140);
  profile.write('text', 144, 'latin1');
  profile.write('AIM', 152, 'latin1');
  return profile;
}

/** The colour description of a 10-bit file: H.273 colour primaries, transfer characteristics and matrix coefficients. */
export interface Colour {
  primaries: number;
  transfer: number;
  matrix: number;
}
export const SDR_COLOUR: Colour = { primaries: 1, transfer: 13, matrix: 6 };
export const PQ_COLOUR: Colour = { primaries: 9, transfer: 16, matrix: 9 };
export const HLG_COLOUR: Colour = { primaries: 9, transfer: 18, matrix: 9 };

/** The camera tags of the lane's HEICs, the ones a derived JPEG must keep. */
export const CAMERA_TAGS = {
  Make: 'Canon',
  Model: 'EOS R5',
  DateTimeOriginal: '2026:10:23 14:05:06',
  OffsetTimeOriginal: '+02:00',
  OffsetTime: '+02:00',
  Copyright: 'AIM lane',
  'XMP-dc:Title': 'Lane scene',
  // A position (north, east) and an exposure, to see them survive the copy.
  GPSLatitude: 52.52,
  GPSLongitude: 13.405,
  ExposureTime: '1/250',
  FNumber: 2.8,
  ISO: 400,
} as const;

/** How a lane HEIC is made. */
export interface HeicSpec {
  file: string;
  /** 10 makes a 10-bit file (from a 16-bit PNG); 8 by default. */
  bits?: 8 | 10;
  /** A thumbnail image the encoder codes with HEVC too (the file's embedded preview). */
  thumbnail?: boolean;
  /** Two images in the one file (an image collection); the first is the primary. */
  images?: 2;
  /** The primary image is shown turned this many quarter turns anticlockwise (the `irot` property). */
  quarterTurns?: 1 | 2 | 3;
  colour?: Colour;
  icc?: boolean;
  /** EXIF `Orientation` as a number (6 = rotate 90 CW), written with the other tags. */
  orientation?: number;
  /** No camera tags at all (a file that carries no EXIF). */
  bare?: boolean;
}

export const HEIC_NAMES = ['plain', 'exifRotated', 'rotated', 'preview', 'tenBit', 'pq', 'hlg', 'icc', 'collection', 'bare'] as const;
export type HeicName = (typeof HEIC_NAMES)[number];

/** The lane's HEICs; what each one is for is in the HEIC lane test. */
export const HEICS: Record<HeicName, HeicSpec> = {
  plain: { file: 'plain.heic' },
  // The encoder keeps EXIF Orientation 6 and writes no rotation property: the pixels are as drawn.
  exifRotated: { file: 'exif-rotated.HEIC', orientation: 6 },
  // What a phone writes for a portrait: the rotation property and the same turn in EXIF.
  rotated: { file: 'rotated.heic', quarterTurns: 1, orientation: 8 },
  preview: { file: 'preview.heic', thumbnail: true },
  tenBit: { file: 'ten-bit.hif', bits: 10, colour: SDR_COLOUR },
  pq: { file: 'pq.HIF', bits: 10, colour: PQ_COLOUR },
  hlg: { file: 'hlg.hif', bits: 10, colour: HLG_COLOUR },
  icc: { file: 'icc.heif', icc: true },
  collection: { file: 'collection.heic', images: 2 },
  bare: { file: 'bare.heic', bare: true },
};

/** Makes one HEIC in `dir` and returns its path. */
export async function makeHeic(dir: string, spec: HeicSpec): Promise<string> {
  await mkdir(dir, { recursive: true });
  const out = path.join(dir, spec.file);
  const png = path.join(dir, `${spec.file}.png`);
  await writeFile(png, scenePng(spec.bits === 10 ? 16 : 8));
  const sources = spec.images === 2 ? [png, png] : [png];
  const bits = spec.bits === 10 ? ['-b', '10'] : [];
  await execFileAsync('heif-enc', ['-q', '90', ...bits, ...(spec.thumbnail ? ['-t', '128'] : []), ...sources, '-o', out], { maxBuffer: MAX_BUFFER });
  await rm(png, { force: true });
  let heic: Buffer = await readFile(out);
  if (spec.quarterTurns !== undefined) heic = withProperty(heic, irotProperty(spec.quarterTurns), true);
  if (spec.colour !== undefined) heic = withProperty(heic, nclxProperty(spec.colour), false);
  if (spec.icc === true) heic = withProperty(heic, iccProperty(tinyIccProfile()), false);
  await writeFile(out, heic);
  if (spec.bare !== true) {
    const orientation = spec.orientation === undefined ? {} : { 'Orientation#': spec.orientation };
    await getExiftool().write(out, { ...CAMERA_TAGS, ...orientation }, { writeArgs: ['-overwrite_original'] });
  }
  return out;
}

/** Makes every lane HEIC in `dir` (in parallel), by name. */
export async function makeHeics(dir: string): Promise<Record<HeicName, string>> {
  const made = await Promise.all(HEIC_NAMES.map(async (name) => [name, await makeHeic(dir, HEICS[name])] as const));
  return Object.fromEntries(made) as Record<HeicName, string>;
}

// --- MPO and RAW (Task 105) ---------------------------------------------------------------------------------
// An MPO is built from bytes alone: two copies of the 1x1 JPEG (told apart by a comment segment), the first carrying EXIF
// with a thumbnail JPEG (a naive scan for the `ff d8` of a second image would stop in it) and a minimal MPF index.

const u16le = (value: number): Buffer => {
  const out = Buffer.alloc(2);
  out.writeUInt16LE(value, 0);
  return out;
};
const u32le = (value: number): Buffer => {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value, 0);
  return out;
};

/** One JPEG marker segment: `ff`, the marker, and the length (which counts its own two bytes) before the payload. */
const jpegSegment = (marker: number, payload: Buffer): Buffer => Buffer.concat([Buffer.from([0xff, marker]), u16(2 + payload.length), payload]);

/**
 * The 1x1 JPEG with a comment segment right after its SOI, so two of them differ in bytes, and the EOI marker `TINY_JPEG`
 * leaves off (decoders accept that; a file holding two images cannot).
 */
const commentedJpeg = (comment: string): Buffer =>
  Buffer.concat([TINY_JPEG.subarray(0, 2), jpegSegment(0xfe, Buffer.from(comment, 'latin1')), TINY_JPEG.subarray(2), Buffer.from([0xff, 0xd9])]);

/** The EXIF payload (`Exif\0\0`, a little-endian TIFF): IFD0 with Make and Model, and IFD1 pointing at `thumbnail`. */
function exifWithThumbnail(make: string, model: string, thumbnail: Buffer): Buffer {
  const ascii = (text: string): Buffer => Buffer.from(`${text}\0`, 'latin1');
  const [makeText, modelText] = [ascii(make), ascii(model)];
  const ifd0 = 8;
  const ifd0Size = 2 + 2 * 12 + 4;
  const textAt = ifd0 + ifd0Size;
  const ifd1 = textAt + makeText.length + modelText.length;
  const ifd1Size = 2 + 3 * 12 + 4;
  const thumbAt = ifd1 + ifd1Size;
  const entry = (tag: number, type: number, count: number, value: number): Buffer => Buffer.concat([u16le(tag), u16le(type), u32le(count), u32le(value)]);
  return Buffer.concat([
    Buffer.from('Exif\0\0II*\0', 'latin1'),
    u32le(ifd0),
    u16le(2),
    entry(0x010f, 2, makeText.length, textAt),
    entry(0x0110, 2, modelText.length, textAt + makeText.length),
    u32le(ifd1),
    makeText,
    modelText,
    u16le(3),
    entry(0x0103, 3, 1, 6), // Compression: JPEG
    entry(0x0201, 4, 1, thumbAt), // JPEGInterchangeFormat
    entry(0x0202, 4, 1, thumbnail.length), // JPEGInterchangeFormatLength
    u32le(0),
    thumbnail,
  ]);
}

/** The MPF payload (`MPF\0`, a little-endian TIFF) listing two images; `second` is where the second starts, from its header. */
function mpfIndex(firstSize: number, secondSize: number, second: number): Buffer {
  const entry = (tag: number, type: number, count: number, value: Buffer): Buffer => Buffer.concat([u16le(tag), u16le(type), u32le(count), value]);
  const indexAt = 8 + 2 + 3 * 12 + 4;
  const image = (attribute: number, size: number, offset: number): Buffer => Buffer.concat([u32le(attribute), u32le(size), u32le(offset), u16le(0), u16le(0)]);
  return Buffer.concat([
    Buffer.from('MPF\0II*\0', 'latin1'),
    u32le(8),
    u16le(3),
    entry(0xb000, 7, 4, Buffer.from('0100', 'latin1')),
    entry(0xb001, 4, 1, u32le(2)),
    entry(0xb002, 7, 32, u32le(indexAt)),
    u32le(0),
    image(0x20030000, firstSize, 0), // the representative, baseline image
    image(0x00020000, secondSize, second),
  ]);
}

/** A made MPO and its two images exactly as they lie in it. */
export interface MadeMpo {
  /** The whole file. */
  file: Buffer;
  left: Buffer;
  right: Buffer;
}

/**
 * Two 1x1 JPEGs back to back: the left eye with EXIF (Make `AIM Corp`, Model `3D-1`, and a thumbnail JPEG of its own) and an MPF
 * index, the right eye with none. The left comes first, as in a camera's file.
 */
export function makeMpo(): MadeMpo {
  const right = commentedJpeg('right');
  const thumbnail = commentedJpeg('thumb');
  const body = commentedJpeg('left').subarray(2); // everything after the SOI
  const exif = jpegSegment(0xe1, exifWithThumbnail('AIM Corp', '3D-1', thumbnail));
  const withIndex = (second: number): Buffer =>
    Buffer.concat([Buffer.from([0xff, 0xd8]), exif, jpegSegment(0xe2, mpfIndex(0, right.length, second)), body]);
  const sized = withIndex(0);
  // The index counts from the MPF header (after `ff e2`, the length and `MPF\0`), which lies after SOI and the EXIF segment.
  const mpfHeaderAt = 2 + exif.length + 4 + 4;
  const left = withIndex(sized.length - mpfHeaderAt);
  return { file: Buffer.concat([left, right]), left, right };
}

/** Writes an MPO named `file` and returns its two images. */
export async function writeMpo(file: string): Promise<MadeMpo> {
  const mpo = makeMpo();
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, mpo.file);
  return mpo;
}

// --- Exposure brackets (Task 110) -----------------------------------------------------------------------------
// One scene shot at several exposures, the frames of an HDR merge (and, with the stops left alone, of the other bracket
// transforms): a fractal (ffmpeg's `mandelbrot` source, full of detail for Hugin to find control points in, which a flat test
// pattern is not), cropped a few pixels differently per frame as a hand-held bracket drifts, and brightened or darkened by
// gamma. exiftool writes the camera tags and the exposure compensation; the makers' own bracketing tags (Canon's
// `AEBBracketValue`, Nikon's `ExposureBracketValue`) cannot be written into a JPEG that has no maker note (exiftool accepts
// the command and writes nothing), so the lane's brackets are formed by the fallback of Task 109's grouping: the same second
// and an exposure compensation the series lacks.

/** How a lane bracket is made. */
export interface BracketSpec {
  /** The exposure of each frame in stops, in shooting order; -2, 0, +2 by default. Fractions are fine (`-2 / 3`): exiftool stores the compensation as a rational and reads it back as the string `"-2/3"` (R579). */
  stops?: readonly number[];
  /** The first frame's number: `IMG_0001.JPG` by default. */
  startAt?: number;
  /** The second of `DateTimeOriginal` (`2026:05:01 10:00:<second>`) all frames share; 7 by default. */
  second?: number;
  /** EXIF `Orientation` as a number (6 = rotate 90 CW) written to every frame; none by default. */
  orientation?: number;
}

/** The size of each bracket frame: a window of the 800x600 scene. */
export const BRACKET_FRAME = { width: 760, height: 560 } as const;

/** Gamma that brightens (above 1) or darkens (below 1) a frame by `stops`. */
const gammaOf = (stops: number): number => 2 ** (stops / 2);

/**
 * A bracket in `dir`: `IMG_000N.JPG` per stop, the same scene, each window a few pixels off the last, each frame's
 * `ExposureCompensation` its stop, all with one `DateTimeOriginal` second and the same Make and Model. Returns the paths in
 * shooting order.
 */
export async function makeBracket(dir: string, spec: BracketSpec = {}): Promise<string[]> {
  const stops = spec.stops ?? [-2, 0, 2];
  const startAt = spec.startAt ?? 1;
  await mkdir(dir, { recursive: true });
  const scene = path.join(dir, `scene-${startAt}.png`);
  await ffmpeg(['-f', 'lavfi', '-i', 'mandelbrot=size=800x600:rate=1', '-frames:v', '1', scene]);
  const files = await Promise.all(
    stops.map(async (stop, i) => {
      const file = path.join(dir, `IMG_${String(startAt + i).padStart(4, '0')}.JPG`);
      const { width, height } = BRACKET_FRAME;
      await ffmpeg(['-i', scene, '-vf', `crop=${width}:${height}:${10 + i * 4}:${12 - i * 3},eq=gamma=${gammaOf(stop).toFixed(4)}`, '-q:v', '2', file]);
      const orientation = spec.orientation === undefined ? {} : { 'Orientation#': spec.orientation };
      const taken = `2026:05:01 10:00:${String(spec.second ?? 7).padStart(2, '0')}`;
      await getExiftool().write(file, { Make: 'Canon', Model: 'EOS R5', DateTimeOriginal: taken, ExposureCompensation: stop, ...orientation }, { writeArgs: ['-overwrite_original'] });
      return file;
    }),
  );
  await rm(scene, { force: true });
  return files;
}

// --- Focus brackets (Task 112) ---------------------------------------------------------------------------------
// One textured scene shot with the focus moved a step each time: a fractal (ffmpeg's `mandelbrot` source, which Hugin finds
// control points in; its smooth colour fields have nothing to lose when out of focus) overlaid with a fine sinusoidal pattern, a few
// pixels per cycle, so every band has detail that a blur removes and that survives the resampling of the alignment (per-pixel noise
// does not: measured). Frame i is sharp in the i-th vertical band of the scene and Gaussian-blurred towards both
// sides, the way a focus plane falls off (a hard edge between sharp and blurred would make a seam no real frame has), then cropped
// a few pixels differently per frame as a hand-held series drifts. A stack of them is sharp in every band. The frames are one
// second apart and say nothing about bracketing (ExifTool cannot write a maker's focus tags into a generated JPEG), so the lane
// groups them by `sequence`.

/** How a lane focus bracket is made. */
export interface FocusBracketSpec {
  /** How many frames, and so how many sharp bands; 3 by default. */
  frames?: number;
  /** The first frame's number: `P0001.JPG` by default. */
  startAt?: number;
  /** The blur (a Gaussian sigma in pixels) of the parts out of focus; 6 by default. */
  sigma?: number;
  /** EXIF `Orientation` as a number (6 = rotate 90 CW) written to every frame; none by default. */
  orientation?: number;
  /** Focus breathing: each frame is this much (a fraction, 0.012 = 1.2 %) more magnified than the one before; none by default. */
  breathing?: number;
}

/** The scene every focus frame is a window of: a little larger than a frame (`BRACKET_FRAME`), so a hand-held drift stays inside it. */
export const FOCUS_SCENE = { width: 800, height: 600 } as const;
/** How wide a band is fully sharp, either side of its centre, and how far the sharpness then falls off (scene pixels). */
export const FOCUS_SHARP_HALF = 80;
const FOCUS_FALLOFF = 120;

/** What `makeFocusBracket` made: the frames in shooting order, where each is sharpest, and where its window starts in the scene. */
export interface MadeFocusBracket {
  files: string[];
  /** The scene x of the middle of the band frame i is sharp in: fully sharp within `FOCUS_SHARP_HALF` pixels either side. */
  centres: number[];
  /** Where frame i's window starts in the scene: its picture pixel (px, py) is the scene's (origin.x + px, origin.y + py). */
  origins: Array<{ x: number; y: number }>;
}

/**
 * A focus bracket in `dir`: `P000N.JPG` per frame, the same scene, frame i sharp around band i, each window a few pixels off the
 * last, one `DateTimeOriginal` second apart, the same Make and Model.
 */
export async function makeFocusBracket(dir: string, spec: FocusBracketSpec = {}): Promise<MadeFocusBracket> {
  const frames = spec.frames ?? 3;
  const startAt = spec.startAt ?? 1;
  const sigma = spec.sigma ?? 6;
  await mkdir(dir, { recursive: true });
  const scene = path.join(dir, `scene-${startAt}.png`);
  const { width: sceneWidth, height: sceneHeight } = FOCUS_SCENE;
  const texture = '128+70*sin(X*0.8+Y*0.35)*sin(Y*0.7-X*0.2)';
  const sceneGraph = `[0:v]format=gbrp[fractal];nullsrc=s=${sceneWidth}x${sceneHeight},format=gbrp,geq=r='${texture}':g='${texture}':b='${texture}'[pattern];[fractal][pattern]blend=all_expr='A+(B-128)*0.6'`;
  await ffmpeg(['-f', 'lavfi', '-i', `mandelbrot=size=${sceneWidth}x${sceneHeight}:rate=1:start_scale=0.004`, '-filter_complex', sceneGraph, '-frames:v', '1', scene]);
  const centres = Array.from({ length: frames }, (_, i) => Math.floor((sceneWidth * (2 * i + 1)) / (2 * frames)));
  const origins = centres.map((_, i) => ({ x: 10 + i * 4, y: 12 - i * 3 }));
  const files = await Promise.all(
    centres.map(async (centre, i) => {
      const file = path.join(dir, `P${String(startAt + i).padStart(4, '0')}.JPG`);
      const { width, height } = BRACKET_FRAME;
      // The sharpness at scene column X: 1 within FOCUS_SHARP_HALF of the band's centre, falling to 0 over FOCUS_FALLOFF.
      const falloff = `255*clip((${FOCUS_SHARP_HALF + FOCUS_FALLOFF}-abs(X-${centre}))/${FOCUS_FALLOFF},0,1)`;
      // The scene twice (sharp and blurred), merged by that mask, then the frame's window cut out.
      const zoom = spec.breathing === undefined ? '' : `scale=iw*${(1 + spec.breathing * i).toFixed(4)}:ih*${(1 + spec.breathing * i).toFixed(4)}:flags=bicubic,`;
      const graph = `[0:v]format=gbrp,split=2[sharp][soft];[soft]gblur=sigma=${sigma}[blur];nullsrc=s=${sceneWidth}x${sceneHeight},format=gbrp,geq=r='${falloff}':g='${falloff}':b='${falloff}'[mask];[blur][sharp][mask]maskedmerge,${zoom}crop=${width}:${height}:${origins[i]!.x}:${origins[i]!.y}`;
      await ffmpeg(['-i', scene, '-filter_complex', graph, '-frames:v', '1', '-q:v', '2', file]);
      const taken = `2026:05:01 10:00:${String(7 + i).padStart(2, '0')}`;
      const orientation = spec.orientation === undefined ? {} : { 'Orientation#': spec.orientation };
      await getExiftool().write(file, { Make: 'OM Digital Solutions', Model: 'OM-1', DateTimeOriginal: taken, ...orientation }, { writeArgs: ['-overwrite_original'] });
      return file;
    }),
  );
  await rm(scene, { force: true });
  return { files, centres, origins };
}

// --- Panorama sequences (Task 111) ----------------------------------------------------------------------------
// One wide scene cut into overlapping frames, as a camera panned across it would take them: a fractal again (ffmpeg's
// `mandelbrot`, detail everywhere for `cpfind`), each frame a window of it with 40 % overlap on its neighbour. A portrait
// sequence is the upright frames turned 90 degrees and tagged `Orientation` 6, the way a camera held upright stores them.

/** How a lane panorama sequence is made. */
export interface PanoramaSpec {
  /** How many overlapping frames; 3 by default. */
  frames?: number;
  /** Frames are taller than wide (stored turned, tagged `Orientation` 6, so they show upright); landscape by default. */
  portrait?: boolean;
  /** The first frame's number: `IMG_0001.JPG` by default. */
  startAt?: number;
}

/** What `makePanorama` made: the frames in shooting order, and the scene they are windows of (the stitch should be about its width). */
export interface MadePanorama {
  files: string[];
  /** The upright frame's size (a portrait frame is stored with these swapped). */
  frame: { width: number; height: number };
  scene: { width: number; height: number };
}

/** The upright size of a panorama frame. */
const PANORAMA_FRAME = { landscape: { width: 800, height: 600 }, portrait: { width: 600, height: 800 } } as const;
/** How much of a frame is new compared with the one before it: 60 %, which leaves 40 % overlap. */
const PANORAMA_STEP = 0.6;
/** The lens every panorama frame says it was shot with (Hugin takes the field of view from it). */
const PANORAMA_LENS = { Make: 'Canon', Model: 'EOS R5', FocalLength: 35, FocalLengthIn35mmFormat: 35 } as const;

/**
 * An overlapping sequence in `dir`: `IMG_000N.JPG` per frame, one `DateTimeOriginal` second apart (so a `sequence` group with a
 * gap of a few seconds holds them), the same Make and Model and a 35 mm lens.
 */
export async function makePanorama(dir: string, spec: PanoramaSpec = {}): Promise<MadePanorama> {
  const frames = spec.frames ?? 3;
  const startAt = spec.startAt ?? 1;
  const frame = spec.portrait === true ? PANORAMA_FRAME.portrait : PANORAMA_FRAME.landscape;
  const step = Math.round(frame.width * PANORAMA_STEP);
  const scene = { width: frame.width + step * (frames - 1), height: frame.height };
  await mkdir(dir, { recursive: true });
  const scenePng = path.join(dir, `scene-${startAt}.png`);
  await ffmpeg(['-f', 'lavfi', '-i', `mandelbrot=size=${scene.width}x${scene.height}:rate=1`, '-frames:v', '1', scenePng]);
  const files = await Promise.all(
    Array.from({ length: frames }, async (_, i) => {
      const file = path.join(dir, `IMG_${String(startAt + i).padStart(4, '0')}.JPG`);
      // transpose=2 turns the upright frame 90 degrees counter-clockwise; Orientation 6 says "turn it 90 clockwise to show it".
      const turn = spec.portrait === true ? ',transpose=2' : '';
      await ffmpeg(['-i', scenePng, '-vf', `crop=${frame.width}:${frame.height}:${i * step}:0${turn}`, '-q:v', '2', file]);
      const orientation = spec.portrait === true ? { 'Orientation#': 6 } : {};
      const tags = { ...PANORAMA_LENS, DateTimeOriginal: `2026:05:01 10:00:${String(i).padStart(2, '0')}`, ...orientation };
      await getExiftool().write(file, tags, { writeArgs: ['-overwrite_original'] });
      return file;
    }),
  );
  await rm(scenePng, { force: true });
  return { files, frame, scene };
}

/**
 * Three frames that overlap nothing: the same fractal at three very different zooms and places (800x600 each, the Make, Model and
 * lens of `makePanorama`, one second apart). `cpfind` finds no matching details between them.
 */
export async function makeUnrelated(dir: string): Promise<string[]> {
  await mkdir(dir, { recursive: true });
  const views = ['start_scale=3', 'start_x=-0.6:start_y=0.2:start_scale=0.01', 'start_x=-1.2:start_y=0.1:start_scale=0.002'];
  return Promise.all(
    views.map(async (view, i) => {
      const file = path.join(dir, `IMG_${String(i + 1).padStart(4, '0')}.JPG`);
      await ffmpeg(['-f', 'lavfi', '-i', `mandelbrot=size=800x600:rate=1:${view}`, '-frames:v', '1', '-q:v', '2', file]);
      const tags = { ...PANORAMA_LENS, DateTimeOriginal: `2026:05:01 10:00:${String(i).padStart(2, '0')}` };
      await getExiftool().write(file, tags, { writeArgs: ['-overwrite_original'] });
      return file;
    }),
  );
}
