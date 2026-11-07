import type { ReactElement } from 'react';
import type { NotificationsQuery } from '@aim/core/events';
import { NOTIFY_EVENTS } from '@aim/core/notifications';
import { notificationsHref } from '../../lib/notifications-query.ts';
import { NOTIFICATIONS } from '../../lib/notifications-ui.ts';
import { humanise } from '../../lib/schema-form.ts';
import { Button } from '../ui/Button.tsx';
import { Field } from '../ui/Field.tsx';
import { Link } from '../ui/Link.ts';

const SHOWS = [
  { show: 'unread', label: 'Unread' },
  { show: 'all', label: 'All' },
] as const;

/**
 * The page's filters: "Unread" and "All" as links (the one showing is `aria-current`), and the
 * event select in a plain GET form, like the Jobs page's, so none of it needs client code. The
 * form keeps the list being shown in a hidden field; Apply starts again at page 1.
 */
export function NotificationFilters({
  query,
}: Readonly<{ query: NotificationsQuery }>): ReactElement {
  return (
    <div className="mb-3 flex flex-wrap items-end gap-x-6 gap-y-2">
      <nav aria-label="Show">
        <ul className="flex gap-3 pb-1">
          {SHOWS.map(({ show, label }) => (
            <li key={show}>
              <Link
                href={notificationsHref(query, { show })}
                aria-current={query.show === show ? 'page' : undefined}
                className={query.show === show ? 'font-bold no-underline' : undefined}
              >
                {label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      <form method="get" action={NOTIFICATIONS} className="flex flex-wrap items-end gap-2">
        <input type="hidden" name="show" value={query.show} />
        <Field label="Event">
          <select name="event" defaultValue={query.event ?? ''}>
            <option value="">Any</option>
            {NOTIFY_EVENTS.map((event) => (
              <option key={event} value={event}>
                {humanise(event)}
              </option>
            ))}
          </select>
        </Field>
        <div className="pb-1">
          <Button type="submit" variant="primary">
            Apply
          </Button>
        </div>
      </form>
    </div>
  );
}
