'use client';

import type { MouseEvent, ReactElement } from 'react';
import type { NotificationDelivery, NotificationView } from '@aim/core/notifications';
import { formatAgo, formatTimestamp } from '../../lib/format.ts';
import { useMinuteClock } from '../../lib/minute-clock.ts';
import { TONES, linkLabel } from '../../lib/notifications-ui.ts';
import { Badge } from '../ui/Badge.tsx';
import { Button } from '../ui/Button.tsx';
import { Details } from '../ui/Details.tsx';
import { NotificationBody } from './NotificationBody.tsx';
import { Link } from '../ui/Link.ts';
import { HINT, MUTED } from '../ui/text.ts';

/**
 * "3 min ago", beside the exact time. It reads the shared minute clock (one timer for every entry),
 * which is 0 on the server and in the browser's first render: it is empty there (the same markup, no
 * hydration mismatch, R352) and fills in once mounted.
 */
function Ago({ ts }: Readonly<{ ts: string }>): ReactElement | null {
  const now = useMinuteClock();
  const ago = now === 0 ? '' : formatAgo(ts, now);
  return ago ? <span className={MUTED} data-volatile> ({ago})</span> : null;
}

/** A delivery's time: the clock only when it is the entry's day, else with the date. */
function deliveredAt(ts: string, entryTs: string, tz: string): string {
  const stamp = formatTimestamp(ts, tz, { seconds: true });
  return stamp.startsWith(formatTimestamp(entryTs, tz).slice(0, 10)) ? stamp.slice(11) : stamp;
}

/** What became of one instance's delivery: sending, sent at a time, or failed with the error. */
function Outcome({
  delivery,
  entryTs,
  tz,
}: Readonly<{ delivery: NotificationDelivery; entryTs: string; tz: string }>): ReactElement {
  if (delivery.ok === null) return <>sending…</>;
  if (delivery.ok) {
    return (
      <>
        sent{' '}
        {delivery.ts && (
          <time dateTime={delivery.ts} className="font-mono" data-volatile>
            {deliveredAt(delivery.ts, entryTs, tz)}
          </time>
        )}
      </>
    );
  }
  return <>failed{delivery.error ? `: ${delivery.error}` : ''}</>;
}

function Deliveries({
  entry,
  tz,
}: Readonly<{ entry: NotificationView; tz: string }>): ReactElement {
  if (entry.deliveries.length === 0) return <p className={HINT}>Shown here only</p>;
  return (
    <Details
      summary={
        <>
          Deliveries<span className="sr-only"> of {entry.title}</span>
        </>
      }
    >
      <ul className="space-y-0.5">
        {entry.deliveries.map((d) => (
          <li key={d.notifier_id}>
            {d.name}
            {d.type && <span className={MUTED}> · {d.type}</span>} —{' '}
            <Outcome delivery={d} entryTs={entry.ts} tz={tz} />
          </li>
        ))}
      </ul>
    </Details>
  );
}

/**
 * One kept notification: its level, title, body, the time (exact, then how long ago), the link, "Mark read"
 * while unread, and the deliveries under "Deliveries". A read entry is greyed. An entry the page marked
 * read on opening (`readOnOpen`) keeps the look it had, unread, for this visit, but is read: it has
 * no "Mark read" and following its link marks nothing again.
 */
export function NotificationEntry({
  entry,
  tz,
  busy,
  readOnOpen,
  onMarkRead,
  onFollow,
}: Readonly<{
  entry: NotificationView;
  tz: string;
  busy: boolean;
  /** The page marked this entry read when it opened; it is still shown as it was. */
  readOnOpen: boolean;
  onMarkRead(id: number): void;
  /** The entry's link was followed (a click or a middle-click): the entry counts as read. */
  onFollow(id: number): void;
}>): ReactElement {
  const grey = entry.read ? MUTED : '';
  // A middle-click opens a new tab without a `click`; it reads the entry the same way, and the browser is left to open the tab.
  const settled = entry.read || readOnOpen;
  const follow = settled ? undefined : () => onFollow(entry.id);
  const followAux = settled
    ? undefined
    : (e: MouseEvent) => {
        if (e.button === 1) onFollow(entry.id);
      };
  return (
    <li
      className="rounded-sm border border-zinc-200 px-2 py-1 dark:border-zinc-800"
      data-read={entry.read}
    >
      <div className="flex flex-wrap items-baseline gap-x-2">
        <Badge tone={TONES[entry.level]}>{entry.level}</Badge>
        <span className={`font-semibold ${grey}`}>{entry.title}</span>
        <span className="text-xs">
          <time dateTime={entry.ts} className="font-mono" data-volatile>
            {formatTimestamp(entry.ts, tz)}
          </time>
          <Ago ts={entry.ts} />
        </span>
      </div>
      {entry.body && (
        <p className={grey}>
          <NotificationBody text={entry.body} />
        </p>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {entry.href && (
          <Link href={entry.href} onClick={follow} onAuxClick={followAux}>
            {linkLabel(entry.href)}
            <span className="sr-only"> for {entry.title}</span>
          </Link>
        )}
        {!settled && (
          <Button size="sm" loading={busy} onClick={() => onMarkRead(entry.id)}>
            Mark read<span className="sr-only"> {entry.title}</span>
          </Button>
        )}
      </div>
      <Deliveries entry={entry} tz={tz} />
    </li>
  );
}
