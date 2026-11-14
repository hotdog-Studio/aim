import type { ExporterInstance } from '@aim/core/settings';
import { messageOf } from '../errors.ts';
import { SysError } from '../sys.ts';
import { isAllowedFlag } from './flags.ts';
import type { RcClient } from './flags.ts';
import { Rcd, RcloneError } from './rcd.ts';
import type { CoreStats, FsInfo, JobStatus, ListItem, RcdOptions, StatItem } from './rcd.ts';

/** An rcd the worker owns: the rc calls the exporter makes (a copy with its stats group, which only the façade names), `stop()`, and how many children it spawned. */
export type ManagedRcd = Omit<RcClient, 'copyFile'> & Pick<Rcd, 'copyFile' | 'stop' | 'starts' | 'stopGroup' | 'deleteStats'>;

export interface SharedRcdOptions {
  /** `<configDir>/rclone/rclone.conf`. */
  configPath: string;
  /** The rc API's loopback `host:port`, or a function that gives one at each rcd start (`RcdOptions.addr`); Rcd's default when omitted. */
  addr?: NonNullable<RcdOptions['addr']>;
  /** The worker's env (`WorkerOptions.env`), which each rcd starts with; Rcd's default when omitted. */
  env?: NodeJS.ProcessEnv;
  /** The flags a new rcd starts with: `rcloneFlags` of the settings of that moment. */
  flags: () => RcdFlags;
  /** Worker log lines, such as the warning of a new rcd's flags. */
  log: (line: string) => void;
  /** Test seam: builds each rcd; `new Rcd(opts)` by default. */
  build?: (opts: RcdOptions) => ManagedRcd;
}

/** The flags an rcd starts with, a warning to log when it is built with them, and who set them. */
export interface RcdFlags {
  readonly flags: string[];
  readonly warning?: string;
  /** Each `extra_flags` option name (`--s3-storage-class`) and the instances that set it, as `"Name" (id)`. */
  readonly owners?: ReadonlyMap<string, readonly string[]>;
}

/** An option's name: the flag up to its `=`. */
const nameOf = (flag: string): string => flag.split('=', 1)[0]!;

/** Each option name of `extra` (flags and the instance that set each, in order) with its instances, each once. */
function ownersOf(extra: ReadonlyArray<{ flag: string; instance: ExporterInstance }>): Map<string, string[]> {
  const owners = new Map<string, string[]>();
  for (const { flag, instance } of extra) {
    const label = `"${instance.name}" (${instance.id})`;
    const name = nameOf(flag);
    const names = owners.get(name) ?? [];
    if (!names.includes(label)) names.push(label);
    owners.set(name, names);
  }
  return owners;
}

/** rclone's words for a flag it does not know: `Error: unknown flag: --s3-storage-clas`. */
const UNKNOWN_FLAG = /unknown flag: (--[\w-]+)/;
/**
 * pflag's words for a value it cannot parse, the value quoted as Go's %q does:
 * `invalid argument "maybe" for "--sftp-set-modtime" flag: …`.
 */
const INVALID_VALUE = /invalid argument "(?:[^"\\]|\\.)*" for "(--[\w-]+)" flag/;

/** The option rclone refused in `stderr`, and how to say so; undefined when it refused none. */
function refusedFlag(stderr: string): { flag: string; why: string } | undefined {
  const unknown = UNKNOWN_FLAG.exec(stderr)?.[1];
  if (unknown !== undefined) return { flag: unknown, why: 'unknown flag' };
  const invalid = INVALID_VALUE.exec(stderr)?.[1];
  return invalid === undefined ? undefined : { flag: invalid, why: 'invalid value for' };
}

/**
 * A start failure caused by an `extra_flags` option rclone does not know or whose value it
 * refuses, reworded to name the instances that set it (R129); every rclone instance fails with
 * these words. Anything else as is.
 */
