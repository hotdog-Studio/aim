import { spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Readable } from 'node:stream';
import { afterAwake } from '../awake-timer.ts';
import type { OneShotTimer } from '../awake-timer.ts';
import { messageOf } from '../errors.ts';
import { currentPlatform } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import { exitedWithCode } from '../exit-words.ts';
import { endTree as endProcessTree, SysError } from '../sys.ts';
import { leftOutWords, resolveTool as resolveRclone, shimRefusal, withRunSettings } from '../tools.ts';

/** How AIM starts and reaches `rclone rcd`. */
export interface RcdOptions {
  /** `<configDir>/rclone/rclone.conf`, passed as `--config`. */
  configPath: string;
  /**
   * The rc API's loopback `host:port`: only a literal `127.0.0.1:<port>` can open the start's gate (rclone's own line names the address as an IP, and the
   * line is compared whole); a host name or an IPv6 address would never be announced, and the start would end at its time limit. A string is used as it is. A function is asked at each start (not at
   * construction), and when that start fails because the port was taken it is asked once more for a fresh one (R735):
   * a caller that picks a free port closes its probe before rclone binds, so the port can go in between.
   * When omitted (production): `127.0.0.1:5572` at every start, and when that port is taken one free loopback port,
   * picked by the same rule, for the one retry; `rclone rcd answered on <addr>` in the worker's log names the real one.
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
 * the remotes route and the exporter's Test button use. The arithmetic, pinned in rcd.test.ts: an end that answers is RCD_END_LIST_MS (2 s) and a taskkill
 * (1 s), so 20 + 3 + 3 (STOP_GRACE_MS) = 26 s with 4 s to spare; at the heaviest measured taskkill, 20 + 2 + 4 + 3 = 29 s, still
 * before the web's 30 s. A list that does not answer in RCD_END_LIST_MS ends rcd through its handle alone (it has no children to speak of), so the list
 * never adds more than those two seconds. A wedged taskkill (TASKKILL_TIMEOUT_MS 10 s in sys.ts) can pass the web's 30 s: only that reaches it. Were the web's timer to fire
 * first the page would say the import service is restarting, which is not what happened. The worker answers 500 "Internal error" for the failure
 * either way; rclone's own words (`did not answer on <addr> within 20 s`, its stderr) reach the worker log and a failed job, not that page.
 *
 * With no address given (production) a start whose port is held is tried once more on a free port (see `start()`), which is a second start inside the same call:
 * the figures above hold for each start, not for the pair. A held port is told by the first child's exit (128 ms measured with the real rclone on Windows), so the
 * usual cost is one more start (0.15 s on an idle PC, 2 to 9 s under load), well inside the 30 s. Only a PC loaded enough that the first child takes seconds to fail its
 * bind, followed by a slow second child, passes it. The hard worst case is arithmetic, not a measurement: (20 + 5) + (20 + 5) = about 50 s, about 56 s with the heaviest taskkill
 * (2 x 28). It is not a realistic path, because the first attempt retries only when it ended with the bind text, which a child that is merely slow never shows. A caller of the
 * web's remotes route or the exporter's Test button then sees the web's 30 s timer fire first: the page says the import service is restarting while the start goes on, and then succeeds.
 */
export const READY_TIMEOUT_MS = 20_000;
/**
 * How long ending rcd on Windows waits for the process list: rcd has no children to speak of, so a slow list costs nothing but the handle-only end (see READY_TIMEOUT_MS). The list takes
 * 1.0 to 1.5 s on this PC (40 runs, idle, cold and under load; one outlier of 3.4 s, see `LIST_TIMEOUT_MS` in sys.ts), so the 1 s of before fell back to the handle every time; 2 s is
 * 1.4 times the slowest ordinary run.
 */
export const RCD_END_LIST_MS = 2_000;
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
/** Random bytes in each of the user name and the password made for a child (192 bits; the brief asks for 128). */
const CREDENTIAL_BYTES = 24;
/** The date and time rclone's default log format puts before each line (`2026/11/19 04:07:21 NOTICE: ...`). */
const LOG_TIME = /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2} /;
/** What a no-auth rcd answers (403) to a call that needs authentication, in rclone's words. */
const AUTH_NOT_SET = /authentication must be set up on the rc server/;
/** The RCLONE_* settings rcd keeps from the parent: an encrypted rclone.conf needs them. */
const KEPT_RCLONE_ENV = new Set(['RCLONE_CONFIG_PASS', 'RCLONE_PASSWORD_COMMAND']);

