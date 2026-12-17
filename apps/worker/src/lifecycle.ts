import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { exportResults, jobFiles, jobs, notificationLog, sidecarCopies } from '@aim/core/db';
import type { Db, ExportResultRow, JobFileRow } from '@aim/core/db';
import { currentPlatform } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import { counterColumns, countsFromRows } from './counters.ts';
import { messageOf } from './errors.ts';
import { emptyDir, mountedNow } from './fsutil.ts';
import type { RootStat } from './fsutil.ts';
import { setWorkDirCaseInsensitive } from './transforms/paths.ts';
import { isPartFile } from './hash.ts';
import { dedupeRoots } from './root-compare.ts';
import { workRootOf } from './work-dir.ts';
import { DAY_MS, NO_TIME_LIMIT, trueWithin } from './timing.ts';

export const INTERRUPTED = 'interrupted';

/** The database or a transaction on it. */
type Queries = Pick<Db, 'select' | 'update'>;

/** The sizes of the sidecars the job placed, each once however many instances placed it (the table's key without the exporter). */
function sidecarBytesPlaced(db: Queries, jobId: number): number {
  const rows = db.select().from(sidecarCopies).where(eq(sidecarCopies.job_id, jobId)).all();
  const once = new Map(rows.map((r) => [JSON.stringify([r.relpath, r.size, r.mtime]), r.size]));
  return [...once.values()].reduce((sum, size) => sum + size, 0);
}

/**
 * An interrupted job's files still `pending` never got their results: they end `cancelled`. The
 * counters and capture range are then derived from the rows, which already hold every file the
 * job finished (R23), as the importer's own finish would have (R40). What the rows do not hold stays, as the finish adds
 * it (C1-08): the skipped count the scan stored for a drop folder's already-imported files, which have no rows (R285), and
 * the bytes of the support files that landed and of the sidecars the instances placed (`movedExtraBytes`).
 */
function settleInterrupted(db: Queries, jobId: number): void {
  const unlisted = db.select({ skipped: jobs.files_skipped }).from(jobs).where(eq(jobs.id, jobId)).get()?.skipped ?? 0;
  db.update(jobFiles)
    .set({ status: 'cancelled' })
    .where(and(eq(jobFiles.job_id, jobId), eq(jobFiles.status, 'pending')))
    .run();
  const rows = db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all();
  const results = db.select().from(exportResults).where(eq(exportResults.job_id, jobId)).all();
  const counts = countsFromRows(rows, results);
  counts.skipped += unlisted;
  counts.bytes += supportBytes(rows, results) + sidecarBytesPlaced(db, jobId);
  db.update(jobs).set(counterColumns(counts, rows)).where(eq(jobs.id, jobId)).run();
}

/**
 * The sizes of the support files that landed, as the finish counts them (`movedExtraBytes`): the inventory row's marker tells a support
 * file without any run state (M7). It ends `ignored` whether an instance copied it or found it already at the destination, so a copy
 * is told by a `done` result; a `partial` one landed somewhere too.
 */
function supportBytes(rows: JobFileRow[], results: ExportResultRow[]): number {
  const copied = new Set(results.filter((r) => r.status === 'done').map((r) => r.file_rowid));
  return rows.filter((r) => r.support === 1 && (r.status === 'partial' || copied.has(r.id))).reduce((sum, r) => sum + (r.size ?? 0), 0);
}

/**
 * Marks unfinished jobs `failed` with `message`, settles their files and counters in the same
 * transaction, and returns the ids it changed. Without `ids` that is every `running` or `queued`
 * row (start-up recovery); with them, only those still running.
 */
