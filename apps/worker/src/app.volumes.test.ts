import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { notifications } from '@aim/core/db';
import type { Platform } from '@aim/core/platform';
import { createWorker } from './app.ts';
import type { WorkerHandle, WorkerOptions } from './app.ts';
import { startFailure } from './config-dir.ts';
import { spawnHelper } from './win-helper.ts';
import type { HelperChild } from './win-helper.ts';

/**
 * The card readers' wiring in the worker: the volume commands run in a SECOND, job-less instance of the helper
 * that starts after the job helper and stops before it; the `volumes` type is registered on win32 only; a seeded `volumes` instance is a
 * known source type. Both helpers are the fake helper (a Node script) with their own request logs.
 */
const FAKE = path.join(import.meta.dirname, '..', 'test', 'fixtures', 'fake-win-helper.mjs');
// Every program answers with nothing, except `whoami`, which names the account (its SID is what makes the config folder private on Windows: with none, the worker reports the folder as open).
const WHOAMI_OUT = String.raw`"pc\me","S-1-5-21-1-2-3-1001"` + '\r\n';
const RUN = (cmd: string) => Promise.resolve({ stdout: cmd.endsWith('whoami.exe') ? WHOAMI_OUT : '', stderr: '', code: 0 });

let dir: string;
let configDir: string;
let worker: WorkerHandle | undefined;
/** Every helper process started, in order, with the request log it writes. */
let started: Array<{ role: string; log: string; child: HelperChild }>;
let volumesFile: string;
let wpdFile: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-app-volumes-'));
  configDir = path.join(dir, 'config');
  volumesFile = path.join(dir, 'volumes.json');
  await writeFile(volumesFile, '{}');
  wpdFile = path.join(dir, 'wpd.json');
  await writeFile(wpdFile, '{"devices":[]}');
  started = [];
});

afterEach(async () => {
  await worker?.stop(1000).catch(() => {});
  worker = undefined;
  await rm(dir, { recursive: true, force: true });
});

/** A spawn that starts the fake helper with a log of its own; the device helper's fake also answers the volume commands and the portable-device ones. */
function spawner(role: string, withVolumes: boolean): (file: string) => HelperChild {
  return () => {
    const log = path.join(dir, `${role}-${started.length}.log`);
    const args = [FAKE, `--log=${log}`, ...(withVolumes ? [`--volumes=${volumesFile}`, `--wpd=${wpdFile}`] : [])];
    const child = spawnHelper(process.execPath, args);
    started.push({ role, log, child });
    return child;
  };
}

const options = (extra: Partial<WorkerOptions> = {}): WorkerOptions => ({
  configDir,
  port: 0,
  env: {
    AIM_ALLOWED_ROOTS: path.join(dir, 'import'),
    // Nothing may read a drive of the machine the test runs on: no camera-folder check, no import.
    AIM_REQUIRE_DCIM: 'false',
    AIM_AUTO_IMPORT: 'false',
  },
  log: () => {},
  helperPath: process.execPath,
  run: RUN,
  ...extra,
});

const systemErrors = (w: WorkerHandle): string[] =>
  w.db
    .select()
    .from(notifications)
    .all()
    .filter((n) => n.event === 'system.error')
    .map((n) => n.body);

/** The commands a helper received, without `volume.info` and `wpd.list` (the poll of the USB camera; app.wpd.test.ts pins it): the lister asks it about every drive letter this machine has (none on Linux), which is not what is pinned here. */
const requestsOf = async (log: string): Promise<string[]> =>
  (await readFile(log, 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { cmd: string }).cmd)
    .filter((cmd) => cmd !== 'volume.info' && cmd !== 'wpd.list');

