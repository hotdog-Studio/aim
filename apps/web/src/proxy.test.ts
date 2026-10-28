import { NextRequest } from 'next/server.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { config, proxy } from './proxy.ts';

const req = (cookie?: string) =>
  new NextRequest('http://localhost/library', { headers: cookie ? { cookie } : {} });

afterEach(() => vi.unstubAllEnvs());

describe('proxy', () => {
  it('redirects to /login without a session cookie', () => {
    const res = proxy(req());
    expect(res.status).toBe(307);
    expect(new URL(res.headers.get('location')!).pathname).toBe('/login');
  });

  it('passes through with a session cookie', () => {
    expect(proxy(req('aim_session=abc')).headers.get('location')).toBeNull();
  });

  it('passes through under AIM_AUTH=off', () => {
    vi.stubEnv('AIM_AUTH', 'off');
    expect(proxy(req()).headers.get('location')).toBeNull();
  });

  it('matches pages but not api, login, setup or assets', () => {
    const re = new RegExp(`^${config.matcher[0]}$`);
    for (const p of ['/', '/library', '/settings/account', '/loginx', '/setup-wizard', '/faviconXico']) expect(re.test(p), p).toBe(true);
    for (const p of ['/api/auth/login', '/api/health', '/login', '/login/', '/login/x', '/setup', '/_next/static/x.js', '/favicon.ico']) {
      expect(re.test(p), p).toBe(false);
    }
  });
});
