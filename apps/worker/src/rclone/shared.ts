import type { ExporterInstance } from '@aim/core/settings';
import { messageOf } from '../errors.ts';
import { isAllowedFlag } from '../exporters/rclone.ts';
import type { RcClient } from '../exporters/rclone.ts';
import { Rcd } from './rcd.ts';
import type { CoreStats, FsInfo, JobStatus, ListItem, RcdOptions, StatItem } from './rcd.ts';

/** An rcd the worker owns: the rc calls the exporter makes, `stop()`, and how many children it spawned. */
export type ManagedRcd = RcClient & Pick<Rcd, 'stop' | 'starts'>;

export interface SharedRcdOptions {
  /** `<configDir>/rclone/rclone.conf`. */
  configPath: string;
  /** The rc API's loopback `host:port`; Rcd's default when omitted. */
  addr?: string;
  /** The flags a new rcd starts with: `rcloneFlags` of the settings of that moment. */
  flags: () => RcdFlags;
  /** Worker log lines, such as the warning of a new rcd's flags. */
  log: (line: string) => void;
  /** Test seam: builds each rcd; `new Rcd(opts)` by default. */
  build?: (opts: RcdOptions) => ManagedRcd;
}

/** The flags an rcd starts with, and a warning to log when it is built with them. */
export interface RcdFlags {
  readonly flags: string[];
  readonly warning?: string;
}

const bwlimitOf = (e: ExporterInstance): string =>
  typeof e.config.bwlimit === 'string' ? e.config.bwlimit.trim() : '';

/** A warning naming the instances when `limited` (by order) set more than one bandwidth limit. */
function bwlimitConflict(limited: ExporterInstance[]): string | undefined {
  const [first] = limited;
  if (first === undefined || new Set(limited.map(bwlimitOf)).size < 2) return undefined;
  const set = limited.map((e) => `"${e.name}" ${bwlimitOf(e)}`).join(', ');
  return `rclone instances set different bandwidth limits (${set}); rclone keeps one for all, so "${first.name}"'s ${bwlimitOf(first)} applies`;
}

/**
 * rcd's flags from the enabled rclone instances, by `order`: `--bwlimit` of the first that sets
 * one, as rclone's limiter is process-wide (R108), then the allowed `extra_flags` (allowlisted and
 * not denied: `isAllowedFlag`, R105/R115) of all of them, each once.
 */
export function rcloneFlags(instances: ExporterInstance[]): RcdFlags {
  const rclone = instances.filter((e) => e.enabled && e.type === 'rclone').toSorted((a, b) => a.order - b.order);
  const limited = rclone.filter((e) => bwlimitOf(e) !== '');
  const bwlimit = limited[0] === undefined ? [] : ['--bwlimit', bwlimitOf(limited[0])];
  const extra = rclone
    .flatMap((e): unknown[] => (Array.isArray(e.config.extra_flags) ? e.config.extra_flags : []))
    .filter((f): f is string => typeof f === 'string' && isAllowedFlag(f));
  return { flags: [...bwlimit, ...new Set(extra)], warning: bwlimitConflict(limited) };
}

const sameFlags = (a: string[], b: string[]): boolean => a.length === b.length && a.every((f, i) => f === b[i]);

/** A copy job as rclone knows it: the rcd, and the child (by spawn count) that issued its id. */
interface IssuedJob {
  readonly rcd: ManagedRcd;
  readonly start: number;
  readonly rcloneId: number;
}

/** What `jobStatus` answers, without asking, for a job whose rcd has since been replaced or restarted. */
const RESTARTED: JobStatus = { finished: true, success: false, error: 'rclone restarted' };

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
  private current: { readonly rcd: ManagedRcd; readonly flags: string[] } | undefined;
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

  /** Starts the copy; its id is the façade's, never one an earlier child issued. */
  async copyFile(...args: Parameters<Rcd['copyFile']>): Promise<number> {
    const rcd = await this.ready();
    // Read before the post: a child that dies meanwhile makes this job stale, as it should.
    const start = rcd.starts;
    const rcloneId = await rcd.copyFile(...args);
    const id = this.nextJobId++;
    this.jobs.set(id, { rcd, start, rcloneId });
    return id;
  }

  /** A finished job is forgotten; one whose child is gone has failed, without asking. */
  async jobStatus(id: number): Promise<JobStatus> {
    const job = await this.live(id);
    if (job === undefined) return { ...RESTARTED };
    const status = await job.rcd.jobStatus(job.rcloneId);
    if (status.finished) this.jobs.delete(id);
    return status;
  }

  /** `job/<id>` is a façade job: none of its bytes once its child is gone. Any other group passes. */
  async stats(group?: string): Promise<CoreStats> {
    const id = jobOfGroup(group);
    if (id === undefined) return this.call((rcd) => rcd.stats(group));
    const job = await this.live(id);
    return job === undefined ? { bytes: 0 } : job.rcd.stats(`job/${job.rcloneId}`);
  }

  /** Nothing to stop once the job's child is gone. */
  async stopJob(id: number): Promise<void> {
    const job = await this.live(id);
    if (job !== undefined) await job.rcd.stopJob(job.rcloneId);
  }

  list(fs: string, remote: string, maxDepth?: number): Promise<ListItem[]> {
    return this.call((rcd) => rcd.list(fs, remote, maxDepth));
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

  /** `fn` on the current rcd, once it is up (`ready()`). */
  private async call<T>(fn: (rcd: ManagedRcd) => Promise<T>): Promise<T> {
    return fn(await this.ready());
  }

  /**
   * The current rcd, started: after a flag change (once the old rcd has exited) or a crash, the
   * next call of any kind brings a child up rather than posting to a dead port. `ensure()` is a
   * cheap check while the child is up. After `stop()` it rejects as a failed call would.
   */
  private async ready(): Promise<ManagedRcd> {
    await this.settled();
    const rcd = this.rcd();
    await rcd.ensure();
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
  private async live(id: number): Promise<{ rcd: ManagedRcd; rcloneId: number } | undefined> {
    const job = this.jobs.get(id);
    const current = this.current?.rcd;
    if (current !== undefined && job?.rcd === current) {
      const rcd = await this.ready();
      if (rcd === job.rcd && rcd.starts === job.start) return { rcd, rcloneId: job.rcloneId };
    }
    this.jobs.delete(id);
    return undefined;
  }

  private rcd(): ManagedRcd {
    if (this.closed) throw new Error('rclone rcd is shut down');
    if (this.current === undefined) {
      // The warning is logged once per rcd built, not on every settings change.
      const { flags, warning } = this.opts.flags();
      if (warning !== undefined) this.opts.log(warning);
      const build = this.opts.build ?? ((o: RcdOptions) => new Rcd(o));
      this.current = { flags, rcd: build({ configPath: this.opts.configPath, addr: this.opts.addr, extraFlags: flags }) };
    }
    return this.current.rcd;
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
