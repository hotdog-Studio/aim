import { resolveGroup } from '@aim/core/plugins';
import type { MediaFile } from '@aim/core/plugins';
import type { TransformInstance } from '@aim/core/settings';
import type { PluginRegistry } from '../plugins/registry.ts';
import { formGroups } from '../transforms/groups.ts';
import { appliesTo } from '../transforms/stage.ts';
import type { PendingFile } from './state.ts';

/** A retried group's first file whose group has fewer members than the merge it replaced had (R581). */
interface ShrunkGroup {
  /** The members the retry hands the instance together. */
  actual: number;
  /** The members the original job merged (the first file included). */
  expected: number;
}

/** The job-log line for one such instance: the first group's counts, and how many more groups the same instance met. */
function warning(instance: TransformInstance, shrunk: ShrunkGroup[]): string {
  const { actual, expected } = shrunk[0]!;
  const outcome = actual === 1 ? 'the merge is not re-made; the original is exported' : 'the merge is re-made over the members present';
  const others = shrunk.length - 1;
  const noun = others === 1 ? 'group' : 'groups';
  const more = others === 0 ? '' : ` (${others} more ${noun} the same)`;
  return `Transform "${instance.name}" (${instance.id}): retry over ${actual} of ${expected} members — ${outcome}${more}`;
}

/**
 * R581: a retry hands a grouped transform only the rows it retries, and a merge's members were settled `skipped` / `merged`
 * and are not among them, so the first file comes alone (no group forms, the transform is not called) or with fewer
 * neighbours than before. The original job's merged file never reaches the failed destination, though the members' rows
 * keep naming it. This forms the groups the stage will form over the retried files and names, per enabled grouped instance,
 * the retried first files whose group is smaller than the merge they carried (`PendingFile.retry.merged`). One line per
 * instance. Nothing is changed: re-forming the group from the merged members is the owner's to decide.
 */
export function shrunkGroupWarnings(
  registry: PluginRegistry,
  instances: readonly TransformInstance[],
  retried: ReadonlyArray<PendingFile & { media: MediaFile }>,
): string[] {
  if (!retried.some((p) => p.retry?.merged !== undefined)) return [];
  return instances.flatMap((instance) => {
    const groups = instance.enabled ? registry.transformers.get(instance.type)?.groups : undefined;
    if (groups === undefined) return [];
    const taken = retried.filter((p) => appliesTo(instance, p.media));
    const units = formGroups(taken.map((p) => p.media), resolveGroup(groups, instance.group));
    const shrunk = taken.flatMap((p): ShrunkGroup[] => {
      const members = p.retry?.merged;
      if (members === undefined) return [];
      const actual = units.find((u) => u.includes(p.media))?.length ?? 1;
      return actual < members + 1 ? [{ actual, expected: members + 1 }] : [];
    });
    return shrunk.length === 0 ? [] : [warning(instance, shrunk)];
  });
}
