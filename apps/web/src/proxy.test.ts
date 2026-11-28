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

  it('passes through under AIM_AUTH=off for the accepted host', () => {
    vi.stubEnv('AIM_AUTH', 'off');
    vi.stubEnv('AIM_PUBLIC_URL', '');
    expect(proxy(req()).headers.get('location')).toBeNull();
    expect(proxy(req()).status).toBe(200);
  });

  // D9, D45, R750, C5-07: with AIM_PUBLIC_URL set, a page asked for under another Host (a DNS-rebinding page, a LAN address nobody named) is refused.
  it.each([
    ['AIM_AUTH=off', 'AIM_AUTH', 'off'],
    ['an empty AIM_USERNAME', 'AIM_USERNAME', ''],
  ])('answers 403 for a foreign Host with %s once AIM_PUBLIC_URL is set, and passes any Host while it is unset', async (_name, key, value) => {
    vi.stubEnv(key, value);
    const at = (url: string, host?: string) => new NextRequest(url, host ? { headers: { host } } : {});
    vi.stubEnv('AIM_PUBLIC_URL', '');
    for (const anyHost of [at('http://192.168.1.20:8090/library'), at('http://localhost/library', 'nas.lan:8090')]) {
      expect(proxy(anyHost).status).toBe(200);
    }
    vi.stubEnv('AIM_PUBLIC_URL', 'http://192.168.1.20:8090');
    expect(proxy(at('http://192.168.1.20:8090/library')).status).toBe(200);
    for (const foreign of [at('http://localhost:8090/library'), at('http://localhost/library', 'rebind.evil.example')]) {
      const res = proxy(foreign);
      expect(res.status).toBe(403);
      expect(await res.text()).toBe('Host not allowed');
    }
  });

  it('matches pages but not api, login, setup or assets', () => {
    const re = new RegExp(`^${config.matcher[0]}$`);
    for (const p of ['/', '/library', '/settings/account', '/loginx', '/setup-wizard', '/faviconXico', '/icon.svgx', '/icons', '/library/icon.svg']) expect(re.test(p), p).toBe(true);
    for (const p of ['/api/auth/login', '/api/health', '/login', '/login/', '/login/x', '/setup', '/_next/static/x.js', '/favicon.ico', '/icon.svg', '/icon-unread.svg']) {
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
      // C5-03: the site icon is linked from /login and /setup, so a signed-out browser must get the SVG, not a redirect.
      '/icon.svg',
      '/icon.svg?0123abcd',
      '/icon-unread.svg',
      '/_next/static/chunks/app/layout-0123abcd.js',
      '/_next/static/css/0123abcd.css',
      '/_next/static/media/font.woff2',
      // The whole of `/_next/` stays out of the proxy (its static files are linked from /login); the image route itself answers 404 (next.config's `images.unoptimized`).
      '/_next/image?url=%2Fx.png&w=64&q=75',
    ]) {
      expect(runsFor(url), url).toBe(false);
    }
  });
});
