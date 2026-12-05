import { useState } from 'react';
import type { ReactElement } from 'react';
import type { ToolView } from '@aim/core/events';
import type { PluginDescription, PluginKind } from '@aim/core/plugins';
import { LEFT_OUT_PICKER_SUFFIX, leftOutTypes } from '../../lib/tools.ts';
import { Button } from '../ui/Button.tsx';
import { HINT } from '../ui/text.ts';

const NO_TOOLS: readonly ToolView[] = [];
const NOUN: Record<PluginKind, string> = { exporter: 'exporter', transformer: 'transform', notifier: 'notifier', source: 'source' };

/**
 * "Add exporter" (or transform, notifier): a select of the plugin types of `kind` by display
 * name, and Add, which hands the chosen type to `onAdd` for the list to build its new instance. A type that needs a tool left out when AIM was installed
 * (`tools`: the worker's report) is listed disabled, its name followed by " — left out when AIM was installed", and cannot be chosen or added.
 */
export function AddInstance({
  kind,
  plugins,
  tools = NO_TOOLS,
  onAdd,
}: Readonly<{ kind: PluginKind; plugins: readonly PluginDescription[]; tools?: readonly ToolView[]; onAdd(plugin: PluginDescription): void }>): ReactElement {
  const choices = plugins.filter((p) => p.kind === kind);
  const leftOut = leftOutTypes(tools, kind);
  const usable = choices.filter((p) => !leftOut.has(p.typeId));
  const [typeId, setTypeId] = useState(usable[0]?.typeId ?? choices[0]?.typeId ?? '');
  const noun = NOUN[kind];
  if (choices.length === 0) return <p className={HINT}>{`No ${noun} types are installed.`}</p>;
  const chosen = usable.find((p) => p.typeId === typeId) ?? usable[0];
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select aria-label={`${noun.charAt(0).toUpperCase()}${noun.slice(1)} type`} value={chosen?.typeId ?? ''} onChange={(e) => setTypeId(e.target.value)}>
        {choices.map((p) => (
          <option key={p.typeId} value={p.typeId} disabled={leftOut.has(p.typeId)}>
            {leftOut.has(p.typeId) ? `${p.displayName}${LEFT_OUT_PICKER_SUFFIX}` : p.displayName}
          </option>
        ))}
      </select>
      <Button disabled={chosen === undefined} onClick={() => chosen !== undefined && onAdd(chosen)}>{`Add ${noun}`}</Button>
    </div>
  );
}
