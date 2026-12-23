// Whether this Linux desktop has a tray to put an icon in. A tray is a status notifier host: the program that owns the name
// `org.kde.StatusNotifierWatcher` on the session bus (the desktop's panel, or an extension of it). Without one an icon goes nowhere, so AIM makes no tray and closing its
// window quits it. Plain logic: the programs run through an injected runner and are found by an injected finder; nothing here loads Electron.
import type { RunTool } from './port-holder.ts';

/** How long each of the two programs may take to answer. A session bus answers at once; this only bounds a wedged one. */
export const TRAY_HOST_ASK_BOUND_MS = 2000;
/** A start the sign-in entry made asks this often, and for this long, because the panel may start after AIM does. */
export const TRAY_HOST_RETRY_MS = 1000;
export const TRAY_HOST_WAIT_MS = 20_000;

/** The two lines the shell logs once, after the asking is done. */
export const TRAY_HOST_ANSWERED_LINE = 'tray: a tray host answered';
export const NO_TRAY_HOST_LINE = 'tray: no tray host on this desktop; closing the window quits AIM';

const WATCHER_NAME = 'org.kde.StatusNotifierWatcher';
const BUS_NAME = 'org.freedesktop.DBus';
const BUS_PATH = '/org/freedesktop/DBus';
const HAS_OWNER = 'org.freedesktop.DBus.NameHasOwner';

/** Runs `name` (found on PATH) with `args`; its output when it ran and exited well, `undefined` when it is not installed, failed or was cut at its bound. */
async function output(run: RunTool, find: (name: string) => Promise<string | undefined>, name: string, args: string[]): Promise<string | undefined> {
  try {
    const file = await find(name);
    return file === undefined ? undefined : await run(file, args, TRAY_HOST_ASK_BOUND_MS);
  } catch {
    return undefined;
  }
}

/**
 * Whether anything owns the status notifier watcher's name on the session bus. `dbus-send` is asked first (true on `boolean true`), then `gdbus` (true on `(true,)`).
 * A program that is not installed, fails or runs past its bound did not answer; when neither says true the answer is false. `find` gives a program's absolute path.
 */
export async function trayHostPresent(run: RunTool, find: (name: string) => Promise<string | undefined>): Promise<boolean> {
  const dbusSend = await output(run, find, 'dbus-send', ['--session', '--print-reply', `--dest=${BUS_NAME}`, BUS_PATH, HAS_OWNER, `string:${WATCHER_NAME}`]);
  if (dbusSend?.includes('boolean true') === true) return true;
  const gdbus = await output(run, find, 'gdbus', ['call', '--session', '--dest', BUS_NAME, '--object-path', BUS_PATH, '--method', HAS_OWNER, WATCHER_NAME]);
  return gdbus?.includes('(true,)') === true;
}

export interface TrayHostWait {
  /** The start is the sign-in entry's (`--hidden`): the host is asked every second for up to 20 seconds. Otherwise it is asked once. */
  hidden: boolean;
  sleep: (ms: number) => Promise<void>;
  /** A clock in milliseconds that cannot go backwards. */
  now: () => number;
}

/** Asks `present` until it says true; a hidden start keeps asking each second until 20 seconds have passed since it began, any other start asks once. */
export function waitForTrayHost(present: () => Promise<boolean>, options: TrayHostWait): Promise<boolean> {
  const began = options.now();
  const ask = async (): Promise<boolean> => {
    if (await present()) return true;
    if (!options.hidden || options.now() - began >= TRAY_HOST_WAIT_MS) return false;
    await options.sleep(TRAY_HOST_RETRY_MS);
    return ask();
  };
  return ask();
}
