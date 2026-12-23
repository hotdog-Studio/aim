// The desktop files AIM writes on Linux: one text for the start-at-sign-in entry and the applications-menu entry (they differ by two things), the way a
// desktop file is read back, and the config and data folders the files go in. Plain logic: the file system comes in as `EntryFs`, so the cases run on any
// machine, and nothing here loads Electron.
//
// The format is the Desktop Entry Specification's: `[Desktop Entry]`, `Key=Value` lines, the string escapes in every value, and for `Exec` its own quoting
// ("The Exec key"). The entry names `$APPIMAGE`, the file the user has, and never the program that runs, which sits inside the AppImage's temporary mount.
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { ENTRY_NAME, HIDDEN_ARGUMENT } from './autostart.ts';
import { NO_HOME_MESSAGE, linuxBase, linuxHome } from './paths.ts';
import { renameOnce, renameRetry } from './rename-retry.ts';

/** The file system calls of an entry file. `read` answers `undefined` for a file that is not there and throws for any other failure; `remove` is no error for a file that is not there. */
export interface EntryFs {
  read: (file: string) => Promise<string | undefined>;
  write: (file: string, text: string) => Promise<void>;
  remove: (file: string) => Promise<void>;
  /** Makes the folder and the ones above it that are missing. */
  makeFolder: (folder: string) => Promise<void>;
}

/**
 * The two synchronous calls a re-point makes. An update renames the AppImage inside the updater's install, which quits the app on the next tick and starts the new
 * program at once: the entries must be right by the time the rename's event returns, so nothing here can wait on a promise.
 */
export interface EntrySyncFs {
  /** The text of the file, or `undefined` for a file that is not there; any other failure throws. */
  read: (file: string) => string | undefined;
  /** Writes the file whole or not at all; the folder is there already. Throws when it cannot. */
  write: (file: string, text: string) => void;
}

/** What the applications-menu entry needs besides an entry file's calls: the names in a folder, and a copy of a file's bytes (the icons). */
export interface MenuEntryFs extends EntryFs {
  /** The names in the folder (not their paths); a folder that is not there has none. Any other failure throws. */
  list: (folder: string) => Promise<string[]>;
  /** Puts the bytes of `from` at `to`, whole or not at all. Throws when `from` cannot be read or `to` cannot be written. */
  copy: (from: string, to: string) => Promise<void>;
}

/** The system calls an atomic write makes, so a test can make one of them fail. `move` is one try at putting a file in place: the write retries a refusal of it (`renameRetry`), waiting through `wait`. */
export interface AtomicIo {
  writeFile: (file: string, data: string | Uint8Array) => Promise<void>;
  move: (from: string, to: string) => Promise<void>;
  rm: (file: string) => Promise<void>;
  /** Waits `ms` milliseconds between two tries; the real one when missing. */
  wait?: (ms: number) => Promise<void>;
}

const realAtomicIo: AtomicIo = {
  writeFile: (file, data) => writeFile(file, data),
  move: renameOnce,
  rm: (file) => rm(file, { force: true }),
};

/** Counts the temporary files this process has named, so no two writes share a name. */
let temporaryCount = 0;

/**
 * Writes `data` to a temporary file beside `file` and renames it over `file`, so a reader (a menu scanner, or a crash) never sees half a file: a failure leaves the old
 * file whole, or none when there was none, and removes the temporary file. The temporary name ends in `.tmp`, never in `.desktop`, so no scanner takes it for an entry.
 */
export async function writeAtomically(file: string, data: string | Uint8Array, io: AtomicIo = realAtomicIo): Promise<void> {
  const temporary = `${file}.${process.pid}.${temporaryCount++}.tmp`;
  try {
    await io.writeFile(temporary, data);
    await renameRetry(temporary, file, { rename: io.move, wait: io.wait });
  } catch (error) {
    await io.rm(temporary).catch(() => undefined);
    throw error;
  }
}

/** The system calls a synchronous atomic write makes, so a test can make one of them fail. */
export interface AtomicSyncIo {
  writeFile: (file: string, data: string | Uint8Array) => void;
  move: (from: string, to: string) => void;
  rm: (file: string) => void;
}

const realAtomicSyncIo: AtomicSyncIo = {
  writeFile: (file, data) => writeFileSync(file, data),
  move: renameSync,
  rm: (file) => rmSync(file, { force: true }),
};

/** `writeAtomically`, with the synchronous calls: a temporary file beside `file`, then a rename over it; a failure leaves the old file whole and removes the temporary one. */
export function writeAtomicallySync(file: string, data: string | Uint8Array, io: AtomicSyncIo = realAtomicSyncIo): void {
  const temporary = `${file}.${process.pid}.${temporaryCount++}.tmp`;
  try {
    io.writeFile(temporary, data);
    io.move(temporary, file);
  } catch (error) {
    try {
      io.rm(temporary);
    } catch {
      // The write's own failure is the one to report.
    }
    throw error;
  }
}

