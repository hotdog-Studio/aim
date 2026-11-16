import { realpath } from 'node:fs/promises';
import type { PlatformPath } from 'node:path';
import { currentPlatform } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import { pathFor, rootKey } from '../root-compare.ts';

/**
 * Destinations that a folder or rclone export in this process is writing or has produced (R38), by registry key, with their holder:
 * the job (its signal) for an export that knows its job, else the export's own claims. Shared by every export so two jobs never pick
 * one path. Another process writing the same root is out of scope (one worker per container); the exclusive placement in
 * `hashingCopy` still keeps its files from being replaced.
 */
const held = new Map<string, object>();

/**
 * The jobs whose claims are held until the JOB has ended, its after-import step included (R791): the job queue registers each job it
 * runs. Until then no other job writes where this one placed a file, so the step never acts on a done row whose bytes another job
 * replaced. The claims of a job nobody registered (an exporter's own test, a drop-in's own context) go when its export ends.
 */
const holding = new WeakSet<object>();

/**
 * Every key an export of each job claimed (R789), keyed by the job's cancel signal (`ExportContext.signal`: one per job, shared by
 * the contexts of its instances), so the record goes with the job. The instances of a job run in turn: a later one never replaces
 * what an earlier one placed (two Folder instances on one root under collision overwrite).
 */
const jobKeys = new WeakMap<object, Set<string>>();

/**
 * The registry key of a destination's name, case-folded on EVERY platform (R789) and in Unicode normal form C (R794 2). The worker runs
 * on Linux, but its destination may ignore case (an exFAT or NTFS drive, an SMB share) or treat a name in NFC and the same name in NFD
 * as one (an APFS or HFS+ volume, a Samba share), so two names that differ only so may be one file: the second takes `_n`. A false
 * match costs a `_n` on a destination that tells them apart; a missed one lets a replacing copy remove a file already reported done.
 */
export function foldCase(key: string): string {
  return key.toLowerCase().normalize('NFC');
}

/**
 * The registry key of a folder path that is not resolved through links: absolute, case-folded and normalised (`foldCase`). A Windows
 * path is resolved with `path.win32` whatever the host, so `q:/Photos/x/` and `Q:\photos\X` are one key.
 */
export function claimKey(p: string, platform: Platform = currentPlatform()): string {
  return foldCase(pathFor(platform).resolve(p));
}

/**
 * Registry keys that see through links (R794 2): a root reached through a symbolic link (or an 8.3 short name) is the same destination as
 * its target. Each root is resolved once, asynchronously (`resolve`: its deepest existing folder through `realpath`, the rest as written, so the
 * answer is the same before and after the folder is made), and `keyOf` then builds every key from the cached prefix, with no file system call:
 * a claim is taken on the worker's event loop, and a hung network mount must not stop it.
 */
export class ClaimKeys {
  /** Resolved folder by `rootKey` of its absolute path, so the lookup ignores case where the platform does (Windows). */
  private readonly resolved = new Map<string, string>();
  private readonly path: PlatformPath;
  private readonly platform: Platform;
  private readonly realpathOf: (p: string) => Promise<string>;

  /** `realpathOf` is the disk's `realpath`; a test passes its own. */
  constructor(platform: Platform = currentPlatform(), realpathOf: (p: string) => Promise<string> = realpath) {
    this.platform = platform;
    this.path = pathFor(platform);
    this.realpathOf = realpathOf;
  }

  /** Resolves `dir` (and so everything under it) once. A folder that cannot be resolved at all is keyed as written. */
  async resolve(dir: string): Promise<void> {
    const { path } = this;
    const absolute = path.resolve(dir);
    if (this.resolved.has(rootKey(absolute, this.platform))) return;
    const rest: string[] = [];
    for (let at = absolute; ; at = path.dirname(at)) {
      try {
        this.resolved.set(rootKey(absolute, this.platform), path.join(await this.realpathOf(at), ...rest)); // NOSONAR S9382 one folder up at a time, until one exists
        return;
      } catch {
        // Not there yet (or not readable): look one folder up, and keep this name as written.
      }
      if (path.dirname(at) === at) {
        this.resolved.set(rootKey(absolute, this.platform), absolute);
        return;
      }
      rest.unshift(path.basename(at));
    }
  }

