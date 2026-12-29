import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { hostname } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { jobs, migrateDb, openDb, schemaVersion } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { JobStatus, StateSnapshot } from '@aim/core/events';
import { IGNORED_PUBLIC_URL_WARNING, parsePublicUrl, publicBase } from '@aim/core/notifications';
import { isDesktop } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import type { SourceRunner } from '@aim/core/plugins';
import { resolveSettings } from '@aim/core/rules';
import type { AppSettings } from '@aim/core/settings';
import { buildApi } from './api.ts';
import { Bus } from './bus.ts';
import { acquireInstanceLock, namedPipeProof, prepareConfigDir } from './config-dir.ts';
import { jobLogger } from './context.ts';
import { makeCommands } from './commands.ts';
import { endExiftool } from './dates.ts';
import { DEVICE_REMOVED, DeviceManager } from './devices.ts';
import { storedDropStates } from './drop-state.ts';
import { messageOf } from './errors.ts';
import { partSweepTargets } from './exporters/sweep-roots.ts';
import { setRcdProvider } from './exporters/rclone.ts';
import { HealthMonitor } from './health.ts';
import { runImport } from './importer.ts';
import type { ImportDeps } from './importer.ts';
import { NOTHING_NEW_MESSAGE, NO_FILES_MESSAGE } from './importer/empty.ts';
import { keepersOf } from './importer/landing.ts';
import { workDirOf } from './work-dir.ts';
import { JobQueue, jobEvent } from './jobs.ts';
import type { QueuedJob } from './jobs.ts';
import {
  INTERRUPTED,
  cleanWorkDirs,
  clearDirtyShutdown,
  detectWorkDirCase,
  hasDirtyShutdown,
  markDirtyShutdown,
  sweepAliasFolders,
  failUnfinished,
  markInterruptedJobs,
  pruneJobLog,
  settleInterruptedDeliveries,
  shutdown,
  stopOnceOf,
  sweepPartRoots,
} from './lifecycle.ts';
import type { StopRequest, Stoppable } from './lifecycle.ts';
import { FINISHING_QUIET_MS, FlightBoard, finishingReporter, quietFor } from './finishing.ts';
import type { FinishingReport } from './finishing.ts';
import { NO_TIME_LIMIT, trueWithin } from './timing.ts';
import { countUnread } from './notifiers/inbox.ts';
import { NotifyQueue } from './notifiers/queue.ts';
import { pruneNotifications } from './notifiers/retention.ts';
import { builtinRegistry, linkPluginModules, loadDropIns, reportLoadErrors } from './plugins/load.ts';
import type { PluginRegistry } from './plugins/registry.ts';
import { SharedRcd, rcloneFlags } from './rclone/shared.ts';
import { withHelperTool } from './helper-tool.ts';
import { SettingsStore } from './settings-store.ts';
import type { DropSource } from './sources/drop.ts';
import { entryOf } from './sources/entries.ts';
import type { SourceEntry, SourceList } from './sources/entries.ts';
import { MOUNT_ROOT, gphoto2Installed } from './sources/index.ts';
import { SourceSet } from './sources/instances.ts';
import { dbGuids } from './sources/ptpip-guids.ts';
import { UploadSource } from './sources/upload.ts';
import { ownRootsOf } from './sources/volume-own-roots.ts';
import { volumesTypeFor } from './sources/volumes.ts';
import { wpdTypeFor } from './sources/wpd.ts';
import { run, setKillNote } from './sys.ts';
import type { ToolFetch, ToolLookup } from './tool-needs.ts';
import { resolveTool } from './tools.ts';
import { moveOldThumbs, thumbTempDir, thumbsForJob } from './thumbs.ts';
import { ensureWorkerToken } from './token.ts';
import { UploadRegistry } from './uploads/registry.ts';
import { appDirOf, helperPathOf, startDeviceHelper, startOwnHelper } from './win-helper.ts';
import type { HelperChild } from './win-helper.ts';

