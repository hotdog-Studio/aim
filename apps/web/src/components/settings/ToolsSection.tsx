import type { ReactElement } from 'react';
import type { ToolView } from '@aim/core/events';
import type { PluginDescription } from '@aim/core/plugins';
import { TOOLS_ANCHOR, featureName, toolLine } from '../../lib/tools.ts';
import { HINT, MUTED, WARNING } from '../ui/text.ts';

export interface ToolsSectionProps {
  /** The worker's tools report (`/state` `health.tools`), as at page load; empty when the worker could not say. */
  tools: readonly ToolView[];
  /** Whether the worker has made its tools report (`health.tools_checked`); false reads "Checking…". Default true. */
  toolsChecked?: boolean;
  plugins: readonly Pick<PluginDescription, 'kind' | 'typeId' | 'displayName'>[];
}

/** The section's body: "Checking…" until the worker has made its first report, then one row per tool, or a line when it sent none. */
function toolRows(tools: readonly ToolView[], toolsChecked: boolean, plugins: ToolsSectionProps['plugins']): ReactElement {
  if (!toolsChecked) return <p className={MUTED}>Checking…</p>;
  if (tools.length === 0) return <p className={MUTED}>The worker has not reported its tools yet.</p>;
  return (
    <ul className="space-y-1">
      {tools.map((tool) => (
        <li key={tool.name} className="flex flex-wrap gap-x-2">
          <span className="font-mono">{tool.name}</span>
          <span className={tool.found || tool.unavailable === true ? MUTED : WARNING}>{toolLine(tool, (need) => featureName(plugins, need))}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * The outside programs AIM can start, each found (where) or not installed (and which features need it). Read-only, with no Save:
 * the strip's "N tools missing" links here (`#tools`). A tool that is missing turns off only the features that need it.
 */
export function ToolsSection({ tools, toolsChecked = true, plugins }: Readonly<ToolsSectionProps>): ReactElement {
  const rows = toolRows(tools, toolsChecked, plugins);
  return (
    <section id={TOOLS_ANCHOR} aria-labelledby={`${TOOLS_ANCHOR}-heading`} className="space-y-3 border-t border-zinc-200 pt-3 dark:border-zinc-800">
      <h2 id={`${TOOLS_ANCHOR}-heading`} className="font-semibold">
        Tools
      </h2>
      <p className={HINT}>
        Programs AIM starts for some features. Install one, or put it in the tools folder, and AIM finds it within a minute; this list is as the
        page loaded, so reload the page to see it here. Where a missing one can be fetched, its row says which command does it, and on Linux what to install. A missing tool
        stops only the features that need it.
      </p>
      {rows}
    </section>
  );
}