/** The real synchronous file system. */
export const nodeEntrySyncFs: EntrySyncFs = {
  read: (file) => {
    try {
      return readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  },
  write: (file, text) => writeAtomicallySync(file, text),
};

/** The real file system. */
export const nodeEntryFs: MenuEntryFs = {
  read: async (file) => {
    try {
      return await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  },
  write: (file, text) => writeAtomically(file, text),
  remove: (file) => rm(file, { force: true }),
  makeFolder: async (folder) => {
    await mkdir(folder, { recursive: true });
  },
  list: async (folder) => {
    try {
      return await readdir(folder);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  },
  copy: async (from, to) => writeAtomically(to, await readFile(from)),
};

/** The string escapes of the specification's "Basic format of the file": a backslash, a new line, a tab and a carriage return. The backslash is done first so the ones the others add stay single. */
export function stringValue(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('\n', String.raw`\n`).replaceAll('\t', String.raw`\t`).replaceAll('\r', String.raw`\r`);
}

/**
 * The program as the specification's "The Exec key" writes it: a literal `%` doubled (a lone `%` starts a field code), the whole in double quotes with
 * `"`, a backquote, `$` and a backslash each escaped by a backslash; then, because that backslash is itself a character of a string value, the string
 * escapes over the whole (so one literal backslash in a path is four in the file).
 */
export function execArgument(value: string): string {
  const escaped = value.replaceAll('%', '%%').replaceAll(/["`$\\]/g, (character) => `\\${character}`);
  return stringValue(`"${escaped}"`);
}

/**
 * The text of an entry file for `appImage`, with LF line ends and one at the end. The start-at-sign-in entry (`autostart`) gives the program `--hidden` and
 * ends with `X-GNOME-Autostart-enabled=true`; the applications-menu entry has neither. `TryExec` lets a desktop skip the entry once the AppImage is gone. `StartupWMClass` is the entry name: the window's class is the name Electron reports (`desktopName`), and the desktop ties a window to its entry by that class.
 */
export function desktopEntryText(options: { appImage: string; autostart: boolean }): string {
  const { appImage, autostart } = options;
  const exec = autostart ? `${execArgument(appImage)} ${HIDDEN_ARGUMENT}` : execArgument(appImage);
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=AIM',
    'Comment=Imports photos and videos from cards and cameras',
    `Exec=${exec}`,
    `TryExec=${stringValue(appImage)}`,
    `Icon=${ENTRY_NAME}`,
    'Terminal=false',
    'Categories=Graphics;Photography;',
    `StartupWMClass=${ENTRY_NAME}`,
    ...(autostart ? ['X-GNOME-Autostart-enabled=true'] : []),
    '',
  ].join('\n');
}

/**
 * `text` with the AppImage `from` replaced by `to`, and nothing else changed: only a line whose value is the path itself (`TryExec`, `Path`) or holds it as the
 * quoted program of an `Exec` takes the new path, in the escapes its own key uses. Every other line (a person's extra key, comment or delay, a blank line) and every
 * line end stays byte for byte, in its place.
 */
export function repointedText(text: string, from: string, to: string): string {
  const plainFrom = stringValue(from);
  const plainTo = stringValue(to);
  const quotedFrom = execArgument(from);
  const quotedTo = execArgument(to);
  return text
    .split('\n')
    .map((line) => {
      const at = line.indexOf('=');
      if (at < 1 || line.trimStart().startsWith('#')) return line;
      const head = line.slice(0, at + 1);
      const value = line.slice(at + 1);
      // A function as the replacement: a path with `$&` in it is not a pattern.
      if (value.trim() === plainFrom) return head + value.replace(plainFrom, () => plainTo);
      return head + value.replaceAll(quotedFrom, () => quotedTo);
    })
    .join('\n');
}

/**
 * The keys of the `[Desktop Entry]` group of a desktop file (the first of each key; comments, lines with no key and other groups are left out), or `undefined` when
 * the text has no such group. Windows line ends are accepted.
 */
export function readDesktopEntry(text: string): ReadonlyMap<string, string> | undefined {
  const keys = new Map<string, string>();
  let inEntry = false;
  let found = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      inEntry = line === '[Desktop Entry]';
      found ||= inEntry;
      continue;
    }
    const at = line.indexOf('=');
    if (!inEntry || line.startsWith('#') || at < 1) continue;
    const key = line.slice(0, at).trim();
    if (!keys.has(key)) keys.set(key, line.slice(at + 1).trim());
  }
  return found ? keys : undefined;
}

/** A base folder by the shell's own rule (`linuxBase`: the variable when it is an absolute path, else the fallback below the user's home); throws when there is no home to build it from. */
function homeBase(variable: string | undefined, env: NodeJS.ProcessEnv, home: string, fallback: readonly string[]): string {
  const base = linuxBase(variable, linuxHome(env, home), fallback);
  if (base === undefined) throw new Error(NO_HOME_MESSAGE);
  return base;
}

/** The config home: `$XDG_CONFIG_HOME` when it is an absolute path, else `~/.config`. */
export function configHome(env: NodeJS.ProcessEnv, home: string): string {
  return homeBase(env.XDG_CONFIG_HOME, env, home, ['.config']);
}

/** The data home: `$XDG_DATA_HOME` when it is an absolute path, else `~/.local/share`. */
export function dataHome(env: NodeJS.ProcessEnv, home: string): string {
  return homeBase(env.XDG_DATA_HOME, env, home, ['.local', 'share']);
}