describe('the device helper in the worker', { timeout: 20_000 }, () => {
  it('on win32 starts a second helper after the job helper, which adopts the worker; the device helper adopts nothing', async () => {
    worker = await createWorker(options({ platform: 'win32', helperSpawn: spawner('job', false), deviceHelperSpawn: spawner('device', true) }));
    expect(started.map((s) => s.role)).toEqual(['job', 'device']);
    expect(await requestsOf(started[0]!.log)).toEqual(['hello', 'job.adopt']);
    expect(await requestsOf(started[1]!.log)).toEqual(['hello']);
  });

  it('never asks the job helper a volume command, nor the device helper to eject while nothing is being unmounted', async () => {
    worker = await createWorker(options({ platform: 'win32', helperSpawn: spawner('job', false), deviceHelperSpawn: spawner('device', true) }));
    await worker.devices.pollNow();
    await worker.devices.pollNow();
    const job = await requestsOf(started[0]!.log);
    const device = await requestsOf(started[1]!.log);
    expect(job.filter((c) => c.startsWith('volume.'))).toEqual([]);
    expect(job).toEqual(['hello', 'job.adopt']);
    expect(device).not.toContain('volume.eject');
    expect(device).not.toContain('job.adopt');
  });

  it('stops the device helper before the job helper (the job helper is last)', async () => {
    worker = await createWorker(options({ platform: 'win32', helperSpawn: spawner('job', false), deviceHelperSpawn: spawner('device', true) }));
    const exits: string[] = [];
    for (const s of started) s.child.once('close', () => exits.push(s.role));
    await worker.stop(1000);
    worker = undefined;
    expect(exits).toEqual(['device', 'job']);
    // Both were told to let go before their stdin closed; for the device helper it is a no-op.
    expect(await requestsOf(started[1]!.log)).toEqual(['hello', 'job.release']);
    expect((await requestsOf(started[0]!.log)).at(-1)).toBe('job.release');
  });

  it('uses the one helper spawn for both when no device spawn is given', async () => {
    worker = await createWorker(options({ platform: 'win32', helperSpawn: spawner('either', true) }));
    expect(started).toHaveLength(2);
  });

  it('restarts the device helper once when it dies, and never the job helper', async () => {
    worker = await createWorker(options({ platform: 'win32', helperSpawn: spawner('job', false), deviceHelperSpawn: spawner('device', true) }));
    started[1]!.child.kill();
    await new Promise<void>((resolve) => started[1]!.child.once('close', () => resolve()));
    await expect.poll(() => started.map((s) => s.role)).toEqual(['job', 'device', 'device']);
    await expect.poll(() => systemErrors(worker!)).toEqual(['The Windows helper stopped and was restarted.']);
    expect(started[0]!.child.exitCode).toBeNull();
  });

  it('starts no device helper when the job helper is missing: the one system.error says so, and no second report follows', async () => {
    worker = await createWorker(options({ platform: 'win32', helperPath: path.join(dir, 'nope', 'aim-helper.exe'), helperSpawn: spawner('job', false), deviceHelperSpawn: spawner('device', true) }));
    expect(started).toEqual([]);
    expect(systemErrors(worker)).toEqual(['The Windows helper is missing: tools may be left running after a crash, and card readers and USB cameras are not listed']);
  });

  it('goes on with one system.error of its own when only the device helper cannot start', async () => {
    let spawns = 0;
    worker = await createWorker(
      options({
        platform: 'win32',
        helperSpawn: spawner('job', false),
        deviceHelperSpawn: () => {
          spawns += 1;
          throw new Error('spawn EACCES');
        },
      }),
    );
    expect(spawns).toBe(1);
    expect(systemErrors(worker)).toEqual(['The Windows helper for card readers and USB cameras could not be started (spawn EACCES): card readers and USB cameras are not listed']);
    expect(worker.port).toBeGreaterThan(0);
    await worker.stop(1000);
    worker = undefined;
  });

  it.each(['linux', 'darwin'] satisfies Platform[])('on %s starts no helper at all', async (platform) => {
    worker = await createWorker(options({ platform, helperSpawn: spawner('job', false), deviceHelperSpawn: spawner('device', true) }));
    expect(started).toEqual([]);
  });
});

