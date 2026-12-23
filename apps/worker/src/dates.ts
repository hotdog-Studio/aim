import type { WallClock } from '@aim/core/layout';
import { wallClockFromEpoch } from '@aim/core/layout';
import type { MediaBracket } from '@aim/core/plugins';
import { currentPlatform, isDesktop } from '@aim/core/platform';
import { ExifTool } from 'exiftool-vendored';
import type { ExifDateTime, Tags } from 'exiftool-vendored';
import pLimit from 'p-limit';
import { ExiftoolCannotStart, ShippedPerlMissing } from './exiftool-options.ts';
import type { ExiftoolSetup } from './exiftool-options.ts';

export interface FileDates {
  taken?: WallClock;
  source: 'exif' | 'mtime';
  camera?: string;
  make?: string;
  /**
   * The camera body: the serial number the file carries, the first of `SerialNumber`, `BodySerialNumber`,
   * `InternalSerialNumber` and `CameraSerialNumber`; absent when it has none (make and model do not identify a body).
   * Identical content from one body is a duplicate, across jobs too.
   */
  body?: string;
  /** What the capture says about bracketing: see `MediaBracket`; absent when the file says nothing. */
  bracket?: MediaBracket;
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

/** What the worker set at start for a Linux desktop (`prepareExiftool`): the options of the app's own Perl, or why there are none. Unset until it has. */
let setup: ExiftoolSetup | undefined;
/** Test seam: whether this is a Linux desktop, in place of the platform and `AIM_DESKTOP`. */
let desktopOverride: boolean | undefined;

/** Sets the options the next ExifTool is built with on a Linux desktop (`undefined` clears them). Called once, at start, by `prepareExiftool`'s caller. */
export function setExiftoolSetup(next: ExiftoolSetup | undefined): void {
  setup = next;
}

/** Test seam: makes `getExiftool` treat this machine as a Linux desktop (`true`), or as anything else (`false`); `undefined` goes back to the platform and `AIM_DESKTOP`. */
export function setExiftoolDesktop(value: boolean | undefined): void {
  desktopOverride = value;
}

const onLinuxDesktop = (): boolean => desktopOverride ?? (currentPlatform() === 'linux' && isDesktop(process.env));

/**
 * What ExifTool is built with besides `maxProcs`. A Linux desktop starts the app's own Perl and nothing else: until the worker has set the options, or when it found no
 * shipped perl or no script, this throws the error that says why (`ExiftoolCannotStart`) and never builds an ExifTool that would look for a Perl of the system. Elsewhere ExifTool's own defaults.
 */
function exiftoolOptions(): Exclude<ExiftoolSetup, Error> {
  if (!onLinuxDesktop()) return {};
  if (setup === undefined) throw new ShippedPerlMissing('the worker has not looked for it yet');
  if (setup instanceof ExiftoolCannotStart) throw setup;
  return setup;
}

/**
 * The worker's exiftool, created on first use and again after endExiftool(). Four processes
 * whatever the CPU count; exiftool-vendored's default is a quarter of the CPUs. On a Linux desktop it runs on the app's own Perl, or
 * throws `ShippedPerlMissing` (see `exiftoolOptions`).
 */
export function getExiftool(): ExifTool {
  instance ??= new ExifTool({ maxProcs: 4, ...exiftoolOptions() });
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

// --- Bracketing -------------------------------------------------------------------------------
// The makers' tags are read from the one exiftool read the dates already make. The names are the ones exiftool documents
// per maker (Canon's AEB/Bracket tags, Nikon's ExposureBracketValue, Sony's ReleaseMode and Sequence* tags, Fujifilm's
// AutoBracketing and SequenceNumber, Canon's FocusBracketing; Olympus's drive mode is read only for the word "bracket"); they are best effort and a check on real files
// confirms them. A group by bracket falls back to "same second, different exposure compensation" for a file that says nothing.

/** Tags whose value says the shot is part of a bracket unless it reads off. */
const BRACKET_MODE_TAGS = ['BracketMode', 'BracketingMode', 'AutoBracketing', 'AutoExposureBracketing', 'FocusBracketing'] as const;
/** Tags that hold many modes (a drive mode, a release mode): only a value that says "bracket" counts. */
const BRACKET_WORD_TAGS = ['ReleaseMode', 'ReleaseMode2', 'DriveMode'] as const;
/** The bracket's offset for this shot, in EV; a camera writes it for every shot, 0 for the middle one. */
const BRACKET_VALUE_TAGS = ['AEBBracketValue', 'ExposureBracketValue', 'AEBracketValue', 'BracketValue'] as const;

const tagOf = (tags: Tags, name: string): unknown => (tags as Record<string, unknown>)[name];
/**
 * A number, a signed decimal in a string, or a signed fraction in a string. exiftool-vendored hands a positive compensation over as
 * `'+2'` (found in the Linux lane) and prints a fractional one through `PrintFraction` as `'+1/3'`, `'-2/3'`, `'+1/2'`,
 * `'+4/3'` (proved with the vendored exiftool), which is how a third- or half-stop bracket reads. A
 * fraction with a zero denominator is no number.
 */
const numberOf = (v: unknown): number | undefined => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v !== 'string') return undefined;
  const fraction = /^\s{0,3}([+-]?\d{1,6})\/(\d{1,6})\s{0,3}$/.exec(v);
  if (fraction !== null) {
    const ratio = Number(fraction[1]) / Number(fraction[2]);
    return Number.isFinite(ratio) ? ratio : undefined;
  }
  return /^\s{0,3}[+-]?\d{1,6}(\.\d{1,6})?\s{0,3}$/.test(v) ? Number(v) : undefined;
};
/** The first number inside a value (`5 files`, `On (shot 2)`, 3). */
const firstNumber = (v: unknown): number | undefined => {
  if (typeof v === 'number') return numberOf(v);
  const found = typeof v === 'string' ? /\d{1,6}/.exec(v) : null;
  return found === null ? undefined : Number(found[0]);
};
/** The words a tag uses for "not bracketing", lower-cased and trimmed; a single-shot mode is `single` or `single <anything>`. */
const OFF_WORDS = new Set(['', 'off', 'none', 'no', '0', 'disable', 'disabled', 'normal', 'single']);
/** A tag value that says "not bracketing": empty, 0, off, none, no, disabled, normal, or a single-shot mode (`Single`, `Single Shot`). */
const isOff = (v: unknown): boolean => {
  if (v === undefined || v === null || v === false || v === 0) return true;
  if (typeof v !== 'string') return false;
  const word = v.trim().toLowerCase();
  return OFF_WORDS.has(word) || (word.startsWith('single') && !/^single\w/.test(word));
};

