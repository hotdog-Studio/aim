// AIM in the applications menu on Linux: one desktop file, `<data home>/applications/<ENTRY_NAME>.desktop`, and its icons, `<data home>/icons/hicolor/<n>x<n>/apps/<ENTRY_NAME>.png`
// in seven sizes. Plain logic: the file system, the program runner and the search for a program on PATH come in as parameters, so every case runs on any machine, and nothing here
// loads Electron.
import path from 'node:path';
import { ENTRY_NAME } from './autostart.ts';
import type { MenuEntryKind } from './bridge.ts';
import { dataHome, desktopEntryText, execArgument, readDesktopEntry, repointedText, stringValue } from './desktop-file.ts';
import type { EntrySyncFs, MenuEntryFs } from './desktop-file.ts';
import type { RunTool } from './port-holder.ts';

/** The sizes of the icon the shell ships, as the folders of the icon theme name them (`<n>x<n>`). */
export const ICON_SIZES = [16, 32, 48, 64, 128, 256, 512] as const;

/** The menu entry's file: `applications/<ENTRY_NAME>.desktop` in the data home. Throws when there is no home. */
export function menuEntryFile(env: NodeJS.ProcessEnv, home: string): string {
  return path.posix.join(dataHome(env, home), 'applications', `${ENTRY_NAME}.desktop`);
}

/** The icon of one size: `icons/hicolor/<n>x<n>/apps/<ENTRY_NAME>.png` in the data home. Throws when there is no home. */
export function iconFile(env: NodeJS.ProcessEnv, home: string, size: number): string {
  return path.posix.join(dataHome(env, home), 'icons', 'hicolor', `${size}x${size}`, 'apps', `${ENTRY_NAME}.png`);
}

/** The two settings of the shell that the menu entry reads and answers: the switch, and whether AIM ever wrote the entry (an entry that was written and is gone was deleted by hand). */
export interface MenuEntrySettings {
  menuEntry: boolean;
  menuEntryWritten: boolean;
}

export interface MenuEntryDeps {
  env: NodeJS.ProcessEnv;
  /** The user's home folder as the system gives it, for when `env` has none. */
  home: string;
  /** The file the user has (`$APPIMAGE`), or `undefined` when AIM does not run from an AppImage. */
  appImage: string | undefined;
  /** The folder that holds the shipped icons, `<n>x<n>.png` for each size. */
  iconsDir: string;
  fs: MenuEntryFs;
  /** The synchronous calls of a re-point. */
  syncFs: EntrySyncFs;
  run: RunTool;
  /** The absolute path of a program on PATH, or `undefined`. */
  find: (name: string) => Promise<string | undefined>;
  /** Where a failure that does not stop anything is reported. */
  log: (error: unknown) => void;
}

export interface MenuEntryControl {
  /** Who has the menu entry, read and changing nothing. */
  kind: () => Promise<MenuEntryKind>;
  /** The start's step: makes the files follow the settings and the AppImage; answers what the settings are now. Throws when the files cannot be changed. */
  reconcile: (settings: MenuEntrySettings) => Promise<{ kind: MenuEntryKind; settings: MenuEntrySettings }>;
  /** The switch: on writes the entry and the icons, off removes both. Throws when the files cannot be changed. */
  set: (on: boolean) => Promise<void>;
  /**
   * The AppImage was renamed (an update installed it under a new name): the lines of the entry that name the old file are written for `appImage`, at once and synchronously, only when the entry is there and starts
   * the old file as AIM wrote it. Every other line of it (the person's own keys and comments) stays. An entry that was turned off, one that starts something else and another program's entry are left as they are. The icons do not change. Throws when it cannot be written.
   */
  repoint: (appImage: string) => void;
}

/** The specification's string escapes of a value, undone: `\s` a space, `\n`, `\t`, `\r` and `\\`. Another backslash stays as it is. */
function unescapeString(value: string): string {
  const escapes: Record<string, string> = { s: ' ', n: '\n', t: '\t', r: '\r', '\\': '\\' };
  return value.replaceAll(/\\([sntr\\])/g, (_match, character: string) => escapes[character] ?? character);
}

/** The characters the Exec key's quoting puts a backslash before, inside double quotes. */
const QUOTED_CHARACTERS = '"`$\\';

/** A word that starts with a double quote, undone as "The Exec key" says: up to the closing quote, a backslash before one of the four characters dropped, `%%` read as `%`. */
function quotedWord(text: string): string {
  let word = '';
  for (let at = 1; at < text.length; at++) {
    const character = text.charAt(at);
    const next = text.charAt(at + 1);
    if (character === '"') break;
    if (character === '\\' && next !== '' && QUOTED_CHARACTERS.includes(next)) {
      word += next;
      at++;
    } else if (character === '%' && next === '%') {
      word += '%';
      at++;
    } else {
      word += character;
    }
  }
  return word;
}

/** The program of an `Exec` value (its string escapes already undone): its first word, which is in double quotes or runs to the first space. */
function execProgram(exec: string): string {
  const text = exec.trimStart();
  if (text.startsWith('"')) return quotedWord(text);
  const space = text.indexOf(' ');
  return space === -1 ? text : text.slice(0, space);
}

/** Whether the text of a desktop file starts `appImage`: its `TryExec` is the file, or its `Exec` runs the file as its program. A file with no entry group names nothing. */
function namesAppImage(text: string, appImage: string): boolean {
  const keys = readDesktopEntry(text);
  if (keys === undefined) return false;
  const tryExec = keys.get('TryExec');
  const exec = keys.get('Exec');
  return (tryExec !== undefined && unescapeString(tryExec) === appImage) || (exec !== undefined && execProgram(unescapeString(exec)) === appImage);
}

