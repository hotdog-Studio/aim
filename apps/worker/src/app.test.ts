import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { AddressInfo, Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EXPECTED_SCHEMA_VERSION,
  coreMigrationsFolder,
  jobFiles,
  jobLog,
  jobs,
  migrateDb,
  openDb,
  schemaVersion,
  notifications as notificationsTable,
  settings as settingsTable,
  volumes,
} from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { MediaFile } from '@aim/core/plugins';
import { TINY_JPEG } from '../../../test/helpers/media.ts';
import { createWorker, migrationsBeside, programFilesGone, thumbnailStep } from './app.ts';
import { AlreadyRunning, LOCK_FILE } from './config-dir.ts';
import type { WorkerOptions } from './app.ts';
import { Bus } from './bus.ts';
import type { SharedRcd, SharedRcdOptions } from './rclone/shared.ts';
import { SettingsStore } from './settings-store.ts';
import { setRunner } from './sys.ts';
import { spawnHelper } from './win-helper.ts';
import { declared } from '../test/helpers/entries.ts';

const FAKE_HELPER = path.join(import.meta.dirname, '..', 'test', 'fixtures', 'fake-win-helper.mjs');
const WORKER_MODULES = path.join(import.meta.dirname, '..', 'node_modules');

// Records every database the worker opens, so a test can check a failed start closed it.
const opened = vi.hoisted(() => [] as Db[]);
vi.mock('@aim/core/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aim/core/db')>();
  return {
    ...actual,
    openDb: (file: string) => {
      const db = actual.openDb(file);
      opened.push(db);
      return db;
    },
  };
});

// Records every shared rcd the worker builds, and its options.
const rcdOptions = vi.hoisted(() => [] as SharedRcdOptions[]);
const rcds = vi.hoisted(() => [] as SharedRcd[]);
vi.mock('./rclone/shared.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./rclone/shared.ts')>();
  return {
    ...actual,
    SharedRcd: class extends actual.SharedRcd {
      constructor(opts: SharedRcdOptions) {
        super(opts);
        rcdOptions.push(opts);
        rcds.push(this);
      }
    },
  };
});

let configDir: string;

beforeEach(async () => {
  opened.length = 0;
  rcdOptions.length = 0;
  rcds.length = 0;
  configDir = await mkdtemp(path.join(tmpdir(), 'aim-app-'));
});
afterEach(async () => {
  for (const db of opened) if (db.sqlite.open) db.sqlite.close();
  await rm(configDir, { recursive: true, force: true });
});

const options = (extra: Partial<WorkerOptions> = {}): WorkerOptions => ({
  configDir,
  port: 0,
  env: { AIM_FAKE_DEVICES: path.join(configDir, 'fake') },
  log: () => {},
  ...extra,
});

async function busyPort(): Promise<{ server: Server; port: number }> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: (server.address() as AddressInfo).port };
}

