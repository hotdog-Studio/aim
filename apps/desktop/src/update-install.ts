// What AIM looks at, and does, before it lets electron-updater install an AppImage update. The updater's install deletes the running AppImage first and only then moves the
// downloaded file into its place (`mv -f`), and it never looks whether that file is still there or whether the move can finish. A downloaded file that was cleaned away, or a
// move across file systems onto a nearly full one, would leave no AIM at all. So the install starts only when the move cannot fail for a reason that can be checked first:
//   - the downloaded file is there, is a file, and has the size the update file named;
//   - and it is on the same file system as the AppImage's folder (the move is then a rename), or it has been copied whole into that folder first and the install moves the copy.
// Plain logic: every file system call is a parameter (`InstallFiles`), so each path runs on a fake; nothing here loads Electron.
import { chmodSync, copyFileSync, mkdirSync, rmSync, statSync, statfsSync } from 'node:fs';
import path from 'node:path';

/** What the file system says of a path. */
export interface FileFacts {
  size: number;
  /** A regular file (not a folder, not a link to nothing). */
  regular: boolean;
  /** The id of the file system it is on. */
  device: number;
}

/** The calls the checks and the copy make. */
export interface InstallFiles {
  /** The facts of a path, or undefined when there is nothing there (or it cannot be looked at). */
  stat: (target: string) => FileFacts | undefined;
  /** The bytes a user may still use on the file system that holds `folder`, or undefined when that is not known. */
  freeBytes: (folder: string) => number | undefined;
  /** Makes one new folder; it fails when it is there already. */
  makeFolder: (folder: string) => void;
  /** Copies a file whole, with the mode an AppImage needs (it runs); it fails when it cannot. */
  copy: (from: string, to: string) => void;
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

/** What the check found: the file and its facts, and whether the install's move is a plain rename. */
export type Checked = { ok: true; file: string; facts: FileFacts; rename: boolean } | ({ ok: false } & Refusal);

/** What the install may go on with: the file the updater must move, and what removes the temporary copy afterwards. */
export type InstallPlan = { ok: true; file: string; cleanup: () => void } | ({ ok: false } & Refusal);

/** The folder inside the AppImage's own folder that holds the copy: the updater names the new file after the one it moves, so the copy keeps that name in a folder of its own. */
export const COPY_FOLDER = '.aim-update-copy';

const refusal = (reason: string, detail: string): { ok: false } & Refusal => ({ ok: false, reason, detail });

/** The error's code (`ENOSPC`), when it has one. */
const codeOf = (error: unknown): string | undefined => (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : undefined);

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The refusal for a copy that failed, by what the system said. */
function copyRefusal(error: unknown): { ok: false } & Refusal {
  const code = codeOf(error);
  const detail = `the copy next to the AppImage failed: ${messageOf(error)}`;
  if (code === 'ENOSPC' || code === 'EDQUOT') return refusal('the disk that holds the AppImage has no room for the new version.', detail);
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return refusal('AIM may not write next to its AppImage.', detail);
  return refusal('AIM could not copy the new version next to its AppImage.', detail);
}

/**
 * Looks at everything that can be looked at without writing: the downloaded file is there, is a file and has its size, the AppImage's folder is there, and (when the file is on
 * another file system than that folder) the folder's file system has room for a whole copy.
 */
export function checkAppImageInstall(files: InstallFiles, appImage: string, downloaded: DownloadedFile): Checked {
  if (downloaded.path === undefined || downloaded.path === '') return refusal('AIM lost track of the downloaded file.', 'the update-downloaded event named no file');
  const facts = files.stat(downloaded.path);
  if (facts === undefined) return refusal('the downloaded file is gone.', 'the downloaded file is not there any more');
  if (!facts.regular) return refusal('the downloaded file is not a file.', 'the downloaded path is not a regular file');
  if (facts.size <= 0 || (downloaded.size !== undefined && facts.size !== downloaded.size)) {
    return refusal('the downloaded file is not the size it should be.', `the downloaded file has ${facts.size} bytes, the update file names ${downloaded.size ?? 'a size above 0'}`);
  }
  const folder = path.posix.dirname(appImage);
  const folderFacts = files.stat(folder);
  if (folderFacts === undefined) return refusal("AIM cannot look at the AppImage's folder.", 'the AppImage folder cannot be looked at');
  const rename = folderFacts.device === facts.device;
  if (!rename) {
    const free = files.freeBytes(folder);
    if (free !== undefined && free < facts.size) {
      return refusal('the disk that holds the AppImage has no room for the new version.', `the new file needs ${facts.size} bytes beside the AppImage and the disk has ${free}`);
    }
  }
  return { ok: true, file: downloaded.path, facts, rename };
}

/**
 * The check, and then what the install needs: the downloaded file itself when the move is a rename, else a whole copy of it inside a folder of its own next to the AppImage (the
 * install moves the copy, and `cleanup` removes the folder). A copy that fails or is not whole is removed at once and the answer is a refusal.
 */
export function prepareAppImageInstall(files: InstallFiles, appImage: string, downloaded: DownloadedFile): InstallPlan {
  const checked = checkAppImageInstall(files, appImage, downloaded);
  if (!checked.ok) return checked;
  if (checked.rename) return { ok: true, file: checked.file, cleanup: () => undefined };
  const folder = path.posix.join(path.posix.dirname(appImage), COPY_FOLDER);
  const copy = path.posix.join(folder, path.posix.basename(checked.file));
  const cleanup = (): void => {
    try {
      files.remove(folder);
    } catch {
      // A folder that will not go changes nothing for the install; the next attempt removes it first.
    }
  };
  try {
    files.remove(folder);
    files.makeFolder(folder);
    files.copy(checked.file, copy);
  } catch (error) {
    cleanup();
    return copyRefusal(error);
  }
  const copied = files.stat(copy);
  if (copied?.regular !== true || copied.size !== checked.facts.size) {
    cleanup();
    return refusal('AIM could not copy the new version next to its AppImage.', `the copy has ${copied?.size ?? 0} bytes, the downloaded file ${checked.facts.size}`);
  }
  return { ok: true, file: copy, cleanup };
}

/** The real calls. */
export const nodeInstallFiles: InstallFiles = {
  stat: (target) => {
    try {
      const found = statSync(target);
      return { size: found.size, regular: found.isFile(), device: found.dev };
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
  copy: (from, to) => {
    copyFileSync(from, to);
    chmodSync(to, 0o755);
  },
  remove: (target) => rmSync(target, { recursive: true, force: true }),
};
