import { describe, expect, it, vi } from 'vitest';
import { BRIDGE_NAME, CHANNELS, INFO_ARGUMENT, PAGE_SETTINGS, createBridge, infoArgument, installBridge, parseInfo } from './bridge.ts';
import type { AimDesktop, AimDesktopInfo } from './bridge.ts';
import { FILE_KINDS } from './pickers.ts';

const INFO: AimDesktopInfo = { version: '1.19.0', platform: 'win32', importFolderNote: 'Kept out of OneDrive: it would upload your raw files.' };

describe('the information the window starts with', () => {
  it('goes through the command line and comes back whole, with text that is not plain ASCII', () => {
    const info: AimDesktopInfo = { ...INFO, importFolderNote: 'Mappe: José Müller, "OneDrive" & 100 %' };
    expect(parseInfo(['aim.exe', infoArgument(info), '--other'])).toEqual(info);
    expect(parseInfo([infoArgument({ ...INFO, importFolderNote: null })])).toEqual({ ...INFO, importFolderNote: null });
  });

  it('is nothing when the argument is missing, cut, not JSON, not an object or the wrong shape', () => {
    expect(parseInfo([])).toBeNull();
    expect(parseInfo(['--other'])).toBeNull();
    expect(parseInfo([`${INFO_ARGUMENT}%E0%A4%A`])).toBeNull();
    expect(parseInfo([`${INFO_ARGUMENT}not-json`])).toBeNull();
    for (const bad of [null, 5, [], 'x', { version: 1, platform: 'win32', importFolderNote: null }, { version: '1', platform: 'darwin', importFolderNote: null }, { version: '1', platform: 'linux', importFolderNote: 7 }, { version: '1', platform: 'linux' }]) {
      expect(parseInfo([`${INFO_ARGUMENT}${encodeURIComponent(JSON.stringify(bad))}`]), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe('the bridge', () => {
  it('has the information, the two settings calls, the two pickers and the four calls that tell the shell what is going on, and nothing else', () => {
    const bridge = createBridge(INFO, vi.fn());
    expect(Object.keys(bridge).sort()).toEqual(['deviceAttached', 'getSettings', 'importFolderNote', 'notify', 'pickFile', 'pickFolder', 'platform', 'setActivity', 'setSettings', 'setUnread', 'version']);
    expect(bridge.version).toBe('1.19.0');
    expect(bridge.platform).toBe('win32');
    expect(bridge.importFolderNote).toBe(INFO.importFolderNote);
  });

  it('exposes no call that returns the secret, the environment or a path (design 6.4)', () => {
    const names = Object.keys(createBridge(INFO, vi.fn())).join(' ').toLowerCase();
    for (const word of ['secret', 'env', 'path', 'token', 'header']) expect(names).not.toContain(word);
    expect(Object.values(CHANNELS).join(' ').toLowerCase()).not.toMatch(/secret|env|path|token/);
  });

  it('does not offer the ports to the page: the type refuses them, as the main process does', () => {
    const bridge = createBridge(INFO, vi.fn());
    // @ts-expect-error the ports are the shell's to choose
    void bridge.setSettings({ webPort: 9000 });
    expect(PAGE_SETTINGS).toEqual(['startAtSignIn', 'openOnCard', 'network', 'trayHintShown']);
  });

  it('sends each call over its own channel with the patch the page gave and no more', async () => {
    const invoke = vi.fn(async (channel: string) => ({ channel }));
    const bridge: AimDesktop = createBridge(INFO, invoke);
    await expect(bridge.getSettings()).resolves.toEqual({ channel: CHANNELS.getSettings });
    await expect(bridge.setSettings({ network: true })).resolves.toEqual({ channel: CHANNELS.setSettings });
    expect(invoke.mock.calls).toEqual([[CHANNELS.getSettings], [CHANNELS.setSettings, { network: true }]]);
  });

  it('sends each picker over its own channel with the options the page gave and no more, and answers with what came back', async () => {
    const invoke = vi.fn(async (channel: string) => (channel === CHANNELS.pickFolder ? String.raw`D:\Photos` : null));
    const bridge = createBridge(INFO, invoke);
    await expect(bridge.pickFolder({ defaultPath: String.raw`C:\Users` })).resolves.toBe(String.raw`D:\Photos`);
    await expect(bridge.pickFile({ kind: 'lut', defaultPath: '/luts' })).resolves.toBeNull();
    expect(invoke.mock.calls).toEqual([
      [CHANNELS.pickFolder, { defaultPath: String.raw`C:\Users` }],
      [CHANNELS.pickFile, { kind: 'lut', defaultPath: '/luts' }],
    ]);
    expect(CHANNELS.pickFolder).not.toBe(CHANNELS.pickFile);
  });

  it('offers the page no filter, title or properties: the type refuses them, as the main process does', () => {
    const bridge = createBridge(INFO, vi.fn());
    // @ts-expect-error a file is asked for by kind, never by an extension list of the page's
    void bridge.pickFile({ kind: 'lut', extensions: ['*'] });
    // @ts-expect-error a kind outside the shell's fixed list
    void bridge.pickFile({ kind: 'photo' });
    // @ts-expect-error a folder dialog takes a starting folder and nothing else
    void bridge.pickFolder({ title: 'x' });
    expect(Object.keys(FILE_KINDS)).toEqual(['lut']);
  });
});

describe('the four calls that tell the shell what is going on (design 6.6)', () => {
  const NOTICE = { id: 7, title: 'SONY-1 imported', body: '340 files', href: '/jobs/12' };

  it('send what the page gave over their own channels, and answer nothing: they are fire-and-forget', () => {
    const invoke = vi.fn(() => Promise.resolve(undefined));
    const bridge = createBridge(INFO, invoke);
    expect(bridge.notify(NOTICE)).toBeUndefined();
    expect(bridge.setUnread(3)).toBeUndefined();
    expect(bridge.deviceAttached()).toBeUndefined();
    expect(bridge.setActivity('Importing 41 of 120')).toBeUndefined();
    expect(invoke.mock.calls).toEqual([
      [CHANNELS.notify, NOTICE],
      [CHANNELS.setUnread, 3],
      [CHANNELS.deviceAttached],
      [CHANNELS.setActivity, 'Importing 41 of 120'],
    ]);
    expect(new Set([CHANNELS.notify, CHANNELS.setUnread, CHANNELS.deviceAttached, CHANNELS.setActivity, CHANNELS.getSettings, CHANNELS.setSettings, CHANNELS.pickFolder, CHANNELS.pickFile]).size).toBe(8);
  });

  it('never throw into the page: not when the main process refuses (a rejected answer), and not when the call cannot be made at all', async () => {
    const refusing = createBridge(INFO, vi.fn(() => Promise.reject(new Error('AIM refused this call'))));
    expect(() => {
      refusing.notify(NOTICE);
      refusing.setUnread(1);
      refusing.deviceAttached();
      refusing.setActivity('x');
    }).not.toThrow();
    const broken = createBridge(INFO, () => {
      throw new Error('an object that cannot be cloned');
    });
    expect(() => {
      broken.notify(NOTICE);
      broken.setUnread(1);
      broken.deviceAttached();
      broken.setActivity('x');
    }).not.toThrow();
    // The rejected answers were handled: nothing is left to surface as an unhandled rejection.
    await new Promise<void>((resolve) => setImmediate(resolve));
  });
});

describe('installBridge (what the preload does)', () => {
  it('exposes the bridge as window.aimDesktop when the command line has the information, on the app\'s own http page', () => {
    const expose = vi.fn();
    expect(installBridge([infoArgument(INFO)], 'http:', vi.fn(), expose)).toBe(true);
    expect(expose).toHaveBeenCalledTimes(1);
    expect(expose.mock.calls[0]?.[0]).toBe(BRIDGE_NAME);
    expect(BRIDGE_NAME).toBe('aimDesktop');
    expect(expose.mock.calls[0]?.[1]).toMatchObject({ version: '1.19.0', platform: 'win32' });
  });

  it('exposes nothing without it', () => {
    const expose = vi.fn();
    expect(installBridge(['aim.exe'], 'http:', vi.fn(), expose)).toBe(false);
    expect(expose).not.toHaveBeenCalled();
  });

  it('exposes nothing on the shell\'s own pages (file:) or any other kind of page, with the information there (design 6.2: they get no bridge)', () => {
    for (const protocol of ['file:', 'https:', 'about:', 'data:', 'aim:', '']) {
      const expose = vi.fn();
      expect(installBridge([infoArgument(INFO)], protocol, vi.fn(), expose), protocol).toBe(false);
      expect(expose, protocol).not.toHaveBeenCalled();
    }
  });
});
