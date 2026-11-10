import path from 'node:path';

/**
 * Destinations that a folder or rclone export in this process is writing or has produced (R38),
 * shared by every export so two jobs never pick one path. Another process writing the same root
 * is out of scope (one worker per container); the exclusive placement in `hashingCopy` still
 * keeps its files from being replaced.
 */
const held = new Set<string>();

/**
 * What the exports of each job claimed and have given back (R789), keyed by the job's cancel signal (`ExportContext.signal`: one per
 * job, shared by the contexts of its instances), so the record goes with the job. The instances of a job run in turn: a later one
 * never replaces what an earlier one placed (two Folder instances on one root under collision overwrite).
 */
const jobClaims = new WeakMap<object, Set<string>>();

/**
 * The registry key of a destination: case-folded on EVERY platform (R789). The worker runs on Linux, but its destination may ignore
 * case (an exFAT or NTFS drive, an SMB share), so two names of one job that differ only in case may be one file: the second takes
 * `_n`. A false match costs a `_n` on a destination that keeps case; a missed one lets a replacing copy remove a file already reported done.
 */
export function foldCase(key: string): string {
  return key.toLowerCase();
}

/** The registry key of a folder path: absolute, and case-folded (`foldCase`). */
export function claimKey(p: string): string {
  return foldCase(path.resolve(p));
}

/** The claims of one `export()` call; `release()` gives them all back when the call ends. */
export class DestinationClaims {
  private readonly mine = new Set<string>();
  private readonly keyOf: (p: string) => string;
  /** What earlier exports of this job claimed (`jobClaims`); undefined for a context without a job signal. */
  private readonly earlier: Set<string> | undefined;

  /**
   * `keyOf` maps a destination to its registry key; folder paths (`claimKey`) by default. `job` is the job's signal: the claims
   * this export gives back stay known to the job's later exports (`claimedEarlierInJob`).
   */
  constructor(keyOf: (p: string) => string = claimKey, job?: object) {
    this.keyOf = keyOf;
    if (job === undefined) return;
    let earlier = jobClaims.get(job);
    if (earlier === undefined) {
      earlier = new Set();
      jobClaims.set(job, earlier);
    }
    this.earlier = earlier;
  }

  /** Whether any export in the process, this one included, holds `p`. */
  isClaimed(p: string): boolean {
    return held.has(this.keyOf(p));
  }

  /** Whether an earlier export of this job (another instance, which has ended) claimed `p` (R789). */
  claimedEarlierInJob(p: string): boolean {
    return this.earlier?.has(this.keyOf(p)) === true;
  }

  /** Takes `p` for this export; false when some export already holds it. */
  tryClaim(p: string): boolean {
    const key = this.keyOf(p);
    if (held.has(key)) return false;
    held.add(key);
    this.mine.add(key);
    return true;
  }

  release(): void {
    for (const key of this.mine) {
      held.delete(key);
      this.earlier?.add(key);
    }
    this.mine.clear();
  }
}

/** How many destinations are claimed in the process right now (for tests). */
export function claimedCount(): number {
  return held.size;
}
