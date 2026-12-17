// The mark an AIM that is stopping leaves while it finishes a file (D156): `AIM.exe --quit` (the installer's way to ask AIM to quit) has no other way to know that the AIM it waits for is
// finishing a file and not hung, so it waits for as long as the mark is fresh. The mark is a small file in Electron's `userData` folder (the one place every launch of the profile
// shares, as the launch acks are); the time it was last written is all it says. Plain logic over an injected file system; nothing here loads Electron.
import path from 'node:path';

/** The mark's file name. */
export const FINISHING_MARK = 'finishing-mark';

/** A mark written longer ago than this is not read: the AIM that wrote it has ended (the worker reports once a second while it finishes a file). */
export const MARK_FRESH_MS = 15_000;

/** How far ahead of now the mark's time may be and still be fresh: two clocks (the AIM's and the file system's) are not the same to the millisecond. */
export const MARK_CLOCK_SLACK_MS = 2000;

/** The most often the mark is written: the shell is told twice a second, and a file written that often would be work for nothing. */
export const MARK_WRITE_GAP_MS = 2000;

/** The file system as the mark uses it. */
export interface MarkIo {
  writeFile: (file: string, text: string) => Promise<void>;
  /** When a file was last changed, in epoch milliseconds. Rejects when the file is not there. */
  modifiedMs: (file: string) => Promise<number>;
  remove: (file: string) => Promise<void>;
}

export interface FinishingMark {
  /** The stopping AIM's side: writes the mark, unless it was written less than `MARK_WRITE_GAP_MS` ago. Rejects when it cannot be written. */
  touch: () => Promise<void>;
  /** The stopping AIM's side: removes the mark. Never rejects. */
  clear: () => Promise<void>;
  /** The `--quit` launch's side: whether the mark was written less than `MARK_FRESH_MS` ago. Never rejects: a mark that cannot be read is no mark. */
  fresh: () => Promise<boolean>;
}

/** The mark in `folder`, on `io`, with `now` in epoch milliseconds. */
export function createFinishingMark(folder: string, io: MarkIo, now: () => number): FinishingMark {
  const file = path.join(folder, FINISHING_MARK);
  let writtenAt: number | undefined;
  return {
    touch: async () => {
      if (writtenAt !== undefined && now() - writtenAt < MARK_WRITE_GAP_MS) return;
      await io.writeFile(file, String(now()));
      writtenAt = now();
    },
    clear: async () => {
      writtenAt = undefined;
      try {
        await io.remove(file);
      } catch {
        // A mark that stays is no longer fresh after `MARK_FRESH_MS`.
      }
    },
    fresh: async () => {
      try {
        const age = now() - (await io.modifiedMs(file));
        // A time a little ahead is two clocks that differ; one far ahead is a mark that a killed AIM left before the clock was set back.
        return age >= -MARK_CLOCK_SLACK_MS && age < MARK_FRESH_MS;
      } catch {
        return false;
      }
    },
  };
}
