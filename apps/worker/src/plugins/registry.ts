import { z } from 'zod';
import type {
  ConfigCheckContext,
  ExporterType,
  NotifierType,
  PluginDescription,
  PluginKind,
  PluginLoadError,
  PluginType,
  SourceType,
  TransformerType,
} from '@aim/core/plugins';
import type { AppSettings } from '@aim/core/settings';
import { messageOf } from '../errors.ts';

export type { PluginDescription, PluginLoadError, PluginKind } from '@aim/core/plugins';

/** The exporter, transformer, notifier and source types the worker knows, by kind and type id. */
export class PluginRegistry {
  exporters = new Map<string, ExporterType>();
  transformers = new Map<string, TransformerType>();
  notifiers = new Map<string, NotifierType>();
  sources = new Map<string, SourceType>();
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
    else if (t.pluginKind === 'source') added = addOnce(this.sources, t);
    else added = addOnce(this.notifiers, t);
    if (!added) {
      this.errors.push({ file, error: `Duplicate plugin type id "${t.typeId}"` });
      return;
    }
    this.files.set(t, file);
    if (builtin) this.builtins.add(t);
  }

  /** Whether the worker ships the type itself (a drop-in is not built in). */
  isBuiltin(t: PluginType): boolean {
    return this.builtins.has(t);
  }

  /** Types whose config schema cannot be rendered are left out and recorded in `errors` once. */
  describe(): PluginDescription[] {
    const all: PluginType[] = [
      ...this.exporters.values(),
      ...this.transformers.values(),
      ...this.notifiers.values(),
      ...this.sources.values(),
    ];
    const described: PluginDescription[] = [];
    for (const t of all) {
      const schema = this.renderSchema(t);
      if (schema === undefined) continue;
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
        ...(t.pluginKind === 'exporter' && t.hint !== undefined ? { hint: t.hint } : {}),
        ...(t.pluginKind === 'source' ? { capabilities: t.capabilities } : {}),
        ...(t.pluginKind === 'transformer' && t.groups !== undefined ? { groups: t.groups } : {}),
      });
    }
    return described;
  }

  /**
   * The input JSON schema of the type's config, or undefined for an unknown type and for a schema that cannot be rendered (that one is
   * recorded in `errors`, once). The one rendering `describe()` and the job's settings snapshot both use.
   */
  schemaOf(kind: PluginKind, typeId: string): Record<string, unknown> | undefined {
    const t = this.get(kind, typeId);
    return t === undefined ? undefined : this.renderSchema(t);
  }

  private renderSchema(t: PluginType): Record<string, unknown> | undefined {
    try {
      return z.toJSONSchema(t.config, { io: 'input' }) as Record<string, unknown>;
    } catch (err) {
      this.recordSchemaError(t, err);
      return undefined;
    }
  }

  private recordSchemaError(t: PluginType, err: unknown): void {
    const reason = messageOf(err);
    const entry = {
      file: this.files.get(t) ?? 'builtin',
      error: `Cannot describe the config schema of ${t.pluginKind} "${t.typeId}": ${reason}`,
    };
    if (!this.errors.some((e) => e.file === entry.file && e.error === entry.error)) {
      this.errors.push(entry);
    }
  }

  /**
   * Issues from the type's config schema, paths relative to the config object. A source, exporter or
   * transformer type's own `validate` hook is asked too, once the config passed its schema and when
   * the settings being saved are given, and awaited when it answers asynchronously; one
   * that throws or rejects is a problem of the config as a whole, never an error. `context` tells the hook whether the instance is
   * switched on (`ConfigCheckContext`); it reaches a hook as the third argument.
   */
  async validateInstanceConfig(
    kind: PluginKind,
    typeId: string,
    config: Record<string, unknown>,
    settings?: AppSettings,
    context?: ConfigCheckContext,
  ): Promise<Array<{ path: string; message: string }> | 'unknown_type'> {
    const t = this.get(kind, typeId);
    if (!t) return 'unknown_type';
    const result = t.config.safeParse(config);
    if (!result.success) {
      return result.error.issues.map((i) => ({
        path: i.path.map(String).join('.'),
        message: i.message,
      }));
    }
    if (t.pluginKind === 'notifier' || t.validate === undefined || settings === undefined) return [];
    try {
      return problemsOf(await t.validate(result.data, settings, context));
    } catch (err) {
      return [{ path: '', message: `Could not be checked: ${messageOf(err)}` }];
    }
  }

  get(kind: PluginKind, typeId: string): PluginType | undefined {
    if (kind === 'exporter') return this.exporters.get(typeId);
    if (kind === 'transformer') return this.transformers.get(typeId);
    if (kind === 'source') return this.sources.get(typeId);
    return this.notifiers.get(typeId);
  }
}

/** What a source's `validate` answered, as problems with string fields; anything else is one problem of the whole config. */
function problemsOf(answer: unknown): Array<{ path: string; message: string }> {
  const wellFormed = (p: unknown): p is { path: string; message: string } =>
    typeof p === 'object' && p !== null && typeof (p as { path?: unknown }).path === 'string' && typeof (p as { message?: unknown }).message === 'string';
  if (Array.isArray(answer) && answer.every(wellFormed)) return answer.map(({ path, message }) => ({ path, message }));
  return [{ path: '', message: 'Could not be checked: validate answered badly' }];
}

function addOnce<T extends PluginType>(map: Map<string, T>, t: T): boolean {
  if (map.has(t.typeId)) return false;
  map.set(t.typeId, t);
  return true;
}
