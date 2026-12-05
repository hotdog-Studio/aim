import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXPECTED_SCHEMA_VERSION, migrateDb, openDb } from '@aim/core/db';
import { firstMigrations } from '@test/helpers/migrations.ts';
import { getDb, resetDbForTests } from '../../../server/db.ts';
import { GET, runtime } from './route.ts';

const noParams = { params: Promise.resolve({}) };
const health = () => GET(new Request('http://localhost/api/health'), noParams);

let configDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(path.join(tmpdir(), 'aim-web-'));
  vi.stubEnv('AIM_CONFIG_DIR', configDir);
  resetDbForTests();
});

afterEach(async () => {
  resetDbForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(configDir, { recursive: true, force: true });
});

/** What the worker does at start-up: its own connection runs the migrations. */
function migrateAsWorker(file = path.join(configDir, 'aim.db'), migrationsFolder?: string): void {
  const worker = openDb(file);
  try {
    migrateDb(worker, migrationsFolder === undefined ? undefined : { migrationsFolder });
  } finally {
    worker.sqlite.close();
  }
}

describe('GET /api/health', () => {
  it('runs on the nodejs runtime', () => {
    expect(runtime).toBe('nodejs');
  });

  it('is 503 migrating against an un-migrated database', async () => {
    const res = await health();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      status: 'migrating',
      schema: 0,
      expected: EXPECTED_SCHEMA_VERSION,
    });
  });

  it('is 503 migrating while the schema is behind, until the worker has applied the rest', async () => {
    expect(EXPECTED_SCHEMA_VERSION).toBeGreaterThan(1); // so that a strict prefix applies something
    // The worker part-way through: core's migrations but the newest.
    migrateAsWorker(path.join(configDir, 'aim.db'), firstMigrations(EXPECTED_SCHEMA_VERSION - 1, configDir));
    const res = await health();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      status: 'migrating',
      schema: EXPECTED_SCHEMA_VERSION - 1,
      expected: EXPECTED_SCHEMA_VERSION,
    });
    migrateAsWorker();
    expect(await (await health()).json()).toMatchObject({ status: 'ok', schema: EXPECTED_SCHEMA_VERSION });
  });

  it('is 200 ok with the build version once the worker has migrated', async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_VERSION', '1.3.4');
    expect((await health()).status).toBe(503);
    migrateAsWorker();
    const res = await health();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'ok',
      version: '1.3.4',
      schema: EXPECTED_SCHEMA_VERSION,
    });
  });

  it("reports version 'dev' when the build sets none", async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_VERSION', '');
    migrateAsWorker();
    expect(await (await health()).json()).toMatchObject({ status: 'ok', version: 'dev' });
  });
});

describe('GET /api/health before the worker has made the config folder', () => {
  let missing: string;

  beforeEach(() => {
    // The first start of a fresh per-user install: the worker owns the folder and has not made it yet.
    missing = path.join(configDir, 'not-yet', 'config');
    vi.stubEnv('AIM_CONFIG_DIR', missing);
  });

  it('is 503 starting, logs nothing, and leaves the folder alone', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await health();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: 'starting' });
    expect(logged).not.toHaveBeenCalled();
    expect(existsSync(path.dirname(missing))).toBe(false);
    expect(existsSync(missing)).toBe(false);
  });

  it('asks again each time: once the folder is there it answers as before', async () => {
    expect((await health()).status).toBe(503);
    await mkdir(missing, { recursive: true });
    expect(await (await health()).json()).toMatchObject({ status: 'migrating', schema: 0 });
    migrateAsWorker(path.join(missing, 'aim.db'));
    expect((await health()).status).toBe(200);
  });

  it('still logs a database that is there but cannot be opened, and answers 500', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await mkdir(path.join(missing, 'aim.db'), { recursive: true }); // a folder where the file should be
    const res = await health();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal error' });
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged.mock.calls[0]![0]).toBeInstanceOf(Error);
  });
});

describe('getDb', () => {
  it('opens <configDir>/aim.db once and never migrates it', () => {
    const db = getDb();
    expect(getDb()).toBe(db);
    expect(db.sqlite.name).toBe(path.join(configDir, 'aim.db'));
    expect(db.sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(
      db.sqlite.prepare("select count(*) as n from sqlite_master where type = 'table'").get(),
    ).toEqual({ n: 0 });
  });

  it('resetDbForTests closes the connection and points the next getDb at the given path', async () => {
    const first = getDb();
    const other = path.join(configDir, 'other.db');
    migrateAsWorker(other);
    resetDbForTests(other);
    expect(first.sqlite.open).toBe(false);
    expect(getDb().sqlite.name).toBe(other);
    expect((await health()).status).toBe(200);
  });
});
