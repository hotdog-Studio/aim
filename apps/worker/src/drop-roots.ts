import path from 'node:path';
import type { NotifyEvent } from '@aim/core/notifications';
import type { AppSettings } from '@aim/core/settings';
import { FolderConfigSchema } from './exporters/folder.ts';

/** A folder exporter root that overlaps the drop folder (spec: Drop source, Edges). */
export interface DropRootProblem {
  /** The field, as Settings shows its error: `exporters.<i>.config.root` or `exporters.<i>.config.videos_root`. */
  path: string;
  message: 'Inside the drop folder' | 'Contains the drop folder';
  /** The instance's name, and the root as it is configured. */
  name: string;
  root: string;
}

const FOLDER_TYPE = 'folder';
const ROOT_FIELDS = ['root', 'videos_root'] as const;

/** Whether `inner` is `outer` or lies under it (both resolved; on Windows, case-insensitively). */
function within(inner: string, outer: string): boolean {
  const rel = path.relative(outer, inner);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** The instance's roots that are set, by field: `root` (with its default) and a non-empty `videos_root`. */
function rootsOf(config: Record<string, unknown>): Array<[(typeof ROOT_FIELDS)[number], string]> {
  const { root, videos_root: videos } = FolderConfigSchema.shape;
  const values = { root: root.safeParse(config.root).data, videos_root: videos.safeParse(config.videos_root).data };
  return ROOT_FIELDS.flatMap((field) => {
    const value = values[field];
    return value === undefined || value.trim() === '' ? [] : [[field, value] as [typeof field, string]];
  });
}

/**
 * Every folder exporter root, enabled or not, that lies inside the drop folder (or is it), or that
 * holds it: either way the exports would come back as drop folders. Each is keyed to its field.
 */
export function dropRootProblems(settings: Pick<AppSettings, 'exporters'>, dropDir: string): DropRootProblem[] {
  const drop = path.resolve(dropDir);
  return settings.exporters.flatMap((instance, i) => {
    if (instance.type !== FOLDER_TYPE) return [];
    return rootsOf(instance.config).flatMap(([field, root]): DropRootProblem[] => {
      const resolved = path.resolve(root);
      const at = { path: `exporters.${i}.config.${field}`, name: instance.name, root };
      if (within(resolved, drop)) return [{ ...at, message: 'Inside the drop folder' }];
      if (within(drop, resolved)) return [{ ...at, message: 'Contains the drop folder' }];
      return [];
    });
  });
}

/**
 * Start-up: settings saved before `AIM_DROP_DIR` was set are loaded as they are, so each overlap is
 * logged and raised as a `system.error` for the notifiers. With no drop folder there is none.
 */
export function reportDropRoots(
  settings: Pick<AppSettings, 'exporters'>,
  dropDir: string | undefined,
  log: (line: string) => void,
  notify: (ev: NotifyEvent) => void,
  now = new Date(),
): void {
  if (dropDir === undefined) return;
  for (const problem of dropRootProblems(settings, dropDir)) {
    const message = `exporter ${problem.name} root ${problem.root} overlaps the drop folder ${dropDir}`;
    log(`settings: ${message}`);
    notify({ name: 'system.error', at: now.toISOString(), message });
  }
}