function blameFlagOwners(err: unknown, owners: ReadonlyMap<string, readonly string[]> | undefined): unknown {
  if (!(err instanceof SysError) || owners === undefined) return err;
  const refused = refusedFlag(err.stderr);
  const names = refused === undefined ? undefined : owners.get(refused.flag);
  if (refused === undefined || names === undefined) return err;
  const reason = `rclone rcd did not start: ${refused.why} ${refused.flag} in the extra_flags of ${names.join(', ')}`;
  return new SysError(err.cmd, err.args, err.code, err.stderr, reason);
}

const bwlimitOf = (e: ExporterInstance): string =>
  typeof e.config.bwlimit === 'string' ? e.config.bwlimit.trim() : '';

/** A warning naming the instances when `limited` (by order) set more than one bandwidth limit. */
function bwlimitConflict(limited: ExporterInstance[]): string | undefined {
  const [first] = limited;
  if (first === undefined || new Set(limited.map((instance) => bwlimitOf(instance))).size < 2) return undefined;
  const set = limited.map((e) => `"${e.name}" ${bwlimitOf(e)}`).join(', ');
  return `rclone instances set different bandwidth limits (${set}); rclone keeps one for all, so "${first.name}"'s ${bwlimitOf(first)} applies`;
}

/**
 * rcd's flags from the enabled rclone instances, by `order`: `--bwlimit` of the first that sets
 * one, as rclone's limiter is process-wide (R108), then the allowed `extra_flags` (allowlisted and
 * not denied: `isAllowedFlag`, R105/R115) of all of them, each once, with the instances that set each.
 */
export function rcloneFlags(instances: ExporterInstance[]): RcdFlags {
  const rclone = instances.filter((e) => e.enabled && e.type === 'rclone').toSorted((a, b) => a.order - b.order);
  const limited = rclone.filter((e) => bwlimitOf(e) !== '');
  const bwlimit = limited[0] === undefined ? [] : ['--bwlimit', bwlimitOf(limited[0])];
  const extra = rclone.flatMap((instance) =>
    (Array.isArray(instance.config.extra_flags) ? (instance.config.extra_flags as unknown[]) : [])
      .filter((f): f is string => typeof f === 'string' && isAllowedFlag(f))
      .map((flag) => ({ flag, instance })),
  );
  return {
    flags: [...bwlimit, ...new Set(extra.map((e) => e.flag))],
    warning: bwlimitConflict(limited),
    owners: ownersOf(extra),
  };
}

const sameFlags = (a: string[], b: string[]): boolean => a.length === b.length && a.every((f, i) => f === b[i]);

/** The rcd built for the flags of its moment, and who set them. */
interface CurrentRcd extends Pick<RcdFlags, 'flags' | 'owners'> {
  readonly rcd: ManagedRcd;
}

/** A copy job as rclone knows it: the rcd, the child (by spawn count) that issued its id, and the stats group it runs in. */
interface IssuedJob {
  readonly rcd: ManagedRcd;
  readonly start: number;
  readonly rcloneId: number;
  readonly group: string;
}

/** The stats group a copy runs in: ours, named for the façade id, so a start that was not answered can still be stopped (239). */
const groupOfJob = (id: number): string => `aim/${id}`;

/** What `jobStatus` answers, without asking, for a job whose rcd has since been replaced or restarted. */
const RESTARTED: JobStatus = { finished: true, success: false, error: 'rclone restarted' };

/** A start rcd did not answer within the call bound (the request may still have made a job); not a refused or failed one. */
const unanswered = (err: unknown): boolean => err instanceof RcloneError && err.status === 0 && err.message.includes('did not answer');

/** The façade job id in a `job/<id>` stats group, or undefined for any other group. */
function jobOfGroup(group: string | undefined): number | undefined {
  const match = group === undefined ? null : /^job\/(\d+)$/.exec(group);
  return match === null ? undefined : Number(match[1]);
}

