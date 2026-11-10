import { afterEach, describe, expect, it, vi } from 'vitest';
import { hostAllowed, originAllowed } from './host-guard.ts';

afterEach(() => vi.unstubAllEnvs());

// D9, C5-07: with the login off, only AIM_PUBLIC_URL's host (localhost when unset) may reach the app.
describe('hostAllowed', () => {
  it('accepts localhost, 127.0.0.1 and [::1] on any port when AIM_PUBLIC_URL is unset', () => {
    vi.stubEnv('AIM_PUBLIC_URL', '');
    for (const host of ['localhost', 'localhost:8000', 'LOCALHOST:8090', '127.0.0.1', '127.0.0.1:8090', '[::1]', '[::1]:8000']) {
      expect(hostAllowed(host), host).toBe(true);
    }
  });

  it('refuses every other host when AIM_PUBLIC_URL is unset', () => {
    vi.stubEnv('AIM_PUBLIC_URL', '');
    for (const host of ['192.168.1.20:8090', 'aim.local', 'evil.example', 'localhost.evil.example', '127.0.0.2', '[::2]:8000', '', 'a@localhost']) {
      expect(hostAllowed(host), host).toBe(false);
    }
  });

  it("accepts only AIM_PUBLIC_URL's host, with its port, when it is set", () => {
    vi.stubEnv('AIM_PUBLIC_URL', 'https://aim.example.com');
    expect(hostAllowed('aim.example.com')).toBe(true);
    expect(hostAllowed('AIM.example.com')).toBe(true);
    for (const host of ['aim.example.com:8443', 'localhost:8000', '127.0.0.1', 'evil.example', 'aim.example.com.evil.example']) {
      expect(hostAllowed(host), host).toBe(false);
    }
    vi.stubEnv('AIM_PUBLIC_URL', 'http://192.168.1.20:8090/aim');
    expect(hostAllowed('192.168.1.20:8090')).toBe(true);
    expect(hostAllowed('192.168.1.20')).toBe(false);
    expect(hostAllowed('localhost:8090')).toBe(false);
  });

  it('treats an AIM_PUBLIC_URL that is not a URL as unset', () => {
    vi.stubEnv('AIM_PUBLIC_URL', 'not a url');
    expect(hostAllowed('localhost:8000')).toBe(true);
    expect(hostAllowed('not a url')).toBe(false);
  });
});

describe('originAllowed', () => {
  it('accepts a localhost Origin on any port, either scheme, when AIM_PUBLIC_URL is unset', () => {
    vi.stubEnv('AIM_PUBLIC_URL', '');
    for (const o of ['http://localhost:8000', 'http://127.0.0.1:8090', 'http://[::1]:8000', 'https://localhost']) {
      expect(originAllowed(o), o).toBe(true);
    }
  });

  it('refuses a missing, null, malformed or foreign Origin', () => {
    vi.stubEnv('AIM_PUBLIC_URL', '');
    for (const o of [null, '', 'null', 'nonsense', 'http://evil.example', 'http://localhost.evil.example', 'file://localhost/x', 'http://192.168.1.20:8090']) {
      expect(originAllowed(o), String(o)).toBe(false);
    }
  });

  it("accepts only AIM_PUBLIC_URL's own origin when it is set", () => {
    vi.stubEnv('AIM_PUBLIC_URL', 'https://aim.example.com/');
    expect(originAllowed('https://aim.example.com')).toBe(true);
    for (const o of [null, 'http://localhost:8000', 'https://evil.example', 'https://aim.example.com:8443', 'https://aim.example.com.evil.example']) {
      expect(originAllowed(o), String(o)).toBe(false);
    }
  });
});
