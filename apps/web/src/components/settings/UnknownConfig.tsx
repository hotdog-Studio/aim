import type { ReactElement } from 'react';

/**
 * The config of an instance whose type no plugin describes (its plugin failed to load or was
 * removed): read-only JSON, already masked. The worker refuses every settings save while such an
 * instance exists, so the line says how to get out of that.
 */
export function UnknownConfig({ config }: Readonly<{ config: Record<string, unknown> }>): ReactElement {
  return (
    <div className="space-y-1">
      <p className="text-xs text-zinc-500">
        Settings cannot be saved while it is here: remove it, or put its plugin back. Its config, read-only:
      </p>
      <pre className="overflow-x-auto rounded-sm border border-zinc-200 p-1 font-mono text-xs dark:border-zinc-800">
        {JSON.stringify(config, null, 2)}
      </pre>
    </div>
  );
}