/** The tag that says the shot is bracketed, with its value; undefined when none does. */
function bracketMode(tags: Tags): { name: string; value: unknown } | undefined {
  for (const name of BRACKET_MODE_TAGS) {
    const value = tagOf(tags, name);
    if (!isOff(value)) return { name, value };
  }
  for (const name of BRACKET_WORD_TAGS) {
    const value = tagOf(tags, name);
    if (typeof value === 'string' && /bracket/i.test(value)) return { name, value };
  }
  return undefined;
}

/** The shot's place in its series, from the maker's numbering. */
function bracketIndex(tags: Tags, mode: { name: string; value: unknown }): number | undefined {
  if (mode.name === 'AutoExposureBracketing') {
    const numbered = /shot\s*(\d{1,3})/i.exec(String(mode.value))?.[1];
    return numbered === undefined ? undefined : Number(numbered);
  }
  const shot = numberOf(tagOf(tags, 'BracketShotNumber'));
  if (shot !== undefined && shot > 0) return shot;
  return numberOf(tagOf(tags, 'SequenceImageNumber')) ?? numberOf(tagOf(tags, 'SequenceNumber'));
}

/** What the file says about bracketing: the maker's tags when it has them, else the exposure compensation alone (the fallback's input). */
export function bracketOf(tags: Tags): MediaBracket | undefined {
  const bracket: MediaBracket = {};
  const mode = bracketMode(tags);
  const offsets = BRACKET_VALUE_TAGS.map((name) => numberOf(tagOf(tags, name)));
  // Canon writes AEBBracketValue 0 on every photo: an offset marks a bracket only when it is not 0 (a mode tag marks it either way).
  const marked = mode !== undefined || offsets.some((v) => v !== undefined && v !== 0);
  if (marked) {
    const focus = mode !== undefined && (mode.name.startsWith('Focus') || /focus/i.test(String(mode.value)));
    bracket.kind = focus ? 'focus' : 'exposure';
    const index = mode === undefined ? undefined : bracketIndex(tags, mode);
    if (index !== undefined) bracket.index = index;
    const size = mode === undefined ? undefined : firstNumber(tagOf(tags, 'SequenceLength'));
    if (size !== undefined && size > 1) bracket.size = size;
  }
  const ev = offsets.find((v) => v !== undefined) ?? numberOf(tags.ExposureCompensation);
  if (ev !== undefined) bracket.ev = ev;
  return Object.keys(bracket).length === 0 ? undefined : bracket;
}

/** Capture dates and camera info per file, in input order. A file exiftool cannot read falls back to mtime; a Linux desktop without the app's own Perl rejects instead. */
export async function readDates(
  files: Array<{ path: string; mtime: number }>,
  opts: ReadDatesOptions,
): Promise<FileDates[]> {
  const limit = pLimit(opts.concurrency ?? 4);
  const read = opts.read ?? defaultRead;
  return await Promise.all(
    files.map((file) =>
      limit(async (): Promise<FileDates> => {
        let tags: Tags = {} as Tags;
        try {
          tags = await read(file.path);
        } catch (e) {
          // No ExifTool to read with is no fact about this file: the run fails with its words instead of giving every file its modified time.
          if (e instanceof ExiftoolCannotStart) throw e;
          // corrupt or unreadable: use the mtime path below
        }
        const camera = text(tags.Model);
        const make = text(tags.Make);
        const body = serialOf(tags);
        const bracket = bracketOf(tags);
        const extra = {
          ...(camera === undefined ? {} : { camera }),
          ...(make === undefined ? {} : { make }),
          ...(body === undefined ? {} : { body }),
          ...(bracket === undefined ? {} : { bracket }),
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