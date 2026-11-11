import { keepsCardTree } from '@aim/core/layout';
import type { MediaKind } from '@aim/core/media';
import { takesOf } from '@aim/core/plugins';
import type { ExporterType } from '@aim/core/plugins';
import type { ExporterInstance } from '@aim/core/settings';
import type { PluginRegistry } from '../plugins/registry.ts';
import type { ScannedFile } from '../scan.ts';

/** An instance's boolean option as its exporter type parses the config: undefined when the type has no such option. */
export function exporterFlag(instance: ExporterInstance, plugins: PluginRegistry, key: string): boolean | undefined {
  const parsed = plugins.exporters.get(instance.type)?.config.safeParse(instance.config);
  const flag = parsed?.success === true ? (parsed.data as Record<string, unknown>)[key] : undefined;
  return typeof flag === 'boolean' ? flag : undefined;
}

/** Whether the instance's layout keeps the card's own tree (`{card_path}` in its folder template): a card-mirror layout. */
function keepsTree(instance: ExporterInstance, plugins: PluginRegistry): boolean {
  const parsed = plugins.exporters.get(instance.type)?.config.safeParse(instance.config);
  const template = parsed?.success === true ? (parsed.data as Record<string, unknown>).folder_template : undefined;
  return typeof template === 'string' && keepsCardTree({ folder_template: template });
}

/**
 * The ids of the `instances` that copy every file of a camera folder (`copy_all_files`, the Folder exporter's option) under
 * a layout that holds `{card_path}`: the only ones that receive a card's support files (R482), whatever kinds they take.
 * Under any other layout the files would have no place of their own, so they are not copied (owner decision 2, 2026-11-08).
 */
export const instancesCopyingAll = (instances: readonly ExporterInstance[], plugins: PluginRegistry): string[] =>
  instances.filter((i) => exporterFlag(i, plugins, 'copy_all_files') === true && keepsTree(i, plugins)).map((i) => i.id);

/** The instances that have `copy_all_files` on without a layout that keeps the card's tree: their support files are left alone. */
export const instancesLeavingSupport = (instances: readonly ExporterInstance[], plugins: PluginRegistry): ExporterInstance[] =>
  instances.filter((i) => exporterFlag(i, plugins, 'copy_all_files') === true && !keepsTree(i, plugins));

/**
 * The ids of the `instances` whose exporter type takes `kind` (R474), in their order. An instance whose type is
 * unknown takes the default kinds, so it still fails as it did, with its own message, for a photo.
 */
export function instancesTaking(instances: readonly ExporterInstance[], plugins: PluginRegistry, kind: MediaKind): string[] {
  return instances.filter((i) => instanceTakes(i, plugins).includes(kind)).map((i) => i.id);
}

const MEDIA_KINDS: readonly MediaKind[] = ['photo', 'video', 'audio'];

/**
 * The kinds of `instance` that no other of the job's `instances` takes (R704): the files for which it is the only destination, so
 * no other exporter can fail for them and leave a Retry needing the original. An instance of an unknown type takes the default
 * kinds, as `instancesTaking` counts it.
 */
export function soleTakerKinds(instance: ExporterInstance, instances: readonly ExporterInstance[], plugins: PluginRegistry): MediaKind[] {
  return MEDIA_KINDS.filter((kind) => {
    const takers = instancesTaking(instances, plugins, kind);
    return takers.length === 1 && takers[0] === instance.id;
  });
}

/** The kinds worked out for an instance object, with the type they were worked out for: the scan asks once for every file of a card. */
const KINDS_OF = new WeakMap<ExporterInstance, { type: ExporterType | undefined; kinds: readonly MediaKind[] }>();

/**
 * The kinds one instance receives: its type's `takes`, given the instance's config as the type parses it (R597). The config is
 * parsed only for a `takes` that is a function, and once per instance object (settings are replaced, not edited, so a changed
 * config is a new object). An instance whose config does not parse gets no config to answer from, so it takes the default kinds and
 * fails with its own message.
 */
function instanceTakes(instance: ExporterInstance, plugins: PluginRegistry): readonly MediaKind[] {
  const type = plugins.exporters.get(instance.type);
  if (typeof type?.takes !== 'function') return takesOf(type);
  const known = KINDS_OF.get(instance);
  if (known?.type === type) return known.kinds;
  const parsed = type.config.safeParse(instance.config);
  const kinds = takesOf(type, parsed.success ? parsed.data : undefined);
  KINDS_OF.set(instance, { type, kinds });
  return kinds;
}

/**
 * The scan's pending files with a kind no instance they run for takes become `skipped` / `not_taken`: listed and
 * counted, never a failure, and (not being imported anywhere) out of the dedupe index. A known file re-run for some
 * instances (`only`) counts the instances it runs for, so one no new instance takes is `not_taken` too.
 */
export function skipUntaken(scanned: ScannedFile[], instances: readonly ExporterInstance[], plugins: PluginRegistry): ScannedFile[] {
  return scanned.map((s) => {
    if (s.classification.status !== 'pending') return s;
    const { only } = s.classification;
    const runs = instancesTaking(instances, plugins, s.kind).filter((id) => only?.includes(id) ?? true);
    return runs.length > 0 ? s : { ...s, classification: { status: 'skipped', reason: 'not_taken' } };
  });
}
