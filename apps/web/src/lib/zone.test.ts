import { describe, expect, it } from 'vitest';
import { localMidnightUtc, nextDate, wallClock } from './zone.ts';

describe('wallClock', () => {
  it('reads an instant’s wall clock in a zone, to the second, on a 24-hour clock', () => {
    expect(wallClock(Date.parse('2026-10-27T18:42:10Z'), 'Europe/Berlin')).toMatchObject({
      year: '2026',
      month: '10',
      day: '27',
      hour: '19',
      minute: '42',
      second: '10',
    });
    expect(wallClock(Date.parse('2026-07-01T22:05:00Z'), 'Europe/Berlin')).toMatchObject({ day: '02', hour: '00' });
  });

  it('falls back to UTC for an invalid or empty zone', () => {
    expect(wallClock(Date.parse('2026-10-27T18:42:10Z'), 'Not/AZone')).toMatchObject({ day: '27', hour: '18' });
    expect(wallClock(Date.parse('2026-10-27T18:42:10Z'), '')).toMatchObject({ day: '27', hour: '18' });
  });
});

describe('nextDate', () => {
  it('is the calendar day after, across a month and a year', () => {
    expect(nextDate('2026-10-27')).toBe('2026-10-28');
    expect(nextDate('2026-10-31')).toBe('2026-11-01');
    expect(nextDate('2026-12-31')).toBe('2027-01-01');
    expect(nextDate('2028-02-28')).toBe('2028-02-29');
  });

  it('is undefined for anything but a real date before 9999-12-31', () => {
    for (const value of ['2026-02-30', '2026-13-01', '2026-10-27T00:00:00Z', '27/10/2026', '', '9999-12-31']) {
      expect(nextDate(value)).toBeUndefined();
    }
  });
});

describe('localMidnightUtc', () => {
  it('is the UTC instant a day begins in the zone', () => {
    expect(localMidnightUtc('2026-10-27', 'UTC')).toBe('2026-10-27T00:00:00.000Z');
    expect(localMidnightUtc('2026-10-27', 'America/New_York')).toBe('2026-10-27T04:00:00.000Z'); // EDT
    expect(localMidnightUtc('2026-11-02', 'America/New_York')).toBe('2026-11-02T05:00:00.000Z'); // EST
    expect(localMidnightUtc('2026-10-27', 'Asia/Kolkata')).toBe('2026-10-26T18:30:00.000Z');
    expect(localMidnightUtc('2026-10-27', 'Pacific/Kiritimati')).toBe('2026-10-26T10:00:00.000Z');
  });

  it('settles the days around a DST change', () => {
    // Europe/Berlin: 29 March 2026 has 23 hours, 25 October 25.
    expect(localMidnightUtc('2026-03-29', 'Europe/Berlin')).toBe('2026-03-28T23:00:00.000Z');
    expect(localMidnightUtc('2026-03-30', 'Europe/Berlin')).toBe('2026-03-29T22:00:00.000Z');
    expect(localMidnightUtc('2026-10-25', 'Europe/Berlin')).toBe('2026-10-24T22:00:00.000Z');
    expect(localMidnightUtc('2026-10-26', 'Europe/Berlin')).toBe('2026-10-25T23:00:00.000Z');
    // America/New_York changes at 02:00, after midnight.
    expect(localMidnightUtc('2026-03-08', 'America/New_York')).toBe('2026-03-08T05:00:00.000Z');
    expect(localMidnightUtc('2026-03-09', 'America/New_York')).toBe('2026-03-09T04:00:00.000Z');
  });

  it('starts a day whose midnight a DST change skips at the change', () => {
    // America/Santiago springs from 00:00 (UTC-4) to 01:00 (UTC-3) on 6 September 2026.
    expect(localMidnightUtc('2026-09-05', 'America/Santiago')).toBe('2026-09-05T04:00:00.000Z');
    expect(localMidnightUtc('2026-09-06', 'America/Santiago')).toBe('2026-09-06T04:00:00.000Z');
    expect(localMidnightUtc('2026-09-07', 'America/Santiago')).toBe('2026-09-07T03:00:00.000Z');
    // Asia/Beirut springs from 00:00 (UTC+2) to 01:00 (UTC+3) on 29 March: the offset at UTC
    // midnight (+3) is not the day's starting one, so one pass alone would land at 23:00 on the 28th.
    expect(localMidnightUtc('2026-03-29', 'Asia/Beirut')).toBe('2026-03-28T22:00:00.000Z');
    // ...and falls back from 00:00 to 23:00 on 25 October, so that day starts at 00:00 UTC+2.
    expect(localMidnightUtc('2026-10-25', 'Asia/Beirut')).toBe('2026-10-24T22:00:00.000Z');
  });

  it('falls back to UTC for an invalid or empty zone', () => {
    expect(localMidnightUtc('2026-10-27', 'Not/AZone')).toBe('2026-10-27T00:00:00.000Z');
    expect(localMidnightUtc('2026-10-27', '')).toBe('2026-10-27T00:00:00.000Z');
  });

  it('is undefined for no real date, or a start outside four-digit years', () => {
    expect(localMidnightUtc('2026-02-30', 'Europe/Berlin')).toBeUndefined();
    expect(localMidnightUtc('2026-10-27T00:00:00Z', 'UTC')).toBeUndefined();
    expect(localMidnightUtc('0000-01-01', 'Europe/Berlin')).toBeUndefined();
  });
});
