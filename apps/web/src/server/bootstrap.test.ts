import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateDb } from '@aim/core/db';
import { IGNORED_PUBLIC_URL_WARNING } from '@aim/core/notifications';
import { bootstrap, resetBootstrapForTests } from './bootstrap.ts';
import { getDb, resetDbForTests } from './db.ts';

let configDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(path.join(tmpdir(), 'aim-web-bootstrap-'));
  vi.stubEnv('AIM_CONFIG_DIR', configDir);
  vi.stubEnv('AIM_AUTH', undefined);
  vi.stubEnv('AIM_USERNAME', undefined);
  resetDbForTests();
  resetBootstrapForTests();
  migrateDb(getDb());
});

afterEach(async () => {
  resetDbForTests();
  resetBootstrapForTests();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(configDir, { recursive: true, force: true });
});

describe('bootstrap', () => {
  it('warns once with the fixed text for an ignored AIM_PUBLIC_URL, never echoing the value (it may hold a password)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubEnv('AIM_PUBLIC_URL', 'user:s3cret@aim.lan:8090');
    await bootstrap();
    await bootstrap();
    expect(warn.mock.calls).toEqual([[IGNORED_PUBLIC_URL_WARNING]]);
    expect(String(warn.mock.calls[0]?.[0])).not.toContain('s3cret');
  });

  it('says nothing about AIM_PUBLIC_URL when it is unset or a full address', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubEnv('AIM_PUBLIC_URL', 'https://aim.example.com');
    await bootstrap();
    expect(warn).not.toHaveBeenCalled();
    resetBootstrapForTests();
    vi.stubEnv('AIM_PUBLIC_URL', '');
    await bootstrap();
    expect(warn).not.toHaveBeenCalled();
  });
});
