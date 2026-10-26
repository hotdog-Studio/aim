import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isExporterType, isNotifierType, isTransformerType } from '@aim/core/plugins';
import type { PluginType } from '@aim/core/plugins';
import { BUILTIN_EXPORTERS } from '../exporters/index.ts';
import { BUILTIN_NOTIFIERS } from '../notifiers/index.ts';
import { PluginRegistry, errorMessage } from './registry.ts';

function isPluginType(x: unknown): x is PluginType {
  return isExporterType(x) || isTransformerType(x) || isNotifierType(x);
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
    return { file, error: 'Default export is not a valid exporter, transformer or notifier type' };
  } catch (err) {
    return { file, error: errorMessage(err) };
  }
}

/** Import every `*.mjs` in `dir`; each failure is recorded in `reg.errors` and never thrown. */
export async function loadDropIns(dir: string, reg: PluginRegistry): Promise<void> {
  const loaded = await Promise.all((await dropInFiles(dir)).map(importDropIn));
  // Registered in file-name order so a duplicate id resolves the same way every start.
  for (const item of loaded) {
    if ('plugin' in item) reg.register(item.plugin, false, item.file);
    else reg.errors.push(item);
  }
}

export function builtinRegistry(): PluginRegistry {
  const reg = new PluginRegistry();
  for (const t of BUILTIN_EXPORTERS) reg.register(t, true);
  for (const t of BUILTIN_NOTIFIERS) reg.register(t, true);
  return reg;
}
