import { afterEach, describe, expect, it, vi } from 'vitest';
import { DESKTOP_HEADER, SETUP_CLOSED_MESSAGE, desktopCsrf, isDesktopRequest } from './desktop.ts';

const SECRET = 'b7e2f0c4a91d4c3e8a55';
const withHeader = (value: string | null): Headers => new Headers(value === null ? {} : { [DESKTOP_HEADER]: value });

afterEach(() => vi.unstubAllEnvs());

// Design 6.4, D104: the shell's per-start secret, in the environment and as a header on every window request.
describe('isDesktopRequest', () => {
  it('is true only for the header that equals the secret', () => {
    expect(isDesktopRequest(withHeader(SECRET), { AIM_DESKTOP_SECRET: SECRET })).toBe(true);
  });

  it('is false for a wrong header, an empty one, none, one of another length, a prefix and a longer value', () => {
    const env = { AIM_DESKTOP_SECRET: SECRET };
    for (const given of ['wrong', '', null, SECRET.slice(0, -1), `${SECRET}x`, SECRET.toUpperCase()]) {
      expect(isDesktopRequest(withHeader(given), env), String(given)).toBe(false);
    }
  });

  it('is false for a header sent twice, even when both copies are right', () => {
    const twice = new Headers();
    twice.append(DESKTOP_HEADER, SECRET);
    twice.append(DESKTOP_HEADER, SECRET);
    expect(isDesktopRequest(twice, { AIM_DESKTOP_SECRET: SECRET })).toBe(false);
  });

  it('is false whenever the variable is unset or empty, whatever the header holds', () => {
    for (const env of [{}, { AIM_DESKTOP_SECRET: undefined }, { AIM_DESKTOP_SECRET: '' }]) {
      for (const given of [SECRET, '', 'undefined', null]) expect(isDesktopRequest(withHeader(given), env)).toBe(false);
    }
  });

  it('reads nothing but the header and the variable (design 6.4: not AIM_DESKTOP, not the address)', () => {
    const req = new Headers({ host: '127.0.0.1:8000', 'x-forwarded-for': '127.0.0.1' });
    expect(isDesktopRequest(req, { AIM_DESKTOP: '1', AIM_DESKTOP_SECRET: SECRET })).toBe(false);
    expect(isDesktopRequest(withHeader(SECRET), { AIM_DESKTOP: '0', AIM_DESKTOP_SECRET: SECRET })).toBe(true);
  });

  it('is the same request in the process environment', async () => {
    const { desktopRequest } = await import('./desktop.ts');
    expect(desktopRequest(withHeader(SECRET))).toBe(false);
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    expect(desktopRequest(withHeader(SECRET))).toBe(true);
    expect(desktopRequest(withHeader('nope'))).toBe(false);
  });
});

describe('desktopCsrf', () => {
  it('is one random token for the whole process, not the login-off constant', () => {
    const token = desktopCsrf();
    expect(token).toMatch(/^[\w-]{43}$/);
    expect(token).not.toBe('off');
    expect(desktopCsrf()).toBe(token);
  });
});

describe('SETUP_CLOSED_MESSAGE', () => {
  it('names the place in the app where the password is set', () => {
    expect(SETUP_CLOSED_MESSAGE).toBe('Set a password in the AIM app: Settings, Account');
  });
});
