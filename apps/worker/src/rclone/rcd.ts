import { spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { messageOf } from '../errors.ts';
import { currentPlatform } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import { endTree as endProcessTree, SysError } from '../sys.ts';
import { resolveTool as resolveRclone, shimRefusal } from '../tools.ts';

/** How AIM starts and reaches `rclone rcd`. */
export interface RcdOptions {
  /** `<configDir>/rclone/rclone.conf`, passed as `--config`. */
  configPath: string;
  /**
   * The rc API's loopback `host:port`; `127.0.0.1:5572` when omitted. A function is asked at each start (not at
   * construction), and when that start fails because the port was taken it is asked once more for a fresh one (R735):
   * a caller that picks a free port closes its probe before rclone binds, so the port can go in between.
   */
  addr?: string | (() => string | Promise<string>);
  /** Appended to the rcd argv verbatim; the caller allowlists them. */
  extraFlags?: string[];
  /** The worker's env, which rcd starts with less its RCLONE_* settings; `process.env` when omitted. */
  env?: NodeJS.ProcessEnv;
  /** Test seam: replaces `node:child_process` spawn. */
  spawn?: typeof spawn;
  /** Test seam: replaces the global fetch. */
  fetch?: typeof fetch;
  /** Test seam: replaces sys.ts's tree killer, which ends a daemon that did not quit when asked. */
  endTree?: typeof endProcessTree;
  /** The platform the daemon is ended on; the host's when omitted. */
  platform?: Platform;
  /** Test seam: replaces the tool resolver `rclone` is found with (the tools folder first, then PATH). */
  resolveTool?: typeof resolveRclone;
  /** Worker log lines: how long each start took to answer, so a slow one shows before it becomes a failure. Nothing is logged when omitted. */
  log?: (line: string) => void;
}

/** `operations/fsinfo`, as far as AIM reads it. */
export interface FsInfo {
  Hashes: string[];
  Name: string;
  /** How finely the backend keeps modtimes, in ns; one hour or more means it keeps none. */
  Precision: number;
}

/** An `operations/stat` item, as far as AIM reads it. */
export interface StatItem {
  Size: number;
  ModTime: string;
  IsDir: boolean;
}

/** `job/status`, as far as AIM reads it. */
export interface JobStatus {
  finished: boolean;
  success: boolean;
  error: string;
}

/** One file in flight in `core/stats`. */
export interface Transfer {
  name: string;
  bytes: number;
  size: number;
}

/** `core/stats`, as far as AIM reads it. */
export interface CoreStats {
  bytes: number;
  transferring?: Transfer[];
}

/** One `operations/list` entry, as far as AIM reads it. */
export interface ListItem {
  Path: string;
  IsDir: boolean;
  Size: number;
  /** RFC 3339, with up to nanoseconds; rclone sends it unless asked not to, a backend without modtimes sends a fixed one. */
  ModTime?: string;
}

/** The `operations/list` options AIM asks for beyond the depth. */
export interface ListOptions {
  /** Every level below `remote`, `Path` relative to it. */
  recurse?: boolean;
  /** Skip the directory entries. */
  filesOnly?: boolean;
}

const RCLONE = 'rclone';
const DEFAULT_ADDR = '127.0.0.1:5572';
/**
 * How long a new rcd has to answer `core/pid` with its own pid, counted from the spawn. Starting rclone.exe (a 70 MB Go program) takes 0.15 s on an
 * idle Windows PC but 2 to 9 s, and once 16 s, when every core is busy (measured with 24 busy processes on 12 cores, and under the worker's own test
 * run), and AIM itself keeps the cores busy while it transcodes an import. A child that dies, or is stopped, ends the wait at once, so a long bound
 * costs nothing but the time a child that is alive and silent is given. What follows a bound that runs out is the end of the child (on POSIX
 * KILL_GRACE_MS, then up to STOP_GRACE_MS; on Windows ONE process list, asked for at most RCD_END_LIST_MS, and one taskkill, which answers in
 * about a tenth of a second and was measured up to 4 s under the heaviest load): bound plus that end must stay under the web's SLOW_CALL_TIMEOUT_MS, which
 * the remotes route and the exporter's Test button use. The arithmetic, pinned in rcd.test.ts: an end that answers is RCD_END_LIST_MS (1 s) and a taskkill
 * (1 s) inside KILL_GRACE_MS, so 20 + 2 + 3 (STOP_GRACE_MS) = 25 s with 5 s to spare; at the heaviest measured taskkill, 20 + 1 + 4 + 3 = 28 s, still
 * before the web's 30 s. A list that does not answer in RCD_END_LIST_MS ends rcd through its handle alone (it has no children to speak of), so the list
 * never adds more than that second. A wedged taskkill (TASKKILL_TIMEOUT_MS 10 s in sys.ts) can pass the web's 30 s: only that reaches it. Were the web's timer to fire
 * first the page would say the import service is restarting, which is not what happened. The worker answers 500 "Internal error" for the failure
 * either way; rclone's own words (`did not answer on <addr> within 20 s`, its stderr) reach the worker log and a failed job, not that page.
 */
export const READY_TIMEOUT_MS = 20_000;
/** How long ending rcd on Windows waits for the process list: rcd has no children to speak of, so a slow list costs nothing but the handle-only end (see READY_TIMEOUT_MS). */
export const RCD_END_LIST_MS = 1_000;
const POLL_MS = 100;
/** How long one `core/pid` probe may take, so a probe left hanging does not use up READY_TIMEOUT_MS. */
const PROBE_TIMEOUT_MS = 1_000;
/**
 * How long any other rc call may take: above rclone's own 1 min connect timeout, so a remote that
 * cannot be reached fails in rclone's words; a wedged rcd (a hung mount, say) fails here.
 */
const CALL_TIMEOUT_MS = 120_000;
/** How long the child has to exit after it was asked to quit, and again after it was ended. */
export const STOP_GRACE_MS = 3_000;
/** How long `core/quit` may take to be answered, so a hung daemon does not stall a shutdown. */
const QUIT_TIMEOUT_MS = 1_000;
/** The stderr kept for error messages. */
const TAIL_CHARS = 4096;
const JSON_HEADERS = { 'content-type': 'application/json' };
/** The RCLONE_* settings rcd keeps from the parent: an encrypted rclone.conf needs them. */
const KEPT_RCLONE_ENV = new Set(['RCLONE_CONFIG_PASS', 'RCLONE_PASSWORD_COMMAND']);

/**
 * `env` without its RCLONE_* settings, bar KEPT_RCLONE_ENV: a stray RCLONE_DRY_RUN or
 * RCLONE_IGNORE_EXISTING would turn every copy into a no-op reported as success (R101).
 * Names compare upper-cased, as Windows reads them.
 */
function rcdEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => {
      const name = key.toUpperCase();
      return !name.startsWith('RCLONE_') || KEPT_RCLONE_ENV.has(name);
    }),
  );
}

