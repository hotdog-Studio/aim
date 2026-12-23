// The shell's one reader of the config folder's lock (`aim.lock`): whether a live AIM holds it. the wait for a previous run, `AIM.exe --quit` and the port module's judgement
// of a leftover all ask it. It decides with the WORKER's own evidence, in the worker's own order (`heldBy` in apps/worker/src/config-dir.ts, which the shell cannot import;
// this is its copy, as `rename-retry.ts` copies the worker's retry, and `lock-reader.test.ts` reads the worker's source so the two cannot drift):
//   1. the pid must be alive, or the lock is stale;
//   2. a lock that says `proof: "pipe"` and names a token: ask the pipe (Windows: `\\.\pipe\aim-lock-<token>`; Linux: the socket `<tmp>/aim-lock-<token>.sock`): an answer means held, and
//      nobody listening means the holder is gone, whatever its pid says (a pid that any program may have taken since a crash, a power loss or a killed worker). A token that is not
//      the shape of a random UUID is never made into a pipe name: that lock counts as held without asking any pipe;
//   3. another boot id than this machine's: stale (Linux: the lock carries `bootId`, the kernel's own);
//   4. two known start times (`procStart` against the pid's own now, from /proc): equal means held, different means the pid was taken by another process;
//   5. the same boot id: held (the wall clock is not asked);
//   6. only then the lock's `started` against the machine's boot, with the worker's slack: before it means stale.
// A Linux worker passes no pipe proof, so its lock reaches rules 3 to 6; the pipe rule is kept for the same record on either system.
// What the worker does with a lock it cannot read (it waits for a young one and takes an old one over) the shell does not: an unreadable or garbled lock counts as HELD, so
// the shell never starts beside, and the installer never overwrites under, an AIM it could not rule out. The probes come in as parameters; a probe that is missing is "no evidence".
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { DesktopPlatform } from './paths.ts';

/** A lock whose `started` is earlier than the machine's boot by more than this is no running AIM's (`BOOT_SLACK_MS` of the worker's config-dir.ts). */
export const BOOT_SLACK_MS = 10 * 60_000;

/** How long a holder's pipe may take to answer before it counts as answering: a busy PC is not a dead holder (`PROOF_TIMEOUT_MS` of the worker's config-dir.ts). */
export const PROOF_TIMEOUT_MS = 2000;

/** The shape of a token as `randomUUID()` makes it: the only tokens the worker writes, and the only ones that are turned into a pipe's name here. */
const TOKEN_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The name a holder listens on for its lock's token: a named pipe on Windows, a socket file in the temp folder on Linux (`lockPipeName` of the worker's config-dir.ts). */
export const lockPipeName = (token: string, platform: DesktopPlatform): string =>
  platform === 'win32' ? String.raw`\\.\pipe\aim-lock-` + token : path.join(os.tmpdir(), `aim-lock-${token}.sock`);

/** Whether something listens on `name`: false only when nothing does (ENOENT); an access error, a busy pipe and silence are answers (`somethingListensOn` of the worker). */
export function somethingListensOn(name: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(name);
    const timer = setTimeout(() => done(true), PROOF_TIMEOUT_MS);
    function done(answered: boolean): void {
      clearTimeout(timer);
      socket.destroy();
      resolve(answered);
    }
    socket.once('connect', () => done(true));
    socket.once('error', (e: NodeJS.ErrnoException) => done(e.code !== 'ENOENT'));
  });
}

/** What a lock file says (`Holder` of the worker's config-dir.ts). */
interface Holder {
  pid: number;
  started?: string;
  procStart?: string;
  bootId?: string;
  token?: string;
  proof?: string;
}

/** What the lock says; undefined when its text is not `{ pid, ... }` with a positive integer pid (`holderOf` of the worker). */
function holderOf(text: string): Holder | undefined {
  try {
    const raw = JSON.parse(text) as Record<string, unknown> | null;
    const pid = raw?.pid;
    if (raw === null || typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return undefined;
    const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
    return { pid, started: str(raw.started), procStart: str(raw.procStart), bootId: str(raw.bootId), token: str(raw.token), proof: str(raw.proof) };
  } catch {
    return undefined;
  }
}

/** The token the lock's text names (every acquisition writes one); undefined when the text is not a lock or names none. */
export function lockTokenOf(text: string): string | undefined {
  return holderOf(text)?.token;
}

export interface LockEvidence {
  /** Whether a process with this id is running (`process.kill(pid, 0)`; EPERM counts as running). */
  isAlive: (pid: number) => boolean;
  /** Whether a holder answers under the lock's token (the named pipe, or the socket file on Linux); absent where there is no such proof. */
  pipeAnswers?: (token: string) => Promise<boolean>;
  /** The system's boot id (Linux); undefined when it cannot be read. Absent where there is none (Windows). */
  bootId?: () => Promise<string | undefined>;
  /** When the process with this id started, as the system reports it (Linux: the ticks of /proc/<pid>/stat, as text); undefined when it cannot be read. Absent where there is none. */
  startTimeOf?: (pid: number) => Promise<string | undefined>;
  /** Seconds since the system booted. */
  uptimeS?: () => number;
  /** The clock. */
  now?: () => Date;
}

/** True when the lock says it started before this boot (beyond the slack): the process it names did not survive a reboot (`startedBeforeBoot` of the worker). */
function startedBeforeBoot(started: string | undefined, e: LockEvidence): boolean {
  const at = started === undefined ? Number.NaN : Date.parse(started);
  const now = (e.now ?? (() => new Date()))().getTime();
  const uptime = (e.uptimeS ?? (() => os.uptime()))();
  return at < now - uptime * 1000 - BOOT_SLACK_MS;
}

/** Whether the lock's holder is a running AIM (`heldBy` of the worker, minus "other than us": the shell is never the holder). */
async function heldBy(holder: Holder, e: LockEvidence): Promise<boolean> {
  if (!e.isAlive(holder.pid)) return false;
  if (holder.proof === 'pipe' && holder.token !== undefined && e.pipeAnswers !== undefined) {
    if (!TOKEN_SHAPE.test(holder.token)) return true;
    return await e.pipeAnswers(holder.token);
  }
  const bootId = await e.bootId?.();
  if (holder.bootId !== undefined && bootId !== undefined && holder.bootId !== bootId) return false;
  const now = await e.startTimeOf?.(holder.pid);
  if (holder.procStart !== undefined && now !== undefined) return now === holder.procStart;
  if (holder.bootId !== undefined && holder.bootId === bootId) return true;
  return !startedBeforeBoot(holder.started, e);
}

/**
 * True when a live AIM holds the config folder's lock; false only when there is no lock, or the worker's own evidence says its holder is gone. A lock that cannot be read or
 * understood is held (nothing is proven free). `read` gives the lock's text, undefined when there is none, and rejects for anything but that.
 */
export async function lockIsHeld(deps: LockEvidence & { read: () => Promise<string | undefined> }): Promise<boolean> {
  let text: string | undefined;
  try {
    text = await deps.read();
  } catch {
    return true;
  }
  if (text === undefined) return false;
  const holder = holderOf(text);
  if (holder === undefined) return true;
  try {
    return await heldBy(holder, deps);
  } catch {
    return true;
  }
}
