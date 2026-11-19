// The shell's own settings file, `desktop.json` in the data folder (design 6.2, 6.3). Plain logic: the file system comes in as a parameter,
// so a failing write is tested on a fake, and nothing here loads Electron.
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * What the shell remembers. The ports are wave 2's (design 6.2: the web's origin must not change between starts); the three switches are
 * the tray's and the network's (waves 3). A key a release does not know is ignored when reading and a key that is missing takes its
 * default, so a later release adds a setting without a migration.
 */
export interface DesktopSettings {
  webPort: number;
  workerPort: number;
  startAtSignIn: boolean;
  openOnCard: boolean;
  network: boolean;
  trayHintShown: boolean;
}

/** The first start's settings: the web on 8000 and the worker on 8001, the tray's switches as the sprint shares them. */
export const DEFAULT_SETTINGS: Readonly<DesktopSettings> = Object.freeze({
  webPort: 8000,
  workerPort: 8001,
  startAtSignIn: false,
  openOnCard: true,
  network: false,
  trayHintShown: false,
});

/** The file system calls the settings use, so a test can make one of them fail. */
export interface SettingsIo {
  readFile: (file: string) => Promise<string>;
  writeFile: (file: string, text: string) => Promise<void>;
  rename: (from: string, to: string) => Promise<void>;
  mkdir: (folder: string) => Promise<void>;
  rm: (file: string) => Promise<void>;
}

const realIo: SettingsIo = {
  readFile: (file) => readFile(file, 'utf8'),
  writeFile: (file, text) => writeFile(file, text, 'utf8'),
  rename,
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
    openOnCard: flag(parsed.openOnCard, DEFAULT_SETTINGS.openOnCard),
    network: flag(parsed.network, DEFAULT_SETTINGS.network),
    trayHintShown: flag(parsed.trayHintShown, DEFAULT_SETTINGS.trayHintShown),
  };
}

/** Whether `error` is the file system saying the file is not there. */
const isAbsent = (error: unknown): boolean => isRecord(error) && error.code === 'ENOENT';

/**
 * The settings in `file`. A file that is not there gives the defaults and is left so. A file that cannot be read, is not JSON, or is JSON
 * but not an object gives the defaults and is moved beside itself as `<file>.bad` (an earlier `.bad` is replaced), so the user's hand
 * edit is not lost under the next write. A move that fails is not an error: the defaults are used either way.
 */
export async function readSettings(file: string, io: SettingsIo = realIo): Promise<DesktopSettings> {
  let text: string;
  try {
    text = await io.readFile(file);
  } catch (error) {
    if (isAbsent(error)) return { ...DEFAULT_SETTINGS };
    await keepAsBad(file, io);
    return { ...DEFAULT_SETTINGS };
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
    await io.rename(file, `${file}.bad`);
  } catch {
    // The defaults are used whether or not the copy could be kept.
  }
}

/** The settings keys this release knows. */
const KNOWN_KEYS = new Set(Object.keys(DEFAULT_SETTINGS));

/** The keys of the file at `file` that this release does not know (a later release wrote them), or none when it cannot be read as an object. */
async function unknownKeysOf(file: string, io: SettingsIo): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await io.readFile(file));
    return isRecord(parsed) ? Object.fromEntries(Object.entries(parsed).filter(([key]) => !KNOWN_KEYS.has(key))) : {};
  } catch {
    return {};
  }
}

/** Counts the temporary files this process has named, so no two calls share a name. */
let temporaryCount = 0;

/** One write: the folder, the temporary file, the rename. Only `writeSettings` calls it, one call at a time per file. */
async function writeOnce(file: string, settings: DesktopSettings, io: SettingsIo): Promise<void> {
  const temporary = `${file}.${process.pid}.${temporaryCount++}.tmp`;
  const kept = await unknownKeysOf(file, io);
  const text = `${JSON.stringify({ ...settingsOf(settings as unknown as Record<string, unknown>), ...kept }, null, 2)}\n`;
  await io.mkdir(path.dirname(file));
  await io.writeFile(temporary, text);
  try {
    await io.rename(temporary, file);
  } catch (error) {
    await io.rm(temporary).catch(() => undefined);
    throw error;
  }
}

/** For each file, the end of the writes asked for so far; it never rejects, so a failed write does not stop the next one. */
const writing = new Map<string, Promise<void>>();

/**
 * Writes `settings` to `file`: to a temporary file beside it and then renamed over it, so a reader (or a crash) never sees half a file.
 * The folder is made. When the rename fails the temporary file is removed, the old file stays and the error is thrown.
 *
 * Calls for one file run one after another, in the order they were made (the shell saves from several handlers, such as a tray toggle
 * and a port change): each starts when the one before has finished, whether that one worked or not, so the file ends up holding the
 * last call's whole document. Each call has a temporary file of its own name. A temporary file that a process leaves when it dies
 * mid-write is never read (only `file` is) and is harmless; it stays until someone removes it.
 * Keys this release does not know, in the file as it is, are kept in what is written (a later release's setting survives an older
 * release saving); they are not read (`readSettings`).
 */
export function writeSettings(file: string, settings: DesktopSettings, io: SettingsIo = realIo): Promise<void> {
  const mine = (writing.get(file) ?? Promise.resolve()).then(() => writeOnce(file, settings, io));
  const end = mine.then(
    () => undefined,
    () => undefined,
  );
  writing.set(file, end);
  void end.then(() => {
    if (writing.get(file) === end) writing.delete(file);
  });
  return mine;
}
