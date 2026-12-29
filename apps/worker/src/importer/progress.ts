import type { ExporterProgress, JobPhase, JobView } from '@aim/core/events';
import type { MediaFile } from '@aim/core/plugins';
import type { TransformInstance } from '@aim/core/settings';
import type { PluginRegistry } from '../plugins/registry.ts';
import { filesTransformed } from '../transforms/stage.ts';

/**
 * What the enabled `instances` report between them: each one's pass is the size of the files it applies to, so instances
 * over disjoint files (photos for one, clips for another) add up to the input once, and ones over the same files to it per instance.
 * A later instance that only takes an earlier one's derived file is not counted: the bar is capped at the total. A type that takes
 * groups counts only the files its groups form over: not the `originalOnly` files of a retry, a lone shot, or a group
 * that dissolves below `min_files`, none of which is transformed; a single-file type counts every file it applies to.
 */
export function transformPassBytes(
  instances: readonly TransformInstance[],
  files: readonly MediaFile[],
  registry: PluginRegistry,
  originalOnly: ReadonlySet<number> = new Set(),
): number {
  let bytes = 0;
  for (const instance of instances) {
    if (!instance.enabled) continue;
    for (const file of filesTransformed(instance, registry, files, originalOnly)) bytes += file.size;
  }
  return bytes;
}

interface Tally {
  readonly entry: ExporterProgress;
  /** Sizes of the files this instance did or skipped. */
  committed: number;
  /** Sizes of the files this instance reported in any way (or wrote off). */
  processed: number;
}

/**
 * The job's live view, pushed through the queue (the bus throttles it). Byte progress is
 * averaged over the instances, so `bytes_done` runs from 0 to `bytes_total` once across all
 * of them: a file's size counts for an instance once it reported the file, whatever the
 * outcome, and the current file's chunks count as they move. `rate_bps` is the bytes actually
 * moved since the first chunk; `eta_s` is the work left at that rate.
 */
export class JobProgress {
  private readonly push: (patch: Partial<JobView>) => void;
  private readonly clock: () => number;
  private readonly tallies = new Map<string, Tally>();
  private bytesTotal = 0;
  private filesDone = 0;
  private inFlight = 0;
  private moved = 0;
  private startedAt: number | undefined;
  private phaseStartedAt = 0;
  private downloadedBytes = 0;
  private transformedBytes = 0;
  private totalBeforeTransforms = 0;
  /** The thumbnails phase is counting: the next phase's patch takes `thumbs` away from the view. */
  private thumbsShown = false;

  /**
   * The files an exporter is sending and the bytes moved of each (`filesInFlight`), by the name its progress reports them with: it may send several at once, and each
   * stays until it is reported (`reported`). A download or a transform is not one of them: a soft stop aborts those, so they are no file being finished. Files that
   * share a name (a derived file and its original) are counted apart: an exporter says a file begins by reporting no byte of it (`bytes(id, 0, name)`), and each file reported takes one away.
   */
  private readonly flight = new Map<string, { moved: number; count: number }>();
  /** The file the last bytes were reported for: where a report that names none counts. */
  private lastFlight: string | undefined;
  private readonly sizeOf: (relpath: string) => number | undefined;

  /** `sizeOf` is the size of a file by the path progress names it with (a file it does not know has no total in `filesInFlight`). */
  constructor(push: (patch: Partial<JobView>) => void, clock: () => number, sizeOf: (relpath: string) => number | undefined = () => undefined) {
    this.push = push;
    this.clock = clock;
    this.sizeOf = sizeOf;
  }

  /**
   * The files an exporter of this job is sending and how far each is: its name as progress reports it, the bytes moved of THAT file (whole and not negative, whatever the
   * exporter reported) and its size (null when unknown). What the stop reads while it waits for the files to land; empty before any file has been reported, and
   * again once its file is reported or its phase ends.
   */
  filesInFlight(): Array<{ file: string; bytesDone: number; bytesTotal: number | null }> {
    return [...this.flight].flatMap(([file, { moved, count }]) => {
      const bytesTotal = this.sizeOf(file) ?? null;
      const done = Number.isFinite(moved) ? Math.max(0, Math.floor(moved)) : 0;
      return Array.from({ length: count }, () => ({ file, bytesDone: bytesTotal === null ? done : Math.min(bytesTotal, done), bytesTotal }));
    });
  }