  /** The key of `p`: its longest resolved folder replaced by what it resolved to, then case-folded and normalised. */
  readonly keyOf = (p: string): string => {
    const { path } = this;
    const absolute = path.resolve(p);
    for (let at = absolute; ; at = path.dirname(at)) {
      const real = this.resolved.get(rootKey(at, this.platform));
      if (real !== undefined) return foldCase(path.join(real, path.relative(at, absolute)));
      if (path.dirname(at) === at) return foldCase(absolute);
    }
  };
}

/** Keeps every claim of the job `job` (its signal) held until `releaseJobClaims(job)` (R791): the job queue calls it when the job starts. */
export function holdClaimsUntilJobEnds(job: object): void {
  holding.add(job);
}

/** Gives back every claim of the job `job` (R791): the job queue calls it once the job has ended, its after-import step included, however it ended. */
export function releaseJobClaims(job: object): void {
  holding.delete(job);
  for (const key of jobKeys.get(job) ?? []) {
    if (held.get(key) === job) held.delete(key);
  }
}

/** The claims of one `export()` call; `release()` gives them back when the call ends, or leaves them to the job (R791). */
export class DestinationClaims {
  private readonly mine = new Set<string>();
  /** The keys this export took for a clip (`tryClaim`): a sidecar of the job never shares one (`claimedByClip`). */
  private readonly clips = new Set<string>();
  private readonly keyOf: (p: string) => string;
  private readonly job: object | undefined;
  /** Who holds this export's claims in the registry: its job, else the export itself. */
  private readonly holder: object;
  /** Every key an export of this job claimed (`jobKeys`); undefined for a context without a job signal. */
  private readonly ofJob: Set<string> | undefined;

  /**
   * `keyOf` maps a destination to its registry key; folder paths (`claimKey`) by default. `job` is the job's signal: what an earlier
   * export of the job claimed is known to this one (`claimedEarlierInJob`), and a job the queue registered keeps its claims to its end.
   */
  constructor(keyOf: (p: string) => string = claimKey, job?: object) {
    this.keyOf = keyOf;
    this.job = job;
    this.holder = job ?? this;
    if (job === undefined) return;
    let keys = jobKeys.get(job);
    if (keys === undefined) {
      keys = new Set();
      jobKeys.set(job, keys);
    }
    this.ofJob = keys;
  }

  /** Whether `p` is held against this export: by this export, or by another export of another job. An earlier export of this job's claim is not (the disk decides, `claimedEarlierInJob`). */
  isClaimed(p: string): boolean {
    const key = this.keyOf(p);
    const by = held.get(key);
    return by !== undefined && (by !== this.holder || this.mine.has(key));
  }

  /** Whether an earlier export of this job (another instance, which has ended) claimed `p` (R789). */
  claimedEarlierInJob(p: string): boolean {
    const key = this.keyOf(p);
    return this.ofJob?.has(key) === true && !this.mine.has(key);
  }

  /** Takes `p` for this export; false when it is claimed against it (`isClaimed`). */
  tryClaim(p: string): boolean {
    if (this.isClaimed(p)) return false;
    const key = this.keyOf(p);
    this.take(key);
    this.clips.add(key);
    return true;
  }

  /**
   * Whether this export took `p` for a clip (`tryClaim`). `claimShared` lets two sidecars of one job share a name, the exporter's own rules
   * settling them; a clip is not one of those, and a sidecar copy beside a clip still on its way to the same name would replace one
   * of the two (final review I2), so the exporter asks this before it writes a sidecar there.
   */
  claimedByClip(p: string): boolean {
    return this.clips.has(this.keyOf(p));
  }

  /**
   * Takes `p` (a sidecar's name) unless another job, or an export of no job, holds it (R791); one this export or its job holds is
   * shared, since the exporter's own rules settle two sidecars of one job. False when another holds it: the name is not written.
   */
  claimShared(p: string): boolean {
    const key = this.keyOf(p);
    const by = held.get(key);
    if (by !== undefined && by !== this.holder) return false;
    this.take(key);
    return true;
  }

  private take(key: string): void {
    held.set(key, this.holder);
    this.mine.add(key);
    this.ofJob?.add(key);
  }

  /** The end of the export: its claims stay with a job the queue registered (R791), and are given back otherwise. */
  release(): void {
    if (this.job === undefined || !holding.has(this.job)) {
      for (const key of this.mine) {
        if (held.get(key) === this.holder) held.delete(key);
      }
    }
    this.mine.clear();
    this.clips.clear();
  }
}

/** How many destinations are claimed in the process right now (for tests). */
export function claimedCount(): number {
  return held.size;
}
