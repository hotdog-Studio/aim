import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { APP_USER_MODEL_ID, MAX_HELD_NOTIFICATIONS, PRODUCT_NAME, applyAppUserModelId, createNotifier, hasStartMenuEntry, startMenuShortcutFile } from './notify.ts';
import type { NotifierDeps } from './notify.ts';
import type { DesktopPlatform } from './paths.ts';

const NOTICE = { title: 'AIM is still running', body: 'AIM stays in the tray.' };
const CONFIG = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'electron-builder.config.mjs');

type Listener = (...args: unknown[]) => void;

/** A system notification the test can click, close or fail, and the notifier over them. */
function notifier(options: { platform?: DesktopPlatform; entry?: boolean; supported?: boolean; showThrows?: boolean } = {}) {
  const shown: Array<{ notice: typeof NOTICE; listeners: Map<string, Listener>; show: ReturnType<typeof vi.fn> }> = [];
  const log = vi.fn();
  const makeNotification = vi.fn<NotifierDeps['makeNotification']>((notice) => {
    const listeners = new Map<string, Listener>();
    const show = vi.fn(() => {
      if (options.showThrows === true) throw new Error('no notification service');
    });
    shown.push({ notice, listeners, show });
    return { on: (event, listener) => listeners.set(event, listener), show };
  });
  const deps: NotifierDeps = { platform: options.platform ?? 'win32', isSupported: () => options.supported ?? true, makeNotification, startMenuEntry: () => options.entry ?? false, log };
  const balloon = vi.fn();
  const made = createNotifier(deps);
  return {
    notify: made.notify,
    held: made.held,
    makeNotification,
    shown,
    log,
    tray: { balloon },
    /** How many system notifications were shown (their `show()` was called). */
    shows: () => shown.filter((one) => one.show.mock.calls.length > 0).length,
    click: (index = 0) => shown[index]?.listeners.get('click')?.({}),
    close: (index = 0) => shown[index]?.listeners.get('close')?.({}),
    fail: (index = 0) => shown[index]?.listeners.get('failed')?.({}, 'the toast was refused'),
  };
}

describe('the application id', () => {
  it('is the packager\'s APP_ID and PRODUCT_NAME, word for word (the shell cannot import the packager\'s file at run time)', () => {
    const config = readFileSync(CONFIG, 'utf8');
    expect(config).toContain(`export const APP_ID = '${APP_USER_MODEL_ID}';`);
    expect(config).toContain(`export const PRODUCT_NAME = '${PRODUCT_NAME}';`);
  });

  it('is set before anything is shown', () => {
    const set = vi.fn();
    applyAppUserModelId(set);
    expect(set).toHaveBeenCalledExactlyOnceWith('io.github.hotdog-studio.aim');
  });
});

describe('the Start menu entry the installer writes', () => {
  it('is the per-user AIM.lnk under the roaming app-data folder, built the Windows way on any host', () => {
    expect(startMenuShortcutFile({ APPDATA: String.raw`C:\Users\José Müller\AppData\Roaming` })).toBe(String.raw`C:\Users\José Müller\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\AIM.lnk`);
  });

  it('has none without an app-data folder, and then the app has no entry', () => {
    expect(startMenuShortcutFile({})).toBeUndefined();
    expect(startMenuShortcutFile({ APPDATA: '' })).toBeUndefined();
    const exists = vi.fn(() => true);
    expect(hasStartMenuEntry({}, exists)).toBe(false);
    expect(exists).not.toHaveBeenCalled();
  });

  it('answers with whether that file is there: both answers', () => {
    const env = { APPDATA: String.raw`C:\Users\anna\AppData\Roaming` };
    const seen: string[] = [];
    expect(hasStartMenuEntry(env, (file) => (seen.push(file), true))).toBe(true);
    expect(hasStartMenuEntry(env, () => false)).toBe(false);
    expect(seen).toEqual([String.raw`C:\Users\anna\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\AIM.lnk`]);
  });
});

