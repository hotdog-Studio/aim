import type { ExporterInstance } from '@aim/core/settings';
import type { SweepRoot } from '../lifecycle.ts';
import { folderRoots } from './folder.ts';
import { manifestRoots } from './manifest.ts';

/**
 * Every root the start-up sweep walks for the `.part` files a crash left (C3-04): the enabled Folder and Media server instances'
 * roots (the videos and audio roots too) and the Manifest instances' roots, each once. Any other exporter writes none.
 */
export function partSweepRoots(instances: ExporterInstance[]): string[] {
  return [...new Set([...folderRoots(instances), ...manifestRoots(instances)])];
}

/** The enabled Folder and Media server instances that must find their root mounted (`require_mountpoint`): their roots are only swept while mounted. */
function mountedRoots(instances: ExporterInstance[]): Set<string> {
  const mounted = instances.filter((i) => i.enabled && (i.config as { require_mountpoint?: unknown } | null)?.require_mountpoint === true);
  return new Set(folderRoots(mounted));
}

/**
 * `partSweepRoots` with each root's mount rule: a root of an instance with `require_mountpoint` is only walked while it is a mount point,
 * so an unmounted network share, which exists and looks empty, is reported unswept instead of passing for clean (C1-06). A root two
 * instances share needs the mount when either asks for it.
 */
export function partSweepTargets(instances: ExporterInstance[]): SweepRoot[] {
  const mounted = mountedRoots(instances);
  return partSweepRoots(instances).map((root) => ({ root, requireMountpoint: mounted.has(root) }));
}
