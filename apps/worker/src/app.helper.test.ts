import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notifications } from '@aim/core/db';
import type { Platform } from '@aim/core/platform';
import { createWorker } from './app.ts';
import type { WorkerHandle, WorkerOptions } from './app.ts';
import { LOCK_FILE } from './config-dir.ts';
import type { CommandDeps } from './commands.ts';
import type { HealthMonitorDeps } from './health.ts';
import type { SharedRcdOptions } from './rclone/shared.ts';
import type { HelperChild } from './win-helper.ts';

// The worker's start-up and shutdown order with the Windows helper (Task 188): what is recorded here is the order of events across
// the helper (a scripted stand-in), the database, the rclone daemon and the lock file.
const events = vi.hoisted(() => [] as string[]);
const commandDeps = vi.hoisted(() => [] as unknown[]);
const healthDeps = vi.hoisted(() => [] as unknown[]);

vi.mock('@aim/core/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aim/core/db')>();
  return {
    ...actual,
    openDb: (file: string) => {
      events.push('db:open');
      return actual.openDb(file);
    },
  };
});

vi.mock('./rclone/shared.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./rclone/shared.ts')>();
  return {
    ...actual,
    SharedRcd: class extends actual.SharedRcd {
      constructor(opts: SharedRcdOptions) {
        super(opts);
        events.push('rcd:new');
      }

      override async stop(): Promise<void> {
        events.push('rcd:stop');
        await super.stop();
      }
    },
  };
});

vi.mock('./commands.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./commands.ts')>();
  return {
    ...actual,
    makeCommands: (deps: CommandDeps) => {
      commandDeps.push(deps);
      return actual.makeCommands(deps);
    },
  };
});

vi.mock('./health.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./health.ts')>();
  return {
    ...actual,
    HealthMonitor: class extends actual.HealthMonitor {
      constructor(deps: HealthMonitorDeps) {
        super(deps);
        healthDeps.push(deps);
      }
    },
  };
});

let configDir: string;
let worker: WorkerHandle | undefined;

beforeEach(async () => {
  events.length = 0;
  commandDeps.length = 0;
  healthDeps.length = 0;
  configDir = await mkdtemp(path.join(tmpdir(), 'aim-app-helper-'));
});

afterEach(async () => {
  await worker?.stop(1000).catch(() => {});
  worker = undefined;
  await rm(configDir, { recursive: true, force: true });
});

interface Scripted {
  children: Array<ReturnType<typeof makeChild>>;
  /** The pids `job.adopt` was asked for, in order. */
  adopted: number[];
  /** Whether the lock file existed at each `job.release`. */
  lockHeldAtRelease: boolean[];
  spawn: () => HelperChild;
}

function makeChild() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr: new PassThrough(),
    pid: 4000,
    kill: () => {
      child.emit('close', null, 'SIGKILL');
      return true;
    },
  });
  return child;
}

/** A stand-in for the helper process that answers hello, job.adopt and job.release, and writes what it receives to `events`. */
function scripted(lockFile: string): Scripted {
  const out: Scripted = {
    children: [],
    adopted: [],
    lockHeldAtRelease: [],
    spawn: () => {
      events.push('helper:spawn');
      const child = makeChild();
      out.children.push(child);
      let buffered = '';
      child.stdin.on('data', (chunk: Buffer) => {
        buffered += chunk.toString('utf8');
        for (let at = buffered.indexOf('\n'); at >= 0; at = buffered.indexOf('\n')) {
          const request = JSON.parse(buffered.slice(0, at)) as { id: number; cmd: string; pid?: number };
          buffered = buffered.slice(at + 1);
          events.push(`helper:${request.cmd}`);
          if (request.cmd === 'job.adopt') out.adopted.push(request.pid ?? 0);
          if (request.cmd === 'job.release') out.lockHeldAtRelease.push(existsSync(lockFile));
          const result = request.cmd === 'hello' ? { version: 'scripted', commands: ['hello', 'job.adopt', 'job.release'] } : {};
          child.stdout.write(`${JSON.stringify({ id: request.id, ok: true, ...result })}\n`);
        }
      });
      child.stdin.on('end', () => {
        events.push('helper:stdin-end');
        child.emit('close', 0, null);
      });
      return child as unknown as HelperChild;
    },
  };
  return out;
}

const options = (extra: Partial<WorkerOptions> = {}): WorkerOptions => ({
  configDir,
  port: 0,
  env: { AIM_FAKE_DEVICES: path.join(configDir, 'fake') },
  log: () => {},
  // A file that exists, so the helper is "there"; the scripted spawn never runs it.
  helperPath: process.execPath,
  ...extra,
});

const systemErrors = (w: WorkerHandle): string[] =>
  w.db
    .select()
    .from(notifications)
    .all()
    .filter((n) => n.event === 'system.error')
    .map((n) => n.body);

