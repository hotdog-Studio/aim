import { spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { SysError } from '../sys.ts';

/** How AIM starts and reaches `rclone rcd`. */
export interface RcdOptions {
  /** `<configDir>/rclone/rclone.conf`, passed as `--config`. */
  configPath: string;
  /** The rc API's loopback `host:port`; `127.0.0.1:5572` when omitted. */
  addr?: string;
  /** Appended to the rcd argv verbatim; the caller allowlists them. */
  extraFlags?: string[];
  /** Test seam: replaces `node:child_process` spawn. */
  spawn?: typeof spawn;
  /** Test seam: replaces the global fetch. */
  fetch?: typeof fetch;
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
}

const RCLONE = 'rclone';
const DEFAULT_ADDR = '127.0.0.1:5572';
/** How long a new rcd has to answer `core/pid` with its own pid. */
const READY_TIMEOUT_MS = 10_000;
const POLL_MS = 100;
/** How long the child has to exit after SIGTERM, and again after SIGKILL. */
const STOP_GRACE_MS = 3_000;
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

/** A non-2xx rc answer: its HTTP status and rclone's `error` text. */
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

type RcdProcess = ChildProcessByStdio<null, Readable, Readable>;

/** One spawned `rclone rcd`: whether it answered, how it ended, and the tail of its stderr. */
class RcdChild {
  readonly child: RcdProcess;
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

  get stderrTail(): string {
    return this.tail.trim();
  }

  /** Why the child ended before it answered. */
  endReason(): string {
    if (this.spawnError) return `rclone rcd could not start: ${this.spawnError.message}`;
    const how = this.signal ? `was killed by ${this.signal}` : `exited with code ${this.code}`;
    return `rclone rcd ${how} before answering`;
  }

  /** SIGTERM, then SIGKILL when the child outlives the grace period. */
  async terminate(): Promise<void> {
    if (this.ended) return;
    this.child.kill('SIGTERM');
    if (await settlesWithin(this.closed, STOP_GRACE_MS)) return;
    this.child.kill('SIGKILL');
    await settlesWithin(this.closed, STOP_GRACE_MS);
  }
}

/** Starts `rclone rcd` on first use and drives it over the rc API (POST JSON to `http://<addr>/<path>`). */
export class Rcd {
  private readonly addr: string;
  private readonly args: string[];
  private readonly spawnFn: typeof spawn;
  private readonly fetchFn: typeof fetch;
  private proc: RcdChild | null = null;
  private starting: Promise<void> | null = null;
  private spawned = 0;

  constructor(opts: RcdOptions) {
    this.addr = opts.addr ?? DEFAULT_ADDR;
    this.args = [
      'rcd',
      '--rc-addr',
      this.addr,
      '--rc-no-auth',
      '--config',
      opts.configPath,
      ...(opts.extraFlags ?? []),
    ];
    this.spawnFn = opts.spawn ?? spawn;
    this.fetchFn = opts.fetch ?? fetch;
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

  /** POSTs `body` to the rc `path`; a non-2xx answer throws RcloneError. Does not start rcd. */
  async call<T>(path: string, body: Record<string, unknown> = {}): Promise<T> {
    const res = await this.post(path, body);
    const text = await res.text();
    if (!res.ok) throw new RcloneError(res.status, errorText(res.status, text));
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

  /** Starts an async `operations/copyfile` with `config` as its `_config`; returns the job id. */
  async copyFile(
    srcFs: string,
    srcRemote: string,
    dstFs: string,
    dstRemote: string,
    config?: Record<string, unknown>,
  ): Promise<number> {
    const { jobid } = await this.call<{ jobid: number }>('operations/copyfile', {
      srcFs,
      srcRemote,
      dstFs,
      dstRemote,
      _async: true,
      _config: config,
    });
    return jobid;
  }

  /** `job/status` of an async job. */
  jobStatus(id: number): Promise<JobStatus> {
    return this.call('job/status', { jobid: id });
  }

  /** `core/stats`, for one stats group (an async job's is `job/<id>`) or summed over all. */
  stats(group?: string): Promise<CoreStats> {
    return this.call('core/stats', { group });
  }

  /** `job/stop`: cancels an async job. */
  async stopJob(id: number): Promise<void> {
    await this.call('job/stop', { jobid: id });
  }

  /** `operations/list` of `remote` in `fs`, `maxDepth` levels deep. */
  async list(fs: string, remote: string, maxDepth = 1): Promise<ListItem[]> {
    const { list } = await this.call<{ list?: ListItem[] | null }>('operations/list', {
      fs,
      remote,
      opt: { maxDepth },
    });
    return list ?? [];
  }

  /** Stops the child (SIGTERM, then SIGKILL) and waits for it; safe to repeat. */
  async stop(): Promise<void> {
    const proc = this.proc;
    this.proc = null;
    await proc?.terminate();
  }

  private async start(): Promise<void> {
    this.spawned += 1;
    const proc = new RcdChild(
      this.spawnFn(RCLONE, this.args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: rcdEnv(process.env),
      }),
    );
    this.proc = proc;
    try {
      await this.waitReady(proc, Date.now() + READY_TIMEOUT_MS);
    } catch (err) {
      await proc.terminate();
      throw err;
    }
    proc.ready = true;
  }

  /**
   * Polls `core/pid` every POLL_MS until it answers with our child's pid, so an rcd some other
   * process left on the port is never driven (R101); fails once the child ends, or at `deadline`.
   * `foreignPid` is the last other pid that answered.
   */
  private async waitReady(proc: RcdChild, deadline: number, foreignPid?: number): Promise<void> {
    if (proc.ended) throw this.startError(proc, proc.endReason(), foreignPid);
    const left = deadline - Date.now();
    if (left <= 0) {
      const reason = `rclone rcd did not answer on ${this.addr} within ${READY_TIMEOUT_MS / 1000} s`;
      throw this.startError(proc, reason, foreignPid);
    }
    const pid = await this.answeringPid(left);
    if (pid !== undefined && pid === proc.child.pid) return;
    await sleep(Math.min(POLL_MS, left));
    return this.waitReady(proc, deadline, pid ?? foreignPid);
  }

  /** The pid the rcd on `addr` reports from `core/pid`; undefined while nothing answers with one. */
  private async answeringPid(timeoutMs: number): Promise<number | undefined> {
    try {
      const res = await this.post('core/pid', {}, AbortSignal.timeout(timeoutMs));
      const { pid } = JSON.parse(await res.text()) as { pid?: unknown };
      return res.ok && typeof pid === 'number' ? pid : undefined;
    } catch {
      return undefined; // not listening yet, or not rclone
    }
  }

  private post(path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    return this.fetchFn(`http://${this.addr}/${path}`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(body),
      signal,
    });
  }

  /** `reason`, the port's holder when another rcd answered, and the stderr tail. */
  private startError(proc: RcdChild, reason: string, foreignPid: number | undefined): SysError {
    const held =
      foreignPid === undefined ? '' : `; the port is held by another process (pid ${foreignPid})`;
    return new SysError(RCLONE, this.args, proc.code, proc.stderrTail, reason + held);
  }
}
