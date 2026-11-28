// Who holds AIM's web port, and whether it is a leftover of the user's own AIM that may be ended (design 6.7). It runs when the web could not bind its port, and at the
// start before the shell steps around a taken saved port.
// Plain logic: the system's programs, the clock and the lock come in as parameters, so every path is tested on fakes, and nothing here loads Electron.
//
// The rules, all of them about not harming a program that is not AIM's:
//   - NOTHING IS EVER SENT TO THE HOLDER: no request, no proof, no connection. The holder is found in the system's own table (`netstat.exe -ano`) and
//     described by the system's own process listing (Windows PowerShell's `Get-WmiObject Win32_Process`); both are started by absolute path, with an
//     argument array, no console window and a bound, never through a shell.
//   - A process is ended only when it is PROVABLY a leftover AIM of this user: (a) its program is this install's server Node, (b) it runs as the current user (its owner's SID is the SID of the shell's own token),
//     (c) no live AIM holds the config folder's lock (`aim.lock`), (d) it is an ORPHAN: its parent is not a live Node of this install that began before it (another
//     config folder's supervisor, which would be ended with its web otherwise). A part that could not be read (another account's process hides its path and owner)
//     makes it a foreigner, and so does any holder on the port that is not such a leftover: when two programs hold the port, nothing is ended.
//   - The end is BY HANDLE, in ONE PowerShell: `Get-Process -Id` and its handle keep the pid from being reused while the script runs; its creation date, program and
//     owner are compared with what was judged, the parent is looked at again, and only then is the process killed. There is no `taskkill` and no `/T`: a leftover web
//     has no children of its own, and `/T` ends every process whose RECORDED parent pid is the leftover's, a stranger's among them (apps/worker/src/sys.ts says why
//     the repository avoids it).
//   - Linux has the same rules and its own reader, `port-holder-linux.ts`: the table is `/proc/net/tcp` and `tcp6`, the holder is the process whose `/proc/<pid>/fd` links read
//     `socket:[<inode>]`, it is described by `/proc/<pid>/exe`, `stat` and `status`, and the end is a SIGTERM and then, after a look at the same process again, a SIGKILL. A socket
//     that no readable process holds (another user's program) makes `find` answer `undefined`: "taken by a program that cannot be named", the page names the port only and nothing is
//     ended. Without a reader of /proc (`proc` not given) `find` answers `undefined` and nothing is ended.
import path from 'node:path';
import type { DesktopPlatform } from './paths.ts';
import { createLinuxPortHolders } from './port-holder-linux.ts';
import type { ProcFs } from './port-holder-linux.ts';

/** How long `netstat.exe` may take; it answers at once, so this only bounds a wedged one. */
export const NETSTAT_BOUND_MS = 15_000;
/** How long the process listing for one pid may take (Windows PowerShell starts in about 0.3 s). */
export const DESCRIBE_BOUND_MS = 20_000;
/** How long the end of one holder may take: PowerShell starts, reads the process three ways, kills it and waits for it to go. */
export const END_BOUND_MS = 30_000;

/** One program that listens on the port. Every part but the pid is absent when it could not be read. */
export interface PortHolder {
  pid: number;
  /** The program's name, `node.exe` (`node` on Linux). */
  name?: string;
  /** The program's executable path. */
  path?: string;
  /** `DOMAIN
ame` of the account it runs as (what the end by handle compares again; it is shown, never matched against the shell's own account); on Linux the user id (`1000`, or `real:effective` when the two differ), which is what "the user's own" is decided by there. */
  owner?: string;
  /** Windows: the SID of that account: what "the user's own" is decided by, against the SID of the shell's own token. */
  ownerSid?: string;
  /**
   * The process's creation date as Windows states it (`yyyyMMddHHmmss.ffffff` and an offset); on Linux field 22 of /proc/<pid>/stat, the start in clock ticks since boot: with
   * the pid it names the process, even after the pid is reused.
   */
  started?: string;
  /** Its parent, when a process with the parent's pid is alive now: the parts of it that could be read. Absent when the parent is gone (the holder is an orphan). */
  parent?: { path?: string; started?: string };
}

