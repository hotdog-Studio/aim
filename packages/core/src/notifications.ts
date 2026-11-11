import type { JobRow, VolumeRow } from './db/schema.ts';
import { TOKEN_GROUPS, renderTemplate, wallClockFromEpoch, type TokenContext } from './layout/tokens.ts';

export const NOTIFY_EVENTS = ['job.finished', 'job.problem', 'card.removable', 'card.detected', 'system.error'] as const;
export type NotifyEventName = (typeof NOTIFY_EVENTS)[number];
export const DEFAULT_EVENTS: NotifyEventName[] = ['job.finished', 'job.problem', 'system.error'];
export const DEFAULT_TITLE = 'AIM: {card} imported';
export const DEFAULT_BODY = '{files_done} files ({size}) in {duration}. {files_failed} failed.';
/** `job` never carries `settings_snapshot`, so a raw_json webhook cannot leak it. */
export interface NotifyEvent { name: NotifyEventName; at: string; job?: Omit<JobRow, 'settings_snapshot'>; volume?: VolumeRow; message?: string }

const UNITS = ['KB', 'MB', 'GB', 'TB', 'PB'];

/** Decimal (1000-based) size: '0 B', '512 KB', '6.4 GB'. */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1000) return `${Math.round(n)} B`;
  let value = n / 1000;
  let unit = 0;
  while (unit < UNITS.length - 1 && Math.round(value) >= 1000) {
    value /= 1000;
    unit++;
  }
  const text = value < 100 ? value.toFixed(1).replace(/\.0$/, '') : String(Math.round(value));
  return `${text} ${UNITS[unit]}`;
}

/** '51 s', '4 min 12 s', '1 h 02 min'. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0 s';
  const total = Math.round(ms / 1000);
  if (total < 60) return `${total} s`;
  if (total < 3600) return `${Math.floor(total / 60)} min ${String(total % 60).padStart(2, '0')} s`;
  return `${Math.floor(total / 3600)} h ${String(Math.floor((total % 3600) / 60)).padStart(2, '0')} min`;
}

export function formatRate(bps: number): string {
  return `${formatBytes(bps)}/s`;
}

/**
 * EXIF capture dates as days, cut and never converted: '2026-10-01 – 2026-10-03', one date
 * when they share a day or one is missing, '' when both are.
 */
export function formatDateRange(min: string | null | undefined, max: string | null | undefined): string {
  const a = min ? min.slice(0, 10) : '';
  const b = max ? max.slice(0, 10) : '';
  if (a && b && a !== b) return `${a} – ${b}`;
  return a || b;
}

/**
 * `raw` (AIM_PUBLIC_URL) as a URL when it is a full http(s) address with a host; otherwise undefined
 * (R792). A value with no scheme parses in `new URL()` as another protocol with an empty host
 * (`aim.lan:8090` is protocol `aim.lan:`), so it counts as unset, like one that does not parse at
 * all. The one parser for the web and the worker.
 */
export function parsePublicUrl(raw: string | undefined): URL | undefined {
  if (raw === undefined || raw === '') return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  // Userinfo (https://u:p@aim.lan) would put a password into every link and hook environment: not a usable address.
  const usable = (url.protocol === 'http:' || url.protocol === 'https:') && url.host !== '' && url.username === '' && url.password === '';
  return usable ? url : undefined;
}

/**
 * The base every link and exported value is built from: the parsed origin plus the path prefix
 * AIM_PUBLIC_URL has, with no trailing slash, query or fragment (`HTTP:Aim.Lan/aim/` ->
 * `http://aim.lan/aim`); undefined when the value is unset or ignored. Never the raw string (R792).
 */
export function publicBase(raw: string | undefined): string | undefined {
  const url = parsePublicUrl(raw);
  if (url === undefined) return undefined;
  // Plain string handling, not a regex: every trailing slash goes, however many.
  let end = url.pathname.length;
  while (end > 0 && url.pathname[end - 1] === '/') end -= 1;
  return `${url.origin}${url.pathname.slice(0, end)}`;
}

/** The warning for an AIM_PUBLIC_URL that is set but ignored. It never echoes the value: it may carry a password (`user:pw@host`). */
export const IGNORED_PUBLIC_URL_WARNING = 'AIM_PUBLIC_URL is not a full http(s) address (http://host[:port]); it is ignored';

/** Flat token map for a notification event; every key is always present. `publicUrl` (AIM_PUBLIC_URL) is used as its parsed base; one that is not a full http(s) address, or carries userinfo, counts as unset (R792). */
export function jobTokens(ev: NotifyEvent, publicUrl?: string): Record<string, string> {
  const { job, volume } = ev;
  const base = publicBase(publicUrl);
  const started = job?.started_at ? Date.parse(job.started_at) : Number.NaN;
  const finished = job?.finished_at ? Date.parse(job.finished_at) : Number.NaN;
  return {
    card: volume?.nickname ?? volume?.label ?? job?.volume_id ?? '',
    label: volume?.label ?? '',
    job: job ? String(job.id) : '',
    status: job?.status ?? '',
    files_done: String(job?.files_done ?? 0),
    files_failed: String(job?.files_failed ?? 0),
    size: formatBytes(job?.bytes_done ?? 0),
    duration: Number.isFinite(started) && Number.isFinite(finished) ? formatDuration(finished - started) : '',
    date_range: formatDateRange(job?.date_min, job?.date_max),
    job_url: base && job ? `${base}/jobs/${job.id}` : '',
    message: ev.message ?? '',
    event: ev.name,
  };
}