/** What rclone says when its rc port is taken, in each platform's words. The same list is `PORT_TAKEN` in `test/helpers/net.ts`; production does not import a test helper. */
const PORT_TAKEN = ['eaddrinuse', 'address already in use', 'only one usage of each socket address'];

/** Whether a start failed because its port was taken: rclone's stderr (a SysError's) or the message says so. */
function isBindFailure(err: unknown): boolean {
  const said = `${err instanceof SysError ? err.stderr : ''}\n${messageOf(err)}`.toLowerCase();
  return PORT_TAKEN.some((text) => said.includes(text));
}

/** A failed rc call: a non-2xx answer's HTTP status and rclone's `error` text, or status 0 when no answer came. */
export class RcloneError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'RcloneError';
    this.status = status;
  }
}

/** The `error` of an rc error body; the body as text when it is not JSON with one; else `HTTP <status>`. */
function errorText(status: number, text: string): string {
  try {
    const error = (JSON.parse(text) as { error?: unknown } | null)?.error;
    if (typeof error === 'string' && error !== '') return error;
  } catch {
    // Not JSON: the text itself is the message.
  }
  return text.trim() || `HTTP ${status}`;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** True when `p` settles within `ms`. */
async function settlesWithin(p: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([p.then(() => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** An rc answer, read whole. */
interface Answer {
  ok: boolean;
  status: number;
  text: string;
}

type RcdProcess = ChildProcessByStdio<null, Readable, Readable>;

/** One spawned `rclone rcd`: whether it answered, how it ended, and the tail of its stderr. */
class RcdChild {
  readonly child: RcdProcess;
  /** The instant just after the spawn: an upper bound of the child's creation (`EndTreeOptions.startedAt`). Built right after the spawn. */
  readonly spawnedAt = Date.now();
  /** Settles once the child has closed its pipes, or failed to spawn. */
  readonly closed: Promise<void>;
  ready = false;
  ended = false;
  code: number | null = null;
  signal: NodeJS.Signals | null = null;
  spawnError: Error | undefined;
  private tail = '';

  constructor(child: RcdProcess) {
    this.child = child;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.closed = promise;
    const end = (): void => {
      this.ended = true;
      resolve();
    };
    child.stdout.resume();
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.tail = (this.tail + chunk).slice(-TAIL_CHARS);
    });
    // `close` rather than `exit`: by then the stderr that explains the exit has been read.
    child.once('close', (code, signal) => {
      this.code = code;
      this.signal = signal;
      end();
    });
    // Without a pid the spawn itself failed. A later error (a failed kill) leaves the child running.
    child.on('error', (err) => {
      if (child.pid !== undefined) return;
      this.spawnError ??= err;
      end();
    });
  }

  /** Whether the process has exited (its `close` may still wait for stdio something else holds); a pid read after that may be another process's. */
  get exited(): boolean {
    return typeof this.child.exitCode === 'number' || typeof this.child.signalCode === 'string';
  }

  get stderrTail(): string {
    return this.tail.trim();
  }

  /** Why the child ended before it answered. */
  endReason(): string {
    if (this.spawnError) return `rclone rcd could not start: ${this.spawnError.message}`;
    const how = this.signal ? `was killed by ${this.signal}` : `exited with code ${this.code}`;
    return `rclone rcd ${how} before answering`;
  }

}

/** Starts `rclone rcd` on first use and drives it over the rc API (POST JSON to `http://<addr>/<path>`). */
export class Rcd {
  private readonly source: RcdOptions['addr'];
  private readonly configPath: string;
  private readonly extraFlags: string[];
  /** The address the current (or last) child was given; undefined while an address function has not been asked yet. */
  private addr: string | undefined;
  private args: string[] = [];
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly spawnFn: typeof spawn;
  private readonly fetchFn: typeof fetch;
  private readonly endTreeFn: typeof endProcessTree;
  private readonly platform: Platform;
  private readonly resolveFn: typeof resolveRclone;
  private readonly log: (line: string) => void;
  private proc: RcdChild | null = null;
  private starting: Promise<void> | null = null;
  /** Settles once every stop() so far has seen its child exit and the start it cut short fail. */
  private stopped: Promise<void> = Promise.resolve();
  private spawned = 0;
  /** Counts stop() calls, so a start that was choosing its address when one came spawns nothing. */
  private stops = 0;

  constructor(opts: RcdOptions) {
    this.source = opts.addr;
    this.configPath = opts.configPath;
    this.extraFlags = opts.extraFlags ?? [];
    if (typeof opts.addr !== 'function') this.bind(opts.addr ?? DEFAULT_ADDR);
    this.env = opts.env;
    this.spawnFn = opts.spawn ?? spawn;
    this.fetchFn = opts.fetch ?? fetch;
    this.endTreeFn = opts.endTree ?? endProcessTree;
    this.platform = opts.platform ?? currentPlatform();
    this.resolveFn = opts.resolveTool ?? resolveRclone;
    this.log = opts.log ?? (() => {});
  }

  /**
   * How many children this Rcd has spawned. rclone numbers jobs per process from 1, so a job id
   * means something only to the child that issued it (R109).
   */
  get starts(): number {
    return this.spawned;
  }

  /** Starts rcd unless one is up; concurrent callers share one start, and a dead child is replaced. */
  async ensure(): Promise<void> {
    if (this.proc?.ready && !this.proc.ended) return;
    this.starting ??= this.start().finally(() => {
      this.starting = null;
    });
    await this.starting;
  }

  /**
   * POSTs `body` to the rc `path`; a non-2xx answer, no answer within CALL_TIMEOUT_MS, or no
   * answer at all throws RcloneError. Does not start rcd.
   */
  async call<T>(path: string, body: Record<string, unknown> = {}): Promise<T> {
    const { ok, status, text } = await this.post(path, body, CALL_TIMEOUT_MS);
    if (!ok) throw new RcloneError(status, errorText(status, text));
    return JSON.parse(text) as T;
  }

  /** `config/listremotes`: the remote names in the config. */
  async listRemotes(): Promise<string[]> {
    const { remotes } = await this.call<{ remotes?: string[] | null }>('config/listremotes');
    return remotes ?? [];
  }

  /** `operations/fsinfo`: the hashes and name of `fs`. */
  fsInfo(fs: string): Promise<FsInfo> {
    return this.call('operations/fsinfo', { fs });
  }

  /** `operations/stat`: the object at `remote` in `fs`, or null when there is none. */
  async stat(fs: string, remote: string): Promise<StatItem | null> {
    const { item } = await this.call<{ item?: StatItem | null }>('operations/stat', {
      fs,
      remote,
    });
    return item ?? null;
  }

  /**
   * Starts an async `operations/copyfile` with `config` as its `_config`; returns the job id. `group`
   * names the job's stats group, a name the caller chose (`_group`), so a job whose start was not
   * answered in time can still be stopped with `stopGroup` and its bytes read with `stats(group)` (239).
   */
  async copyFile(
    srcFs: string,
    srcRemote: string,
    dstFs: string,
    dstRemote: string,
    config?: Record<string, unknown>,
    group?: string,
  ): Promise<number> {
    const { jobid } = await this.call<{ jobid: number }>('operations/copyfile', {
      srcFs,
      srcRemote,
      dstFs,
      dstRemote,
      _async: true,
      _config: config,
      _group: group,
    });
    return jobid;
  }

  /** `job/status` of an async job. */
  jobStatus(id: number): Promise<JobStatus> {
    return this.call('job/status', { jobid: id });
  }

  /**
   * `core/stats`, for one stats group or summed over all. A copy's group is the `_group` it was started in
   * (`copyFile`'s `group`); `job/<id>` is the name SharedRcd's façade gives a copy's job id, which it
   * translates for the child that issued it, not a group of this class (141).
   */
  stats(group?: string): Promise<CoreStats> {
    return this.call('core/stats', { group });
  }

  /** `job/stop`: cancels an async job. */
  async stopJob(id: number): Promise<void> {
    await this.call('job/stop', { jobid: id });
  }

  /** `core/stats-delete`: forgets a stats group, which rclone keeps for a group a caller named (a job's own `job/<id>` it drops itself). */
  async deleteStats(group: string): Promise<void> {
    await this.call('core/stats-delete', { group });
  }

  /** `job/stopgroup`: cancels every job of the stats group, one whose id the caller never learned included. */
  async stopGroup(group: string): Promise<void> {
    await this.call('job/stopgroup', { group });
  }

  /** `operations/list` of `remote` in `fs`, `maxDepth` levels deep (every level with `opt.recurse`). */
  async list(fs: string, remote: string, maxDepth = 1, opt: ListOptions = {}): Promise<ListItem[]> {
    const { list } = await this.call<{ list?: ListItem[] | null }>('operations/list', {
      fs,
      remote,
      opt: { maxDepth, ...opt },
    });
    return list ?? [];
  }

  /**
   * Stops the child (asks it to quit, then ends its tree) and waits for it to exit, and for a start it cut
   * short to fail; a stop() while another is under way waits for that one too. Safe to repeat.
   */
  async stop(): Promise<void> {
    this.stops += 1;
    const proc = this.proc;
    this.proc = null;
    const starting = this.starting?.catch(() => undefined);
    const stopping = Promise.all([this.stopped, proc && this.terminate(proc), starting]).then(() => undefined);
    // A failed stop is this caller's to see; a later stop() still waits for it, then goes on.
    this.stopped = stopping.catch(() => undefined);
    await stopping;
  }

  /**
   * Ends `proc`. A daemon that has answered `core/pid` with its own pid is first asked to quit through `core/quit` (on every
   * platform) and given STOP_GRACE_MS to exit; one that never proved itself is not, since another rcd may hold the port (R101).
   * What is still running then, or could not be asked, is ended with the tree killer, and waited for once more.
   */
  private async terminate(proc: RcdChild): Promise<void> {
    if (proc.ended) return;
    if (proc.ready && (await this.quit()) && (await settlesWithin(proc.closed, STOP_GRACE_MS))) return;
    // The daemon may have exited while it was asked to (or while the asking failed): its pid is then no one's to signal.
    const pid = proc.child.pid;
    if (pid !== undefined && !proc.ended && !proc.exited) {
      const closed = new AbortController();
      proc.closed.then(() => closed.abort(), () => undefined);
      await this.endTreeFn(pid, { platform: this.platform, grace: true, cancel: closed.signal, fallback: (signal) => proc.child.kill(signal), exited: () => proc.ended || proc.exited, listTimeoutMs: RCD_END_LIST_MS, startedAt: proc.spawnedAt, warn: (line) => this.say(line) });
    }
    await settlesWithin(proc.closed, STOP_GRACE_MS);
  }

  /** How the child was ended (what was left running): stderr and the worker's log; a log that throws loses the line, never the end. */
  private say(line: string): void {
    console.error(line);
    try {
      this.log(line);
    } catch {
      // The note is lost; the end goes on.
    }
  }

  /** Posts `core/quit`; whether rcd accepted it. A daemon that cannot be reached, or does not answer in QUIT_TIMEOUT_MS, is ended instead. */
  private async quit(): Promise<boolean> {
    try {
      return (await this.post('core/quit', {}, QUIT_TIMEOUT_MS)).ok;
    } catch {
      return false;
    }
  }

  /** Gives the next child, and the calls after it, `addr`. */
  private bind(addr: string): void {
    this.addr = addr;
    this.args = ['rcd', '--rc-addr', addr, '--rc-no-auth', '--config', this.configPath, ...this.extraFlags];
  }

  /** Starts a child; with an address function, once more on a fresh address when the port was taken (R735). */
  private async start(): Promise<void> {
    const source = this.source;
    if (typeof source !== 'function') return this.spawnChild();
    try {
      await this.startAt(source);
    } catch (err) {
      // `proc` is null once stop() has taken the failed child: a stopped start is not tried again.
      if (!isBindFailure(err) || this.proc === null) throw err;
      await this.startAt(source);
    }
  }

  private async startAt(source: () => string | Promise<string>): Promise<void> {
    const stops = this.stops;
    const addr = await source();
    if (this.stops !== stops) throw new Error('rclone rcd was stopped before it started');
    this.bind(addr);
    await this.spawnChild();
  }

  private async spawnChild(): Promise<void> {
    // A stop() during the lookup finds no child to end, so the start must give itself up afterwards (as one during the address lookup does).
    const stops = this.stops;
    const found = await this.resolveFn(RCLONE);
    if (this.stops !== stops) throw new Error('rclone rcd was stopped before it started');
    // A .cmd shim is never started (design 5.4), and a name that is nowhere is not handed to the system by its bare name (on Windows
    // that would search the working directory): it fails as a spawn of a missing program did.
    if (found === undefined) throw new SysError(RCLONE, this.args, null, '', `rclone rcd could not start: spawn ${RCLONE} ENOENT`);
    if (!found.runnable) throw new SysError(RCLONE, this.args, null, '', shimRefusal(found), 'failed');
    this.spawned += 1;
    const proc = new RcdChild(
      this.spawnFn(found.path, this.args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: rcdEnv(this.env ?? process.env),
      }),
    );
    this.proc = proc;
    const began = Date.now();
    try {
      await this.waitReady(proc, began + READY_TIMEOUT_MS);
    } catch (err) {
      await this.terminate(proc);
      throw err;
    }
    proc.ready = true;
    this.log(`rclone rcd answered on ${this.addr} after ${Date.now() - began} ms (pid ${proc.child.pid})`);
  }

  /**
   * Polls `core/pid` every POLL_MS until it answers with our child's pid, so an rcd some other
   * process left on the port is never driven (R101); fails once the child ends, once stop() has
   * taken it, or at `deadline`. `foreignPid` is the last other pid that answered.
   */
  private async waitReady(proc: RcdChild, deadline: number, foreignPid?: number): Promise<void> {
    if (this.proc !== proc) throw this.startError(proc, 'rclone rcd was stopped before it answered', foreignPid);
    if (proc.ended) throw this.startError(proc, proc.endReason(), foreignPid);
    const left = deadline - Date.now();
    if (left <= 0) {
      const reason = `rclone rcd did not answer on ${this.addr} within ${READY_TIMEOUT_MS / 1000} s`;
      throw this.startError(proc, reason, foreignPid);
    }
    const pid = await this.answeringPid(Math.min(left, PROBE_TIMEOUT_MS));
    if (pid !== undefined && pid === proc.child.pid && this.proc === proc) return;
    await sleep(Math.min(POLL_MS, left));
    return this.waitReady(proc, deadline, pid ?? foreignPid);
  }

  /** The pid the rcd on `addr` reports from `core/pid`; undefined while nothing answers with one. */
  private async answeringPid(timeoutMs: number): Promise<number | undefined> {
    try {
      const { ok, text } = await this.post('core/pid', {}, timeoutMs);
      const { pid } = JSON.parse(text) as { pid?: unknown };
      return ok && typeof pid === 'number' ? pid : undefined;
    } catch {
      return undefined; // not listening yet, or not rclone
    }
  }

  /** POSTs `body` to the rc `path` and reads the answer; RcloneError (status 0) when none came within `timeoutMs`. */
  private async post(path: string, body: Record<string, unknown>, timeoutMs: number): Promise<Answer> {
    if (this.addr === undefined) throw new RcloneError(0, 'rclone rcd unreachable: it has not started, so it has no address yet');
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      const res = await this.fetchFn(`http://${this.addr}/${path}`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify(body),
        signal: abort.signal,
      });
      return { ok: res.ok, status: res.status, text: await res.text() };
    } catch (err) {
      const reason = abort.signal.aborted
        ? `rclone rcd did not answer ${path} within ${timeoutMs / 1000} s`
        : `rclone rcd unreachable: ${messageOf(err)}`;
      throw new RcloneError(0, reason);
    } finally {
      clearTimeout(timer);
    }
  }

  /** `reason`, the port's holder when another rcd answered, and the stderr tail. */
  private startError(proc: RcdChild, reason: string, foreignPid: number | undefined): SysError {
    const held =
      foreignPid === undefined ? '' : `; the port is held by another process (pid ${foreignPid})`;
    return new SysError(RCLONE, this.args, proc.code, proc.stderrTail, reason + held);
  }
}
