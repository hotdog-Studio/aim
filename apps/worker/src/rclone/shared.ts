import type { ExporterInstance } from '@aim/core/settings';
import { messageOf } from '../errors.ts';
import { isAllowedFlag } from '../exporters/rclone.ts';
import type { RcClient } from '../exporters/rclone.ts';
import { Rcd } from './rcd.ts';
import type { CoreStats, FsInfo, JobStatus, ListItem, RcdOptions, StatItem } from './rcd.ts';

/** An rcd the worker owns: the rc calls the exporter makes, and `stop()`. */
export type ManagedRcd = RcClient & Pick<Rcd, 'stop'>;

export interface SharedRcdOptions {
  /** `<configDir>/rclone/rclone.conf`. */
  configPath: string;
  /** The rc API's loopback `host:port`; Rcd's default when omitted. */
  addr?: string;
  /** The flags a new rcd starts with: `rcloneFlags` of the settings of that moment. */
  flags: () => string[];
  log: (line: string) => void;
  /** Test seam: builds each rcd; `new Rcd(opts)` by default. */
  build?: (opts: RcdOptions) => ManagedRcd;
}

/**
 * The allowed `extra_flags` (allowlisted and running no program) of the enabled rclone
 * instances, each once, in instance order.
 */
export function rcloneFlags(instances: ExporterInstance[]): string[] {
  const flags = instances
    .filter((e) => e.enabled && e.type === 'rclone')
    .flatMap((e): unknown[] => (Array.isArray(e.config.extra_flags) ? e.config.extra_flags : []))
    .filter((f): f is string => typeof f === 'string' && isAllowedFlag(f));
  return [...new Set(flags)];
}

const sameFlags = (a: string[], b: string[]): boolean => a.length === b.length && a.every((f, i) => f === b[i]);

/**
 * The worker's one `rclone rcd` (R90) behind the rc calls the exporter makes: built on first use
 * with the flags of that moment, and replaced when a settings change alters them. A new rcd
 * starts only once the one it replaces has exited, so the two never contend for the port.
 */
export class SharedRcd implements RcClient {
  private readonly opts: SharedRcdOptions;
  private current: { readonly rcd: ManagedRcd; readonly flags: string[] } | undefined;
  /** Settles once every rcd stopped so far has exited. */
  private retiring: Promise<void> = Promise.resolve();
  private closed = false;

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

  copyFile(...args: Parameters<Rcd['copyFile']>): Promise<number> {
    return this.call((rcd) => rcd.copyFile(...args));
  }

  jobStatus(id: number): Promise<JobStatus> {
    return this.call((rcd) => rcd.jobStatus(id));
  }

  stats(group?: string): Promise<CoreStats> {
    return this.call((rcd) => rcd.stats(group));
  }

  stopJob(id: number): Promise<void> {
    return this.call((rcd) => rcd.stopJob(id));
  }

  list(fs: string, remote: string, maxDepth?: number): Promise<ListItem[]> {
    return this.call((rcd) => rcd.list(fs, remote, maxDepth));
  }

  /** The settings changed: an rcd running with other flags is stopped, and the next call builds one. */
  refresh(): void {
    if (this.current !== undefined && !sameFlags(this.current.flags, this.opts.flags())) this.retire();
  }

  /** Stops the rcd and waits for it to exit; nothing is built after (worker shutdown). */
  async stop(): Promise<void> {
    this.closed = true;
    this.retire();
    await this.retiring;
  }

  /**
   * `fn` on the current rcd, started first: after a flag change (once the old rcd has exited) or
   * a crash, the next call of any kind brings a child up rather than posting to a dead port.
   * `ensure()` is a cheap check while the child is up. After `stop()` it rejects as a failed call would.
   */
  private async call<T>(fn: (rcd: ManagedRcd) => Promise<T>): Promise<T> {
    await this.retiring;
    const rcd = this.rcd();
    await rcd.ensure();
    return fn(rcd);
  }

  private rcd(): ManagedRcd {
    if (this.closed) throw new Error('rclone rcd is shut down');
    if (this.current === undefined) {
      const flags = this.opts.flags();
      const build = this.opts.build ?? ((o: RcdOptions) => new Rcd(o));
      this.current = { flags, rcd: build({ configPath: this.opts.configPath, addr: this.opts.addr, extraFlags: flags }) };
    }
    return this.current.rcd;
  }

  private retire(): void {
    const old = this.current?.rcd;
    this.current = undefined;
    if (old === undefined) return;
    const exited = old.stop().catch((err: unknown) => {
      this.opts.log(`rclone rcd did not stop cleanly: ${messageOf(err)}`);
    });
    this.retiring = Promise.all([this.retiring, exited]).then(() => undefined);
  }
}
