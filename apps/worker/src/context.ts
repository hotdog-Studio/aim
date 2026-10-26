import path from 'node:path';
import { wallClockFromEpoch, wallClockFromIso } from '@aim/core/layout';
import type { TokenContext, WallClock } from '@aim/core/layout';
import type { MediaFile } from '@aim/core/plugins';

/** The job-level half of a token context; `seq` is the file's 1-based position in the job. */
export interface TokenBase {
  job: number;
  card: string;
  label?: string;
  imported: WallClock;
  /** Zone for mtime wall clocks (process zone when omitted); capture times are never shifted. */
  tz?: string;
  seq: number;
}

/**
 * The one MediaFile → TokenContext conversion, shared by the production export
 * context and the test helper. Capture time is the EXIF wall clock as written
 * (`taken`, else the fields of `taken_at`); mtime is rendered in `tz`.
 */
export function tokenContextFor(file: MediaFile, base: TokenBase): TokenContext {
  const taken = file.taken ?? (file.taken_at === undefined ? undefined : wallClockFromIso(file.taken_at));
  return {
    taken,
    mtime: wallClockFromEpoch(file.mtime, base.tz),
    imported: base.imported,
    camera: file.camera,
    make: file.make,
    card: base.card,
    label: base.label,
    job: base.job,
    filename: path.posix.basename(file.relpath),
    kind: file.kind,
    seq: base.seq,
    variant: file.variant,
  };
}
