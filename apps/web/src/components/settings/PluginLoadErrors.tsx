import type { ReactElement } from 'react';
import type { PluginLoadError } from '@aim/core/plugins';
import { ERROR } from '../ui/text.ts';

/**
 * The plugin files that failed to load (`GET /plugins` `errors`), whatever kind of plugin each
 * was: a file is not tied to a kind until it loads. Nothing when every file loaded.
 */
export function PluginLoadErrors({ errors }: Readonly<{ errors: readonly PluginLoadError[] }>): ReactElement | null {
  if (errors.length === 0) return null;
  return (
    <div className="space-y-1 rounded-sm border border-red-700/40 p-2 dark:border-red-400/40">
      <p className={ERROR}>Plugins that failed to load</p>
      <ul className="text-xs">
        {errors.map((e) => (
          <li key={`${e.file}\n${e.error}`}>
            <span className="font-mono">{e.file}</span>: {e.error}
          </li>
        ))}
      </ul>
    </div>
  );
}
