import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { notifications } from '@aim/core/db';
import type { HealthView } from '@aim/core/events';
import type { Platform } from '@aim/core/platform';
import { createWorker } from './app.ts';
import type { WorkerHandle, WorkerOptions } from './app.ts';
import { OLD_HELPER_MESSAGE } from './sources/wpd.ts';
import { createToolResolver, setToolResolver } from './tools.ts';
import { spawnHelper } from './win-helper.ts';
import type { HelperChild } from './win-helper.ts';

/**
 * The USB camera in the worker (Task 205): the `wpd` type is registered on win32 only, and only when the device helper has `wpd.list`; a new
 * Windows install seeds a `wpd` instance, which is then built and polled through the device helper; Linux and macOS register, seed and run
 * nothing of it. Both helpers are the fake helper (a Node script) with request logs of their own.
 */
const FAKE = path.join(import.meta.dirname, '..', 'test', 'fixtures', 'fake-win-helper.mjs');
// Every program answers with nothing, except `whoami`, which names the account (its SID is what makes the config folder private on Windows: with none, the worker reports the folder as open).
const WHOAMI_OUT = String.raw`"pc\me","S-1-5-21-1-2-3-1001"` + '\r\n';
const RUN = (cmd: string) => Promise.resolve({ stdout: cmd.endsWith('whoami.exe') ? WHOAMI_OUT : '', stderr: '', code: 0 });
const ID = String.raw`\\?\usb#vid_04a9&pid_32b4#0000a1b2c3d4#{6ac27878-a6fa-4155-ba85-f98f491d4f33}`;
const CAMERA = { id: ID, vendor: 'Canon Inc.', model: 'Canon EOS R5', serial: '000A1B2C3D4E', name: 'Canon EOS R5', protocol: 'PTP: 1.00', files: [] };

let dir: string;
let configDir: string;
let worker: WorkerHandle | undefined;
let started: Array<{ role: string; log: string; child: HelperChild }>;
let wpdFile: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-app-wpd-'));
  configDir = path.join(dir, 'config');
  wpdFile = path.join(dir, 'wpd.json');
  await writeFile(wpdFile, JSON.stringify({ devices: [CAMERA] }));
  started = [];
});

afterEach(async () => {
  await worker?.stop(1000).catch(() => {});
  worker = undefined;
  setToolResolver(null);
  await rm(dir, { recursive: true, force: true });
});

/** A spawn that starts the fake helper with a log of its own; with `wpd` it also answers the portable-device commands. */
function spawner(role: string, wpd: boolean): (file: string) => HelperChild {
  return () => {
    const log = path.join(dir, `${role}-${started.length}.log`);
    const child = spawnHelper(process.execPath, [FAKE, `--log=${log}`, ...(wpd ? [`--wpd=${wpdFile}`] : [])]);
    started.push({ role, log, child });
    return child;
  };
}

