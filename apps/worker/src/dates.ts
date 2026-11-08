import type { WallClock } from '@aim/core/layout';
import { wallClockFromEpoch } from '@aim/core/layout';
import { ExifTool } from 'exiftool-vendored';
import type { ExifDateTime, Tags } from 'exiftool-vendored';
import pLimit from 'p-limit';

export interface FileDates {
  taken?: WallClock;
  source: 'exif' | 'mtime';
  camera?: string;
  make?: string;
  /**
   * The camera body (Decision 5, R552): the serial number the file carries, the first of `SerialNumber`, `BodySerialNumber`,
   * `InternalSerialNumber` and `CameraSerialNumber`; absent when it has none (make and model do not identify a body).
   * Identical content from one body is a duplicate, across jobs too.
   */
  body?: string;
  suspicious: boolean;
}

export interface ReadDatesOptions {
  concurrency?: number;
  clockOffsetMs: number;
  tz?: string;
  /** Test seam; defaults to a fast exiftool read. */
  read?: (path: string) => Promise<Tags>;
}

/** Wall-clock parts of an EXIF date; any zone on the tag is ignored and no JS Date is involved. */
export function wallClockFromExif(dt: ExifDateTime): WallClock {
  return {
    year: dt.year,
    month: dt.month,
    day: dt.day,
    hour: dt.hour,
    minute: dt.minute,
    second: dt.second ?? 0,
  };
}

/** Shifts a wall-clock by `ms` using UTC arithmetic so the server TZ cannot affect it. */
export function applyOffset(w: WallClock, ms: number): WallClock {
  const d = new Date(Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) + ms);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
  };
}

export function isSuspiciousDate(w: WallClock): boolean {
  return w.year < 2001;
}

let instance: ExifTool | null = null;

/**
 * The worker's exiftool, created on first use and again after endExiftool(). Four processes
 * (GC8) whatever the CPU count; exiftool-vendored's default is a quarter of the CPUs.
 */
export function getExiftool(): ExifTool {
  instance ??= new ExifTool({ maxProcs: 4 });
  return instance;
}

const defaultRead = (path: string): Promise<Tags> => getExiftool().read(path, { readArgs: ['-fast'] });

// A Broadcast Wave's `bext` OriginationDate and OriginationTime come back from ExifTool as one DateTimeOriginal (the
// recorder's wall clock, no zone), so an audio file needs no tag of its own; a plain WAV, MP3 or FLAC has none and
// takes its mtime.
const DATE_TAGS = ['DateTimeOriginal', 'CreateDate', 'MediaCreateDate'] as const;

/** A parsed date and time; a date-only value or an unparsed string is not one. */
function isDateTime(v: unknown): v is ExifDateTime {
  if (typeof v !== 'object' || v === null) return false;
  const { year, hour } = v as { year?: unknown; hour?: unknown };
  return typeof year === 'number' && Number.isFinite(year) && typeof hour === 'number' && Number.isFinite(hour);
}

/** The first capture tag that parses as a date and time. */
function exifDate(tags: Tags): ExifDateTime | undefined {
  for (const name of DATE_TAGS) {
    const dt: unknown = tags[name];
    if (isDateTime(dt)) return dt;
  }
  return undefined;
}

/** QuickTime audio (an m4a): the same container as a video, with the same zoneless UTC `creation_time`. */
const isQuickTimeAudio = (mime: unknown): boolean => mime === 'audio/mp4' || mime === 'audio/x-m4a';

/**
 * The capture wall clock. Photos keep the time as written, whatever zone the tag carries.
 * QuickTime stores zoneless UTC. exiftool-vendored infers that zone only for a `video/` MIME type
 * (`defaultVideosToUTC`), and the instant is then rendered in `tz`. An m4a (`audio/mp4`) has the same
 * UTC date but comes back with no zone and nothing inferred, so its date is read as UTC here and rendered the same way.
 */
function takenWallClock(dt: ExifDateTime, tags: Tags, tz?: string): WallClock {
  const { MIMEType: mime } = tags;
  const video = typeof mime === 'string' && mime.startsWith('video/');
  if ((video || isQuickTimeAudio(mime)) && dt.inferredZone === true) return wallClockFromEpoch(dt.toMillis(), tz);
  if (isQuickTimeAudio(mime) && dt.zone === undefined) {
    return wallClockFromEpoch(Date.UTC(dt.year, dt.month - 1, dt.day, dt.hour, dt.minute, dt.second ?? 0), tz);
  }
  return wallClockFromExif(dt);
}

const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

/** The serial tags, the first present winning: an EXIF body serial, a maker note's, an internal one, a camera's. */
const SERIAL_TAGS = ['SerialNumber', 'BodySerialNumber', 'InternalSerialNumber', 'CameraSerialNumber'] as const;

/** A serial exiftool may hand back as a number (an all-digit one) or a string. */
const serialText = (v: unknown): string | undefined => (typeof v === 'number' && Number.isFinite(v) ? String(v) : text(v));

/** The first serial tag that holds a value. */
function serialOf(tags: Tags): string | undefined {
  for (const name of SERIAL_TAGS) {
    const serial = serialText((tags as Record<string, unknown>)[name]);
    if (serial !== undefined) return serial;
  }
  return undefined;
}

/** Capture dates and camera info per file, in input order. A file exiftool cannot read falls back to mtime. */
export async function readDates(
  files: Array<{ path: string; mtime: number }>,
  opts: ReadDatesOptions,
): Promise<FileDates[]> {
  const limit = pLimit(opts.concurrency ?? 4);
  const read = opts.read ?? defaultRead;
  return Promise.all(
    files.map((file) =>
      limit(async (): Promise<FileDates> => {
        let tags: Tags = {} as Tags;
        try {
          tags = await read(file.path);
        } catch {
          // corrupt or unreadable: use the mtime path below
        }
        const camera = text(tags.Model);
        const make = text(tags.Make);
        const body = serialOf(tags);
        const extra = {
          ...(camera === undefined ? {} : { camera }),
          ...(make === undefined ? {} : { make }),
          ...(body === undefined ? {} : { body }),
        };
        const dt = exifDate(tags);
        if (dt !== undefined) {
          const taken = applyOffset(takenWallClock(dt, tags, opts.tz), opts.clockOffsetMs);
          return { taken, source: 'exif', ...extra, suspicious: isSuspiciousDate(taken) };
        }
        const m = wallClockFromEpoch(file.mtime, opts.tz);
        if (m.year < 1990) return { source: 'mtime', ...extra, suspicious: true };
        const taken = applyOffset(m, opts.clockOffsetMs);
        return { taken, source: 'mtime', ...extra, suspicious: isSuspiciousDate(taken) };
      }),
    ),
  );
}

/**
 * Stops the exiftool process, if one was created; the next read starts a new
 * one. Safe to call when nothing was created and more than once.
 */
export async function endExiftool(): Promise<void> {
  const current = instance;
  instance = null;
  await current?.end();
}
