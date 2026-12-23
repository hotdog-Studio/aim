// The desktop files AIM writes on Linux: one text for the start-at-sign-in entry and the applications-menu entry (they differ by two things), the way a
// desktop file is read back, and the config and data folders the files go in. Plain logic: the file system comes in as `EntryFs`, so the cases run on any
// machine, and nothing here loads Electron.
//
// The format is the Desktop Entry Specification's: `[Desktop Entry]`, `Key=Value` lines, the string escapes in every value, and for `Exec` its own quoting
// ("The Exec key"). The entry names `$APPIMAGE`, the file the user has, and never the program that runs, which sits inside the AppImage's temporary mount.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { ENTRY_NAME, HIDDEN_ARGUMENT } from './autostart.ts';
import { NO_HOME_MESSAGE, linuxBase, linuxHome } from './paths.ts';

/** The file system calls of an entry file. `read` answers `undefined` for a file that is not there and throws for any other failure; `remove` is no error for a file that is not there. */
export interface EntryFs {
  read: (file: string) => Promise<string | undefined>;
  write: (file: string, text: string) => Promise<void>;
  remove: (file: string) => Promise<void>;
  /** Makes the folder and the ones above it that are missing. */
  makeFolder: (folder: string) => Promise<void>;
}

/** The real file system. */
export const nodeEntryFs: EntryFs = {
  read: async (file) => {
    try {
      return await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  },
  write: (file, text) => writeFile(file, text, 'utf8'),
  remove: (file) => rm(file, { force: true }),
  makeFolder: async (folder) => {
    await mkdir(folder, { recursive: true });
  },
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
 * ends with `X-GNOME-Autostart-enabled=true`; the applications-menu entry has neither. `TryExec` lets a desktop skip the entry once the AppImage is gone.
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
    'StartupWMClass=AIM',
    ...(autostart ? ['X-GNOME-Autostart-enabled=true'] : []),
    '',
  ].join('\n');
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
