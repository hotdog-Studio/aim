import { afterEach, describe, expect, it, vi } from 'vitest';
import { DESKTOP_HEADER, DOOR_HEADER, PROOF_PREFIX, SETUP_CLOSED_MESSAGE, desktopCsrf, desktopProof, isDesktopRequest } from './desktop.ts';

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

// Design 6.7: the door that carries other devices' requests to this web sets `x-aim-door` on everything it forwards; such a request is never the window, even with the
// right secret. Anyone can send the header to the web directly: it only ever takes rights away.
describe('isDesktopRequest and the mark of the door', () => {
  const marked = (value: string, secret: string | null = SECRET): Headers => {
    const headers = new Headers({ [DOOR_HEADER]: value });
    if (secret !== null) headers.set(DESKTOP_HEADER, secret);
    return headers;
  };

  it('names the mark as the door does', () => {
    expect(DOOR_HEADER).toBe('x-aim-door');
  });

  it('is false for a request that carries the mark, with the right secret, whatever the mark holds (empty too)', () => {
    for (const value of ['1', '0', '', 'anything', SECRET]) {
      expect(isDesktopRequest(marked(value), { AIM_DESKTOP_SECRET: SECRET }), JSON.stringify(value)).toBe(false);
    }
  });

  it('is false for the mark sent twice, or in another case, with the right secret', () => {
    const twice = new Headers({ [DESKTOP_HEADER]: SECRET });
    twice.append('X-AIM-Door', '1');
    twice.append('x-aim-door', '1');
    expect(isDesktopRequest(twice, { AIM_DESKTOP_SECRET: SECRET })).toBe(false);
  });

  it('is still true for the right secret without the mark: the mark only takes rights away', () => {
    expect(isDesktopRequest(withHeader(SECRET), { AIM_DESKTOP_SECRET: SECRET })).toBe(true);
  });

  it('is the same through the process environment', async () => {
    const { desktopRequest } = await import('./desktop.ts');
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    expect(desktopRequest(marked('1'))).toBe(false);
    expect(desktopRequest(withHeader(SECRET))).toBe(true);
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

// The shell proves nothing listens in the web's place before it sends the secret (design 6.4): the web answers an HMAC of a nonce.
describe('desktopProof', () => {
  const PROOF_SECRET = 'ab'.repeat(32);
  const NONCE = '0123456789abcdef'.repeat(4);
  // The same vector is in the shell's test (apps/desktop/src/proof.test.ts), computed there independently: the two sides agree on it.
  const VECTOR = 'c10d05d7d00058ae47120d88176e5ce8e0ada8b43b7f4733a035261bdb80125c';

  it('is the HMAC-SHA256 of the fixed prefix and the nonce under the secret, in hex', () => {
    expect(PROOF_PREFIX).toBe('aim-desktop-proof-v1:');
    expect(desktopProof(NONCE, { AIM_DESKTOP_SECRET: PROOF_SECRET })).toBe(VECTOR);
  });

  it('is nothing without the secret: unset or empty', () => {
    for (const env of [{}, { AIM_DESKTOP_SECRET: undefined }, { AIM_DESKTOP_SECRET: '' }]) expect(desktopProof(NONCE, env)).toBeNull();
  });

  it('is nothing for a nonce that is not 32 to 128 hex characters', () => {
    const env = { AIM_DESKTOP_SECRET: PROOF_SECRET };
    for (const nonce of ['', 'abc', 'a'.repeat(31), 'a'.repeat(129), `${'a'.repeat(31)}g`, `${'a'.repeat(32)} `, '../etc/passwd'.padEnd(40, 'a')]) {
      expect(desktopProof(nonce, env), nonce).toBeNull();
    }
    expect(desktopProof('a'.repeat(32), env)).not.toBeNull();
    expect(desktopProof('A'.repeat(128), env)).not.toBeNull();
  });

  it('never contains the secret, and differs by nonce', () => {
    const env = { AIM_DESKTOP_SECRET: PROOF_SECRET };
    const one = desktopProof('a'.repeat(32), env);
    expect(one).not.toContain(PROOF_SECRET);
    expect(one).not.toBe(desktopProof('b'.repeat(32), env));
  });
});
