import { z } from 'zod';
import type { ExporterType, NotifierType, PluginType, TransformerType } from '@aim/core/plugins';

export type PluginKind = 'exporter' | 'transformer' | 'notifier';

export interface PluginLoadError {
  file: string;
  error: string;
}

export interface PluginDescription {
  kind: PluginKind;
  typeId: string;
  displayName: string;
  schema: Record<string, unknown>;
  producesLocalCopy: boolean;
  supportsTest: boolean;
  builtin: boolean;
}

/** The exporter, transformer and notifier types the worker knows, by kind and type id. */
export class PluginRegistry {
  exporters = new Map<string, ExporterType>();
  transformers = new Map<string, TransformerType>();
  notifiers = new Map<string, NotifierType>();
  errors: PluginLoadError[] = [];
  private readonly builtins = new Set<PluginType>();
  private readonly files = new Map<PluginType, string>();

  /**
   * A second type with the same id for the same kind is recorded as an error; the first wins.
   * `file` is the drop-in path when loaded from disk.
   */
  register(t: PluginType, builtin = false, file = 'builtin'): void {
    let added: boolean;
    if (t.pluginKind === 'exporter') added = addOnce(this.exporters, t);
    else if (t.pluginKind === 'transformer') added = addOnce(this.transformers, t);
    else added = addOnce(this.notifiers, t);
    if (!added) {
      this.errors.push({ file, error: `Duplicate plugin type id "${t.typeId}"` });
      return;
    }
    this.files.set(t, file);
    if (builtin) this.builtins.add(t);
  }

  /** Types whose config schema cannot be rendered are left out and recorded in `errors` once. */
  describe(): PluginDescription[] {
    const all: PluginType[] = [
      ...this.exporters.values(),
      ...this.transformers.values(),
      ...this.notifiers.values(),
    ];
    const described: PluginDescription[] = [];
    for (const t of all) {
      let schema: Record<string, unknown>;
      try {
        schema = z.toJSONSchema(t.config, { io: 'input' }) as Record<string, unknown>;
      } catch (err) {
        this.recordSchemaError(t, err);
        continue;
      }
      described.push({
        kind: t.pluginKind,
        typeId: t.typeId,
        displayName: t.displayName,
        schema,
        producesLocalCopy: t.pluginKind === 'exporter' && t.producesLocalCopy === true,
        // Notifier.test() is mandatory; exporters opt in.
        supportsTest:
          t.pluginKind === 'notifier' || (t.pluginKind === 'exporter' && t.supportsTest === true),
        builtin: this.builtins.has(t),
      });
    }
    return described;
  }

  private recordSchemaError(t: PluginType, err: unknown): void {
    const reason = errorMessage(err);
    const entry = {
      file: this.files.get(t) ?? 'builtin',
      error: `Cannot describe the config schema of ${t.pluginKind} "${t.typeId}": ${reason}`,
    };
    if (!this.errors.some((e) => e.file === entry.file && e.error === entry.error)) {
      this.errors.push(entry);
    }
  }

  /** Issues from the type's config schema, paths relative to the config object. */
  validateInstanceConfig(
    kind: PluginKind,
    typeId: string,
    config: Record<string, unknown>,
  ): Array<{ path: string; message: string }> | 'unknown_type' {
    const t = this.get(kind, typeId);
    if (!t) return 'unknown_type';
    const result = t.config.safeParse(config);
    if (result.success) return [];
    return result.error.issues.map((i) => ({
      path: i.path.map(String).join('.'),
      message: i.message,
    }));
  }

  get(kind: PluginKind, typeId: string): PluginType | undefined {
    if (kind === 'exporter') return this.exporters.get(typeId);
    if (kind === 'transformer') return this.transformers.get(typeId);
    return this.notifiers.get(typeId);
  }
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === 'string' ? err : 'Unknown error';
}

function addOnce<T extends PluginType>(map: Map<string, T>, t: T): boolean {
  if (map.has(t.typeId)) return false;
  map.set(t.typeId, t);
  return true;
}
