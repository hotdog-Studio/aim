// The Linux reader behind port-holder.ts: who holds AIM's web port, read from the kernel's own tables, and the end of a leftover AIM of this user (design 6.7). The rules are the
// ones the module's header gives for Windows, and the same ones:
//   - NOTHING IS EVER SENT TO THE HOLDER: no request, no proof, no connection. The holder is found in /proc/net/tcp and /proc/net/tcp6 (the sockets in state LISTEN on the port),
//     and in the file descriptors of the processes the user may read (`/proc/<pid>/fd/*` that read `socket:[<inode>]`), and is described by /proc/<pid>/exe, /stat and /status.
//   - A process is ended only when it is PROVABLY a leftover AIM of this user: (a) its program is this install's server Node, (b) its real and its effective user are the shell's
//     own, (c) no live AIM holds the config folder's lock (asked by the caller), (d) it is an ORPHAN: its parent is init (pid 1), is gone, is not this install's Node, or is this
//     install's Node that began AFTER it (a reused pid). Orphans are re-parented to init or to a subreaper, which are not this install's Node. A parent whose program file was
//     replaced since it started (its link reads "<path> (deleted)", a supervisor across a package upgrade) still counts as this install's Node, so its web is NOT an orphan; the
//     holder's own replaced file is a foreigner. A part that could not be read makes it a foreigner, and so do a socket that no readable process holds (another user's program),
//     and a process whose mount or pid namespace is not the shell's own or cannot be read (another container's): the page then names the port only.
//     When two programs hold the port, nothing is ended. The four tests are port-holder-judge.ts's, the same as on Windows.
//   - THE END is a SIGTERM, a wait of `endBoundMs` for the process to go, and, when it is still there and still the same process, a SIGKILL. The process is read again, and judged
//     again, immediately before each signal: its start time (field 22 of /proc/<pid>/stat, which with the pid names a process even after the pid is reused), its program, its user
//     and its parent. THE WINDOW between the last look and the signal is NOT closed: Node has no pidfd, so a pid that was reused in it would be signalled. It is as narrow as this
//     reader can make it: the parent is read first, the holder's program, user and namespaces next and its start time LAST (read before and after the rest, and the process is gone
//     when the two differ), and the signal follows in the same turn of the event loop, with no read between the last start time and the judgement. What remains is the time the kernel takes to answer that last
//     read and the few microtasks after it, against a pid that was alive a moment before and that the tests above described as AIM's own.
// Plain logic: /proc, the clock and the signal come in as `ProcFs`, so every path is tested on made-up tables, and nothing here loads a file-system, network or child-process module.
import path from 'node:path';
import type { PortHolder, PortHolderDeps, PortHolders } from './port-holder.ts';
import { createJudge } from './port-holder-judge.ts';

/** How long the end waits between two looks at a process it has signalled. */
const POLL_MS = 100;
/** How long the end waits for a process to go after a SIGKILL, which it cannot ignore: only a process that cannot be scheduled (uninterruptible sleep) outlasts it. */
export const KILL_WAIT_MS = 5000;

/** The parts of the system this module reads and uses; the real ones are `procFs` of `port-holder-system.ts`. */
export interface ProcFs {
  /** The text of a file of /proc; rejects (with the error's `code`) when it cannot be read. */
  readText: (file: string) => Promise<string>;
  /** What a link of /proc points at (`/proc/<pid>/exe`, `/proc/<pid>/fd/<n>`). */
  readLink: (file: string) => Promise<string>;
  /** The names in a folder. */
  list: (dir: string) => Promise<string[]>;
  /** The real path of a file (links followed): this install's Node may be reached through a link. */
  realPath: (file: string) => Promise<string>;
  /** Sends the signal; throws with the error's `code` when it cannot (ESRCH: no such process, EPERM: not allowed). */
  signal: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void;
  sleep: (ms: number) => Promise<void>;
}

/** The two tables, and the hex spellings the kernel prints in each of the addresses on which a listener holds the port for AIM's purposes. */
const TABLES = {
  // 127.0.0.1 and 0.0.0.0, as one little-endian 32-bit word.
  tcp: new Set(['0100007F', '00000000']),
  // ::1 and ::, as four such words.
  tcp6: new Set(['00000000000000000000000001000000', '00000000000000000000000000000000']),
} as const;
const LISTEN = '0A';

