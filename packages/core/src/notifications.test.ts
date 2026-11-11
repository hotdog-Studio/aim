import { describe, expect, expectTypeOf, it } from 'vitest';
import type { JobRow, VolumeRow } from './db/schema.ts';
import {
  DEFAULT_BODY,
  NOTIFICATION_KEEP_DAYS,
  NOTIFICATION_KEEP_MAX,
  formatBytes,
  formatDuration,
  formatRate,
  inAppText,
  jobTokens,
  parsePublicUrl,
  publicBase,
  IGNORED_PUBLIC_URL_WARNING,
  notificationHref,
  notificationLevel,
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
  // R792: one parser for the web and the worker.
  it.each(['aim.lan:8090', 'localhost:8090', 'ftp://x', 'http://', 'aim.lan', 'user:pw@aim.lan:8090', 'mailto:me@aim.lan', 'https://u:p@aim.lan', 'https://u@aim.lan', 'http://:p@aim.lan'])(
    'treats AIM_PUBLIC_URL %s as unset: no job_url',
    (bad) => {
      expect(parsePublicUrl(bad)).toBeUndefined();
      expect(publicBase(bad)).toBeUndefined();
      expect(jobTokens(ev, bad).job_url).toBe('');
    },
  );
  it.each([
    ['http://aim.lan:8090', 'http://aim.lan:8090'],
    ['https://aim.example.com/', 'https://aim.example.com'],
    ['HTTP://Aim.Lan/aim', 'http://aim.lan/aim'],
    ['https://aim.example.com/aim/?x=1#top', 'https://aim.example.com/aim'],
    // Parses as http://aim.lan/ : the link must come from the parse, not the raw string (`http:aim.lan/jobs/42`).
    ['http:aim.lan', 'http://aim.lan'],
    ['https:aim.lan:8443/aim/', 'https://aim.lan:8443/aim'],
    // Any number of trailing slashes goes; the path prefix and the port stay.
    ['https://aim.lan/aim///', 'https://aim.lan/aim'],
    ['https://aim.lan:8443///', 'https://aim.lan:8443'],
    ['http://aim.lan/a/b/?q=1', 'http://aim.lan/a/b'],
  ])('parses %s and builds every link from the parsed base %s', (good, base) => {
    expect(parsePublicUrl(good)?.host).toBe(new URL(good).host);
    expect(publicBase(good)).toBe(base);
    expect(jobTokens(ev, good).job_url).toBe(`${base}/jobs/42`);
  });
  it('parses nothing from an unset or empty value', () => {
    expect(parsePublicUrl(undefined)).toBeUndefined();
    expect(parsePublicUrl('')).toBeUndefined();
  });
  it('words the ignored-value warning without any value in it', () => {
    expect(IGNORED_PUBLIC_URL_WARNING).toBe('AIM_PUBLIC_URL is not a full http(s) address (http://host[:port]); it is ignored');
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

describe('in-app entries', () => {
  const at = '2026-10-25T10:04:12.000Z';
  const named = { id: 'vol-1', label: 'EOS_DIGITAL', nickname: 'Card A' } as unknown as VolumeRow;
  const jobWith = (o: Partial<JobRow>) => ({ ...job, ...o }) as JobRow;
  const entryOf = (e: NotifyEvent) => ({
    level: notificationLevel(e),
    ...inAppText(e),
    href: notificationHref({ event: e.name, job_id: e.job?.id ?? null }),
  });

  it.each<[string, NotifyEvent, ReturnType<typeof entryOf>]>([
    [
      'a finished job',
      { name: 'job.finished', at, job: jobWith({ status: 'success' }), volume },
      { level: 'info', title: 'EOS_DIGITAL imported', body: '340 files (6.4 GB) in 4 min 12 s.', href: '/jobs/42' },
    ],
    [
      'a finished job of one file',
      { name: 'job.finished', at, job: jobWith({ status: 'success', files_done: 1, bytes_done: 512000, finished_at: '2026-10-25T10:00:51.000Z' }), volume },
      { level: 'info', title: 'EOS_DIGITAL imported', body: '1 file (512 KB) in 51 s.', href: '/jobs/42' },
    ],
    [
      'a partial job, with no reason',
      { name: 'job.problem', at, job: jobWith({ status: 'partial', files_done: 338, files_failed: 2 }), volume: named },
      { level: 'warn', title: 'Card A import partial', body: '338 files (6.4 GB) in 4 min 12 s. 2 failed.', href: '/jobs/42' },
    ],
    [
      'a failed job: the reason, then the counts',
      {
        name: 'job.problem',
        at,
        job: jobWith({ status: 'failed', files_done: 12, files_failed: 3, bytes_done: 84e6, finished_at: '2026-10-25T10:00:51.000Z' }),
        volume,
        message: 'Device removed',
      },
      { level: 'error', title: 'EOS_DIGITAL import failed', body: 'Device removed. 12 files (84 MB) in 51 s. 3 failed.', href: '/jobs/42' },
    ],
    [
      'an interrupted job with no volume and no end time',
      { name: 'job.problem', at, job: jobWith({ status: 'failed', files_done: 5, bytes_done: 2.1e9, finished_at: null }), message: 'interrupted' },
      { level: 'error', title: 'vol-1 import failed', body: 'Interrupted. 5 files (2.1 GB).', href: '/jobs/42' },
    ],
    [
      'a problem whose row still says running',
      { name: 'job.problem', at, job: jobWith({ status: 'running', files_done: 0, bytes_done: 0 }), volume, message: 'No space left on device.' },
      { level: 'error', title: 'EOS_DIGITAL import failed', body: 'No space left on device. 0 files (0 B) in 4 min 12 s.', href: '/jobs/42' },
    ],
    [
      'a finished job whose row is gone',
      { name: 'job.finished', at, volume },
      { level: 'info', title: 'EOS_DIGITAL imported', body: '', href: undefined },
    ],
    [
      'a problem whose row is gone: the reason alone',
      { name: 'job.problem', at, message: 'interrupted' },
      { level: 'error', title: 'Card import failed', body: 'Interrupted.', href: undefined },
    ],
    [
      'low disk',
      { name: 'system.error', at, message: 'Only 3.2 GB free on /import' },
      { level: 'error', title: 'System error', body: 'Only 3.2 GB free on /import', href: undefined },
    ],
    [
      'a broken exporter, which names its job',
      { name: 'system.error', at, job: jobWith({ status: 'running' }), volume, message: 'Exporter "NAS" (nas): /mnt/nas is not mounted' },
      { level: 'error', title: 'System error', body: 'Exporter "NAS" (nas): /mnt/nas is not mounted', href: '/jobs/42' },
    ],
    [
      'a system error with no message',
      { name: 'system.error', at },
      { level: 'error', title: 'System error', body: '', href: undefined },
    ],
    [
      'a card with a nickname',
      { name: 'card.detected', at, volume: named },
      { level: 'info', title: 'Card A detected', body: '', href: '/cards' },
    ],
    [
      'a card without a nickname',
      { name: 'card.detected', at, volume },
      { level: 'info', title: 'EOS_DIGITAL detected', body: '', href: '/cards' },
    ],
    [
      'a card with neither nickname nor label',
      { name: 'card.removable', at, volume: { id: 'drop-phone', label: null, nickname: '' } as unknown as VolumeRow },
      { level: 'info', title: 'drop-phone safe to remove', body: '', href: '/cards' },
    ],
    [
      'a card event with no volume at all',
      { name: 'card.removable', at },
      { level: 'info', title: 'Card safe to remove', body: '', href: '/cards' },
    ],
  ])('%s', (_, event, expected) => {
    expect(entryOf(event)).toEqual(expected);
  });

  it('never prefixes the title with "AIM:" (R317)', () => {
    expect(inAppText({ name: 'job.finished', at, job, volume }).title).not.toMatch(/^AIM/);
  });

  it('links an entry by its stored job id and event alone (R331)', () => {
    expect(notificationHref({ event: 'job.problem', job_id: 7 })).toBe('/jobs/7');
    expect(notificationHref({ event: 'card.removable', job_id: null })).toBe('/cards');
    expect(notificationHref({ event: 'system.error', job_id: null })).toBeUndefined();
    expect(notificationHref({ event: 'card.detected' })).toBe('/cards');
  });

  it('keeps 90 days and 1,000 entries', () => {
    expect([NOTIFICATION_KEEP_DAYS, NOTIFICATION_KEEP_MAX]).toEqual([90, 1000]);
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
