import type { MediaFile } from '@aim/core/plugins';
import type { TransformInstance } from '@aim/core/settings';
import type { PluginRegistry } from '../plugins/registry.ts';
import { appliesTo } from '../transforms/stage.ts';
import type { PendingFile } from './state.ts';

/** The job-log line for one grouped instance: the first merged group's size, and how many more groups the same instance met. */
function warning(instance: TransformInstance, sizes: number[]): string {
  const others = sizes.length - 1;
  const noun = others === 1 ? 'group' : 'groups';
  const more = others === 0 ? '' : ` (${others} more ${noun} the same)`;
  const n = sizes[0]!;
  return `Transform "${instance.name}" (${instance.id}): retry of a merged group of ${n} — the merge is not re-made; the ${n} originals are exported${more}`;
}

/**
 * O10: a retry of a merged group's first file exports every member's original (the members are retried files of their own), and
 * no grouped transform takes the first file or its members (`runTransforms`' `originalOnly`): the merge is not made again. This
 * names, per enabled grouped instance that applies to such a first file, the group's size (the first file and the members the plan
 * holds, those missing from the card included, which fail `missing from card` as any planned file does). In a retry of a retry the
 * count is the members planned and the ones retried as files of their own, so a merge of three whose third member already landed
 * reads "group of 2". One line per instance;
 * more than one such first file adds how many more groups there were. Nothing is changed.
 */
export function retriedGroupWarnings(
  registry: PluginRegistry,
  instances: readonly TransformInstance[],
  retried: ReadonlyArray<PendingFile & { media: MediaFile }>,
): string[] {
  // `members` is 0 on a first file whose members a later retry settled: it is not regrouped either, but there is nothing to report.
  const heads = retried.filter((p) => (p.retry?.members ?? 0) > 0);
  if (heads.length === 0) return [];
  return instances.flatMap((instance) => {
    if (!instance.enabled || registry.transformers.get(instance.type)?.groups === undefined) return [];
    const sizes = heads.filter((p) => appliesTo(instance, p.media)).map((p) => p.retry!.members! + 1);
    return sizes.length === 0 ? [] : [warning(instance, sizes)];
  });
}
