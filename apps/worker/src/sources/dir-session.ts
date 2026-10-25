import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { SourceFile, SourceSession } from '@aim/core/plugins';
import { walkDir } from './walk.ts';

/** True when the root holds a directory named DCIM, in any letter case. */
export async function dirHasDcim(root: string): Promise<boolean> {
  try {
    for (const name of await readdir(root)) {
      if (name.toUpperCase() !== 'DCIM') continue;
      if ((await lstat(path.join(root, name))).isDirectory()) return true;
    }
  } catch {
    // unreadable or missing root: no DCIM
  }
  return false;
}

/** A session over a plain directory: a mounted card or a fake one. */
export class DirSession implements SourceSession {
  volumeId: string;
  root: string;
  private readonly onClose: () => Promise<void>;
  private closed = false;

  constructor(volumeId: string, root: string, onClose: () => Promise<void>) {
    this.volumeId = volumeId;
    this.root = root;
    this.onClose = onClose;
  }

  hasDcim(): Promise<boolean> {
    return dirHasDcim(this.root);
  }

  /** Lists everything, hidden files included; the scanner decides what to ignore. */
  list(): AsyncIterable<SourceFile> {
    return walkDir(this.root, { skipHidden: false });
  }

  /** Files are read in place, so no work directory is taken. */
  async materialize(f: SourceFile): Promise<string> {
    return path.join(this.root, f.relpath);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.onClose();
  }
}
