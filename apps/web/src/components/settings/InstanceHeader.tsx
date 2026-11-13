import type { ReactElement, ReactNode } from 'react';
import type { PluginDescription } from '@aim/core/plugins';
import type { FieldError } from '@aim/core/util';
import { messagesAt } from '../../lib/schema-form.ts';
import { Badge } from '../ui/Badge.tsx';
import { Checkbox } from '../ui/Checkbox.tsx';
import { Field } from '../ui/Field.tsx';
import { FIELD_ERROR, MUTED, WARNING } from '../ui/text.ts';
import { ConfirmAction } from './ConfirmAction.tsx';

/** What the header edits of an instance (an exporter, a transform or a notifier). */
export type InstancePatch = { name?: string; enabled?: boolean };

export interface InstanceHeaderProps {
  instance: Readonly<{ name: string; enabled: boolean; type: string }>;
  /** The instance's path in the settings document (`exporters.0`): its errors start there. */
  prefix: string;
  /** What the instance is, for the unknown-type badge: exporter, transform, notifier. */
  noun: string;
  /** The plugin describing its type; undefined for a type no plugin describes. */
  plugin: PluginDescription | undefined;
  errors: readonly FieldError[];
  /** Controls before the name (the pipeline's drag handle and move buttons). */
  leading?: ReactNode;
  /** Badges after the type (a notifier's failed last delivery). */
  badges?: ReactNode;
  /** Lines under the row, in the warning colour: the tool this type needs and AIM cannot find (Task 190). */
  notes?: readonly string[];
  onChange(patch: InstancePatch): void;
  onRemove(): void;
}

/**
 * An instance's header row: `leading`, its name, its enable toggle, its type (the plugin's name,
 * else the type id with an "Unknown … type" badge), `badges`, and Remove with an inline confirm.
 * The errors at `<prefix>.name` show under the name, those at `<prefix>.type` under the row, `notes` (a missing tool) under it.
 */
export function InstanceHeader({
  instance,
  prefix,
  noun,
  plugin,
  errors,
  leading,
  badges,
  notes = [],
  onChange,
  onRemove,
}: Readonly<InstanceHeaderProps>): ReactElement {
  const typeError = messagesAt(errors, `${prefix}.type`, false);
  return (
    <>
      <div className="flex flex-wrap items-end gap-2">
        {leading}
        <Field label="Name" error={messagesAt(errors, `${prefix}.name`, false)}>
          <input className="w-48" value={instance.name} onChange={(e) => onChange({ name: e.target.value })} />
        </Field>
        <div className="pb-1">
          <Checkbox label="Enabled" checked={instance.enabled} onChange={(enabled) => onChange({ enabled })} />
        </div>
        <span className={`pb-1 ${MUTED}`}>{plugin?.displayName ?? instance.type}</span>
        {!plugin && (
          <span className="pb-1">
            <Badge tone="fail">{`Unknown ${noun} type "${instance.type}"`}</Badge>
          </span>
        )}
        {badges}
        <span className="ml-auto pb-1">
          <ConfirmAction label="Remove" prompt={`Remove "${instance.name}"?`} confirm="Yes, remove" onConfirm={onRemove} />
        </span>
      </div>
      {notes.map((note) => (
        <p key={note} className={WARNING}>
          {note}
        </p>
      ))}
      {plugin && typeError && <p className={FIELD_ERROR}>{typeError}</p>}
    </>
  );
}
