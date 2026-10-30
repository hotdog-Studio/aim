import type { ReactElement } from 'react';
import type { HealthView } from '@aim/core/events';
import { DEFAULT_BODY, DEFAULT_TITLE, NOTIFY_EVENTS } from '@aim/core/notifications';
import type { PluginDescription, TestResult } from '@aim/core/plugins';
import type { NotifierInstance } from '@aim/core/settings';
import { api } from '../../lib/api.ts';
import type { FieldError } from '../../lib/api.ts';
import { formatTimestamp } from '../../lib/format.ts';
import { humanise, messagesAt } from '../../lib/schema-form.ts';
import { TEMPLATE_TOKENS } from '../../lib/settings-form.ts';
import { Badge } from '../ui/Badge.tsx';
import { Checkbox } from '../ui/Checkbox.tsx';
import { Field } from '../ui/Field.tsx';
import { FIELD_ERROR, HINT, MUTED } from '../ui/text.ts';
import { InstanceHeader } from './InstanceHeader.tsx';
import { SchemaForm } from './SchemaForm.tsx';
import type { Widgets } from './SchemaForm.tsx';
import { TestButton } from './TestButton.tsx';
import { UnknownConfig } from './UnknownConfig.tsx';

/** How the worker's last delivery for one notifier went (`/state` `health.notifiers`, R117). */
export type NotifierDelivery = HealthView['notifiers'][string];

export interface NotifierInstanceFormProps {
  instance: NotifierInstance;
  /** Its place in `notifiers`: its error paths start `notifiers.<index>`. */
  index: number;
  /** The plugin describing its type; undefined for a type no plugin describes. */
  plugin: PluginDescription | undefined;
  errors: readonly FieldError[];
  /** Its last delivery as the worker reported it when the page loaded; undefined when none is known. */
  lastDelivery?: NotifierDelivery;
  /** The container's zone, in which the last delivery's time shows (R78). */
  tz: string;
  widgets?: Widgets;
  onChange(next: NotifierInstance): void;
  onRemove(): void;
}

/**
 * One notifier (spec "Settings", group 4): its header (InstanceHeader: name, enable toggle, type,
 * Remove), the events it sends, its title and body templates, its plugin's config and "Send test",
 * which tests the config as held here under the instance's id so the server restores the saved
 * secrets (R66). A failed last delivery shows as a badge in its header, with when it was and the
 * error under it.
 */
export function NotifierInstanceForm({
  instance,
  index,
  plugin,
  errors,
  lastDelivery,
  tz,
  widgets,
  onChange,
  onRemove,
}: Readonly<NotifierInstanceFormProps>): ReactElement {
  const failedDelivery = lastDelivery?.ok === false ? lastDelivery : undefined;
  const prefix = `notifiers.${index}`;
  const eventsError = messagesAt(errors, `${prefix}.events`);
  const setEvent = (event: (typeof NOTIFY_EVENTS)[number], on: boolean): void =>
    onChange({ ...instance, events: NOTIFY_EVENTS.filter((e) => (e === event ? on : instance.events.includes(e))) });
  const test = (): Promise<TestResult> =>
    api<TestResult>('/api/notifiers/test', {
      method: 'POST',
      json: { id: instance.id, type: instance.type, config: instance.config },
    });
  return (
    <div className="space-y-2 rounded-sm border border-zinc-300 p-2 dark:border-zinc-700">
      <InstanceHeader
        instance={instance}
        prefix={prefix}
        noun="notifier"
        plugin={plugin}
        errors={errors}
        badges={
          failedDelivery && (
            <span className="pb-1">
              <Badge tone="fail">last delivery failed</Badge>
            </span>
          )
        }
        onChange={(patch) => onChange({ ...instance, ...patch })}
        onRemove={onRemove}
      />
      {failedDelivery && (
        <p className={`text-xs ${MUTED}`}>
          <span className="font-mono">{formatTimestamp(failedDelivery.at, tz)}</span>
          {failedDelivery.error && ` · ${failedDelivery.error}`}
        </p>
      )}
      <fieldset className="rounded-sm border border-zinc-300 p-2 dark:border-zinc-700">
        <legend className="px-1 font-semibold">Events</legend>
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          {NOTIFY_EVENTS.map((event) => (
            <Checkbox key={event} label={humanise(event)} checked={instance.events.includes(event)} onChange={(on) => setEvent(event, on)} />
          ))}
        </div>
        {eventsError && <p className={FIELD_ERROR}>{eventsError}</p>}
      </fieldset>
      <div className="grid gap-2 sm:grid-cols-2">
        <Field label="Title" error={messagesAt(errors, `${prefix}.title`, false)}>
          <input
            className="w-full font-mono"
            value={instance.title}
            placeholder={DEFAULT_TITLE}
            onChange={(e) => onChange({ ...instance, title: e.target.value })}
          />
        </Field>
        <Field label="Body" error={messagesAt(errors, `${prefix}.body`, false)}>
          <textarea
            rows={2}
            className="w-full font-mono"
            value={instance.body}
            placeholder={DEFAULT_BODY}
            onChange={(e) => onChange({ ...instance, body: e.target.value })}
          />
        </Field>
      </div>
      <p className={HINT}>
        Tokens: <span className="font-mono">{TEMPLATE_TOKENS.join(' ')}</span>
      </p>
      {plugin ? (
        <>
          <SchemaForm
            schema={plugin.schema}
            value={instance.config}
            errors={errors}
            pathPrefix={`${prefix}.config`}
            widgets={widgets}
            onChange={(config) => onChange({ ...instance, config })}
          />
          <TestButton label="Send test" run={test} subject={instance.config} />
        </>
      ) : (
        <UnknownConfig config={instance.config} />
      )}
    </div>
  );
}