export interface WorkerOptions {
  configDir: string;
  /** Default 8001; 0 picks a free port. */
  port?: number;
  /** Default 127.0.0.1. */
  host?: string;
  env?: NodeJS.ProcessEnv;
  /** Gap between SSE `ping` data events. Default 15000. */
  pingMs?: number;
  /** Gap between health checks. Default 60000. */
  healthIntervalMs?: number;
  /** What the worker knows about `corepack pnpm tools:fetch` (its architecture; whether it runs from a checkout that has the command), established once by `main.ts`. Default none: no tool row says to fetch. */
  toolFetch?: ToolFetch;
  /** The health monitor's clock, for its hourly alert gaps and the daily job log prune; default the system clock. Tests run it ahead. */
  healthNow?: () => Date;
  /** Worker log lines; tests pass a no-op. Default: console logging. */
  log?: (line: string) => void;
  /**
   * Card sources, replacing what the settings and the environment name (tests pass their own).
   * Default: the enabled instances of the settings' `sources`; fake cards under AIM_FAKE_DEVICES
   * instead of them, and a camera beside them with AIM_PTP=1. The drop folder (while AIM_DROP_DIR is
   * set) and the upload source are always added after them.
   */
  sources?: SourceList;
  /** The drop walker's clock, for its settle and rescan times; default `performance.now()` (monotonic). Tests run it ahead. */
  dropNow?: () => number;
  /**
   * The rclone rc API's loopback `host:port`. Default (production): 127.0.0.1:5572 at every start, and when that port is taken one
   * free loopback port, once (the worker's log line `rclone rcd answered on <addr>` says which). A function is asked each time the rcd
   * starts, and once more when that start finds the port taken: the test harness passes one over a free-port pick.
   */
  rcloneAddr?: string | (() => string | Promise<string>);
  /** The drizzle migrations; default: the bundle's copy beside the entry file, else core's own. */
  migrationsFolder?: string;
  /**
   * The platform the config folder is prepared for (a private access list on `win32`), the built-in source types registered
   * (`block` and `ptp` on `linux` only) and the defaults a NEW install's settings are seeded with (the sources, "Unmount when
   * done"); `main.ts` passes the real one. Default `linux`, so a test never runs `icacls` on a temp folder unless it asks to. Left out, the
   * parts that read real paths and programs (the commands' folder picker, the health monitor, the tools report) use THIS machine's platform
   * instead: a worker is never built for one platform and run on another, and a test with real temp folders needs their own rules.
   */
  platform?: Platform;
  /** The runner for `icacls`; default the system runner. Tests pass a recorder. */
  run?: SourceRunner;
  /**
   * Where aim-helper.exe is, for a `win32` worker. Default: `AIM_HELPER_PATH` when set, else `helper/aim-helper.exe` in the
   * folder that holds `worker/` (`appDirOf`); a worker run from source has none, so it starts without the helper.
   */
  helperPath?: string;
  /** Starts the helper process; default the real exe. Tests pass a stand-in. */
  helperSpawn?: (file: string) => HelperChild;
  /** Starts the second, job-less helper of the card readers; default `helperSpawn`, then the real exe. */
  deviceHelperSpawn?: (file: string) => HelperChild;
  /**
   * What `POST /shutdown` calls once its answer is sent (`main.ts` passes the signal handlers' stopper, so the route, SIGTERM, SIGINT and
   * SIGBREAK share one "already stopping" state and the process exits when the shutdown is done). False means one was under way. Default:
   * the first call runs the orderly shutdown (no limit on the file in flight) and later ones are ignored unless they are Quit now; the process is left running.
   */
  requestStop?: StopRequest;
  /**
   * Told what the stop is waiting for while it waits for the file in flight, at once and then every second: the file, its bytes, how many files. `main.ts` sends it
   * to the supervisor, which counts its kill bounds from the last one; a worker started with no supervisor leaves it out.
   */
  reportFinishing?: (report: FinishingReport) => void;
  /** How long an orderly stop (no time limit) waits with no file in flight before the worker fails the jobs itself (30 s; a test shortens it). */
  finishingQuietMs?: number;
}

/**
 * `<dir>/migrations` when it exists. The production bundle (dist/main.mjs) has its copy of core's
 * migrations there; in dev the entry is src/app.ts, with none beside it, and core's default applies.
 */
export function migrationsBeside(dir: string): string | undefined {
  const folder = path.join(dir, 'migrations');
  return existsSync(folder) ? folder : undefined;
}

/**
 * Whether the folder of the worker's own code has gone (or is broken): an AppImage closed under the worker takes its mount, and with it
 * every file of AIM, away before the worker stops. A source poll that fails then is logged, not raised.
 */
export function programFilesGone(dir: string): boolean {
  return !existsSync(dir);
}

export interface WorkerHandle extends Stoppable {
  port: number;
  token: string;
  db: Db;
  bus: Bus;
  devices: DeviceManager;
  settings: SettingsStore;
  plugins: PluginRegistry;
  /** The source instances the device manager polls, built from the settings and the environment. */
  sources: SourceSet;
  queue: JobQueue;
  /** The browser uploads in progress, which the upload source lists as cards. */
  uploads: UploadRegistry;
  /** The drop folder's source while AIM_DROP_DIR is set; `walkNow()` walks it at once. */
  drop?: DropSource;
  /** Notification delivery; `drain()` waits for every queued message. */
  notify: NotifyQueue;
  /** The whole shutdown: running jobs get `graceMs` (default 30 s; `NO_TIME_LIMIT` for the orderly stop of the process) to end, then everything closes. */
  stop(graceMs?: number): Promise<void>;
}

