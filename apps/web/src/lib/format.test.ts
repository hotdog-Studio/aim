import { describe, expect, it } from 'vitest';
import {
  formatAgo,
  formatAverageRate,
  formatBytes,
  formatCaptureRange,
  formatCaptureTime,
  formatDuration,
  formatElapsed,
  formatEta,
  formatRate,
  formatTimestamp,
} from './format.ts';

describe('formatEta', () => {
  it('is a dash while the ETA is unknown', () => {
    expect(formatEta(null)).toBe('—');
  });

  it('formats seconds as a duration', () => {
    expect(formatEta(51)).toBe('51 s');
    expect(formatEta(252)).toBe('4 min 12 s');
    expect(formatEta(0)).toBe('0 s');
  });
});

describe('formatTimestamp', () => {
  it('shows an instant to the minute in the given time zone', () => {
    expect(formatTimestamp('2026-10-01T10:04:59.123Z', 'UTC')).toBe('2026-10-01 10:04');
    expect(formatTimestamp('2026-07-01T16:42:10Z', 'Europe/Berlin')).toBe('2026-07-01 18:42'); // CEST, +02:00
    expect(formatTimestamp('2026-10-27T18:42:10Z', 'Europe/Berlin')).toBe('2026-10-27 19:42'); // CET, +01:00
    expect(formatTimestamp('2026-10-27T18:42:10Z', 'America/New_York')).toBe('2026-10-27 14:42');
  });

  it('crosses midnight into the zone’s date, on a 24-hour clock', () => {
    expect(formatTimestamp('2026-07-01T22:05:00Z', 'Europe/Berlin')).toBe('2026-07-02 00:05');
    expect(formatTimestamp('2026-07-02T00:05:00+02:00', 'UTC')).toBe('2026-07-01 22:05');
  });

  it('falls back to UTC for an invalid or empty time zone', () => {
    expect(formatTimestamp('2026-07-01T16:42:10Z', 'Not/AZone')).toBe('2026-07-01 16:42');
    expect(formatTimestamp('2026-07-01T16:42:10Z', '')).toBe('2026-07-01 16:42');
  });

  it('is a dash when there is no instant or it cannot be read', () => {
    expect(formatTimestamp(null, 'UTC')).toBe('—');
    expect(formatTimestamp(undefined, 'UTC')).toBe('—');
    expect(formatTimestamp('', 'UTC')).toBe('—');
    expect(formatTimestamp('not a date', 'Europe/Berlin')).toBe('—');
  });

  it('shows the seconds when asked, for log lines', () => {
    expect(formatTimestamp('2026-10-27T18:42:10.999Z', 'Europe/Berlin', { seconds: true })).toBe('2026-10-27 19:42:10');
    expect(formatTimestamp('2026-07-01T22:05:03Z', 'Europe/Berlin', { seconds: true })).toBe('2026-07-02 00:05:03');
    expect(formatTimestamp('2026-10-27T18:42:10Z', 'UTC', { seconds: false })).toBe('2026-10-27 18:42');
    expect(formatTimestamp('not a date', 'UTC', { seconds: true })).toBe('—');
  });
});

describe('formatAgo', () => {
  const now = Date.parse('2026-11-06T12:00:00Z');
  const ago = (ms: number): string => new Date(now - ms).toISOString();

  it('rounds down to one unit', () => {
    expect(formatAgo(ago(30_000), now)).toBe('just now');
    expect(formatAgo(ago(60_000), now)).toBe('1 min ago');
    expect(formatAgo(ago(59 * 60_000 + 59_000), now)).toBe('59 min ago');
    expect(formatAgo(ago(60 * 60_000), now)).toBe('1 h ago');
    expect(formatAgo(ago(23.9 * 3_600_000), now)).toBe('23 h ago');
    expect(formatAgo(ago(24 * 3_600_000), now)).toBe('1 d ago');
    expect(formatAgo(ago(40 * 24 * 3_600_000), now)).toBe('40 d ago');
  });

  it('treats an instant ahead of now as just now, and an unreadable one as empty', () => {
    expect(formatAgo(ago(-5 * 60_000), now)).toBe('just now');
    expect(formatAgo('not a date', now)).toBe('');
  });
});