/** How long `update-desktop-database` may take. */
export const UPDATE_DATABASE_BOUND_MS = 10_000;

/** Whether the text of AIM's entry is exactly what AIM writes for `appImage`, as far as the program it starts, the file a desktop checks for (`Exec` and `TryExec`) and the window class it names (`StartupWMClass`) go. */
function isCurrent(text: string, appImage: string): boolean {
  const keys = readDesktopEntry(text);
  return keys?.get('Exec') === execArgument(appImage) && keys.get('TryExec') === stringValue(appImage) && keys.get('StartupWMClass') === ENTRY_NAME;
}

export function createMenuEntry(deps: MenuEntryDeps): MenuEntryControl {
  const { env, home, appImage, fs } = deps;

  /** Whether a desktop file of another name in the applications folder starts `file`. A file that cannot be read is skipped; a folder that cannot be listed throws. */
  async function startedElsewhere(file: string): Promise<boolean> {
    const folder = path.posix.dirname(menuEntryFile(env, home));
    const own = `${ENTRY_NAME}.desktop`;
    const names = (await fs.list(folder)).filter((name) => name.endsWith('.desktop') && name !== own);
    const answers = await Promise.all(
      names.map(async (name) => {
        try {
          const text = await fs.read(path.posix.join(folder, name));
          return text !== undefined && namesAppImage(text, file);
        } catch {
          return false;
        }
      }),
    );
    return answers.includes(true);
  }

  async function kind(): Promise<MenuEntryKind> {
    if (appImage === undefined) return 'unavailable';
    try {
      return (await startedElsewhere(appImage)) ? 'elsewhere' : 'own';
    } catch (error) {
      // What cannot be listed cannot be shown to hold another program's entry: it is AIM's own, and the writes say what is wrong.
      deps.log(error);
      return 'own';
    }
  }

  /** Tells the desktop's menu database that its folder changed, when the program that does is installed. A failure is logged: the menu catches up on its own. */
  async function refresh(folder: string): Promise<void> {
    try {
      const program = await deps.find('update-desktop-database');
      if (program !== undefined) await deps.run(program, [folder], UPDATE_DATABASE_BOUND_MS);
    } catch (error) {
      deps.log(error);
    }
  }

  /** The folders, the seven icons, then the entry: an icon that cannot be written leaves no entry that names one that is missing. */
  async function writeAll(file: string): Promise<void> {
    const entry = menuEntryFile(env, home);
    const folder = path.posix.dirname(entry);
    await fs.makeFolder(folder);
    const icons = ICON_SIZES.map((size) => ({ from: path.posix.join(deps.iconsDir, `${size}x${size}.png`), to: iconFile(env, home, size) }));
    await Promise.all(icons.map(({ to }) => fs.makeFolder(path.posix.dirname(to))));
    await Promise.all(icons.map(({ from, to }) => fs.copy(from, to)));
    await fs.write(entry, desktopEntryText({ appImage: file, autostart: false }));
    await refresh(folder);
  }

  /** The entry, then the icons. The menu database is told only when there was an entry. */
  async function removeAll(): Promise<void> {
    const entry = menuEntryFile(env, home);
    const there = (await fs.read(entry)) !== undefined;
    await fs.remove(entry);
    await Promise.all(ICON_SIZES.map((size) => fs.remove(iconFile(env, home, size))));
    if (there) await refresh(path.posix.dirname(entry));
  }

  /** The settings after the start's look at AIM's own entry. */
  async function followOwn(file: string, settings: MenuEntrySettings): Promise<MenuEntrySettings> {
    if (!settings.menuEntryWritten) {
      if (!settings.menuEntry) return settings;
      await writeAll(file);
      return { menuEntry: true, menuEntryWritten: true };
    }
    const entry = menuEntryFile(env, home);
    const text = await fs.read(entry);
    // Written and gone: the user deleted it, and that is the switch's word. It is not made again.
    if (text === undefined) return { menuEntry: false, menuEntryWritten: true };
    if (!isCurrent(text, file)) {
      await fs.write(entry, desktopEntryText({ appImage: file, autostart: false }));
      await refresh(path.posix.dirname(entry));
    }
    return { menuEntry: true, menuEntryWritten: true };
  }

  async function reconcile(settings: MenuEntrySettings): Promise<{ kind: MenuEntryKind; settings: MenuEntrySettings }> {
    const now = await kind();
    if (appImage === undefined || now === 'unavailable') return { kind: 'unavailable', settings };
    if (now === 'elsewhere') {
      // Another program shows AIM in the menu: AIM's own entry would be a second one. When that program's entry goes, AIM is the one again and adds its own as at a first start.
      await removeAll();
      return { kind: now, settings: { menuEntry: settings.menuEntry, menuEntryWritten: false } };
    }
    return { kind: now, settings: await followOwn(appImage, settings) };
  }

  async function set(on: boolean): Promise<void> {
    if (!on) return removeAll();
    if (appImage === undefined) throw new Error('AIM does not run from an AppImage, so there is no file for a menu entry to start');
    if ((await kind()) !== 'own') throw new Error("Another program manages AIM's menu entry");
    return writeAll(appImage);
  }

  function repoint(renamed: string): void {
    if (appImage === undefined || renamed === appImage) return;
    const entry = menuEntryFile(env, home);
    const text = deps.syncFs.read(entry);
    if (text === undefined || !isCurrent(text, appImage)) return;
    // Only the lines that name the old file change: the person's own keys and comments stay.
    deps.syncFs.write(entry, repointedText(text, appImage, renamed));
  }

  return { kind, reconcile, set, repoint };
}