export function failUnfinished(db: Db, message: string, now: Date = new Date(), ids?: number[]): number[] {
  if (ids?.length === 0) return [];
  const unfinished = inArray(jobs.status, ['running', 'queued']);
  return db.transaction((tx) => {
    const failed = tx
      .update(jobs)
      .set({ status: 'failed', message, finished_at: now.toISOString() })
      .where(ids ? and(unfinished, inArray(jobs.id, ids)) : unfinished)
      .returning({ id: jobs.id })
      .all()
      .map((r) => r.id);
    for (const id of failed) settleInterrupted(tx, id);
    return failed;
  });
}

/**
 * Start-up recovery: whatever was running or queued when the last process died has failed.
 * Returns the ids of the jobs it marked.
 */
export function markInterruptedJobs(db: Db, now: Date = new Date()): number[] {
  return failUnfinished(db, INTERRUPTED, now);
}

/** Removes every per-job work dir left behind by a crash; a missing `work` dir is fine. */
export function cleanWorkDirs(configDir: string): Promise<void> {
  return emptyDir(workRootOf(configDir));
}

/** The marker `failRunning` leaves in the config dir: a job was cut off while it may have had a copy in flight (C1-06). */
const DIRTY_MARKER = '.dirty-shutdown';

/**
 * Called when a forced shutdown or a crash fails running jobs: the `.part` copies those jobs had in flight may still be on disk, and
 * the next start finds no `running` row to tell it so (`failUnfinished` already marked them). Written synchronously, as the process
 * is about to exit; a failure to write it is not worth stopping the shutdown for.
 */
export function markDirtyShutdown(configDir: string): void {
  try {
    fs.writeFileSync(path.join(configDir, DIRTY_MARKER), `${new Date().toISOString()}
`);
  } catch {
    // The sweep then runs only for a job a crash left `running`, as before.
  }
}

/** Whether the last shutdown of this config dir was forced or a crash (the marker is there). */
export const hasDirtyShutdown = (configDir: string): boolean => fs.existsSync(path.join(configDir, DIRTY_MARKER));

/** Removes the marker once the start-up sweep has run; none there is fine, and a marker that cannot be removed never stops the start (the next start sweeps once more). */
export function clearDirtyShutdown(configDir: string): void {
  try {
    fs.rmSync(path.join(configDir, DIRTY_MARKER), { force: true });
  } catch {
    // A read-only config dir cannot hold the database either; nothing here is worth failing the start for.
  }
}

/** The file operations the case probe uses; a test replaces them to make each outcome happen. */
export interface CaseProbeOps {
  mkdir(dir: string): Promise<unknown>;
  writeFile(file: string): Promise<unknown>;
  stat(file: string): Promise<unknown>;
}

const defaultProbeOps: CaseProbeOps = {
  mkdir: (dir) => fs.promises.mkdir(dir, { recursive: true }),
  writeFile: (file) => fs.promises.writeFile(file, ''),
  stat: (file) => fs.promises.stat(file),
};

/**
 * Probes once whether the work dir's file system ignores case (R786) and tells the work-path builder: a file with upper-case letters in its
 * name is created under `<configDir>/work` and looked up by its lower-cased name. Only on such a file system do a cased folder or stem
 * get a hash in the work path (`paths.ts`); everywhere else the work path keeps its cased names, which restic snapshots and the job UI
 * show. Only a clean "the lower-cased name does not exist" (ENOENT) means case sensitive: the case-insensitive mode is the safe one (two
 * names that differ only in case never share a path; the hashes only look odd), so a probe that cannot run, or a stat that fails for
 * another reason, sets it and logs one line. Returns the answer.
 */
export async function detectWorkDirCase(configDir: string, log: (line: string) => void, ops: Partial<CaseProbeOps> = {}): Promise<boolean> {
  const { mkdir, writeFile, stat } = { ...defaultProbeOps, ...ops };
  const work = workRootOf(configDir);
  const probe = path.join(work, `.AIM-Case-Probe-${process.pid}-${Date.now()}`);
  let insensitive: boolean;
  try {
    await mkdir(work);
    await writeFile(probe);
    insensitive = await stat(path.join(work, path.basename(probe).toLowerCase())).then(
      () => true,
      (error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      },
    );
  } catch (e) {
    insensitive = true;
    log(`Could not probe the work folder for case sensitivity, assuming it ignores case (work paths of names with capitals get a hash): ${messageOf(e)}`);
  } finally {
    await fs.promises.rm(probe, { force: true }).catch(() => undefined);
  }
  setWorkDirCaseInsensitive(insensitive);
  return insensitive;
}

