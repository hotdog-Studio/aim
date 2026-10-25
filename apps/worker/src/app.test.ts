import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { AddressInfo, Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '@aim/core/db';
import { createWorker } from './app.ts';
import type { WorkerOptions } from './app.ts';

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

let configDir: string;

beforeEach(async () => {
  opened.length = 0;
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
