import { useState } from 'react';
import type { DragEvent, ReactElement } from 'react';
import type { PluginDescription, PluginKind, PluginLoadError } from '@aim/core/plugins';
import type { ExporterInstance, TransformInstance } from '@aim/core/settings';
import type { FieldError } from '../../lib/api.ts';
import { messagesAt } from '../../lib/schema-form.ts';
import { moved, newExporter, newTransform, pluginFor, removedAt } from '../../lib/settings-form.ts';
import type { PipelineLists } from '../../lib/settings-form.ts';
import { Badge } from '../ui/Badge.tsx';
import { Button } from '../ui/Button.tsx';
import { Checkbox } from '../ui/Checkbox.tsx';
import { Field } from '../ui/Field.tsx';
import { AddInstance } from './AddInstance.tsx';
import { ConfirmAction } from './ConfirmAction.tsx';
import { ExporterInstanceForm } from './ExporterInstanceForm.tsx';
import type { PipelineListName } from './ExporterInstanceForm.tsx';
import type { Widgets } from './SchemaForm.tsx';
import { UnknownConfig } from './UnknownConfig.tsx';

export interface PipelineListProps {
  transforms: TransformInstance[];
  exporters: ExporterInstance[];
  plugins: readonly PluginDescription[];
  /** Plugin files that failed to load, shown at the top. */
  pluginErrors?: readonly PluginLoadError[];
  /** The last refusal's field errors, dotted paths into these lists as given (`exporters.0.config.root`). */
  errors: readonly FieldError[];
  widgets?: Widgets;
  onChange(next: PipelineLists): void;
}

const KIND: Record<PipelineListName, PluginKind> = { exporters: 'exporter', transforms: 'transformer' };
const NOUN: Record<PipelineListName, string> = { exporters: 'exporter', transforms: 'transform' };
const MUTED = 'text-xs text-zinc-500';
const ERROR = 'mt-0.5 text-xs text-red-700 dark:text-red-400';

/** Where a drag started: a row of one list. */
interface Dragging {
  list: PipelineListName;
  index: number;
}

interface RowProps<T extends ExporterInstance> {
  list: PipelineListName;
  index: number;
  count: number;
  instance: T;
  plugin: PluginDescription | undefined;
  errors: readonly FieldError[];
  widgets?: Widgets;
  /** A drag from this row's own list is in progress, so the row takes the drop. */
  dropTarget: boolean;
  onDragStart(): void;
  onDragEnd(): void;
  onDrop(): void;
  onMove(to: number): void;
  onRemove(): void;
  onChange(next: T): void;
}

/**
 * One instance: drag handle, move up/down, name, enable toggle, type, remove (inline confirm),
 * then its form, or for a type no plugin describes an error and its config read-only.
 */
function InstanceRow<T extends ExporterInstance>(props: Readonly<RowProps<T>>): ReactElement {
  const { list, index, count, instance, plugin, errors, widgets, dropTarget, onMove, onChange } = props;
  const prefix = `${list}.${index}`;
  const typeError = messagesAt(errors, `${prefix}.type`, false);

  function startDrag(e: DragEvent<HTMLElement>): void {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', instance.id);
    const row = e.currentTarget.closest('li');
    if (row) e.dataTransfer.setDragImage(row, 0, 0);
    props.onDragStart();
  }

  return (
    <li
      aria-label={instance.name}
      className="space-y-2 rounded-sm border border-zinc-300 p-2 dark:border-zinc-700"
      onDragOver={(e) => {
        if (dropTarget) e.preventDefault();
      }}
      onDrop={(e) => {
        e.preventDefault();
        props.onDrop();
      }}
    >
      <div className="flex flex-wrap items-end gap-2">
        <span
          role="img"
          aria-label="Drag to reorder"
          title="Drag to reorder"
          draggable
          className="cursor-grab pb-1 text-zinc-400 select-none"
          onDragStart={startDrag}
          onDragEnd={props.onDragEnd}
        >
          ⠿
        </span>
        <Button size="sm" aria-label="Move up" className="mb-1" disabled={index === 0} onClick={() => onMove(index - 1)}>
          ▲
        </Button>
        <Button size="sm" aria-label="Move down" className="mb-1" disabled={index === count - 1} onClick={() => onMove(index + 1)}>
          ▼
        </Button>
        <Field label="Name" error={messagesAt(errors, `${prefix}.name`, false)}>
          <input className="w-48" value={instance.name} onChange={(e) => onChange({ ...instance, name: e.target.value })} />
        </Field>
        <div className="pb-1">
          <Checkbox label="Enabled" checked={instance.enabled} onChange={(enabled) => onChange({ ...instance, enabled })} />
        </div>
        <span className="pb-1 text-zinc-600 dark:text-zinc-400">{plugin?.displayName ?? instance.type}</span>
        {!plugin && (
          <span className="pb-1">
            <Badge tone="fail">{`Unknown ${NOUN[list]} type "${instance.type}"`}</Badge>
          </span>
        )}
        <span className="ml-auto pb-1">
          <ConfirmAction label="Remove" prompt={`Remove "${instance.name}"?`} confirm="Yes, remove" onConfirm={props.onRemove} />
        </span>
      </div>
      {plugin && typeError && <p className={ERROR}>{typeError}</p>}
      {plugin ? (
        <ExporterInstanceForm
          list={list}
          instance={instance}
          index={index}
          plugin={plugin}
          errors={errors}
          widgets={widgets}
          onChange={onChange}
        />
      ) : (
        <UnknownConfig config={instance.config} />
      )}
    </li>
  );
}