/**
 * `env` without its RCLONE_* settings, bar KEPT_RCLONE_ENV: a stray RCLONE_DRY_RUN or
 * RCLONE_IGNORE_EXISTING would turn every copy into a no-op reported as success (R101), and a stray
 * RCLONE_RC_NO_AUTH, RCLONE_RC_HTPASSWD, RCLONE_RC_ADDR or RCLONE_RC_USER would weaken or replace the rc settings
 * AIM gives each child (see Endpoint). Names compare upper-cased, as Windows reads them.
 */
function rcdEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => {
      const name = key.toUpperCase();
      return !name.startsWith('RCLONE_') || KEPT_RCLONE_ENV.has(name);
    }),
  );
}

/**
 * How one child is reached: its loopback address and the user name and password made for it alone, which live in memory
 * only. They reach rclone through its environment (`RCLONE_RC_USER`, `RCLONE_RC_PASS`), never its command line, which other
 * accounts can read on Linux and process tools show. A request carries them only to the address this child holds.
 */
class Endpoint {
  readonly addr: string;
  private readonly user = randomBytes(CREDENTIAL_BYTES).toString('base64url');
  private readonly pass = randomBytes(CREDENTIAL_BYTES).toString('base64url');
  /** The `Authorization` header value; base64url has no `:`, so the user name is whole. */
  private readonly token = Buffer.from([this.user, this.pass].join(':')).toString('base64');
  readonly authorization = `Basic ${this.token}`;

  constructor(addr: string) {
    this.addr = addr;
  }

  /**
   * Whether `stderr` holds rclone's own complete line (date, time, `NOTICE: Serving remote control on http://<addr>/`, which it writes at its default
   * level once its listen has succeeded) for THIS child's address. The whole line and no other: rclone echoes a bad flag's value before it exits, so
   * the phrase alone, or another address, proves nothing; the last piece has no line end yet and is not counted.
   */
  announcedIn(stderr: string): boolean {
    const lines = stderr.split(/\r?\n/);
    lines.pop();
    const said = `NOTICE: Serving remote control on http://${this.addr}/`;
    return lines.some((line) => line.replace(LOG_TIME, '') === said);
  }

  /** The two variables rclone reads its rc credentials from. */
  env(): NodeJS.ProcessEnv {
    return { RCLONE_RC_USER: this.user, RCLONE_RC_PASS: this.pass };
  }

  /** `text` with the credentials (and the header's base64 of them) masked, for anything an error, a log line or a page may show. */
  scrub(text: string): string {
    const secrets = [this.user, this.pass, this.token];
    return secrets.reduce((said, secret) => said.replaceAll(secret, '***'), text);
  }
}

