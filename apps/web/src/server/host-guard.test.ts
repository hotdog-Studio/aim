import { afterEach, describe, expect, it, vi } from 'vitest';
import { hostAllowed, originAllowed } from './host-guard.ts';

afterEach(() => vi.unstubAllEnvs());

// D9 as amended by D45, C5-07: with the login off, AIM_PUBLIC_URL pins the host; unset, any host is the owner's own.
describe('hostAllowed', () => {
  it('accepts any host when AIM_PUBLIC_URL is unset (a LAN address, a name, localhost)', () => {
    vi.stubEnv('AIM_PUBLIC_URL', '');
    for (const host of ['nas.lan:8090', '192.168.1.20:8090', 'aim.local', 'localhost:8000', '[::1]:8000', 'rebind.evil.example']) {
      expect(hostAllowed(host), host).toBe(true);
    }
  });

  it("accepts only AIM_PUBLIC_URL's host, with its port, when it is set", () => {
    vi.stubEnv('AIM_PUBLIC_URL', 'https://aim.example.com');
    expect(hostAllowed('aim.example.com')).toBe(true);
    expect(hostAllowed('AIM.example.com')).toBe(true);
    for (const host of ['aim.example.com:8443', 'localhost:8000', '127.0.0.1', 'nas.lan:8090', 'aim.example.com.evil.example']) {
      expect(hostAllowed(host), host).toBe(false);
    }
    vi.stubEnv('AIM_PUBLIC_URL', 'http://192.168.1.20:8090/aim');
    expect(hostAllowed('192.168.1.20:8090')).toBe(true);
    expect(hostAllowed('192.168.1.20')).toBe(false);
    expect(hostAllowed('localhost:8090')).toBe(false);
  });

  // R792: `aim.lan:8090` parses with protocol `aim.lan:` and an empty host; it must not lock every request out.
  it.each(['aim.lan:8090', 'localhost:8090', 'ftp://x', 'http://', 'aim.lan', 'not a url', 'https://u:p@aim.lan'])(
    'treats AIM_PUBLIC_URL %s as unset: any Host, same-origin mutations',
    (bad) => {
      vi.stubEnv('AIM_PUBLIC_URL', bad);
      expect(hostAllowed('nas.lan:8090')).toBe(true);
      expect(hostAllowed('')).toBe(true);
      expect(originAllowed('http://nas.lan:8090', 'nas.lan:8090')).toBe(true);
      expect(originAllowed('http://evil.example', 'nas.lan:8090')).toBe(false);
    },
  );

  it('still pins to a good http://aim.lan:8090', () => {
    vi.stubEnv('AIM_PUBLIC_URL', 'http://aim.lan:8090');
    expect(hostAllowed('aim.lan:8090')).toBe(true);
    expect(hostAllowed('nas.lan:8090')).toBe(false);
  });
});

describe('originAllowed', () => {
  it("accepts an http(s) Origin whose host:port is the request's Host when AIM_PUBLIC_URL is unset", () => {
    vi.stubEnv('AIM_PUBLIC_URL', '');
    expect(originAllowed('http://nas.lan:8090', 'nas.lan:8090')).toBe(true);
    expect(originAllowed('http://NAS.lan:8090', 'nas.LAN:8090')).toBe(true);
    expect(originAllowed('http://localhost:8000', 'localhost:8000')).toBe(true);
    expect(originAllowed('https://aim.local', 'aim.local')).toBe(true);
  });

  it('refuses a missing, null, malformed, non-http or cross-site Origin when AIM_PUBLIC_URL is unset', () => {
    vi.stubEnv('AIM_PUBLIC_URL', '');
    const host = 'nas.lan:8090';
    for (const o of [null, '', 'null', 'nonsense', 'file://nas.lan:8090', 'http://evil.example', 'http://nas.lan', 'http://nas.lan:9000', 'http://nas.lan:8090.evil.example']) {
      expect(originAllowed(o, host), String(o)).toBe(false);
    }
  });

  it("accepts only AIM_PUBLIC_URL's own origin when it is set, whatever the Host", () => {
    vi.stubEnv('AIM_PUBLIC_URL', 'https://aim.example.com/');
    expect(originAllowed('https://aim.example.com', 'aim.example.com')).toBe(true);
    for (const o of [null, 'http://localhost:8000', 'https://evil.example', 'https://aim.example.com:8443', 'https://aim.example.com.evil.example', 'http://aim.example.com']) {
      expect(originAllowed(o, 'aim.example.com'), String(o)).toBe(false);
    }
    expect(originAllowed('https://evil.example', 'evil.example')).toBe(false);
  });
});
