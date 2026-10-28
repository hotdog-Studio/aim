import { formatDateRange, formatDuration } from '@aim/core/notifications';
import { wallClock } from './zone.ts';

export { formatBytes, formatDuration, formatRate } from '@aim/core/notifications';

/** A job's ETA in seconds as '51 s' or '4 min 12 s'; '—' while it is unknown. */
export function formatEta(s: number | null): string {
  return s === null ? '—' : formatDuration(s * 1000);
}

/**
 * A job's capture dates (`date_min`, `date_max`) as days: '2026-10-01 – 2026-10-03', one date
 * when they share a day or one is missing, '—' when there are none. These are wall-clock EXIF
 * values, so they are cut, never converted (R78); notifications print the same range.
 */
export function formatCaptureRange(min: string | null | undefined, max: string | null | undefined): string {
  return formatDateRange(min, max) || '—';
}

/** The time between two instants ('4 min 12 s'); '—' until both are known and readable. */
export function formatElapsed(from: string | null | undefined, to: string | null | undefined): string {
  const ms = Date.parse(to ?? '') - Date.parse(from ?? '');
  return Number.isNaN(ms) ? '—' : formatDuration(ms);
}

/**
 * An instant (`started_at`, `finished_at`, `last_seen`, a log `ts`) to the minute in the time
 * zone `tz`: '2026-10-27 19:42'. '—' when it is missing or unreadable. The server passes its
 * `TZ` down as a prop, so the server render and the browser's hydration print the same text.
 * Not for EXIF capture dates (`date_min`, `date_max`, `taken_at`): those are wall-clock values
 * already, to be cut, never converted.
 */
export function formatTimestamp(iso: string | null | undefined, tz: string): string {
  if (!iso) return '—';
  const instant = new Date(iso);
  if (Number.isNaN(instant.getTime())) return '—';
  const part = wallClock(instant, tz);
  return `${part.year}-${part.month}-${part.day} ${part.hour}:${part.minute}`;
}
