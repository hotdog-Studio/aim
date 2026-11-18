// The folders AIM itself keeps on a Windows machine, for the `volumes` source: the drive that holds any of them is never offered as a
// card, so a library on a removable disk, or the config folder on a USB stick, is not imported from (Task 193, design 6.1).
import { anyRootAllowed } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import type { AppSettings } from '@aim/core/settings';
import { allowedRoots } from '../fsdirs.ts';
import type { OwnRoot } from './volumes.ts';

/** A drive-letter path: `E:\...` or `e:/...` (`\\host\share` and relative paths hold no drive letter). */
const DRIVE_PATH = /^[A-Za-z]:[\\/]/;

/** Every string anywhere in `value` that is a drive-letter path: a folder exporter's roots, a manifest's folder, a drop folder's `dir`. */
export function drivePathsIn(value: unknown): string[] {
  if (typeof value === 'string') return DRIVE_PATH.test(value) ? [value] : [];
  if (Array.isArray(value)) return value.flatMap((item) => drivePathsIn(item));
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap((item) => drivePathsIn(item));
  return [];
}

export interface OwnRootsDeps {
  configDir: string;
  env: NodeJS.ProcessEnv;
  platform: Platform;
  settings: () => AppSettings;
}

/**
 * The config folder, the allowed roots (`AIM_ALLOWED_ROOTS`, else the import root), the environment's drop folder, and every drive path
 * in an enabled exporter's or an enabled source's settings. Read again on every poll: the settings can change at any time.
 *
 * With any folder allowed (`anyRootAllowed`) the allowed roots are not "AIM's own": every drive would be, and no card could be offered.
 * The folders AIM really uses stand in their place: the import folder (`AIM_IMPORT_ROOT`, else the per-user default), and, as always,
 * each enabled destination and source folder of the settings and the environment's drop folder, so a removable drive that holds one
 * of them is still kept out of the card list and a card is not.
 */
export function ownRootsOf(deps: OwnRootsDeps): OwnRoot[] {
  const roots: OwnRoot[] = [{ path: deps.configDir, why: "AIM's config folder" }];
  // Under any-folder `allowedRoots` is the import folder alone (a real folder), never a stand-in for every drive.
  const why = anyRootAllowed(deps.env, deps.platform) ? "AIM's import folder" : 'an allowed folder';
  for (const root of allowedRoots(deps.env, deps.platform)) roots.push({ path: root, why });
  if (deps.env.AIM_DROP_DIR) roots.push({ path: deps.env.AIM_DROP_DIR, why: "AIM's drop folder" });
  const settings = deps.settings();
  for (const exporter of settings.exporters.filter((e) => e.enabled)) {
    for (const found of drivePathsIn(exporter.config)) roots.push({ path: found, why: `the destination of "${exporter.name}"` });
  }
  for (const source of settings.sources.filter((s) => s.enabled)) {
    for (const found of drivePathsIn(source.config)) roots.push({ path: found, why: `the folder of "${source.name}"` });
  }
  return roots;
}
