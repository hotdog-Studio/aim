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

/** Flat token map for a notification event; every key is always present. */
export function jobTokens(ev: NotifyEvent, publicUrl?: string): Record<string, string> {
  const { job, volume } = ev;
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
    job_url: publicUrl && job ? `${publicUrl.replace(/\/$/, '')}/jobs/${job.id}` : '',
    message: ev.message ?? '',
    event: ev.name,
  };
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
