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

/** The worker's exiftool, created on first use and again after endExiftool(). */
export function getExiftool(): ExifTool {
  instance ??= new ExifTool();
  return instance;
}

const defaultRead = (path: string): Promise<Tags> => getExiftool().read(path, { readArgs: ['-fast'] });

function exifDate(tags: Tags): ExifDateTime | undefined {
  const dt: unknown = tags.DateTimeOriginal ?? tags.CreateDate ?? tags.MediaCreateDate;
  if (typeof dt === 'object' && dt !== null && typeof (dt as { year?: unknown }).year === 'number') {
    return dt as ExifDateTime;
  }
  return undefined;
}

const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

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
        const extra = { ...(camera === undefined ? {} : { camera }), ...(make === undefined ? {} : { make }) };
        const dt = exifDate(tags);
        if (dt !== undefined) {
          const taken = applyOffset(wallClockFromExif(dt), opts.clockOffsetMs);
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