/** The notifications page keeps nothing older than this many days (owner decision 2, R321). */
export const NOTIFICATION_KEEP_DAYS = 90;
/** ...and at most this many entries; whichever limit removes more wins. */
export const NOTIFICATION_KEEP_MAX = 1000;

export type NotificationLevel = 'info' | 'warn' | 'error';

/** One notifier instance's delivery of a kept entry. `ok` is null while it is still being sent (R329). */
export interface NotificationDelivery { notifier_id: string; name: string; type: string; ok: boolean | null; error?: string; ts?: string }

/** A kept entry as the page, the toasts and the `notification` frame show it. */
export interface NotificationView {
  id: number;
  ts: string;
  event: NotifyEventName;
  level: NotificationLevel;
  title: string;
  body: string;
  /** A relative link (R317, R331): the job's page, or the Cards page for a card event. */
  href?: string;
  read: boolean;
  deliveries: NotificationDelivery[];
}

/**
 * `job.problem` is a warning when the job ended partial and an error otherwise (failed,
 * interrupted, refused; a row still `running` too); `system.error` is an error; the rest is info.
 */
export function notificationLevel(ev: NotifyEvent): NotificationLevel {
  switch (ev.name) {
    case 'job.problem':
      return ev.job?.status === 'partial' ? 'warn' : 'error';
    case 'system.error':
      return 'error';
    default:
      return 'info';
  }
}

/** The card's name as the app shows it: nickname, label or id, the first that is not empty. */
function cardName(ev: NotifyEvent): string {
  const names = [ev.volume?.nickname, ev.volume?.label, ev.volume?.id, ev.job?.volume_id];
  return names.find((name) => typeof name === 'string' && name !== '') ?? 'Card';
}

/** `text` as a sentence: its first letter capitalised, a full stop added unless it ends in one. */
function sentence(text: string): string {
  const capitalised = text.charAt(0).toUpperCase() + text.slice(1);
  return /[.!?]$/.test(capitalised) ? capitalised : `${capitalised}.`;
}

/** A job's counts: '340 files (6.4 GB) in 4 min 12 s.', the time left out when unknown, then 'N failed.' when any did. */
function jobCounts(t: Record<string, string>): string {
  const done = `${t.files_done} ${t.files_done === '1' ? 'file' : 'files'} (${t.size})`;
  const counts = t.duration === '' ? `${done}.` : `${done} in ${t.duration}.`;
  return t.files_failed === '0' ? counts : `${counts} ${t.files_failed} failed.`;
}

/**
 * The entry's title and body, from fixed in-app templates (R317: never an instance's templates,
 * no "AIM:" prefix):
 * - `job.finished`: '{card} imported' / the job's counts
 * - `job.problem`: '{card} import partial' or '{card} import failed' (by level) / the reason as a sentence, then the counts
 * - `card.detected`: '{card} detected' / ''
 * - `card.removable`: '{card} safe to remove' / ''
 * - `system.error`: 'System error' / the message
 */
export function inAppText(ev: NotifyEvent): { title: string; body: string } {
  const card = cardName(ev);
  switch (ev.name) {
    case 'job.finished':
      return { title: `${card} imported`, body: ev.job ? jobCounts(jobTokens(ev)) : '' };
    case 'job.problem': {
      const outcome = notificationLevel(ev) === 'warn' ? 'partial' : 'failed';
      const parts = [ev.message ? sentence(ev.message) : '', ev.job ? jobCounts(jobTokens(ev)) : ''];
      return { title: `${card} import ${outcome}`, body: parts.filter((p) => p !== '').join(' ') };
    }
    case 'card.detected':
      return { title: `${card} detected`, body: '' };
    case 'card.removable':
      return { title: `${card} safe to remove`, body: '' };
    case 'system.error':
      return { title: 'System error', body: ev.message ?? '' };
  }
}

/**
 * An entry's link from what its row stores (R331): the job's page when it names a job (job events,
 * and an exporter's or a transform's `system.error`), the Cards page for a card event, else none.
 */
export function notificationHref(entry: { event: string; job_id?: number | null }): string | undefined {
  if (entry.job_id !== undefined && entry.job_id !== null) return `/jobs/${entry.job_id}`;
  if (entry.event === 'card.detected' || entry.event === 'card.removable') return '/cards';
  return undefined;
}

// A notification has no file, so file tokens ({seq}, {kind}, ...) stay literal.
const NOTIFY_OMIT: ReadonlySet<string> = new Set(TOKEN_GROUPS.file);

/** Lenient template render: `tokens` win over built-ins, unknown and file tokens stay literal; never throws. */
export function renderNotification(template: string, tokens: Record<string, string>): string {
  try {
    const now = wallClockFromEpoch(Date.now());
    const ctx: TokenContext = {
      card: tokens.card ?? '',
      label: tokens.label ?? '',
      job: Number(tokens.job) || 0,
      filename: '',
      kind: 'photo',
      seq: 0,
      imported: now,
      mtime: now,
      taken: undefined,
      extra: tokens,
    };
    return renderTemplate(template, ctx, { lenient: true, omit: NOTIFY_OMIT });
  } catch {
    return template;
  }
}
