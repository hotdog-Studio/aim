import { useState } from 'react';
import type { ReactElement } from 'react';
import type { PluginDescription, PluginKind } from '@aim/core/plugins';
import { Button } from '../ui/Button.tsx';
import { HINT } from '../ui/text.ts';

const NOUN: Record<PluginKind, string> = { exporter: 'exporter', transformer: 'transform', notifier: 'notifier', source: 'source' };

/**
 * "Add exporter" (or transform, notifier): a select of the plugin types of `kind` by display
 * name, and Add, which hands the chosen type to `onAdd` for the list to build its new instance.
 */
export function AddInstance({
  kind,
  plugins,
  onAdd,
}: Readonly<{ kind: PluginKind; plugins: readonly PluginDescription[]; onAdd(plugin: PluginDescription): void }>): ReactElement {
  const choices = plugins.filter((p) => p.kind === kind);
  const [typeId, setTypeId] = useState(choices[0]?.typeId ?? '');
  const noun = NOUN[kind];
  if (choices.length === 0) return <p className={HINT}>{`No ${noun} types are installed.`}</p>;
  const chosen = choices.find((p) => p.typeId === typeId) ?? choices[0]!;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select aria-label={`${noun.charAt(0).toUpperCase()}${noun.slice(1)} type`} value={chosen.typeId} onChange={(e) => setTypeId(e.target.value)}>
        {choices.map((p) => (
          <option key={p.typeId} value={p.typeId}>
            {p.displayName}
          </option>
        ))}
      </select>
      <Button onClick={() => onAdd(chosen)}>{`Add ${noun}`}</Button>
    </div>
  );
}