/** The inode of every socket in state LISTEN on `port` in the text of `/proc/net/tcp` (`tcp`) or `/proc/net/tcp6` (`tcp6`), on one of the addresses above; each once, and none that has no inode. */
export function listeningInodes(text: string, port: number, table: keyof typeof TABLES): string[] {
  const hosts = TABLES[table];
  const wanted = port.toString(16).toUpperCase().padStart(4, '0');
  const inodes = new Set<string>();
  for (const line of text.split('\n')) {
    const cells = line.trim().split(/\s+/);
    const local = cells[1] ?? '';
    const split = local.lastIndexOf(':');
    if (cells.length < 10 || cells[3] !== LISTEN || split < 0 || local.slice(split + 1).toUpperCase() !== wanted || !hosts.has(local.slice(0, split).toUpperCase())) continue;
    const inode = cells[9] ?? '';
    if (/^\d+$/.test(inode) && inode !== '0') inodes.add(inode);
  }
  return [...inodes];
}

/** What /proc/<pid>/stat says that matters here: the state, the parent and the start time in clock ticks since boot. The program's name is in brackets and may hold brackets, so the fields are counted after the LAST one. */
export function parseStat(text: string): { state: string; ppid: number; started: string } | undefined {
  const close = text.lastIndexOf(')');
  if (close < 0) return undefined;
  const fields = text.slice(close + 1).trim().split(/\s+/);
  const [state, ppid] = fields;
  const started = fields[19];
  if (state === undefined || ppid === undefined || !/^\d+$/.test(ppid) || started === undefined || !/^\d+$/.test(started)) return undefined;
  return { state, ppid: Number(ppid), started };
}

/** What /proc/<pid>/status says that matters here: the owner (the user id when the real and the effective user are the same, `real:effective` when they are not) and the parent; the parts that are there. */
export function parseStatus(text: string): { owner?: string; ppid?: number } {
  const uid = /^Uid:\s+(\d+)\s+(\d+)/m.exec(text);
  const parent = /^PPid:\s+(\d+)/m.exec(text);
  return {
    ...(uid?.[1] === undefined ? {} : { owner: uid[1] === uid[2] ? uid[1] : `${uid[1]}:${uid[2]}` }),
    ...(parent?.[1] === undefined ? {} : { ppid: Number(parent[1]) }),
  };
}

/** The error codes of a process that is not there any more (a read of its folder, its files or its links). */
const GONE_CODES = new Set(['ENOENT', 'ESRCH']);
const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;

/** A read of /proc: the value, `gone` when the process is not there, or `denied` for any other failure (not allowed, or not readable). */
type Read<T> = { value: T } | 'gone' | 'denied';

async function attempt<T>(read: () => Promise<T>): Promise<Read<T>> {
  try {
    return { value: await read() };
  } catch (error) {
    return GONE_CODES.has(codeOf(error) ?? '') ? 'gone' : 'denied';
  }
}

const normal = (file: string): string => path.posix.normalize(file);

/** The mark the kernel puts after the path of a program whose file was replaced or removed since it started. */
const REPLACED = / \(deleted\)$/;

/** What a read of /proc/<pid>/stat says: `gone` (no such process, a zombie or a dead one), or the start time and the parent that could be parsed (a stat that cannot be parsed leaves them out). */
type Seen = 'gone' | { started: string | undefined; ppid: number | undefined };

function seenOf(read: Read<string>): Seen {
  if (read === 'gone') return 'gone';
  const parsed = typeof read === 'object' ? parseStat(read.value) : undefined;
  return parsed?.state === 'Z' || parsed?.state === 'X' ? 'gone' : { started: parsed?.started, ppid: parsed?.ppid };
}

/** What a successful read answered, `undefined` for one that did not. */
const valueOf = (read: Read<string>): string | undefined => (typeof read === 'object' ? read.value : undefined);

/**
 * Whether a process is in the shell's own mount and pid namespaces: its mount namespace must be read and the same; its pid namespace must be the same when the shell's own can be read.
 * A process of another container (or one whose links cannot be read) is a program this reader cannot judge.
 */
const inNamespaces = (own: { mnt: string | undefined; pid: string | undefined }, mnt: string | undefined, pid: string | undefined): boolean =>
  own.mnt !== undefined && mnt === own.mnt && (own.pid === undefined || pid === own.pid);

/** A holder with the parts that were read: its program (`file`, the link /proc/<pid>/exe holds), its owner and its start time; the name is the program's base name. */
const holderOf = (pid: number, file: string | undefined, owner: string | undefined, started: string | undefined): PortHolder => ({
  pid,
  ...(file === undefined ? {} : { name: path.posix.basename(file), path: file }),
  ...(owner === undefined ? {} : { owner }),
  ...(started === undefined ? {} : { started }),
});

/** A start time in clock ticks since boot (the same boot for two processes that are alive together); undefined when it is not a number. */
const ticksOf = (raw: string | undefined): bigint | undefined => (raw !== undefined && /^\d+$/.test(raw) ? BigInt(raw) : undefined);

type LinuxDeps = Pick<PortHolderDeps, 'serverNode' | 'user' | 'lockHeld'> & { proc: ProcFs };

