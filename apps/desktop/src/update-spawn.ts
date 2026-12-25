// What the new AppImage inherits when the updater starts it after an update: this AIM's standard input, output and error (as electron-updater gives them, all three on
// /dev/null) and no other descriptor of this process. Plain logic: the descriptor table and the opening of /dev/null come in as parameters, and nothing here loads Electron.
//
// Why. The AppImage's runtime keeps its mount alive through a pipe it makes without close-on-exec: its FUSE server writes to the pipe, and unmounts and ends once no
// process holds the pipe's read end any more. The runtime starts AIM with that read end still open (and the mount's folder open at descriptor 1023), so AIM holds it.
// electron-updater starts the new AppImage with a plain `spawn` (stdio "ignore", detached), and a spawn closes nothing but what it is told: the new runtime, its FUSE server,
// the new AIM and everything it starts would inherit the old read end, and the old AppImage would stay mounted (its deleted file's space with it) for as long as the new
// AIM runs. So each descriptor above 2 that this process holds without close-on-exec is replaced in the child by /dev/null (a spawn `dup2`s a descriptor number given in
// its stdio onto that place). The updated AIM then does not keep the old AppImage mounted: the old mount ends with the old AIM's last process. The shell's own
// descriptors are left open here: the running AIM's files are on that mount.
import { closeSync, openSync, readFileSync, readdirSync } from 'node:fs';

/** The flag of a descriptor that is closed when the process runs another program (`O_CLOEXEC`, as `/proc/<pid>/fdinfo/<fd>`'s `flags:` line gives it, in octal). */
export const O_CLOEXEC = 0o2000000;

/** What this process's descriptor table says: the open descriptors' numbers, and one descriptor's flags (undefined when it is no longer open or cannot be read). */
export interface DescriptorTable {
  list: () => readonly string[];
  flags: (fd: number) => number | undefined;
}

/** The flags of a `/proc/<pid>/fdinfo/<fd>` text (its `flags:` line is octal), or undefined when it has none. */
export function flagsOf(fdinfo: string): number | undefined {
  const found = /^flags:\s*([0-7]+)\s*$/m.exec(fdinfo);
  return found === null ? undefined : Number.parseInt(found[1], 8);
}

/** The descriptors above 2 that a program this process starts would inherit (open, without close-on-exec), lowest first. A table that cannot be read has none. */
export function inheritedDescriptors(table: DescriptorTable): number[] {
  let names: readonly string[];
  try {
    names = table.list();
  } catch {
    return [];
  }
  const fds = names.filter((name) => /^\d+$/.test(name)).map(Number).filter((fd) => fd > 2);
  return fds.filter((fd) => {
    const flags = table.flags(fd);
    return flags !== undefined && (flags & O_CLOEXEC) === 0;
  }).sort((a, b) => a - b);
}

/** A spawn's stdio that gives the child 0, 1 and 2 on /dev/null ("ignore", as electron-updater's own) and `devNull` in the place of each descriptor of `inherited`. */
export function stdioWithout(inherited: readonly number[], devNull: number): (number | 'ignore')[] {
  const highest = Math.max(2, ...inherited);
  return Array.from({ length: highest + 1 }, (_, fd) => (fd > 2 && inherited.includes(fd) ? devNull : 'ignore'));
}

/** The part of electron-updater's updater that starts a program (`BaseUpdater.spawnLog`: `spawn(cmd, args, { stdio, env, detached: true })`, then `unref`). */
export interface StartsPrograms {
  spawnLog: (cmd: string, args?: string[], env?: unknown, stdio?: unknown) => Promise<boolean>;
}

export interface CleanStartDeps {
  table: DescriptorTable;
  /** Opens /dev/null for reading and writing (with close-on-exec, as Node opens every file). */
  openDevNull: () => number;
  close: (fd: number) => void;
  /** One line of AIM's log. */
  note: (line: string) => void;
}

/**
 * Makes `updater` start the new AppImage with nothing of this process's but its standard input, output and error. Only the form electron-updater's AppImage install uses is
 * changed (stdio left to its default, "ignore"); the program, its arguments, its environment (`APPIMAGE_SILENT_INSTALL` and the restart variable), the detached child and the
 * updater's own line are as before. A table that cannot be read, or a /dev/null that cannot be opened, is said and the start goes on as before; so does a clean start that
 * fails (it throws, or its promise rejects): it is said and the start is made again with the caller's own stdio, and only that second failure is passed on.
 */
export function startWithoutInherited<T extends StartsPrograms>(updater: T, deps: CleanStartDeps): T {
  const original = updater.spawnLog.bind(updater);
  updater.spawnLog = (cmd, args, env, stdio) => {
    if (stdio !== undefined && stdio !== 'ignore') return original(cmd, args, env, stdio);
    const inherited = inheritedDescriptors(deps.table);
    if (inherited.length === 0) return original(cmd, args, env, stdio);
    let devNull: number;
    try {
      devNull = deps.openDevNull();
    } catch (error) {
      deps.note(`aim: update: /dev/null could not be opened, so the new AppImage inherits descriptors ${inherited.join(', ')}: ${error instanceof Error ? error.message : String(error)}`);
      return original(cmd, args, env, stdio);
    }
    deps.note(`aim: update: the new AppImage gets /dev/null in place of this AIM's descriptors ${inherited.join(', ')}, so it does not keep this AppImage mounted`);
    // A start that cannot be made with that many descriptors (the limit of open files is low) is made once more the plain way: the old AIM would otherwise quit with no new one
    // started. The failure of a spawn arrives as the promise's rejection, on the next tick, before the updater's own quit.
    const plain = (error: unknown): Promise<boolean> => {
      deps.note(`aim: update: the clean start failed (${error instanceof Error ? error.message : String(error)}): starting the new AppImage the plain way`);
      return original(cmd, args, env, stdio);
    };
    const closeDevNull = (): void => {
      try {
        deps.close(devNull);
      } catch {
        // A descriptor that will not close changes nothing for the child.
      }
    };
    let started: Promise<boolean>;
    try {
      // The spawn happens inside this call (the updater's promise starts it at once), so /dev/null is closed here once the child has its copies.
      started = original(cmd, args, env, stdioWithout(inherited, devNull));
    } catch (error) {
      closeDevNull();
      return plain(error);
    }
    closeDevNull();
    return started.catch(plain);
  };
  return updater;
}

/** This process's descriptor table, from /proc/self (Linux). */
export const procSelfTable: DescriptorTable = {
  list: () => readdirSync('/proc/self/fd'),
  flags: (fd) => {
    try {
      return flagsOf(readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'));
    } catch {
      return undefined;
    }
  },
};

/** The real calls. */
export const nodeCleanStart = (note: (line: string) => void): CleanStartDeps => ({
  table: procSelfTable,
  openDevNull: () => openSync('/dev/null', 'r+'),
  close: (fd) => closeSync(fd),
  note,
});