describe('formatCaptureTime', () => {
  it('cuts a wall-clock capture time to the second, never converting it', () => {
    expect(formatCaptureTime('2026-10-01T23:30:59')).toBe('2026-10-01 23:30:59');
    expect(formatCaptureTime('2026-10-01T23:30:59.250+02:00')).toBe('2026-10-01 23:30:59');
    expect(formatCaptureTime('2026-10-01')).toBe('2026-10-01');
  });

  it('is a dash when there is no capture time', () => {
    expect(formatCaptureTime(null)).toBe('—');
    expect(formatCaptureTime(undefined)).toBe('—');
    expect(formatCaptureTime('')).toBe('—');
  });
});

describe('formatAverageRate', () => {
  it('is the bytes over the time between two instants', () => {
    expect(formatAverageRate(6e9, '2026-10-27T18:42:00Z', '2026-10-27T18:43:40Z')).toBe('60 MB/s');
    expect(formatAverageRate(0, '2026-10-27T18:42:00Z', '2026-10-27T18:43:40Z')).toBe('0 B/s');
  });

  it('is a dash without a finished duration', () => {
    expect(formatAverageRate(6e9, '2026-10-27T18:42:00Z', null)).toBe('—');
    expect(formatAverageRate(6e9, undefined, '2026-10-27T18:42:00Z')).toBe('—');
    expect(formatAverageRate(6e9, 'not a date', '2026-10-27T18:42:00Z')).toBe('—');
    expect(formatAverageRate(6e9, '2026-10-27T18:42:00Z', '2026-10-27T18:42:00Z')).toBe('—');
    expect(formatAverageRate(6e9, '2026-10-27T18:43:00Z', '2026-10-27T18:42:00Z')).toBe('—');
  });
});

describe('core formatters', () => {
  it('are re-exported for the browser', () => {
    expect(formatRate(84e6)).toBe('84 MB/s');
    expect(formatBytes(412e9)).toBe('412 GB');
    expect(formatDuration(51_000)).toBe('51 s');
  });
});

describe('formatCaptureRange', () => {
  it('cuts the wall-clock capture dates to days, never converting them', () => {
    expect(formatCaptureRange('2026-10-01T23:30:00', '2026-10-03T08:00:00')).toBe('2026-10-01 – 2026-10-03');
  });

  it('is a single date when both fall on one day or one is missing', () => {
    expect(formatCaptureRange('2026-10-01T09:00:00', '2026-10-01T18:00:00')).toBe('2026-10-01');
    expect(formatCaptureRange('2026-10-01T09:00:00', null)).toBe('2026-10-01');
    expect(formatCaptureRange(null, '2026-10-03T08:00:00')).toBe('2026-10-03');
  });

  it('is a dash when there are no capture dates', () => {
    expect(formatCaptureRange(null, null)).toBe('—');
    expect(formatCaptureRange(undefined, '')).toBe('—');
  });
});

describe('formatElapsed', () => {
  it('is the duration between two instants', () => {
    expect(formatElapsed('2026-10-27T18:42:10.000Z', '2026-10-27T18:46:22.000Z')).toBe('4 min 12 s');
    expect(formatElapsed('2026-10-27T18:42:10Z', '2026-10-27T20:44:10+01:00')).toBe('1 h 02 min');
  });

  it('is a dash until both instants are known and readable', () => {
    expect(formatElapsed('2026-10-27T18:42:10Z', null)).toBe('—');
    expect(formatElapsed(null, '2026-10-27T18:42:10Z')).toBe('—');
    expect(formatElapsed(undefined, undefined)).toBe('—');
    expect(formatElapsed('not a date', '2026-10-27T18:42:10Z')).toBe('—');
  });
});
