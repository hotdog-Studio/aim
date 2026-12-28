// The shell's own settings file, `desktop.json` in the data folder. Plain logic: the file system comes in as a parameter,
// so a failing write is tested on a fake, and nothing here loads Electron.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { renameOnce, renameRetry, retryRefused, waitFor } from './rename-retry.ts';

/**
 * What the shell remembers. The ports are remembered (the web's origin must not change between starts); the switches `startAtSignIn`, `showWindowAtSignIn`
 * and `openOnCard` are the tray's, and `otherDevices` is the shell's own: it is written only by the shell, after the native question, and the page
 * cannot set it (`PAGE_SETTINGS`), nor `menuEntryWritten`. The key `network` of an earlier build is not a setting any more: a file that still holds it keeps it as
 * a key this release does not know, and nothing reads it. A key a release does not know is ignored when reading and a key that is missing takes
 * its default, so a later release adds a setting without a migration.
 */
export interface DesktopSettings {
  webPort: number;
  workerPort: number;
  startAtSignIn: boolean;
  /** A start at sign-in shows the window instead of staying in the tray. Used only while `startAtSignIn` is on. */
  showWindowAtSignIn: boolean;
  openOnCard: boolean;
  otherDevices: boolean;
  trayHintShown: boolean;
  /** AIM is in the applications menu (Linux): the switch in Settings. The page may set it; the shell makes the entry follow. */
  menuEntry: boolean;
  /** AIM has written its menu entry once. An entry that was written and is gone was deleted by hand, and is not made again. Written only by the shell. */
  menuEntryWritten: boolean;
  /** The app downloads an update by itself and installs it at the next quit or restart. Off: the update is only offered. The pane's switch is the page's; the shell reads it at each decision. */
  autoUpdate: boolean;
  /** While an import runs the shell keeps the computer from going to sleep on its idle timer (the screen may still turn off). The pane's switch is the page's; the shell reads it at each change of the activity. */
  keepAwake: boolean;
}

/** The first start's settings: the web on 8000 and the worker on 8001, the tray's switches as the sprint shares them. */
export const DEFAULT_SETTINGS: Readonly<DesktopSettings> = Object.freeze({
  webPort: 8000,
  workerPort: 8001,
  startAtSignIn: false,
  showWindowAtSignIn: false,
  openOnCard: true,
  otherDevices: false,
  trayHintShown: false,
  menuEntry: true,
  menuEntryWritten: false,
  autoUpdate: true,
  keepAwake: true,
});

/**
 * The file system calls the settings use, so a test can make one of them fail. `move` is one try at putting a file in place: the settings
 * retry a refusal of it, and of a read, as the worker does (rename-retry.ts), waiting through `wait`.
 */
export interface SettingsIo {
  readFile: (file: string) => Promise<string>;
  writeFile: (file: string, text: string) => Promise<void>;
  move: (from: string, to: string) => Promise<void>;
  mkdir: (folder: string) => Promise<void>;
  rm: (file: string) => Promise<void>;
  /** Waits `ms` milliseconds between two tries; the real one when missing. */
  wait?: (ms: number) => Promise<void>;
}

const realIo: SettingsIo = {
  readFile: (file) => readFile(file, 'utf8'),
  writeFile: (file, text) => writeFile(file, text, 'utf8'),
  move: renameOnce,
  mkdir: async (folder) => {
    await mkdir(folder, { recursive: true });
  },
  rm: (file) => rm(file, { force: true }),
};

/** The first port a user program may take; below it are the system's. */
const FIRST_PORT = 1024;
const LAST_PORT = 65_535;

const isPort = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= FIRST_PORT && value <= LAST_PORT;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The setting `value` when it is a true or false, else the default. */
const flag = (value: unknown, fallback: boolean): boolean => (typeof value === 'boolean' ? value : fallback);

/**
 * The settings in a parsed file: every key that is there and right, the default for every other. The two ports are one pair: both must
 * be ports and different, else both are the defaults (a half-valid pair would hand the worker the web's port).
 */
