import { mkdir } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { migrateDb, openDb, schemaVersion } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { StateSnapshot } from '@aim/core/events';
import type { Source } from '@aim/core/plugins';
import { buildApi } from './api.ts';
import { Bus } from './bus.ts';
import { endExiftool } from './dates.ts';
import { DeviceManager } from './devices.ts';
import { PluginRegistry } from './plugins/registry.ts';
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
}

/** Stands in for the job queue until Task 22. */
export interface QueueStub {
  enqueue(
    volumeId: string,
    trigger: 'auto' | 'manual',
    opts?: { exporters?: string[] },
  ): Promise<number>;
}

export interface WorkerHandle {
  port: number;
  token: string;
  db: Db;
  bus: Bus;
  devices: DeviceManager;
  settings: SettingsStore;
  plugins: PluginRegistry;
  queue: QueueStub;
  stop(graceMs?: number): Promise<void>;
}

const MOUNT_ROOT = '/media/aim';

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
      for (const step of undo.reverse()) {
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
    const plugins = new PluginRegistry();
    const queue: QueueStub = { enqueue: () => Promise.reject(new Error('queue not available')) };
    const sources: Source[] = env.AIM_FAKE_DEVICES
      ? [new FakeSource(env.AIM_FAKE_DEVICES)]
      : [new BlockSource({ run, mountRoot: MOUNT_ROOT, allowLoop: env.AIM_ALLOW_LOOP === '1' })];
    const devices = new DeviceManager({
      sources,
      db,
      bus,
      settings: () => settings.get(),
      enqueue: (volumeId, trigger, o) => queue.enqueue(volumeId, trigger, o),
      onDeviceRemoved: () => {}, // the job queue arrives in Task 22
      log: opts.log && ((_level, line) => opts.log?.(line)),
    });

    log(`aim v${version} starting`);
    devices.start(settings.get().general.poll_interval_s * 1000);
    // One poll now, so a card that is already plugged in shows up without waiting an interval.
    const firstTick = devices.tick().catch((e: unknown) => {
      log(`device tick failed: ${e instanceof Error ? e.message : String(e)}`);
    });
    undo.push(async () => {
      devices.stop();
      await firstTick;
    });
    undo.push(
      settings.onChange((s) => {
        devices.stop();
        devices.start(s.general.poll_interval_s * 1000);
      }),
    );

    const state = (): StateSnapshot => ({
      devices: devices.list(),
      jobs: [],
      queue: [],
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
