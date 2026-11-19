import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateDb, users } from '@aim/core/db';
import { resetBootstrapForTests } from '../../server/bootstrap.ts';
import { desktopCsrf } from '../../server/desktop.ts';
import { getDb, resetDbForTests } from '../../server/db.ts';

// Design 6.4, D104: what the signed-in layout tells the top bar and the Account section about the app window.
const SECRET = 'layout-per-start-secret';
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
});
