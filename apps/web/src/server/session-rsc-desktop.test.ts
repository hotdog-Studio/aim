import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateDb, users } from '@aim/core/db';
import { signedInUser } from './auth.ts';
import { resetBootstrapForTests } from './bootstrap.ts';
import { DESKTOP_HEADER, desktopCsrf } from './desktop.ts';
import { getDb, resetDbForTests } from './db.ts';

const SECRET = 'rsc-per-start-secret';
const jar = vi.hoisted(() => ({ token: undefined as string | undefined, secret: undefined as string | undefined }));
vi.mock('next/headers.js', () => ({
  cookies: () =>
    Promise.resolve({
      get: (name: string) => (name === 'aim_session' && jar.token ? { name, value: jar.token } : undefined),
    }),
  headers: () => Promise.resolve(new Headers(jar.secret === undefined ? {} : { 'x-aim-desktop': jar.secret })),
}));
vi.mock('next/navigation.js', () => ({
  redirect: (to: string): never => {
    throw new Error(`REDIRECT:${to}`);
  },
}));

const { requireSessionRSC, setupAvailable } = await import('./session-rsc.ts');

let configDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(path.join(tmpdir(), 'aim-web-rsc-desktop-'));
  vi.stubEnv('AIM_CONFIG_DIR', configDir);
  resetDbForTests();
  resetBootstrapForTests();
  migrateDb(getDb());
  jar.token = undefined;
  jar.secret = undefined;
});

afterEach(async () => {
  resetDbForTests();
  resetBootstrapForTests();
  vi.unstubAllEnvs();
  await rm(configDir, { recursive: true, force: true });
});

const addUser = (): void => {
  getDb().insert(users).values({ username: 'admin', password_hash: 'x', created_at: new Date().toISOString() }).run();
};

describe('requireSessionRSC for the app window (design 6.4, D104)', () => {
  it('signs a page request with the secret in with no user, before any user exists and after', async () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    jar.secret = SECRET;
    const first = await requireSessionRSC();
    expect(signedInUser(first)).toBeNull();
    expect(first.csrf).toBe(desktopCsrf());
    addUser();
    expect(signedInUser(await requireSessionRSC())).toBeNull();
  });

  it('sends a request with a wrong or no secret where it went before: /setup, then /login', async () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    jar.secret = 'wrong';
    await expect(requireSessionRSC()).rejects.toThrow('REDIRECT:/setup');
    jar.secret = undefined;
    await expect(requireSessionRSC()).rejects.toThrow('REDIRECT:/setup');
    addUser();
    await expect(requireSessionRSC()).rejects.toThrow('REDIRECT:/login');
  });

  it('treats the header as an ordinary request while the variable is unset', async () => {
    jar.secret = SECRET;
    expect(DESKTOP_HEADER).toBe('x-aim-desktop');
    await expect(requireSessionRSC()).rejects.toThrow('REDIRECT:/setup');
    expect(await setupAvailable()).toBe(true);
  });

  it('keeps AIM_AUTH=off as it is: the anonymous session', async () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    vi.stubEnv('AIM_AUTH', 'off');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    jar.secret = SECRET;
    expect((await requireSessionRSC()).user).toEqual({ id: 0, username: 'anonymous' });
  });
});
