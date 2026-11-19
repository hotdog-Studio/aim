import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateDb, users } from '@aim/core/db';
import { createSession } from '../../server/auth.ts';
import { resetBootstrapForTests } from '../../server/bootstrap.ts';
import { desktopCsrf } from '../../server/desktop.ts';
import { getDb, resetDbForTests } from '../../server/db.ts';

// Design 6.4, D104: what the signed-in layout tells the top bar and the Account section about the app window.
const SECRET = 'layout-per-start-secret';
const jar = vi.hoisted(() => ({ secret: undefined as string | undefined, token: undefined as string | undefined }));
vi.mock('next/headers.js', () => ({
  cookies: () =>
    Promise.resolve({ get: (name: string) => (name === 'aim_session' && jar.token ? { name, value: jar.token } : undefined) }),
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
const { default: AppLayout } = await import('./layout.tsx');
const { TopBar } = await import('../../components/TopBar.tsx');
const { WindowProvider } = await import('../../components/WindowContext.tsx');

let configDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(path.join(tmpdir(), 'aim-web-layout-'));
  vi.stubEnv('AIM_CONFIG_DIR', configDir);
  resetDbForTests();
  resetBootstrapForTests();
  migrateDb(getDb());
  jar.secret = undefined;
  jar.token = undefined;
});

afterEach(async () => {
  resetDbForTests();
  resetBootstrapForTests();
  vi.unstubAllEnvs();
  await rm(configDir, { recursive: true, force: true });
});

/** Every element of the tree whose type is `type`, depth first. */
function find(node: unknown, type: unknown): { props: Record<string, unknown> }[] {
  if (Array.isArray(node)) return node.flatMap((n) => find(n, type));
  if (!React.isValidElement<{ children?: unknown }>(node)) return [];
  const own = node.type === type ? [node as unknown as { props: Record<string, unknown> }] : [];
  return [...own, ...find(node.props.children, type)];
}

describe('the signed-in layout for the app window', () => {
  it('shows no user name in the top bar, offers the browser sign-in to the page and carries the process CSRF token', async () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    jar.secret = SECRET;
    const tree = await AppLayout({ children: <p>page</p> });
    expect(find(tree, TopBar)[0]!.props.username).toBeNull();
    expect(find(tree, WindowProvider)[0]!.props.browserUsername).toBeNull();
    expect(find(tree, 'meta')[0]!.props.content).toBe(desktopCsrf());
  });

  it('names the browser user once one exists', async () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    jar.secret = SECRET;
    getDb().insert(users).values({ username: 'admin', password_hash: 'x', created_at: new Date().toISOString() }).run();
    expect(find(await AppLayout({ children: null }), WindowProvider)[0]!.props.browserUsername).toBe('admin');
  });

  it('is what it was under AIM_AUTH=off, with the secret configured and sent: the anonymous user, no window', async () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    vi.stubEnv('AIM_AUTH', 'off');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    jar.secret = SECRET;
    const tree = await AppLayout({ children: null });
    expect(find(tree, TopBar)[0]!.props).toMatchObject({ username: 'anonymous', loginDisabled: true });
    expect(find(tree, WindowProvider)[0]!.props.browserUsername).toBeUndefined();
  });

  it('is the browser layout with the variable set and NO header: a redirect without a session, the user name with one', async () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    await expect(AppLayout({ children: null })).rejects.toThrow('REDIRECT:/setup');
    const id = getDb()
      .insert(users)
      .values({ username: 'admin', password_hash: 'x', created_at: new Date().toISOString() })
      .returning({ id: users.id })
      .get().id;
    await expect(AppLayout({ children: null })).rejects.toThrow('REDIRECT:/login');
    jar.token = (await createSession(getDb(), id, { remember: false })).token;
    jar.secret = 'wrong';
    const tree = await AppLayout({ children: null });
    expect(find(tree, TopBar)[0]!.props).toMatchObject({ username: 'admin', loginDisabled: false });
    expect(find(tree, WindowProvider)[0]!.props.browserUsername).toBeUndefined();
    expect(find(tree, 'meta')[0]!.props.content).not.toBe(desktopCsrf());
  });

  it('puts the secret nowhere in what the layout hands the page, for the window or a browser', async () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    jar.secret = SECRET;
    const forWindow = JSON.stringify(await AppLayout({ children: <p>page</p> }));
    expect(forWindow).toContain('page');
    expect(forWindow).not.toContain(SECRET);
    expect(forWindow).toContain(desktopCsrf());
  });
});
