import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { and, inArray } from 'drizzle-orm';
import { jobs } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { messageOf } from './errors.ts';

export const INTERRUPTED = 'interrupted';
const DAY_MS = 86_400_000;

/**
 * Marks unfinished jobs `failed` with `message` and returns the ids it changed. Without `ids`
 * that is every `running` or `queued` row (start-up recovery); with them, only those still running.
 */
export function failUnfinished(db: Db, message: string, now: Date = new Date(), ids?: number[]): number[] {
  if (ids?.length === 0) return [];
  const unfinished = inArray(jobs.status, ['running', 'queued']);
  return db
    .update(jobs)
    .set({ status: 'failed', message, finished_at: now.toISOString() })
    .where(ids ? and(unfinished, inArray(jobs.id, ids)) : unfinished)
    .returning({ id: jobs.id })
    .all()
    .map((r) => r.id);
}

/** Start-up recovery: whatever was running or queued when the last process died has failed. */
export function markInterruptedJobs(db: Db, now: Date = new Date()): number {
  return failUnfinished(db, INTERRUPTED, now).length;
}

/** Removes every per-job work dir left behind by a crash; a missing `work` dir is fine. */
export async function cleanWorkDirs(configDir: string): Promise<void> {
  const root = path.join(configDir, 'work');
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  await Promise.all(entries.map((name) => rm(path.join(root, name), { recursive: true, force: true })));
}

/**
 * Deletes the log lines of jobs that finished (or, lacking that, started) more than `days` ago.
 * The `jobs` and `job_files` rows are kept for good.
 */
export function pruneJobLog(db: Db, days = 90, now: Date = new Date()): number {
  const cutoff = new Date(now.getTime() - days * DAY_MS).toISOString();
  const res = db.sqlite
    .prepare(
      'delete from job_log where job_id in (select id from jobs where coalesce(finished_at, started_at) < ?)',
    )
    .run(cutoff);
  return res.changes;
}

export interface Stoppable {
  /** Stops polling for cards and picking up queued jobs. */
  stopAccepting(): void;
  runningJobs(): number;
  /** Asks running jobs to stop; true when they all ended within `ms`. Never rejects. */
  waitForFileBoundary(ms: number): Promise<boolean>;
  failRunning(message: string): Promise<void>;
  close(): Promise<void>;
}

/** The one shutdown sequence: stop taking work, give running jobs `graceMs` to end, then close. */
export async function shutdown(target: Stoppable, graceMs: number): Promise<void> {
  target.stopAccepting();
  if (target.runningJobs() > 0 && !(await endedWithin(target, graceMs))) {
    await target.failRunning(INTERRUPTED);
  }
  await target.close();
}

/** The target's own wait, held to `graceMs` here too: a timeout or a rejection counts as not ended. */
async function endedWithin(target: Stoppable, graceMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), graceMs);
    timer.unref();
  });
  try {
    return await Promise.race([target.waitForFileBoundary(graceMs).catch(() => false), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export interface SignalSeam {
  exit?: (code: number) => void;
  on?: (signal: NodeJS.Signals, fn: () => void) => void;
  off?: (signal: NodeJS.Signals, fn: () => void) => void;
  log?: (line: string) => void;
}

/** Runs `shutdown` on the first of `signals`, then exits; returns a function that removes the handlers. */
export function installSignalHandlers(
  target: Stoppable,
  graceMs = 30_000,
  signals: NodeJS.Signals[] = ['SIGTERM', 'SIGINT'],
  seam: SignalSeam = {},
): () => void {
  const exit = seam.exit ?? ((code: number) => process.exit(code));
  const on = seam.on ?? ((s: NodeJS.Signals, fn: () => void) => process.on(s, fn));
  const off = seam.off ?? ((s: NodeJS.Signals, fn: () => void) => process.off(s, fn));
  const log = seam.log ?? ((line: string) => console.log(line));
  let shuttingDown = false;
  const handlers = signals.map((signal) => {
    const handler = (): void => {
      if (shuttingDown) {
        log(`${signal} received during shutdown; ignored`);
        return;
      }
      shuttingDown = true;
      log(`${signal} received; shutting down`);
      shutdown(target, graceMs).then(
        () => exit(0),
        (e: unknown) => {
          log(`shutdown failed: ${messageOf(e)}`);
          exit(1);
        },
      );
    };
    on(signal, handler);
    return [signal, handler] as const;
  });
  return () => {
    for (const [signal, handler] of handlers) off(signal, handler);
  };
}
