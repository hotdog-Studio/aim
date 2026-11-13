import type { ReactElement } from 'react';
import type { PluginDescription } from '@aim/core/plugins';
import { needsNotes } from '../../lib/tools.ts';
import type { ToolView } from '@aim/core/events';
import type { SourceInstance } from '@aim/core/settings';
import type { FieldError } from '@aim/core/util';
import { InstanceHeader } from './InstanceHeader.tsx';
import { SchemaForm } from './SchemaForm.tsx';
import type { Widgets } from './SchemaForm.tsx';
import { UnknownConfig } from './UnknownConfig.tsx';

export interface SourceInstanceFormProps {
  instance: SourceInstance;
  /** Its place in `sources`: its error paths start `sources.<index>`. */
  index: number;
  /** The plugin describing its type; undefined for a type no plugin describes. */
  plugin: PluginDescription | undefined;
  errors: readonly FieldError[];
  widgets?: Widgets;
  /** The worker's tools report (Task 190): a type that needs a missing tool says so under the header. */
  tools?: readonly ToolView[];
  onChange(next: SourceInstance): void;
  onRemove(): void;
}

/**
 * One source (spec "Settings", group 2): its header (InstanceHeader: name, enable toggle, type,
 * Remove) and its type's config form, generated from the schema the worker describes. A type with
 * nothing to configure (the card reader, the camera) shows the header alone. There is no Test
 * button: a source type has no test action.
 */
export function SourceInstanceForm({
  instance,
  index,
  plugin,
  errors,
  widgets,
  tools = [],
  onChange,
  onRemove,
}: Readonly<SourceInstanceFormProps>): ReactElement {
  const prefix = `sources.${index}`;
  return (
    <div className="space-y-2 rounded-sm border border-zinc-300 p-2 dark:border-zinc-700">
      <InstanceHeader
        instance={instance}
        prefix={prefix}
        noun="source"
        plugin={plugin}
        errors={errors}
        notes={needsNotes(tools, 'source', instance.type)}
        onChange={(patch) => onChange({ ...instance, ...patch })}
        onRemove={onRemove}
      />
      {plugin ? (
        <SchemaForm
          schema={plugin.schema}
          value={instance.config}
          errors={errors}
          pathPrefix={`${prefix}.config`}
          widgets={widgets}
          onChange={(config) => onChange({ ...instance, config })}
        />
      ) : (
        <UnknownConfig name={instance.name || instance.id} config={instance.config} />
      )}
    </div>
  );
}
