import { stat } from 'node:fs/promises';
import path from 'node:path';
import { isRecord } from '@aim/core/util';
import type { ItemList } from '@aim/core/settings-file';
import type { AppSettings } from '@aim/core/settings';
import { outsideProblem, scriptsDir } from './exporters/script.ts';
import { ROOT_STAT_TIMEOUT_MS, boundedStat } from './fsutil.ts';
import type { StatTimer } from './fsutil.ts';
import type { PluginKind, PluginRegistry } from './plugins/registry.ts';

/** One folder or file field of the document whose local path is not on this machine. */
export interface MissingPath {
  list: ItemList;
  id: string;
  /** The field's dotted path inside the instance's config (`root`, or `paths.0.dir` for one inside a list). */
  field: string;
  /** The value as the document has it. */
  path: string;
}

const LISTS: ReadonlyArray<{ list: ItemList; kind: PluginKind }> = [
  { list: 'exporters', kind: 'exporter' },
  { list: 'transforms', kind: 'transformer' },
  { list: 'notifiers', kind: 'notifier' },
  { list: 'sources', kind: 'source' },
];

/** The segment standing for every element of a list in a path through a schema. */
const EACH = '*';
const BRANCHES = ['anyOf', 'oneOf', 'allOf'] as const;

/**
 * A value that names a place on another machine or service, which AIM cannot look for: a URL (`https://…`, `sftp://…`) and a restic
 * repository (`s3:`, `b2:`, `rest:`, `rclone:`, `sftp:`, `azure:`, `gs:`, `swift:`). Two or more characters then a colon; one letter and a
 * colon is a Windows drive (`C:\photos`), which is local.
 */
const REMOTE = /^[A-Za-z][A-Za-z0-9+.-]+:/;

/** The schema's paths (segments, `*` for each element of a list) to every string a type's schema marks `widget: 'dir'` or `'file'`. */
function markedPaths(node: unknown, at: string[] = []): string[][] {
  if (!isRecord(node)) return [];
  if (node['widget'] === 'dir' || node['widget'] === 'file') return [at];
  const props = node['properties'];
  const ofProps = isRecord(props) ? Object.entries(props).flatMap(([key, sub]) => markedPaths(sub, [...at, key])) : [];
  const ofBranches = BRANCHES.flatMap((branch) => {
    const list = node[branch];
    return Array.isArray(list) ? list.flatMap((sub) => markedPaths(sub, at)) : [];
  });
  const ofItems = node['items'] === undefined ? [] : markedPaths(node['items'], [...at, EACH]);
  return [...ofProps, ...ofBranches, ...ofItems];
}

/** The values at `segments` in `value`, each with its dotted field (a list's elements by index). */
function valuesAt(value: unknown, segments: readonly string[], field: readonly string[] = []): Array<{ field: string; value: unknown }> {
  const [seg, ...rest] = segments;
  if (seg === undefined) return [{ field: field.join('.'), value }];
  if (seg === EACH) return Array.isArray(value) ? value.flatMap((v, i) => valuesAt(v, rest, [...field, String(i)])) : [];
  return isRecord(value) && Object.hasOwn(value, seg) ? valuesAt(value[seg], rest, [...field, seg]) : [];
}

/** What the check asks the file system with, and the timer the bound runs on; a test gives both. */
export interface PathProbe {
  stat?: (file: string) => Promise<unknown>;
  timer?: StatTimer;
}

/** The errors that say there is nothing at the path: no such entry, a part that is not a folder, and a name that cannot exist here (too long, or not a name). */
const NOT_THERE = new Set(['ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'EINVAL']);

/**
 * `ask`, except that only the errors of `NOT_THERE` are a refusal. Any other error, a permission refusal among them, is not known to be a
 * missing path (AIM may simply not be let look), so it counts as there.
 */
async function statUnlessMissing(file: string, ask: (file: string) => Promise<unknown>): Promise<unknown> {
  try {
    return await ask(file);
  } catch (e) {
    if (NOT_THERE.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
    return undefined;
  }
}

/**
 * Whether something is at `file`, within the bound a share's root gets. A path that does not answer in time (a share that is down can hold a
 * stat for a minute or more) is not known to be there, so it counts as missing, and the item comes in switched off.
 */
async function exists(file: string, probe: PathProbe | undefined): Promise<boolean> {
  const ask = probe?.stat ?? stat;
  const outcome = await boundedStat(file, (f) => statUnlessMissing(f, ask), ROOT_STAT_TIMEOUT_MS, probe?.timer);
  return outcome.kind === 'answered';
}

interface Candidate extends MissingPath {
  /** Where the value is looked for: the value itself, or for a script its place in the scripts folder. */
  file: string;
}

/**
 * The script exporter's `script` is not marked in its schema (the page types its name), but it is a file: the exporter finds it in the scripts
 * folder when it runs, so that is where it is looked for. A name the type itself refuses (an absolute path, a `..`) is its save check's to report.
 */
function scriptCandidate(id: string, config: Record<string, unknown>, env: NodeJS.ProcessEnv): Candidate[] {
  const script = config['script'];
  if (typeof script !== 'string' || script.trim() === '' || outsideProblem(script.trim(), env) !== undefined) return [];
  return [{ list: 'exporters', id, field: 'script', path: script, file: path.join(scriptsDir(env), script.trim()) }];
}

function candidatesOf(app: AppSettings, plugins: PluginRegistry, env: NodeJS.ProcessEnv): Candidate[] {
  return LISTS.flatMap(({ list, kind }) =>
    app[list].flatMap((instance) => {
      const schema = plugins.schemaOf(kind, instance.type);
      if (schema === undefined) return [];
      const marked = markedPaths(schema).flatMap((segments) => valuesAt(instance.config, segments));
      const fields = marked.flatMap(({ field, value }): Candidate[] =>
        typeof value === 'string' && value.trim() !== '' && !REMOTE.test(value.trim())
          ? [{ list, id: instance.id, field, path: value, file: value.trim() }]
          : [],
      );
      const script = list === 'exporters' && instance.type === 'script' ? scriptCandidate(instance.id, instance.config, env) : [];
      return [...fields, ...script];
    }),
  );
}

/**
 * Every folder or file field of the document, by the marks in its type's schema, whose value is a local path that is not on this machine: yes or no
 * per field, nothing else about the path. A path that does not answer within the root bound counts as missing. A remote value is never reported.
 * Instances are read whether they are switched on or not.
 */
export async function missingPaths(app: AppSettings, plugins: PluginRegistry, env: NodeJS.ProcessEnv, probe?: PathProbe): Promise<MissingPath[]> {
  const candidates = candidatesOf(app, plugins, env);
  // All at once: the whole call takes at most one bound, however many paths do not answer.
  const there = await Promise.all(candidates.map((c) => exists(c.file, probe)));
  return candidates.filter((_, i) => !there[i]).map(({ list, id, field, path: value }) => ({ list, id, field, path: value }));
}
