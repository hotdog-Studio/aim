import type { ReactElement } from 'react';
import { NOTIFY_EVENTS } from '@aim/core/notifications';
import type { NotifyEventName } from '@aim/core/notifications';
import { humanise } from '../../lib/schema-form.ts';
import { Checkbox } from '../ui/Checkbox.tsx';
import { FIELD_ERROR, HINT } from '../ui/text.ts';

/**
 * The five events as checkboxes in a bordered fieldset: one notifier's events, or the events the
 * Notifications page keeps (the "AIM" row). `events` stays in `NOTIFY_EVENTS` order whatever order
 * the boxes are ticked in. `hint` is a line under the boxes; `error` the field's validation message.
 */
export function EventChecklist({
  legend,
  events,
  hint,
  error,
  onChange,
}: Readonly<{
  legend: string;
  events: readonly NotifyEventName[];
  hint?: string;
  error?: string;
  onChange(next: NotifyEventName[]): void;
}>): ReactElement {
  const set = (event: NotifyEventName, on: boolean): void =>
    onChange(NOTIFY_EVENTS.filter((e) => (e === event ? on : events.includes(e))));
  return (
    <fieldset className="rounded-sm border border-zinc-300 p-2 dark:border-zinc-700">
      <legend className="px-1 font-semibold">{legend}</legend>
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        {NOTIFY_EVENTS.map((event) => (
          <Checkbox
            key={event}
            label={humanise(event)}
            checked={events.includes(event)}
            onChange={(on) => set(event, on)}
          />
        ))}
      </div>
      {hint && <p className={`mt-1 ${HINT}`}>{hint}</p>}
      {error && <p className={FIELD_ERROR}>{error}</p>}
    </fieldset>
  );
}