const options = (extra: Partial<WorkerOptions> = {}): WorkerOptions => ({
  configDir,
  port: 0,
  env: { AIM_ALLOWED_ROOTS: path.join(dir, 'import'), AIM_REQUIRE_DCIM: 'false', AIM_AUTO_IMPORT: 'false' },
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

const requestsOf = async (log: string): Promise<string[]> =>
  (await readFile(log, 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { cmd: string }).cmd);

/** The worker's `/state` health, as the browser gets it. */
async function health(w: WorkerHandle): Promise<HealthView> {
  const res = await fetch(`http://127.0.0.1:${w.port}/state`, { headers: { Authorization: `Bearer ${w.token}` } });
  return ((await res.json()) as { health: HealthView }).health;
}

describe('the USB camera type in the worker', { timeout: 20_000 }, () => {
  it('is registered on win32 when the device helper has wpd.list, shown as Camera (USB), and the seeded instance is built: no unknown source type', async () => {
    worker = await createWorker(options({ platform: 'win32', helperSpawn: spawner('job', false), deviceHelperSpawn: spawner('device', true) }));
    expect(worker.plugins.get('source', 'wpd')).toMatchObject({ typeId: 'wpd', displayName: 'Camera (USB)', capabilities: { mounts: false, camera: true, cameraFolders: true, removable: true } });
    expect(worker.settings.get().sources.map((s) => s.type)).toEqual(['volumes', 'wpd']);
    expect(worker.sources.entries().map((e) => e.source.kind)).toContain('wpd');
    expect(systemErrors(worker).filter((m) => m.includes('unknown source type'))).toEqual([]);
  });

  it('polls the camera through the DEVICE helper, never the job helper, and sends it nothing but wpd.list while nothing is imported', async () => {
    worker = await createWorker(options({ platform: 'win32', helperSpawn: spawner('job', false), deviceHelperSpawn: spawner('device', true) }));
    await worker.devices.pollNow();
    expect(worker.devices.list().map((d) => [d.id, d.sourceKind])).toContainEqual(['ptp-000A1B2C3D4E', 'wpd']);
    const job = await requestsOf(started[0]!.log);
    const device = await requestsOf(started[1]!.log);
    expect(job).toEqual(['hello', 'job.adopt']);
    expect(device).toContain('wpd.list');
    expect(device.filter((c) => c.startsWith('wpd.') && c !== 'wpd.list')).toEqual([]);
  });

  it('is registered for an older device helper with no wpd.list, but an instance of it is refused once with one clear message, and nothing else is affected', async () => {
    worker = await createWorker(options({ platform: 'win32', helperSpawn: spawner('job', false), deviceHelperSpawn: spawner('device', false) }));
    expect(worker.plugins.get('source', 'wpd')).toBeDefined();
    expect(worker.plugins.get('source', 'volumes')).toBeDefined();
    expect(systemErrors(worker)).toEqual([`Source "Camera" (wpd): ${OLD_HELPER_MESSAGE}`]);
    await worker.devices.pollNow();
    await worker.devices.pollNow();
    expect(systemErrors(worker)).toHaveLength(1);
  });

  it('is registered with no helper at all (the exe is missing): the helper’s one report covers it, the camera source lists nothing and adds no second notification', async () => {
    worker = await createWorker(options({ platform: 'win32', helperPath: path.join(dir, 'nope', 'aim-helper.exe') }));
    expect(worker.plugins.get('source', 'wpd')).toBeDefined();
    expect(worker.sources.entries().map((e) => e.source.kind)).toContain('wpd');
    await worker.devices.pollNow();
    await worker.devices.pollNow();
    expect(systemErrors(worker)).toEqual(['The Windows helper is missing: tools may be left running after a crash, and card readers and USB cameras are not listed']);
    expect(worker.devices.list()).toEqual([]);
  });

  it('is registered when only the device helper cannot start: its one report names USB cameras as well as card readers, and nothing else is said', async () => {
    worker = await createWorker(
      options({
        platform: 'win32',
        helperSpawn: spawner('job', false),
        deviceHelperSpawn: () => {
          throw new Error('spawn EACCES');
        },
      }),
    );
    expect(worker.plugins.get('source', 'wpd')).toBeDefined();
    await worker.devices.pollNow();
    expect(systemErrors(worker)).toEqual(['The Windows helper for card readers and USB cameras could not be started (spawn EACCES): card readers and USB cameras are not listed']);
  });

  it.each(['linux', 'darwin'] satisfies Platform[])('on %s registers nothing, seeds nothing, starts no helper and runs nothing of it', async (platform) => {
    worker = await createWorker(options({ platform, helperSpawn: spawner('job', false), deviceHelperSpawn: spawner('device', true) }));
    expect(worker.plugins.get('source', 'wpd')).toBeUndefined();
    expect(worker.settings.get().sources.map((s) => s.type)).not.toContain('wpd');
    expect(worker.sources.entries().map((e) => e.source.kind)).not.toContain('wpd');
    expect(started).toEqual([]);
  });
});

describe('the helper in the tools report (Task 205)', { timeout: 20_000 }, () => {
  const helperTool = (h: HealthView): HealthView['tools'][number] | undefined => h.tools.find((t) => t.name === 'aim-helper');

  it('on win32 with the helper there: found at its path, needed by the card reader and the USB camera', async () => {
    worker = await createWorker(options({ platform: 'win32', healthIntervalMs: 60_000, helperSpawn: spawner('job', false), deviceHelperSpawn: spawner('device', true) }));
    await worker.devices.pollNow();
    await expect.poll(async () => helperTool(await health(worker!))?.found).toBe(true);
    expect(helperTool(await health(worker))).toEqual({
      name: 'aim-helper',
      found: true,
      path: process.execPath,
      neededBy: [
        { kind: 'source', typeId: 'volumes', enabled: true },
        { kind: 'source', typeId: 'wpd', enabled: true },
      ],
    });
  });

  it('on win32 with the helper missing: not found, and counted (needed by two sources that are on)', async () => {
    worker = await createWorker(options({ platform: 'win32', helperPath: path.join(dir, 'nope', 'aim-helper.exe') }));
    await expect.poll(async () => helperTool(await health(worker!))?.found).toBe(false);
    expect(helperTool(await health(worker))?.neededBy.map((n) => n.enabled)).toEqual([true, true]);
  });

  it.each(['linux', 'darwin'] satisfies Platform[])('on %s shows nothing new: the helper is not in the report', async (platform) => {
    worker = await createWorker(options({ platform }));
    await expect.poll(async () => (await health(worker!)).tools.length).toBeGreaterThan(0);
    expect(helperTool(await health(worker))).toBeUndefined();
  });
});

describe('what to install, through GET /state (Task 230)', { timeout: 20_000 }, () => {
  // The module-level resolver is pinned to an empty PATH, so every tool is missing whatever this machine has installed.
  beforeEach(() => setToolResolver(createToolResolver({ platform: 'linux', env: { PATH: '' }, toolsDir: undefined })));

  it('on linux a missing tool carries its install text in the tools report, and a found one carries none', async () => {
    worker = await createWorker(options({ platform: 'linux', healthIntervalMs: 60_000 }));
    await expect.poll(async () => (await health(worker!)).tools.length).toBeGreaterThan(0);
    const tools = (await health(worker)).tools;
    expect(tools.find((t) => t.name === 'gphoto2')).toMatchObject({ found: false, install: 'sudo apt install gphoto2' });
    expect(tools.find((t) => t.name === 'lsblk')).toMatchObject({ found: false, install: 'sudo apt install util-linux' });
    expect(tools.find((t) => t.name === 'ascmhl')).toBeUndefined();
  });

  it('says to fetch only when the worker was told it runs from a checkout with the command, on Windows and on Linux alike', async () => {
    for (const platform of ['win32', 'linux'] satisfies Platform[]) {
      const helperPath = path.join(dir, 'nope', 'aim-helper.exe');
      worker = await createWorker(options({ platform, healthIntervalMs: 60_000, helperPath, toolFetch: { arch: 'x64', checkout: true } }));
      await expect.poll(async () => (await health(worker!)).tools.length).toBeGreaterThan(0);
      expect((await health(worker)).tools.find((t) => t.name === 'ffmpeg'), platform).toMatchObject({ found: false, fetchable: true });
      await worker.stop(1000);
      worker = await createWorker(options({ platform, healthIntervalMs: 60_000, helperPath, toolFetch: { arch: 'x64', checkout: false } }));
      await expect.poll(async () => (await health(worker!)).tools.length).toBeGreaterThan(0);
      expect((await health(worker)).tools.some((t) => 'fetchable' in t), platform).toBe(false);
      await worker.stop(1000);
    }
  });

  it('on win32 and darwin the report has no install text at all', async () => {
    for (const platform of ['win32', 'darwin'] satisfies Platform[]) {
      worker = await createWorker(options({ platform, healthIntervalMs: 60_000, helperPath: path.join(dir, 'nope', 'aim-helper.exe') }));
      await expect.poll(async () => (await health(worker!)).tools.length).toBeGreaterThan(0);
      expect((await health(worker)).tools.some((t) => 'install' in t), platform).toBe(false);
      await worker.stop();
    }
  });
});

describe('the helper in the save-time warnings (Task 205)', { timeout: 20_000 }, () => {
  // The module-level resolver is pinned to Linux, as it is on the Linux lane: the route must take its platform from the worker, not from it.
  beforeEach(() => setToolResolver(createToolResolver({ platform: 'linux', env: { PATH: '' }, toolsDir: undefined })));

  /** What saving the worker's own settings (a new Windows install seeds the card reader and the USB camera) says about the helper. */
  async function helperWarnings(w: WorkerHandle): Promise<string[]> {
    const res = await fetch(`http://127.0.0.1:${w.port}/settings/tool-warnings`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${w.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(w.settings.get()),
    });
    return ((await res.json()) as { warnings: string[] }).warnings.filter((line) => line.includes('aim-helper'));
  }

  it('on win32 asks the worker’s own lookup, which finds the helper by its path: no warning for a helper that is there', async () => {
    worker = await createWorker(options({ platform: 'win32', helperSpawn: spawner('job', false), deviceHelperSpawn: spawner('device', true) }));
    expect(await helperWarnings(worker)).toEqual([]);
  });

  it('on win32 says, for each of the two sources that are on, that the helper is missing from this AIM build when the lookup does not find it', async () => {
    worker = await createWorker(options({ platform: 'win32', helperPath: path.join(dir, 'nope', 'aim-helper.exe') }));
    const names = worker.settings.get().sources.map((s) => s.name);
    expect(await helperWarnings(worker)).toEqual(names.map((name) => `${name} is on but needs aim-helper, which is missing from this AIM build.`));
    expect(names).toHaveLength(2);
  });

  it.each(['linux', 'darwin'] satisfies Platform[])('on %s says nothing of the helper', async (platform) => {
    worker = await createWorker(options({ platform }));
    expect(await helperWarnings(worker)).toEqual([]);
  });
});
