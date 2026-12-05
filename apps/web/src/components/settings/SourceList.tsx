import type { ReactElement } from 'react';
import type { ToolView } from '@aim/core/events';
import type { PluginDescription, PluginLoadError } from '@aim/core/plugins';
import type { SourceInstance } from '@aim/core/settings';
import type { FieldError } from '@aim/core/util';
import { newSource, pluginFor } from '../../lib/settings-form.ts';
import { HINT, WARNING } from '../ui/text.ts';
import { AddInstance } from './AddInstance.tsx';
import { PluginLoadErrors } from './PluginLoadErrors.tsx';
import { SourceInstanceForm } from './SourceInstanceForm.tsx';
import type { Widgets } from './SchemaForm.tsx';

export interface SourceListProps {
  sources: SourceInstance[];
  plugins: readonly PluginDescription[];
  /** Plugin files that failed to load, of any kind, shown at the top. */
  pluginErrors?: readonly PluginLoadError[];
  /** The last refusal's field errors, dotted paths into `sources` as given (`sources.0.config.dir`). */
  errors: readonly FieldError[];
  widgets?: Widgets;
  /** The worker's tools report (Task 190). */
  tools?: readonly ToolView[];
  onChange(next: SourceInstance[]): void;
}

/**
 * The sources AIM watches, an unordered list of instances (a source has no `order`, R472), each
 * with its form inline, an Add picker of the installed source types (the built-in ones and the
 * drop-ins) below, and a warning while none is enabled. Controlled: every edit calls `onChange`
 * with the whole list; nothing is saved here.
 */
export function SourceList({ sources, plugins, pluginErrors = [], errors, widgets, tools, onChange }: Readonly<SourceListProps>): ReactElement {
  return (
    <div className="space-y-2">
      <PluginLoadErrors errors={pluginErrors} />
      <p className={HINT}>
        Changes apply from the next poll. An import running from a source that is switched off or removed fails.
      </p>
      {sources.length === 0 ? (
        <p className={HINT}>No sources yet.</p>
      ) : (
        <ul className="space-y-2">
          {sources.map((source, index) => (
            <li key={source.id} aria-label={source.name}>
              <SourceInstanceForm
                instance={source}
                index={index}
                plugin={pluginFor(plugins, 'source', source.type)}
                errors={errors}
                widgets={widgets}
                tools={tools}
                onChange={(next) => onChange(sources.map((s, i) => (i === index ? next : s)))}
                onRemove={() => onChange(sources.filter((_, i) => i !== index))}
              />
            </li>
          ))}
        </ul>
      )}
      {!sources.some((s) => s.enabled) && <p className={WARNING}>No source is enabled: AIM will detect nothing.</p>}
      <AddInstance kind="source" plugins={plugins} tools={tools} onAdd={(p) => onChange([...sources, newSource(p)])} />
    </div>
  );
}
