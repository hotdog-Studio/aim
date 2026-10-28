import type { ReactElement } from 'react';
import { DEFAULT_BODY, DEFAULT_TITLE, NOTIFY_EVENTS } from '@aim/core/notifications';
import type { PluginDescription, TestResult } from '@aim/core/plugins';
import type { NotifierInstance } from '@aim/core/settings';
import { api } from '../../lib/api.ts';
import type { FieldError } from '../../lib/api.ts';
import { humanise, messagesAt } from '../../lib/schema-form.ts';
import { TEMPLATE_TOKENS } from '../../lib/settings-form.ts';
import { Badge } from '../ui/Badge.tsx';
import { Checkbox } from '../ui/Checkbox.tsx';
import { Field } from '../ui/Field.tsx';
import { ConfirmAction } from './ConfirmAction.tsx';
import { SchemaForm } from './SchemaForm.tsx';
import type { Widgets } from './SchemaForm.tsx';
import { TestButton } from './TestButton.tsx';
import { UnknownConfig } from './UnknownConfig.tsx';

export interface NotifierInstanceFormProps {
  instance: NotifierInstance;
  /** Its place in `notifiers`: its error paths start `notifiers.<index>`. */
  index: number;
  /** The plugin describing its type; undefined for a type no plugin describes. */
  plugin: PluginDescription | undefined;
  errors: readonly FieldError[];
  widgets?: Widgets;
  onChange(next: NotifierInstance): void;
  onRemove(): void;
}

const ERROR = 'mt-0.5 text-xs text-red-700 dark:text-red-400';

/**
 * One notifier (spec "Settings", group 4): name, enable toggle, the events it sends, its title
 * and body templates, its plugin's config and "Send test", which tests the config as held here
 * under the instance's id so the server restores the saved secrets (R66).
 */
export function NotifierInstanceForm({
  instance,
  index,
  plugin,
  errors,
  widgets,
  onChange,
  onRemove,
}: Readonly<NotifierInstanceFormProps>): ReactElement {
  const prefix = `notifiers.${index}`;
  const typeError = messagesAt(errors, `${prefix}.type`, false);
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
      <div className="flex flex-wrap items-end gap-2">
        <Field label="Name" error={messagesAt(errors, `${prefix}.name`, false)}>
          <input className="w-48" value={instance.name} onChange={(e) => onChange({ ...instance, name: e.target.value })} />
        </Field>
        <div className="pb-1">
          <Checkbox label="Enabled" checked={instance.enabled} onChange={(enabled) => onChange({ ...instance, enabled })} />
        </div>
        <span className="pb-1 text-zinc-600 dark:text-zinc-400">{plugin?.displayName ?? instance.type}</span>
        {!plugin && (
          <span className="pb-1">
            <Badge tone="fail">{`Unknown notifier type "${instance.type}"`}</Badge>
          </span>
        )}
        <span className="ml-auto pb-1">
          <ConfirmAction label="Remove" prompt={`Remove "${instance.name}"?`} confirm="Yes, remove" onConfirm={onRemove} />
        </span>
      </div>
      {plugin && typeError && <p className={ERROR}>{typeError}</p>}
      <fieldset className="rounded-sm border border-zinc-300 p-2 dark:border-zinc-700">
        <legend className="px-1 font-semibold">Events</legend>
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          {NOTIFY_EVENTS.map((event) => (
            <Checkbox key={event} label={humanise(event)} checked={instance.events.includes(event)} onChange={(on) => setEvent(event, on)} />
          ))}
        </div>
        {eventsError && <p className={ERROR}>{eventsError}</p>}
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
      <p className="text-xs text-zinc-500">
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
          <TestButton label="Send test" run={test} />
        </>
      ) : (
        <UnknownConfig config={instance.config} />
      )}
    </div>
  );
}
