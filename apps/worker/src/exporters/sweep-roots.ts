import type { ExporterInstance } from '@aim/core/settings';
import { folderRoots } from './folder.ts';
import { manifestRoots } from './manifest.ts';

/**
 * Every root the start-up sweep walks for the `.part` files a crash left (C3-04): the enabled Folder and Media server instances'
 * roots (the videos and audio roots too) and the Manifest instances' roots, each once. Any other exporter writes none.
 */
export function partSweepRoots(instances: ExporterInstance[]): string[] {
  return [...new Set([...folderRoots(instances), ...manifestRoots(instances)])];
}