/**
 * The worker's one `rclone rcd` (R90) behind the rc calls the exporter makes: built on first use
 * with the flags of that moment, and replaced when a settings change alters them. A new rcd
 * starts only once the one it replaces has exited, so the two never contend for the port.
 *
 * Job ids are the façade's own (R109): rclone numbers jobs from 1 in every process, so after a
 * replacement or a crash an old id would name another file's job. `copyFile` hands out ids that
 * never repeat; `jobStatus`, `stats('job/<id>')` and `stopJob` translate them for the child that
 * issued them, and answer locally (failed, no bytes, nothing to stop) once that child is gone.
 */
export class SharedRcd implements RcClient {
  private readonly opts: SharedRcdOptions;
  private readonly jobs = new Map<number, IssuedJob>();
  private current: CurrentRcd | undefined;
  /** Settles once every rcd stopped so far has exited. */
  private retiring: Promise<void> = Promise.resolve();
  private closed = false;
  private nextJobId = 1;

  constructor(opts: SharedRcdOptions) {
    this.opts = opts;
  }

  ensure(): Promise<void> {
    return this.call(() => Promise.resolve());
  }

  listRemotes(): Promise<string[]> {
    return this.call((rcd) => rcd.listRemotes());
  }

  fsInfo(fs: string): Promise<FsInfo> {
    return this.call((rcd) => rcd.fsInfo(fs));
  }

  stat(fs: string, remote: string): Promise<StatItem | null> {
    return this.call((rcd) => rcd.stat(fs, remote));
  }

  /**
   * Starts the copy; its id is the façade's, never one an earlier child issued. The copy runs in a stats
   * group of our own naming: a start that was not answered in time may still have made the job, so the
   * group is stopped before the failure goes on, and no copy is left writing where nobody looks (239).
   */
  async copyFile(srcFs: string, srcRemote: string, dstFs: string, dstRemote: string, config?: Record<string, unknown>): Promise<number> {
    const rcd = await this.ready();
    // Read before the post: a child that dies meanwhile makes this job stale, as it should.
    const start = rcd.starts;
    const id = this.nextJobId++;
    const group = groupOfJob(id);
    let rcloneId: number;
    try {
      rcloneId = await rcd.copyFile(srcFs, srcRemote, dstFs, dstRemote, config, group);
    } catch (err) {
      if (unanswered(err)) this.abandon(rcd, group);
      throw err;
    }
    this.jobs.set(id, { rcd, start, rcloneId, group });
    return id;
  }

  /**
   * Best effort and not waited for: `job/stopgroup` on a start rcd did not answer in time, whose job it
   * may have made all the same, then the group's stats are forgotten. A job rcd makes only after this
   * is not caught; the source stops a late id, the exporter has no such hook.
   */
  private abandon(rcd: ManagedRcd, group: string): void {
    rcd
      .stopGroup(group)
      .catch((err: unknown) => {
        this.opts.log(`rclone: the copy in group ${group} could not be stopped after its start was not answered: ${messageOf(err)}`);
      })
      .finally(() => this.forgetStats(rcd, group));
  }

  /** The stats group of a copy that is over: rclone keeps a group a caller named until it is told to forget it. Best effort. */
  private forgetStats(rcd: ManagedRcd, group: string): void {
    rcd.deleteStats(group).catch(() => undefined);
  }

  /**
   * A finished job is forgotten, and so is one whose status could not be read (`forgetting`).
   * One whose child is gone has failed, without asking.
   */
  jobStatus(id: number): Promise<JobStatus> {
    return this.forgetting(id, async () => {
      const job = await this.live(id);
      if (job === undefined) return { ...RESTARTED };
      const status = await job.rcd.jobStatus(job.rcloneId);
      if (status.finished) {
        this.jobs.delete(id);
        this.forgetStats(job.rcd, job.group);
      }
      return status;
    });
  }

  /** `job/<id>` is a façade job: none of its bytes once its child is gone. Any other group passes. */
  async stats(group?: string): Promise<CoreStats> {
    const id = jobOfGroup(group);
    if (id === undefined) return this.call((rcd) => rcd.stats(group));
    const job = await this.live(id);
    return job === undefined ? { bytes: 0 } : job.rcd.stats(job.group);
  }

