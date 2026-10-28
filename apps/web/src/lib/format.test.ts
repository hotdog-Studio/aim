import { describe, expect, it } from 'vitest';
import { formatBytes, formatDuration, formatEta, formatRate, formatTimestamp } from './format.ts';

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
  it('cuts an ISO timestamp to the minute', () => {
    expect(formatTimestamp('2026-10-01T10:04:59.123Z')).toBe('2026-10-01 10:04');
  });

  it('is a dash when there is none', () => {
    expect(formatTimestamp(null)).toBe('—');
    expect(formatTimestamp('')).toBe('—');
  });
});

describe('core formatters', () => {
  it('are re-exported for the browser', () => {
    expect(formatRate(84e6)).toBe('84 MB/s');
    expect(formatBytes(412e9)).toBe('412 GB');
    expect(formatDuration(51_000)).toBe('51 s');
  });
});
