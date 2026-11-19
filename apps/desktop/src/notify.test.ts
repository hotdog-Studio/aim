import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { APP_USER_MODEL_ID, PRODUCT_NAME, applyAppUserModelId, createNotifier, hasStartMenuEntry, startMenuShortcutFile } from './notify.ts';
import type { NotifierDeps } from './notify.ts';
import type { DesktopPlatform } from './paths.ts';

const NOTICE = { title: 'AIM is still running', body: 'AIM stays in the tray.' };
const CONFIG = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'electron-builder.config.mjs');

function notifier(platform: DesktopPlatform, options: { entry?: boolean; supported?: boolean; showThrows?: boolean } = {}) {
  const show = vi.fn<NotifierDeps['show']>(() => {
    if (options.showThrows === true) throw new Error('no notification service');
  });
  const log = vi.fn();
  const deps: NotifierDeps = { platform, isSupported: () => options.supported ?? true, show, startMenuEntry: () => options.entry ?? false, log };
  const balloon = vi.fn();
  return { notify: createNotifier(deps).notify, show, log, tray: { balloon } };
}

describe('the application id (design 6.6)', () => {
  it('is the packager\'s APP_ID and PRODUCT_NAME, word for word (the shell cannot import the packager\'s file at run time)', () => {
    const config = readFileSync(CONFIG, 'utf8');
    expect(config).toContain(`export const APP_ID = '${APP_USER_MODEL_ID}';`);
    expect(config).toContain(`export const PRODUCT_NAME = '${PRODUCT_NAME}';`);
  });

  it('is set on Windows and nowhere else, before anything is shown', () => {
    const set = vi.fn();
    applyAppUserModelId('win32', set);
    expect(set).toHaveBeenCalledExactlyOnceWith('io.github.hotdog-studio.aim');
    const other = vi.fn();
    applyAppUserModelId('linux', other);
    expect(other).not.toHaveBeenCalled();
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

describe('showing a notice', () => {
  it('Linux: a system notification, never the balloon', () => {
    const n = notifier('linux');
    n.notify(NOTICE, n.tray);
    expect(n.show).toHaveBeenCalledExactlyOnceWith(NOTICE);
    expect(n.tray.balloon).not.toHaveBeenCalled();
  });

  it('Windows with a Start menu entry: a system notification (a toast)', () => {
    const n = notifier('win32', { entry: true });
    n.notify(NOTICE, n.tray);
    expect(n.show).toHaveBeenCalledExactlyOnceWith(NOTICE);
    expect(n.tray.balloon).not.toHaveBeenCalled();
  });

  it('Windows without one (the zip): the tray icon\'s own balloon, and no toast that Windows would not show', () => {
    const n = notifier('win32', { entry: false });
    n.notify(NOTICE, n.tray);
    expect(n.tray.balloon).toHaveBeenCalledExactlyOnceWith(NOTICE);
    expect(n.show).not.toHaveBeenCalled();
  });

  it('Windows without an entry and without a tray: the system notification is tried all the same', () => {
    const n = notifier('win32', { entry: false });
    n.notify(NOTICE);
    expect(n.show).toHaveBeenCalledExactlyOnceWith(NOTICE);
  });

  it('shows nothing where the system cannot', () => {
    const n = notifier('linux', { supported: false });
    n.notify(NOTICE, n.tray);
    expect(n.show).not.toHaveBeenCalled();
    expect(n.log).not.toHaveBeenCalled();
  });

  it('logs a notification that fails and a balloon that fails, and never throws', () => {
    const failing = notifier('linux', { showThrows: true });
    expect(() => failing.notify(NOTICE)).not.toThrow();
    expect(failing.log).toHaveBeenCalledTimes(1);
    const balloon = notifier('win32');
    balloon.tray.balloon.mockImplementation(() => {
      throw new Error('no balloon');
    });
    expect(() => balloon.notify(NOTICE, balloon.tray)).not.toThrow();
    expect(balloon.log).toHaveBeenCalledTimes(1);
  });
});
