// The folders AIM itself keeps on a machine whose cards are mounted volumes (Windows, and Linux in desktop mode), for the `volumes` source: the volume that holds any of them is never offered as a
// card, so a library on a removable disk, or the config folder on a USB stick, is not imported from (Task 193, design 6.1; Task 235 for Linux).
import { anyRootAllowed } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import type { AppSettings } from '@aim/core/settings';
import { allowedRoots } from '../fsdirs.ts';
import type { OwnRoot } from './volumes.ts';

/** A drive-letter path: `E:\...` or `e:/...` (`\\host\share` and relative paths hold no drive letter). */
const DRIVE_PATH = /^[A-Za-z]:[\\/]/;

/** Whether `text` is a path that can lie on a removable volume of `platform`: a drive-letter path on Windows, an absolute POSIX path on Linux (a URL, a remote name and a relative path are neither). */
function isVolumePath(text: string, platform: Platform): boolean {
  if (platform === 'win32') return DRIVE_PATH.test(text);
  return platform === 'linux' && text.startsWith('/');
}

/**
 * Every string anywhere in `value` that is a path on a volume of `platform` (Windows, the default: a drive-letter path; Linux: an absolute
 * POSIX path): a folder exporter's roots, a manifest's folder, a drop folder's `dir`.
 */
export function drivePathsIn(value: unknown, platform: Platform = 'win32'): string[] {
  if (typeof value === 'string') return isVolumePath(value, platform) ? [value] : [];
  if (Array.isArray(value)) return value.flatMap((item) => drivePathsIn(item, platform));
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap((item) => drivePathsIn(item, platform));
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
    for (const found of drivePathsIn(exporter.config, deps.platform)) roots.push({ path: found, why: `the destination of "${exporter.name}"` });
  }
  for (const source of settings.sources.filter((s) => s.enabled)) {
    for (const found of drivePathsIn(source.config, deps.platform)) roots.push({ path: found, why: `the folder of "${source.name}"` });
  }
  return roots;
}
