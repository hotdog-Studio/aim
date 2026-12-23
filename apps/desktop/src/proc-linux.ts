// The Linux shell's way into /proc. `realProcFs` is the only code of the shell that touches /proc; everything else takes a `ProcFs`, so each rule is tested on made-up files on both
// machines. The parsers and readers here are small and only read: what to make of the answers (the lock's holder, a leftover server on the port) is decided by their callers.
import { readFile, readdir, readlink, realpath } from 'node:fs/promises';

/** The parts of /proc a caller reads. Each rejects, with the error's `code`, when the kernel will not answer (no such process, not allowed). */
export interface ProcFs {
  /** The text of a file. */
  readText: (path: string) => Promise<string>;
  /** What a link points at (`/proc/<pid>/exe`, `/proc/<pid>/ns/mnt`). */
  readLink: (path: string) => Promise<string>;
  /** The names in a folder. */
  list: (path: string) => Promise<string[]>;
  /** The real path of a file, every link followed (this install's Node may be reached through a link). */
  realPath: (path: string) => Promise<string>;
}

/** The real /proc. */
export const realProcFs: ProcFs = {
  readText: (path) => readFile(path, 'utf8'),
  readLink: (path) => readlink(path),
  list: (path) => readdir(path),
  realPath: (path) => realpath(path),
};

/**
 * What /proc/<pid>/stat says that matters here: the state letter, the parent and the start time in clock ticks since boot (field 22). The program's name (field 2) sits in brackets
 * and may hold spaces and brackets, so the fields are counted from after the LAST closing bracket, where field 3 (the state) comes first. Undefined for text that is not a stat line.
 */
export function parseStat(text: string): { state: string; ppid: number; startTicks: number } | undefined {
  const close = text.lastIndexOf(')');
  if (close < 0) return undefined;
  const fields = text.slice(close + 1).trim().split(/\s+/);
  const [state, parent] = fields;
  const start = fields[19];
  if (state === undefined || parent === undefined || !/^\d+$/.test(parent) || start === undefined || !/^\d+$/.test(start)) return undefined;
  const startTicks = Number(start);
  return Number.isSafeInteger(startTicks) ? { state, ppid: Number(parent), startTicks } : undefined;
}

/**
 * The owner of a process from /proc/<pid>/status: its user id as text when the real and the effective user are the same (`"1000"`), `"real:effective"` when they are not (`"1000:0"`).
 * Undefined when the text has no `Uid:` line of two numbers at least.
 */
export function parseStatus(text: string): { uid: string } | undefined {
  const match = /^Uid:\s+(\d+)\s+(\d+)/m.exec(text);
  const real = match?.[1];
  const effective = match?.[2];
  if (real === undefined || effective === undefined) return undefined;
  return { uid: real === effective ? real : `${real}:${effective}` };
}

/** Whether `pid` can be part of a path of /proc: a positive whole number, so nothing else is ever made into a file name. */
const isPid = (pid: number): boolean => Number.isSafeInteger(pid) && pid > 0;

/**
 * The environment a process was started with (/proc/<pid>/environ: NUL-ended `NAME=value` entries), the first of a name given twice winning as it does for the program itself.
 * An entry with no name or no `=` is left out. Undefined when the file cannot be read (another user's process, a process that has gone) or `pid` is no process id.
 */
export async function environOf(proc: ProcFs, pid: number): Promise<ReadonlyMap<string, string> | undefined> {
  if (!isPid(pid)) return undefined;
  let text: string;
  try {
    text = await proc.readText(`/proc/${pid}/environ`);
  } catch {
    return undefined;
  }
  const env = new Map<string, string>();
  for (const entry of text.split('\0')) {
    const split = entry.indexOf('=');
    if (split <= 0) continue;
    const name = entry.slice(0, split);
    if (!env.has(name)) env.set(name, entry.slice(split + 1));
  }
  return env;
}

/** The kernel's boot id: it changes at every boot of the host, and a container sees the host's. Undefined when it cannot be read or is empty. */
export async function bootIdOf(proc: ProcFs): Promise<string | undefined> {
  try {
    return (await proc.readText('/proc/sys/kernel/random/boot_id')).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** The mount and the pid namespace of a process (the links /proc/<pid>/ns/mnt and /ns/pid): equal text is the same namespace. Undefined when either cannot be read or `pid` is no process id. */
export async function namespacesOf(proc: ProcFs, pid: number): Promise<{ mnt: string; pid: string } | undefined> {
  if (!isPid(pid)) return undefined;
  try {
    const [mnt, pidNamespace] = await Promise.all([proc.readLink(`/proc/${pid}/ns/mnt`), proc.readLink(`/proc/${pid}/ns/pid`)]);
    return { mnt, pid: pidNamespace };
  } catch {
    return undefined;
  }
}