const DEFAULT_GRACE_MS = 30_000;

/** What the card's row says of a finished job: a job that found nothing was removed at its finish, so the row says it was checked, in place of a job's message. */
function messageOfFinished(db: Db, job: QueuedJob): string | undefined {
  if (job.removed !== true) return db.select({ message: jobs.message }).from(jobs).where(eq(jobs.id, job.id)).get()?.message ?? undefined;
  return job.noFiles === true ? NO_FILES_MESSAGE : NOTHING_NEW_MESSAGE;
}

/**
 * Reports a finished job to its card, with the job it retries, unless the card has moved
 * on: a late callback after a re-plug must not mark the new card done.
 */
async function reportToDevice(db: Db, devices: DeviceManager, job: QueuedJob, status: JobStatus): Promise<void> {
  if (devices.get(job.volumeId)?.jobId !== job.id) return;
  await devices.jobFinished(job.volumeId, status, messageOfFinished(db, job), { retryOf: job.retryOf, removed: job.removed, stopped: job.stopped });
}

/** Auto-import never starts while no exporter is enabled. */
function isPaused(s: AppSettings): boolean {
  return !s.exporters.some((e) => e.enabled);
}

/** Calls `changed` after each settings change that flips `paused`; returns the unsubscribe. */
function onPausedChange(settings: SettingsStore, changed: () => void): () => void {
  let paused = isPaused(settings.get());
  return settings.onChange((s) => {
    if (isPaused(s) === paused) return;
    paused = !paused;
    changed();
  });
}

/**
 * Stops every running job with the reason `interrupted`, softly: no new file starts and each ends at its next file boundary, but the files already being sent
 * land and are recorded. `failRunning` (Quit now, or a stop that ran out of time) is what makes it hard.
 */
async function interruptRunning(queue: JobQueue): Promise<void> {
  await Promise.all(queue.running().map((v) => queue.cancel(v.id, INTERRUPTED, { soft: true }).catch(() => undefined)));
}

/**
 * True when nothing is running within `ms`. With `NO_TIME_LIMIT` the wait is for the file in flight, however long it takes, but not for a job with none: once
 * `filesInFlight()` has been 0 for `quietMs` in a row the wait ends as "not landed" and the shutdown fails the jobs, as it did before it waited for the file. The timers never outlive the wait.
 */
