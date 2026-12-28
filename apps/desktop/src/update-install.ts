// What AIM looks at, and does, before it lets electron-updater install an AppImage update. The updater's install deletes the running AppImage first and only then moves the
// downloaded file into its folder (`mv -f`), never looking whether the file is still there or whether the move can finish. A downloaded file that was cleaned away, or a move that
// has to copy (another file system, or a bind mount of the same one, which a rename refuses whatever the device numbers say) onto a nearly full disk, would leave no AIM at all. So the
// install starts only from a file that AIM has already put in the AppImage's own folder, in a folder of its own: renamed there from the updater's cache when that is one mount, else
// copied there whole (room checked, size checked). The updater is then pointed at that file, and its move is a rename inside one folder, which cannot run out of room or leave a mount.
// Plain logic: every file system call is a parameter (`InstallFiles`), so each path runs on a fake; nothing here loads Electron.
import { mkdirSync, rmSync, statSync, statfsSync } from 'node:fs';
import { chmod, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { renameRetry } from './rename-retry.ts';
import type { RenameRetryDeps } from './rename-retry.ts';

/** What the file system says of a path. */
export interface FileFacts {
  size: number;
  /** A regular file (not a folder, not a link to nothing). */
  regular: boolean;
}

/** The calls the checks and the staging make. */
export interface InstallFiles {
  /** The facts of a path, or undefined when there is nothing there (or it cannot be looked at). */
  stat: (target: string) => FileFacts | undefined;
  /** The bytes a user may still use on the file system that holds `folder`, or undefined when that is not known. */
  freeBytes: (folder: string) => number | undefined;
  /** Makes one new folder; it fails when it is there already. */
  makeFolder: (folder: string) => void;
  /**
   * Moves a file into place in one step (a finished file, so a refusal that a scanner or an indexer causes for a moment is retried, as everywhere in the shell: `rename-retry.ts`);
   * it rejects with `EXDEV`, at once, when the two places are not one mount.
   */
  move: (from: string, to: string) => Promise<void>;
  /** Copies a file whole, with the mode an AppImage needs (it runs); it rejects when it cannot. It is asynchronous: a copy to a slow card takes seconds, and the main process must go on answering. */
  copy: (from: string, to: string) => Promise<void>;
  /** Removes a file or a folder with what is in it; nothing is said when it is not there. */
  remove: (target: string) => void;
}

/** The update file the updater downloaded, as its `update-downloaded` event names it. */
export interface DownloadedFile {
  /** Where the updater put it; undefined when the event did not say. */
  path: string | undefined;
  /** The size the update file (`latest-linux.yml`) names for it; undefined when it names none. */
  size: number | undefined;
}

/** Why an install does not start: `reason` is a clause for the person (no path in it); `detail` is for the log. */
export interface Refusal {
  reason: string;
  detail: string;
}

/**
 * What staging gave: the file the updater must move (in the AppImage's folder), its size, how it got there, the downloaded file it came from (`source`: after a rename it is gone from
 * its folder, after a copy it is still there), and what removes the staging folder.
 */
export type Staged = { ok: true; file: string; size: number; how: 'rename' | 'copy'; source: string; cleanup: () => void } | ({ ok: false } & Refusal);

/** A staging that worked. */
export type StagedFile = Extract<Staged, { ok: true }>;

/** The folder inside the AppImage's own folder that holds the staged file: the updater names the new AppImage after the file it moves, so the file keeps its name in a folder of its own. */
export const COPY_FOLDER = '.aim-update-copy';

const refusal = (reason: string, detail: string): { ok: false } & Refusal => ({ ok: false, reason, detail });

/** The error's code (`ENOSPC`), when it has one. */
const codeOf = (error: unknown): string | undefined => (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : undefined);

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The refusal for a rename or a copy that failed, by what the system said. */
function moveRefusal(error: unknown, what: string): { ok: false } & Refusal {
  const code = codeOf(error);
  const detail = `the ${what} next to the AppImage failed: ${messageOf(error)}`;
  if (code === 'ENOSPC' || code === 'EDQUOT') return refusal('the disk that holds the AppImage has no room for the new version.', detail);
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return refusal('AIM may not write next to its AppImage.', detail);
  return refusal('AIM could not copy the new version next to its AppImage.', detail);
}

/** The downloaded file is there, is a file and has its size, and the AppImage's folder can be looked at: its facts, or the refusal. */
function checkDownloaded(files: InstallFiles, appImage: string, downloaded: DownloadedFile): { ok: true; file: string; facts: FileFacts } | ({ ok: false } & Refusal) {
  if (downloaded.path === undefined || downloaded.path === '') return refusal('AIM lost track of the downloaded file.', 'the update-downloaded event named no file');
  const facts = files.stat(downloaded.path);
  if (facts === undefined) return refusal('the downloaded file is gone.', 'the downloaded file is not there any more');
  if (!facts.regular) return refusal('the downloaded file is not a file.', 'the downloaded path is not a regular file');
  if (facts.size <= 0 || (downloaded.size !== undefined && facts.size !== downloaded.size)) {
    return refusal('the downloaded file is not the size it should be.', `the downloaded file has ${facts.size} bytes, the update file names ${downloaded.size ?? 'a size above 0'}`);
  }
  if (files.stat(path.posix.dirname(appImage)) === undefined) return refusal("AIM cannot look at the AppImage's folder.", 'the AppImage folder cannot be looked at');
  return { ok: true, file: downloaded.path, facts };
}

/**
 * Puts the downloaded file in the AppImage's own folder, in a folder of its own, and answers where it is. The checks come first and touch nothing. Then the file is renamed there
 * (one mount: nothing is copied, the cache no longer has it); a rename that fails with `EXDEV` is the whole copy instead, after a look at the room, and its size is checked. A refusal
 * leaves the staging folder removed and the old AppImage untouched.
 */
export async function stageAppImage(files: InstallFiles, appImage: string, downloaded: DownloadedFile): Promise<Staged> {
  const checked = checkDownloaded(files, appImage, downloaded);
  if (!checked.ok) return checked;
  const folder = path.posix.join(path.posix.dirname(appImage), COPY_FOLDER);
  const target = path.posix.join(folder, path.posix.basename(checked.file));
  const cleanup = (): void => {
    try {
      files.remove(folder);
    } catch {
      // A folder that will not go changes nothing for the install; the next staging removes it first.
    }
  };
  const failed = (why: { ok: false } & Refusal): Staged => {
    cleanup();
    return why;
  };
  try {
    files.remove(folder);
    files.makeFolder(folder);
  } catch (error) {
    return failed(moveRefusal(error, 'staging folder'));
  }
  let how: 'rename' | 'copy' = 'rename';
  try {
    await files.move(checked.file, target);
  } catch (error) {
    if (codeOf(error) !== 'EXDEV') return failed(moveRefusal(error, 'move'));
    const free = files.freeBytes(folder);
    if (free !== undefined && free < checked.facts.size) {
      return failed(refusal('the disk that holds the AppImage has no room for the new version.', `the new file needs ${checked.facts.size} bytes beside the AppImage and the disk has ${free}`));
    }
    how = 'copy';
    try {
      await files.copy(checked.file, target);
    } catch (copyError) {
      return failed(moveRefusal(copyError, 'copy'));
    }
  }
  const staged = files.stat(target);
  if (staged?.regular !== true || staged.size !== checked.facts.size) {
    return failed(refusal('AIM could not copy the new version next to its AppImage.', `the staged file has ${staged?.size ?? 0} bytes, the downloaded file ${checked.facts.size}`));
  }
  return { ok: true, file: target, size: checked.facts.size, how, source: checked.file, cleanup };
}

/** Whether the staged file is still there with the size it had (it can be taken away between the staging and the install). */
export function stagedIntact(files: InstallFiles, staged: { file: string; size: number }): boolean {
  const facts = files.stat(staged.file);
  return facts?.regular === true && facts.size === staged.size;
}

/** The real calls; `retry` replaces the seams of the move's retry (a test refuses a rename and skips the waits). */
export const installFilesWith = (retry: RenameRetryDeps = {}): InstallFiles => ({
  move: (from, to) => renameRetry(from, to, retry),
  stat: (target) => {
    try {
      const found = statSync(target);
      return { size: found.size, regular: found.isFile() };
    } catch {
      return undefined;
    }
  },
  freeBytes: (folder) => {
    try {
      const found = statfsSync(folder);
      return found.bavail * found.bsize;
    } catch {
      return undefined;
    }
  },
  makeFolder: (folder) => mkdirSync(folder),
  copy: async (from, to) => {
    await copyFile(from, to);
    await chmod(to, 0o755);
  },
  remove: (target) => rmSync(target, { recursive: true, force: true }),
});

/** The real calls. */
export const nodeInstallFiles: InstallFiles = installFilesWith();