describe('the Windows helper in the worker', { timeout: 20_000 }, () => {
  it('on win32 starts after the lock, adopts the worker before the database is opened or any tool is started, and stops last', async () => {
    const lock = path.join(configDir, LOCK_FILE);
    const helper = scripted(lock);
    worker = await createWorker(options({ platform: 'win32', run: () => Promise.resolve({ stdout: '', stderr: '', code: 0 }), helperSpawn: helper.spawn }));
    expect(helper.adopted).toEqual([process.pid]);
    const order = events.slice();
    // The job helper first and adopting; the device helper (R1076) second, adopting nothing; then the database.
    expect(order.slice(0, 6)).toEqual(['helper:spawn', 'helper:hello', 'helper:job.adopt', 'helper:spawn', 'helper:hello', 'db:open']);
    expect(order.indexOf('helper:job.adopt')).toBeLessThan(order.indexOf('rcd:new'));
    await worker.stop(1000);
    worker = undefined;
    // The helper is told to let go (job.release, then its stdin closes) after the rclone daemon is stopped and the lock is released, and last of all.
    const tail = events.slice(order.length);
    expect(tail.indexOf('rcd:stop')).toBeGreaterThanOrEqual(0);
    // The device helper is let go first, the job helper last of all.
    expect(tail.slice(-4)).toEqual(['helper:job.release', 'helper:stdin-end', 'helper:job.release', 'helper:stdin-end']);
    expect(tail.indexOf('rcd:stop')).toBeLessThan(tail.indexOf('helper:job.release'));
    expect(helper.lockHeldAtRelease).toEqual([false, false]);
    expect(existsSync(lock)).toBe(false);
  });

  it.each(['linux', 'darwin'] satisfies Platform[])('on %s starts no helper', async (platform) => {
    const helper = scripted(path.join(configDir, LOCK_FILE));
    worker = await createWorker(options({ platform, helperSpawn: helper.spawn }));
    expect(events.filter((e) => e.startsWith('helper:'))).toEqual([]);
    expect(systemErrors(worker)).toEqual([]);
  });

  it('with no platform given starts no helper', async () => {
    const helper = scripted(path.join(configDir, LOCK_FILE));
    worker = await createWorker(options({ helperSpawn: helper.spawn }));
    expect(events.filter((e) => e.startsWith('helper:'))).toEqual([]);
  });

  it('goes on with one system.error when the helper is missing', async () => {
    const helper = scripted(path.join(configDir, LOCK_FILE));
    worker = await createWorker(
      options({ platform: 'win32', run: () => Promise.resolve({ stdout: '', stderr: '', code: 0 }), helperPath: path.join(configDir, 'nope', 'aim-helper.exe'), helperSpawn: helper.spawn }),
    );
    expect(helper.children).toHaveLength(0);
    expect(systemErrors(worker)).toEqual([
      'The Windows helper is missing: tools may be left running after a crash, and card readers and USB cameras are not listed',
    ]);
    expect(worker.port).toBeGreaterThan(0);
  });

  it('goes on with one system.error when the helper cannot be started', async () => {
    worker = await createWorker(
      options({
        platform: 'win32',
        run: () => Promise.resolve({ stdout: '', stderr: '', code: 0 }),
        helperSpawn: () => {
          throw new Error('spawn EACCES');
        },
      }),
    );
    expect(systemErrors(worker)).toEqual([
      'The Windows helper could not be started (spawn EACCES): tools may be left running after a crash, and card readers and USB cameras are not listed',
    ]);
    await worker.stop(1000);
    worker = undefined;
    expect(existsSync(path.join(configDir, LOCK_FILE))).toBe(false);
  });

  it('takes the helper path from AIM_HELPER_PATH', async () => {
    const helper = scripted(path.join(configDir, LOCK_FILE));
    const spawned: string[] = [];
    const spawnAt = (file: string) => {
      spawned.push(file);
      return helper.spawn();
    };
    const env = { AIM_FAKE_DEVICES: path.join(configDir, 'fake'), AIM_HELPER_PATH: process.execPath };
    const run = () => Promise.resolve({ stdout: '', stderr: '', code: 0 });
    worker = await createWorker({ configDir, port: 0, env, log: () => {}, platform: 'win32', run, helperSpawn: spawnAt });
    // The job helper and the device helper are the same exe.
    expect(spawned).toEqual([process.execPath, process.execPath]);
  });

  it('looks for the helper in <appDir>/helper, which a worker run from source does not have: the same one system.error', async () => {
    const run = () => Promise.resolve({ stdout: '', stderr: '', code: 0 });
    worker = await createWorker({ configDir, port: 0, env: { AIM_FAKE_DEVICES: path.join(configDir, 'fake') }, log: () => {}, platform: 'win32', run });
    expect(systemErrors(worker)).toEqual([
      'The Windows helper is missing: tools may be left running after a crash, and card readers and USB cameras are not listed',
    ]);
  });

  it('does not restart the job helper when it dies: no further helper is started and no alert is raised (its death is a hard end of the worker, and nothing restarts it)', async () => {
    const helper = scripted(path.join(configDir, LOCK_FILE));
    worker = await createWorker(options({ platform: 'win32', run: () => Promise.resolve({ stdout: '', stderr: '', code: 0 }), helperSpawn: helper.spawn }));
    helper.children[0]!.emit('close', 1, null);
    // Let the client see the close; nothing follows it.
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    // Two children in all: the job helper that died and the device helper that was started beside it, no third.
    expect(helper.children).toHaveLength(2);
    expect(helper.adopted).toEqual([process.pid]);
    expect(systemErrors(worker)).toEqual([]);
  });

  it.each(['aim-helper.exe', './aim-helper.exe'])('refuses AIM_HELPER_PATH=%s, which is not absolute, with one system.error', async (value) => {
    const helper = scripted(path.join(configDir, LOCK_FILE));
    const run = () => Promise.resolve({ stdout: '', stderr: '', code: 0 });
    const env = { AIM_FAKE_DEVICES: path.join(configDir, 'fake'), AIM_HELPER_PATH: value };
    worker = await createWorker({ configDir, port: 0, env, log: () => {}, platform: 'win32', run, helperSpawn: helper.spawn });
    expect(helper.children).toHaveLength(0);
    const errors = systemErrors(worker);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('AIM_HELPER_PATH must be an absolute path');
  });

  it.each(['win32', 'linux', 'darwin'] satisfies Platform[])('gives the %s worker\'s platform to its commands and its health monitor', async (platform) => {
    worker = await createWorker(
      options({ platform, run: () => Promise.resolve({ stdout: '', stderr: '', code: 0 }), helperSpawn: scripted(path.join(configDir, LOCK_FILE)).spawn }),
    );
    expect((commandDeps[0] as CommandDeps).platform).toBe(platform);
    expect((healthDeps[0] as HealthMonitorDeps).platform).toBe(platform);
  });

  it.each([
    ['win32', 'pipe'],
    ['linux', undefined],
  ] as const)('%s: the lock records whether its holder answers on a pipe (%s), the proof that tells a holder that ended from a pid a stranger took (final review I1)', async (platform, proof) => {
    worker = await createWorker(
      options({ platform, run: () => Promise.resolve({ stdout: '', stderr: '', code: 0 }), helperSpawn: scripted(path.join(configDir, LOCK_FILE)).spawn }),
    );
    const lock = JSON.parse(await readFile(path.join(configDir, LOCK_FILE), 'utf8')) as { proof?: string };
    expect(lock.proof).toBe(proof);
  });

  it('leaves their platform to their own default (this machine’s) when the worker is given none: the two defaults of createWorker are on purpose (final review M9)', async () => {
    worker = await createWorker(options());
    expect((commandDeps[0] as CommandDeps).platform).toBeUndefined();
    expect((healthDeps[0] as HealthMonitorDeps).platform).toBeUndefined();
    // The folder, the sources and the seed are Linux's then: no icacls on a temp folder, no Windows lister.
    expect(worker.settings.get().sources.map((source) => source.type)).toEqual(['block', 'ptp']);
  });

  /** The scripted helper, with the order in which its two children (the job helper first, the device helper second) were closed. */
  function recordingHelper(lock: string): { helper: Scripted; closed: string[]; spawn: () => HelperChild } {
    const helper = scripted(lock);
    const closed: string[] = [];
    const spawn = (): HelperChild => {
      const child = helper.spawn();
      const name = helper.children.length === 1 ? 'job helper' : 'device helper';
      (child as unknown as EventEmitter).on('close', () => closed.push(name));
      return child;
    };
    return { helper, closed, spawn };
  }

  it('a database that cannot be opened lets go of what the start took, in this order: the lock, the device helper, then the job helper, and the worker does not start', async () => {
    const lock = path.join(configDir, LOCK_FILE);
    const { helper, closed, spawn } = recordingHelper(lock);
    // A folder where the database file should be: opening it fails after both helpers are up.
    await mkdir(path.join(configDir, 'aim.db'));
    await expect(
      createWorker(options({ platform: 'win32', run: () => Promise.resolve({ stdout: '', stderr: '', code: 0 }), helperSpawn: spawn })),
    ).rejects.toThrow();
    expect(helper.children).toHaveLength(2);
    // Both helpers were let go (job.release, stdin closed), the device helper first, and neither held the lock any more.
    expect(closed).toEqual(['device helper', 'job helper']);
    expect(helper.lockHeldAtRelease).toEqual([false, false]);
    expect(existsSync(lock)).toBe(false);
  });

  it('a start that fails after the helpers are up (migrations that cannot be read) stops everything it started: the lock first, the device helper, the job helper last', async () => {
    const lock = path.join(configDir, LOCK_FILE);
    const { helper, closed, spawn } = recordingHelper(lock);
    await expect(
      createWorker(
        options({ platform: 'win32', run: () => Promise.resolve({ stdout: '', stderr: '', code: 0 }), helperSpawn: spawn, migrationsFolder: path.join(configDir, 'no-migrations-here') }),
      ),
    ).rejects.toThrow();
    expect(closed).toEqual(['device helper', 'job helper']);
    expect(helper.lockHeldAtRelease).toEqual([false, false]);
    expect(existsSync(lock)).toBe(false);
  });
});