async function drainedWithin(queue: JobQueue, ms: number, filesInFlight: () => number, quietMs: number): Promise<boolean> {
  if (!Number.isFinite(ms)) {
    const watch = quietFor(filesInFlight, quietMs);
    try {
      return await Promise.race([queue.drain().then(() => true), watch.quiet]);
    } finally {
      watch.stop();
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([queue.drain().then(() => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The shutdown's notification drain: from now on a failed send is final, and the queue gets
 * `ms` to empty; what is still queued or in delivery then is dropped, and the log says how much.
 */
async function drainNotifications(notify: NotifyQueue, ms: number, log: (line: string) => void): Promise<boolean> {
  notify.shuttingDown();
  const drained = await trueWithin(notify.drain().then(() => true), ms);
  if (!drained) {
    const left = notify.pending();
    log(`${left} ${left === 1 ? 'notification' : 'notifications'} dropped at shutdown`);
  }
  return drained;
}

/**
 * Start-up recovery: a crash leaves running jobs, their `.part` copies in the folder roots of
 * `app`, work dirs and mounts behind, and old log lines pile up. Returns the ids of the jobs it
 * marked interrupted.
 */
async function recover(
  db: Db,
  configDir: string,
  sources: SourceEntry[],
  app: AppSettings,
  log: (line: string) => void,
  report: (message: string) => void,
): Promise<number[]> {
  const interrupted = markInterruptedJobs(db);
  if (interrupted.length > 0) log(`${interrupted.length} interrupted jobs marked failed`);
  // Only a job that was running can have had a copy in flight: one found running now, or one a forced shutdown or a crash
  // already marked failed before this start, which left the dirty marker. The marker is cleared once the sweep has run.
  if (interrupted.length > 0 || hasDirtyShutdown(configDir)) {
    const { unswept } = await sweepPartRoots(partSweepTargets(app.exporters), log);
    if (unswept.length === 0) clearDirtyShutdown(configDir);
    else {
      // A share that is not mounted yet (or cannot be walked) may hold leftovers: the next start looks again.
      markDirtyShutdown(configDir);
      log(`${unswept.length} ${unswept.length === 1 ? 'folder' : 'folders'} could not be swept for partial copies; the next start tries again`);
    }
  }
  await cleanWorkDirs(configDir);
  // A render a killed worker left half-moved: the store holds none of it, so it is of no use to anyone.
  await rm(thumbTempDir(configDir), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await detectWorkDirCase(configDir, log);
  const aliases = await sweepAliasFolders(configDir, log);
  if (aliases > 0) log(`${aliases} stale exiftool alias folders removed`);
  const pruned = pruneJobLog(db);
  if (pruned > 0) log(`${pruned} job log lines older than 90 days pruned`);
  // Settled first: the notifications dispatched after this start with deliveries of their own.
  const unfinished = settleInterruptedDeliveries(db);
  if (unfinished > 0) log(`${unfinished} unfinished notification deliveries marked failed`);
  const forgotten = pruneNotifications(db);
  if (forgotten > 0) log(`${forgotten} notifications older than 90 days or past the newest 1000 pruned`);
  // What a source that mounts left mounted by a process that died.
  // A plugin's cleanup that fails is one system.error; it never stops the worker or the other sources.
  await Promise.all(sources.filter((e) => e.capabilities.mounts).map((e) => cleanUp(e, log, report)));
  return interrupted;
}

/** Runs a source's start-up `cleanup`; a throw or rejection is logged and reported, never rethrown. */
async function cleanUp(entry: SourceEntry, log: (line: string) => void, report: (message: string) => void): Promise<void> {
  try {
    await entry.source.cleanup?.(log);
  } catch (e) {
    const problem = `Source "${entry.name}" (${entry.source.kind}): cleanup failed: ${messageOf(e)}`;
    log(problem);
    report(problem);
  }
}

/** One `job.problem` for each job start-up recovery marked interrupted. */
function reportInterrupted(db: Db, ids: readonly number[], notify: NotifyQueue): void {
  const now = new Date();
  for (const id of ids) {
    const row = db.select({ volumeId: jobs.volume_id }).from(jobs).where(eq(jobs.id, id)).get();
    // Every job has its card's volume; without one the event still goes out, with no volume.
    notify.dispatch(jobEvent(db, { id, volumeId: row?.volumeId ?? '' }, 'job.problem', now, INTERRUPTED));
  }
}

/**
 * One `system.error` for the start when the stored settings needed repairs: a dropped exporter instance means jobs run
 * without a destination the owner configured, so it is said once here as well as shown in `/state` `health` until it is fixed.
 */
function reportSettingsRepairs(repairs: readonly string[], notify: NotifyQueue): void {
  const [first, ...rest] = repairs;
  if (first === undefined) return;
  const more = rest.length === 0 ? '' : ` (and ${rest.length} more)`;
  notify.dispatch({
    name: 'system.error',
    at: new Date().toISOString(),
    message: `Settings were repaired when AIM started: ${first}${more}. Add anything dropped again in Settings; a save clears this warning.`,
  });
}

/** An environment variable in either letter case (`HTTP_PROXY`, `http_proxy`); "set" means not empty. */
function envEither(env: NodeJS.ProcessEnv, name: string): string {
  return [env[name], env[name.toLowerCase()]].find((v) => v !== undefined && v.trim() !== '')?.trim() ?? '';
}

/**
 * The start-up warnings about the proxy variables, each one line. Node's `fetch` follows `HTTP_PROXY`/`HTTPS_PROXY` only under
 * `NODE_USE_ENV_PROXY=1` (which stays the operator's to set: the image does not), and then sends loopback calls to the proxy too
 * unless `NO_PROXY` exempts them. So: a proxy variable set without the switch means AIM's own requests ignore the proxy; the
 * switch on without `127.0.0.1` or `localhost` in `NO_PROXY` (a `*` exempts every address) sends AIM's loopback calls to the proxy.
 */
export function proxyWarnings(env: NodeJS.ProcessEnv): string[] {
  const proxied = envEither(env, 'HTTP_PROXY') !== '' || envEither(env, 'HTTPS_PROXY') !== '';
  if (env.NODE_USE_ENV_PROXY !== '1') {
    return proxied
      ? ["proxy variables are set but NODE_USE_ENV_PROXY is not 1: AIM's own requests ignore the proxy (docs/deploy.md, Behind a proxy for AIM's own requests)"]
      : [];
  }
  const exempt = envEither(env, 'NO_PROXY')
    .split(',')
    .map((entry) => entry.trim().toLowerCase());
  return exempt.some((entry) => entry === '127.0.0.1' || entry === 'localhost' || entry === '*')
    ? []
    : ["NODE_USE_ENV_PROXY=1 without 127.0.0.1,localhost in NO_PROXY: AIM's loopback calls would go to the proxy"];
}

/** Opens the database, starts device polling and the loopback API. */
export async function createWorker(opts: WorkerOptions): Promise<WorkerHandle> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((line: string) => console.log(line));
  const version = env.APP_VERSION || 'dev';
  // What the worker is BUILT for: the config folder's access list, the registered source types, the seed and the lock's proof. Linux when a test leaves it
  // out, so it never runs icacls on a temp folder. What reads real paths and programs (the commands, the health monitor, the tools report) is handed
  // `opts.platform` as it came and falls back to this machine's, so a test on Windows with real temp folders compares them as Windows does: the two
  // defaults differ on purpose (see `WorkerOptions.platform`), and `main.ts` always gives the one real platform.
  const platform = opts.platform ?? 'linux';

  // Problems found before the notifications exist: they go out as system errors once those start.
  const earlyProblems: string[] = [];
  // Where a problem goes: the early list until the notifications exist, then them (set below).
  let reportProblem = (message: string): void => {
    earlyProblems.push(message);
  };
  await prepareConfigDir(opts.configDir, platform, {
    run: opts.run ?? run,
    log,
    report: (message) => reportProblem(message),
    env,
  });
  // One AIM per config folder, taken before the database is opened and before recovery empties the work folder.
  // On Windows the holder also answers on a named pipe, so the next start can tell a holder that ended from a pid some other program took (a shutdown with Fast Startup).
  const releaseLock = await acquireInstanceLock(opts.configDir, { log, ...(platform === 'win32' ? { proof: namedPipeProof } : {}) });
  // On Windows the worker joins the helper's kill-on-close job before it opens the database or starts any tool, so a hard end of
  // the worker (a crash, a killed process) ends everything it started. Without the helper it goes on, with one system.error.
  const helperFile = opts.helperPath ?? helperPathOf(appDirOf(import.meta.dirname), env);
  const helper =
    platform === 'win32'
      ? await startOwnHelper({
          file: helperFile,
          spawn: opts.helperSpawn,
          log,
          report: (message) => reportProblem(message),
        })
      : undefined;
  // The card readers' commands run in a SECOND instance of the same exe that holds no job and is restarted once a minute, so a
  // crash in device code ends nothing but the card readers. It starts after the job helper, only when that one is running (a missing or
  // broken exe is already reported), and stops before it.
  const deviceHelper =
    helper === undefined
      ? undefined
      : await startDeviceHelper({
          file: helperFile,
          spawn: opts.deviceHelperSpawn ?? opts.helperSpawn,
          log,
          report: (message) => reportProblem(message),
        });
  // Where a tool is, for the tools report and the save-time warnings: the helper (Windows only) is found by its own path.
  const toolLookup: ToolLookup = platform === 'win32' ? withHelperTool(resolveTool, helperFile) : resolveTool;
  let db: Db;
  try {
    db = openDb(path.join(opts.configDir, 'aim.db'));
  } catch (e) {
    await releaseLock();
    await deviceHelper?.stop();
    await helper?.stop();
    throw e;
  }

  // Each part pushes its undo as it starts; stop() runs them newest first, so a start-up that fails part way
  // still releases what it got, above all the DB file, and the lock after them. The helper goes after the lock, last of
  // all: its job releases the worker only when the daemon, the tools, the database and the lock are done.
  // How a tool was ended (what was left running) reaches the worker's log whoever ended it, as well as its caller's job log.
  setKillNote((line) => log(line));
  const undo: Array<() => unknown> = [() => setKillNote(null), () => helper?.stop(), () => deviceHelper?.stop(), releaseLock, () => db.sqlite.close(), () => endExiftool()];
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      let failure: unknown;
      for (const step of undo.toReversed()) {
        try {
          await step();
        } catch (e) {
          failure ??= e;
        }
      }
      if (failure !== undefined) throw failure;
    })();
    return closing;
  };

  try {
    migrateDb(db, { migrationsFolder: opts.migrationsFolder ?? migrationsBeside(import.meta.dirname) });
    const settings = new SettingsStore(db, env, { log: opts.log, platform });
    settings.load();
    // The browser uploads in progress, in memory only; the upload source lists each as a card.
    const uploads = new UploadRegistry({
      // The importer's own work dir for the job: the files arrive where its other phases read them.
      workDirOf: (id) => workDirOf(opts.configDir, id),
      resumeWindowMs: () => settings.get().general.upload_resume_window_s * 1000,
      updateView: (id, patch) => queue.updateView(id, patch),
      jobView: (id) => queue.view(id),
      log,
      // Stored in job_log as well as sent on the bus: the job page and its download read the table.
      jobLog: (id, level, line) => jobLogger(db, bus, id)(level, line),
    });
    // The create command attaches each upload's card with this same source, the one polled.
    const uploadSource = new UploadSource(uploads);
    // The source types come first: the instances in the settings are built from them, drop-ins included.
    const plugins = builtinRegistry({
      platform,
      // The desktop is decided here, once: a Linux desktop gets the `volumes` card reader and no `block`.
      desktop: isDesktop(env),
      // The card reader of a platform that has a lister (Windows: the device helper lists the volumes; a Linux desktop: `lsblk` through the worker's
      // runner): the folders AIM uses keep their drives out.
      volumes: (platform) =>
        volumesTypeFor(platform, {
          helper: () => deviceHelper,
          log,
          run: opts.run ?? run,
          ownRoots: () => ownRootsOf({ configDir: opts.configDir, env, platform, settings: () => settings.get() }),
          systemDrive: env.SystemDrive || 'C:',
        }),
      // The USB camera of Windows: registered on every win32 worker, as the card reader is.
      wpd: (platform) => wpdTypeFor(platform, { helper: () => deviceHelper, log, tz: env.TZ }),
      mountRoot: MOUNT_ROOT,
      allowLoop: env.AIM_ALLOW_LOOP === '1',
      // AIM_PTP=1 forces cameras on; otherwise they are polled while gphoto2 is installed.
      ptpAvailable: env.AIM_PTP === '1' ? undefined : gphoto2Installed(),
      drop: { settings: () => settings.get(), storedState: storedDropStates(db, log), now: opts.dropNow },
      // The network camera keeps the GUID it presents to a camera with the camera's card.
      ptpip: { guids: dbGuids(db), platform, tz: env.TZ },
    });
    const pluginsDir = path.join(opts.configDir, 'plugins');
    // The worker's own node_modules: /app/worker/node_modules beside dist/ in the image,
    // apps/worker/node_modules beside src/ in dev.
    const workerModules = path.join(import.meta.dirname, '..', 'node_modules');
    await linkPluginModules(pluginsDir, workerModules, opts.log ?? ((line) => console.warn(line)));
    await loadDropIns(pluginsDir, plugins);
    // An instance that cannot be built is reported through the notifications, which start after recovery.
    const reportSourceProblem = (message: string): void => reportProblem(message);
    const sourceSet = new SourceSet({
      registry: plugins,
      settings: () => settings.get(),
      env,
      run,
      log,
      report: (message) => reportSourceProblem(message),
      fixed: opts.sources,
      after: [entryOf(uploadSource, { name: 'Upload' })],
    });
    const interrupted = await recover(db, opts.configDir, sourceSet.entries(), settings.get(), log, (message) => reportSourceProblem(message));
    const token = await ensureWorkerToken(opts.configDir, { log: opts.log });
    // One rcd for every rclone instance, started on first use; the shutdown stops it, so no
    // orphan is left holding the rc port.
    const rcd = new SharedRcd({
      configPath: path.join(opts.configDir, 'rclone', 'rclone.conf'),
      addr: opts.rcloneAddr,
      env,
      flags: () => rcloneFlags(settings.enabledExporters()),
      log,
    });
    const removeRcd = setRcdProvider(() => rcd);
    undo.push(async () => {
      removeRcd();
      await rcd.stop();
    });
    const bus = new Bus();
    const notify = new NotifyQueue({
      db,
      bus,
      registry: plugins,
      settings: () => settings.get(),
      publicUrl: publicBase(env.AIM_PUBLIC_URL),
      log,
    });
    reportLoadErrors(plugins, (ev) => notify.dispatch(ev));
    reportSettingsRepairs(settings.repairs(), notify);
    reportProblem = (message) => notify.dispatch({ name: 'system.error', at: new Date().toISOString(), message });
    for (const message of earlyProblems) reportProblem(message);
    reportInterrupted(db, interrupted, notify);
    // Settings saved before a drop folder was set never met the save-time check: the source set
    // left such a drop folder out and reported it (sources/instances.ts).
    const dropDir = env.AIM_DROP_DIR || undefined;
    // A changed health or paused reaches open streams as a fresh state frame; the stream itself
    // sends one only when it opens.
    const pushState = (): void => bus.emit({ type: 'state', state: state() });
    const health = new HealthMonitor({
      registry: plugins,
      settings: () => settings.get(),
      notify,
      version,
      schema: schemaVersion(db),
      env,
      intervalMs: opts.healthIntervalMs,
      now: opts.healthNow,
      platform: opts.platform,
      toolFetch: opts.toolFetch,
      resolveTool: toolLookup,
      log,
      repairs: () => settings.repairs(),
      // The job log's 90 days are kept daily as well as at start-up.
      daily: () => {
        try {
          const pruned = pruneJobLog(db, undefined, opts.healthNow?.());
          if (pruned > 0) log(`${pruned} job log lines older than 90 days pruned`);
        } catch (e) {
          log(`job log prune failed: ${messageOf(e)}`);
        }
      },
      onChange: pushState,
    });
    const devices = new DeviceManager({
      // Asked at every poll, so an instance saved in Settings is polled from the next one.
      sources: () => sourceSet.entries(),
      db,
      bus,
      settings: () => settings.get(),
      enqueue: (volumeId, trigger, o) => queue.enqueue(volumeId, trigger, o),
      // The spec fails a job whose card is pulled; a queued one never starts.
      onDeviceRemoved: (jobId) => {
        queue.cancel(jobId, DEVICE_REMOVED).catch((e: unknown) => {
          log(`cancel of job ${jobId} after removal failed: ${messageOf(e)}`);
        });
      },
      // A drop folder's auto job the queue held while the folder settled may start now.
      onSettled: () => queue.wake(),
      notify: (ev) => notify.dispatch(ev),
      // The folder of the worker's own code lies inside an AppImage's mount (`<app>/worker/dist` in a build, `apps/worker/src` from source): it is gone, or broken, once that is closed under the worker.
      ownFilesGone: () => programFilesGone(import.meta.dirname),
      log: opts.log && ((_level, line) => opts.log?.(line)),
      // The after-import step proves a drop file against the card's enabled exporters that keep bytes, by the settings of the moment.
      keepers: (rules) => keepersOf(resolveSettings(settings.get(), rules).exporters, plugins),
      // While a settings repair has dropped a destination the step takes nothing: a file would be proven against the others only.
      droppedDestinations: () => settings.droppedDestinations(),
      jobSignal: (jobId) => queue.signalOf(jobId),
      // The words of a failed eject depend on the system.
      platform: opts.platform,
    });
    const queue: JobQueue = new JobQueue({
      db,
      bus,
      maxConcurrent: () => settings.get().general.max_concurrent_jobs,
      run: (job, token) => runImport(importDeps, job, token),
      // An auto job of a drop folder that is settling again stays queued, holding no slot.
      held: (job) => devices.holdsJob(job.volumeId, job.id),
      onFinished: async (job, status) => {
        try {
          await reportToDevice(db, devices, job, status);
        } finally {
          // An upload ends with its job: a later chunk finds nothing (404).
          uploads.drop(job.id);
        }
      },
      notify: (ev) => notify.dispatch(ev),
      log,
    });
    // The file each running job is finishing, for the reports of a stop that waits for it; a worker with nobody to tell sends none.
    const flights = new FlightBoard();
    const { reportFinishing } = opts;
    const finishing =
      reportFinishing === undefined ? { start: () => undefined, stop: () => undefined } : finishingReporter(() => flights.report(), reportFinishing);
    const importDeps: ImportDeps = {
      flights,
      db,
      bus,
      devices,
      settings,
      plugins,
      queue,
      configDir: opts.configDir,
      tz: env.TZ,
      host: hostname(),
      appVersion: version,
      makeThumbs: (jobId, files, thumbs) =>
        thumbsForJob({ db, bus, configDir: opts.configDir, size: thumbs.size, signal: thumbs.signal, onDone: thumbs.onDone }, jobId, files),
      notify: (ev) => notify.dispatch(ev),
      log,
    };
    log(`aim v${version} starting`);
    // Right after the start line, so it stays the first of the worker's own lines; one line each, once per start.
    for (const line of proxyWarnings(env)) log(line);
    // Never echoes the value: it may carry a password (user:pw@host). The notifications treat it as unset.
    if (env.AIM_PUBLIC_URL && !parsePublicUrl(env.AIM_PUBLIC_URL)) log(IGNORED_PUBLIC_URL_WARNING);
    // The thumbnails an earlier version made per job move into the store in the background: jobs and the web carry on, the web
    // finding a thumbnail where its row says. The stop ends the move at the end of its batch and waits for it, so it never races the
    // database closing under it; the next start goes on where it left off.
    const stopMoving = new AbortController();
    const movingThumbs = moveOldThumbs(db, opts.configDir, settings.get().general.thumb_size, log, stopMoving.signal).catch((e: unknown) =>
      log(`moving the old thumbnails failed: ${messageOf(e)}`),
    );
    undo.push(() => {
      stopMoving.abort();
      return movingThumbs;
    });
    // The sources' own walkers first, so the drop folders are on their way when the first poll asks for them.
    sourceSet.start();
    undo.push(() => sourceSet.stop());
    devices.start(settings.get().general.poll_interval_s * 1000);
    // One poll now, so a card that is already plugged in shows up without waiting an interval.
    devices.tick().catch((e: unknown) => {
      log(`device tick failed: ${e instanceof Error ? e.message : String(e)}`);
    });
    undo.push(
      // Bounded: `stop()` waits for the first poll and every admission with it, so the first tick is not awaited on its own.
      () => devices.stop(),
      settings.onChange((s) => {
        devices.start(s.general.poll_interval_s * 1000);
        rcd.refresh();
        // A card left waiting by the old settings (no exporter yet, say) gets the new answer.
        devices.reevaluate().catch((e: unknown) => log(`re-evaluating cards failed: ${messageOf(e)}`));
        // An added or changed exporter shows in /state.health now, not at the next interval.
        health.check().catch((e: unknown) => log(`health check failed: ${messageOf(e)}`));
      }),
    );

    const state = (): StateSnapshot => ({
      devices: devices.list(),
      jobs: queue.running(),
      queue: queue.queued(),
      paused: isPaused(settings.get()),
      health: health.view(),
      unread_notifications: countUnread(db),
    });
    health.start();
    undo.push(() => health.stop(), onPausedChange(settings, pushState));

    const configDir = opts.configDir;
    const stopOnce = stopOnceOf(log, (quitNow) => shutdown(handle, NO_TIME_LIMIT, quitNow));
    const api = buildApi({
      token,
      version,
      db,
      bus,
      state,
      settings,
      plugins: () => plugins.describe(),
      pluginErrors: () => plugins.errors,
      validateInstanceConfig: (kind, typeId, config, settings, context) =>
        plugins.validateInstanceConfig(kind, typeId, config, settings, context),
      toolLookup,
      platform: opts.platform,
      env,
      commands: makeCommands({
        db,
        devices,
        queue,
        settings,
        plugins,
        bus,
        configDir,
        env,
        platform: opts.platform,
        tz: env.TZ,
        rcd: () => rcd,
        uploads,
        uploadSource,
      }),
      testHooks: { db, devices, queue, settings, configDir, env, drop: sourceSet.drop },
      dropDir,
      log,
      pingMs: opts.pingMs ?? 15000,
      requestStop: opts.requestStop ?? stopOnce,
    });
    undo.push(() => api.close());
    await api.listen({ port: opts.port ?? 8001, host: opts.host ?? '127.0.0.1' });
    const { port } = api.server.address() as AddressInfo;

    const handle: WorkerHandle = {
      port,
      token,
      db,
      bus,
      devices,
      settings,
      plugins,
      sources: sourceSet,
      queue,
      uploads,
      drop: sourceSet.drop,
      notify,
      stopAccepting: () => {
        devices.stop().catch((e: unknown) => log(`device poll ended with an error: ${messageOf(e)}`));
        queue.stopAccepting();
      },
      runningJobs: () => queue.running().length,
      waitForFileBoundary: async (ms) => {
        try {
          await interruptRunning(queue);
          // While the file lands the worker says so: the supervisor counts its bounds from the last of these, so a worker that is alive and finishing is never ended.
          finishing.start();
          return await drainedWithin(queue, ms, () => flights.report().files, opts.finishingQuietMs ?? FINISHING_QUIET_MS);
        } catch {
          return false;
        } finally {
          finishing.stop();
        }
      },
      failRunning: (message) => {
        finishing.stop();
        // What is still in flight ends now: the stop was soft until here, and the process is about to go.
        queue.hardStop(message);
        const now = new Date();
        const views = queue.running();
        // Those jobs may have copies in flight that will never be unlinked: the next start sweeps for them. Marked first, so a
        // kill between the two steps cannot lose it.
        if (views.length > 0) markDirtyShutdown(configDir);
        const ids = failUnfinished(db, message, now, views.map((v) => v.id));
        // These runs may still end late: the queue forgets them, so failRunning's frame is their
        // one terminal event and its job.problem their one notification.
        queue.abandon(ids);
        for (const view of views.filter((v) => ids.includes(v.id))) {
          bus.emit({ type: 'job', job: { ...view, status: 'failed' } });
          notify.dispatch(jobEvent(db, { id: view.id, volumeId: view.volume_id }, 'job.problem', now, message));
        }
        return Promise.resolve();
      },
      drainNotifications: (ms) => drainNotifications(notify, ms, log),
      close,
      stop: (graceMs = DEFAULT_GRACE_MS) => shutdown(handle, graceMs),
    };
    return handle;
  } catch (e) {
    await close().catch(() => {}); // report the start-up error, not a clean-up one
    throw e;
  }
}