interface ListProps<T extends ExporterInstance> {
  list: PipelineListName;
  items: T[];
  plugins: readonly PluginDescription[];
  errors: readonly FieldError[];
  widgets?: Widgets;
  dragging: Dragging | null;
  setDragging(d: Dragging | null): void;
  onChange(next: T[]): void;
}

/** One list's rows, in order; every change keeps the orders dense (0..n-1). */
function InstanceList<T extends ExporterInstance>(props: Readonly<ListProps<T>>): ReactElement {
  const { list, items, plugins, errors, widgets, dragging, setDragging, onChange } = props;
  const move = (from: number, to: number): void => {
    const next = moved(items, from, to);
    if (next !== items) onChange(next);
  };
  if (items.length === 0) return <p className={MUTED}>{list === 'exporters' ? 'No exporters yet.' : 'No transforms.'}</p>;
  return (
    <ul className="space-y-2">
      {items.map((instance, index) => (
        <InstanceRow
          key={instance.id}
          list={list}
          index={index}
          count={items.length}
          instance={instance}
          plugin={pluginFor(plugins, KIND[list], instance.type)}
          errors={errors}
          widgets={widgets}
          dropTarget={dragging?.list === list}
          onDragStart={() => setDragging({ list, index })}
          onDragEnd={() => setDragging(null)}
          onDrop={() => {
            if (dragging?.list === list) move(dragging.index, index);
            setDragging(null);
          }}
          onMove={(to) => move(index, to)}
          onRemove={() => onChange(removedAt(items, index))}
          onChange={(next) => onChange(items.map((item, i) => (i === index ? next : item)))}
        />
      ))}
    </ul>
  );
}

/**
 * The pipeline (spec "Settings", group 2): plugin load errors at the top, then the transforms and
 * the exporters, each an ordered list (move up/down, or drag a row by its handle within its list)
 * with each instance's full form inline, and an Add picker under each. Controlled: every edit
 * calls `onChange` with both lists; nothing is saved here.
 */
export function PipelineList({
  transforms,
  exporters,
  plugins,
  pluginErrors = [],
  errors,
  widgets,
  onChange,
}: Readonly<PipelineListProps>): ReactElement {
  const [dragging, setDragging] = useState<Dragging | null>(null);
  const setTransforms = (next: TransformInstance[]): void => onChange({ transforms: next, exporters });
  const setExporters = (next: ExporterInstance[]): void => onChange({ transforms, exporters: next });
  const shared = { plugins, errors, widgets, dragging, setDragging };
  return (
    <div className="space-y-3">
      {pluginErrors.length > 0 && (
        <div className="space-y-1 rounded-sm border border-red-700/40 p-2 dark:border-red-400/40">
          <p className="text-red-700 dark:text-red-400">Plugins that failed to load</p>
          <ul className="text-xs">
            {pluginErrors.map((e) => (
              <li key={`${e.file}\n${e.error}`}>
                <span className="font-mono">{e.file}</span>: {e.error}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="space-y-2">
        <h3 className="font-semibold">Transforms</h3>
        <InstanceList list="transforms" items={transforms} onChange={setTransforms} {...shared} />
        <AddInstance kind="transformer" plugins={plugins} onAdd={(p) => setTransforms([...transforms, newTransform(p, transforms)])} />
      </div>
      <div className="space-y-2">
        <h3 className="font-semibold">Exporters</h3>
        <InstanceList list="exporters" items={exporters} onChange={setExporters} {...shared} />
        {!exporters.some((e) => e.enabled) && (
          <p className="text-amber-700 dark:text-amber-400">No exporter is enabled: auto-import waits until one is.</p>
        )}
        <AddInstance kind="exporter" plugins={plugins} onAdd={(p) => setExporters([...exporters, newExporter(p, exporters)])} />
      </div>
    </div>
  );
}
