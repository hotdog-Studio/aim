import path from 'node:path';
import { jobLog } from '@aim/core/db';
import type { Db, VolumeRow } from '@aim/core/db';
import { cardDirOf, renderTemplate, wallClockFromEpoch, wallClockFromIso } from '@aim/core/layout';
import type { TokenContext, WallClock } from '@aim/core/layout';
import type { EarlierResult, ExportContext, MediaFile } from '@aim/core/plugins';
import type { Bus, LogLevel } from './bus.ts';
import type { CancelToken } from './jobs.ts';

/** The job-level half of a token context; `seq` is the file's 1-based position in the job. */
export interface TokenBase {
  job: number;
  card: string;
  label?: string;
  imported: WallClock;
  /**
   * The zone (IANA name, the worker's `TZ`; the process zone when omitted) the file's mtime is
   * rendered in for `{mtime}` tokens. `taken` is the capture wall clock as written and is never
   * shifted into it; `imported` arrives already in it.
   */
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
    cardPath: cardDirOf(file.relpath),
    kind: file.kind,
    seq: base.seq,
    variant: file.variant,
  };
}

export type JobLogger = (level: LogLevel, line: string) => void;

/** One call per notable step: the line is stored in `job_log` and sent on the bus, with one timestamp. */
export function jobLogger(db: Db, bus: Bus, jobId: number, now: () => Date = () => new Date()): JobLogger {
  return (level, line) => {
    const ts = now().toISOString();
    db.insert(jobLog).values({ job_id: jobId, ts, level, line }).run();
    bus.emit({ type: 'log', job_id: jobId, ts, level, line });
  };
}

export interface ExportContextArgs {
  jobId: number;
  volume: VolumeRow;
  workDir: string;
  bytesTotal: number;
  wantSha1: boolean;
  token: CancelToken;
  bus: Bus;
  db: Db;
  importedAt: WallClock;
  /** `{card}`: the nickname, else the label, else the volume id. */
  card: string;
  /**
   * The worker's `TZ` (an IANA name; the process zone when omitted): the zone `{mtime}` tokens
   * render in, and the context's `tz`, in which an exporter reads a wall clock as an instant.
   * `importedAt` must be a wall clock in this zone.
   */
  tz?: string;
  /** The machine's host name (`os.hostname()`): the context's `host`. */
  host: string;
  /** AIM's version (`APP_VERSION`): the context's `appVersion`. */
  appVersion: string;
  seqOf: (file: MediaFile) => number;
  /** What the instances that ran before this one reported for a file (R591): the context's `earlierResults`. */
  earlierResults: (file: MediaFile) => readonly EarlierResult[];
  /** Where the files come from, for a drop folder card (R668): the context's `source`. Absent for every other source. */
  source?: ExportContext['source'];
  /** Per-chunk byte deltas from the exporter, with the file being moved. */
  onProgress: (bytes: number, current?: string) => void;
}

/** The context one exporter instance gets for one job. */
export function makeExportContext(args: ExportContextArgs): ExportContext {
  const label = args.volume.label ?? undefined;
  const tokenContext = (file: MediaFile): TokenContext =>
    tokenContextFor(file, {
      job: args.jobId,
      card: args.card,
      label,
      imported: args.importedAt,
      tz: args.tz,
      seq: args.seqOf(file),
    });
  return {
    jobId: args.jobId,
    volume: { id: args.volume.id, label, nickname: args.volume.nickname ?? undefined },
    workDir: args.workDir,
    bytesTotal: args.bytesTotal,
    wantSha1: args.wantSha1,
    cancelled: () => args.token.cancelled,
    signal: args.token.signal,
    hardSignal: args.token.hardSignal,
    progress: (bytes, currentFile) => args.onProgress(bytes, currentFile),
    log: jobLogger(args.db, args.bus, args.jobId),
    render: (template, file) => renderTemplate(template, tokenContext(file)),
    tokenContext,
    earlierResults: args.earlierResults,
    tz: args.tz,
    host: args.host,
    appVersion: args.appVersion,
    source: args.source,
  };
}