  /** `file` is no longer being fetched, transformed or sent (it was reported); with no name, none is (a phase ended, an instance's export ended). */
  fileEnded(file?: string): void {
    if (file === undefined) {
      this.flight.clear();
      this.lastFlight = undefined;
      return;
    }
    const held = this.flight.get(file);
    if (held !== undefined && held.count > 1) {
      held.count -= 1;
      return;
    }
    this.flight.delete(file);
    if (this.lastFlight === file) this.lastFlight = undefined;
  }

  /** `bytes` an exporter moved of `current` (or of the file it last named): one of several files it may send at once. */
  private sending(current: string | undefined, bytes: number): void {
    const name = current ?? this.lastFlight;
    if (name === undefined) return;
    this.lastFlight = name;
    const held = this.flight.get(name);
    if (held === undefined) this.flight.set(name, { moved: bytes, count: 1 });
    else {
      held.moved += bytes;
      // A report of no byte, by name, is a file beginning: a second one of the same name is another file.
      if (bytes === 0 && current !== undefined) held.count += 1;
    }
  }

  phase(phase: JobPhase): void {
    this.fileEnded();
    this.phaseStartedAt = this.clock();
    if (this.thumbsShown) {
      this.thumbsShown = false;
      this.push({ phase, thumbs: undefined });
    } else this.push({ phase });
  }

  /** The `making_thumbnails` phase has `done` of `total` files finished. */
  thumbnails(done: number, total: number): void {
    this.thumbsShown = true;
    this.push({ thumbs: { done, total } });
  }

  /**
   * The `downloading` phase got `bytes` more into the work dir, `file` the latest. Rate and
   * ETA count from the phase's start.
   */
  downloaded(bytes: number, file: string): void {
    this.received(bytes, file);
  }

  /**
   * Bytes of a partly received file (chunks): counted toward bytes_done, rate and ETA like
   * `downloaded`; `downloaded` for an upload session's file then adds no bytes (the chunks did).
   */
  received(bytes: number, current: string): void {
    this.downloadedBytes += bytes;
    this.pushPhaseBytes(this.downloadedBytes, current);
  }

  /**
   * The `transforming` phase starts. Each instance reports a pass over the files it applies to, so
   * its total is the sum of those passes, `transformPassBytes`, and its tally starts at zero: the bar
   * reaches 100 % with the last instance, not the first. The totals the exporters count come back
   * with `endTransforms()`.
   */
  beginTransforms(bytes: number): void {
    this.totalBeforeTransforms = this.bytesTotal;
    this.bytesTotal = bytes;
    this.transformedBytes = 0;
    this.push({ bytes_total: this.bytesTotal, bytes_done: 0, rate_bps: 0, eta_s: null });
  }

  /**
   * A transform got `bytes` further, proportional to the size of the source it works on, `current`
   * that file. Counted like a download: `bytes_done` is the sum so far, capped at the total,
   * rate and ETA from the phase's start.
   */
  transformed(bytes: number, current?: string): void {
    this.transformedBytes += bytes;
    this.pushPhaseBytes(this.transformedBytes, current);
  }

  /** The transforms are done: the job's totals are the exporters' again, and the byte counter starts over for them. */
  endTransforms(): void {
    this.fileEnded();
    this.bytesTotal = this.totalBeforeTransforms;
    this.push({ bytes_total: this.bytesTotal, bytes_done: 0, rate_bps: 0, eta_s: null });
  }

  private pushPhaseBytes(moved: number, current: string | undefined): void {
    const elapsed = (this.clock() - this.phaseStartedAt) / 1000;
    const rate = elapsed > 0 ? Math.round(moved / elapsed) : 0;
    const left = Math.max(0, this.bytesTotal - moved);
    this.push({
      bytes_done: Math.min(this.bytesTotal, moved),
      ...(current === undefined ? {} : { current_file: current }),
      rate_bps: rate,
      eta_s: rate > 0 ? Math.round(left / rate) : null,
    });
  }