/**
 * How old an alias folder in the temp dir must be before a start removes it. The temp dir is the account's, not this worker's:
 * another AIM worker of the same account (another config dir, a test run) may be writing through a fresh one right now, and
 * removing it makes that write copy no tags. A write holds its alias for one exiftool call, seconds; an hour old is a killed one's.
 */
export const TEMP_ALIAS_STALE_MS = 60 * 60 * 1000;

/**
 * Start-up recovery for the `%`-free alias folders of `exiftool-fmt.ts` (`.aim-tags-*`, `.aim-out-*`). Those made in a job's work dir
 * go with `cleanWorkDirs`; the preview extraction of the thumbnailer makes its own beside the thumb (`<configDir>/thumbs/<job>/`), and
 * the fallback is the temp dir, so a killed worker's leftovers are removed from the thumbs dir, its job folders and the temp dir. Only
 * this worker writes under its config dir; the temp dir is shared, so there only those older than `TEMP_ALIAS_STALE_MS` go.
 * Returns how many were removed; a folder that cannot be listed or removed is skipped.
 */
export async function sweepAliasFolders(configDir: string, log: (line: string) => void, tmp: string = os.tmpdir()): Promise<number> {
  const thumbs = path.join(configDir, 'thumbs');
  const inThumbs = await fs.promises.readdir(thumbs, { withFileTypes: true }).catch(() => []);
  const roots = [thumbs, ...inThumbs.filter((e) => e.isDirectory()).map((e) => path.join(thumbs, e.name))];
  const removals = await Promise.all([...roots.map((root) => sweepAliasesIn(root, log)), sweepAliasesIn(tmp, log, Date.now() - TEMP_ALIAS_STALE_MS)]);
  return removals.reduce((sum, n) => sum + n, 0);
}

const isAliasFolder = (name: string): boolean => name.startsWith('.aim-tags-') || name.startsWith('.aim-out-');

/** Whether the folder at `dir` was last changed before `time` (a folder that cannot be read is left alone). */
const changedBefore = async (dir: string, time: number): Promise<boolean> => {
  const stat = await fs.promises.stat(dir).catch(() => undefined);
  return stat !== undefined && stat.mtimeMs < time;
};

/** Removes the alias folders directly under `root`; with `olderThan`, only those last changed before it. */
async function sweepAliasesIn(root: string, log: (line: string) => void, olderThan?: number): Promise<number> {
  const entries = await fs.promises.readdir(root, { withFileTypes: true }).catch(() => []);
  const aliases = entries.filter((e) => e.isDirectory() && isAliasFolder(e.name));
  const old = olderThan === undefined ? aliases.map(() => true) : await Promise.all(aliases.map((e) => changedBefore(path.join(root, e.name), olderThan)));
  const stale = aliases.filter((_, i) => old[i]);
  const done = await Promise.all(
    stale.map((e) =>
      fs.promises.rm(path.join(root, e.name), { recursive: true, force: true }).then(
        () => true,
        (error: unknown) => {
          log(`Could not remove the stale alias folder ${path.join(root, e.name)}: ${messageOf(error)}`);
          return false;
        },
      ),
    ),
  );
  return done.filter(Boolean).length;
}

/** A root the start-up sweep walks: `requireMountpoint` is its instance's setting, and an unmounted such root is not walked (it would look empty). */
export interface SweepRoot {
  root: string;
  requireMountpoint?: boolean;
}

