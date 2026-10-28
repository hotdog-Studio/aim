import { formatDuration } from '@aim/core/notifications';

export { formatBytes, formatDuration, formatRate } from '@aim/core/notifications';

/** A job's ETA in seconds as '51 s' or '4 min 12 s'; '—' while it is unknown. */
export function formatEta(s: number | null): string {
  return s === null ? '—' : formatDuration(s * 1000);
}

/**
 * An ISO timestamp cut to the minute, '2026-10-01 10:04'; '—' when there is none. Cut, not
 * converted: server and browser render the same text, so hydration never disagrees.
 */
export function formatTimestamp(iso: string | null): string {
  return iso ? iso.slice(0, 16).replace('T', ' ') : '—';
}