/** A loopback `host:port` on a port nothing listens on right now: the OS gives one for port 0, and the listener is closed before rclone binds it (so the start that uses it is tried again once, R735). */
async function freeLoopbackAddr(): Promise<string> {
  const server = net.createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    return `127.0.0.1:${(server.address() as AddressInfo).port}`;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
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

/** `setTimeout` as the one-shot timer `afterAwake` slices. */
const realTimer: OneShotTimer = (fn, ms) => {
  const handle = setTimeout(fn, ms);
  return () => clearTimeout(handle);
};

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
  /** The address and the credentials this child was started with. */
  readonly endpoint: Endpoint;
  /** Settles once its stderr says the rc server listens: only then may a request carry its password. */
  readonly serving: Promise<void>;
  /** The instant just after the spawn: an upper bound of the child's creation (`EndTreeOptions.startedAt`). Built right after the spawn. */
  readonly spawnedAt = Date.now();
  /** Settles once the child has closed its pipes, or failed to spawn. */
  readonly closed: Promise<void>;
  ready = false;
  /** Something other than this child answered where it should be, and refused its password: it is replaced, and never told that password. */
  distrusted = false;
  ended = false;
  code: number | null = null;
  signal: NodeJS.Signals | null = null;
  spawnError: Error | undefined;
  private tail = '';

  constructor(child: RcdProcess, endpoint: Endpoint) {
    this.child = child;
    this.endpoint = endpoint;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.closed = promise;
    const listening = Promise.withResolvers<void>();
    this.serving = listening.promise;
    const end = (): void => {
      this.ended = true;
      resolve();
    };
    child.stdout.resume();
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      const seen = this.tail + chunk;
      this.tail = seen.slice(-TAIL_CHARS);
      if (endpoint.announcedIn(seen)) listening.resolve();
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

  /** The stderr kept, with the credentials masked: rclone does not echo them, but nothing here may depend on that. */
  get stderrTail(): string {
    return this.endpoint.scrub(this.tail.trim());
  }

  /** Why the child ended before it answered. */
  endReason(): string {
    if (this.spawnError) return `rclone rcd could not start: ${this.spawnError.message}`;
    const how = this.signal ? `was killed by ${this.signal}` : exitedWithCode(this.code);
    return `rclone rcd ${how} before answering`;
  }

}

/** Starts `rclone rcd` on first use and drives it over the rc API (POST JSON to `http://<addr>/<path>`). */
export class Rcd {
  /** Where each child listens: one fixed address that is never retried, or a source asked at each start (`attempt` 1 is the one retry after a taken port). */
  private readonly source: string | ((attempt: 0 | 1) => string | Promise<string>);
  private readonly configPath: string;
  private readonly extraFlags: string[];
  /** The address the last child was asked to listen on, for the log line of a retry. */
  private lastAddr: string | undefined;
  /** How the calls reach the child that answered, until it ends or is distrusted: undefined means no calls may be made. */
  private live: Endpoint | undefined;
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
    const { addr } = opts;
    // Production gives no address: 5572 at every start, the usual one, and a free port when it is held.
    this.source = typeof addr === 'function' ? () => addr() : (addr ?? ((attempt) => (attempt === 0 ? DEFAULT_ADDR : freeLoopbackAddr())));
    this.configPath = opts.configPath;
    this.extraFlags = opts.extraFlags ?? [];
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
    // A child that has exited is replaced even before its `close` (which waits for its pipes, and can lag): see start().
    if (this.proc?.ready && !this.proc.ended && !this.proc.exited && !this.proc.distrusted) return;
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
    const endpoint = this.reachable();
    const { ok, status, text } = await this.post(endpoint, path, body, CALL_TIMEOUT_MS);
    if (status === 401 || (status === 403 && AUTH_NOT_SET.test(text))) throw this.refusedBy(endpoint, status);
    if (!ok) throw new RcloneError(status, errorText(status, endpoint.scrub(text)));
    return JSON.parse(text) as T;
  }

  /** How calls reach the child that is up; RcloneError (status 0) while none is, so nothing is sent to an address no child is known to hold. */
  private reachable(): Endpoint {
    const { live, proc } = this;
    const notRunning = (): RcloneError => new RcloneError(0, 'rclone rcd unreachable: it is not running, so it has no address yet');
    // A child must have gone live and still be the current one (each alone, so a missing `proc` refuses whatever `live` is)...
    if (live === undefined || proc === null) throw notRunning();
    // ...and be the very child that went live and not have exited: after its exit (before its `close`, which can lag behind) its address may be another program's.
    if (proc.endpoint !== live || proc.exited) throw notRunning();
    return live;
  }

  /**
   * What answered where the child should be refused its password (a no-auth rcd says 403): that is not AIM's rclone, whose own
   * password it was made for, so nothing more is sent there. The child is replaced at the next ensure(): ended without being told
   * its password again, and the next start asks for 5572 first like any other, with new credentials. Its jobs are lost, as in any restart.
   */
  private refusedBy(endpoint: Endpoint, status: number): RcloneError {
    if (this.proc?.endpoint === endpoint) this.proc.distrusted = true;
    if (this.live === endpoint) this.live = undefined;
    return new RcloneError(status, `something other than AIM's own rclone answered on ${endpoint.addr} and refused the password made for it; AIM will start rclone again`);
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
    this.live = undefined;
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
    if (proc.ready && !proc.distrusted && !proc.exited && (await this.quit(proc.endpoint)) && (await settlesWithin(proc.closed, STOP_GRACE_MS))) return;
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
  private async quit(endpoint: Endpoint): Promise<boolean> {
    try {
      return (await this.post(endpoint, 'core/quit', {}, QUIT_TIMEOUT_MS)).ok;
    } catch {
      return false;
    }
  }

  /**
   * Starts a child on the address the source gives. With a source, once more on a fresh address when the port was taken (R735),
   * and every start asks for the same first address again (5572 in production). That second start adds at most one more
   * READY_TIMEOUT_MS plus the end of its child to the worst case of a start; a taken port is normally told by the first child's exit
   * within a fraction of a second (128 ms measured), so the usual cost is one more start (the arithmetic is above READY_TIMEOUT_MS).
   *
   * The child it replaces is ended first when it is distrusted, and is given STOP_GRACE_MS to close when it has exited but not closed (a grandchild
   * holding its pipes can keep `close` back for ever; the process is gone and so is its port, so the new child starts then, and the stale one is only
   * a handle that nothing is sent to). A stop() that comes during either wait has already counted itself and found no child to end, so the start gives itself up.
   */
  private async start(): Promise<void> {
    const stops = this.stops;
    const old = this.proc;
    this.live = undefined;
    if (old?.distrusted) {
      this.proc = null;
      await this.terminate(old);
    } else if (old?.exited && !old.ended) {
      await settlesWithin(old.closed, STOP_GRACE_MS);
    }
    if (this.stops !== stops) throw new Error('rclone rcd was stopped before it started');
    const source = this.source;
    if (typeof source === 'string') return this.spawnChild(source);
    try {
      await this.startAt(source, 0);
    } catch (err) {
      // `proc` is null once stop() has taken the failed child: a stopped start is not tried again.
      if (!isBindFailure(err) || this.proc === null) throw err;
      await this.startAt(source, 1);
    }
  }

  private async startAt(source: (attempt: 0 | 1) => string | Promise<string>, attempt: 0 | 1): Promise<void> {
    const stops = this.stops;
    const addr = await source(attempt);
    if (this.stops !== stops) throw new Error('rclone rcd was stopped before it started');
    if (attempt === 1) this.log(`rclone rcd could not use ${this.lastAddr} (its port is held by another program); starting it on ${addr}`);
    await this.spawnChild(addr);
  }

  private async spawnChild(addr: string): Promise<void> {
    const args = ['rcd', '--rc-addr', addr, '--config', this.configPath, ...this.extraFlags];
    // A stop() during the lookup finds no child to end, so the start must give itself up afterwards (as one during the address lookup does).
    const stops = this.stops;
    const found = await this.resolveFn(RCLONE);
    if (this.stops !== stops) throw new Error('rclone rcd was stopped before it started');
    // A .cmd shim is never started (design 5.4), and a name that is nowhere is not handed to the system by its bare name (on Windows
    // that would search the working directory): it fails as a spawn of a missing program did.
    // A program the installer left out is said so, not as a missing program.
    if (found === undefined) throw new SysError(RCLONE, args, null, '', leftOutWords(RCLONE) ?? `rclone rcd could not start: spawn ${RCLONE} ENOENT`);
    if (!found.runnable) throw new SysError(RCLONE, args, null, '', shimRefusal(found), 'failed');
    this.lastAddr = addr;
    // New credentials for every child, the second try on a fresh address and a restart after a death included.
    const endpoint = new Endpoint(addr);
    this.spawned += 1;
    const proc = new RcdChild(
      this.spawnFn(found.path, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: withRunSettings({ ...rcdEnv(this.env ?? process.env), ...endpoint.env() }, found.run),
      }),
      endpoint,
    );
    this.proc = proc;
    const began = Date.now();
    try {
      const deadline = began + READY_TIMEOUT_MS;
      await this.waitServing(proc, deadline, args);
      await this.waitReady(proc, deadline, args);
    } catch (err) {
      await this.terminate(proc);
      throw err;
    }
    proc.ready = true;
    this.live = endpoint;
    // A child that has ended is not asked anything more, whoever holds its port next.
    void proc.closed.then(() => {
      if (this.live === endpoint) this.live = undefined;
    });
    this.log(`rclone rcd answered on ${addr} after ${Date.now() - began} ms (pid ${proc.child.pid})`);
  }

  /**
   * Waits until the child says it listens. Nothing is sent before: a request now could reach a program that holds the port (the child
   * then fails to bind and ends), and a password that reached it must never be one a child can still be reached with. Fails once the
   * child ends, once stop() has taken it, or at `deadline`.
   *
   * What protects the password is this gate (the line comes from rclone's own stderr, which no other account can write to, after its listen
   * succeeded) and the operating system refusing a second bind of the address. The pid check of the probe proves NOTHING about who answers:
   * pids are public, and Basic auth proves the client to the server, never the server to the client. A holder that binds the same address
   * beside the child is not retried on a free port either: tried on Windows, a same-account SO_REUSEADDR bind of rclone's address was refused
   * (WSAEACCES). On Linux it is the kernel's rule that a second bind of a listening address needs SO_REUSEPORT on both sockets, which rclone does not set;
   * that was not tried here. Were the case to arise, a retry would only hide it, and the start fails naming the holder.
   */
  private async waitServing(proc: RcdChild, deadline: number, args: string[]): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), Math.max(deadline - Date.now(), 0));
    });
    try {
      const first = await Promise.race([proc.serving.then(() => 'serving' as const), proc.closed.then(() => 'ended' as const), late]);
      if (this.proc !== proc) throw this.startError(proc, args, 'rclone rcd was stopped before it answered', undefined);
      if (first === 'ended') throw this.startError(proc, args, proc.endReason(), undefined);
      if (first === 'late') throw this.startError(proc, args, `rclone rcd did not answer on ${proc.endpoint.addr} within ${READY_TIMEOUT_MS / 1000} s`, undefined);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Polls `core/pid` every POLL_MS, once the child says it listens, until it answers with our child's pid, so an rcd some other
   * process left on the port is never driven (R101); fails once the child ends, once stop() has
   * taken it, or at `deadline`. `foreign` is what the last other answer was: a pid, or a refusal of the password.
   */
  private async waitReady(proc: RcdChild, deadline: number, args: string[], foreign?: string): Promise<void> {
    if (this.proc !== proc) throw this.startError(proc, args, 'rclone rcd was stopped before it answered', foreign);
    if (proc.ended) throw this.startError(proc, args, proc.endReason(), foreign);
    const left = deadline - Date.now();
    if (left <= 0) {
      const reason = `rclone rcd did not answer on ${proc.endpoint.addr} within ${READY_TIMEOUT_MS / 1000} s`;
      throw this.startError(proc, args, reason, foreign);
    }
    // A child that has exited is asked nothing: its password is dead, and its port may be someone else's by now. Its close comes next.
    const answer = proc.exited ? undefined : await this.probe(proc, Math.min(left, PROBE_TIMEOUT_MS));
    // Not for a child that has exited since it was asked: its pid is no one's to vouch for, and its address may be another program's.
    if (answer?.pid !== undefined && answer.pid === proc.child.pid && this.proc === proc && !proc.exited) return;
    await sleep(Math.min(POLL_MS, left));
    // The child's own pid is no other process: it answers while the start has gone stale (stopped, or exited since the probe), and the port is its own.
    const other = answer?.pid === undefined || answer.pid === proc.child.pid ? undefined : `pid ${answer.pid}`;
    return this.waitReady(proc, deadline, args, other ?? (answer?.refused ? 'it refused the password' : foreign));
  }

  /** What the rcd on the child's address answers to `core/pid` with its credentials: its pid, or that it refused them; nothing while it does not answer. */
  private async probe(proc: RcdChild, timeoutMs: number): Promise<{ pid?: number; refused?: boolean } | undefined> {
    try {
      const { ok, status, text } = await this.post(proc.endpoint, 'core/pid', {}, timeoutMs);
      if (status === 401 || (status === 403 && AUTH_NOT_SET.test(text))) return { refused: true };
      const { pid } = JSON.parse(text) as { pid?: unknown };
      return ok && typeof pid === 'number' ? { pid } : undefined;
    } catch {
      return undefined; // not listening yet, or not rclone
    }
  }

  /** POSTs `body` to the rc `path` of `endpoint`, with its credentials, and reads the answer; RcloneError (status 0) when none came within `timeoutMs`. */
  private async post(endpoint: Endpoint, path: string, body: Record<string, unknown>, timeoutMs: number): Promise<Answer> {
    const abort = new AbortController();
    // The bound is `timeoutMs` of awake time: a PC that slept through the call did not hang it.
    const cancel = afterAwake(realTimer, () => abort.abort(), timeoutMs, path);
    try {
      const res = await this.fetchFn(`http://${endpoint.addr}/${path}`, {
        method: 'POST',
        headers: { ...JSON_HEADERS, authorization: endpoint.authorization },
        body: JSON.stringify(body),
        signal: abort.signal,
      });
      return { ok: res.ok, status: res.status, text: await res.text() };
    } catch (err) {
      const reason = abort.signal.aborted
        ? `rclone rcd did not answer ${path} within ${timeoutMs / 1000} s`
        : `rclone rcd unreachable: ${endpoint.scrub(messageOf(err))}`;
      throw new RcloneError(0, reason);
    } finally {
      cancel();
    }
  }

  /** `reason`, the port's holder when another answered, and the stderr tail. */
  private startError(proc: RcdChild, args: string[], reason: string, foreign: string | undefined): SysError {
    const held = foreign === undefined ? '' : `; the port is held by another process (${foreign})`;
    return new SysError(RCLONE, args, proc.code, proc.stderrTail, reason + held);
  }
}
