import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { renderTemplate, wallClockFromEpoch } from '@aim/core/layout';
import type { EarlierResult, ExportContext, MediaFile } from '@aim/core/plugins';
import { tokenContextFor } from '../../src/context.ts';

export interface TestContextOptions {
  jobId?: number;
  wantSha1?: boolean;
  bytesTotal?: number;
  /** `cancelled()` turns true once `progress()` has been called this many times. */
  cancelAfter?: number;
  /** The context's `tz`, also the zone of its mtime and import wall clocks; UTC by default. */
  tz?: string;
  /** The context's `host` (`test-host` by default) and `appVersion` (`0.0.0-test`). */
  host?: string;
  appVersion?: string;
  /**
   * What `earlierResults(file)` answers (R591): a function of the file, or a Map by `fileRowId`. Absent, the file has no earlier
   * results (the instance is the first of its job).
   */
  earlierResults?: ((file: MediaFile) => readonly EarlierResult[]) | ReadonlyMap<number, readonly EarlierResult[]>;
  /** The context's `source` (R668): set for a file that comes from a drop folder card. Absent, the context has none. */
  source?: ExportContext['source'];
}

export type TestExportContext = ExportContext & {
  /** Cancels the job hard (a person's cancel, Quit now): `cancelled()` turns true and `signal` and `hardSignal` abort (R531). */
  cancel(): void;
  /** Stops the job softly (an orderly stop): `cancelled()` turns true and `signal` aborts, `hardSignal` does not; `cancel()` after it makes it hard. */
  interrupt(): void;
  progressCalls: Array<[number, string | undefined]>;
  /** `level: line`, in call order. */
  logs: string[];
  /** Removes the temp `workDir`. */
  cleanup(): Promise<void>;
};

function earlierOf(source: TestContextOptions['earlierResults'], file: MediaFile): readonly EarlierResult[] {
  if (source === undefined) return [];
  return typeof source === 'function' ? source(file) : (source.get(file.fileRowId) ?? []);
}

/**
 * An ExportContext for exporter tests: volume `fake-test` (card `TEST`), a fresh
 * temp `workDir`, `tz` (and the mtime and import wall clocks) in UTC unless `opts.tz`
 * says otherwise, and `seq` = the 1-based order in which each file was first seen.
 * Token rendering goes through `tokenContextFor`.
 */
export function makeTestContext(opts: TestContextOptions = {}): TestExportContext {
  const jobId = opts.jobId ?? 1;
  const tz = opts.tz ?? 'UTC';
  const imported = wallClockFromEpoch(Date.now(), tz);
  const workDir = mkdtempSync(path.join(tmpdir(), 'aim-work-'));
  const seqs = new Map<MediaFile, number>();
  const progressCalls: Array<[number, string | undefined]> = [];
  const logs: string[] = [];
  let cancelledNow = false;
  const abort = new AbortController();
  const hard = new AbortController();

  const seqOf = (file: MediaFile): number => {
    let seq = seqs.get(file);
    if (seq === undefined) {
      seq = seqs.size + 1;
      seqs.set(file, seq);
    }
    return seq;
  };
  const tokenContext = (file: MediaFile) =>
    tokenContextFor(file, { job: jobId, card: 'TEST', label: 'TEST', imported, tz, seq: seqOf(file) });

  return {
    jobId,
    volume: { id: 'fake-test', label: 'TEST' },
    workDir,
    bytesTotal: opts.bytesTotal ?? 0,
    wantSha1: opts.wantSha1 ?? false,
    cancelled: () =>
      cancelledNow || (opts.cancelAfter !== undefined && progressCalls.length >= opts.cancelAfter),
    progress: (bytes, currentFile) => {
      progressCalls.push([bytes, currentFile]);
      if (opts.cancelAfter !== undefined && progressCalls.length >= opts.cancelAfter) {
        abort.abort();
        hard.abort();
      }
    },
    log: (level, line) => {
      logs.push(`${level}: ${line}`);
    },
    render: (template, file) => renderTemplate(template, tokenContext(file)),
    tokenContext,
    earlierResults: (file) => earlierOf(opts.earlierResults, file),
    tz,
    source: opts.source,
    host: opts.host ?? 'test-host',
    appVersion: opts.appVersion ?? '0.0.0-test',
    signal: abort.signal,
    hardSignal: hard.signal,
    cancel: () => {
      cancelledNow = true;
      abort.abort();
      hard.abort();
    },
    interrupt: () => {
      cancelledNow = true;
      abort.abort();
    },
    progressCalls,
    logs,
    cleanup: () => rm(workDir, { recursive: true, force: true }),
  };
}