function settingsOf(parsed: Record<string, unknown>): DesktopSettings {
  const pair = isPort(parsed.webPort) && isPort(parsed.workerPort) && parsed.webPort !== parsed.workerPort;
  return {
    webPort: pair ? (parsed.webPort as number) : DEFAULT_SETTINGS.webPort,
    workerPort: pair ? (parsed.workerPort as number) : DEFAULT_SETTINGS.workerPort,
    startAtSignIn: flag(parsed.startAtSignIn, DEFAULT_SETTINGS.startAtSignIn),
    showWindowAtSignIn: flag(parsed.showWindowAtSignIn, DEFAULT_SETTINGS.showWindowAtSignIn),
    openOnCard: flag(parsed.openOnCard, DEFAULT_SETTINGS.openOnCard),
    otherDevices: flag(parsed.otherDevices, DEFAULT_SETTINGS.otherDevices),
    trayHintShown: flag(parsed.trayHintShown, DEFAULT_SETTINGS.trayHintShown),
    menuEntry: flag(parsed.menuEntry, DEFAULT_SETTINGS.menuEntry),
    menuEntryWritten: flag(parsed.menuEntryWritten, DEFAULT_SETTINGS.menuEntryWritten),
    autoUpdate: flag(parsed.autoUpdate, DEFAULT_SETTINGS.autoUpdate),
    keepAwake: flag(parsed.keepAwake, DEFAULT_SETTINGS.keepAwake),
  };
}

/** Whether `error` is the file system saying the file is not there. */
const isAbsent = (error: unknown): boolean => isRecord(error) && error.code === 'ENOENT';

/**
 * The settings file could not be READ (not: it was read and was not usable). A scanner may hold the file for a moment, or it may be a
 * folder or refused to this user. Nothing was moved and nothing was changed; the shell must not go on with defaults, because the next
 * save would put them over the user's real settings (the remembered ports are the page's origin). `cause` is the system's error, which
 * is logged and never shown to the page.
 */
export class SettingsReadError extends Error {
  readonly file: string;

