import type { ReactElement } from 'react';
import { FOCUS_RING } from '../ui/focusRing.ts';
import { scrollRegion } from '../ui/scrollRegion.ts';
import { HINT } from '../ui/text.ts';

/**
 * The config of an instance whose type no plugin describes (its plugin failed to load or was
 * removed): read-only JSON, already masked. The worker refuses every settings save while such an
 * instance exists, so the line says how to get out of that. `name` is the instance's, to tell its scroll box from another's.
 */
export function UnknownConfig({ name, config }: Readonly<{ name: string; config: Record<string, unknown> }>): ReactElement {
  return (
    <div className="space-y-1">
      <p className={HINT}>
        Settings cannot be saved while it is here: remove it, or put its plugin back. Its config, read-only:
      </p>
      <pre
        {...scrollRegion(`Config of ${name}`)}
        className={`overflow-x-auto rounded-sm border border-zinc-200 p-1 font-mono text-xs dark:border-zinc-800 ${FOCUS_RING}`}
      >
        {JSON.stringify(config, null, 2)}
      </pre>
    </div>
  );
}
