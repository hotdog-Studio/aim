import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { isCameraPath } from '@aim/core/media';
import { promised } from '@aim/core/util';
import type { SourceFile, SourceSession } from '@aim/core/plugins';
import { walkDir } from './walk.ts';

async function isDirectory(abs: string): Promise<boolean> {
  try {
    return (await lstat(abs)).isDirectory();
  } catch {
    return false;
  }
}

/** True when the directory `rel` below `root` holds a folder that completes a two-segment camera root (PRIVATE/M4ROOT). */
async function holdsCameraSubfolder(root: string, rel: string): Promise<boolean> {
  try {
    const children = (await readdir(path.join(root, rel))).filter((child) => isCameraPath(`${rel}/${child}/x`));
    return (await Promise.all(children.map((child) => isDirectory(path.join(root, rel, child))))).some(Boolean);
  } catch {
    // unreadable folder: not a camera root
  }
  return false;
}

/** True when the entry `name` of the root is a camera folder, or holds one (a file counts for a Blackmagic `.braw`). */
async function isCameraEntry(root: string, name: string): Promise<boolean> {
  if (!(await isDirectory(path.join(root, name)))) return isCameraPath(name);
  return isCameraPath(`${name}/x`) || (await holdsCameraSubfolder(root, name));
}

/**
 * True when the root holds a camera folder (`CAMERA_ROOTS`, in any letter case), a RED `.RDM` folder
 * or a Blackmagic `.braw` file.
 */
export async function dirHasCameraFolders(root: string): Promise<boolean> {
  try {
    return (await Promise.all((await readdir(root)).map((name) => isCameraEntry(root, name)))).some(Boolean);
  } catch {
    // unreadable or missing root: no camera folders
  }
  return false;
}

/**
 * `kind: 'drop'` makes the session a drop folder's (the scan walks it whole and camera folders never gate
 * it); `maxDepth` limits the listing (`1` = the root's own files, for the drop folder's root card);
 * `include` lists only the files it accepts, asked as each file is met (a folder that keeps receiving
 * files lists only those whose size and mtime have held, never one still being written).
 */
export interface DirSessionOptions { kind?: 'drop'; maxDepth?: number; include?(file: SourceFile): boolean }

/**
 * A session over a plain directory: a mounted card, a fake one or a drop folder. It counts as
 * closed from the moment `close()` starts: a read racing the unmount would see the bare mount
 * point, not the card, so it is refused, and every `close()` resolves only once the one unmount
 * has ended.
 */
export class DirSession implements SourceSession {
  volumeId: string;
  root: string;
  readonly kind?: 'drop';
  private readonly maxDepth: number | undefined;
  private readonly include: ((file: SourceFile) => boolean) | undefined;
  private readonly onClose: () => Promise<void>;
  private closing: Promise<void> | undefined;

  constructor(volumeId: string, root: string, onClose: () => Promise<void>, options: DirSessionOptions = {}) {
    this.volumeId = volumeId;
    this.root = root;
    this.onClose = onClose;
    this.kind = options.kind;
    this.maxDepth = options.maxDepth;
    this.include = options.include;
  }

  /** A drop folder is never gated: like an upload, it has no camera folders to look for. */
  hasCameraFolders(): Promise<boolean> {
    return this.kind === 'drop' ? Promise.resolve(true) : dirHasCameraFolders(this.root);
  }

  /** Lists everything (down to `maxDepth`), hidden files included; the scanner decides what to ignore. */
  async *list(): AsyncIterable<SourceFile> {
    this.assertOpen();
    for await (const f of walkDir(this.root, { skipHidden: false, maxDepth: this.maxDepth })) {
      // A walk the unmount overtook goes on in the bare mount point.
      this.assertOpen();
      if (this.include === undefined || this.include(f)) yield f;
    }
  }

  /** Files are read in place, so no work directory is taken. */
  materialize(f: SourceFile): Promise<string> {
    return promised(() => {
      this.assertOpen();
      return path.join(this.root, f.relpath);
    });
  }

  async close(): Promise<void> {
    this.closing ??= this.onClose();
    await this.closing;
  }

  private assertOpen(): void {
    if (this.closing !== undefined) throw new Error(`Card ${this.volumeId} is unmounted`);
  }
}
