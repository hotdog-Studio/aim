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

  it('answers a finite instant for a wall clock the zone skips, and for one it shows twice', () => {
    expect(Number.isFinite(copyTimeOf(asIfUtc(2026, 3, 8, 2, 30), 'America/Los_Angeles'))).toBe(true);
    expect(Number.isFinite(copyTimeOf(asIfUtc(2026, 11, 1, 1, 30), 'America/Los_Angeles'))).toBe(true);
  });

  it('leaves 0 (no time) and a value that is no time as they are', () => {
    expect(copyTimeOf(0, 'Europe/Berlin')).toBe(0);
    expect(copyTimeOf(Number.NaN, 'Europe/Berlin')).toBeNaN();
  });
});
