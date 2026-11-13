import { currentPlatform } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import type { ExporterInstance } from '@aim/core/settings';
import type { SweepRoot } from '../lifecycle.ts';
import { dedupeRoots, rootKey } from '../root-compare.ts';
import { folderRoots } from './folder.ts';
import { manifestRoots } from './manifest.ts';

/**
 * Every root the start-up sweep walks for the `.part` files a crash left (C3-04): the enabled Folder and Media server instances'
 * roots (the videos and audio roots too) and the Manifest instances' roots, each once: on Windows `D:\Photos` and `d:/photos/` are one
 * root (`rootKey`), the first spelling stays. Any other exporter writes none.
 */
export function partSweepRoots(instances: ExporterInstance[], platform: Platform = currentPlatform()): string[] {
  return dedupeRoots([...folderRoots(instances, platform), ...manifestRoots(instances, platform)], platform);
}

/** The enabled Folder and Media server instances that must find their root mounted (`require_mountpoint`): their roots are only swept while mounted. */
function mountedRoots(instances: ExporterInstance[], platform: Platform): Set<string> {
  const mounted = instances.filter((i) => i.enabled && (i.config as { require_mountpoint?: unknown } | null)?.require_mountpoint === true);
  return new Set(folderRoots(mounted, platform).map((root) => rootKey(root, platform)));
}

/**
 * `partSweepRoots` with each root's mount rule: a root of an instance with `require_mountpoint` is only walked while it is a mount point,
 * so an unmounted network share, which exists and looks empty, is reported unswept instead of passing for clean (C1-06). A root two
 * instances share needs the mount when either asks for it.
 */
export function partSweepTargets(instances: ExporterInstance[], platform: Platform = currentPlatform()): SweepRoot[] {
  const mounted = mountedRoots(instances, platform);
  return partSweepRoots(instances, platform).map((root) => ({ root, requireMountpoint: mounted.has(rootKey(root, platform)) }));
}