/** Starts a system program from its absolute path with an argument array and a bound; resolves with its standard output, rejects when it fails or runs past the bound. */
export type RunTool = (file: string, args: string[], boundMs: number) => Promise<string>;

export interface PortHolderDeps {
  platform: DesktopPlatform;
  /** The shell's environment: only `SystemRoot` is read, to find the system's programs. */
  env: NodeJS.ProcessEnv;
  run: RunTool;
  /** This install's server Node (`<resources>/aim/node/node.exe`; `<resources>/aim/node/bin/node` on Linux). */
  serverNode: string;
  /**
   * Windows: the SID of the account the shell's own token belongs to; undefined (or a rejection) when it cannot be read, and then nothing is ever "own". Asked once, by the first `find` or `end` on
   * Windows, and never again: the environment (`USERDOMAIN`, `USERNAME`) describes the session and is not the token.
   */
  userSid?: () => Promise<string | undefined>;
  /** Linux: the account the shell runs as, its user id (`1000`); undefined when it is not known (then nothing is ever "own"). */
  user?: string;
  /** Whether a live AIM holds this config folder's lock (`lockIsHeld`). */
  lockHeld: () => Promise<boolean>;
  /** Linux only: /proc, the clock and the signal (`procFs` of `port-holder-system.ts`). Without it a Linux shell cannot name a holder. */
  proc?: ProcFs;
}

export interface PortHolders {
  /**
   * The programs that listen on `port` (on 127.0.0.1, 0.0.0.0 or ::; on Linux ::1 too); none when nothing does. Rejects when the system's table cannot be read. `undefined`: the
   * system cannot say who holds a port (no reader of it, or on Linux a socket that no readable process holds), so the caller can only name the port.
   */
  find: (port: number) => Promise<PortHolder[] | undefined>;
  /**
   * Parts (a), (b) and (d) of "provably AIM's own leftover" for every holder (and at least one holder): a part that is not known makes it a foreigner. Part (c), the lock, is `lockHeld`.
   * The shell's own account is read by `find` and `end` (the first of them): before that nothing is own.
   */
  looksOwn: (holders: readonly PortHolder[]) => boolean;
  /** Whether any of the holders is a program of this install's server Node: the shell's own web may be one, while it is ending. */
  ofThisInstall: (holders: readonly PortHolder[]) => boolean;
  /** Part (c): a live AIM holds this config folder's lock. Asked after the shell's own supervisor has gone, or it would be that one. */
  lockHeld: () => Promise<boolean>;
  /**
   * Ends the holders by their handles, one PowerShell for each, after the module has judged each again (`looksOwn`): true when every one is ended or already gone; false
   * when one is not the process that was judged (its creation date, program or owner changed, or it was adopted by a live supervisor), could not be held, or the end failed.
   * Never starts a program for a holder that does not look like an own orphan.
   */
  end: (holders: readonly PortHolder[]) => Promise<boolean>;
}

/**
 * The addresses on which a listener in netstat's table holds the port for AIM's purposes: those that conflict with the bind AIM's web makes on 127.0.0.1. A listener on
 * 127.0.0.1 or on every IPv4 address does. `::` is counted: a program that listens on it with no more said is dual-stack on Windows (Node's default) and then holds 127.0.0.1
 * too, and netstat cannot tell a dual-stack socket from an IPv6-only one; naming such a program is harmless, and it is never ended without the three tests. `::1` is NOT
 * counted: a listener on the IPv6 loopback alone does not block the bind on 127.0.0.1, so it would be an innocent program named.
 */
