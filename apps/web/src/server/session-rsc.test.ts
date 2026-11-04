import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateDb, sessions, users } from '@aim/core/db';
import { createSession, userCount } from './auth.ts';
import { resetBootstrapForTests } from './bootstrap.ts';
import { getDb, resetDbForTests } from './db.ts';

const jar = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock('next/headers.js', () => ({
  cookies: () =>
    Promise.resolve({
      get: (name: string) => (name === 'aim_session' && jar.token ? { name, value: jar.token } : undefined),
    }),
}));
vi.mock('next/navigation.js', () => ({
  redirect: (to: string): never => {
    throw new Error(`REDIRECT:${to}`);
  },
}));

const { requireSessionRSC, setupAvailable } = await import('./session-rsc.ts');

let configDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(path.join(tmpdir(), 'aim-web-rsc-'));
  vi.stubEnv('AIM_CONFIG_DIR', configDir);
  resetDbForTests();
  resetBootstrapForTests();
  migrateDb(getDb());
  jar.token = undefined;
});

afterEach(async () => {
  resetDbForTests();
  resetBootstrapForTests();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(configDir, { recursive: true, force: true });
});

function addUser(): number {
  return getDb()
    .insert(users)
    .values({ username: 'admin', password_hash: 'x', created_at: new Date().toISOString() })
    .returning({ id: users.id })
    .get().id;
}

describe('session-rsc', () => {
  it('resolves a valid cookie without sliding the expiry', async () => {
    const old = new Date(Date.now() - 30 * 60_000);
    const s = await createSession(getDb(), addUser(), { remember: false, now: old });
    jar.token = s.token;
    const info = await requireSessionRSC();
    expect(info.user.username).toBe('admin');
    expect(info.slid).toBe(false);
    expect(getDb().select().from(sessions).get()!.expires_at).toBe(s.expiresAt);
  });

  it('returns the anonymous user under AIM_AUTH=off', async () => {
    vi.stubEnv('AIM_AUTH', 'off');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect((await requireSessionRSC()).user).toEqual({ id: 0, username: 'anonymous' });
  });

  it('bootstraps itself: the AIM_USERNAME user exists even under AIM_AUTH=off, which never asks setupAvailable (R47)', async () => {
    vi.stubEnv('AIM_AUTH', 'off');
    vi.stubEnv('AIM_USERNAME', 'envuser');
    vi.stubEnv('AIM_PASSWORD', 'env password 1');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(requireSessionRSC()).resolves.toMatchObject({ user: { id: 0, username: 'anonymous' } });
    expect(await userCount(getDb())).toBe(1);
  });

  it('redirects to /setup when there are no users', async () => {
    await expect(requireSessionRSC()).rejects.toThrow('REDIRECT:/setup');
  });

  it('redirects to /login when users exist and the cookie is missing or unknown', async () => {
    addUser();
    await expect(requireSessionRSC()).rejects.toThrow('REDIRECT:/login');
    jar.token = 'unknown';
    await expect(requireSessionRSC()).rejects.toThrow('REDIRECT:/login');
  });

  it('setupAvailable is true only while there are no users', async () => {
    expect(await setupAvailable()).toBe(true);
    addUser();
    expect(await setupAvailable()).toBe(false);
  });
});
