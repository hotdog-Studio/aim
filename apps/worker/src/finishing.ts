/**
 * What the worker tells the supervisor while an orderly stop waits for the file in flight to land (D154): the supervisor takes it as the
 * worker's sign of life (its kill bounds count from the last one) and passes it on as the status line `finishing`.
 */
export interface FinishingReport {
  /** The base name of the file with the most bytes left; empty when no job has a file in flight (a scan, a hash, a mount). */
  file: string;
  /** The bytes moved of that file. */
  bytesDone: number;
  /** The size of that file; null when it is not known. */
  bytesTotal: number | null;
  /** How many files are in flight: one per running job that has one. */
  files: number;
}

/** What one running job knows of a file it is finishing (`JobProgress.filesInFlight`). */
export interface FlightFile {
  file: string;
  bytesDone: number;
  bytesTotal: number | null;
}

/** How often the worker reports while it waits: the supervisor passes at most two a second on and needs one at least every 5 s. */
export const FINISHING_EVERY_MS = 1000;

/** The text after the last `/` or `\`. */
const baseName = (relpath: string): string => relpath.slice(Math.max(relpath.lastIndexOf('/'), relpath.lastIndexOf('\\')) + 1);

/** The bytes a file still has to move; a file of unknown size is counted as having none left, so a known one is named first. */
const bytesLeft = (f: FlightFile): number => (f.bytesTotal === null ? 0 : f.bytesTotal - f.bytesDone);

/** The running jobs and what each knows of its file in flight; the importer adds a job when it starts and removes it when it ends. */
export class FlightBoard {
  private readonly jobs = new Map<number, () => readonly FlightFile[]>();

  track(jobId: number, read: () => readonly FlightFile[]): void {
    this.jobs.set(jobId, read);
  }

  untrack(jobId: number): void {
    this.jobs.delete(jobId);
  }

  /** The report of the moment. A job that has no file, or whose reader throws, counts for nothing. */
  report(): FinishingReport {
    const flying: FlightFile[] = [];
    for (const read of this.jobs.values()) {
      try {
        flying.push(...read());
      } catch {
        // A job that cannot say what it is doing has no file to show.
      }
    }
    const [first, ...rest] = flying;
    if (first === undefined) return { file: '', bytesDone: 0, bytesTotal: null, files: 0 };
    const most = rest.reduce((best, f) => (bytesLeft(f) > bytesLeft(best) ? f : best), first);
    return { file: baseName(most.file), bytesDone: most.bytesDone, bytesTotal: most.bytesTotal, files: flying.length };
  }
}

/**
 * Calls `send(read())` at once and then every `everyMs` until `stop()`, for a report of a file in flight only: one with `files` 0 is not sent, since a worker
 * that has no file to finish is not one the supervisor should wait for. A send that throws (the channel is closed) is dropped and the stream goes on; the
 * timer never keeps the process alive. A reporter that was stopped stays stopped: a `start()` after `stop()` (Quit now came while the stop was still
 * starting) does nothing.
 */
export function finishingReporter(
  read: () => FinishingReport,
  send: (report: FinishingReport) => void,
  everyMs = FINISHING_EVERY_MS,
): { start(): void; stop(): void } {
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  const tick = (): void => {
    try {
      const report = read();
      if (report.files > 0) send(report);
    } catch {
      // The supervisor is not listening (or is gone): the stop goes on without it.
    }
  };
  return {
    start() {
      if (timer !== undefined || stopped) return;
      tick();
      timer = setInterval(tick, everyMs);
      timer.unref();
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      timer = undefined;
    },
  };
}

/** What of a process the sender needs: `send` exists only when a parent started it with a channel (`child_process.spawn` with `'ipc'`). */
export interface IpcProcess {
  send?: (message: unknown, callback: (error: Error | null) => void) => boolean;
}

/**
 * The reports as `{ type: 'finishing', ... }` messages on the channel the supervisor opened to this worker, or undefined when there is none. The send has a callback
 * that ignores its error: a channel that has closed (the supervisor is gone) would otherwise be an uncaught error, which the worker treats as a crash.
 */
export function finishingSender(proc: IpcProcess): ((report: FinishingReport) => void) | undefined {
  const { send } = proc;
  if (send === undefined) return undefined;
  return (report) => {
    send.call(proc, { type: 'finishing', ...report }, () => undefined);
  };
}

/**
 * How long an orderly stop waits with no file in flight before the worker ends it itself: the jobs are failed, as the stop did before it waited for the file (30 s),
 * so the worker's bound stays under the supervisor's kill delay (38 s), its own (43 s) and the shell's (50 s), whoever asked for the stop.
 */
export const FINISHING_QUIET_MS = 30_000;

/**
 * Resolves (with false: not landed) once `inFlight()` has been 0 at every look for `quietMs` in a row; a look that finds a file starts the count again. It looks
 * every `everyMs` (a second, or a tenth of `quietMs` when that is less), the first one after `everyMs`, and `stop()` ends it: the timer never keeps the process alive.
 */
export function quietFor(inFlight: () => number, quietMs: number, everyMs = Math.min(FINISHING_EVERY_MS, Math.max(5, quietMs / 10))): { quiet: Promise<false>; stop(): void } {
  const quiet = Promise.withResolvers<false>();
  let empty = 0;
  const timer = setInterval(() => {
    let flying = 1;
    try {
      flying = inFlight();
    } catch {
      // A board that cannot say is read as a file in flight: the stop is not cut short on a guess.
    }
    empty = flying > 0 ? 0 : empty + 1;
    if (empty * everyMs >= quietMs) {
      clearInterval(timer);
      quiet.resolve(false);
    }
  }, everyMs);
  timer.unref();
  return { quiet: quiet.promise, stop: () => clearInterval(timer) };
}
