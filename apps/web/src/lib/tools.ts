import type { ToolView } from '@aim/core/events';
import type { PluginDescription } from '@aim/core/plugins';

/** The id of the Settings "Tools" section: the strip's "N tools missing" links to `/settings#tools`. */
export const TOOLS_ANCHOR = 'tools';

type Need = ToolView['neededBy'][number];

/** A tool found on disk that is a `.cmd` or `.bat` shim. */
const shimmed = (tool: ToolView): boolean => tool.problem === 'cmd-shim';

/** What a missing tool that `corepack pnpm tools:fetch` fetches is told: the one command. */
const FETCH_HINT = 'run corepack pnpm tools:fetch';

/** What the worker says a person installs for the tools in `tools` (Linux), as the sentence that ends a note: ". To install: a; b", each distinct text once in the report's order; empty when no tool has one. */
function installSentence(tools: readonly ToolView[]): string {
  const texts = [...new Set(tools.map((tool) => tool.install).filter((text): text is string => text !== undefined && text !== ''))];
  return texts.length === 0 ? '' : `. To install: ${texts.join('; ')}`;
}

/** A bundled tool (`shipped`) that is missing from an installed app: it came with AIM, so the remedy is to install AIM again (a program put in the tools folder is found too). */
const SHIPPED_MISSING = 'missing from this AIM install';
const SHIPPED_REMEDY = 'install AIM again, or put the program in the tools folder';

/** The Windows helper: built with AIM and found by its own path, never installed by the user, so a missing one is worded apart. */
const HELPER = 'aim-helper';
const HELPER_MISSING = 'missing from this AIM build';

/**
 * The words for a tool the worker's system has no build of. They name Windows because the worker sets `unavailable` only for a Windows
 * worker today (`tool-needs.ts`, `platform === 'win32'`); a system the worker marks `unavailable` for another reason would need
 * the worker to send the words, or these to say which system, before it is shown.
 */
const UNAVAILABLE = 'Not available on Windows';

/**
 * A tool the person left out when AIM was installed (the Windows installer's choice, `left_out`): unavailable by that choice, so never missing, and worded as left out.
 * The sentences name the installer because that is the only way to add it.
 */
const LEFT_OUT = 'Left out when AIM was installed';
const ADD_IT_AGAIN = "To add it, run AIM's installer again and tick it.";
const ADD_THEM_AGAIN = "To add them, run AIM's installer again and tick them.";

/** What an Add list says after a plugin type's name when a tool it needs was left out at install. */
export const LEFT_OUT_PICKER_SUFFIX = ' — left out when AIM was installed';

const leftOutTool = (tool: ToolView): boolean => tool.left_out === true;

/** The item of the installer's components page a left-out tool is part of (the worker sends it; an older worker's report has none: the tool's own name). */
const itemOf = (tool: ToolView): string => tool.left_out_item ?? tool.name;

/** How many tools an enabled feature needs and AIM cannot start (a `.cmd` shim counts; one with no build for this system does not). Tools, not features. */
export function missingCount(tools: readonly ToolView[]): number {
  return tools.filter((tool) => !tool.found && tool.unavailable !== true && !leftOutTool(tool) && tool.neededBy.some((need) => need.enabled)).length;
}

