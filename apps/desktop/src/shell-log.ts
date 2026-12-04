// The shell's own log, `shell.log` beside the server's `aim.log` (the tray's "Open the log folder" opens that folder). What the shell did and why used to go to the standard error only, which an
// installed Windows program writes nowhere: "ended a leftover AIM that held port N: process P (path)", a tray that could not be made, a settings write that failed and a start entry the
// system refused left no record after the fact. A program that ends another process leaves a line. One bounded file: whole lines are appended, and past `SHELL_LOG_MAX_BYTES` the file is
// copied to `shell.log.old` (replacing the one before) and emptied (a copy and not a rename: the shell's one rename is `rename-retry.ts`'s). A log that cannot be written is nobody's failure: nothing here throws. Plain logic: the file system and the clock come in as parameters.
import { appendFileSync, copyFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** The file's name, in the folder of the server's log. */
export const SHELL_LOG_NAME = 'shell.log';

/** The file is copied aside and emptied when it has grown to this size. */
export const SHELL_LOG_MAX_BYTES = 256 * 1024;

export interface ShellLogIo {
  /** Makes the folder (and the folders above it) when it is not there. */
  makeFolder: (folder: string) => void;
  /** Appends `text` to `file`, making it when it is not there. */
  append: (file: string, text: string) => void;
  /** The size of `file`, or 0 when it is not there. */
  size: (file: string) => number;
  /** Copies `from` to `to`, replacing `to`. */
  copy: (from: string, to: string) => void;
  /** Empties `file`. */
  empty: (file: string) => void;
}

export interface ShellLog {
  /** Appends one line (the time, then the text with its line breaks made spaces). Never throws. */
  line: (text: string) => void;
  /** Appends one line for something that failed and the shell went on: `what`, then what the error says. Never throws. */
  failure: (what: string, error: unknown) => void;
}

/** What an error says, on one line. */
export function errorText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/** One line: line breaks and other control characters become one space, the ends are trimmed. */
const oneLine = (text: string): string => text.replaceAll(/[\p{Cc}\s]+/gu, ' ').trim();

export function createShellLog(file: string, io: ShellLogIo, now: () => Date): ShellLog {
  let ready = false;

  function line(text: string): void {
    try {
      if (!ready) {
        io.makeFolder(path.dirname(file));
        ready = true;
      }
      if (io.size(file) >= SHELL_LOG_MAX_BYTES) {
        io.copy(file, `${file}.old`);
        io.empty(file);
      }
      io.append(file, `${now().toISOString()} ${oneLine(text)}\n`);
    } catch {
      // A log that cannot be written is nobody's failure.
    }
  }

  return { line, failure: (what, error) => line(`${what}: ${errorText(error)}`) };
}

/** The file system as the shell's log uses it. */
export const nodeShellLogIo: ShellLogIo = {
  makeFolder: (folder) => {
    mkdirSync(folder, { recursive: true });
  },
  append: (file, text) => appendFileSync(file, text, 'utf8'),
  size: (file) => {
    try {
      return statSync(file).size;
    } catch {
      return 0;
    }
  },
  copy: (from, to) => copyFileSync(from, to),
  empty: (file) => writeFileSync(file, ''),
};
