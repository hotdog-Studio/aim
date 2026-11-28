// The running AIM's word to a launch that found the single-instance lock taken. Electron answers `false` to such a launch both when a running AIM was told of it and when the
// profile's lock is still held by an AIM that is being ended; nothing in Electron tells the two apart. So a launch passes an id (`requestSingleInstanceLock({ aimLaunch: <uuid> })`), a
// running AIM that receives it writes an empty file named by the id in `<userData>/launch-acks` BEFORE it shows its window, and the refused launch looks for that file (`relaunch.ts`).
// Plain logic over an injected file system; nothing here loads Electron.
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { renameRetry } from './rename-retry.ts';

/** The folder of the acks, under Electron's `userData`. It holds nothing else. */
export const ACK_FOLDER = 'launch-acks';

/** The field of `additionalData` that carries a launch's id. */
export const LAUNCH_FIELD = 'aimLaunch';

/** An ack older than this is a leftover (its launch ended long ago); the running AIM deletes such files when it writes one. */
export const ACK_STALE_MS = 60_000;

/** The shape of a UUID as `crypto.randomUUID()` makes it, written once: nothing else is ever turned into a file name here. */
const UUID_SHAPE = String.raw`[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}`;
const UUID = new RegExp(`^${UUID_SHAPE}$`, 'i');

/** What the sweep may delete: an ack, or the half-written one that was never moved into place. */
const ACK_NAME = new RegExp(String.raw`^${UUID_SHAPE}(?:\.tmp)?$`, 'i');

/** The id a launch carries in the data it passed to `requestSingleInstanceLock`, or undefined when the data holds none that is a UUID (anything else in it is ignored). */
export function launchIdOf(additionalData: unknown): string | undefined {
  if (typeof additionalData !== 'object' || additionalData === null || Array.isArray(additionalData)) return undefined;
  const id: unknown = (additionalData as Record<string, unknown>)[LAUNCH_FIELD];
  return typeof id === 'string' && UUID.test(id) ? id : undefined;
}

/** The file system as the acks use it. */
export interface AckIo {
  mkdir: (folder: string) => Promise<void>;
  writeFile: (file: string, text: string) => Promise<void>;
  /** Moves `from` over `to` (the shell's retrying rename). */
  move: (from: string, to: string) => Promise<void>;
  /** The names in a folder. */
  list: (folder: string) => Promise<string[]>;
  /** When a file was last changed, in epoch milliseconds. */
  modifiedMs: (file: string) => Promise<number>;
  remove: (file: string) => Promise<void>;
  /** Synchronous: a refused launch looks every 100 ms. */
  exists: (file: string) => boolean;
}

/** The real file system. */
export const nodeAckIo: AckIo = {
  mkdir: async (folder) => {
    await mkdir(folder, { recursive: true });
  },
  writeFile: (file, text) => writeFile(file, text),
  move: (from, to) => renameRetry(from, to),
  list: (folder) => readdir(folder),
  modifiedMs: async (file) => (await stat(file)).mtimeMs,
  remove: (file) => rm(file, { force: true }),
  exists: (file) => existsSync(file),
};

export interface AckFiles {
  /** The running AIM's side: sweeps the old acks, then makes the ack of launch `id` whole (a temporary name, then a move). Rejects when the ack cannot be made. */
  write: (id: string) => Promise<void>;
  /** The launch's side: whether the ack of launch `id` is there. */
  exists: (id: string) => boolean;
  /** The launch's side: deletes its own ack. Never rejects. */
  remove: (id: string) => Promise<void>;
}

/** The acks in `folder`, on `io`, with `now` in epoch milliseconds. */
export function createAckFiles(folder: string, io: AckIo, now: () => number): AckFiles {
  const file = (name: string): string => path.join(folder, name);

  /** Deletes the acks that are older than `ACK_STALE_MS`. Whatever cannot be listed, looked at or deleted is left: the sweep never stops an ack from being written. */
  async function sweep(): Promise<void> {
    let names: string[];
    try {
      names = await io.list(folder);
    } catch {
      return;
    }
    await Promise.all(
      names
        .filter((name) => ACK_NAME.test(name))
        .map(async (name) => {
          try {
            if (now() - (await io.modifiedMs(file(name))) > ACK_STALE_MS) await io.remove(file(name));
          } catch {
            // A file that is gone, or held for a moment: the next ack sweeps again.
          }
        }),
    );
  }

  return {
    write: async (id) => {
      await io.mkdir(folder);
      await sweep();
      const temporary = file(`${id}.tmp`);
      await io.writeFile(temporary, '');
      await io.move(temporary, file(id));
    },
    exists: (id) => io.exists(file(id)),
    remove: async (id) => {
      try {
        await io.remove(file(id));
      } catch {
        // The sweep of a later ack deletes it.
      }
    },
  };
}
