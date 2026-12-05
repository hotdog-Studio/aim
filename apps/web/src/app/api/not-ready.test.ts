import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, resetDbForTests } from '../../server/db.ts';
import { DatabaseNotReadyError } from '../../server/errors.ts';
import { GET as getJobs } from './jobs/route.ts';
import { GET as getNotifications } from './notifications/route.ts';

// The first start of a fresh per-user install: the web is up before the worker has made the config folder.
let root: string;
let missing: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'aim-web-notready-'));
  missing = path.join(root, 'config');
  vi.stubEnv('AIM_CONFIG_DIR', missing);
  vi.stubEnv('AIM_AUTH', 'off');
  resetDbForTests();
});

afterEach(async () => {
  resetDbForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('a route that reads the database before the worker has made its folder', () => {
  it.each([
    ['/api/jobs', getJobs],
    ['/api/notifications', getNotifications],
  ])('%s answers 503 and logs nothing', async (url, route) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await route(new Request(`http://localhost${url}`), { params: Promise.resolve({}) });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'AIM is starting' });
    expect(logged).not.toHaveBeenCalled();
  });

  it('getDb throws the typed error, and neither the folder nor the file is made by the web', () => {
    expect(() => getDb()).toThrow(DatabaseNotReadyError);
    expect(existsSync(missing)).toBe(false);
    expect(existsSync(path.join(missing, 'aim.db'))).toBe(false);
  });
});
