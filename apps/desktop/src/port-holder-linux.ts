// The Linux reader behind port-holder.ts: who holds AIM's web port, read from the kernel's own tables, and the end of a leftover AIM of this install. The rules are the ones the
// module's header gives for Windows, and the same ones:
//   - NOTHING IS EVER SENT TO THE HOLDER: no request, no proof, no connection. The holder is found in /proc/net/tcp and /proc/net/tcp6 (the sockets in state LISTEN on the port) and
//     in the file descriptors of the processes the user may read (`/proc/<pid>/fd/*` that read `socket:[<inode>]`), and is described by /proc/<pid>/exe, stat, status, ns and environ.
//   - A process is ended only when it is PROVABLY a leftover AIM of this install: (a) it runs as the shell's own user (its real AND its effective user id), (b) it is in the shell's own
//     mount and pid namespaces, (c) its program is this install's Node, (d) its own environment says it was started for this config folder, (e) no live AIM holds the config folder's lock
//     (asked by the caller), (f) it is an ORPHAN: its parent is init (pid 1), is gone, is not an AIM of this install, or is one that began AFTER it (a reused pid). A part that could not
//     be read makes it a foreigner, and so do a socket that no readable process holds (another user's program) and a process of another container: the page then names the port only.
//     When two programs hold the port, nothing is ended. The tests of an orphan, a user and a start time are port-holder-judge.ts's, the same as on Windows.
//   - THIS INSTALL'S NODE is not one path. Every run of an AppImage mounts itself at a NEW /tmp/.mount_* folder, so a server a run left behind has a program path this run has never
//     seen. A program is this install's Node when it is the one at `serverNode` (compared by real path) or `<APPDIR>/resources/aim/node/bin/node`, where APPDIR is an absolute path
//     read from THAT process's own environment; its AIM_CONFIG_DIR must equal the shell's. The shell's environment reaches the server untouched, so a server started by any run of
//     the AppImage carries both. A program whose file was replaced or removed since it started (its link reads "<path> (deleted)") is not one of these as a holder, and still is
//     one as a parent: a supervisor across an upgrade has a web that is not an orphan.
//   - NO ENVIRONMENT VALUE IS KEPT OR LOGGED but APPDIR and AIM_CONFIG_DIR: the web's environment holds the window's sign-in secret. It is read through `environOf`, the two values
//     are taken out and the rest is dropped at once.
//   - THE END is a SIGTERM, a wait of `endBoundMs` for the process to go, and, when it is still there and still the same process, a SIGKILL. The process is read again, and judged
//     again, immediately before each signal: its start time (field 22 of /proc/<pid>/stat, which with the pid names a process even after the pid is reused), its program, its user,
//     its environment and its parent. THE WINDOW between the last look and the signal is NOT closed: Node has no pidfd, so a pid that was reused in it would be signalled. It is as
//     narrow as this reader can make it: the parent is read first, the holder's program, user, namespaces and environment next and its start time LAST (read before and after the
//     rest, and the process is gone when the two differ), and the signal follows in the same turn of the event loop, with no read between the last start time and the judgement.
// Plain logic: /proc, the clock and the signal come in as parameters, so every path is tested on made-up tables, and nothing here loads a file-system, network or child-process module.
import path from 'node:path';
import type { PortHolder, PortHolders } from './port-holder.ts';
import { END_BOUND_MS } from './port-holder.ts';
import { createJudge } from './port-holder-judge.ts';
import { environOf, namespacesOf, parseStat, parseStatus } from './proc-linux.ts';
import type { ProcFs } from './proc-linux.ts';

/** How long the end waits between two looks at a process it has signalled. */
const POLL_MS = 100;
/** How long the end waits for a process to go after a SIGKILL, which it cannot ignore: only a process that cannot be scheduled (uninterruptible sleep) outlasts it. */
export const KILL_WAIT_MS = 5000;

/** The two signals the end may send; never signal 0. */
export type EndSignal = 'SIGTERM' | 'SIGKILL';

