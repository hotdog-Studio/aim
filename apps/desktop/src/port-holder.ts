// Who holds AIM's web port when the web could not bind it (design 6.7, R1328), and whether it is a leftover of the user's own AIM that may be ended.
// Plain logic: the system's programs, the clock and the lock come in as parameters, so every path is tested on fakes, and nothing here loads Electron.
//
// The rules, all of them about not harming a program that is not AIM's:
//   - NOTHING IS EVER SENT TO THE HOLDER: no request, no proof, no connection. The holder is found in the system's own table (`netstat.exe -ano`) and
//     described by the system's own process listing (Windows PowerShell's `Get-WmiObject Win32_Process`); both are started by absolute path, with an
//     argument array, no console window and a bound, never through a shell.
//   - A process is ended only when it is PROVABLY a leftover AIM of this user: (a) its program is this install's server Node, (b) it runs as the current user,
//     (c) no live AIM holds the config folder's lock (`aim.lock`). A part that could not be read (another account's process hides its path and owner) makes it a
//     foreigner, and so does any holder on the port that is not such a leftover: when two programs hold the port, nothing is ended.
//   - The process is read again at the moment of the end, and ended only when it is the same one (the same pid, creation date, program and owner), so a pid that
//     was reused in between is never hit.
//   - Linux (wave 4 builds the Linux app): `find` answers `undefined` there, which the shell reads as "taken by a program that cannot be named": the page names
//     the port only and nothing is ended. A reader of `/proc/net/tcp` and `/proc/<pid>` can be added here without touching the shell.
import path from 'node:path';
import type { DesktopPlatform } from './paths.ts';

/** How long `netstat.exe` may take; it answers at once, so this only bounds a wedged one. */
export const NETSTAT_BOUND_MS = 15_000;
/** How long the process listing for one pid may take (Windows PowerShell starts in about 0.3 s). */
export const DESCRIBE_BOUND_MS = 20_000;
/** How long `taskkill.exe` may take. */
export const TASKKILL_BOUND_MS = 10_000;

/** One program that listens on the port. Every part but the pid is absent when it could not be read. */
export interface PortHolder {
  pid: number;
  /** The program's name, `node.exe`. */
  name?: string;
  /** The program's executable path. */
  path?: string;
  /** `DOMAIN\name` of the account it runs as. */
  owner?: string;
  /** The process's creation date as Windows states it (`yyyyMMddHHmmss.ffffff` and an offset): with the pid it names the process, even after the pid is reused. */
  started?: string;
}

/** Starts a system program from its absolute path with an argument array and a bound; resolves with its standard output, rejects when it fails or runs past the bound. */
export type RunTool = (file: string, args: string[], boundMs: number) => Promise<string>;

export interface PortHolderDeps {
  platform: DesktopPlatform;
  /** The shell's environment: only `SystemRoot` is read, to find the system's programs. */
  env: NodeJS.ProcessEnv;
  run: RunTool;
  /** This install's server Node (`<resources>/aim/node/node.exe`). */
  serverNode: string;
  /** The account the shell runs as, `DOMAIN\name`; undefined when it is not known (then nothing is ever "own"). */
  user: string | undefined;
  /** Whether a live AIM holds this config folder's lock (`lockIsHeld`). */
  lockHeld: () => Promise<boolean>;
}

export interface PortHolders {
  /**
   * The programs that listen on `port` (on 127.0.0.1, 0.0.0.0, ::1 or ::); none when nothing does. Rejects when the system's table cannot be read. `undefined`: this
   * platform cannot say who holds a port (Linux, for now), so the caller can only name the port.
   */
  find: (port: number) => Promise<PortHolder[] | undefined>;
  /** Parts (a) and (b) of "provably AIM's own leftover" for every holder (and at least one holder): a part that is not known makes it a foreigner. Part (c), the lock, is `lockHeld`. */
  looksOwn: (holders: readonly PortHolder[]) => boolean;
  /** Part (c): a live AIM holds this config folder's lock. Asked after the shell's own supervisor has gone, or it would be that one. */
  lockHeld: () => Promise<boolean>;
  /**
   * Ends the holders, with their trees, after reading each again: true when every one is gone (ended now, or already gone); false when one is not the process that was
   * read first (nothing is ended then), or the end failed. Never ends anything for which `looksOwn` is false at that moment.
   */
  end: (holders: readonly PortHolder[]) => Promise<boolean>;
}

/**
 * The addresses on which a listener in netstat's table holds the port for AIM's purposes: AIM's web binds 127.0.0.1, and a program on any address, or on the IPv6
 * loopback or any IPv6 address, collides with it.
 */
const LISTEN_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '0.0.0.0', '[::1]', '[::]']); // NOSONAR S1313: the four spellings netstat prints for this machine's own and the wildcard addresses

/** The pid of every listener on `port` in the text of `netstat -ano -p TCP` (or `TCPv6`), each once. A listener is a row whose remote port is 0 (the state's word is localised). */
export function parseListeners(text: string, port: number): number[] {
  const pids = new Set<number>();
  for (const line of text.split(/\r?\n/)) {
    const cells = line.trim().split(/\s+/);
    if (cells.length < 5 || cells[0]?.toUpperCase() !== 'TCP') continue;
    const local = cells[1] ?? '';
    const remote = cells[2] ?? '';
    const split = local.lastIndexOf(':');
    if (split < 0 || Number(local.slice(split + 1)) !== port || !LISTEN_HOSTS.has(local.slice(0, split))) continue;
    if (remote.slice(remote.lastIndexOf(':') + 1) !== '0') continue;
    const pid = Number(cells.at(-1));
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids];
}