// A case starts a real worker (migrations, a listening server, child processes): longer than vitest's 5 s on a loaded box.
describe('createWorker start-up failure', { timeout: 20_000 }, () => {
  it('closes the database when the token cannot be read, and a later start works', async () => {
    const tokenPath = path.join(configDir, 'worker.token');
    await mkdir(tokenPath); // a directory where the token file should be
    await expect(createWorker(options())).rejects.toThrow();
    expect(opened).toHaveLength(1);
    expect(opened[0]?.sqlite.open).toBe(false);

    await rm(tokenPath, { recursive: true });
    const worker = await createWorker(options());
    await worker.stop();
    expect(opened[1]?.sqlite.open).toBe(false);
  });

  it('closes the database when the port is taken, and a later start works', async () => {
    const { server, port } = await busyPort();
    try {
      await expect(createWorker(options({ port }))).rejects.toThrow(/EADDRINUSE/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    expect(opened[0]?.sqlite.open).toBe(false);

    const worker = await createWorker(options());
    expect(worker.port).toBeGreaterThan(0);
    await worker.stop();
  });
});

describe('createWorker config folder and instance lock', { timeout: 20_000 }, () => {
  const lockFile = () => path.join(configDir, LOCK_FILE);

  it('releases the lock at stop, and on a start that fails after taking it', async () => {
    const worker = await createWorker(options());
    const lock = JSON.parse(await readFile(lockFile(), 'utf8')) as Record<string, unknown>;
    expect(lock).toMatchObject({ pid: process.pid, started: expect.any(String), token: expect.any(String) });
    // Linux adds the process start time and the boot id; Windows and macOS read neither. Nothing else may appear.
    const extra = Object.entries(lock).filter(([key]) => !['pid', 'started', 'token'].includes(key));
    expect(extra.map(([key]) => key).every((key) => key === 'procStart' || key === 'bootId')).toBe(true);
    expect(extra.every(([, value]) => typeof value === 'string')).toBe(true);
    await worker.stop();
    await expect(readFile(lockFile())).rejects.toMatchObject({ code: 'ENOENT' });

    const { server, port } = await busyPort();
    try {
      await expect(createWorker(options({ port }))).rejects.toThrow(/EADDRINUSE/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    await expect(readFile(lockFile())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses to start, with AlreadyRunning and nothing touched, when a running process holds the lock', async () => {
    await writeFile(lockFile(), JSON.stringify({ pid: process.ppid, started: new Date().toISOString() }));
    const work = path.join(configDir, 'work', '1', 'part.bin');
    await mkdir(path.dirname(work), { recursive: true });
    await writeFile(work, 'in flight');
    await expect(createWorker(options())).rejects.toBeInstanceOf(AlreadyRunning);
    expect(await readFile(work, 'utf8')).toBe('in flight');
    expect(opened).toHaveLength(0); // the database was not even opened
    expect(JSON.parse(await readFile(lockFile(), 'utf8')).pid).toBe(process.ppid);
  });

  it('on Windows saves the list of the folder, reads it back and raises one system.error for an account that should not be on it', async () => {
    const calls: string[][] = [];
    const sid = 'S-1-5-21-1-2-3-1001';
    // whoami prints the account; `icacls <dir> /save <file>` writes the SDDL into <file> as Windows does (UTF-16LE).
    const run = async (cmd: string, args: string[]) => {
      calls.push([path.win32.basename(cmd), ...args]);
      if (args[1] === '/save') await writeFile(args[2]!, Buffer.from(`dir\r\nD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;${sid})(A;OICI;0x1200a9;;;BU)\r\n`, 'utf16le'));
      return { stdout: cmd.endsWith('whoami.exe') ? `"pc\\me","${sid}"\r\n` : '', stderr: '', code: 0 };
    };
    // The fake helper stands in for aim-helper.exe, so the only system.error is the one about the folder.
    const worker = await createWorker(
      options({
        platform: 'win32',
        run,
        helperPath: process.execPath,
        helperSpawn: () => spawnHelper(process.execPath, [FAKE_HELPER]),
        env: { AIM_FAKE_DEVICES: path.join(configDir, 'fake'), AIM_ALLOWED_ROOTS: configDir },
      }),
    );
    try {
      expect(calls.map((c) => c.slice(0, 2))).toEqual([['whoami.exe', '/user'], ['icacls.exe', configDir]]);
      const errors = worker.db.select().from(notificationsTable).all().filter((e) => e.event === 'system.error');
      expect(errors.map((e) => e.body)).toEqual(['The AIM config folder can be read by other accounts: BUILTIN\\Users']);
      await expect(lstat(calls[1]![3]!)).rejects.toMatchObject({ code: 'ENOENT' }); // the temp file is gone
    } finally {
      await worker.stop();
    }
  });
});

describe('createWorker platform', { timeout: 20_000 }, () => {
  it('seeds and registers for the platform it is given: linux (the default) the card reader and the camera, darwin neither', async () => {
    const linux = await createWorker(options());
    try {
      expect(linux.settings.get().sources.map((s) => s.type)).toEqual(['block', 'ptp']);
      expect(linux.plugins.get('source', 'block')).toBeDefined();
      expect(linux.plugins.get('source', 'ptp')).toBeDefined();
    } finally {
      await linux.stop();
    }
    const other = await mkdtemp(path.join(tmpdir(), 'aim-app-darwin-'));
    try {
      const darwin = await createWorker(options({ configDir: other, platform: 'darwin' }));
      try {
        expect(darwin.settings.get().sources).toEqual([]);
        expect(darwin.plugins.get('source', 'block')).toBeUndefined();
        expect(darwin.plugins.get('source', 'ptp')).toBeUndefined();
        expect(darwin.plugins.get('source', 'drop')).toBeDefined();
      } finally {
        await darwin.stop();
      }
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });
});

describe('createWorker migrations folder', { timeout: 20_000 }, () => {
  it('migrates from a provided folder instead of core’s', async () => {
    // A copy with one more migration than core's: the schema version says which folder ran.
    const folder = path.join(configDir, 'migrations');
    await cp(coreMigrationsFolder(), folder, { recursive: true });
    const journalFile = path.join(folder, 'meta', '_journal.json');
    const journal = JSON.parse(await readFile(journalFile, 'utf8')) as { entries: Array<Record<string, unknown>> };
    const tag = '9999_sentinel';
    journal.entries.push({ idx: journal.entries.length, version: '6', when: Date.now(), tag, breakpoints: true });
    await writeFile(journalFile, JSON.stringify(journal));
    await writeFile(path.join(folder, `${tag}.sql`), 'CREATE TABLE `sentinel` (`id` integer);');

    const worker = await createWorker(options({ migrationsFolder: folder }));
    try {
      expect(schemaVersion(worker.db)).toBe(EXPECTED_SCHEMA_VERSION + 1);
    } finally {
      await worker.stop();
    }
  });

  it('runs core’s migrations by default', async () => {
    const worker = await createWorker(options());
    try {
      expect(schemaVersion(worker.db)).toBe(EXPECTED_SCHEMA_VERSION);
    } finally {
      await worker.stop();
    }
  });

  it('finds a migrations folder beside the entry file only when there is one', async () => {
    expect(migrationsBeside(configDir)).toBeUndefined();
    await mkdir(path.join(configDir, 'migrations'));
    expect(migrationsBeside(configDir)).toBe(path.join(configDir, 'migrations'));
  });
});

describe('programFilesGone', () => {
  it('is false while the folder of the worker\'s own code is there and true once it has gone', async () => {
    const folder = path.join(configDir, 'worker-code');
    await mkdir(folder);
    const before = programFilesGone(folder);
    await rm(folder, { recursive: true });
    expect([before, programFilesGone(folder)]).toEqual([false, true]);
  });
});

describe('createWorker rclone rcd', () => {
  it('starts rcd with the worker’s env, not the process’s', async () => {
    const env = { AIM_FAKE_DEVICES: path.join(configDir, 'fake'), PATH: path.join(configDir, 'bin') };
    const worker = await createWorker(options({ env }));
    await worker.stop();
    expect(rcdOptions.map((o) => o.env)).toEqual([env]);
  });

  it('keeps its config under <configDir>/rclone, refreshes it on a settings change and stops it at shutdown', async () => {
    const worker = await createWorker(options());
    expect(rcds).toHaveLength(1);
    const [rcd] = rcds;
    const refresh = vi.spyOn(rcd, 'refresh');
    const stop = vi.spyOn(rcd, 'stop');
    try {
      worker.settings.reload();
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(stop).not.toHaveBeenCalled();
    } finally {
      await worker.stop();
    }
    expect(stop).toHaveBeenCalledTimes(1);
    expect(rcdOptions[0]?.configPath).toBe(path.join(configDir, 'rclone', 'rclone.conf'));
  });
});

describe('createWorker drop folder', () => {
  it('polls the drop folder whatever the other sources, and stops its walker at shutdown', async () => {
    const dropDir = path.join(configDir, 'drop');
    await mkdir(path.join(dropDir, 'phone'), { recursive: true });
    await writeFile(path.join(dropDir, 'phone', 'IMG_0001.JPG'), TINY_JPEG);
    const worker = await createWorker(options({ env: { AIM_DROP_DIR: dropDir }, sources: [] }));
    const stop = vi.spyOn(worker.drop!, 'stop');
    try {
      await worker.drop!.walkNow();
      await worker.devices.pollNow();
      expect(worker.devices.list()).toEqual([expect.objectContaining({ id: 'drop-phone', sourceKind: 'drop', message: 'Settling…' })]);
      expect(stop).not.toHaveBeenCalled();
    } finally {
      await worker.stop();
    }
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("closes the database only once the walker's stop has resolved, a walk in flight ended", async () => {
    const dropDir = path.join(configDir, 'drop');
    await mkdir(dropDir, { recursive: true });
    const worker = await createWorker(options({ env: { AIM_DROP_DIR: dropDir }, sources: [] }));
    const drop = worker.drop!;
    const stop = drop.stop.bind(drop);
    let openWhenStopped: boolean | undefined;
    vi.spyOn(drop, 'stop').mockImplementation(async () => {
      await stop();
      // A turn later: a shutdown that did not wait for this stop has closed the database by then.
      await new Promise((resolve) => setImmediate(resolve));
      openWhenStopped = worker.db.sqlite.open;
    });
    await worker.stop();
    expect(openWhenStopped).toBe(true);
  });

  it('has none while AIM_DROP_DIR is unset', async () => {
    const worker = await createWorker(options());
    await worker.stop();
    expect(worker.drop).toBeUndefined();
  });
});

describe('createWorker drop-in node_modules', () => {
  it('links <config>/plugins/node_modules to the worker’s own node_modules', async () => {
    await mkdir(path.join(configDir, 'plugins'));
    const worker = await createWorker(options());
    await worker.stop();
    const link = path.join(configDir, 'plugins', 'node_modules');
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await realpath(link)).toBe(await realpath(WORKER_MODULES));
  });
});

describe('thumbnailStep', () => {
  it('hands the job’s cancel signal to the thumbnails: once it aborts, none starts', async () => {
    const db = openDb(':memory:');
    migrateDb(db);
    db.insert(volumes).values({ id: 'v1' }).run();
    const jobId = db.insert(jobs).values({ volume_id: 'v1', status: 'running' }).returning({ id: jobs.id }).get().id;
    const relpath = 'DCIM/100MSDCF/DSC00001.JPG';
    const rowid = db.insert(jobFiles).values({ job_id: jobId, relpath, status: 'imported' }).returning({ id: jobFiles.id }).get().id;
    const src = path.join(configDir, 'DSC00001.JPG');
    await writeFile(src, TINY_JPEG);
    const file: MediaFile = { path: src, relpath, size: TINY_JPEG.length, mtime: 0, kind: 'photo', fileRowId: rowid };
    // Thumbnails are on by default.
    const step = thumbnailStep(db, new Bus(), new SettingsStore(db, {}, { log: () => {} }), configDir);
    const thumbOf = () => db.select({ thumb: jobFiles.thumb }).from(jobFiles).where(eq(jobFiles.id, rowid)).get()?.thumb;

    await step(jobId, [file], AbortSignal.abort('Cancelled'));
    expect(thumbOf()).toBe(0);
    expect(db.select({ line: jobLog.line }).from(jobLog).all()).toEqual([{ line: 'Thumbnails stopped by the cancel: 0 of 1 made' }]);

    await step(jobId, [file], new AbortController().signal);
    expect(thumbOf()).toBe(1);
  });
});

describe('createWorker sources', { timeout: 20_000 }, () => {
  beforeEach(() => {
    // No real lsblk or gphoto2: a block source finds no devices, a camera none.
    setRunner(async (cmd) => ({ stdout: cmd === 'lsblk' ? '{"blockdevices":[]}' : '', stderr: '', code: 0 }));
  });
  afterEach(() => {
    setRunner(null);
  });

  const kinds = (worker: Awaited<ReturnType<typeof createWorker>>): string[] => worker.sources.entries().map((e) => e.source.kind);
  const store = (worker: Awaited<ReturnType<typeof createWorker>>, doc: unknown): void => {
    worker.db.update(settingsTable).set({ value: JSON.stringify(doc) }).where(eq(settingsTable.key, 'app')).run();
    worker.settings.reload();
  };

  it('builds the card reader and the camera from a settings document without sources, then the upload source', async () => {
    const worker = await createWorker(options({ env: {} }));
    try {
      expect(kinds(worker)).toEqual(['block', 'ptp', 'upload']);
      expect(worker.sources.entries().map((e) => e.name)).toEqual(['Card reader', 'Camera', 'Upload']);
    } finally {
      await worker.stop();
    }
  });

  it('builds what the stored document lists, and builds again when it is saved', async () => {
    const worker = await createWorker(options({ env: {} }));
    try {
      store(worker, { version: 1, sources: [{ id: 'cards', type: 'block', name: 'USB readers' }] });
      expect(worker.sources.entries().map((e) => [e.instance, e.name])).toEqual([['cards', 'USB readers'], ['upload', 'Upload']]);
      await worker.devices.pollNow();
      store(worker, { version: 1, sources: [] });
      expect(kinds(worker)).toEqual(['upload']);
      store(worker, { version: 1, sources: [{ id: 'off', type: 'block', name: 'Off', enabled: false }, { id: 'drop-1', type: 'drop', name: 'Phone sync', config: { dir: configDir } }] });
      expect(worker.sources.entries().map((e) => e.instance)).toEqual(['drop-1', 'upload']);
    } finally {
      await worker.stop();
    }
  });

  it('restarts the device poll at the saved poll_interval_s when the settings are saved', async () => {
    const worker = await createWorker(options({ env: {} }));
    const start = vi.spyOn(worker.devices, 'start');
    try {
      store(worker, { version: 1, general: { poll_interval_s: 7 } });
      expect(start).toHaveBeenLastCalledWith(7000);
      store(worker, { version: 1, general: { poll_interval_s: 11 } });
      expect(start.mock.calls.map(([ms]) => ms)).toEqual([7000, 11_000]);
    } finally {
      await worker.stop();
    }
  });

  it('lets AIM_FAKE_DEVICES replace the stored instances, and AIM_PTP=1 add the camera beside the fake cards', async () => {
    const fake = await createWorker(options());
    try {
      store(fake, { version: 1, sources: [{ id: 'cards', type: 'block', name: 'USB readers' }] });
      expect(kinds(fake)).toEqual(['fake', 'upload']);
    } finally {
      await fake.stop();
    }
    const both = await createWorker(options({ env: { AIM_FAKE_DEVICES: path.join(configDir, 'fake'), AIM_PTP: '1' } }));
    try {
      expect(kinds(both)).toEqual(['fake', 'ptp', 'upload']);
    } finally {
      await both.stop();
    }
  });

  it('puts the sources given in the options in place of all of them, with the drop folder and the upload source after', async () => {
    const given = { kind: 'weird', poll: async () => [], open: async () => Promise.reject(new Error('unused')) };
    const dropDir = path.join(configDir, 'drop');
    await mkdir(dropDir, { recursive: true });
    const worker = await createWorker(options({ env: { AIM_DROP_DIR: dropDir }, sources: [given] }));
    try {
      expect(kinds(worker)).toEqual(['weird', 'drop', 'upload']);
    } finally {
      await worker.stop();
    }
  });

  it('starts when a plugin source\'s cleanup throws or rejects, reports each once, and polls the other sources', async () => {
    const cleaned: string[] = [];
    const mounting = (name: string, cleanup: () => Promise<void>) => ({
      kind: name,
      poll: async () => [{ id: `${name}-card`, sourceKind: name, sourceInstance: name, label: name }],
      open: async () => Promise.reject(new Error('unused')),
      cleanup: async (log: (line: string) => void) => {
        cleaned.push(name);
        log(`${name} cleaning`);
        await cleanup();
      },
    });
    const caps = { mounts: true, camera: false, cameraFolders: false, removable: false };
    const sources = [
      declared(mounting('rejecting', () => Promise.reject(new Error('stale mount'))), { capabilities: caps }),
      declared({ ...mounting('throwing', async () => undefined), cleanup: () => { throw new Error('sync boom'); } }, { capabilities: caps }),
      declared(mounting('fine', async () => undefined), { capabilities: caps }),
    ];
    const lines: string[] = [];
    const worker = await createWorker(options({ env: {}, sources, log: (line) => lines.push(line) }));
    try {
      await worker.devices.pollNow();
      await worker.notify.drain();
      expect(worker.devices.list().map((d) => d.id).toSorted()).toEqual(['fine-card', 'rejecting-card', 'throwing-card']);
      expect(cleaned.toSorted()).toEqual(['fine', 'rejecting']);
      const errors = worker.db.select().from(notificationsTable).all().filter((e) => e.event === 'system.error');
      expect(errors.map((e) => e.body).toSorted()).toEqual([
        'Source "rejecting" (rejecting): cleanup failed: stale mount',
        'Source "throwing" (throwing): cleanup failed: sync boom',
      ]);
      expect(lines).toContain('Source "rejecting" (rejecting): cleanup failed: stale mount');
    } finally {
      await worker.stop();
    }
  });

  it('reports an instance it cannot build as one system.error, and polls the others', async () => {
    const worker = await createWorker(options({ env: {} }));
    try {
      store(worker, { version: 1, sources: [{ id: 'a', type: 'gone', name: 'Old plugin' }, { id: 'b', type: 'block', name: 'Readers' }] });
      expect(kinds(worker)).toEqual(['block', 'upload']);
      store(worker, { version: 1, sources: [{ id: 'a', type: 'gone', name: 'Old plugin' }, { id: 'b', type: 'block', name: 'Readers' }] });
      await worker.notify.drain();
      const errors = worker.db.select().from(notificationsTable).all().filter((e) => e.event === 'system.error');
      expect(errors.map((e) => e.body)).toEqual(['Source "Old plugin" (gone): unknown source type "gone"']);
    } finally {
      await worker.stop();
    }
  });
});

describe('createWorker settings repairs', { timeout: 20_000 }, () => {
  /** A configuration folder whose stored settings hold an exporter instance the lenient read has to drop. */
  function seedDamaged(): void {
    const db = openDb(path.join(configDir, 'aim.db'));
    migrateDb(db);
    db.insert(settingsTable).values({ key: 'app', value: JSON.stringify({ version: 1, exporters: [{ id: 'nas', name: 'NAS' }] }) }).run();
    db.sqlite.close();
  }
  /** The start's own repair alerts; a worker on a bare machine raises other system errors (a missing tool, say). */
  const systemErrors = (worker: Awaited<ReturnType<typeof createWorker>>): string[] =>
    worker.db.select().from(notificationsTable).all().filter((e) => e.event === 'system.error' && e.body?.startsWith('Settings were repaired')).map((e) => e.body ?? '');
  const healthOf = async (worker: Awaited<ReturnType<typeof createWorker>>): Promise<{ settings_repairs: string[] }> => {
    const res = await fetch(`http://127.0.0.1:${worker.port}/state`, { headers: { Authorization: `Bearer ${worker.token}` } });
    return ((await res.json()) as { health: { settings_repairs: string[] } }).health;
  };

  it('shows the repairs in /state health and raises one system.error for the start', async () => {
    seedDamaged();
    const worker = await createWorker(options({ env: {} }));
    try {
      await worker.notify.drain();
      const [repair, ...otherRepairs] = (await healthOf(worker)).settings_repairs;
      expect(repair?.startsWith("Destination 'NAS' was not in use: ")).toBe(true);
      expect(otherRepairs).toEqual([]);
      expect(systemErrors(worker)).toEqual([`Settings were repaired when AIM started: ${repair}. Add anything dropped again in Settings; a save clears this warning.`]);
      // A reload (every Settings save) is not a start: no second alert, and the owner's fix clears the repairs.
      worker.settings.reload();
      await worker.notify.drain();
      expect(systemErrors(worker)).toHaveLength(1);
      worker.db.update(settingsTable).set({ value: JSON.stringify({ version: 1, exporters: [] }) }).where(eq(settingsTable.key, 'app')).run();
      worker.settings.reload();
      // The reload re-checks health at once; no interval needs to pass.
      await vi.waitFor(async () => expect((await healthOf(worker)).settings_repairs).toEqual([]));
    } finally {
      await worker.stop();
    }
  });

  it('names how many more when several were repaired', async () => {
    const db = openDb(path.join(configDir, 'aim.db'));
    migrateDb(db);
    db.insert(settingsTable).values({ key: 'app', value: JSON.stringify({ version: 1, exporters: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }] }) }).run();
    db.sqlite.close();
    const worker = await createWorker(options({ env: {} }));
    try {
      await worker.notify.drain();
      const [alert, ...others] = systemErrors(worker);
      expect(alert?.startsWith('Settings were repaired when AIM started: Destination ')).toBe(true);
      expect(alert?.endsWith(' (and 2 more). Add anything dropped again in Settings; a save clears this warning.')).toBe(true);
      expect(others).toEqual([]);
    } finally {
      await worker.stop();
    }
  });

  it('raises nothing for settings that needed no repair', async () => {
    const worker = await createWorker(options({ env: {} }));
    try {
      await worker.notify.drain();
      expect((await healthOf(worker)).settings_repairs).toEqual([]);
      expect(systemErrors(worker)).toEqual([]);
    } finally {
      await worker.stop();
    }
  });
});
