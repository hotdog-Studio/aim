import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateDb, users } from '@aim/core/db';
import { resetBootstrapForTests } from '../../../server/bootstrap.ts';
import { getDb, resetDbForTests } from '../../../server/db.ts';

// Design 6.4, D104: the settings page reads the session's user through signedInUser, which the window's session answers null.
const SECRET = 'settings-per-start-secret';
vi.mock('next/headers.js', () => ({
  cookies: () => Promise.resolve({ get: () => undefined }),
  headers: () => Promise.resolve(new Headers({ 'x-aim-desktop': SECRET })),
}));
vi.mock('next/navigation.js', () => ({
  redirect: (to: string): never => {
    throw new Error(`REDIRECT:${to}`);
  },
}));
vi.mock('next/server.js', () => ({ connection: () => Promise.resolve() }));
vi.mock('../../../server/settings.ts', () => ({ settingsForPage: () => Promise.resolve(null) }));
vi.mock('../../../server/dashboard.ts', () => ({
  settingsHealth: () => Promise.resolve({ deliveries: [], repairs: [], tools: [], toolsChecked: true }),
}));

// The project's tsconfig keeps JSX for Next's compiler; vitest's classic transform wants React in scope.
(globalThis as { React?: unknown }).React = React;
const { default: SettingsRoute } = await import('./page.tsx');
const { AccountSection } = await import('../../../components/settings/AccountSection.tsx');

let configDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(path.join(tmpdir(), 'aim-web-settingspage-'));
  vi.stubEnv('AIM_CONFIG_DIR', configDir);
  resetDbForTests();
  resetBootstrapForTests();
  migrateDb(getDb());
});

afterEach(async () => {
  resetDbForTests();
  resetBootstrapForTests();
  vi.unstubAllEnvs();
  await rm(configDir, { recursive: true, force: true });
});

describe('the settings page for the app window', () => {
  it('renders the Account section with no user name and no AIM_USERNAME warning, without reading a user', async () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    vi.stubEnv('AIM_USERNAME', undefined);
    vi.stubEnv('AIM_AUTH', undefined);
    const tree = (await SettingsRoute()) as React.ReactElement<{ children: React.ReactElement[] }>;
    const account = React.Children.toArray(tree.props.children).find(
      (c): c is React.ReactElement<{ username: string; envUser: boolean }> => React.isValidElement(c) && c.type === AccountSection,
    );
    expect(account?.props).toMatchObject({ username: '', envUser: false });
  });

  it("tells the window the browser sign-in's account is the AIM_USERNAME one, which the environment resets at each start", async () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    vi.stubEnv('AIM_AUTH', undefined);
    getDb().insert(users).values({ username: 'envuser', password_hash: 'x', created_at: new Date().toISOString() }).run();
    const propsFor = async (): Promise<unknown> => {
      const tree = (await SettingsRoute()) as React.ReactElement<{ children: React.ReactElement[] }>;
      const account = React.Children.toArray(tree.props.children).find(
        (c): c is React.ReactElement<{ username: string; envUser: boolean }> => React.isValidElement(c) && c.type === AccountSection,
      );
      return account?.props;
    };
    vi.stubEnv('AIM_USERNAME', 'envuser');
    vi.stubEnv('AIM_PASSWORD', 'env password 1');
    expect(await propsFor()).toMatchObject({ username: '', envUser: true });
    vi.stubEnv('AIM_USERNAME', 'someone-else');
    expect(await propsFor()).toMatchObject({ username: '', envUser: false });
  });
});