/**
 * The `.part` files under `root`, and whether the sweep could look: a missing root has none and counts as swept (there is nothing to
 * leave behind); one that cannot be walked is logged and is not, and neither is a root that must be a mountpoint and is not one.
 */
async function partFilesUnder(
  { root, requireMountpoint }: SweepRoot,
  log: (line: string) => void,
  platform: Platform,
  statRoot?: RootStat,
): Promise<{ files: string[]; swept: boolean }> {
  const files: string[] = [];
  // On Windows "is a mount point" here means the drive or share is there right now: a drive that went away is not swept, whatever opendir says.
  if (requireMountpoint === true && !(await mountedNow(root, platform, process.env, statRoot).catch(() => false))) {
    log(`Did not sweep ${root} for stale partial copies: it is not a mount point (Root must be a mountpoint is on)`);
    return { files, swept: false };
  }
  try {
    for await (const entry of await fs.promises.opendir(root, { recursive: true })) {
      if (entry.isFile() && isPartFile(entry.name)) files.push(path.join(entry.parentPath, entry.name));
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { files, swept: true };
    log(`Could not sweep ${root} for stale partial copies: ${messageOf(e)}`);
    return { files, swept: false };
  }
  return { files, swept: true };
}

async function removeStale(file: string, log: (line: string) => void): Promise<boolean> {
  try {
    await fs.promises.rm(file);
    log(`Removed a stale partial copy: ${file}`);
    return true;
  } catch (e) {
    log(`Could not remove the stale partial copy ${file}: ${messageOf(e)}`);
    return false;
  }
}

/**
 * Start-up after a crash (R131): removes the copies the folder exporter had in flight, its own
 * `.part` files (`isPartFile`) under each of `roots`, with a log line each, and returns how many
 * went. Nothing else under a root is touched.
 */
export async function sweepPartFiles(roots: string[], log: (line: string) => void): Promise<number> {
  return (await sweepPartRoots(roots.map((root) => ({ root })), log)).removed;
}

/**
 * `sweepPartFiles` over roots that may need to be mounted, which also says which roots it could not sweep (not mounted, or not
 * walkable): the start-up keeps its dirty marker for those, so the next start tries them again (C1-06).
 */
export async function sweepPartRoots(
  roots: SweepRoot[],
  log: (line: string) => void,
  platform: Platform = currentPlatform(),
  statRoot?: RootStat,
): Promise<{ removed: number; unswept: string[] }> {
  const found = await Promise.all(roots.map((root) => partFilesUnder(root, log, platform, statRoot)));
  // A root nested in another (a videos root inside the photo root) lists its files twice, on Windows under two spellings of one path.
  const removed = await Promise.all(dedupeRoots(found.flatMap((f) => f.files), platform).map((file) => removeStale(file, log)));
  return { removed: removed.filter(Boolean).length, unswept: roots.filter((_, i) => !found[i]!.swept).map((r) => r.root) };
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

/**
 * Start-up: a delivery still sending when the last process stopped (R329) never got its outcome;
 * it fails with "Interrupted by a restart". Returns how many. Only an entry's deliveries are
 * pending rows, so nothing else is touched.
 */
export function settleInterruptedDeliveries(db: Db, now: Date = new Date()): number {
  return db
    .update(notificationLog)
    .set({ ts: now.toISOString(), ok: 0, error: 'Interrupted by a restart' })
    .where(and(isNull(notificationLog.ok), isNotNull(notificationLog.notification_id)))
    .run().changes;
}

/** The most a shutdown waits for notifications still going out, and never more than the grace left (R116). */
export const NOTIFY_DRAIN_MS = 5000;

/**
 * What notifications get after `failRunning` (R223): the grace is spent by then, and the
 * `job.problem` it raised gets this much of its own.
 */
export const NOTIFY_DRAIN_FLOOR_MS = 5000;

export interface Stoppable {
  /** Stops polling for cards and picking up queued jobs. */
  stopAccepting(): void;
  runningJobs(): number;
  /** Asks running jobs to stop; true when they all ended within `ms`. Never rejects. */
  waitForFileBoundary(ms: number): Promise<boolean>;
  failRunning(message: string): Promise<void>;
  /** Gives queued notifications up to `ms` to go out; true when they all did. Never rejects. */
  drainNotifications(ms: number): Promise<boolean>;
  close(): Promise<void>;
}

/** What Quit now is: a promise that settles once, and the call that settles it (`shutdown` races the wait for the file against it). */
export function quitSignal(): { promise: Promise<void>; fire(): void } {
  let fire!: () => void;
  const promise = new Promise<void>((resolve) => {
    fire = resolve;
  });
  return { promise, fire };
}

/**
 * The one shutdown sequence: stop taking work, give running jobs `graceMs` to end, give the
 * notifications they raised what is left of it (at most 5 s), then close. Jobs that outlive the
 * grace are failed, and their notifications get 5 s of their own (R223). An orderly stop passes `NO_TIME_LIMIT`: the file in flight
 * is waited for however long it takes (D154), and only the other steps keep their short bounds; the crash passes its short grace.
 * `quitNow` ends the wait at once: the jobs are failed as interrupted, as the grace's end does.
 */
export async function shutdown(target: Stoppable, graceMs: number, quitNow?: Promise<void>): Promise<void> {
  const deadline = Date.now() + graceMs;
  target.stopAccepting();
  const forced = target.runningJobs() > 0 && !(await fileLanded(target, graceMs, quitNow));
  if (forced) await target.failRunning(INTERRUPTED);
  const drainMs = forced ? NOTIFY_DRAIN_FLOOR_MS : Math.min(NOTIFY_DRAIN_MS, Math.max(0, deadline - Date.now()));
  await trueWithin(target.drainNotifications(drainMs), drainMs);
  await target.close();
}

/** True when the running jobs ended within `graceMs` and no Quit now came first. */
function fileLanded(target: Stoppable, graceMs: number, quitNow: Promise<void> | undefined): Promise<boolean> {
  const landed = trueWithin(target.waitForFileBoundary(graceMs), graceMs);
  return quitNow === undefined ? landed : Promise.race([landed, quitNow.then(() => false)]);
}

/** What a stop request may carry: `now` is Quit now (D154), which ends the wait for the file in flight. */
export interface StopOptions {
  now?: boolean;
}

/** Starts the worker's shutdown (or, with `now`, ends the wait of the one under way); true when this request started the shutdown. */
export type StopRequest = (source: string, options?: StopOptions) => boolean;

/** What `stopRequests` hands back: the request function, and whether a shutdown is under way (a crash that comes during one exits at once). */
export interface StopGate {
  request: StopRequest;
  /** True once a shutdown began, whoever began it. */
  underWay(): boolean;
  /** Marks a shutdown as begun by something other than a request (a crash): later requests are ignored, a Quit now is heard all the same. */
  claim(): void;
}

/**
 * The one place the rules of a stop request live. The first request starts `begin(quitNow)`, where `quitNow` is the promise that settles when Quit now is asked: by that
 * first request (`{ now: true }`) or by a later one during the shutdown. Any other later request is logged and ignored. A request says true when it started the shutdown.
 * `stopOnceOf` (a worker without a process around it) and `installStopHandlers` (signals, the route) both build on it.
 */
export function stopRequests(log: (line: string) => void, begin: (quitNow: Promise<void>) => Promise<void>): StopGate {
  let started = false;
  const quit = quitSignal();
  const request: StopRequest = (source, options) => {
    const now = options?.now === true;
    if (started) {
      if (now) {
        log(`${source} received during shutdown: quitting now`);
        quit.fire();
      } else log(`${source} received during shutdown; ignored`);
      return false;
    }
    started = true;
    log(now ? `${source} received; shutting down, and quitting now` : `${source} received; shutting down`);
    if (now) quit.fire();
    begin(quit.promise).catch((e: unknown) => log(`shutdown failed: ${messageOf(e)}`));
    return true;
  };
  return {
    request,
    underWay: () => started,
    claim: () => {
      started = true;
    },
  };
}

/**
 * The stop request a worker without a process around it answers (`WorkerOptions.requestStop` left out): the first request starts
 * `begin()`, any later one is logged and ignored. True when this request started it.
 */
export function stopOnceOf(log: (line: string) => void, begin: (quitNow: Promise<void>) => Promise<void>): StopRequest {
  return stopRequests(log, begin).request;
}

/** R161: what a crash gives running jobs before they are marked interrupted. */
export const CRASH_GRACE_MS = 5000;
/** The whole crash shutdown (unmounts, rcd) is cut here, so a hung close still exits. */
const CRASH_LIMIT_MS = 15_000;

/** The process events a crash arrives on, and how the log names each. */
const CRASH_EVENTS = [
  ['unhandledRejection', 'Unhandled rejection'],
  ['uncaughtException', 'Uncaught exception'],
] as const;

type ProcessEvent = NodeJS.Signals | (typeof CRASH_EVENTS)[number][0];
type Listener = (reason?: unknown) => void;

export interface SignalSeam {
  exit?: (code: number) => void;
  on?: (event: ProcessEvent, fn: Listener) => void;
  off?: (event: ProcessEvent, fn: Listener) => void;
  log?: (line: string) => void;
  /** Error-level lines: a crash. Default `console.error`. */
  error?: (line: string) => void;
}

/** What `installStopHandlers` hands back: the way to remove its handlers, and the way a route starts the same shutdown. */
export interface StopHandlers {
  off(): void;
  /**
   * Starts the shutdown a signal starts (then exit 0, or 1 when it throws). False when one is already under way: the request is logged and ignored, except
   * `{ now: true }` (Quit now, D154): that ends the wait for the file in flight, whether it began the stop or came during one.
   */
  requestStop: StopRequest;
}

/**
 * Runs `shutdown` on the first of `signals` or of `requestStop` (the route `POST /shutdown`, Task 189), then exits 0 (1 when it
 * throws); whichever comes first, every later one is ignored. An unhandled rejection or uncaught exception (R161) is logged at error
 * level with its stack, gets the same shutdown with a 5 s grace and exits 1, so the supervisor restarts the container; any failure
 * while a shutdown runs exits 1 at once.
 */
export function installStopHandlers(
  target: Stoppable,
  graceMs = NO_TIME_LIMIT,
  signals: NodeJS.Signals[] = ['SIGTERM', 'SIGINT'],
  seam: SignalSeam = {},
): StopHandlers {
  const exit = seam.exit ?? ((code: number) => process.exit(code));
  const on = seam.on ?? ((e: ProcessEvent, fn: Listener) => process.on(e, fn));
  const off = seam.off ?? ((e: ProcessEvent, fn: Listener) => process.off(e, fn));
  const log = seam.log ?? ((line: string) => console.log(line));
  const error = seam.error ?? ((line: string) => console.error(line));
  const gate = stopRequests(log, (quitNow) =>
    shutdown(target, graceMs, quitNow).then(
      () => exit(0),
      (e: unknown) => {
        log(`shutdown failed: ${messageOf(e)}`);
        exit(1);
      },
    ),
  );
  const requestStop = gate.request;

  const onSignal = (signal: NodeJS.Signals): Listener => () => {
    requestStop(signal);
  };

  const onCrash = (what: string): Listener => (reason) => {
    if (gate.underWay()) {
      error(`${what} during shutdown; exiting 1 now: ${inspect(reason)}`);
      exit(1);
      return;
    }
    gate.claim();
    error(`${what}; shutting down, then exiting 1: ${inspect(reason)}`);
    // Not unref'd: the process lives until one of the two exits.
    const limit = setTimeout(() => exit(1), CRASH_LIMIT_MS);
    shutdown(target, CRASH_GRACE_MS)
      .catch((e: unknown) => error(`shutdown failed: ${messageOf(e)}`))
      .finally(() => {
        clearTimeout(limit);
        exit(1);
      });
  };

  const handlers: Array<readonly [ProcessEvent, Listener]> = [
    ...signals.map((signal) => [signal, onSignal(signal)] as const),
    ...CRASH_EVENTS.map(([event, what]) => [event, onCrash(what)] as const),
  ];
  for (const [event, handler] of handlers) on(event, handler);
  return {
    requestStop,
    off: () => {
      for (const [event, handler] of handlers) off(event, handler);
    },
  };
}

/** `installStopHandlers` for a caller that has no route to stop through; returns the function that removes the handlers. */
export function installSignalHandlers(
  target: Stoppable,
  graceMs = NO_TIME_LIMIT,
  signals: NodeJS.Signals[] = ['SIGTERM', 'SIGINT'],
  seam: SignalSeam = {},
): () => void {
  return installStopHandlers(target, graceMs, signals, seam).off;
}

/** Set to 1 by the supervisor (scripts/start.mjs) in the environment of a child whose standard input is a pipe it holds and never writes to (every platform but Windows, design 6.2). */
export const PARENT_WATCH_ENV = 'AIM_PARENT_WATCH';

/** What `watchParentPipe` needs of standard input. */
export type ParentPipe = Pick<NodeJS.ReadableStream, 'on' | 'resume'>;

/** What a caller of `watchParentPipe` may add: the supervisor that is gone cannot count the wait for the file in flight, so the worker bounds it itself. */
export interface ParentWatchOptions {
  /** After this long a stop that began with the end of the pipe becomes Quit now (the file in flight has this long; with none given the stop has no limit, as for a signal). */
  quitNowAfterMs?: number;
  /** Where the line goes that says the bound of that stop. */
  log?: (line: string) => void;
  /** `setTimeout`, for a test with a clock of its own; the timer never keeps the process alive. */
  setTimer?: (fn: () => void, ms: number) => { unref?: () => unknown } | undefined;
}

/**
 * The parent-death watch (design 6.2): with `AIM_PARENT_WATCH=1` the end of `input` (it closes or fails: the supervisor that held the other end of the pipe
 * is gone, however it went, even SIGKILL) is a stop request, the one a signal makes (`requestStop`, the shutdown of `installStopHandlers`). Whatever arrives on the
 * pipe is thrown away. Without the variable standard input is not even touched, for `inputOf` is not called (a worker started by hand, in a container or by a test never takes a closed standard input
 * as a stop). Returns whether the watch is on.
 */
export function watchParentPipe(env: NodeJS.ProcessEnv, inputOf: () => ParentPipe, requestStop: StopRequest, options: ParentWatchOptions = {}): boolean {
  if (env[PARENT_WATCH_ENV] !== '1') return false;
  const input = inputOf();
  let asked = false;
  // A pipe that ends says so more than once (end, close, and an error before them): the stop is requested once.
  const ended = () => {
    if (asked) return;
    asked = true;
    requestStop('stdin end (the supervisor is gone)');
    const { quitNowAfterMs, log, setTimer = setTimeout } = options;
    if (quitNowAfterMs === undefined) return;
    // Nobody counts for this worker any more and no person can press Quit now: the file in flight has `quitNowAfterMs`, then the stop is the Quit now one, whoever began it.
    log?.(`the supervisor is gone: the file in flight gets ${quitNowAfterMs / 1000} s, then Quit now`);
    setTimer(() => requestStop(`the supervisor has been gone for ${quitNowAfterMs / 1000} s`, { now: true }), quitNowAfterMs)?.unref?.();
  };
  input.on('end', ended);
  input.on('close', ended);
  input.on('error', ended);
  input.resume();
  return true;
}
