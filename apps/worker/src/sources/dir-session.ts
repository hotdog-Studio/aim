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

/**
 * `kind: 'drop'` makes the session a drop folder's (the scan walks it whole and DCIM never gates
 * it); `maxDepth` limits the listing (`1` = the root's own files, for the drop folder's root card).
 */
export interface DirSessionOptions { kind?: 'drop'; maxDepth?: number }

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
  private readonly onClose: () => Promise<void>;
  private closing: Promise<void> | undefined;

  constructor(volumeId: string, root: string, onClose: () => Promise<void>, options: DirSessionOptions = {}) {
    this.volumeId = volumeId;
    this.root = root;
    this.onClose = onClose;
    this.kind = options.kind;
    this.maxDepth = options.maxDepth;
  }

  /** A drop folder is never gated: like an upload, it has no DCIM to look for. */
  hasDcim(): Promise<boolean> {
    return this.kind === 'drop' ? Promise.resolve(true) : dirHasDcim(this.root);
  }

  /** Lists everything (down to `maxDepth`), hidden files included; the scanner decides what to ignore. */
  async *list(): AsyncIterable<SourceFile> {
    this.assertOpen();
    for await (const f of walkDir(this.root, { skipHidden: false, maxDepth: this.maxDepth })) {
      // A walk the unmount overtook goes on in the bare mount point.
      this.assertOpen();
      yield f;
    }
  }

  /** Files are read in place, so no work directory is taken. */
  async materialize(f: SourceFile): Promise<string> {
    this.assertOpen();
    return path.join(this.root, f.relpath);
  }

  async close(): Promise<void> {
    this.closing ??= this.onClose();
    await this.closing;
  }

  private assertOpen(): void {
    if (this.closing !== undefined) throw new Error(`Card ${this.volumeId} is unmounted`);
  }
}
