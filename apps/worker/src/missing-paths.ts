import { stat } from 'node:fs/promises';
import path from 'node:path';
import { fileFieldValues, isNetworkPath } from '@aim/core/settings-file';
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

/**
 * A value that names a place on another machine or service, which AIM cannot look for: a URL (`https://…`, `sftp://…`) and a restic
 * repository (`s3:`, `b2:`, `rest:`, `rclone:`, `sftp:`, `azure:`, `gs:`, `swift:`). Two or more characters then a colon; one letter and a
 * colon is a Windows drive (`C:\photos`), which is local.
 */
const REMOTE = /^[A-Za-z][A-Za-z0-9+.-]+:/;

/** What the check asks the file system with, and the timer the bound runs on; a test gives both. */
export interface PathProbe {
  stat?: (file: string) => Promise<unknown>;
  timer?: StatTimer;
  /** The paths whose stat has not settled yet; default one for the process. A path in it is not asked again: it counts as missing. */
  open?: Set<string>;
}

/** The paths that are being looked up right now, across calls: a stat of a share that is down holds a file-system thread until it answers, long after its bound passed. */
const openStats = new Set<string>();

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
 * stat for a minute or more) is not known to be there, so it counts as missing, and the item comes in switched off. The bound frees the
 * caller, not the thread: a path whose earlier stat is still open is not asked again (a second one would hold another thread) and counts as
 * missing at once.
 */
async function exists(file: string, probe: PathProbe | undefined): Promise<boolean> {
  const open = probe?.open ?? openStats;
  if (open.has(file)) return false;
  const ask = probe?.stat ?? stat;
  const tracked = (f: string): Promise<unknown> => {
    open.add(f);
    const asked = statUnlessMissing(f, ask);
    const settled = (): void => {
      open.delete(f);
    };
    asked.then(settled, settled);
    return asked;
  };
  const outcome = await boundedStat(file, tracked, ROOT_STAT_TIMEOUT_MS, probe?.timer);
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

/** The items `only` names as `<list>:<id>`; all of them when it is not given. */
const wanted = (only: ReadonlySet<string> | undefined, list: ItemList, id: string): boolean => only === undefined || only.has(`${list}:${id}`);

function candidatesOf(app: AppSettings, plugins: PluginRegistry, env: NodeJS.ProcessEnv, only: ReadonlySet<string> | undefined): Candidate[] {
  return LISTS.flatMap(({ list, kind }) =>
    app[list]
      .filter((instance) => wanted(only, list, instance.id))
      .flatMap((instance) => {
        const schema = plugins.schemaOf(kind, instance.type);
        if (schema === undefined) return [];
        const fields = fileFieldValues(instance.config, schema).flatMap(({ field, value }): Candidate[] =>
          typeof value === 'string' && lookedUp(value.trim())
            ? [{ list, id: instance.id, field, path: value, file: value.trim() }]
            : [],
        );
        const script = list === 'exporters' && instance.type === 'script' ? scriptCandidate(instance.id, instance.config, env) : [];
        return [...fields, ...script];
      }),
  );
}

/** A value that is a local path worth looking up: not empty, not another machine's or service's (a URL, a restic repository), and not a network folder, which is never looked up. */
const lookedUp = (value: string): boolean => value !== '' && !REMOTE.test(value) && !isNetworkPath(value);

/**
 * Every folder or file field of the document, by the marks in its type's schema, whose value is a local path that is not on this machine: yes or no
 * per field, nothing else about the path. A path that does not answer within the root bound counts as missing. A remote value and a network
 * folder (`\\\\server\\share`, `//server/share`) are never looked up and never reported. With `only` (`<list>:<id>` of the items to look at) the other
 * items are left alone, this machine's own among them. Each distinct path is asked once, whatever number of fields name it. Instances are read
 * whether they are switched on or not.
 */
export async function missingPaths(app: AppSettings, plugins: PluginRegistry, env: NodeJS.ProcessEnv, probe?: PathProbe, only?: ReadonlySet<string>): Promise<MissingPath[]> {
  const candidates = candidatesOf(app, plugins, env, only);
  // All at once: the whole call takes at most one bound, however many paths do not answer.
  const paths = [...new Set(candidates.map((c) => c.file))];
  const answers = await Promise.all(paths.map((file) => exists(file, probe)));
  const there = new Map(paths.map((file, i) => [file, answers[i]]));
  return candidates.filter((c) => !there.get(c.file)).map(({ list, id, field, path: value }) => ({ list, id, field, path: value }));
}