describe('showing a notice on Linux', () => {
  it('is a system notification, never the balloon, with a tray or without one', () => {
    const n = notifier({ platform: 'linux' });
    n.notify(NOTICE, n.tray);
    n.notify(NOTICE);
    expect(n.makeNotification).toHaveBeenCalledTimes(2);
    expect(n.makeNotification).toHaveBeenCalledWith(NOTICE);
    expect(n.shows()).toBe(2);
    expect(n.tray.balloon).not.toHaveBeenCalled();
  });

  it('never asks whether there is a Start menu entry: that is Windows\'', () => {
    const startMenuEntry = vi.fn(() => false);
    const made = createNotifier({ platform: 'linux', isSupported: () => true, makeNotification: () => ({ on: vi.fn(), show: vi.fn() }), startMenuEntry, log: vi.fn() });
    made.notify(NOTICE, { balloon: vi.fn() });
    expect(startMenuEntry).not.toHaveBeenCalled();
  });

  it('a click runs what the notice asked for', () => {
    const n = notifier({ platform: 'linux' });
    const onClick = vi.fn();
    n.notify(NOTICE, n.tray, onClick);
    n.click();
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('where the system has no notification service, says so once in the log and drops every notice', () => {
    const n = notifier({ platform: 'linux', supported: false });
    n.notify(NOTICE, n.tray);
    n.notify(NOTICE);
    n.notify({ title: 'Another', body: 'notice' }, n.tray);
    expect(n.makeNotification).not.toHaveBeenCalled();
    expect(n.tray.balloon).not.toHaveBeenCalled();
    expect(n.log).toHaveBeenCalledTimes(1);
    expect((n.log.mock.calls[0]?.[0] as Error).message).toContain('notification');
  });

  it('says nothing in the log while the system does show notifications', () => {
    const n = notifier({ platform: 'linux' });
    n.notify(NOTICE);
    expect(n.log).not.toHaveBeenCalled();
  });
});

describe('showing a notice', () => {
  it('With a Start menu entry: a system notification (a toast)', () => {
    const n = notifier({ entry: true });
    n.notify(NOTICE, n.tray);
    expect(n.makeNotification).toHaveBeenCalledExactlyOnceWith(NOTICE);
    expect(n.shows()).toBe(1);
    expect(n.tray.balloon).not.toHaveBeenCalled();
  });

  it('Without one (the zip): the tray icon\'s own balloon, and no toast that Windows would not show', () => {
    const n = notifier({ entry: false });
    n.notify(NOTICE, n.tray);
    expect(n.tray.balloon).toHaveBeenCalledExactlyOnceWith(NOTICE, undefined);
    expect(n.makeNotification).not.toHaveBeenCalled();
  });

  it('Without an entry and without a tray: the system notification is tried all the same', () => {
    const n = notifier({ entry: false });
    n.notify(NOTICE);
    expect(n.makeNotification).toHaveBeenCalledExactlyOnceWith(NOTICE);
    expect(n.shows()).toBe(1);
  });

  it('Windows shows nothing where the system cannot, and says nothing about it', () => {
    const n = notifier({ entry: true, supported: false });
    n.notify(NOTICE, n.tray);
    expect(n.makeNotification).not.toHaveBeenCalled();
    expect(n.log).not.toHaveBeenCalled();
  });

  it('logs a notification that fails and a balloon that fails, and never throws', () => {
    const failing = notifier({ entry: true, showThrows: true });
    expect(() => failing.notify(NOTICE)).not.toThrow();
    expect(failing.log).toHaveBeenCalledTimes(1);
    const balloon = notifier();
    balloon.tray.balloon.mockImplementation(() => {
      throw new Error('no balloon');
    });
    expect(() => balloon.notify(NOTICE, balloon.tray)).not.toThrow();
    expect(balloon.log).toHaveBeenCalledTimes(1);
  });
});

describe('a click on a notice', () => {
  it('a system notification\'s click runs what the notice asked for, once per click', () => {
    const n = notifier({ entry: true });
    const onClick = vi.fn();
    n.notify(NOTICE, n.tray, onClick);
    expect(onClick).not.toHaveBeenCalled();
    n.click();
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('the balloon\'s click is the same one: it is handed to the tray, which runs it when the balloon is clicked', () => {
    const n = notifier({ entry: false });
    const onClick = vi.fn();
    n.notify(NOTICE, n.tray, onClick);
    expect(n.tray.balloon).toHaveBeenCalledExactlyOnceWith(NOTICE, onClick);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('a notice that asked for nothing (the hint) does nothing when it is clicked', () => {
    const n = notifier({ entry: true });
    n.notify(NOTICE, n.tray);
    expect(() => n.click()).not.toThrow();
    expect(n.log).not.toHaveBeenCalled();
  });

  it('logs a click that fails and never throws it into Electron', () => {
    const n = notifier({ entry: true });
    n.notify(NOTICE, n.tray, () => {
      throw new Error('the window is gone');
    });
    expect(() => n.click()).not.toThrow();
    expect(n.log).toHaveBeenCalledTimes(1);
  });
});

describe('holding the system notifications (Electron may lose the click of one nobody refers to)', () => {
  it('holds a shown one until it is clicked, closed or failed, and logs the failed one', () => {
    const n = notifier({ entry: true });
    for (let i = 0; i < 4; i++) n.notify(NOTICE, n.tray, vi.fn());
    expect(n.held()).toBe(4);
    n.click(0);
    expect(n.held()).toBe(3);
    n.close(1);
    expect(n.held()).toBe(2);
    expect(n.log).not.toHaveBeenCalled();
    n.fail(2);
    expect(n.held()).toBe(1);
    expect(n.log).toHaveBeenCalledTimes(1);
    expect((n.log.mock.calls[0]?.[0] as Error).message).toContain('the toast was refused');
  });

  it('holds at most a few: more are let go, oldest first, so a system that never says "closed" cannot make it grow', () => {
    const n = notifier({ entry: true });
    for (let i = 0; i < MAX_HELD_NOTIFICATIONS + 7; i++) n.notify(NOTICE);
    expect(n.held()).toBe(MAX_HELD_NOTIFICATIONS);
  });

  it('holds none for the balloon: the tray holds that one', () => {
    const n = notifier({ entry: false });
    n.notify(NOTICE, n.tray, vi.fn());
    expect(n.held()).toBe(0);
  });
});
