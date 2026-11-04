import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server.js';
import { NextRequest } from 'next/server.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import nextConfig from '../next.config.ts';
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

  // The matcher as Next compiles and applies it (the build's static assets, RSC and prefetch
  // requests carry query strings and headers the regex above never sees).
  it("runs, by Next's own matching, for pages and their RSC requests but not for api, login, setup or the build's assets", () => {
    const runsFor = (url: string, headers: Record<string, string> = {}) =>
      unstable_doesMiddlewareMatch({ config, nextConfig, url: `http://localhost${url}`, headers });
    const pages = ['/', '/jobs', '/jobs/12', '/jobs?status=failed', '/cards', '/settings', '/loginx', '/setup-wizard'];
    for (const url of pages) expect(runsFor(url), url).toBe(true);
    expect(runsFor('/jobs/12?_rsc=1x2y3', { rsc: '1' }), 'an RSC navigation').toBe(true);
    expect(runsFor('/settings', { 'next-router-prefetch': '1', rsc: '1' }), 'a prefetch').toBe(true);
    for (const url of [
      '/api/state',
      '/api/auth/login',
      '/api/thumbs/3',
      '/login',
      '/login?next=%2Fjobs',
      '/setup',
      '/favicon.ico',
      '/_next/static/chunks/app/layout-0123abcd.js',
      '/_next/static/css/0123abcd.css',
      '/_next/static/media/font.woff2',
      '/_next/image?url=%2Fx.png&w=64&q=75',
    ]) {
      expect(runsFor(url), url).toBe(false);
    }
  });
});
