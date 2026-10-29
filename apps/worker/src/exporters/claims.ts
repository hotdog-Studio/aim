import path from 'node:path';

/**
 * Destinations that a folder or rclone export in this process is writing or has produced (R38),
 * shared by every export so two jobs never pick one path. Another process writing the same root
 * is out of scope (one worker per container); the exclusive placement in `hashingCopy` still
 * keeps its files from being replaced.
 */
const held = new Set<string>();

/** The registry key of a folder path: absolute, and case-folded on win32, whose file names ignore case. */
export function claimKey(p: string): string {
  const abs = path.resolve(p);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

/** The claims of one `export()` call; `release()` gives them all back when the call ends. */
export class DestinationClaims {
  private readonly mine = new Set<string>();
  private readonly keyOf: (p: string) => string;

  /** `keyOf` maps a destination to its registry key; folder paths (`claimKey`) by default. */
  constructor(keyOf: (p: string) => string = claimKey) {
    this.keyOf = keyOf;
  }

  /** Whether any export in the process, this one included, holds `p`. */
  isClaimed(p: string): boolean {
    return held.has(this.keyOf(p));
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
    for (const key of this.mine) held.delete(key);
    this.mine.clear();
  }
}

/** How many destinations are claimed in the process right now (for tests). */
export function claimedCount(): number {
  return held.size;
}
