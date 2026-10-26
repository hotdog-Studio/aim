import { mkdir } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { jobs, migrateDb, openDb, schemaVersion } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { JobStatus, StateSnapshot } from '@aim/core/events';
import type { Source } from '@aim/core/plugins';
import { buildApi } from './api.ts';
import { Bus } from './bus.ts';
import { endExiftool } from './dates.ts';
import { DeviceManager } from './devices.ts';
import { messageOf } from './errors.ts';
import { runImport } from './importer.ts';
import type { ImportDeps } from './importer.ts';
import { JobQueue } from './jobs.ts';
import type { QueuedJob } from './jobs.ts';
import { builtinRegistry, loadDropIns } from './plugins/load.ts';
import type { PluginRegistry } from './plugins/registry.ts';
import { SettingsStore } from './settings-store.ts';
import { BlockSource } from './sources/block.ts';
import { FakeSource } from './sources/fake.ts';
import { run } from './sys.ts';
import { ensureWorkerToken } from './token.ts';

export interface WorkerOptions {
  configDir: string;
  /** Default 8001; 0 picks a free port. */
  port?: number;
  /** Default 127.0.0.1. */
  host?: string;
  env?: NodeJS.ProcessEnv;
  /** Gap between SSE `: ping` comments. Default 15000. */
  pingMs?: number;
  /** Worker log lines; tests pass a no-op. Default: console logging. */
  log?: (line: string) => void;
  /** Card sources; default: fake cards under AIM_FAKE_DEVICES, else block devices. */
  sources?: Source[];
}

export interface WorkerHandle {
  port: number;
  token: string;
  db: Db;
  bus: Bus;
  devices: DeviceManager;
  settings: SettingsStore;
  plugins: PluginRegistry;
  queue: JobQueue;
  stop(graceMs?: number): Promise<void>;
}

const MOUNT_ROOT = '/media/aim';

function defaultSources(env: NodeJS.ProcessEnv): Source[] {
  return env.AIM_FAKE_DEVICES
    ? [new FakeSource(env.AIM_FAKE_DEVICES)]
    : [new BlockSource({ run, mountRoot: MOUNT_ROOT, allowLoop: env.AIM_ALLOW_LOOP === '1' })];
}

/**
 * Reports a finished job to its card, unless the card has moved on: a late callback after a
 * re-plug must not mark the new card done.
 */
async function reportToDevice(db: Db, devices: DeviceManager, job: QueuedJob, status: JobStatus): Promise<void> {
  if (devices.get(job.volumeId)?.jobId !== job.id) return;
  const row = db.select({ message: jobs.message }).from(jobs).where(eq(jobs.id, job.id)).get();
  await devices.jobFinished(job.volumeId, status, row?.message ?? undefined);
}

/** Task 25 adds the grace period; for now running jobs are told to stop as the worker goes. */
async function interruptRunning(queue: JobQueue): Promise<void> {
  await Promise.all(queue.running().map((v) => queue.cancel(v.id, 'interrupted').catch(() => undefined)));
}

/** Opens the database, starts device polling and the loopback API. */
export async function createWorker(opts: WorkerOptions): Promise<WorkerHandle> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((line: string) => console.log(line));
  const version = env.APP_VERSION || 'dev';

  await mkdir(opts.configDir, { recursive: true });
  const db = openDb(path.join(opts.configDir, 'aim.db'));

  // Each part pushes its undo as it starts; stop() runs them newest first, so a
  // start-up that fails part way still releases what it got, above all the DB file.
  const undo: Array<() => unknown> = [() => db.sqlite.close(), () => endExiftool()];
  let stopping: Promise<void> | undefined;
  // graceMs is accepted for the handle's signature; Task 25 uses it to wait for running jobs.
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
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
    return stopping;
  };

  try {
    migrateDb(db);
    const token = await ensureWorkerToken(opts.configDir);
    const settings = new SettingsStore(db, env, { log: opts.log });
    settings.load();
    const bus = new Bus();
    const plugins = builtinRegistry();
    await loadDropIns(path.join(opts.configDir, 'plugins'), plugins);
    const devices = new DeviceManager({
      sources: opts.sources ?? defaultSources(env),
      db,
      bus,
      settings: () => settings.get(),
      enqueue: (volumeId, trigger, o) => queue.enqueue(volumeId, trigger, o),
      // The spec fails a job whose card is pulled (R6); a queued one never starts.
      onDeviceRemoved: (jobId) => {
        queue.cancel(jobId, 'Device removed').catch((e: unknown) => {
          log(`cancel of job ${jobId} after removal failed: ${messageOf(e)}`);
        });
      },
      log: opts.log && ((_level, line) => opts.log?.(line)),
    });
    const queue: JobQueue = new JobQueue({
      db,
      bus,
      maxConcurrent: () => settings.get().general.max_concurrent_jobs,
      run: (job, token) => runImport(importDeps, job, token),
      onFinished: (job, status) => reportToDevice(db, devices, job, status),
    });
    const importDeps: ImportDeps = {
      db,
      bus,
      devices,
      settings,
      plugins,
      queue,
      configDir: opts.configDir,
      tz: env.TZ,
      notify: () => {
        // The notifier queue arrives in Sprint 5.
      },
    };
    undo.push(() => interruptRunning(queue));

    log(`aim v${version} starting`);
    devices.start(settings.get().general.poll_interval_s * 1000);
    // One poll now, so a card that is already plugged in shows up without waiting an interval.
    const firstTick = devices.tick().catch((e: unknown) => {
      log(`device tick failed: ${e instanceof Error ? e.message : String(e)}`);
    });
    undo.push(
      async () => {
        devices.stop();
        await firstTick;
      },
      settings.onChange((s) => {
        devices.stop();
        devices.start(s.general.poll_interval_s * 1000);
      }),
    );

    const state = (): StateSnapshot => ({
      devices: devices.list(),
      jobs: queue.running(),
      queue: queue.queued(),
      paused: false,
      health: {
        worker_version: version,
        schema: schemaVersion(db),
        immich: {},
        roots: {},
        notifiers: {},
      },
    });

    const api = buildApi({
      token,
      version,
      db,
      bus,
      state,
      settings,
      plugins: () => plugins.describe(),
      pluginErrors: () => plugins.errors,
      validateInstanceConfig: (kind, typeId, config) =>
        plugins.validateInstanceConfig(kind, typeId, config),
      pingMs: opts.pingMs ?? 15000,
    });
    undo.push(() => api.close());
    await api.listen({ port: opts.port ?? 8001, host: opts.host ?? '127.0.0.1' });
    const { port } = api.server.address() as AddressInfo;

    return { port, token, db, bus, devices, settings, plugins, queue, stop };
  } catch (e) {
    await stop().catch(() => {}); // report the start-up error, not a clean-up one
    throw e;
  }
}
