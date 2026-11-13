import { afterEach, describe, expect, it, vi } from 'vitest';
import { parsePublicUrl } from '@aim/core/notifications';
import { configDirOf, currentPlatform, defaultDirs } from '@aim/core/platform';
import { authDisabled, configDir, ignoredPublicUrl, publicOrigin, timeZone, workerUrl } from './env.ts';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('env', () => {
  it('configDir is the config folder of @aim/core/platform: AIM_CONFIG_DIR, else the default', () => {
    vi.stubEnv('AIM_CONFIG_DIR', undefined);
    expect(configDir()).toBe(configDirOf(process.env));
    vi.stubEnv('AIM_CONFIG_DIR', '/elsewhere');
    expect(configDir()).toBe('/elsewhere');
  });

  it("falls back to the platform's defaults", () => {
    for (const name of ['AIM_CONFIG_DIR', 'AIM_WORKER_URL', 'AIM_AUTH', 'AIM_PUBLIC_URL']) {
      vi.stubEnv(name, undefined);
    }
    expect(configDir()).toBe(defaultDirs(currentPlatform(), process.env).configDir);
    expect(workerUrl()).toBe('http://127.0.0.1:8001');
    expect(authDisabled()).toBe(false);
    expect(publicOrigin()).toBeUndefined();
  });

  it('reads the AIM_* overrides on every call', () => {
    vi.stubEnv('AIM_CONFIG_DIR', '/tmp/aim');
    vi.stubEnv('AIM_WORKER_URL', 'http://127.0.0.1:9001');
    vi.stubEnv('AIM_AUTH', 'off');
    vi.stubEnv('AIM_PUBLIC_URL', 'https://aim.local');
    expect(configDir()).toBe('/tmp/aim');
    expect(workerUrl()).toBe('http://127.0.0.1:9001');
    expect(authDisabled()).toBe(true);
    expect(publicOrigin()?.origin).toBe('https://aim.local');
  });

  it('drops trailing slashes from AIM_WORKER_URL, so a path appends without `//`', () => {
    vi.stubEnv('AIM_WORKER_URL', 'http://127.0.0.1:9001/');
    expect(workerUrl()).toBe('http://127.0.0.1:9001');
    vi.stubEnv('AIM_WORKER_URL', 'http://worker:8001/aim//');
    expect(workerUrl()).toBe('http://worker:8001/aim');
  });

  it('reads the time zone from TZ, UTC when unset or empty', () => {
    vi.stubEnv('TZ', 'Europe/Berlin');
    expect(timeZone()).toBe('Europe/Berlin');
    vi.stubEnv('TZ', '');
    expect(timeZone()).toBe('UTC');
    vi.stubEnv('TZ', undefined);
    expect(timeZone()).toBe('UTC');
  });

  it('disables auth only for AIM_AUTH=off and treats an empty AIM_PUBLIC_URL as unset', () => {
    vi.stubEnv('AIM_AUTH', 'on');
    vi.stubEnv('AIM_PUBLIC_URL', '');
    expect(authDisabled()).toBe(false);
    expect(publicOrigin()).toBeUndefined();
  });

  // R792: one parser for AIM_PUBLIC_URL; anything but a full http(s) address with a host counts as unset.
  describe('AIM_PUBLIC_URL', () => {
    const BAD = ['aim.lan:8090', 'localhost:8090', 'ftp://x', 'http://', 'aim.lan', 'not a url', 'mailto:me@aim.lan', 'user:pw@aim.lan:8090', 'https://u:p@aim.lan'];

    it.each(BAD)('ignores %s: unset to every reader, reported (as a flag, never the value: it may hold a password) by ignoredPublicUrl', (bad) => {
      vi.stubEnv('AIM_PUBLIC_URL', bad);
      expect(parsePublicUrl(bad)).toBeUndefined();
      expect(publicOrigin()).toBeUndefined();
      expect(ignoredPublicUrl()).toBe(true);
    });

    it.each([
      ['http://aim.lan:8090', 'http://aim.lan:8090'],
      ['https://aim.example.com/', 'https://aim.example.com'],
      ['HTTP://Aim.Lan', 'http://aim.lan'],
      ['http:aim.lan', 'http://aim.lan'],
    ])('accepts %s, as the base %s', (good, base) => {
      vi.stubEnv('AIM_PUBLIC_URL', good);
      expect(publicOrigin()?.host).toBe(new URL(good).host);
      expect(publicOrigin()?.origin).toBe(base);
      expect(ignoredPublicUrl()).toBe(false);
    });

    it('reports nothing when unset or empty', () => {
      vi.stubEnv('AIM_PUBLIC_URL', '');
      expect(ignoredPublicUrl()).toBe(false);
      expect(publicOrigin()).toBeUndefined();
      expect(parsePublicUrl(undefined)).toBeUndefined();
    });
  });
});