  /** Nothing to stop once the job's child is gone; a job that would not stop is forgotten (`forgetting`). */
  stopJob(id: number): Promise<void> {
    return this.forgetting(id, async () => {
      const job = await this.live(id);
      if (job !== undefined) await job.rcd.stopJob(job.rcloneId);
    });
  }

  list(...args: Parameters<Rcd['list']>): Promise<ListItem[]> {
    return this.call((rcd) => rcd.list(...args));
  }

  /**
   * The settings changed: an rcd running with other flags (`--bwlimit` included) is stopped, and
   * the next call builds one.
   */
  refresh(): void {
    if (this.current !== undefined && !sameFlags(this.current.flags, this.opts.flags().flags)) this.retire();
  }

  /** Stops the rcd and waits for it to exit; nothing is built after (worker shutdown). */
  async stop(): Promise<void> {
    this.closed = true;
    this.retire();
    await this.retiring;
  }

  /**
   * `fn`, which asks about façade job `id`; when it fails, the job is forgotten, as its caller
   * gives it up (the exporter fails the file, or leaves a cancelled copy to end on its own).
   */
  private async forgetting<T>(id: number, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      this.jobs.delete(id);
      throw err;
    }
  }

  /** `fn` on the current rcd, once it is up (`ready()`). */
  private async call<T>(fn: (rcd: ManagedRcd) => Promise<T>): Promise<T> {
    return fn(await this.ready());
  }

  /**
   * The current rcd, started: after a flag change (once the old rcd has exited) or a crash, the
   * next call of any kind brings a child up rather than posting to a dead port. `ensure()` is a
   * cheap check while the child is up. After `stop()` it rejects as a failed call would. A start
   * that an instance's flag broke names that instance.
   */
  private async ready(): Promise<ManagedRcd> {
    await this.settled();
    const { rcd, owners } = this.rcd();
    try {
      await rcd.ensure();
    } catch (err) {
      throw blameFlagOwners(err, owners);
    }
    return rcd;
  }

  /** Waits until no rcd is exiting, a retire that lands meanwhile included. */
  private async settled(): Promise<void> {
    const retiring = this.retiring;
    await retiring;
    if (retiring !== this.retiring) await this.settled();
  }

  /**
   * Façade job `id` on the child that issued it, when that child is the one up now; undefined
   * (and forgotten) when its rcd was replaced, or restarted since. A replaced rcd is told apart
   * before anything is started.
   */
  private async live(id: number): Promise<{ rcd: ManagedRcd; rcloneId: number; group: string } | undefined> {
    const job = this.jobs.get(id);
    const current = this.current?.rcd;
    if (current !== undefined && job?.rcd === current) {
      const rcd = await this.ready();
      if (rcd === job.rcd && rcd.starts === job.start) return { rcd, rcloneId: job.rcloneId, group: job.group };
    }
    this.jobs.delete(id);
    return undefined;
  }

  private rcd(): CurrentRcd {
    if (this.closed) throw new Error('rclone rcd is shut down');
    if (this.current === undefined) {
      // The warning is logged once per rcd built, not on every settings change.
      const { flags, warning, owners } = this.opts.flags();
      if (warning !== undefined) this.opts.log(warning);
      const build = this.opts.build ?? ((o: RcdOptions) => new Rcd(o));
      const { configPath, addr, env, log } = this.opts;
      this.current = { flags, owners, rcd: build({ configPath, addr, env, extraFlags: flags, log }) };
    }
    return this.current;
  }

  private retire(): void {
    const old = this.current?.rcd;
    this.current = undefined;
    if (old === undefined) return;
    // Its jobs died with it; their ids answer locally from now on.
    for (const [id, job] of this.jobs) if (job.rcd === old) this.jobs.delete(id);
    const exited = old.stop().catch((err: unknown) => {
      this.opts.log(`rclone rcd did not stop cleanly: ${messageOf(err)}`);
    });
    this.retiring = Promise.all([this.retiring, exited]).then(() => undefined);
  }
}