/**
 * The PowerShell command that prints one tab-separated line for process `pid`: name, executable path, creation date, owner's domain and name; nothing when there is no such process.
 * Its output is UTF-8 without a mark: the console's own code page would spoil a path with an accent in it, and the install's path is compared.
 */
export function describeScript(pid: number): string {
  return `[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; $p = Get-WmiObject Win32_Process -Filter 'ProcessId=${Math.trunc(pid)}'; if ($p) { $o = $p.GetOwner(); ($p.Name, $p.ExecutablePath, $p.CreationDate, $o.Domain, $o.User) -join [char]9 }`;
}

/** The byte-order mark a UTF-8 writer may put first. */
const BOM = String.fromCodePoint(0xfeff);

/** The holder `describeScript` printed for `pid`: only the parts that are there. `undefined` when the process is gone (it printed nothing). */
export function parseDescription(text: string, pid: number): PortHolder | undefined {
  const line = (text.startsWith(BOM) ? text.slice(1) : text).split(/\r?\n/).find((candidate) => candidate.trim() !== '');
  if (line === undefined) return undefined;
  // Not trimmed: an empty first part (a process with no name) must not shift the others.
  const [name = '', file = '', started = '', domain = '', user = ''] = line.split('\t');
  return {
    pid,
    ...(name === '' ? {} : { name }),
    ...(file === '' ? {} : { path: file }),
    ...(started === '' ? {} : { started }),
    ...(domain === '' || user === '' ? {} : { owner: `${domain}\\${user}` }),
  };
}

/** `<SystemRoot>\System32\<tail>`, built with Windows rules on any host; `C:\Windows` when the environment has no SystemRoot. */
const systemTool = (env: NodeJS.ProcessEnv, ...tail: string[]): string => path.win32.join(env.SystemRoot ?? String.raw`C:\Windows`, 'System32', ...tail);

/** Two Windows paths are the same when they are the same after normalising and ignoring case. */
const samePath = (a: string, b: string): boolean => path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase();

/** Two accounts (`DOMAIN\name`) are the same when they are equal ignoring case. */
const sameUser = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export function createPortHolders(deps: PortHolderDeps): PortHolders {
  const windows = deps.platform === 'win32';

  function table(protocol: 'TCP' | 'TCPv6'): Promise<string> {
    return deps.run(systemTool(deps.env, 'netstat.exe'), ['-ano', '-p', protocol], NETSTAT_BOUND_MS);
  }

  /** One process, read now; the parts that could not be read are absent, and a process whose reading failed is a holder known by its pid only. */
  async function describe(pid: number): Promise<PortHolder | undefined> {
    try {
      const text = await deps.run(systemTool(deps.env, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', describeScript(pid)], DESCRIBE_BOUND_MS);
      return parseDescription(text, pid);
    } catch {
      return { pid };
    }
  }

  const isOwn = (holder: PortHolder): boolean =>
    holder.path !== undefined && samePath(holder.path, deps.serverNode) && holder.owner !== undefined && deps.user !== undefined && sameUser(holder.owner, deps.user) && holder.started !== undefined;

  const looksOwn = (holders: readonly PortHolder[]): boolean => windows && holders.length > 0 && holders.every((holder) => isOwn(holder));

  async function find(port: number): Promise<PortHolder[] | undefined> {
    if (!windows) return undefined;
    // The IPv4 table is the one that must be read; the IPv6 one is read when the system has it (a machine without IPv6 answers an error for it).
    const pids = new Set(parseListeners(await table('TCP'), port));
    try {
      for (const pid of parseListeners(await table('TCPv6'), port)) pids.add(pid);
    } catch {
      // No IPv6 table: only the IPv4 listeners are known.
    }
    const holders = await Promise.all([...pids].map((pid) => describe(pid)));
    return holders.filter((holder): holder is PortHolder => holder !== undefined);
  }

  /** The same process as `before`: its pid, creation date, program and owner are what they were. */
  const unchanged = (before: PortHolder, now: PortHolder): boolean => now.pid === before.pid && now.started === before.started && now.path === before.path && now.owner === before.owner;

  async function end(holders: readonly PortHolder[]): Promise<boolean> {
    if (!windows) return false;
    // Every holder is read again FIRST, and nothing is ended unless each one that is still there is the process that was judged and is still an own leftover.
    const again = await Promise.all(holders.map(async (holder) => ({ holder, now: await describe(holder.pid) })));
    const alive = again.flatMap(({ holder, now }) => (now === undefined ? [] : [{ holder, now }]));
    if (!alive.every(({ holder, now }) => unchanged(holder, now) && isOwn(now))) return false;
    const taskkill = systemTool(deps.env, 'taskkill.exe');
    // The holders are independent processes, ended together: each answer says whether its own tree is gone.
    const results = await Promise.all(alive.map(({ holder }) => deps.run(taskkill, ['/PID', String(holder.pid), '/T', '/F'], TASKKILL_BOUND_MS).then(() => true, () => false)));
    return results.every(Boolean);
  }

  return { find, looksOwn, lockHeld: deps.lockHeld, end };
}

/** Reads the config folder's lock: true when `aim.lock` names a live process, or says something that cannot be read (nothing is then proven free); false only when there is no lock or its process is gone. */
export async function lockIsHeld(deps: { read: () => Promise<string | undefined>; isAlive: (pid: number) => boolean }): Promise<boolean> {
  let text: string | undefined;
  try {
    text = await deps.read();
  } catch {
    return true;
  }
  if (text === undefined) return false;
  let pid: unknown;
  try {
    pid = (JSON.parse(text) as { pid?: unknown } | null)?.pid;
  } catch {
    return true;
  }
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return true;
  return deps.isAlive(pid);
}
