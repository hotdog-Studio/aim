import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Tags } from 'exiftool-vendored';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeTinyJpeg, writeTinyM4a, writeTinyMp4, writeTinyWav } from '../../../test/helpers/media.ts';
import { applyOffset, bracketOf, endExiftool, getExiftool, isSuspiciousDate, readDates, setExiftoolDesktop, setExiftoolSetup, wallClockFromExif } from './dates.ts';
import { ExiftoolCannotStart, ShippedPerlMissing } from './exiftool-options.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aim-dates-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});
afterAll(async () => {
  await endExiftool();
});

const MTIME_2024 = Date.UTC(2024, 4, 1, 12, 0, 0);

describe('readDates', () => {
  it('reads EXIF wall-clock, camera and make', async () => {
    const p = join(dir, 'a.jpg');
    await writeTinyJpeg(p, { DateTimeOriginal: '2026:10:23 14:30:12', Model: 'X-T4', Make: 'FUJIFILM' });
    const [r] = await readDates([{ path: p, mtime: MTIME_2024 }], { clockOffsetMs: 0 });
    expect(r).toEqual({
      taken: { year: 2026, month: 10, day: 23, hour: 14, minute: 30, second: 12 },
      source: 'exif',
      camera: 'X-T4',
      make: 'FUJIFILM',
      suspicious: false,
    });
  }, 15_000); // a real exiftool under the lane's load (1.3 s measured)

  it('falls back to mtime when there is no EXIF', async () => {
    const p = join(dir, 'b.jpg');
    await writeTinyJpeg(p);
    const [r] = await readDates([{ path: p, mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'UTC' });
    expect(r?.source).toBe('mtime');
    expect(r?.taken).toEqual({ year: 2024, month: 5, day: 1, hour: 12, minute: 0, second: 0 });
    expect(r?.suspicious).toBe(false);
    expect(r?.camera).toBeUndefined();
  });

  it('flags a 1970 mtime as suspicious with no usable date', async () => {
    const p = join(dir, 'c.jpg');
    await writeTinyJpeg(p);
    const [r] = await readDates([{ path: p, mtime: 0 }], { clockOffsetMs: 0, tz: 'UTC' });
    expect(r?.source).toBe('mtime');
    expect(r?.taken).toBeUndefined();
    expect(r?.suspicious).toBe(true);
  });

  it('flags an EXIF date before 2001 as suspicious but keeps it', async () => {
    const p = join(dir, 'd.jpg');
    await writeTinyJpeg(p, { DateTimeOriginal: '1999:12:31 10:00:00' });
    const [r] = await readDates([{ path: p, mtime: MTIME_2024 }], { clockOffsetMs: 0 });
    expect(r?.source).toBe('exif');
    expect(r?.taken?.year).toBe(1999);
    expect(r?.suspicious).toBe(true);
  });

  it('applies the clock offset across midnight', async () => {
    const p = join(dir, 'e.jpg');
    await writeTinyJpeg(p, { DateTimeOriginal: '2026:10:23 23:30:00' });
    const [r] = await readDates([{ path: p, mtime: MTIME_2024 }], { clockOffsetMs: 3_600_000 });
    expect(r?.taken).toEqual({ year: 2026, month: 10, day: 24, hour: 0, minute: 30, second: 0 });
  });

  it('applies the clock offset to mtime fallbacks too', async () => {
    const p = join(dir, 'f.jpg');
    await writeTinyJpeg(p);
    const [r] = await readDates([{ path: p, mtime: Date.UTC(2024, 4, 1, 23, 30) }], {
      clockOffsetMs: 3_600_000,
      tz: 'UTC',
    });
    expect(r?.taken).toEqual({ year: 2024, month: 5, day: 2, hour: 0, minute: 30, second: 0 });
  });

  it('falls back to mtime for a corrupt file without throwing', async () => {
    const p = join(dir, 'bad.jpg');
    await writeFile(p, 'this is not an image');
    const [r] = await readDates([{ path: p, mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'UTC' });
    expect(r?.source).toBe('mtime');
    expect(r?.taken?.year).toBe(2024);
  });

  it('falls back to mtime when the reader rejects', async () => {
    const read = (): Promise<Tags> => Promise.reject(new Error('boom'));
    const [r] = await readDates([{ path: 'x', mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'UTC', read });
    expect(r?.source).toBe('mtime');
  });

  it('keeps input order and reads at most 4 files at once', async () => {
    const files: Array<{ path: string; mtime: number }> = [];
    for (let i = 0; i < 10; i++) {
      const p = join(dir, `f${i}.jpg`);
      await writeTinyJpeg(p, { DateTimeOriginal: `2026:10:23 10:00:0${i}` });
      files.push({ path: p, mtime: MTIME_2024 });
    }
    let inFlight = 0;
    let max = 0;
    const read = async (p: string): Promise<Tags> => {
      inFlight++;
      max = Math.max(max, inFlight);
      try {
        return await getExiftool().read(p, { readArgs: ['-fast'] });
      } finally {
        inFlight--;
      }
    };
    const out = await readDates(files, { clockOffsetMs: 0, read });
    expect(out.map((r) => r.taken?.second)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(max).toBeLessThanOrEqual(4);
    expect(max).toBeGreaterThanOrEqual(2);
  }, 15_000); // a real exiftool under the lane's load (0.8 s measured)
});

describe('readDates zones and tag choice', () => {
  it('renders a zoneless QuickTime date (stored as UTC) in the worker zone', async () => {
    const p = join(dir, 'clip.mp4');
    await writeTinyMp4(p);
    await getExiftool().write(p, { CreateDate: '2026:10:23 12:30:00' }, { writeArgs: ['-overwrite_original'] });
    const [nz] = await readDates([{ path: p, mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'Pacific/Auckland' });
    expect(nz?.taken).toEqual({ year: 2026, month: 10, day: 24, hour: 1, minute: 30, second: 0 });
    const [utc] = await readDates([{ path: p, mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'UTC' });
    expect(utc?.taken).toEqual({ year: 2026, month: 10, day: 23, hour: 12, minute: 30, second: 0 });
  });

  it('keeps a photo with an explicit offset at its written wall clock', async () => {
    const p = join(dir, 'zoned.jpg');
    await writeTinyJpeg(p, { DateTimeOriginal: '2026:10:23 23:30:00', OffsetTimeOriginal: '+13:00' });
    const [r] = await readDates([{ path: p, mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'UTC' });
    expect(r?.taken).toEqual({ year: 2026, month: 10, day: 23, hour: 23, minute: 30, second: 0 });
  });

  it('takes the first tag that parses as a date and time, skipping strings and date-only values', async () => {
    const createDate = { year: 2026, month: 10, day: 22, hour: 8, minute: 15, second: 0 };
    const read = async (): Promise<Tags> =>
      ({
        DateTimeOriginal: '0000:00:00 00:00:00',
        CreateDate: { year: 2026, month: 10, day: 21 },
        MediaCreateDate: createDate,
      }) as unknown as Tags;
    const [r] = await readDates([{ path: 'x', mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'UTC', read });
    expect(r).toMatchObject({ source: 'exif', taken: createDate });
  });

  it('falls back to mtime when no tag carries a time', async () => {
    const read = async (): Promise<Tags> => ({ DateTimeOriginal: { year: 2026, month: 10, day: 21 } }) as unknown as Tags;
    const [r] = await readDates([{ path: 'x', mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'UTC', read });
    expect(r?.source).toBe('mtime');
    expect(r?.taken?.year).toBe(2024);
  });
});

describe('readDates for audio', () => {
  it('dates a Broadcast Wave from its bext origination date and time, as written', async () => {
    const p = join(dir, 'ZOOM0001.WAV');
    await writeTinyWav(p, { bext: { date: '2026-10-23', time: '23:30:12' } });
    const [r] = await readDates([{ path: p, mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'Pacific/Auckland' });
    expect(r).toMatchObject({ source: 'exif', taken: { year: 2026, month: 10, day: 23, hour: 23, minute: 30, second: 12 }, suspicious: false });
  });

  it('applies the clock offset to a bext date like any capture date', async () => {
    const p = join(dir, 'ZOOM0002.WAV');
    await writeTinyWav(p, { bext: { date: '2026-10-23', time: '23:30:12' } });
    const [r] = await readDates([{ path: p, mtime: MTIME_2024 }], { clockOffsetMs: 3_600_000, tz: 'UTC' });
    expect(r?.taken).toEqual({ year: 2026, month: 10, day: 24, hour: 0, minute: 30, second: 12 });
  });

  describe('a real m4a (ftyp brand M4A, MIME audio/mp4)', () => {
    const CREATED = Date.UTC(2026, 9, 23, 12, 30, 0);

    it('reads its zoneless QuickTime creation time as UTC and shows it in the worker zone, like a video', async () => {
      const p = join(dir, 'REC0001.m4a');
      await writeTinyM4a(p, CREATED);
      const [nz] = await readDates([{ path: p, mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'Pacific/Auckland' });
      expect(nz).toMatchObject({ source: 'exif', taken: { year: 2026, month: 10, day: 24, hour: 1, minute: 30, second: 0 } });
    });

    it('is the UTC clock itself in a UTC worker', async () => {
      const p = join(dir, 'REC0002.m4a');
      await writeTinyM4a(p, CREATED);
      const [utc] = await readDates([{ path: p, mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'UTC' });
      expect(utc?.taken).toEqual({ year: 2026, month: 10, day: 23, hour: 12, minute: 30, second: 0 });
    });

    it('has the MIME type ExifTool gives an audio file, which exiftool-vendored does not treat as video', async () => {
      const p = join(dir, 'REC0003.m4a');
      await writeTinyM4a(p, CREATED);
      const tags = await getExiftool().read(p, { readArgs: ['-fast'] });
      expect([tags.MIMEType, (tags.CreateDate as { inferredZone?: boolean } | undefined)?.inferredZone]).toEqual(['audio/mp4', false]);
    });
  });

  it('regression pin: an isom MP4 renamed .m4a is a video to ExifTool and keeps converting', async () => {
    const p = join(dir, 'REC0004.m4a');
    await writeTinyMp4(p);
    await getExiftool().write(p, { CreateDate: '2026:10:23 12:30:00' }, { writeArgs: ['-overwrite_original'] });
    const [nz] = await readDates([{ path: p, mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'Pacific/Auckland' });
    expect(nz?.taken).toEqual({ year: 2026, month: 10, day: 24, hour: 1, minute: 30, second: 0 });
  });

  it.each(['audio/mp4', 'audio/x-m4a', 'video/mp4'])('converts a zone inferred for a %s file, and only that', async (mime) => {
    const inferred = { year: 2026, month: 10, day: 23, hour: 12, minute: 30, second: 0, inferredZone: true, toMillis: () => Date.UTC(2026, 9, 23, 12, 30, 0) };
    const read = async (): Promise<Tags> => ({ CreateDate: inferred, MIMEType: mime }) as unknown as Tags;
    const [r] = await readDates([{ path: 'x', mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'Pacific/Auckland', read });
    expect(r?.taken).toMatchObject({ day: 24, hour: 1, minute: 30 });
  });

  it('reads the zoneless date of an audio/x-m4a file as UTC too, and a date with an explicit zone as written', async () => {
    const zoneless = { year: 2026, month: 10, day: 23, hour: 12, minute: 30, second: 0, inferredZone: false };
    const zoned = { ...zoneless, zone: 'UTC+2' };
    const at = (date: unknown) => readDates([{ path: 'x', mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'Pacific/Auckland', read: async () => ({ CreateDate: date, MIMEType: 'audio/x-m4a' }) as unknown as Tags });
    const [a] = await at(zoneless);
    const [b] = await at(zoned);
    expect([a?.taken?.day, a?.taken?.hour, b?.taken?.day, b?.taken?.hour]).toEqual([24, 1, 23, 12]);
  });

  it('keeps an inferred zone of an audio/x-wav file as written: only QuickTime audio is converted', async () => {
    const inferred = { year: 2026, month: 10, day: 23, hour: 12, minute: 30, second: 0, inferredZone: true, toMillis: () => Date.UTC(2026, 9, 23, 12, 30, 0) };
    const read = async (): Promise<Tags> => ({ DateTimeOriginal: inferred, MIMEType: 'audio/x-wav' }) as unknown as Tags;
    const [r] = await readDates([{ path: 'x', mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'Pacific/Auckland', read });
    expect(r?.taken).toMatchObject({ day: 23, hour: 12, minute: 30 });
  });

  it('falls back to the mtime for a WAV with no bext chunk', async () => {
    const p = join(dir, 'ZOOM0003.WAV');
    await writeTinyWav(p);
    const [r] = await readDates([{ path: p, mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'UTC' });
    expect(r).toMatchObject({ source: 'mtime', taken: { year: 2024, month: 5, day: 1, hour: 12 } });
  });

  it('flags a bext date before 2001 as suspicious: a recorder whose clock was never set', async () => {
    const p = join(dir, 'ZOOM0004.WAV');
    await writeTinyWav(p, { bext: { date: '2000-01-01', time: '00:00:05' } });
    const [r] = await readDates([{ path: p, mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'UTC' });
    expect(r).toMatchObject({ source: 'exif', suspicious: true });
  });
});

describe('helpers', () => {
  it('wallClockFromExif ignores zone and defaults missing seconds', () => {
    const dt = { year: 2026, month: 1, day: 2, hour: 3, minute: 4, second: undefined, zone: 'UTC+5' };
    expect(wallClockFromExif(dt as never)).toEqual({ year: 2026, month: 1, day: 2, hour: 3, minute: 4, second: 0 });
  });

  it('applyOffset is zone-independent and handles negative offsets', () => {
    const w = { year: 2026, month: 1, day: 1, hour: 0, minute: 10, second: 0 };
    expect(applyOffset(w, -3_600_000)).toEqual({ year: 2025, month: 12, day: 31, hour: 23, minute: 10, second: 0 });
  });

  it('isSuspiciousDate is year < 2001', () => {
    const w = { year: 2000, month: 12, day: 31, hour: 0, minute: 0, second: 0 };
    expect(isSuspiciousDate(w)).toBe(true);
    expect(isSuspiciousDate({ ...w, year: 2001 })).toBe(false);
  });
});

describe('writeTinyMp4', () => {
  it('is recognised by exiftool as MP4', async () => {
    const p = join(dir, 'clip.mp4');
    await writeTinyMp4(p);
    const t = await getExiftool().read(p);
    expect(t.FileType).toBe('MP4');
    expect(t.errors ?? []).toEqual([]);
  });
});

describe('getExiftool', () => {
  it('runs four exiftool processes, whatever the CPU count', () => {
    expect(getExiftool().options.maxProcs).toBe(4);
  });
});

describe('endExiftool', () => {
  it('is safe to call twice, and with nothing created', async () => {
    await expect(endExiftool()).resolves.toBeUndefined();
    await expect(endExiftool()).resolves.toBeUndefined();
  });

  it('hands out a new instance after ending the old one', async () => {
    const first = getExiftool();
    expect(getExiftool()).toBe(first);
    await endExiftool();
    expect(getExiftool()).not.toBe(first);
  });

  it('a read after endExiftool starts a fresh exiftool', async () => {
    const p = join(dir, 'after-end.jpg');
    await writeTinyJpeg(p, { DateTimeOriginal: '2026:10:23 14:30:12' });
    await readDates([{ path: p, mtime: MTIME_2024 }], { clockOffsetMs: 0 });
    await endExiftool();
    const [r] = await readDates([{ path: p, mtime: MTIME_2024 }], { clockOffsetMs: 0 });
    expect(r?.source).toBe('exif');
    expect(r?.taken?.hour).toBe(14);
  }, 20_000); // two real exiftool starts under the lane's load (1.7 s measured)
});

describe('getExiftool on a Linux desktop: only ever the app\'s own Perl', () => {
  const OPTIONS = { exiftoolPath: '/opt/aim/tools/perl/usr/bin/perl', ignoreShebang: false, checkPerl: false, exiftoolArgs: ['/opt/aim/exiftool', '-stay_open', 'True', '-@', '-'], exiftoolEnv: { PERL5LIB: '/opt/aim/tools/perl/usr/share/perl/5.34' } };

  beforeEach(async () => {
    await endExiftool();
    setExiftoolDesktop(true);
  });
  afterEach(async () => {
    await endExiftool();
    setExiftoolDesktop(undefined);
    setExiftoolSetup(undefined);
  });

  it('builds with the options the worker set at start, over its four processes, and nothing else of the defaults that name a Perl', () => {
    setExiftoolSetup(OPTIONS);
    const { options } = getExiftool();
    expect(options.maxProcs).toBe(4);
    expect(options).toMatchObject(OPTIONS);
  });

  it('keeps the one instance, and builds a new one with the same options after endExiftool', async () => {
    setExiftoolSetup(OPTIONS);
    const first = getExiftool();
    expect(getExiftool()).toBe(first);
    await endExiftool();
    expect(getExiftool()).not.toBe(first);
    expect(getExiftool().options.exiftoolPath).toBe(OPTIONS.exiftoolPath);
  });

  it('throws the missing-Perl error, and builds nothing, when the worker found no shipped perl', () => {
    const missing = new ShippedPerlMissing();
    setExiftoolSetup(missing);
    expect(() => getExiftool()).toThrow(missing);
    expect(() => getExiftool()).toThrow(/app's own Perl is missing/);
  });

  it('throws that error too, and never builds with the defaults, before the worker has set anything', () => {
    expect(() => getExiftool()).toThrow(ShippedPerlMissing);
    expect(() => getExiftool()).toThrow(/ExifTool cannot start/);
  });

  it('lets the error through readDates, so the run fails with its words and no file is given its modified time', async () => {
    setExiftoolSetup(new ShippedPerlMissing());
    await expect(readDates([{ path: join(dir, 'a.jpg'), mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'UTC' })).rejects.toThrow(/app's own Perl is missing/);
  });

  it('builds nothing and lets through, as the missing Perl does, the error of a script that cannot be found', async () => {
    const error = new ExiftoolCannotStart('its script could not be found (Cannot find exiftool-vendored.pl)');
    setExiftoolSetup(error);
    expect(() => getExiftool()).toThrow(error);
    await expect(readDates([{ path: join(dir, 'a.jpg'), mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'UTC' })).rejects.toThrow(/Cannot find exiftool-vendored\.pl/);
    await expect(readDates([{ path: 'x', mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'UTC', read: () => Promise.reject(error) })).rejects.toBe(error);
  });

  it('also lets it through when a stand-in read raises it, but still falls back to the modified time for any other read error', async () => {
    const file = [{ path: 'x', mtime: MTIME_2024 }];
    const raised = new ShippedPerlMissing();
    await expect(readDates(file, { clockOffsetMs: 0, tz: 'UTC', read: () => Promise.reject(raised) })).rejects.toBe(raised);
    const [other] = await readDates(file, { clockOffsetMs: 0, tz: 'UTC', read: () => Promise.reject(new Error('corrupt')) });
    expect(other?.source).toBe('mtime');
  });

  it('does not touch anything that is not a Linux desktop: the options are not used there, the defaults are', () => {
    setExiftoolDesktop(false);
    setExiftoolSetup(new ShippedPerlMissing());
    expect(getExiftool().options.maxProcs).toBe(4);
    expect(getExiftool().options.exiftoolPath).not.toBe(OPTIONS.exiftoolPath);
  });
});

describe('bracketOf', () => {
  const tags = (t: Record<string, unknown>): Tags => t as unknown as Tags;
  const bracketRead = async (t: Record<string, unknown>) => {
    const [r] = await readDates([{ path: 'x', mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'UTC', read: async () => tags(t) });
    return r?.bracket;
  };

  it('is absent when the file says nothing about bracketing or exposure compensation', () => {
    expect(bracketOf(tags({ Make: 'Canon', Model: 'EOS R5' }))).toBeUndefined();
  });

  it('keeps only the exposure compensation of a photo that is not bracketed (the fallback’s input)', () => {
    expect(bracketOf(tags({ ExposureCompensation: -0.7 }))).toEqual({ ev: -0.7 });
    expect(bracketOf(tags({ BracketMode: 'Off', ExposureCompensation: 0 }))).toEqual({ ev: 0 });
  });

  it('reads a positive exposure compensation or offset that arrives as a signed string ("+2")', () => {
    expect(bracketOf(tags({ ExposureCompensation: '+2' }))).toEqual({ ev: 2 });
    expect(bracketOf(tags({ ExposureCompensation: '-1.5' }))).toEqual({ ev: -1.5 });
    expect(bracketOf(tags({ AEBBracketValue: '+1.3' }))).toEqual({ kind: 'exposure', ev: 1.3 });
    expect(bracketOf(tags({ ExposureCompensation: 'a lot' }))).toBeUndefined();
  });

  it('reads the fractions exiftool prints for third- and half-stop compensations ("+1/3", "-2/3", "+1/2", "+4/3")', () => {
    const cases: Array<[string | number, number]> = [['+1/3', 1 / 3], ['-2/3', -2 / 3], ['+1/2', 0.5], ['+4/3', 4 / 3], ['-1/3', -1 / 3], ['2/3', 2 / 3], [' -1/2 ', -0.5], ['+2', 2], ['+1', 1], [-1, -1], [0, 0], ['0', 0]];
    for (const [value, ev] of cases) {
      expect(bracketOf(tags({ ExposureCompensation: value }))).toEqual({ ev });
      expect(bracketOf(tags({ AEBBracketValue: value, BracketMode: 'AEB' }))).toEqual({ kind: 'exposure', ev });
      expect(bracketOf(tags({ ExposureBracketValue: value, BracketMode: 'AEB' }))).toEqual({ kind: 'exposure', ev });
    }
    // a non-zero fraction in an offset tag marks a bracket on its own; "0" does not
    expect(bracketOf(tags({ ExposureBracketValue: '-2/3' }))).toEqual({ kind: 'exposure', ev: -2 / 3 });
    expect(bracketOf(tags({ ExposureBracketValue: '0' }))).toEqual({ ev: 0 });
  });

  it('reads no number from a fraction with a zero denominator, a mixed number, an oversized one or a word', () => {
    for (const value of ['1/0', '0/0', '+1 1/3', '1/2/3', '1234567/2', '1/1234567', '/3', '1/', 'a/b']) {
      expect(bracketOf(tags({ ExposureCompensation: value }))).toBeUndefined();
    }
  });

  it('reads Canon’s bracket mode, shot number and offset', () => {
    expect(bracketOf(tags({ BracketMode: 'AEB', BracketShotNumber: 2, AEBBracketValue: 0, ExposureCompensation: 0 }))).toEqual({ kind: 'exposure', index: 2, ev: 0 });
    expect(bracketOf(tags({ AutoExposureBracketing: 'On (shot 3)', AEBBracketValue: 2 }))).toEqual({ kind: 'exposure', index: 3, ev: 2 });
    expect(bracketOf(tags({ AutoExposureBracketing: 'Off', AEBBracketValue: 0 }))).toEqual({ ev: 0 });
  });

  it('does not mark every Canon shot as bracketed: AEBBracketValue 0 is on every photo, a non-zero one marks a bracket', () => {
    expect(bracketOf(tags({ AEBBracketValue: 0, ExposureCompensation: 0 }))).toEqual({ ev: 0 });
    expect(bracketOf(tags({ AEBBracketValue: -2 }))).toEqual({ kind: 'exposure', ev: -2 });
    expect(bracketOf(tags({ BracketMode: 'AEB', AEBBracketValue: 0 }))).toEqual({ kind: 'exposure', ev: 0 });
  });

  it('reads Disabled, Single and similar strings as not bracketing', () => {
    for (const BracketMode of ['Disabled', 'disable', 'Single', 'Single Shot', 'Normal', 'None', 'Off', '', 0]) {
      expect(bracketOf(tags({ BracketMode, ExposureCompensation: 1 }))).toEqual({ ev: 1 });
    }
    expect(bracketOf(tags({ BracketMode: 'AEB' }))).toEqual({ kind: 'exposure' });
  });

  it('reads Nikon’s offset as a marked exposure bracket', () => {
    expect(bracketOf(tags({ ExposureBracketValue: -1.3 }))).toEqual({ kind: 'exposure', ev: -1.3 });
  });

  it('reads Sony’s bracketing release mode with its sequence number and length', () => {
    expect(bracketOf(tags({ ReleaseMode: 'Continuous Bracketing', SequenceImageNumber: 1, SequenceLength: '3 files' }))).toEqual({
      kind: 'exposure',
      index: 1,
      size: 3,
    });
    expect(bracketOf(tags({ ReleaseMode: 'Continuous', SequenceImageNumber: 1, SequenceLength: 'Continuous' }))).toBeUndefined();
  });

  it('reads Fujifilm’s auto bracketing with its sequence number', () => {
    expect(bracketOf(tags({ AutoBracketing: 'On', SequenceNumber: 2, ExposureCompensation: 1 }))).toEqual({ kind: 'exposure', index: 2, ev: 1 });
    expect(bracketOf(tags({ AutoBracketing: 'Off', SequenceNumber: 2 }))).toBeUndefined();
  });

  it('calls a focus bracket a focus bracket (Canon’s FocusBracketing)', () => {
    expect(bracketOf(tags({ FocusBracketing: 'On', SequenceLength: 8 }))).toEqual({ kind: 'focus', size: 8 });
  });

  it('reads a fractional compensation written into a real JPEG back as a number (exiftool-vendored returns "-2/3" as a string)', async () => {
    const stops = [-0.6667, 0.3333, 0.5, 0, 1, -1];
    const files = await Promise.all(
      stops.map(async (stop, i) => {
        const p = join(dir, `ev-${i}.jpg`);
        await writeTinyJpeg(p, { DateTimeOriginal: '2026:10:23 14:30:12', Make: 'Canon', Model: 'EOS R5', ExposureCompensation: stop });
        return p;
      }),
    );
    const read = await readDates(
      files.map((path) => ({ path, mtime: MTIME_2024 })),
      { clockOffsetMs: 0 },
    );
    const evs = read.map((r) => r.bracket?.ev);
    expect(evs).toHaveLength(stops.length);
    stops.forEach((stop, i) => expect(evs[i]).toBeCloseTo(stop, 3));
  }, 15_000); // a real exiftool under the lane's load (1.4 s measured)

  it('puts the bracket on the dates a read returns, and nothing when the file has none', async () => {
    expect(await bracketRead({ DateTimeOriginal: '2026:10:23 14:30:12', BracketMode: 'AEB', BracketShotNumber: 1, AEBBracketValue: -2 })).toEqual({
      kind: 'exposure',
      index: 1,
      ev: -2,
    });
    expect(await bracketRead({ DateTimeOriginal: '2026:10:23 14:30:12' })).toBeUndefined();
  });
});

describe('readDates body', () => {
  const tagsRead = (tags: Record<string, unknown>) => async (): Promise<Tags> => tags as unknown as Tags;
  const bodyOf = async (tags: Record<string, unknown>): Promise<string | undefined> => {
    const [r] = await readDates([{ path: 'x', mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'UTC', read: tagsRead(tags) });
    return r?.body;
  };

  it('is the serial number the file carries', async () => {
    expect(await bodyOf({ Make: 'SONY', Model: 'ILCE-9M3', SerialNumber: '3012345' })).toBe('3012345');
  });

  it('takes the first serial tag present, in the order SerialNumber, BodySerialNumber, InternalSerialNumber, CameraSerialNumber', async () => {
    const all = { CameraSerialNumber: 'd', InternalSerialNumber: 'c', BodySerialNumber: 'b', SerialNumber: 'a' };
    expect(await bodyOf(all)).toBe('a');
    expect(await bodyOf({ ...all, SerialNumber: undefined })).toBe('b');
    expect(await bodyOf({ ...all, SerialNumber: undefined, BodySerialNumber: undefined })).toBe('c');
    expect(await bodyOf({ ...all, SerialNumber: undefined, BodySerialNumber: undefined, InternalSerialNumber: undefined })).toBe('d');
  });

  it('reads a serial exiftool returned as a number, and ignores a blank one', async () => {
    expect(await bodyOf({ SerialNumber: 4012345 })).toBe('4012345');
    expect(await bodyOf({ SerialNumber: '  ', BodySerialNumber: 'b' })).toBe('b');
    expect(await bodyOf({ SerialNumber: '   ' })).toBeUndefined();
  });

  it('is absent when the file carries a make and model but no serial (they do not identify a body)', async () => {
    expect(await bodyOf({ Make: 'DJI', Model: 'DJI Mini 4' })).toBeUndefined();
  });

  it('is absent when the file carries nothing', async () => {
    expect(await bodyOf({})).toBeUndefined();
  });

  it('is absent when the reader rejects', async () => {
    const read = (): Promise<Tags> => Promise.reject(new Error('boom'));
    const [r] = await readDates([{ path: 'x', mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'UTC', read });
    expect(r?.body).toBeUndefined();
  });

  it('is read for a file with no capture date as well (it takes its mtime)', async () => {
    const [r] = await readDates([{ path: 'x', mtime: MTIME_2024 }], { clockOffsetMs: 0, tz: 'UTC', read: tagsRead({ SerialNumber: '9' }) });
    expect(r).toMatchObject({ source: 'mtime', body: '9' });
  });
});