/** What this module reads and uses; the real ones are `realProcFs` of proc-linux.ts and the helpers of port-holder-system.ts. */
export interface LinuxPortHolderDeps {
  proc: ProcFs;
  /** This install's server Node (`<resources>/aim/node/bin/node`). */
  serverNode: string;
  /** The config folder the shell's own server uses. */
  configDir: string;
  /** The shell's own user id. */
  uid: number;
  /** Whether a live AIM holds this config folder's lock (`lockIsHeld`). */
  lockHeld: () => Promise<boolean>;
  /** Sends the signal; throws with the error's `code` when it cannot (ESRCH: no such process, EPERM: not allowed). */
  signal: (pid: number, signal: EndSignal) => void;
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

/** What a successful read answered, `undefined` for one that did not. */
const valueOf = <T>(read: Read<T>): T | undefined => (typeof read === 'object' ? read.value : undefined);

/** The mount and the pid namespace of a process. */
interface Spaces {
  mnt: string;
  pid: string;
}

/** Whether two processes are in the same mount and pid namespaces; a namespace that could not be read is no namespace. */
const sameSpaces = (own: Spaces | undefined, theirs: Spaces | undefined): boolean => own?.mnt !== undefined && own.mnt === theirs?.mnt && own.pid === theirs.pid;

/** What a read of /proc/<pid>/stat says: `gone` (no such process, a zombie or a dead one), or the start time and the parent that could be parsed (a stat that cannot be parsed leaves them out). */
type Seen = 'gone' | { started: string | undefined; ppid: number | undefined };

function seenOf(read: Read<string>): Seen {
  if (read === 'gone') return 'gone';
  const parsed = typeof read === 'object' ? parseStat(read.value) : undefined;
  if (parsed?.state === 'Z' || parsed?.state === 'X') return 'gone';
  return { started: parsed === undefined ? undefined : String(parsed.startTicks), ppid: parsed?.ppid };
}

/** The mark the kernel puts after the path of a program whose file was replaced or removed since it started. */
const REPLACED = / \(deleted\)$/;
/** Where an AppImage keeps its server's Node, under the folder it mounted itself at. */
const NODE_UNDER_APPDIR = 'resources/aim/node/bin/node';
/**
 * What the judge is told the program of an own server is. It is not an absolute path, so no real program is ever equal to it: the judge's one question, "is this install's Node",
 * is answered here with the environment too, and the judge compares only this word.
 */
const THIS_INSTALL = 'this install';

const normal = (file: string): string => path.posix.normalize(file);
/** Two absolute folders are the same when they are the same after the trailing slash and the dot segments are gone; a relative one is no folder of the shell's. */
const sameFolder = (a: string, b: string): boolean => path.posix.isAbsolute(a) && path.posix.isAbsolute(b) && path.posix.resolve(a) === path.posix.resolve(b);

/** A start time in clock ticks since boot (the same boot for two processes that are alive together); undefined when it is not a number. */
const ticksOf = (raw: string): bigint | undefined => (/^\d+$/.test(raw) ? BigInt(raw) : undefined);

/** One process, read now: the holder's parts, and its parent's pid. */
interface Look {
  holder: PortHolder;
  ppid: number | undefined;
}

/** The parts of a process that tell which install it belongs to. */
type Program = Pick<PortHolder, 'path' | 'appDir' | 'configDir'>;

export function createLinuxPortHolders(deps: LinuxPortHolderDeps, endBoundMs = END_BOUND_MS): PortHolders {
  const { proc } = deps;
  const ownUser = String(deps.uid);
  /** The programs that are this install's server Node by their own path: the path as the plan wrote it, and the real path behind it (the kernel states a program by its real path). */
  let servers = [normal(deps.serverNode)];
  let resolving: Promise<void> | undefined;

  async function lookUpServer(): Promise<void> {
    const real = valueOf(await attempt(() => proc.realPath(deps.serverNode)));
    if (real !== undefined) servers = [...new Set([...servers, normal(real)])];
  }

  /** The real path is looked up once; every call waits for that one answer (a call that starts while it is pending does not judge without it). */
  const resolveServer = (): Promise<void> => (resolving ??= lookUpServer());

  /** The mount and pid namespaces of the shell itself, read once. */
  let own: Promise<Spaces | undefined> | undefined;
  const ownSpaces = (): Promise<Spaces | undefined> =>
    (own ??= Promise.all([attempt(() => proc.readLink('/proc/self/ns/mnt')), attempt(() => proc.readLink('/proc/self/ns/pid'))]).then(([mnt, pid]) => {
      const spaces = { mnt: valueOf(mnt), pid: valueOf(pid) };
      return spaces.mnt === undefined || spaces.pid === undefined ? undefined : { mnt: spaces.mnt, pid: spaces.pid };
    }));

  /** Whether a program is this install's Node: the one at `serverNode`, or the one under the process's own APPDIR; and it was started for this shell's config folder. */
  function isInstallNode(who: Program): boolean {
    if (who.path === undefined || who.configDir === undefined || !sameFolder(who.configDir, deps.configDir)) return false;
    const program = normal(who.path);
    if (servers.includes(program)) return true;
    return who.appDir !== undefined && path.posix.isAbsolute(who.appDir) && program === path.posix.join(who.appDir, NODE_UNDER_APPDIR);
  }

  /** Whether a program is an AIM server wherever it is installed: this install's Node, or the Node of any AppImage mount. */
  const looksLikeServer = (file: string): boolean => servers.includes(normal(file)) || normal(file).endsWith(`/${NODE_UNDER_APPDIR}`);

  /**
   * The parent as the judge sees it: its program is the one word when it is a live AIM of this install, as it is when its file was replaced since it started. A server whose
   * environment does not say which install it belongs to, or says this config folder while its program is not this install's Node by its own APPDIR, is not told apart from this
   * install's: its program is left out, as an unreadable one is (fail closed).
   */
  function parentView(parent: NonNullable<PortHolder['parent']>): NonNullable<PortHolder['parent']> {
    if (parent.path === undefined) return parent;
    const program = parent.path.replace(REPLACED, '');
    if (isInstallNode({ ...parent, path: program })) return { ...parent, path: THIS_INSTALL };
    // A server-looking parent that is not provably this install's, and does not say it belongs to another config folder, may well be (a spelling or a mount that does not match): unreadable.
    if (looksLikeServer(program) && (parent.configDir === undefined || sameFolder(parent.configDir, deps.configDir))) return parent.started === undefined ? {} : { started: parent.started };
    return parent;
  }

  /** The holder as the judge sees it: the program of an own server is `THIS_INSTALL`, its parent likewise. */
  function judged(holder: PortHolder): PortHolder {
    return {
      ...holder,
      ...(holder.path === undefined ? {} : { path: isInstallNode(holder) ? THIS_INSTALL : holder.path }),
      ...(holder.parent === undefined ? {} : { parent: parentView(holder.parent) }),
    };
  }

  const judge = createJudge({
    isServer: (program) => program === THIS_INSTALL,
    // A holder of another mount or pid namespace has no account the judge can compare.
    accountOf: (holder) => (holder.sameNamespace === false ? undefined : holder.owner),
    sameUser: (account, user) => account === user,
    startOf: ticksOf,
    user: () => ownUser,
  });

  const looksOwn = (holders: readonly PortHolder[]): boolean => judge.looksOwn(holders.map((holder) => judged(holder)));
  const ofThisInstall = (holders: readonly PortHolder[]): boolean => judge.ofThisInstall(holders.map((holder) => judged(holder)));

  /**
   * One process, read now: its own parts, and its parent's pid. `undefined` when it is not there, is a zombie (it holds no socket and answers no one), or was another process by the
   * end of the reading (its start time, read first and last, differs). The start time is read LAST, so nothing is read after it. Of the environment only APPDIR and
   * AIM_CONFIG_DIR are taken.
   */
  async function readOne(pid: number): Promise<Look | undefined> {
    const first = seenOf(await attempt(() => proc.readText(`/proc/${pid}/stat`)));
    if (first === 'gone') return undefined;
    const [status, exe, spaces, environment, shell] = await Promise.all([
      attempt(() => proc.readText(`/proc/${pid}/status`)),
      attempt(() => proc.readLink(`/proc/${pid}/exe`)),
      namespacesOf(proc, pid),
      environOf(proc, pid),
      ownSpaces(),
    ]);
    const last = seenOf(await attempt(() => proc.readText(`/proc/${pid}/stat`)));
    if (last === 'gone' || last.started !== first.started) return undefined;
    const file = valueOf(exe);
    const text = valueOf(status);
    const owner = text === undefined ? undefined : parseStatus(text)?.uid;
    const appDir = environment?.get('APPDIR');
    const configDir = environment?.get('AIM_CONFIG_DIR');
    const holder: PortHolder = {
      pid,
      ...(file === undefined ? {} : { name: path.posix.basename(file), path: file }),
      ...(owner === undefined ? {} : { owner }),
      ...(last.started === undefined ? {} : { started: last.started }),
      ...(appDir === undefined ? {} : { appDir }),
      ...(configDir === undefined ? {} : { configDir }),
      ...(sameSpaces(shell, spaces) ? {} : { sameNamespace: false as const }),
    };
    return { holder, ppid: last.ppid };
  }

  /** The parts of a parent that tell what it is. */
  const parentOf = (parent: PortHolder): NonNullable<PortHolder['parent']> => ({
    ...(parent.path === undefined ? {} : { path: parent.path }),
    ...(parent.started === undefined ? {} : { started: parent.started }),
    ...(parent.appDir === undefined ? {} : { appDir: parent.appDir }),
    ...(parent.configDir === undefined ? {} : { configDir: parent.configDir }),
  });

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
    return parent === undefined ? last.holder : { ...last.holder, parent: parentOf(parent) };
  }