export function createLinuxPortHolders(deps: LinuxDeps, endBoundMs: number): PortHolders {
  const { proc } = deps;
  /** The programs that are this install's server Node: the path as the plan wrote it, and the real path behind it (the kernel states a program by its real path). */
  let servers = [normal(deps.serverNode)];
  let resolving: Promise<void> | undefined;

  async function lookUpServer(): Promise<void> {
    const real = await attempt(() => proc.realPath(deps.serverNode));
    if (typeof real === 'object') servers = [...new Set([...servers, normal(real.value)])];
  }

  /** The real path is looked up once; every call waits for that one answer (a call that starts while it is pending does not judge without it). */
  const resolveServer = (): Promise<void> => (resolving ??= lookUpServer());

  const isServer = (file: string | undefined): boolean => file !== undefined && servers.includes(normal(file));

  /** The mount and pid namespaces of the shell itself, read once. */
  let own: Promise<{ mnt: string | undefined; pid: string | undefined }> | undefined;
  const ownNamespaces = (): Promise<{ mnt: string | undefined; pid: string | undefined }> =>
    (own ??= Promise.all([attempt(() => proc.readLink('/proc/self/ns/mnt')), attempt(() => proc.readLink('/proc/self/ns/pid'))]).then(([mnt, pid]) => ({ mnt: valueOf(mnt), pid: valueOf(pid) })));

  /**
   * The judge of port-holder-judge.ts: this install's Node is a program of the set above (case sensitive, normalised); a PARENT's program also counts with " (deleted)" taken off its end;
   * the user is the id that was read; the start times are clock ticks.
   */
  const judge = createJudge({
    isServer,
    isServerParent: (program) => isServer(program.replace(REPLACED, '')),
    sameUser: (owner, user) => owner === user,
    startOf: ticksOf,
    user: () => deps.user,
  });

  /**
   * One process, read now: its own parts, and its parent's pid (from /status, else /stat). `undefined` when it is not there, is a zombie (it holds no socket and answers no one), or
   * was another process by the end of the reading (its start time, read first and last, differs). The start time is read LAST, so nothing is read after it.
   */
  async function readOne(pid: number): Promise<{ holder: PortHolder; ppid: number | undefined } | undefined> {
    const first = seenOf(await attempt(() => proc.readText(`/proc/${pid}/stat`)));
    if (first === 'gone') return undefined;
    const [status, exe, mnt, space, shell] = await Promise.all([
      attempt(() => proc.readText(`/proc/${pid}/status`)),
      attempt(() => proc.readLink(`/proc/${pid}/exe`)),
      attempt(() => proc.readLink(`/proc/${pid}/ns/mnt`)),
      attempt(() => proc.readLink(`/proc/${pid}/ns/pid`)),
      ownNamespaces(),
    ]);
    const parsed = seenOf(await attempt(() => proc.readText(`/proc/${pid}/stat`)));
    if (parsed === 'gone' || parsed.started !== first.started) return undefined;
    const read = typeof status === 'object' ? parseStatus(status.value) : {};
    const holder = holderOf(pid, valueOf(exe), read.owner, parsed.started);
    return { holder: inNamespaces(shell, valueOf(mnt), valueOf(space)) ? holder : { ...holder, sameNamespace: false }, ppid: read.ppid ?? parsed.ppid };
  }

  /**
   * The process `pid`, read now, with its parent: the parts of the parent that could be read. A parent that is init (pid 1), none (pid 0) or gone is no parent, so the holder is
   * an orphan; a parent that is alive and cannot be read at all is `{}` (not an orphan's: nothing proves it is not a supervisor of this install), and so is one that changed while it
   * was read (the holder's own parent is read again after it). The parent is read BEFORE the holder's last reading, so that the holder's start time is the last thing read.
   */
  async function describe(pid: number): Promise<PortHolder | undefined> {
    const head = await readOne(pid);
    if (head === undefined) return undefined;
    const { ppid } = head;
    if (ppid === 0 || ppid === 1) return head.holder;
    if (ppid === undefined) return { ...head.holder, parent: {} };
    const parent = (await readOne(ppid))?.holder;
    const last = await readOne(pid);
    if (last === undefined) return undefined;
    if (last.ppid !== ppid) return { ...last.holder, parent: {} };
    if (parent === undefined) return last.holder;
    return { ...last.holder, parent: { ...(parent.path === undefined ? {} : { path: parent.path }), ...(parent.started === undefined ? {} : { started: parent.started }) } };
  }

  /** The inodes among `wanted` that process `pid` holds as sockets; none when its file descriptors cannot be read (another user's process) or it is gone. */
  async function socketsOf(pid: number, wanted: ReadonlySet<string>): Promise<string[]> {
    const names = await attempt(() => proc.list(`/proc/${pid}/fd`));
    if (typeof names !== 'object') return [];
    const links = await Promise.all(names.value.map((name) => attempt(() => proc.readLink(`/proc/${pid}/fd/${name}`))));
    const held = links.flatMap((link) => (typeof link === 'object' ? [/^socket:\[(\d+)\]$/.exec(link.value)?.[1]] : []));
    return held.filter((inode): inode is string => inode !== undefined && wanted.has(inode));
  }

  async function find(port: number): Promise<PortHolder[] | undefined> {
    await resolveServer();
    // The IPv4 table is the one that must be read; the IPv6 one is read when the system has it (a machine with IPv6 off has none).
    const inodes = new Set(listeningInodes(await proc.readText('/proc/net/tcp'), port, 'tcp'));
    const six = await attempt(() => proc.readText('/proc/net/tcp6'));
    if (typeof six === 'object') for (const inode of listeningInodes(six.value, port, 'tcp6')) inodes.add(inode);
    if (inodes.size === 0) return [];
    const listing = await attempt(() => proc.list('/proc'));
    const pids = typeof listing === 'object' ? listing.value.filter((name) => /^\d+$/.test(name)).map(Number) : [];
    const held = await Promise.all(pids.map(async (pid) => ({ pid, inodes: await socketsOf(pid, inodes) })));
    const holding = held.filter((one) => one.inodes.length > 0);
    // A socket that no readable process holds is a program that cannot be named: the port is all that can be said, and nothing may be ended while it is there.
    if ([...inodes].some((inode) => !holding.some((one) => one.inodes.includes(inode)))) return undefined;
    const holders = await Promise.all(holding.map((one) => describe(one.pid)));
    return holders.filter((holder): holder is PortHolder => holder !== undefined);
  }

  const { isOwn, looksOwn, ofThisInstall } = judge;

  /** Whether `holder` is gone: no such process, a zombie, or another process under its pid (another start time). */
  async function isGone(holder: PortHolder): Promise<boolean> {
    const now = await readOne(holder.pid);
    if (now === undefined) return true;
    return now.holder.started !== holder.started;
  }

  /** Whether the process now is the one that was judged: the same start time, program and user, and still an own orphan. `undefined`: it is gone. */
  async function stillTheSame(holder: PortHolder): Promise<boolean | undefined> {
    const now = await describe(holder.pid);
    if (now === undefined) return undefined;
    return now.started === holder.started && now.path === holder.path && now.owner === holder.owner && isOwn(now);
  }

  /** Waits for the process to go, at most `boundMs`: looked at once, then every `POLL_MS` after a pause. */
  async function goneWithin(holder: PortHolder, boundMs: number): Promise<boolean> {
    for (let waited = 0; waited <= boundMs; waited += POLL_MS) {
      if (await isGone(holder)) return true; // NOSONAR S9382: each look follows the last pause
      await proc.sleep(POLL_MS); // NOSONAR S9382: the pause between two looks
    }
    return false;
  }

  /** One signal to the holder, after it was read again and found to be the process judged; `gone` when there is no such process by then, `refused` when it may not be signalled. */
  async function send(holder: PortHolder, signal: 'SIGTERM' | 'SIGKILL'): Promise<'sent' | 'gone' | 'changed' | 'refused'> {
    const same = await stillTheSame(holder);
    if (same === undefined) return 'gone';
    if (!same) return 'changed';
    try {
      proc.signal(holder.pid, signal);
      return 'sent';
    } catch (error) {
      return codeOf(error) === 'ESRCH' ? 'gone' : 'refused';
    }
  }

  /** One holder ended: true when it is gone (it was, or it went after the SIGTERM, or after the SIGKILL). */
  async function endOne(holder: PortHolder): Promise<boolean> {
    if (holder.path === undefined || holder.started === undefined || holder.owner === undefined) return false;
    const term = await send(holder, 'SIGTERM');
    if (term === 'gone') return true;
    if (term !== 'sent') return false;
    if (await goneWithin(holder, endBoundMs)) return true;
    // Still there: it is read and judged again, and only the same process gets the SIGKILL.
    const kill = await send(holder, 'SIGKILL');
    if (kill === 'gone') return true;
    return kill === 'sent' && (await goneWithin(holder, KILL_WAIT_MS));
  }

  async function end(holders: readonly PortHolder[]): Promise<boolean> {
    // Nothing is read or signalled for a holder that does not look like an own orphan now (the judgement of the caller is made again here).
    await resolveServer();
    if (!looksOwn(holders)) return false;
    const results = await Promise.all(holders.map((holder) => endOne(holder)));
    return results.every(Boolean);
  }

  return { find, looksOwn, ofThisInstall, lockHeld: deps.lockHeld, end };
}