describe('the volumes source type in the worker', { timeout: 20_000 }, () => {
  it('is registered on win32, and the seeded instance is built: no unknown source type', async () => {
    worker = await createWorker(options({ platform: 'win32', helperSpawn: spawner('job', false), deviceHelperSpawn: spawner('device', true) }));
    expect(worker.plugins.get('source', 'volumes')).toMatchObject({ typeId: 'volumes', displayName: 'Card reader', capabilities: { mounts: false, camera: false, cameraFolders: true, removable: true } });
    expect(worker.plugins.get('source', 'block')).toBeUndefined();
    expect(worker.settings.get().sources.map((s) => s.type)).toEqual(['volumes', 'wpd']);
    expect(worker.sources.entries().map((e) => e.source.kind)).toContain('volumes');
    expect(systemErrors(worker).filter((m) => m.includes('unknown source type'))).toEqual([]);
  });

  it('lists nothing and asks nothing of a missing device helper: a worker without the exe has a card reader that lists no card', async () => {
    worker = await createWorker(options({ platform: 'win32', helperPath: path.join(dir, 'nope', 'aim-helper.exe') }));
    expect(worker.plugins.get('source', 'volumes')).toBeDefined();
    await worker.devices.pollNow();
    expect(worker.devices.list()).toEqual([]);
  });

  it.each(['linux', 'darwin'] satisfies Platform[])('is not registered on %s', async (platform) => {
    worker = await createWorker(options({ platform }));
    expect(worker.plugins.get('source', 'volumes')).toBeUndefined();
  });
});

describe('a worker off Windows', { timeout: 20_000 }, () => {
  it('a Linux run registers block and ptp and no volumes', async () => {
    worker = await createWorker(options({ platform: 'linux' }));
    expect(worker.plugins.get('source', 'block')).toBeDefined();
    expect(worker.plugins.get('source', 'ptp')).toBeDefined();
    expect(worker.plugins.get('source', 'volumes')).toBeUndefined();
  });

  it('AIM_DESKTOP=1 refuses the start on macOS with one plain sentence, and nothing is made', async () => {
    const base = options({ platform: 'darwin' });
    const failure = await createWorker({ ...base, env: { ...base.env, AIM_DESKTOP: '1' } }).then(
      () => undefined,
      (e: unknown) => startFailure(e),
    );
    expect(failure).toEqual({ code: 1, message: 'The AIM desktop app runs on Windows and Linux. On this system, run the server image (docker).' });
    await expect(readFile(path.join(configDir, 'aim.lock'), 'utf8')).rejects.toThrow();
  });

  it('AIM_DESKTOP=1 on Linux registers volumes and ptp and no block, seeds the volumes card reader, and lists through the worker\'s own runner', async () => {
    const asked: string[] = [];
    const run: WorkerOptions['run'] = async (cmd, args) => {
      asked.push([cmd, ...args].join(' '));
      return { stdout: cmd === 'lsblk' ? '{"blockdevices":[]}' : '', stderr: '', code: 0 };
    };
    const base = options({ platform: 'linux', run });
    worker = await createWorker({ ...base, env: { ...base.env, AIM_DESKTOP: '1', AIM_ALLOWED_ROOTS: configDir } });
    expect(worker.plugins.get('source', 'volumes')).toMatchObject({ typeId: 'volumes', displayName: 'Card reader' });
    expect(worker.plugins.get('source', 'ptp')).toBeDefined();
    expect(worker.plugins.get('source', 'block')).toBeUndefined();
    expect(worker.settings.get().sources.map((s) => s.type)).toEqual(['volumes', 'ptp']);
    expect(worker.sources.entries().map((e) => e.source.kind)).toContain('volumes');
    expect(systemErrors(worker).filter((m) => m.includes('unknown source type'))).toEqual([]);
    await worker.devices.pollNow();
    expect(asked.filter((line) => line.startsWith('lsblk '))).not.toEqual([]);
    expect(worker.devices.list()).toEqual([]);
  });

  it('AIM_DESKTOP=1 starts on Linux: the config folder is made (private) and the lock is taken', async () => {
    const base = options({ platform: 'linux' });
    worker = await createWorker({ ...base, env: { ...base.env, AIM_DESKTOP: '1', AIM_ALLOWED_ROOTS: configDir } });
    expect(JSON.parse(await readFile(path.join(configDir, 'aim.lock'), 'utf8')).pid).toBe(process.pid);
  });
});