  constructor(file: string, cause: unknown) {
    super(`The settings file could not be read: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'SettingsReadError';
    this.file = file;
  }
}

/**
 * The settings in `file`, by three cases. A file that is not there gives the defaults and is left so. A file that is read but is not
 * usable (not JSON, or JSON that is not an object) gives the defaults and is moved beside itself as `<file>.bad` (an earlier `.bad` is
 * replaced), so the user's hand edit is not lost under the next write; a move that fails is not an error. A file that could NOT be read
 * is asked again on the rename's schedule (EPERM, EBUSY and EACCES, six retries over about a second), and when it still cannot be read,
 * or fails for another reason (a folder in its place), this throws a `SettingsReadError`: the file is never moved aside and the defaults
 * are never returned for it.
 */
export async function readSettings(file: string, io: SettingsIo = realIo): Promise<DesktopSettings> {
  let text: string;
  try {
    text = await retryRefused(() => io.readFile(file), io.wait ?? waitFor);
  } catch (error) {
    if (isAbsent(error)) return { ...DEFAULT_SETTINGS };
    throw new SettingsReadError(file, error);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not JSON (empty, cut short, hand-edited wrongly): kept beside, below.
  }
  if (!isRecord(parsed)) {
    await keepAsBad(file, io);
    return { ...DEFAULT_SETTINGS };
  }
  return settingsOf(parsed);
}

/** Moves an unusable settings file to `<file>.bad`; says nothing when that cannot be done. */
async function keepAsBad(file: string, io: SettingsIo): Promise<void> {
  try {
    await renameRetry(file, `${file}.bad`, { rename: io.move, wait: io.wait });
  } catch {
    // The defaults are used whether or not the copy could be kept.
  }
}

/** The settings keys this release knows. */
const KNOWN_KEYS = new Set(Object.keys(DEFAULT_SETTINGS));

/** Whether two documents say the same thing: every key this release knows is equal. */
export function sameSettings(a: DesktopSettings, b: DesktopSettings): boolean {
  return (Object.keys(DEFAULT_SETTINGS) as Array<keyof DesktopSettings>).every((key) => a[key] === b[key]);
}

/**
 * The keys of the file at `file` that this release does not know (a later release wrote them). A file that is not there, is not valid
 * JSON, or is not an object has none: it is written over. A read that is refused for a moment (a scanner holds the file) is retried on
 * the rename's schedule; one that still fails, or fails for any other reason, throws, so the write fails and a later release's keys are
 * never dropped because a read was refused.
 */
async function unknownKeysOf(file: string, io: SettingsIo): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await retryRefused(() => io.readFile(file), io.wait ?? waitFor);
  } catch (error) {
    if (isAbsent(error)) return {};
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  return isRecord(parsed) ? Object.fromEntries(Object.entries(parsed).filter(([key]) => !KNOWN_KEYS.has(key))) : {};
}

/** Counts the temporary files this process has named, so no two calls share a name. */
let temporaryCount = 0;

/** One write: the folder, the temporary file, the rename. Only `writeSettings` calls it, one call at a time per file. */
async function writeOnce(file: string, settings: DesktopSettings, io: SettingsIo): Promise<void> {
  const temporary = `${file}.${process.pid}.${temporaryCount++}.tmp`;
  const kept = await unknownKeysOf(file, io);
  const text = `${JSON.stringify({ ...settingsOf(settings as unknown as Record<string, unknown>), ...kept }, null, 2)}\n`;
  await io.mkdir(path.dirname(file));
  try {
    await io.writeFile(temporary, text);
    await renameRetry(temporary, file, { rename: io.move, wait: io.wait });
  } catch (error) {
    await io.rm(temporary).catch(() => undefined);
    throw error;
  }
}

/** For each file, the end of the writes asked for so far; it never rejects, so a failed write does not stop the next one. */
const writing = new Map<string, Promise<void>>();

/**
 * The queue a file belongs to: its resolved path, so a relative and an absolute spelling, or one with `..` in it, share a queue. A path
 * that is written the Windows way (a drive letter, or a UNC name) is also folded to lower case, because Windows tells `Desktop.json` and
 * `desktop.json` as one file; any other path keeps its case, because on Linux they are two. The module is given no platform, so the case
 * is read from the shape of the resolved path itself (`resolve` is the host's, and a test passes the Windows one). Two spellings that are one
 * file but not one path (an extended-length `\\?\` name, a link, a junction, an 8.3 short name) get a queue each: the shell always passes
 * one spelling, `plan.paths.settingsFile`, so this does not arise there.
 */
export function queueKey(file: string, resolve: (target: string) => string = path.resolve): string {
  const resolved = resolve(file);
  return /^(?:[A-Za-z]:\\|\\\\)/.test(resolved) ? resolved.toLowerCase() : resolved;
}

/**
 * Writes `settings` to `file`: to a temporary file beside it and then renamed over it, so a reader (or a crash) never sees half a file.
 * The folder is made. A refused rename is retried as the worker's are (`renameRetry`: EPERM, EBUSY and EACCES, six retries over about a
 * second: a scanner or the indexer holds the file for a moment). When the write or the rename fails for good the temporary file is
 * removed, the old file stays and the error is thrown.
 *
 * Calls for one file run one after another, in the order they were made (the shell saves from several handlers, such as a tray toggle
 * and a port change): each starts when the one before has finished, whether that one worked or not, so the file ends up holding the
 * last call's whole document. Each call has a temporary file of its own name. A temporary file that a process leaves when it dies
 * mid-write is never read (only `file` is) and is harmless; it stays until someone removes it.
 * Keys this release does not know, in the file as it is, are kept in what is written (a later release's setting survives an older
 * release saving); they are not read (`readSettings`).
 */
export function writeSettings(file: string, settings: DesktopSettings, io: SettingsIo = realIo): Promise<void> {
  const key = queueKey(file);
  const mine = (writing.get(key) ?? Promise.resolve()).then(() => writeOnce(file, settings, io));
  const end = mine.then(
    () => undefined,
    () => undefined,
  );
  writing.set(key, end);
  void end.then(() => {
    if (writing.get(key) === end) writing.delete(key);
  });
  return mine;
}
