import { wallClockFromEpoch } from '@aim/core/layout';
import { copyTimeOf } from './transport.ts';

// The time a copy is given (I1): the instant at which the worker's zone shows the camera's wall clock.
const asIfUtc = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number => Date.UTC(y, mo - 1, d, h, mi, s);

describe('copyTimeOf', () => {
  it('is the same instant in UTC', () => {
    expect(copyTimeOf(asIfUtc(2026, 3, 15, 5), 'UTC')).toBe(asIfUtc(2026, 3, 15, 5));
  });

  it.each([
    ['America/Los_Angeles', 'summer', asIfUtc(2026, 7, 1, 22), asIfUtc(2026, 7, 2, 5)],
    ['America/Los_Angeles', 'winter', asIfUtc(2026, 1, 1, 22), asIfUtc(2026, 1, 2, 6)],
    ['Europe/Berlin', 'summer', asIfUtc(2026, 7, 1, 23, 30), asIfUtc(2026, 7, 1, 21, 30)],
    ['Asia/Kolkata', 'all year', asIfUtc(2026, 7, 1, 12), asIfUtc(2026, 7, 1, 6, 30)],
    ['Pacific/Auckland', 'summer', asIfUtc(2026, 1, 1, 1), asIfUtc(2025, 12, 31, 12)],
  ])('%s (%s): the zone shows the camera’s wall clock at the instant it returns', (tz, _season, camera, instant) => {
    expect(copyTimeOf(camera, tz)).toBe(instant);
    const shown = wallClockFromEpoch(copyTimeOf(camera, tz), tz);
    const wall = new Date(camera);
    expect([shown.year, shown.month, shown.day, shown.hour, shown.minute, shown.second]).toEqual([
      wall.getUTCFullYear(),
      wall.getUTCMonth() + 1,
      wall.getUTCDate(),
      wall.getUTCHours(),
      wall.getUTCMinutes(),
      wall.getUTCSeconds(),
    ]);
  });

  it('keeps the offset of the day after a clock change for a wall clock on that side of it', () => {
    // Los Angeles went to summer time on 8 March 2026 at 02:00: 01:30 is still winter (UTC-8), 03:30 is summer (UTC-7).
    expect(copyTimeOf(asIfUtc(2026, 3, 8, 1, 30), 'America/Los_Angeles')).toBe(asIfUtc(2026, 3, 8, 9, 30));
    expect(copyTimeOf(asIfUtc(2026, 3, 8, 3, 30), 'America/Los_Angeles')).toBe(asIfUtc(2026, 3, 8, 10, 30));
  });

  it('gives a wall clock the zone shows twice its first instant, and one it skips the instant after the skipped hour (the same wall clock moved forward)', () => {
    // 1 Nov 2026 in Los Angeles: 01:30 happens at 08:30Z (PDT) and again at 09:30Z (PST): the first.
    expect(copyTimeOf(asIfUtc(2026, 11, 1, 1, 30), 'America/Los_Angeles')).toBe(asIfUtc(2026, 11, 1, 8, 30));
    // 8 Mar 2026: the clocks go from 02:00 to 03:00 at 10:00Z; 02:30 does not exist and is given 10:30Z, which Los Angeles shows as 03:30.
    expect(copyTimeOf(asIfUtc(2026, 3, 8, 2, 30), 'America/Los_Angeles')).toBe(asIfUtc(2026, 3, 8, 10, 30));
    expect(wallClockFromEpoch(asIfUtc(2026, 3, 8, 10, 30), 'America/Los_Angeles')).toMatchObject({ day: 8, hour: 3, minute: 30 });
  });

  it('keeps a skipped wall clock on its own calendar day where the clocks change at midnight (Havana, 8 Mar 2026: 00:00 becomes 01:00)', () => {
    const at = copyTimeOf(asIfUtc(2026, 3, 8, 0, 30), 'America/Havana');
    expect(wallClockFromEpoch(at, 'America/Havana')).toMatchObject({ month: 3, day: 8, hour: 1, minute: 30 });
  });

  it('keeps a skipped wall clock on its own calendar day where the skip ends at midnight (Nuuk, 28 Mar 2026: 23:00 becomes 24:00)', () => {
    // 23:30 does not exist that night; the instant after the skipped hour would show 00:30 on the 29th, so the instant before the gap is used (22:30 on the 28th).
    const at = copyTimeOf(asIfUtc(2026, 3, 28, 23, 30), 'America/Godthab');
    expect(wallClockFromEpoch(at, 'America/Godthab')).toMatchObject({ month: 3, day: 28, hour: 22, minute: 30 });
  });

  it('files a clock of a day the zone skips whole (Apia, 30 Dec 2011) on the day before the gap, the nearest day the zone shows', () => {
    const at = copyTimeOf(asIfUtc(2011, 12, 30, 12), 'Pacific/Apia');
    expect(wallClockFromEpoch(at, 'Pacific/Apia')).toMatchObject({ year: 2011, month: 12, day: 29, hour: 12 });
  });

  it('leaves 0 (no time) and a value that is no time as they are', () => {
    expect(copyTimeOf(0, 'Europe/Berlin')).toBe(0);
    expect(copyTimeOf(Number.NaN, 'Europe/Berlin')).toBeNaN();
  });
});
