import { NextRequest } from 'next/server.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DESKTOP_HEADER, DOOR_HEADER } from './server/desktop.ts';
import { proxy } from './proxy.ts';

// Design 6.4, D104: the app window's request needs no session cookie.
const SECRET = 'proxy-per-start-secret';
const req = (headers: Record<string, string> = {}) => new NextRequest('http://127.0.0.1:8000/jobs', { headers });
const toLogin = (res: Response): boolean => res.status === 307 && new URL(res.headers.get('location')!).pathname === '/login';

afterEach(() => vi.unstubAllEnvs());

describe('proxy and the app window', () => {
  it('lets a request with the secret through without a cookie', () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    const res = proxy(req({ [DESKTOP_HEADER]: SECRET }));
    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
  });

  it('sends a wrong, empty or missing secret to /login as before', () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    for (const headers of [{ [DESKTOP_HEADER]: 'wrong' }, { [DESKTOP_HEADER]: '' }, {}] as Record<string, string>[]) {
      expect(toLogin(proxy(req(headers))), JSON.stringify(headers)).toBe(true);
    }
  });

  it('sends a header sent twice to /login, even when both copies are right', () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    const twice = new Headers();
    twice.append(DESKTOP_HEADER, SECRET);
    twice.append(DESKTOP_HEADER, SECRET);
    expect(toLogin(proxy(new NextRequest('http://127.0.0.1:8000/jobs', { headers: twice })))).toBe(true);
  });

  it('sends a request that carries the mark of the door to /login even with the right secret (design 6.7: it came from another device)', () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    for (const mark of ['1', '0', '']) {
      expect(toLogin(proxy(req({ [DESKTOP_HEADER]: SECRET, [DOOR_HEADER]: mark }))), JSON.stringify(mark)).toBe(true);
    }
  });

  it('treats the header as nothing while the variable is unset or empty', () => {
    expect(toLogin(proxy(req({ [DESKTOP_HEADER]: SECRET })))).toBe(true);
    vi.stubEnv('AIM_DESKTOP_SECRET', '');
    expect(toLogin(proxy(req({ [DESKTOP_HEADER]: '' })))).toBe(true);
  });

  it('keeps a session cookie working while the secret is configured', () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    expect(proxy(req({ cookie: 'aim_session=abc' })).status).toBe(200);
  });
});
