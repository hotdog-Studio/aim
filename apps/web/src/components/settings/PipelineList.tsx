import { useState } from 'react';
import type { DragEvent, ReactElement } from 'react';
import type { ToolView } from '@aim/core/events';
import type { PluginDescription, PluginKind } from '@aim/core/plugins';
import type { ExporterInstance, TransformInstance } from '@aim/core/settings';
import type { FieldError } from '@aim/core/util';
import { moved, newExporter, newTransform, pluginFor, removedAt } from '../../lib/settings-form.ts';
import type { PipelineLists } from '../../lib/settings-form.ts';
import { needsNotes } from '../../lib/tools.ts';
import { Button } from '../ui/Button.tsx';
import { HINT, WARNING } from '../ui/text.ts';
import { AddInstance } from './AddInstance.tsx';
import { ExporterInstanceForm } from './ExporterInstanceForm.tsx';
import type { PipelineListName } from './ExporterInstanceForm.tsx';
import { InstanceHeader } from './InstanceHeader.tsx';
import type { Widgets } from './SchemaForm.tsx';
import { UnknownConfig } from './UnknownConfig.tsx';

export interface PipelineListProps {
  transforms: TransformInstance[];
  exporters: ExporterInstance[];
  plugins: readonly PluginDescription[];
  /** The last refusal's field errors, dotted paths into these lists as given (`exporters.0.config.root`). */
  errors: readonly FieldError[];
  widgets?: Widgets;
  /** The worker's tools report (Task 190): a type that needs a missing tool says so under its header. */
  tools?: readonly ToolView[];
  onChange(next: PipelineLists): void;
}

const KIND: Record<PipelineListName, PluginKind> = { exporters: 'exporter', transforms: 'transformer' };
const NOUN: Record<PipelineListName, string> = { exporters: 'exporter', transforms: 'transform' };
const NEED_KIND = { exporters: 'exporter', transforms: 'transform' } as const;
const NO_TOOLS: readonly ToolView[] = [];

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
  /** What this type needs that is missing (`needsNotes`). */
  notes: readonly string[];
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
 * One instance: drag handle and move up/down (named after the instance, so each row's are told
 * apart), its header (InstanceHeader), then its form, or for a type no plugin describes its
 * config read-only.
 */
function InstanceRow<T extends ExporterInstance>(props: Readonly<RowProps<T>>): ReactElement {
  const { list, index, count, instance, plugin, errors, widgets, notes, dropTarget, onMove, onChange } = props;
  const prefix = `${list}.${index}`;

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
      <InstanceHeader
        instance={instance}
        prefix={prefix}
        noun={NOUN[list]}
        plugin={plugin}
        errors={errors}
        notes={notes}
        leading={
          <>
            <span
              role="img"
              aria-label={`Drag ${instance.name} to reorder`}
              title="Drag to reorder"
              draggable
              className="cursor-grab pb-1 text-zinc-500 select-none dark:text-zinc-400"
              onDragStart={startDrag}
              onDragEnd={props.onDragEnd}
            >
              ⠿
            </span>
            <Button
              size="sm"
              aria-label={`Move ${instance.name} up`}
              title="Move up"
              className="mb-1"
              disabled={index === 0}
              onClick={() => onMove(index - 1)}
            >
              ▲
            </Button>
            <Button
              size="sm"
              aria-label={`Move ${instance.name} down`}
              title="Move down"
              className="mb-1"
              disabled={index === count - 1}
              onClick={() => onMove(index + 1)}
            >
              ▼
            </Button>
          </>
        }
        onChange={(patch) => onChange({ ...instance, ...patch })}
        onRemove={props.onRemove}
      />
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
        <UnknownConfig name={instance.name || instance.id} config={instance.config} />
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
  tools: readonly ToolView[];
  dragging: Dragging | null;
  setDragging(d: Dragging | null): void;
  onChange(next: T[]): void;
}

/** One list's rows, in order; every change keeps the orders dense (0..n-1). */
function InstanceList<T extends ExporterInstance>(props: Readonly<ListProps<T>>): ReactElement {
  const { list, items, plugins, errors, widgets, tools, dragging, setDragging, onChange } = props;
  const move = (from: number, to: number): void => {
    const next = moved(items, from, to);
    if (next !== items) onChange(next);
  };
  if (items.length === 0) return <p className={HINT}>{list === 'exporters' ? 'No exporters yet.' : 'No transforms.'}</p>;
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
          notes={needsNotes(tools, NEED_KIND[list], instance.type)}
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
 * The pipeline (spec "Settings", group 3): the transforms, then the exporters (the plugin load
 * errors show in the Sources section), each an ordered list (move up/down, or drag a row by its handle within its list)
 * with each instance's full form inline, and an Add picker under each. Controlled: every edit
 * calls `onChange` with both lists; nothing is saved here.
 */
export function PipelineList({
  transforms,
  exporters,
  plugins,
  errors,
  widgets,
  tools = NO_TOOLS,
  onChange,
}: Readonly<PipelineListProps>): ReactElement {
  const [dragging, setDragging] = useState<Dragging | null>(null);
  const setTransforms = (next: TransformInstance[]): void => onChange({ transforms: next, exporters });
  const setExporters = (next: ExporterInstance[]): void => onChange({ transforms, exporters: next });
  const shared = { plugins, errors, widgets, tools, dragging, setDragging };
  return (
    <div className="space-y-3">
      <div className="space-y-2">
        <h3 className="font-semibold">Transforms</h3>
        <InstanceList list="transforms" items={transforms} onChange={setTransforms} {...shared} />
        <AddInstance kind="transformer" plugins={plugins} tools={tools} onAdd={(p) => setTransforms([...transforms, newTransform(p, transforms)])} />
      </div>
      <div className="space-y-2">
        <h3 className="font-semibold">Exporters</h3>
        <InstanceList list="exporters" items={exporters} onChange={setExporters} {...shared} />
        {!exporters.some((e) => e.enabled) && (
          <p className={WARNING}>No exporter is enabled: auto-import waits until one is.</p>
        )}
        <AddInstance kind="exporter" plugins={plugins} tools={tools} onAdd={(p) => setExporters([...exporters, newExporter(p, exporters)])} />
      </div>
    </div>
  );
}
