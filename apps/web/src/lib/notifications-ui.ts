import type { NotificationLevel } from '@aim/core/notifications';
import type { Tone } from '../components/ui/Badge.tsx';

// What the bell, the toasts and the Notifications page share (Task 127b, item 28): each is defined here once.

/** The Notifications page's path. */
export const NOTIFICATIONS = '/notifications';

/** A level's badge: its word is the text, so the colour never carries it alone. */
export const TONES: Record<NotificationLevel, Tone> = { info: 'info', warn: 'warn', error: 'fail' };

/** A run's length in a notification's text, as `formatDuration` writes it: `in 51 s`, `in 4 min 12 s`, `in 1 h 02 min`. */
const DURATION = / in (\d+ h \d\d min|\d+ min \d\d s|\d+ s)(?![\w])/;

/** A piece of a notification's body: its text, and whether it is the run's duration (which depends on how fast the run was). */
export interface BodyPart {
  text: string;
  duration: boolean;
}

/**
 * A body cut at its duration, so the page can mark that span alone (the showcase masks it, SH-15) and leave the rest as the worker
 * wrote it: "5 files (13.7 KB)", " in ", "1 s", ".". A body with no duration is one part.
 */
export function splitDuration(body: string): BodyPart[] {
  const found = DURATION.exec(body);
  if (found === null) return [{ text: body, duration: false }];
  const at = found.index + ' in '.length;
  const parts: BodyPart[] = [
    { text: body.slice(0, at), duration: false },
    { text: found[1] ?? '', duration: true },
  ];
  const rest = body.slice(at + (found[1]?.length ?? 0));
  return rest === '' ? parts : [...parts, { text: rest, duration: false }];
}

/** The link's words: where it goes. */
export function linkLabel(href: string): string {
  if (href.startsWith('/jobs/')) return 'View job';
  if (href === '/cards') return 'View cards';
  return 'Open';
}
