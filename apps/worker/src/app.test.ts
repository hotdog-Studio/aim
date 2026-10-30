import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { AddressInfo, Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXPECTED_SCHEMA_VERSION, schemaVersion } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { createWorker, migrationsBeside } from './app.ts';
import type { WorkerOptions } from './app.ts';
import type { SharedRcdOptions } from './rclone/shared.ts';

const CORE_MIGRATIONS = path.join(import.meta.dirname, '..', '..', '..', 'packages', 'core', 'migrations');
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

// Records the options of every shared rcd the worker builds.
const rcdOptions = vi.hoisted(() => [] as SharedRcdOptions[]);
vi.mock('./rclone/shared.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./rclone/shared.ts')>();
  return {
    ...actual,
    SharedRcd: class extends actual.SharedRcd {
      constructor(opts: SharedRcdOptions) {
        super(opts);
        rcdOptions.push(opts);
      }
    },
  };
});

let configDir: string;

beforeEach(async () => {
  opened.length = 0;
  rcdOptions.length = 0;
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

describe('createWorker start-up failure', () => {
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

describe('createWorker migrations folder', () => {
  it('migrates from a provided folder instead of core’s', async () => {
    // A copy holding only the first migration: the schema version says which folder ran.
    const folder = path.join(configDir, 'migrations');
    await cp(CORE_MIGRATIONS, folder, { recursive: true });
    const journalFile = path.join(folder, 'meta', '_journal.json');
    const journal = JSON.parse(await readFile(journalFile, 'utf8')) as { entries: unknown[] };
    await writeFile(journalFile, JSON.stringify({ ...journal, entries: journal.entries.slice(0, 1) }));

    const worker = await createWorker(options({ migrationsFolder: folder }));
    try {
      expect(schemaVersion(worker.db)).toBe(1);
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

describe('createWorker rclone rcd', () => {
  it('starts rcd with the worker’s env, not the process’s', async () => {
    const env = { AIM_FAKE_DEVICES: path.join(configDir, 'fake'), PATH: path.join(configDir, 'bin') };
    const worker = await createWorker(options({ env }));
    await worker.stop();
    expect(rcdOptions.map((o) => o.env)).toEqual([env]);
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
