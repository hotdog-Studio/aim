import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateDb, users } from '@aim/core/db';
import { resetBootstrapForTests } from '../../server/bootstrap.ts';
import { SETUP_CLOSED_MESSAGE } from '../../server/desktop.ts';
import { getDb, resetDbForTests } from '../../server/db.ts';

// Design 6.4, D104: the setup page is closed to a browser while the shell's secret is configured, and neither page
// is shown to the app window.
const SECRET = 'pages-per-start-secret';
const jar = vi.hoisted(() => ({ secret: undefined as string | undefined }));
vi.mock('next/headers.js', () => ({
  cookies: () => Promise.resolve({ get: () => undefined }),
  headers: () => Promise.resolve(new Headers(jar.secret === undefined ? {} : { 'x-aim-desktop': jar.secret })),
}));
vi.mock('next/navigation.js', () => ({
  redirect: (to: string): never => {
    throw new Error(`REDIRECT:${to}`);
  },
}));
vi.mock('next/server.js', () => ({ connection: () => Promise.resolve() }));

// The project's tsconfig keeps JSX for Next's compiler; vitest's classic transform wants React in scope.
(globalThis as { React?: unknown }).React = React;
const { default: SetupPage } = await import('./setup/page.tsx');
const { default: LoginPage } = await import('./login/page.tsx');

let configDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(path.join(tmpdir(), 'aim-web-authpages-'));
  vi.stubEnv('AIM_CONFIG_DIR', configDir);
  resetDbForTests();
  resetBootstrapForTests();
  migrateDb(getDb());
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
const html = async (page: () => Promise<unknown>): Promise<string> =>
  renderToStaticMarkup((await page()) as Parameters<typeof renderToStaticMarkup>[0]);

describe('the setup page', () => {
  it('is the form while the variable is unset, whatever header a request carries', async () => {
    jar.secret = SECRET;
    const markup = await html(SetupPage);
    expect(markup).toContain('Confirm password');
    expect(markup).not.toContain(SETUP_CLOSED_MESSAGE);
  });

  it('says where to set a password, with no form, to a browser while the secret is configured', async () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    const markup = await html(SetupPage);
    expect(markup).toContain('Set a password in the AIM app: Settings, Account');
    expect(markup).not.toContain('<form');
    expect(markup).not.toContain(SECRET);
    jar.secret = 'wrong';
    expect(await html(SetupPage)).toContain(SETUP_CLOSED_MESSAGE);
  });

  it('sends the app window to its first page', async () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    jar.secret = SECRET;
    await expect(SetupPage()).rejects.toThrow('REDIRECT:/');
  });

  it('keeps sending a browser to /login once a user exists, closed or not', async () => {
    addUser();
    await expect(SetupPage()).rejects.toThrow('REDIRECT:/login');
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    await expect(SetupPage()).rejects.toThrow('REDIRECT:/login');
  });
});

describe('the login page', () => {
  it('sends the app window to its first page, before and after a user exists', async () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    jar.secret = SECRET;
    await expect(LoginPage()).rejects.toThrow('REDIRECT:/');
    addUser();
    await expect(LoginPage()).rejects.toThrow('REDIRECT:/');
  });

  it('is what it was for a browser: the form once a user exists, /setup before', async () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    await expect(LoginPage()).rejects.toThrow('REDIRECT:/setup');
    addUser();
    expect(await html(LoginPage)).toContain('Remember me');
  });
});