const LISTEN_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '0.0.0.0', '[::]']); // NOSONAR S1313: the spellings netstat prints for this machine's own IPv4 address and the two wildcard addresses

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
 * The PowerShell command that prints one tab-separated line for process `pid`: name, executable path, creation date, owner's domain and name, then its parent's pid (when a
 * process with it is alive), program and creation date, and last the SID of the owner (`GetOwnerSid()`, the ninth part: what "the user's own" is decided by, against the SID of
 * the shell's own token); nothing when there is no such process.
 * Its output is UTF-8 without a mark: the console's own code page would spoil a path with an accent in it, and the install's path is compared.
 */
export function describeScript(pid: number): string {
  return `[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; $p = Get-WmiObject Win32_Process -Filter 'ProcessId=${Math.trunc(pid)}'; if ($p) { $o = $p.GetOwner(); $s = $p.GetOwnerSid(); $q = Get-WmiObject Win32_Process -Filter ('ProcessId=' + $p.ParentProcessId); ($p.Name, $p.ExecutablePath, $p.CreationDate, $o.Domain, $o.User, $q.ProcessId, $q.ExecutablePath, $q.CreationDate, $s.Sid) -join [char]9 }`;
}

/** The byte-order mark a UTF-8 writer may put first. */
const BOM = String.fromCodePoint(0xfeff);

/** The holder `describeScript` printed for `pid`: only the parts that are there. `undefined` when the process is gone (it printed nothing). */
export function parseDescription(text: string, pid: number): PortHolder | undefined {
  const line = (text.startsWith(BOM) ? text.slice(1) : text).split(/\r?\n/).find((candidate) => candidate.trim() !== '');
  if (line === undefined) return undefined;
  // Not trimmed: an empty first part (a process with no name) must not shift the others.
  const cells = line.split('\t');
  const part = (index: number): string => cells[index] ?? '';
  const only = <K extends string>(key: K, value: string): { [P in K]?: string } => (value === '' ? {} : ({ [key]: value } as { [P in K]?: string }));
  const [domain, user] = [part(3), part(4)];
  return {
    pid,
    ...only('name', part(0)),
    ...only('path', part(1)),
    ...only('started', part(2)),
    ...(domain === '' || user === '' ? {} : { owner: `${domain}\\${user}` }),
    ...only('ownerSid', part(8)),
    ...(part(5) === '' ? {} : { parent: { ...only('path', part(6)), ...only('started', part(7)) } }),
  };
}

const CIM_DATE = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.(\d{6})([+-]\d{3})$/;

/** A creation date as Windows states it, in microseconds since the epoch in UTC (the offset is part of it, so the hour the clocks repeat cannot reorder two processes); undefined when it is not one. */
export function cimMicros(raw: string): bigint | undefined {
  const match = CIM_DATE.exec(raw);
  if (match === null) return undefined;
  const [, year, month, day, hour, minute, second, micro, offset] = match.map(Number) as [number, number, number, number, number, number, number, number, number];
  const local = BigInt(Date.UTC(year, month - 1, day, hour, minute, second)) * 1000n + BigInt(micro);
  return local - BigInt(offset) * 60_000_000n;
}

/** `<SystemRoot>\System32\<tail>`, built with Windows rules on any host; `C:\Windows` when the environment has no SystemRoot or an empty one (never a relative program). */
export const systemTool = (env: NodeJS.ProcessEnv, ...tail: string[]): string => path.win32.join(env.SystemRoot || String.raw`C:\Windows`, 'System32', ...tail);

/** Two Windows paths are the same when they are the same after normalising and ignoring case. */
const samePath = (a: string, b: string): boolean => path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase();

/** Two SIDs are the same when they are equal ignoring case. */
const sameSid = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * The PowerShell that ends ONE holder by its handle and prints one word: `ended`, `gone` (no such process any more), `changed` (its creation date, program or owner is not what
 * was judged), `adopted` (its parent is alive and is a Node of this install that began before it, or its program cannot be read), `denied` (the process cannot be held) or `failed`. `judged` goes in as JSON in
 * base64, so no part of it is ever spliced into the script's own text. The handle (`.Handle`) keeps the pid from being reused while the script runs; the creation dates are
 * compared by the instant, to 1 ms (Windows states them to the microsecond, .NET to 100 ns).
 */
export function endScript(judged: { pid: number; started: string; path: string; owner: string; serverNode: string }): string {
  const encoded = Buffer.from(JSON.stringify(judged), 'utf8').toString('base64');
  return [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false',
    // Two Windows paths are the same when they are the same after GetFullPath (slashes, dot segments) and ignoring case: what `samePath` does on the module's side with path.win32.normalize.
    "function Same($a, $b) { return ([IO.Path]::GetFullPath($a) -ieq [IO.Path]::GetFullPath($b)) }",
    "function Ticks($s) { ([DateTime]::ParseExact($s.Substring(0, 21), 'yyyyMMddHHmmss.ffffff', [Globalization.CultureInfo]::InvariantCulture)).AddMinutes(-[int]$s.Substring(21)).Ticks }",
    'function EndIt($j) {',
    '  $p = Get-Process -Id $j.pid -ErrorAction SilentlyContinue',
    "  if (-not $p) { return 'gone' }",
    "  try { $null = $p.Handle } catch { return 'denied' }",
    "  $w = Get-WmiObject Win32_Process -Filter ('ProcessId=' + $j.pid)",
    "  if (-not $w) { return 'gone' }",
    "  if ([math]::Abs($p.StartTime.ToUniversalTime().Ticks - (Ticks $j.started)) -gt 10000) { return 'changed' }",
    "  if (-not ((Same $p.Path $j.path) -and (Same $w.ExecutablePath $j.path))) { return 'changed' }",
    '  $o = $w.GetOwner()',
    String.raw`  if ((($o.Domain + '\' + $o.User) -ine $j.owner)) { return 'changed' }`,
    "  $q = Get-WmiObject Win32_Process -Filter ('ProcessId=' + $w.ParentProcessId)",
    "  if ($q) {",
    "    if (-not $q.ExecutablePath) { return 'adopted' }",
    "    if ((Same $q.ExecutablePath $j.serverNode) -and -not ((Ticks $q.CreationDate) -gt (Ticks $w.CreationDate))) { return 'adopted' }",
    '  }',
    '  $p.Kill()',
    '  [void]$p.WaitForExit(10000)',
    "  return 'ended'",
    '}',
    `try { EndIt ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')) | ConvertFrom-Json) } catch { 'failed' }`,
  ].join('\n');
}

/** The holder reader of a system with no reader of its table: nobody can be named and nothing is ended (the shell names the port only). */
function createUnreadablePortHolders(deps: PortHolderDeps): PortHolders {
  return { find: () => Promise.resolve(undefined), looksOwn: () => false, ofThisInstall: () => false, lockHeld: deps.lockHeld, end: () => Promise.resolve(false) };
}

export function createPortHolders(deps: PortHolderDeps): PortHolders {
  if (deps.platform === 'linux') return deps.proc === undefined ? createUnreadablePortHolders(deps) : createLinuxPortHolders({ ...deps, proc: deps.proc }, END_BOUND_MS);
  const powershell = systemTool(deps.env, 'WindowsPowerShell', 'v1.0', 'powershell.exe');

  function table(protocol: 'TCP' | 'TCPv6'): Promise<string> {
    return deps.run(systemTool(deps.env, 'netstat.exe'), ['-ano', '-p', protocol], NETSTAT_BOUND_MS);
  }

  /** One process, read now; the parts that could not be read are absent, and a process whose reading failed is a holder known by its pid only. */
  async function describe(pid: number): Promise<PortHolder | undefined> {
    try {
      return parseDescription(await deps.run(powershell, ['-NoProfile', '-NonInteractive', '-Command', describeScript(pid)], DESCRIBE_BOUND_MS), pid);
    } catch {
      return { pid };
    }
  }

  /**
   * The holder is an orphan: its parent is gone, or is a live program that is not this install's Node, or is this install's Node that began AFTER it (a reused pid). A parent that
   * is alive but whose program cannot be read is NOT an orphan: nothing proves it is not a supervisor of this install, and the rule is to fail closed.
   */
  function isOrphan(holder: PortHolder): boolean {
    const parent = holder.parent;
    if (parent === undefined) return true;
    if (parent.path === undefined) return false;
    if (!samePath(parent.path, deps.serverNode)) return true;
    const parentStart = cimMicros(parent.started ?? '');
    const holderStart = cimMicros(holder.started ?? '');
    return parentStart !== undefined && holderStart !== undefined && parentStart > holderStart;
  }

  // The shell's own account (its token's SID), read once for the run by the first `find` or `end`. Until it is read, or when it cannot be, nothing is own.
  let ownSid: string | undefined;
  let ownSidRead: Promise<void> | undefined;
  const readOwnSid = (): Promise<void> => {
    ownSidRead ??= Promise.resolve()
      .then(() => deps.userSid?.())
      .then(
        (sid) => {
          ownSid = sid;
        },
        () => undefined,
      );
    return ownSidRead;
  };

  const isOwn = (holder: PortHolder): boolean =>
    holder.path !== undefined &&
    samePath(holder.path, deps.serverNode) &&
    holder.owner !== undefined &&
    holder.ownerSid !== undefined &&
    ownSid !== undefined &&
    sameSid(holder.ownerSid, ownSid) &&
    holder.started !== undefined &&
    isOrphan(holder);

  const looksOwn = (holders: readonly PortHolder[]): boolean => holders.length > 0 && holders.every((holder) => isOwn(holder));

  const ofThisInstall = (holders: readonly PortHolder[]): boolean => holders.some((holder) => holder.path !== undefined && samePath(holder.path, deps.serverNode));

  async function find(port: number): Promise<PortHolder[] | undefined> {
    // The IPv4 table is the one that must be read; the IPv6 one is read when the system has it (a machine without IPv6 answers an error for it).
    const pids = new Set(parseListeners(await table('TCP'), port));
    try {
      for (const pid of parseListeners(await table('TCPv6'), port)) pids.add(pid);
    } catch {
      // No IPv6 table: only the IPv4 listeners are known.
    }
    const [holders] = await Promise.all([Promise.all([...pids].map((pid) => describe(pid))), readOwnSid()]);
    return holders.filter((holder): holder is PortHolder => holder !== undefined);
  }

  /** One holder ended by its handle; true for `ended` and `gone`. The word is the last line the script printed (a warning may come before it). */
  async function endOne(holder: PortHolder): Promise<boolean> {
    if (holder.path === undefined || holder.started === undefined || holder.owner === undefined) return false;
    const script = endScript({ pid: holder.pid, started: holder.started, path: holder.path, owner: holder.owner, serverNode: deps.serverNode });
    try {
      const printed = await deps.run(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], END_BOUND_MS);
      const word = printed.split(/\r?\n/).map((line) => line.trim()).findLast((line) => line !== '');
      return word === 'ended' || word === 'gone';
    } catch {
      return false;
    }
  }

  async function end(holders: readonly PortHolder[]): Promise<boolean> {
    // Nothing is started for a holder that does not look like an own orphan now (the judgement of the caller is made again here).
    await readOwnSid();
    if (!looksOwn(holders)) return false;
    const results = await Promise.all(holders.map((holder) => endOne(holder)));
    return results.every(Boolean);
  }

  return { find, looksOwn, ofThisInstall, lockHeld: deps.lockHeld, end };
}

/** The config folder's lock, read with the worker's own evidence (`lock-reader.ts`): true when a live AIM holds it, or it cannot be read. */
export { lockIsHeld } from './lock-reader.ts';
