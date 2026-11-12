import { readdir, stat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { NotifyEvent } from '@aim/core/notifications';
import { isExporterType, isNotifierType, isSourceType, isTransformerType } from '@aim/core/plugins';
import type { PluginType, TransformerType } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';
import { BUILTIN_EXPORTERS } from '../exporters/index.ts';
import { BUILTIN_NOTIFIERS } from '../notifiers/index.ts';
import { builtinSourceTypes } from '../sources/index.ts';
import type { BuiltinSourceContext } from '../sources/index.ts';
import { BUILTIN_TRANSFORMERS } from '../transforms/index.ts';
import { PluginRegistry } from './registry.ts';

function isPluginType(x: unknown): x is PluginType {
  return isExporterType(x) || isTransformerType(x) || isNotifierType(x) || isSourceType(x);
}

async function dropInFiles(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && e.name.endsWith('.mjs'))
      .map((e) => join(dir, e.name))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    // A missing or unreadable directory just means no drop-ins.
    return [];
  }
}

type Loaded = { file: string; plugin: PluginType } | { file: string; error: string };

async function importDropIn(file: string): Promise<Loaded> {
  try {
    const mod = (await import(pathToFileURL(file).href)) as { default?: unknown };
    if (isPluginType(mod.default)) return { file, plugin: mod.default };
    return { file, error: 'Default export is not a valid exporter, transformer, notifier or source type' };
  } catch (err) {
    return { file, error: messageOf(err) };
  }
}

/**
 * Lets the drop-ins in `dir` import the worker's own packages (`import 'zod'`, R152): ESM resolution
 * walks up from the plugin file, and nothing above `/config/plugins` has a node_modules, so this
 * links `<dir>/node_modules` to `modulesDir` (a junction on Windows). Only when `dir` exists and has
 * no node_modules entry yet; a link that cannot be made is a warning, never a failed start.
 */
export async function linkPluginModules(dir: string, modulesDir: string, warn: (line: string) => void): Promise<void> {
  try {
    if (!(await stat(dir)).isDirectory()) return;
  } catch {
    return; // no plugins directory, no drop-ins
  }
  const link = join(dir, 'node_modules');
  try {
    await symlink(modulesDir, link, 'junction');
  } catch (e) {
    // Our link from an earlier start, or the operator's own node_modules: either way, left alone.
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') warn(`Could not link ${link} to ${modulesDir}: ${messageOf(e)}`);
  }
}

/** Import every `*.mjs` in `dir`; each failure is recorded in `reg.errors` and never thrown. */
export async function loadDropIns(dir: string, reg: PluginRegistry): Promise<void> {
  const loaded = await Promise.all((await dropInFiles(dir)).map((file) => importDropIn(file)));
  // Registered in file-name order so a duplicate id resolves the same way every start.
  for (const item of loaded) {
    if ('plugin' in item) reg.register(item.plugin, false, item.file);
    else reg.errors.push(item);
  }
}

/** One `system.error` per recorded load error, so a plugin that failed to load reaches the notifiers. */
export function reportLoadErrors(reg: PluginRegistry, notify: (ev: NotifyEvent) => void, now = new Date()): void {
  const at = now.toISOString();
  for (const e of reg.errors) notify({ name: 'system.error', at, message: `Plugin ${e.file}: ${e.error}` });
}

/**
 * The built-in types; `sources` tells the source types about the worker (mount root, gphoto2, the drop folder's settings).
 * `transformers` is `BUILTIN_TRANSFORMERS`; a test passes its own.
 */
export function builtinRegistry(sources: BuiltinSourceContext = {}, transformers: readonly TransformerType[] = BUILTIN_TRANSFORMERS): PluginRegistry {
  const reg = new PluginRegistry();
  for (const t of BUILTIN_EXPORTERS) reg.register(t, true);
  for (const t of transformers) reg.register(t, true);
  for (const t of BUILTIN_NOTIFIERS) reg.register(t, true);
  for (const t of builtinSourceTypes(sources)) reg.register(t, true);
  return reg;
}
