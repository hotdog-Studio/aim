// The updater and the shell joined: the real updater made safe, the updater's stop asked of the shell, the shell's stop answered by the updater, and the two desktop
// entries that follow a renamed AppImage. `main.ts` calls these with the real updater, shell and entries; the tests call them with fakes, so the whole chain runs without
// Electron. Nothing here loads Electron or electron-updater.
import type { InstallKind } from './install-kind.ts';
import type { InstallFiles } from './update-install.ts';
import type { Shell, ShellDeps, ShellUpdates } from './shell-types.ts';
import { nodeCleanStart, startWithoutInherited } from './update-spawn.ts';
import type { CleanStartDeps, StartsPrograms } from './update-spawn.ts';
import { createUpdates, updaterLogger } from './updates.ts';
import type { UpdateState, UpdateStop, Updates, UpdaterLike } from './updates.ts';

/**
 * How `main.ts` makes electron-updater's own updaters: the AppImage replaces itself, the installer's (and the zip's) reads the Windows release. The AppImage's has its
 * `spawnLog`, the call that starts the new file.
 */
export interface UpdaterMakers {
  appImage: () => UpdaterLike & Partial<StartsPrograms>;
  installer: () => UpdaterLike;
}

/**
 * The updater for this kind of install, set up so that only AIM installs: nothing downloads on its own (the person's switch decides), nothing installs when the app quits
 * (the shell asks for that once its server has stopped), and nothing goes back a version. Its own log lines go to AIM's log. An unpacked run has none, and a construction that
 * fails is said and the app goes on without updates. The AppImage's starts the new file with nothing of this AIM's but its standard input, output and error
 * (`update-spawn.ts`), so the updated AIM does not keep the old AppImage mounted; `cleanStart` is the test seam.
 */
export function makeUpdater(kind: InstallKind, makers: UpdaterMakers, note: (line: string) => void, cleanStart: CleanStartDeps = nodeCleanStart(note)): UpdaterLike | undefined {
  if (kind === 'unpacked') return undefined;
  try {
    const updater = kind === 'appimage' ? appImageUpdater(makers.appImage(), cleanStart, note) : makers.installer();
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.allowDowngrade = false;
    updater.logger = updaterLogger(note);
    return updater;
  } catch (error) {
    note(`aim: update: the updater could not be made: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/**
 * The AppImage's updater, with the file its install moves made changeable (`installFrom`: AIM puts a copy beside the AppImage when the download is on another file system)
 * and its start of the new file changed by `startWithoutInherited`. Each is said when the updater has nothing to change.
 */
function appImageUpdater(updater: UpdaterLike & Partial<StartsPrograms>, cleanStart: CleanStartDeps, note: (line: string) => void): UpdaterLike {
  if ('installerPath' in updater) {
    updater.installFrom = (file) => {
      // `installerPath` is a getter of the updater's class (the file the install moves): an own property of the updater answers in its place, and deleting it puts the class's back.
      if (file === undefined) delete (updater as { installerPath?: unknown }).installerPath;
      else Object.defineProperty(updater, 'installerPath', { configurable: true, get: () => file });
    };
  } else {
    note('aim: update: the updater has no installerPath: an update downloaded to another disk than the AppImage is not installed');
  }
  if (typeof updater.spawnLog === 'function') return startWithoutInherited(updater as UpdaterLike & StartsPrograms, cleanStart);
  note('aim: update: the updater has no spawnLog: the new AppImage would inherit what this AIM holds, and may keep this AppImage mounted');
  return updater;
}

/** What the updater needs of the shell: the person's two asks, each through the question Quit asks while an import runs. */
export type UpdateShell = Pick<Shell, 'quit' | 'restartToUpdate'>;

/** One of the two desktop entries (the menu's, the sign-in's) that point at the AppImage file. */
export interface RepointableEntry {
  repoint?: (appImage: string) => void;
}

export interface UpdateWiring {
  kind: InstallKind;
  updater: UpdaterLike | undefined;
  settings: () => { autoUpdate: boolean };
  writable: (target: string) => boolean;
  /** The file system calls that look at the downloaded AppImage and copy it beside the old one. */
  files: InstallFiles;
  /** The two entries, each followed on its own: a failure of one is logged and the other still follows. */
  entries: readonly (RepointableEntry | undefined)[];
  /** The shell, asked for when it is needed (it is made after the updater). */
  shell: () => UpdateShell;
  openExternal: (url: string) => void;
  setTimer: (fn: () => void, ms: number) => () => void;
  now: () => number;
  /** One line of the log. */
  note: (line: string) => void;
  /** A failure that changes nothing else. */
  logError: (error: unknown) => void;
  env: NodeJS.ProcessEnv;
  pid: number;
}

/** The parts of the shell's dependencies that are the updater's. */
export type UpdateShellDeps = Required<Pick<ShellDeps, 'installUpdate' | 'onRunning' | 'onEnded'>>;

/**
 * The updater, and the three calls the shell makes of it: it is told the app runs, it installs once the server has stopped, and it is put away at the end. The updater's own
 * stop goes to the shell as the person's own ask: a restart to update through `restartToUpdate`, and (the test switch) a quit through `quit`. The `view` is what the shell is
 * given to show the updater: its state and two steps, and the means to hear every change of the state (a listener that fails is logged and the others still hear it).
 */
export function wireUpdates(parts: UpdateWiring): { updates: Updates; view: ShellUpdates; shellDeps: UpdateShellDeps } {
  const stopShell = (after: UpdateStop): void => {
    const shell = parts.shell();
    void (after === 'quit' ? shell.quit() : shell.restartToUpdate());
  };
  const listeners = new Set<(state: UpdateState) => void>();
  const updates = createUpdates({
    kind: parts.kind,
    updater: parts.updater,
    settings: parts.settings,
    requestStop: stopShell,
    writable: parts.writable,
    files: parts.files,
    // The AppImage was renamed: both entries follow, each on its own, before the updater starts the new file.
    repoint: (appImage) => {
      for (const entry of parts.entries) {
        try {
          entry?.repoint?.(appImage);
        } catch (error) {
          parts.logError(error);
        }
      }
    },
    openExternal: parts.openExternal,
    setTimer: parts.setTimer,
    now: parts.now,
    log: parts.note,
    onState: (state) => {
      for (const listener of listeners) {
        try {
          listener(state);
        } catch (error) {
          parts.logError(error);
        }
      }
    },
    env: parts.env,
    pid: parts.pid,
  });
  const view: ShellUpdates = {
    state: () => updates.state(),
    check: () => updates.check(),
    act: () => updates.act(),
    onChange: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    updates,
    view,
    shellDeps: {
      installUpdate: (restart) => updates.installAfterStop(restart),
      onRunning: () => updates.start(),
      onEnded: () => updates.dispose(),
    },
  };
}