/** `a`, `a and b`, `a, b and c`. */
function listed(names: readonly string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/**
 * The lines on an instance of the feature `kind`/`typeId`: what it needs that is not installed, and what it needs that is a
 * `.cmd` shim AIM cannot run. Shown whether the instance is on or off. Empty when nothing it needs is missing. While the
 * feature is on (one of its needs is `enabled`), a need that is not is a condition that does not hold (Restic needs rclone
 * only for an `rclone:` repository) and is left out; while it is off every need is named, as the instance may be switched on.
 * One rule for every instance of the type: the report's `enabled` is per type (any instance), so while one instance is on and
 * saved, another of the same type that is off or not yet saved (an `rclone:` repository, say) is not told of the need its own
 * condition adds, until the report says an instance that holds the condition is on.
 */
export function needsNotes(tools: readonly ToolView[], kind: Need['kind'], typeId: string): string[] {
  const needsOf = (tool: ToolView): Need[] => tool.neededBy.filter((need) => need.kind === kind && need.typeId === typeId);
  const on = tools.some((tool) => needsOf(tool).some((need) => need.enabled));
  const needed = tools.filter((tool) => !tool.found && needsOf(tool).some((need) => need.enabled || !on));
  const notes: string[] = [];
  const usable = needed.filter((tool) => !shimmed(tool) && tool.unavailable !== true && tool.name !== HELPER && !leftOutTool(tool));
  const left = needed.filter((tool) => leftOutTool(tool) && !shimmed(tool) && tool.unavailable !== true);
  const shipped = usable.filter((tool) => tool.shipped === true);
  const absentTools = usable.filter((tool) => tool.shipped !== true);
  const absent = absentTools.map((tool) => tool.name);
  const how = (absentTools.some((tool) => tool.fetchable === true) ? ` (${FETCH_HINT})` : '') + installSentence(absentTools);
  if (absent.length > 0) notes.push(`Needs ${listed(absent)}, which ${absent.length === 1 ? 'is' : 'are'} not installed${how}`);
  for (const tool of shipped) notes.push(`Needs ${tool.name}, which is ${SHIPPED_MISSING} (it came with AIM: ${SHIPPED_REMEDY})${installSentence([tool])}`);
  if (left.length > 0) notes.push(leftOutNote([...new Set(left.map((tool) => itemOf(tool)))]));
  if (needed.some((tool) => tool.name === HELPER && !shimmed(tool) && tool.unavailable !== true)) notes.push(`Needs ${HELPER}, which is ${HELPER_MISSING}`);
  for (const tool of needed.filter((t) => shimmed(t))) notes.push(`Needs ${tool.name}, which is a .cmd shim AIM cannot run`);
  if (needed.some((tool) => tool.unavailable === true)) notes.push(UNAVAILABLE);
  return notes;
}

/** The note under an instance whose tools were left out at install: the installer's items, one sentence, singular or plural. */
function leftOutNote(items: readonly string[]): string {
  return items.length === 1
    ? `Needs ${items[0]}, which was left out when AIM was installed. ${ADD_IT_AGAIN}`
    : `Needs ${listed(items)}, which were left out when AIM was installed. ${ADD_THEM_AGAIN}`;
}

const CORE_NAMES: Readonly<Record<string, string>> = { thumbnails: 'Thumbnails', exiftool: 'ExifTool' };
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

/** " — needed by <by>", or nothing when no feature needs the tool. */
const neededByPart = (by: string): string => (by === '' ? '' : ` — needed by ${by}`);

/** A row of the Tools section: where a found tool is, or that it is not installed (or a shim) and which features need it. */
export function toolLine(tool: ToolView, nameOf: (need: Need) => string): string {
  if (tool.found && tool.bundled === true) return `Included with AIM at ${tool.path ?? ''}`;
  if (tool.found) return tool.runs === undefined ? `Found at ${tool.path ?? ''}` : `Found at ${tool.path ?? ''}, started through ${tool.runs}`;
  const by = neededByText(tool, nameOf);
  if (tool.unavailable === true) return by === '' ? UNAVAILABLE : `${UNAVAILABLE} — needed by ${by}`;
  if (leftOutTool(tool)) return `${LEFT_OUT}${neededByPart(by)}. To add it, run AIM's installer again and tick ${itemOf(tool)}.`;
  return shimmed(tool) ? shimLine(tool, by) : notInstalledLine(tool, by);
}

/** A `.cmd` shim AIM cannot run, and what needs the program. */
function shimLine(tool: ToolView, by: string): string {
  const why = `${tool.name} was found at ${tool.path ?? ''}, but it is a .cmd shim AIM cannot run. Install the program itself or put its .exe in the tools folder.`;
  return by === '' ? why : `${why} Needed by ${by}`;
}

/** The sentences that end a not-installed row: the fetch command, then ". To install: <text>"; empty when there is neither. */
function howToGet(fetched: string | undefined, install: string | undefined): string {
  return (fetched === undefined ? '' : `. ${fetched}`) + (install === undefined ? '' : `. To install: ${install}`);
}

/** A tool that is nowhere, what needs it, and (when `tools:fetch` fetches it here) the command that gets it. */
function notInstalledLine(tool: ToolView, by: string): string {
  if (tool.name === HELPER) {
    const why = `Missing from this AIM build: the helper is built with AIM, not installed separately; build AIM again, or point AIM_HELPER_PATH at aim-helper.exe`;
    return by === '' ? why : `${why} — needed by ${by}`;
  }
  if (tool.shipped === true) {
    const why = `Missing from this AIM install: it came with AIM, so ${SHIPPED_REMEDY}`;
    return (by === '' ? why : `${why} — needed by ${by}`) + howToGet(undefined, tool.install === '' ? undefined : tool.install);
  }
  const install = tool.install === undefined || tool.install === '' ? undefined : tool.install;
  const fetched = tool.fetchable === true ? 'Run corepack pnpm tools:fetch to get it' : undefined;
  // Both: the fetch first (it is what a checkout has), then the system's own way; one: its own sentence.
  const how = howToGet(fetched, install);
  return (by === '' ? 'Not installed' : `Not installed — needed by ${by}`) + how;
}

/**
 * The plugin types of `kind` that need a tool left out at install, for the Add lists: those are listed disabled. A need that holds only for some instances
 * (restic's rclone, for an `rclone:` repository) does not count: the type still works for the others.
 */
export function leftOutTypes(tools: readonly ToolView[], kind: PluginDescription['kind']): ReadonlySet<string> {
  const needKind = Object.entries(PLUGIN_KIND).find(([, pluginKind]) => pluginKind === kind)?.[0];
  const types = tools.filter((tool) => leftOutTool(tool)).flatMap((tool) => tool.neededBy.filter((need) => need.kind === needKind && need.conditional !== true).map((need) => need.typeId));
  return new Set(types);
}