  /** The inodes among `wanted` that process `pid` holds as sockets; none when its file descriptors cannot be read (another user's process) or it is gone. */
  async function socketsOf(pid: number, wanted: ReadonlySet<string>): Promise<string[]> {
    const names = valueOf(await attempt(() => proc.list(`/proc/${pid}/fd`)));
    if (names === undefined) return [];
    const links = await Promise.all(names.map((name) => attempt(() => proc.readLink(`/proc/${pid}/fd/${name}`))));
    const held = links.map((link) => /^socket:\[(\d+)\]$/.exec(valueOf(link) ?? '')?.[1]);
    return held.filter((inode): inode is string => inode !== undefined && wanted.has(inode));
  }

  async function find(port: number): Promise<PortHolder[] | undefined> {
    await resolveServer();
    // The IPv4 table is the one that must be read; the IPv6 one is read when the system has it (a machine with IPv6 off has none).
    const inodes = new Set(listeningInodes(await proc.readText('/proc/net/tcp'), port, 'tcp'));
    const six = valueOf(await attempt(() => proc.readText('/proc/net/tcp6')));
    if (six !== undefined) for (const inode of listeningInodes(six, port, 'tcp6')) inodes.add(inode);
    if (inodes.size === 0) return [];
    const listing = valueOf(await attempt(() => proc.list('/proc')));
    const pids = (listing ?? []).filter((name) => /^\d+$/.test(name)).map(Number);
    const held = await Promise.all(pids.map(async (pid) => ({ pid, inodes: await socketsOf(pid, inodes) })));
    const holding = held.filter((one) => one.inodes.length > 0);
    // A socket that no readable process holds is a program that cannot be named: the port is all that can be said, and nothing may be ended while it is there.
    if ([...inodes].some((inode) => !holding.some((one) => one.inodes.includes(inode)))) return undefined;
    const holders = await Promise.all(holding.map((one) => describe(one.pid)));
    return holders.filter((holder): holder is PortHolder => holder !== undefined);
  }

