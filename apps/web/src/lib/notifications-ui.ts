import type { NotificationLevel } from '@aim/core/notifications';
import type { Tone } from '../components/ui/Badge.tsx';

// What the bell, the toasts and the Notifications page share (Task 127b, item 28): each is defined here once.

/** The Notifications page's path. */
export const NOTIFICATIONS = '/notifications';

/** A level's badge: its word is the text, so the colour never carries it alone. */
export const TONES: Record<NotificationLevel, Tone> = { info: 'info', warn: 'warn', error: 'fail' };

/** The link's words: where it goes. */
export function linkLabel(href: string): string {
  if (href.startsWith('/jobs/')) return 'View job';
  if (href === '/cards') return 'View cards';
  return 'Open';
}
