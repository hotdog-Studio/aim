import { describe, expect, it, vi } from 'vitest';
import { BRIDGE_NAME, CALL_FAILED, CHANNELS, INFO_ARGUMENT, PAGE_SETTINGS, SETTINGS_CHANGED, STOPPING_BRIDGE_NAME, STOPPING_CHANNELS, STOPPING_VIEW, UPDATE_CHANGED, createBridge, createStoppingBridge, desktopInfo, infoArgument, installBridge, parseInfo } from './bridge.ts';
import type { StoppingView } from './finishing.ts';
import type { AimDesktop, AimDesktopInfo } from './bridge.ts';
import { FILE_KINDS } from './pickers.ts';
import { OTHER_DEVICES_FAILED } from './texts.ts';

const INFO: AimDesktopInfo = { version: '1.19.0', platform: 'win32', importFolderNote: 'Kept out of OneDrive: it would upload your raw files.', sandboxOff: false, menuEntry: 'unavailable', installKind: 'installer' };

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
    const good = { version: '1', platform: 'linux', importFolderNote: null, sandboxOff: false, menuEntry: 'own', installKind: 'appimage' };
    const without = (key: string): Record<string, unknown> => Object.fromEntries(Object.entries(good).filter(([name]) => name !== key));
    for (const bad of [
      null, 5, [], 'x',
      { ...good, version: 1 }, { ...good, platform: 'darwin' }, { ...good, platform: 'freebsd' }, { ...good, platform: '' }, { ...good, platform: 7 }, { ...good, importFolderNote: 7 },
      without('platform'), without('importFolderNote'), without('sandboxOff'), without('menuEntry'), without('installKind'),
      { ...good, installKind: 'deb' }, { ...good, installKind: '' }, { ...good, installKind: 'Zip' }, { ...good, installKind: 3 }, { ...good, installKind: null },
      { ...good, sandboxOff: 'yes' }, { ...good, sandboxOff: 0 }, { ...good, sandboxOff: null },
      { ...good, menuEntry: 'maybe' }, { ...good, menuEntry: '' }, { ...good, menuEntry: true }, { ...good, menuEntry: 'Own' },
    ]) {
      expect(parseInfo([`${INFO_ARGUMENT}${encodeURIComponent(JSON.stringify(bad))}`]), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe('the platforms the information accepts', () => {
  it('takes a Linux info whole, with no import folder note', () => {
    const info: AimDesktopInfo = { version: '1.20.0', platform: 'linux', importFolderNote: null, sandboxOff: false, menuEntry: 'own', installKind: 'appimage' };
    expect(parseInfo([infoArgument(info)])).toEqual(info);
  });

  it.each([['own', true], ['own', false], ['elsewhere', true], ['unavailable', false]] as const)('takes a Linux info with the menu entry %s and the sandbox off %s whole', (menuEntry, sandboxOff) => {
    const info: AimDesktopInfo = { version: '1.20.0', platform: 'linux', importFolderNote: null, sandboxOff, menuEntry, installKind: 'appimage' };
    expect(parseInfo([infoArgument(info)])).toEqual(info);
  });

  it('gives the page the sandbox and the menu entry the shell told, and a Windows info the same members', () => {
    const linux = createBridge({ version: '1.20.0', platform: 'linux', importFolderNote: null, sandboxOff: true, menuEntry: 'elsewhere', installKind: 'appimage' }, vi.fn(), vi.fn());
    expect(linux.sandboxOff).toBe(true);
    expect(linux.menuEntry).toBe('elsewhere');
    const windows = createBridge(INFO, vi.fn(), vi.fn());
    expect(windows.sandboxOff).toBe(false);
    expect(windows.menuEntry).toBe('unavailable');
  });

  it.each(['installer', 'zip', 'appimage', 'unpacked'] as const)('takes the install kind %s whole and gives it to the page', (installKind) => {
    const info: AimDesktopInfo = { ...INFO, installKind };
    expect(parseInfo([infoArgument(info)])).toEqual(info);
    expect(createBridge(info, vi.fn(), vi.fn()).installKind).toBe(installKind);
  });

  it('carries the platform the shell gave into the bridge', () => {
    const bridge = createBridge({ version: '1.20.0', platform: 'linux', importFolderNote: null, sandboxOff: false, menuEntry: 'own', installKind: 'appimage' }, vi.fn(), vi.fn());
    expect(bridge.platform).toBe('linux');
  });
});

describe('the information the shell makes', () => {
  it('keeps what Linux says of the sandbox and the menu entry', () => {
    const linux: AimDesktopInfo = { version: '1.20.0', platform: 'linux', importFolderNote: null, sandboxOff: true, menuEntry: 'elsewhere', installKind: 'appimage' };
    expect(desktopInfo(linux)).toEqual(linux);
  });

  it('gives Windows the sandbox on and no menu entry, whatever it was handed', () => {
    const handed: AimDesktopInfo = { version: '1.20.0', platform: 'win32', importFolderNote: null, sandboxOff: true, menuEntry: 'own', installKind: 'zip' };
    expect(desktopInfo(handed)).toEqual({ ...handed, sandboxOff: false, menuEntry: 'unavailable' });
  });
});

describe('the bridge', () => {
  it('has the information, the two settings calls and the subscription to their changes, the two pickers, the two calls of the switch for other devices, the log folder, the three calls of the updater with the subscription to its state, and the four calls that tell the shell what is going on, and nothing else', () => {
    const bridge = createBridge(INFO, vi.fn(), vi.fn());
    expect(Object.keys(bridge).sort()).toEqual(['checkForUpdates', 'deviceAttached', 'getOtherDevices', 'getSettings', 'getUpdateState', 'importFolderNote', 'installKind', 'menuEntry', 'notify', 'onSettingsChanged', 'onUpdateState', 'openLogFolder', 'pickFile', 'pickFolder', 'platform', 'sandboxOff', 'setActivity', 'setOtherDevices', 'setSettings', 'setUnread', 'updateAction', 'version']);
    expect(bridge.version).toBe('1.19.0');
    expect(bridge.platform).toBe('win32');
    expect(bridge.importFolderNote).toBe(INFO.importFolderNote);
  });

  it('exposes no call that returns the secret, the environment or a path', () => {
    const names = Object.keys(createBridge(INFO, vi.fn(), vi.fn())).join(' ').toLowerCase();
    for (const word of ['secret', 'env', 'path', 'token', 'header']) expect(names).not.toContain(word);
    expect(Object.values(CHANNELS).join(' ').toLowerCase()).not.toMatch(/secret|env|path|token/);
  });

  it('does not offer the ports to the page: the type refuses them, as the main process does', () => {
    const bridge = createBridge(INFO, vi.fn(), vi.fn());
    // @ts-expect-error the ports are the shell's to choose
    void bridge.setSettings({ webPort: 9000 });
    expect(PAGE_SETTINGS).toEqual(['startAtSignIn', 'showWindowAtSignIn', 'openOnCard', 'trayHintShown', 'menuEntry', 'autoUpdate', 'keepAwake']);
    // The shell alone knows whether it ever wrote the menu entry.
    // @ts-expect-error the menu entry's written mark is the shell's own
    void bridge.setSettings({ menuEntryWritten: true });
  });

  it('sends each call over its own channel with the patch the page gave and no more', async () => {
    const invoke = vi.fn(async (channel: string) => ({ channel }));
    const bridge: AimDesktop = createBridge(INFO, invoke, vi.fn());
    await expect(bridge.getSettings()).resolves.toEqual({ channel: CHANNELS.getSettings });
    await expect(bridge.setSettings({ trayHintShown: true })).resolves.toEqual({ channel: CHANNELS.setSettings });
    expect(invoke.mock.calls).toEqual([[CHANNELS.getSettings], [CHANNELS.setSettings, { trayHintShown: true }]]);
  });

  it('sends each picker over its own channel with the options the page gave and no more, and answers with what came back', async () => {
    const invoke = vi.fn(async (channel: string) => (channel === CHANNELS.pickFolder ? String.raw`D:\Photos` : null));
    const bridge = createBridge(INFO, invoke, vi.fn());
    await expect(bridge.pickFolder({ defaultPath: String.raw`C:\Users` })).resolves.toBe(String.raw`D:\Photos`);
    await expect(bridge.pickFile({ kind: 'lut', defaultPath: '/luts' })).resolves.toBeNull();
    expect(invoke.mock.calls).toEqual([
      [CHANNELS.pickFolder, { defaultPath: String.raw`C:\Users` }],
      [CHANNELS.pickFile, { kind: 'lut', defaultPath: '/luts' }],
    ]);
    expect(CHANNELS.pickFolder).not.toBe(CHANNELS.pickFile);
  });

  it('offers the page no filter, title or properties: the type refuses them, as the main process does', () => {
    const bridge = createBridge(INFO, vi.fn(), vi.fn());
    // @ts-expect-error a file is asked for by kind, never by an extension list of the page's
    void bridge.pickFile({ kind: 'lut', extensions: ['*'] });
    // @ts-expect-error a kind outside the shell's fixed list
    void bridge.pickFile({ kind: 'photo' });
    // @ts-expect-error a folder dialog takes a starting folder and nothing else
    void bridge.pickFolder({ title: 'x' });
    expect(Object.keys(FILE_KINDS)).toEqual(['lut']);
  });
});


describe('the two calls of the switch for other devices', () => {
  it('send over their own channels: the state is asked for with nothing, and the switch is turned with a true or false, and answer what came back', async () => {
    const invoke = vi.fn(async (channel: string) => ({ channel }));
    const bridge = createBridge(INFO, invoke, vi.fn());
    await expect(bridge.getOtherDevices()).resolves.toEqual({ channel: CHANNELS.getOtherDevices });
    await expect(bridge.setOtherDevices(true)).resolves.toEqual({ channel: CHANNELS.setOtherDevices });
    expect(invoke.mock.calls).toEqual([[CHANNELS.getOtherDevices], [CHANNELS.setOtherDevices, true]]);
    expect(CHANNELS.getOtherDevices).not.toBe(CHANNELS.setOtherDevices);
  });

  it('take off the wrapper Electron puts round a refusal, so the page is shown the sentence and nothing else', async () => {
    const wrapped = (message: string) => createBridge(INFO, () => Promise.reject(new Error(message)), vi.fn());
    const sentence = 'Other devices need the sign-in to be on.';
    for (const message of [`Error invoking remote method 'aim:other-devices:set': Error: ${sentence}`, `Error invoking remote method 'aim:other-devices:set': OtherDevicesError: ${sentence}`, sentence]) {
      await expect(wrapped(message).setOtherDevices(true), message).rejects.toThrow(new Error(sentence));
      await expect(wrapped(message).getOtherDevices(), message).rejects.toThrow(new Error(sentence));
    }
  });

  it('give the general sentence for a rejection that has no short message: an empty one, a long one, a value that is not an error', async () => {
    const rejecting = (reason: unknown) => createBridge(INFO, () => Promise.reject(reason), vi.fn());
    for (const reason of [new Error(''), new Error("Error invoking remote method 'x': Error: "), new Error('x'.repeat(301)), 'a string', undefined, { message: 'text' }]) {
      await expect(rejecting(reason).setOtherDevices(false)).rejects.toThrow(new Error(CALL_FAILED));
    }
    expect(CALL_FAILED).toBe(OTHER_DEVICES_FAILED);
  });

  it('reject with what the main process says, so the page can show its sentence', async () => {
    const bridge = createBridge(INFO, () => Promise.reject(new Error('Other devices need the sign-in to be on.')), vi.fn());
    await expect(bridge.setOtherDevices(true)).rejects.toThrow('Other devices need the sign-in to be on.');
    await expect(bridge.getOtherDevices()).rejects.toThrow('Other devices need the sign-in to be on.');
  });
});

describe('the two settings calls', () => {
  it('take off the wrapper Electron puts round a refusal, so the page is shown the sentence the shell gave', async () => {
    const sentence = 'Windows did not let AIM change its start-up entry.';
    for (const message of [`Error invoking remote method 'aim:settings:set': Error: ${sentence}`, `Error invoking remote method 'aim:settings:get': SettingsRefusedError: ${sentence}`, sentence]) {
      const bridge = createBridge(INFO, () => Promise.reject(new Error(message)), vi.fn());
      await expect(bridge.setSettings({ startAtSignIn: true }), message).rejects.toThrow(new Error(sentence));
      await expect(bridge.getSettings(), message).rejects.toThrow(new Error(sentence));
    }
  });

  it('give the general sentence for a rejection that has no short message', async () => {
    for (const reason of [new Error(''), new Error('x'.repeat(301)), 'a string', undefined]) {
      const bridge = createBridge(INFO, () => Promise.reject(reason), vi.fn());
      await expect(bridge.setSettings({ openOnCard: true })).rejects.toThrow(new Error(CALL_FAILED));
      await expect(bridge.getSettings()).rejects.toThrow(new Error(CALL_FAILED));
    }
  });
});

describe('the four calls that tell the shell what is going on', () => {
  const NOTICE = { id: 7, title: 'SONY-1 imported', body: '340 files', href: '/jobs/12' };

  it('send what the page gave over their own channels, and answer nothing: they are fire-and-forget', () => {
    const invoke = vi.fn(() => Promise.resolve(undefined));
    const bridge = createBridge(INFO, invoke, vi.fn());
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
    expect(new Set([...Object.values(CHANNELS), SETTINGS_CHANGED, UPDATE_CHANGED]).size).toBe(Object.keys(CHANNELS).length + 2);
  });

  it('never throw into the page: not when the main process refuses (a rejected answer), and not when the call cannot be made at all', async () => {
    const refusing = createBridge(INFO, vi.fn(() => Promise.reject(new Error('AIM refused this call'))), vi.fn());
    expect(() => {
      refusing.notify(NOTICE);
      refusing.setUnread(1);
      refusing.deviceAttached();
      refusing.setActivity('x');
    }).not.toThrow();
    const broken = createBridge(
      INFO,
      () => {
        throw new Error('an object that cannot be cloned');
      },
      vi.fn(),
    );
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
    expect(installBridge([infoArgument(INFO)], 'http:', vi.fn(), expose, vi.fn())).toBe(true);
    expect(expose).toHaveBeenCalledTimes(1);
    expect(expose.mock.calls[0]?.[0]).toBe(BRIDGE_NAME);
    expect(BRIDGE_NAME).toBe('aimDesktop');
    expect(expose.mock.calls[0]?.[1]).toMatchObject({ version: '1.19.0', platform: 'win32' });
  });

  it('exposes nothing without it', () => {
    const expose = vi.fn();
    expect(installBridge(['aim.exe'], 'http:', vi.fn(), expose, vi.fn())).toBe(false);
    expect(expose).not.toHaveBeenCalled();
  });

  it('exposes nothing on any other kind of page than the app\'s own and the shell\'s own, with the information there', () => {
    for (const protocol of ['https:', 'about:', 'data:', 'aim:', 'blob:', 'HTTP:', 'File:', '']) {
      const expose = vi.fn();
      expect(installBridge([infoArgument(INFO)], protocol, vi.fn(), expose, vi.fn()), protocol).toBe(false);
      expect(expose, protocol).not.toHaveBeenCalled();
    }
  });

  it('gives the shell\'s own pages (file:) only the Stopping bridge, never the app\'s, with or without the information on the command line', () => {
    for (const argv of [[infoArgument(INFO)], ['aim.exe']]) {
      const expose = vi.fn();
      expect(installBridge(argv, 'file:', vi.fn(), expose, vi.fn())).toBe(true);
      expect(expose).toHaveBeenCalledTimes(1);
      expect(expose.mock.calls[0]?.[0]).toBe(STOPPING_BRIDGE_NAME);
      expect(STOPPING_BRIDGE_NAME).toBe('aimStopping');
      expect(Object.keys(expose.mock.calls[0]?.[1] as object).toSorted()).toEqual(['getView', 'onView', 'quitNow']);
    }
  });
});

describe('the Stopping bridge', () => {
  const VIEW: StoppingView = { n: 2, progress: 'Finishing a.mov (1 GB of 2 GB)', announce: 'Finishing a.mov.', quit: { state: 'offered', label: 'Quit now', cost: 'It costs.' } };

  it('asks the shell for the view and for Quit now over channels of their own, carrying nothing the page chose', async () => {
    const invoke = vi.fn((channel: string) => Promise.resolve(channel === STOPPING_CHANNELS.getView ? VIEW : true));
    const bridge = createStoppingBridge(invoke, vi.fn());
    await expect(bridge.getView()).resolves.toEqual(VIEW);
    await expect(bridge.quitNow()).resolves.toBe(true);
    expect(invoke.mock.calls).toEqual([[STOPPING_CHANNELS.getView], [STOPPING_CHANNELS.quitNow]]);
    expect(Object.values(STOPPING_CHANNELS)).toEqual(['aim:stopping:get', 'aim:stopping:quit-now']);
    expect(Object.values(CHANNELS)).not.toContain(STOPPING_CHANNELS.quitNow);
  });

  it('says false for a Quit now that was not taken, whatever else the shell answers, and null for a view that is not one', async () => {
    for (const answer of [false, undefined, null, 'true', 1]) await expect(createStoppingBridge(() => Promise.resolve(answer), vi.fn()).quitNow()).resolves.toBe(false);
    for (const answer of [undefined, null, 'x', {}, { n: 1 }, { ...VIEW, n: Number.NaN }, { ...VIEW, progress: 3 }, { ...VIEW, announce: null }, { ...VIEW, quit: null }, { ...VIEW, quit: { state: 'offered' } }, { ...VIEW, quit: { state: 'maybe' } }]) {
      await expect(createStoppingBridge(() => Promise.resolve(answer), vi.fn()).getView()).resolves.toBeNull();
    }
    await expect(createStoppingBridge(() => Promise.resolve({ ...VIEW, quit: { state: 'asked' } }), vi.fn()).getView()).resolves.toMatchObject({ quit: { state: 'asked' } });
  });

  it('lets a refusal of the shell reject the call: the page decides what to do', async () => {
    await expect(createStoppingBridge(() => Promise.reject(new Error('AIM refused this call')), vi.fn()).quitNow()).rejects.toThrow('AIM refused this call');
  });

  it('hears the views the shell pushes, only the ones that are views, and stops when it is told', () => {
    const listeners = new Set<(payload: unknown) => void>();
    const subscribe = vi.fn((channel: string, listener: (payload: unknown) => void) => {
      expect(channel).toBe(STOPPING_VIEW);
      listeners.add(listener);
      return () => listeners.delete(listener);
    });
    const seen = vi.fn();
    const stop = createStoppingBridge(vi.fn(), subscribe).onView(seen);
    for (const payload of [undefined, 'x', { n: 1 }, { ...VIEW, n: 'x' }]) for (const listener of listeners) listener(payload);
    expect(seen).not.toHaveBeenCalled();
    for (const listener of listeners) listener(VIEW);
    expect(seen).toHaveBeenCalledExactlyOnceWith(VIEW);
    stop();
    expect(listeners.size).toBe(0);
    for (const listener of [undefined, null, 'x', 4, {}]) expect(() => createStoppingBridge(vi.fn(), subscribe).onView(listener as never)()).not.toThrow();
    expect(subscribe).toHaveBeenCalledTimes(1);
  });
});

describe('the subscription to the settings', () => {
  /** A subscribe that remembers its listeners by channel, as the preload's `ipcRenderer.on` does, and the means to push to them. */
  function pushes() {
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    const subscribe = vi.fn((channel: string, listener: (payload: unknown) => void) => {
      const set = listeners.get(channel) ?? new Set();
      set.add(listener);
      listeners.set(channel, set);
      return () => {
        set.delete(listener);
      };
    });
    return { subscribe, push: (channel: string, payload: unknown) => listeners.get(channel)?.forEach((listener) => listener(payload)), count: (channel: string) => listeners.get(channel)?.size ?? 0 };
  }

  it('hands the page the document the shell pushed, from its own channel only, and nothing else', () => {
    const { subscribe, push } = pushes();
    const bridge = createBridge(INFO, vi.fn(), subscribe);
    const seen = vi.fn();
    bridge.onSettingsChanged(seen);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(subscribe.mock.calls[0]?.[0]).toBe(SETTINGS_CHANGED);
    const document = { webPort: 8000, workerPort: 8001, startAtSignIn: true, showWindowAtSignIn: false, openOnCard: true, otherDevices: false, trayHintShown: false, menuEntry: true, menuEntryWritten: false, autoUpdate: true, keepAwake: true, revision: 2 };
    push(SETTINGS_CHANGED, document);
    push('aim:something-else', { startAtSignIn: false });
    expect(seen).toHaveBeenCalledExactlyOnceWith(document);
  });

  it('answers an unsubscribe that stops the listener, and only that one', () => {
    const { subscribe, push, count } = pushes();
    const bridge = createBridge(INFO, vi.fn(), subscribe);
    const first = vi.fn();
    const second = vi.fn();
    const stop = bridge.onSettingsChanged(first);
    bridge.onSettingsChanged(second);
    expect(count(SETTINGS_CHANGED)).toBe(2);
    stop();
    push(SETTINGS_CHANGED, { startAtSignIn: true, revision: 2 });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    expect(count(SETTINGS_CHANGED)).toBe(1);
  });

  it('drops a push that is not an object (nothing the shell sends, so nothing the page should act on)', () => {
    const { subscribe, push } = pushes();
    const seen = vi.fn();
    createBridge(INFO, vi.fn(), subscribe).onSettingsChanged(seen);
    for (const payload of [undefined, null, 'x', 4, [true]]) push(SETTINGS_CHANGED, payload);
    expect(seen).not.toHaveBeenCalled();
  });

  it('drops a push whose sequence number is not a finite number, so the page never loses its ordering', () => {
    const { subscribe, push } = pushes();
    const seen = vi.fn();
    createBridge(INFO, vi.fn(), subscribe).onSettingsChanged(seen);
    const base = { webPort: 8000, workerPort: 8001, startAtSignIn: false, showWindowAtSignIn: false, openOnCard: true, otherDevices: false, trayHintShown: false, menuEntry: true, menuEntryWritten: false, autoUpdate: true, keepAwake: true };
    for (const revision of [undefined, null, 'x', '3', Number.NaN, Number.POSITIVE_INFINITY, {}, [3]]) push(SETTINGS_CHANGED, { ...base, revision });
    push(SETTINGS_CHANGED, base);
    expect(seen).not.toHaveBeenCalled();
    push(SETTINGS_CHANGED, { ...base, revision: 3 });
    expect(seen).toHaveBeenCalledExactlyOnceWith({ ...base, revision: 3 });
  });

  it('is installed with the bridge: the preload gives installBridge the subscribe it has', () => {
    const { subscribe } = pushes();
    const expose = vi.fn();
    expect(installBridge([infoArgument(INFO)], 'http:', vi.fn(), expose, subscribe)).toBe(true);
    const bridge = expose.mock.calls[0]?.[1] as AimDesktop;
    bridge.onSettingsChanged(vi.fn());
    expect(subscribe).toHaveBeenCalledTimes(1);
  });
});

describe('the log folder call', () => {
  it('is an invoke of its own channel that carries no argument: the page passes no path', async () => {
    const invoke = vi.fn(() => Promise.resolve(undefined));
    await expect(createBridge(INFO, invoke, vi.fn()).openLogFolder()).resolves.toBeUndefined();
    expect(invoke.mock.calls).toEqual([[CHANNELS.openLogFolder]]);
  });

  it('shows the sentence of a refusal without Electron\'s wrapper', async () => {
    const bridge = createBridge(INFO, () => Promise.reject(new Error("Error invoking remote method 'aim:log-folder': Error: AIM could not open the log folder.")), vi.fn());
    await expect(bridge.openLogFolder()).rejects.toThrow(new Error('AIM could not open the log folder.'));
  });
});

describe('the subscription given something that is not a listener', () => {
  it('answers an unsubscribe that does nothing and does not listen to the shell for it', () => {
    const subscribe = vi.fn(() => () => undefined);
    const bridge = createBridge(INFO, vi.fn(), subscribe);
    for (const listener of [undefined, null, 'x', 4, {}, []]) {
      const stop = bridge.onSettingsChanged(listener as never);
      expect(typeof stop).toBe('function');
      expect(() => stop()).not.toThrow();
    }
    expect(subscribe).not.toHaveBeenCalled();
  });
});

describe('the updater\'s three calls', () => {
  it('are invokes of their own channels that carry no argument, and the channels are the ones the shell registers', async () => {
    const invoke = vi.fn(async (channel: string) => (channel === CHANNELS.getUpdateState ? { kind: 'idle' } : undefined));
    const bridge = createBridge(INFO, invoke, vi.fn());
    await expect(bridge.getUpdateState()).resolves.toEqual({ kind: 'idle' });
    await expect(bridge.checkForUpdates()).resolves.toBeUndefined();
    await expect(bridge.updateAction()).resolves.toBeUndefined();
    expect(invoke.mock.calls).toEqual([[CHANNELS.getUpdateState], [CHANNELS.checkForUpdates], [CHANNELS.updateAction]]);
    expect([CHANNELS.getUpdateState, CHANNELS.checkForUpdates, CHANNELS.updateAction, UPDATE_CHANGED]).toEqual(['aim:update:get', 'aim:update:check', 'aim:update:act', 'aim:update:changed']);
  });

  it('show the sentence of a refusal without Electron\'s wrapper, and the general sentence for one with none', async () => {
    const wrapped = createBridge(INFO, () => Promise.reject(new Error("Error invoking remote method 'aim:update:check': Error: AIM refused this call")), vi.fn());
    await expect(wrapped.checkForUpdates()).rejects.toThrow(new Error('AIM refused this call'));
    await expect(wrapped.updateAction()).rejects.toThrow(new Error('AIM refused this call'));
    await expect(wrapped.getUpdateState()).rejects.toThrow(new Error('AIM refused this call'));
    const bare = createBridge(INFO, () => Promise.reject(new Error('')), vi.fn());
    await expect(bare.updateAction()).rejects.toThrow(new Error(CALL_FAILED));
  });

  it('answer the state the shell gave when it is one, and the off state when it is not (the page never gets a shape it does not know)', async () => {
    for (const answer of [undefined, null, 'idle', 4, [], {}, { kind: 'sleeping' }, { kind: 'ready' }, { kind: 'ready', version: 3 }]) {
      await expect(createBridge(INFO, () => Promise.resolve(answer), vi.fn()).getUpdateState(), JSON.stringify(answer)).resolves.toEqual({ kind: 'off' });
    }
    await expect(createBridge(INFO, () => Promise.resolve({ kind: 'ready', version: '1.20.4', extra: 'x' }), vi.fn()).getUpdateState()).resolves.toEqual({ kind: 'ready', version: '1.20.4' });
  });

  it('answer the off state for a percent or a time out of range, and keep the ends of the range', async () => {
    for (const answer of [{ kind: 'downloading', version: '1', percent: 101 }, { kind: 'downloading', version: '1', percent: -1 }, { kind: 'downloading', version: '1', percent: 0.5 }, { kind: 'idle', lastCheck: -5 }, { kind: 'idle', lastCheck: 2.5 }]) {
      await expect(createBridge(INFO, () => Promise.resolve(answer), vi.fn()).getUpdateState(), JSON.stringify(answer)).resolves.toEqual({ kind: 'off' });
    }
    for (const answer of [{ kind: 'downloading', version: '1', percent: 0 }, { kind: 'downloading', version: '1', percent: 100 }, { kind: 'idle', lastCheck: 0 }]) {
      await expect(createBridge(INFO, () => Promise.resolve(answer), vi.fn()).getUpdateState(), JSON.stringify(answer)).resolves.toEqual(answer);
    }
  });
});

describe('the subscription to the updater\'s state', () => {
  function pushes() {
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    const subscribe = vi.fn((channel: string, listener: (payload: unknown) => void) => {
      const set = listeners.get(channel) ?? new Set();
      set.add(listener);
      listeners.set(channel, set);
      return () => {
        set.delete(listener);
      };
    });
    return { subscribe, push: (channel: string, payload: unknown) => listeners.get(channel)?.forEach((listener) => listener(payload)), count: (channel: string) => listeners.get(channel)?.size ?? 0 };
  }

  const VALID = [
    { kind: 'off' },
    { kind: 'idle' },
    { kind: 'idle', lastCheck: 1_766_000_000_000 },
    { kind: 'checking' },
    { kind: 'available', version: '1.20.4', canInstall: true },
    { kind: 'available', version: '1.20.4', canInstall: false },
    { kind: 'downloading', version: '1.20.4', percent: 41 },
    { kind: 'preparing', version: '1.20.4' },
    { kind: 'ready', version: '1.20.4' },
    { kind: 'failed', what: 'check', message: 'no network' },
  ];

  it('hands the page each state the shell pushed, from its own channel only, and stops when told', () => {
    const { subscribe, push, count } = pushes();
    const seen = vi.fn();
    const stop = createBridge(INFO, vi.fn(), subscribe).onUpdateState(seen);
    expect(subscribe.mock.calls[0]?.[0]).toBe(UPDATE_CHANGED);
    for (const state of VALID) push(UPDATE_CHANGED, state);
    push(SETTINGS_CHANGED, { kind: 'ready', version: '9' });
    expect(seen.mock.calls.map((call) => call[0])).toEqual(VALID);
    stop();
    expect(count(UPDATE_CHANGED)).toBe(0);
    push(UPDATE_CHANGED, { kind: 'checking' });
    expect(seen).toHaveBeenCalledTimes(VALID.length);
  });

  it('drops a push that is not a state of the updater: another kind, a missing or mistyped member, a percent or a time that is not a whole number in range', () => {
    const { subscribe, push } = pushes();
    const seen = vi.fn();
    createBridge(INFO, vi.fn(), subscribe).onUpdateState(seen);
    for (const payload of [
      undefined, null, 'ready', 5, [{ kind: 'idle' }], {}, { kind: 7 }, { kind: 'Ready', version: '1' }, { kind: 'rebooting' },
      { kind: 'idle', lastCheck: 'now' }, { kind: 'idle', lastCheck: Number.NaN }, { kind: 'idle', lastCheck: Number.POSITIVE_INFINITY },
      { kind: 'available', version: '1' }, { kind: 'available', version: 1, canInstall: true }, { kind: 'available', version: '1', canInstall: 'yes' },
      { kind: 'downloading', version: '1' }, { kind: 'downloading', version: '1', percent: '3' }, { kind: 'downloading', version: '1', percent: Number.NaN }, { kind: 'downloading', percent: 3 },
      { kind: 'ready' }, { kind: 'ready', version: null }, { kind: 'preparing' }, { kind: 'preparing', version: 4 }, { kind: 'failed' }, { kind: 'failed', what: 'check', message: 4 }, { kind: 'failed', message: 'no network' }, { kind: 'failed', what: 'restart', message: 'x' }, { kind: 'failed', what: 7, message: 'x' },
      // A percent is a whole number from 0 to 100, a time a whole number from 0 up.
      { kind: 'downloading', version: '1', percent: -1 }, { kind: 'downloading', version: '1', percent: 101 }, { kind: 'downloading', version: '1', percent: 41.5 },
      { kind: 'downloading', version: '1', percent: Number.POSITIVE_INFINITY }, { kind: 'idle', lastCheck: -1 }, { kind: 'idle', lastCheck: 1.5 },
    ]) {
      push(UPDATE_CHANGED, payload);
    }
    expect(seen).not.toHaveBeenCalled();
  });

  it('hands the page a state with nothing but its own members', () => {
    const { subscribe, push } = pushes();
    const seen = vi.fn();
    createBridge(INFO, vi.fn(), subscribe).onUpdateState(seen);
    push(UPDATE_CHANGED, { kind: 'downloading', version: '1.20.4', percent: 5, path: String.raw`C:\secret`, __proto__: { x: 1 } });
    expect(seen).toHaveBeenCalledExactlyOnceWith({ kind: 'downloading', version: '1.20.4', percent: 5 });
  });

  it('answers an unsubscribe that does nothing for something that is not a listener', () => {
    const subscribe = vi.fn(() => () => undefined);
    const bridge = createBridge(INFO, vi.fn(), subscribe);
    for (const listener of [undefined, null, 'x', 4, {}]) expect(() => bridge.onUpdateState(listener as never)()).not.toThrow();
    expect(subscribe).not.toHaveBeenCalled();
  });
});