  /** Whether `holder` is gone: no such process, a zombie, or another process under its pid (another start time). Only the stat is read. */
  async function isGone(holder: PortHolder): Promise<boolean> {
    const now = seenOf(await attempt(() => proc.readText(`/proc/${holder.pid}/stat`)));
    return now === 'gone' || now.started !== holder.started;
  }

  /** Whether the process now is the one that was judged: the same start time, program and user, and still an own orphan. `undefined`: it is gone. */
  async function stillTheSame(holder: PortHolder): Promise<boolean | undefined> {
    const now = await describe(holder.pid);
    if (now === undefined) return undefined;
    return now.started === holder.started && now.path === holder.path && now.owner === holder.owner && judge.isOwn(judged(now));
  }

  /** Waits for the process to go, at most `boundMs`: looked at once, then every `POLL_MS` after a pause. */
  async function goneWithin(holder: PortHolder, boundMs: number): Promise<boolean> {
    for (let waited = 0; waited <= boundMs; waited += POLL_MS) {
      if (await isGone(holder)) return true; // NOSONAR S9382: each look follows the last pause
      await deps.sleep(POLL_MS); // NOSONAR S9382: the pause between two looks
    }
    return false;
  }

  /** One signal to the holder, after it was read again and found to be the process judged; `gone` when there is no such process by then, `refused` when it may not be signalled. */
  async function send(holder: PortHolder, signal: EndSignal): Promise<'sent' | 'gone' | 'changed' | 'refused'> {
    const same = await stillTheSame(holder);
    if (same === undefined) return 'gone';
    if (!same) return 'changed';
    try {
      deps.signal(holder.pid, signal);
      return 'sent';
    } catch (error) {
      return codeOf(error) === 'ESRCH' ? 'gone' : 'refused';
    }
  }

  /** One holder ended: true when it is gone (it was, or it went after the SIGTERM, or after the SIGKILL). */
  async function endOne(holder: PortHolder): Promise<boolean> {
    // Never pid 0 (every process of the group), pid 1, or a number that is no pid: they are never judged by anything read.
    if (!Number.isSafeInteger(holder.pid) || holder.pid <= 1) return false;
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
