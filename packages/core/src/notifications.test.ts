import { describe, expect, expectTypeOf, it } from 'vitest';
import type { JobRow, VolumeRow } from './db/schema.ts';
import {
  DEFAULT_BODY,
  formatBytes,
  formatDuration,
  formatRate,
  jobTokens,
  renderNotification,
  type NotifyEvent,
} from './notifications.ts';

const job = {
  id: 42,
  volume_id: 'vol-1',
  status: 'done',
  files_done: 340,
  files_failed: 0,
  bytes_done: 6.4e9,
  date_min: '2026-10-21T08:00:00Z',
  date_max: '2026-10-23T17:00:00Z',
  started_at: '2026-10-25T10:00:00.000Z',
  finished_at: '2026-10-25T10:04:12.000Z',
} as unknown as JobRow;
const volume = { id: 'vol-1', label: 'EOS_DIGITAL', nickname: null } as unknown as VolumeRow;
const ev: NotifyEvent = { name: 'job.finished', at: '2026-10-25T10:04:12.000Z', job, volume };

describe('jobTokens', () => {
  it('renders the default body', () => {
    expect(renderNotification(DEFAULT_BODY, jobTokens(ev))).toBe('340 files (6.4 GB) in 4 min 12 s. 0 failed.');
  });
  it('builds job_url only with a public url', () => {
    expect(jobTokens(ev, 'https://aim.local/').job_url).toBe('https://aim.local/jobs/42');
    expect(jobTokens(ev).job_url).toBe('');
  });
  it('builds date_range', () => {
    expect(jobTokens(ev).date_range).toBe('2026-10-21 – 2026-10-23');
    expect(jobTokens({ ...ev, job: { ...job, date_max: '2026-10-21T20:00:00Z' } }).date_range).toBe('2026-10-21');
    expect(jobTokens({ name: 'system.error', at: 'x', message: 'boom' }).date_range).toBe('');
  });
  it('falls back for card and message', () => {
    expect(jobTokens(ev).card).toBe('EOS_DIGITAL');
    const t = jobTokens({ name: 'system.error', at: 'x', message: 'boom' });
    expect(t).toMatchObject({ card: '', message: 'boom', event: 'system.error', duration: '', size: '0 B' });
  });
  it('emits job and label', () => {
    expect(jobTokens(ev)).toMatchObject({ job: '42', label: 'EOS_DIGITAL' });
    expect(jobTokens({ name: 'system.error', at: 'x' })).toMatchObject({ job: '', label: '' });
  });
  it('NotifyEvent.job never carries the settings snapshot', () => {
    expectTypeOf<NonNullable<NotifyEvent['job']>>().toEqualTypeOf<Omit<JobRow, 'settings_snapshot'>>();
    expectTypeOf<NonNullable<NotifyEvent['job']>>().not.toHaveProperty('settings_snapshot');
  });
});

describe('renderNotification', () => {
  it('keeps unknown tokens literal and never throws', () => {
    expect(renderNotification('{bogus}', {})).toBe('{bogus}');
    expect(renderNotification('{card|nope} {', { card: 'A' })).toBe('{card|nope} {');
  });
  it('renders job, label and card from the event and keeps file tokens literal', () => {
    const done = { ...job, status: 'success' } as JobRow;
    const card = { id: 'vol-1', label: 'CARD_A', nickname: 'Card A' } as unknown as VolumeRow;
    const finished: NotifyEvent = { name: 'job.finished', at: '2026-10-25T10:04:12.000Z', job: done, volume: card };
    expect(renderNotification('{job}|{label}|{card}|{seq}|{kind}|{status}', jobTokens(finished))).toBe(
      '42|CARD_A|Card A|{seq}|{kind}|success',
    );
  });
  it('applies filters to notification tokens', () => {
    expect(renderNotification('{card|upper} {missing|default:n/a}', { card: 'Card A' })).toBe('CARD A {missing|default:n/a}');
  });
});

describe('formatters', () => {
  it('formatBytes', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512000)).toBe('512 KB');
    expect(formatBytes(2.1e9)).toBe('2.1 GB');
    expect(formatBytes(84e6)).toBe('84 MB');
    expect(formatBytes(-5)).toBe('0 B');
    expect(formatBytes(Number.NaN)).toBe('0 B');
    expect(formatBytes(1000)).toBe('1 KB');
    expect(formatBytes(999950)).toBe('1 MB');
    expect(formatBytes(1e15)).toBe('1 PB');
  });
  it('formatDuration', () => {
    expect(formatDuration(51000)).toBe('51 s');
    expect(formatDuration(252000)).toBe('4 min 12 s');
    expect(formatDuration(3720000)).toBe('1 h 02 min');
    expect(formatDuration(-1)).toBe('0 s');
    expect(formatDuration(3599999)).toBe('1 h 00 min');
    expect(formatDuration(3600000)).toBe('1 h 00 min');
  });
  it('formatRate', () => {
    expect(formatRate(84e6)).toBe('84 MB/s');
  });
});
