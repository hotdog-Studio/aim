import type { ToolView } from '@aim/core/events';
import type { PluginDescription } from '@aim/core/plugins';

/** The id of the Settings "Tools" section: the strip's "N tools missing" links to `/settings#tools`. */
export const TOOLS_ANCHOR = 'tools';

type Need = ToolView['neededBy'][number];

/** A tool found on disk that is a `.cmd` or `.bat` shim. */
const shimmed = (tool: ToolView): boolean => tool.problem === 'cmd-shim';

/** What a missing tool that `corepack pnpm tools:fetch` fetches is told: the one command. */
const FETCH_HINT = 'run corepack pnpm tools:fetch';

/** The words for a tool the worker's system has no build of. */
const UNAVAILABLE = 'Not available on Windows';

/** The words for a tool AIM does the work of itself on the worker's system: nothing to install. */
const BUILT_IN = 'Built in on this system: AIM does not use this program';

/** How many tools an enabled feature needs and AIM cannot start (a `.cmd` shim counts; one with no build for this system does not). Tools, not features. */
export function missingCount(tools: readonly ToolView[]): number {
  return tools.filter((tool) => !tool.found && tool.unavailable !== true && tool.builtIn !== true && tool.neededBy.some((need) => need.enabled)).length;
}

/** `a`, `a and b`, `a, b and c`. */
function listed(names: readonly string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/**
 * The lines on an instance of the feature `kind`/`typeId`: what it needs that is not installed, and what it needs that is a
 * `.cmd` shim AIM cannot run. Shown whether the instance is on or off. Empty when nothing it needs is missing.
 */
export function needsNotes(tools: readonly ToolView[], kind: Need['kind'], typeId: string): string[] {
  const needed = tools.filter((tool) => !tool.found && tool.neededBy.some((need) => need.kind === kind && need.typeId === typeId));
  const notes: string[] = [];
  const absentTools = needed.filter((tool) => !shimmed(tool) && tool.unavailable !== true && tool.builtIn !== true);
  const absent = absentTools.map((tool) => tool.name);
  const how = absentTools.some((tool) => tool.fetchable === true) ? ` (${FETCH_HINT})` : '';
  if (absent.length > 0) notes.push(`Needs ${listed(absent)}, which ${absent.length === 1 ? 'is' : 'are'} not installed${how}`);
  for (const tool of needed.filter((t) => shimmed(t))) notes.push(`Needs ${tool.name}, which is a .cmd shim AIM cannot run`);
  if (needed.some((tool) => tool.unavailable === true)) notes.push(UNAVAILABLE);
  return notes;
}

const CORE_NAMES: Readonly<Record<string, string>> = { thumbnails: 'Thumbnails' };
const PLUGIN_KIND = { transform: 'transformer', exporter: 'exporter', source: 'source' } as const;

/** What a feature is called: its plugin's display name, the type id for one no plugin describes, a name for a part of AIM itself. */
export function featureName(plugins: readonly Pick<PluginDescription, 'kind' | 'typeId' | 'displayName'>[], need: Pick<Need, 'kind' | 'typeId'>): string {
  const { kind, typeId } = need;
  if (kind === 'core') return CORE_NAMES[typeId] ?? typeId;
  return plugins.find((p) => p.kind === PLUGIN_KIND[kind] && p.typeId === typeId)?.displayName ?? typeId;
}

/** The features that need a tool: the enabled ones first, then the ones that are off (marked), as `nameOf` words them. */
function neededByText(tool: ToolView, nameOf: (need: Need) => string): string {
  const on = tool.neededBy.filter((need) => need.enabled).map((need) => nameOf(need));
  const off = tool.neededBy.filter((need) => !need.enabled).map((need) => `${nameOf(need)} (off)`);
  return [...on, ...off].join(', ');
}

/** A row of the Tools section: where a found tool is, or that it is not installed (or a shim) and which features need it. */
export function toolLine(tool: ToolView, nameOf: (need: Need) => string): string {
  if (tool.builtIn === true) {
    const features = neededByText(tool, nameOf);
    return features === '' ? BUILT_IN : `${BUILT_IN} (${features})`;
  }
  if (tool.found && tool.bundled === true) return `Included with AIM at ${tool.path ?? ''}`;
  if (tool.found) return tool.runs === undefined ? `Found at ${tool.path ?? ''}` : `Found at ${tool.path ?? ''}, started through ${tool.runs}`;
  const by = neededByText(tool, nameOf);
  if (tool.unavailable === true) return by === '' ? UNAVAILABLE : `${UNAVAILABLE} — needed by ${by}`;
  return shimmed(tool) ? shimLine(tool, by) : notInstalledLine(tool, by);
}

/** A `.cmd` shim AIM cannot run, and what needs the program. */
function shimLine(tool: ToolView, by: string): string {
  const why = `${tool.name} was found at ${tool.path ?? ''}, but it is a .cmd shim AIM cannot run. Install the program itself or put its .exe in the tools folder.`;
  return by === '' ? why : `${why} Needed by ${by}`;
}

/** A tool that is nowhere, what needs it, and (when `tools:fetch` fetches it here) the command that gets it. */
function notInstalledLine(tool: ToolView, by: string): string {
  const how = tool.fetchable === true ? '. Run corepack pnpm tools:fetch to get it' : '';
  return (by === '' ? 'Not installed' : `Not installed — needed by ${by}`) + how;
}