  totals(files: number, bytes: number): void {
    this.bytesTotal = bytes;
    this.push({ files_total: files, bytes_total: bytes });
  }

  /** One `pending` entry per instance, in run order. */
  instances(list: Array<{ id: string; name: string }>, files: number): void {
    for (const { id, name } of list) {
      const entry: ExporterProgress = { id, name, status: 'pending', files_done: 0, files_total: files, bytes_done: 0 };
      this.tallies.set(id, { entry, committed: 0, processed: 0 });
    }
    this.emit();
  }

  /** The instance starts on `files` files. */
  begin(id: string, files: number): void {
    const tally = this.tallies.get(id);
    if (tally === undefined) return;
    tally.entry.status = 'running';
    tally.entry.files_total = files;
    this.emit();
  }

  /** The instance has no file to export in this job: shown skipped, with none of the job's files counted for it. */
  skip(id: string): void {
    const tally = this.tallies.get(id);
    if (tally === undefined) return;
    tally.entry.status = 'skipped';
    tally.entry.files_total = 0;
    this.emit();
  }

  status(id: string, status: ExporterProgress['status']): void {
    const tally = this.tallies.get(id);
    if (tally === undefined) return;
    tally.entry.status = status;
    this.emit();
  }

  /** After a cancel: instances that had not finished are shown as skipped. */
  skipUnfinished(): void {
    for (const { entry } of this.tallies.values()) {
      if (entry.status === 'pending' || entry.status === 'running') entry.status = 'skipped';
    }
    this.emit();
  }

  /** A per-chunk delta from the exporter. */
  bytes(id: string, n: number, current?: string): void {
    const tally = this.tallies.get(id);
    if (tally === undefined) return;
    this.startedAt ??= this.clock();
    this.sending(current, n);
    this.inFlight += n;
    this.moved += n;
    tally.entry.bytes_done = tally.committed + this.inFlight;
    this.emit(current === undefined ? {} : { current_file: current });
  }

  /** The file a transform is working on, when it reports no bytes of its own (`transformed` does both). */
  current(file: string): void {
    this.push({ current_file: file });
  }

  /** The instance reported a file of `size` bytes (`file`, the name its bytes were reported under, when known); `ok` when it did or skipped it. */
  reported(id: string, size: number, ok: boolean, file?: string): void {
    const tally = this.tallies.get(id);
    if (tally === undefined) return;
    this.inFlight = 0;
    this.fileEnded(file);
    tally.processed += size;
    if (ok) {
      tally.committed += size;
      tally.entry.files_done++;
    }
    tally.entry.bytes_done = tally.committed;
    this.emit();
  }

  /** An instance that could not run: its whole share of `bytes` is written off. */
  writeOff(id: string, bytes: number): void {
    const tally = this.tallies.get(id);
    if (tally === undefined) return;
    tally.processed += bytes;
    this.emit();
  }

  /** A file reached `imported`. */
  fileImported(): void {
    this.filesDone++;
    this.emit();
  }

  /** The final numbers, as written to the job row. */
  finish(filesDone: number, bytesDone: number): void {
    this.filesDone = filesDone;
    this.push({ files_done: filesDone, bytes_done: bytesDone, current_file: undefined, eta_s: null });
  }

  private emit(extra: Partial<JobView> = {}): void {
    const n = Math.max(1, this.tallies.size);
    let work = this.inFlight;
    for (const t of this.tallies.values()) work += t.processed;
    const elapsed = this.startedAt === undefined ? 0 : (this.clock() - this.startedAt) / 1000;
    const rate = elapsed > 0 ? Math.round(this.moved / elapsed) : 0;
    const left = Math.max(0, n * this.bytesTotal - work);
    this.push({
      files_done: this.filesDone,
      bytes_done: Math.min(this.bytesTotal, Math.round(work / n)),
      rate_bps: rate,
      eta_s: rate > 0 ? Math.round(left / rate) : null,
      exporters: [...this.tallies.values()].map((t) => ({ ...t.entry })),
      ...extra,
    });
  }
}
