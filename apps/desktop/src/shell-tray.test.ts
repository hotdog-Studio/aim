// The shell with a tray (design 6.6, D103): what a close does, the hint, the menu's status line and switches, Quit and its question, and what
// a hidden window still does. The shell, its server, window, settings file and tray are the fakes of shell-harness.ts.
import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from './settings.ts';
import { ServerStartError } from './server.ts';
import { MAX_ACTIVITY_CHARS, OTHER_DEVICES_PATH, activityText } from './shell.ts';
import { flush, harness, running } from '../test/shell-harness.ts';
import type { Options } from '../test/shell-harness.ts';
import { FAILED_HEADING, TRAY_HINT_BODY, TRAY_HINT_TITLE, UNEXPECTED_EXIT_HEADING } from './texts.ts';

type Harness = ReturnType<typeof harness>;
type Kind = 'starting' | 'running' | 'stopping' | 'failed, no server' | 'failed, server alive';

/** A shell in the named state. */
async function inState(kind: Kind, options: Options = {}): Promise<Harness> {
  if (kind === 'starting') {
    const h = harness(options);
    void h.shell.start();
    await flush();
    return h;
  }
  if (kind === 'failed, server alive') {
    const h = harness(options);
    void h.shell.start();
    await flush();
    h.server.fail(new ServerStartError('timeout', 'x'));
    await flush();
    return h;
  }
  const h = await running(options);
  if (kind === 'stopping') h.shell.requestStop();
  if (kind === 'failed, no server') h.server.exit(5);
  await flush();
  return h;
}

/** The window's close, as Electron asks it. */
const close = (h: Harness): boolean => h.handlers().mayClose();

describe('what the close does, by state (design 6.6, 6.2)', () => {
  it.each([
    ['starting', false, true],
    ['running', false, true],
    ['stopping', false, false],
    ['failed, no server', true, false],
    ['failed, server alive', false, false],
  ] as const)('with a tray, %s: the close is allowed %s and the window is hidden %s', async (kind, allowed, hides) => {
    const h = await inState(kind, { tray: true });
    expect(close(h)).toBe(allowed);
    expect(h.window.hide).toHaveBeenCalledTimes(hides ? 1 : 0);
    expect(h.shell.windowHidden()).toBe(hides);
  });

  it('with a tray, a hide leaves AIM as it was: no stop, no stopping page, no quit, the state kept', async () => {
    const h = await running({ tray: true });
    close(h);
    await flush();
    expect(h.server.stop).not.toHaveBeenCalled();
    expect(h.shell.state()).toBe('running');
    expect(h.quits()).toBe(0);
    expect(h.window.showStatus).toHaveBeenCalledTimes(1);
  });

  it('with a tray, a start whose window was hidden goes on to the app', async () => {
    const h = harness({ tray: true });
    const started = h.shell.start();
    await flush();
    close(h);
    h.server.up();
    await started;
    await flush();
    expect(h.shell.state()).toBe('running');
    expect(h.window.loadApp).toHaveBeenCalledWith('http://127.0.0.1:8000');
  });

  it('with a tray, a close while stopping is refused as it always was: no second stop, no hide', async () => {
    const h = await inState('stopping', { tray: true });
    expect(close(h)).toBe(false);
    expect(close(h)).toBe(false);
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    expect(h.window.hide).not.toHaveBeenCalled();
  });

  it.each([
    ['starting', false],
    ['running', false],
    ['stopping', false],
    ['failed, no server', true],
    ['failed, server alive', false],
  ] as const)('with no tray, %s: every close is wave 2\'s (allowed %s, nothing hidden)', async (kind, allowed) => {
    const h = await inState(kind);
    expect(close(h)).toBe(allowed);
    expect(h.window.hide).not.toHaveBeenCalled();
    expect(h.shell.windowHidden()).toBe(false);
  });

  it('with no tray, a close while running stops AIM visibly', async () => {
    const h = await running();
    expect(close(h)).toBe(false);
    expect(h.shell.state()).toBe('stopping');
    expect(h.server.stop).toHaveBeenCalledTimes(1);
  });

  it('a tray whose creation throws is logged and the shell goes on without it: the close stops AIM', async () => {
    const h = await running({ trayThrows: true });
    expect(h.log).toHaveBeenCalledTimes(1);
    expect(h.shell.state()).toBe('running');
    expect(close(h)).toBe(false);
    expect(h.shell.state()).toBe('stopping');
    expect(h.window.hide).not.toHaveBeenCalled();
  });

  it('a window that cannot be hidden does not stop the close from going on as a hide', async () => {
    const h = await running({ tray: true, hideThrows: true });
    expect(close(h)).toBe(false);
    expect(h.shell.state()).toBe('running');
    expect(h.server.stop).not.toHaveBeenCalled();
  });

  it('a close after the end is allowed, so the app\'s own quit is never held by the tray', async () => {
    const h = await inState('stopping', { tray: true });
    h.server.exit(0);
    await flush();
    expect(h.shell.state()).toBe('ended');
    expect(close(h)).toBe(true);
  });

  it('makes the tray once the window exists, and not at all for a second launch', async () => {
    const h = await running({ tray: true });
    expect(h.events.indexOf('createWindow')).toBeLessThan(h.events.indexOf('createTray'));
    expect(h.createTray).toHaveBeenCalledTimes(1);
    const second = harness({ tray: true, lock: false });
    await second.shell.start();
    expect(second.createTray).not.toHaveBeenCalled();
    const noWindow = harness({ tray: true, createWindowThrows: true });
    await noWindow.shell.start();
    expect(noWindow.createTray).not.toHaveBeenCalled();
  });
});

describe('the hint, once (design 6.6)', () => {
  it('the first hide says AIM is still running, and saves that it did, keeping every other setting', async () => {
    const h = await running({ tray: true, saved: { ...DEFAULT_SETTINGS, otherDevices: true, openOnCard: false } });
    close(h);
    await flush();
    expect(h.notify).toHaveBeenCalledExactlyOnceWith({ title: 'AIM is still running', body: TRAY_HINT_BODY }, h.trayHandle);
    expect(TRAY_HINT_TITLE).toBe('AIM is still running');
    expect(TRAY_HINT_BODY).toBe("AIM stays in the tray so imports keep going. To stop it, choose Quit AIM from the tray icon's menu.");
    expect(h.file()).toEqual({ ...DEFAULT_SETTINGS, otherDevices: true, openOnCard: false, trayHintShown: true });
  });

  it('is not said again at a later close, in this run or in the next (the file says it was)', async () => {
    const h = await running({ tray: true });
    close(h);
    await flush();
    h.shell.reveal();
    close(h);
    await flush();
    expect(h.notify).toHaveBeenCalledTimes(1);
    const later = await running({ tray: true, saved: { ...DEFAULT_SETTINGS, trayHintShown: true } });
    close(later);
    await flush();
    expect(later.notify).not.toHaveBeenCalled();
    expect(later.window.hide).toHaveBeenCalledTimes(1);
  });

  it('a settings file that cannot be read does not stop the hide and the hint IS shown, once in this run, with nothing written; the next run decides again from the file', async () => {
    const h = await running({ tray: true });
    h.breakReads(new Error('held by a scanner'));
    expect(close(h)).toBe(false);
    await flush();
    expect(h.window.hide).toHaveBeenCalledTimes(1);
    expect(h.notify).toHaveBeenCalledExactlyOnceWith({ title: TRAY_HINT_TITLE, body: TRAY_HINT_BODY }, h.trayHandle);
    expect(h.writeSettings).not.toHaveBeenCalled();
    expect(h.log).toHaveBeenCalledTimes(1);
    h.breakReads(undefined);
    h.shell.reveal();
    close(h);
    await flush();
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.file().trayHintShown).toBe(false);
    const later = await running({ tray: true });
    close(later);
    await flush();
    expect(later.notify).toHaveBeenCalledTimes(1);
    expect(later.file().trayHintShown).toBe(true);
  });

  it('a settings file that cannot be written does not stop the hide: the notice is shown, and it may show again another day', async () => {
    const h = await running({ tray: true });
    h.breakWrites(true);
    expect(close(h)).toBe(false);
    await flush();
    expect(h.window.hide).toHaveBeenCalledTimes(1);
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.log).toHaveBeenCalledTimes(1);
    expect(h.file().trayHintShown).toBe(false);
    h.shell.reveal();
    close(h);
    await flush();
    expect(h.notify).toHaveBeenCalledTimes(1);
  });

  it('a notice that throws does not stop the hide or the saving', async () => {
    const h = await running({ tray: true });
    h.notify.mockImplementation(() => {
      throw new Error('no notification service');
    });
    expect(close(h)).toBe(false);
    await flush();
    expect(h.file().trayHintShown).toBe(true);
  });

  it('is told to whatever acts on the settings, like every other write', async () => {
    const h = await running({ tray: true });
    close(h);
    await flush();
    expect(h.settingsSaved).toHaveBeenCalledTimes(1);
    expect(h.settingsSaved.mock.calls[0]?.[0]).toMatchObject({ trayHintShown: true });
  });
});

describe('the menu\'s status line (design 6.6)', () => {
  it('says Starting… while AIM starts', async () => {
    const h = await inState('starting', { tray: true });
    expect(h.trayView().status).toBe('Starting…');
  });

  it('says Idle while it runs with nothing to say, and the activity text when the page gave one', async () => {
    const h = await running({ tray: true });
    expect(h.trayView().status).toBe('Idle');
    h.shell.setActivity('Importing 41 of 120');
    expect(h.trayView().status).toBe('Importing 41 of 120');
    h.shell.setActivity('');
    expect(h.trayView().status).toBe('Idle');
  });

  it('says Stopping… while it stops', async () => {
    const h = await inState('stopping', { tray: true });
    expect(h.trayView().status).toBe('Stopping…');
  });

  it('says what the failed page says: AIM has stopped for a server that ended, AIM could not start for a start that failed', async () => {
    const ended = await inState('failed, no server', { tray: true });
    expect(ended.trayView().status).toBe(UNEXPECTED_EXIT_HEADING);
    expect(ended.trayView().status).toBe('AIM has stopped');
    const start = harness({ tray: true });
    const started = start.shell.start();
    await flush();
    start.server.fail(new ServerStartError('exited', 'x', 2));
    await started;
    await flush();
    expect(start.trayView().status).toBe(FAILED_HEADING);
    expect(start.trayView().status).toBe('AIM could not start');
  });

  it('forgets the activity text when the state leaves running, and takes none after', async () => {
    const h = await running({ tray: true });
    h.shell.setActivity('Importing 41 of 120');
    h.shell.requestStop();
    expect(h.trayView().status).toBe('Stopping…');
    h.shell.setActivity('Importing 42 of 120');
    expect(h.trayView().status).toBe('Stopping…');
    h.server.exit(0);
    await flush();
    expect(h.trayView().status).not.toContain('Importing');
  });

  it('takes no activity text before the app is loaded, or once it has failed', async () => {
    const starting = await inState('starting', { tray: true });
    starting.shell.setActivity('Importing');
    expect(starting.trayView().status).toBe('Starting…');
    const failed = await inState('failed, no server', { tray: true });
    failed.shell.setActivity('Importing');
    expect(failed.trayView().status).toBe('AIM has stopped');
  });

  it('shows the menu again at every change of state and of the activity text, and not for the same text twice', async () => {
    const h = await running({ tray: true });
    const refreshes = () => h.trayHandle.refresh.mock.calls.length;
    const afterStart = refreshes();
    h.shell.setActivity('Importing 1 of 2');
    expect(refreshes()).toBe(afterStart + 1);
    h.shell.setActivity('Importing 1 of 2');
    expect(refreshes()).toBe(afterStart + 1);
    h.shell.requestStop();
    expect(refreshes()).toBe(afterStart + 2);
  });

  it('a tray that throws on refresh does not stop the shell', async () => {
    const h = await running({ tray: true });
    h.trayHandle.refresh.mockImplementation(() => {
      throw new Error('the tray is gone');
    });
    expect(() => h.shell.setActivity('Importing')).not.toThrow();
    expect(h.shell.state()).toBe('running');
  });
});

describe('the activity text (design 6.6: bounded, one line, shown as text)', () => {
  it('turns every line break and run of white space into one space and trims the ends', () => {
    expect(activityText('  Importing\n41 of\r\n120\t cards  ')).toBe('Importing 41 of 120 cards');
  });

  it('turns control characters into spaces too', () => {
    expect(activityText('a\u0000b\u001bc\u007fd')).toBe('a b c d');
  });

  it('cuts a long text to the bound and ends it in an ellipsis, without splitting a character', () => {
    const long = activityText('x'.repeat(500));
    expect([...long]).toHaveLength(MAX_ACTIVITY_CHARS);
    expect(long.endsWith('…')).toBe(true);
    const emoji = activityText('😀'.repeat(500));
    expect([...emoji]).toHaveLength(MAX_ACTIVITY_CHARS);
    expect(emoji).not.toContain('\uFFFD');
  });

  it('keeps a text that fits, as it is', () => {
    const exact = 'y'.repeat(MAX_ACTIVITY_CHARS);
    expect(activityText(exact)).toBe(exact);
  });

  it('keeps markup as the characters it is: nothing is read as anything but text', () => {
    expect(activityText('<img src=x onerror=alert(1)> & "quoted"')).toBe('<img src=x onerror=alert(1)> & "quoted"');
  });

  it('is empty (idle) for an empty text, white space only and anything that is not a string', () => {
    for (const text of ['', '   \n\t', undefined, null, 7, { text: 'x' }]) expect(activityText(text)).toBe('');
  });

  it('reaches the menu as that one line', async () => {
    const h = await running({ tray: true });
    h.shell.setActivity(`Importing\n${'z'.repeat(300)}`);
    expect(h.trayView().status).toHaveLength(MAX_ACTIVITY_CHARS);
    expect(h.trayView().status).not.toContain('\n');
  });
});

describe('the two check items (design 6.6)', () => {
  it('show startAtSignIn and openOnCard from the settings file', async () => {
    const h = await running({ tray: true, saved: { ...DEFAULT_SETTINGS, startAtSignIn: true, openOnCard: false } });
    expect(h.trayView()).toMatchObject({ startAtSignIn: true, openOnCard: false });
  });

  it('show showWindowAtSignIn from the file, and a change made by the page builds the menu again with it', async () => {
    const h = await running({ tray: true, saved: { ...DEFAULT_SETTINGS, startAtSignIn: true, showWindowAtSignIn: true } });
    expect(h.trayView()).toMatchObject({ startAtSignIn: true, showWindowAtSignIn: true });
    const before = h.trayHandle.refresh.mock.calls.length;
    await h.pageSettings().update({ showWindowAtSignIn: false });
    expect(h.trayView().showWindowAtSignIn).toBe(false);
    expect(h.trayHandle.refresh.mock.calls.length).toBeGreaterThan(before);
  });

  it("the tray's item for it writes the key and keeps every other", async () => {
    const h = await running({ tray: true, saved: { ...DEFAULT_SETTINGS, startAtSignIn: true } });
    await h.trayActions().setSwitch('showWindowAtSignIn', true);
    expect(h.file()).toEqual({ ...DEFAULT_SETTINGS, startAtSignIn: true, showWindowAtSignIn: true });
    expect(h.trayView().showWindowAtSignIn).toBe(true);
  });

  it('write the changed value into the file, keeping every other key, and the menu is built again with it', async () => {
    const h = await running({ tray: true, saved: { ...DEFAULT_SETTINGS, otherDevices: true, webPort: 8100, workerPort: 8101 } });
    const refreshes = h.trayHandle.refresh.mock.calls.length;
    await h.trayActions().setSwitch('startAtSignIn', true);
    expect(h.file()).toEqual({ ...DEFAULT_SETTINGS, otherDevices: true, webPort: 8100, workerPort: 8101, startAtSignIn: true });
    expect(h.trayView().startAtSignIn).toBe(true);
    expect(h.trayHandle.refresh.mock.calls.length).toBeGreaterThan(refreshes);
    await h.trayActions().setSwitch('openOnCard', false);
    expect(h.file()).toMatchObject({ startAtSignIn: true, openOnCard: false, otherDevices: true });
    expect(h.trayView()).toMatchObject({ startAtSignIn: true, openOnCard: false });
  });

  it('what the menu wrote is what the page\'s getSettings reads next', async () => {
    const h = await running({ tray: true });
    await h.trayActions().setSwitch('openOnCard', false);
    await expect(h.pageSettings().read()).resolves.toMatchObject({ openOnCard: false });
  });

  it('what the page wrote shows in the menu: the menu is built again from the new value, and told to what acts on the settings', async () => {
    const h = await running({ tray: true });
    expect(h.trayView().startAtSignIn).toBe(false);
    const before = h.trayHandle.refresh.mock.calls.length;
    await h.pageSettings().update({ startAtSignIn: true });
    expect(h.trayView().startAtSignIn).toBe(true);
    expect(h.trayHandle.refresh.mock.calls).toHaveLength(before + 1);
    expect(h.settingsSaved).toHaveBeenLastCalledWith(expect.objectContaining({ startAtSignIn: true }), expect.objectContaining({ startAtSignIn: false }));
  });

  it('a page write of something else leaves the menu alone, and a page read that finds a changed file brings the menu to it', async () => {
    const h = await running({ tray: true });
    const before = h.trayHandle.refresh.mock.calls.length;
    await h.pageSettings().update({ trayHintShown: true });
    expect(h.trayHandle.refresh.mock.calls).toHaveLength(before);
    await h.writeSettings({ ...DEFAULT_SETTINGS, openOnCard: false });
    await h.pageSettings().read();
    expect(h.trayView().openOnCard).toBe(false);
  });

  it.each(['startAtSignIn', 'openOnCard'] as const)('%s: a file that cannot be read leaves the item as it was, logs, and never throws', async (key) => {
    const h = await running({ tray: true });
    const before = h.trayView()[key];
    h.breakReads(new Error('held by a scanner'));
    await expect(h.trayActions().setSwitch(key, !before)).resolves.toBeUndefined();
    expect(h.log).toHaveBeenCalledTimes(1);
    expect(h.trayView()[key]).toBe(before);
    expect(h.settingsSaved).not.toHaveBeenCalled();
    expect(h.writeSettings).not.toHaveBeenCalled();
  });

  it.each(['startAtSignIn', 'openOnCard'] as const)('%s: a file that cannot be written leaves the item as it was, logs, and never throws', async (key) => {
    const h = await running({ tray: true });
    const before = h.trayView()[key];
    h.breakWrites(true);
    await expect(h.trayActions().setSwitch(key, !before)).resolves.toBeUndefined();
    expect(h.log).toHaveBeenCalledTimes(1);
    expect(h.trayView()[key]).toBe(before);
    expect(h.file()[key]).toBe(before);
    expect(h.settingsSaved).not.toHaveBeenCalled();
  });

  it('two changes made together are both kept, one after the other', async () => {
    const h = await running({ tray: true });
    const first = h.trayActions().setSwitch('startAtSignIn', true);
    const second = h.trayActions().setSwitch('openOnCard', false);
    await Promise.all([first, second]);
    expect(h.file()).toMatchObject({ startAtSignIn: true, openOnCard: false });
  });

  it('a change made after another one failed is still made', async () => {
    const h = await running({ tray: true });
    h.breakWrites(true);
    await h.trayActions().setSwitch('startAtSignIn', true);
    h.breakWrites(false);
    await h.trayActions().setSwitch('startAtSignIn', true);
    expect(h.file().startAtSignIn).toBe(true);
  });

  it('a hook that throws does not undo a write that worked, and is logged (a failed start entry must leave a trace)', async () => {
    const h = await running({ tray: true });
    const failure = new Error('the start entry could not be made');
    h.settingsSaved.mockImplementation(() => {
      throw failure;
    });
    await h.trayActions().setSwitch('startAtSignIn', true);
    expect(h.file().startAtSignIn).toBe(true);
    expect(h.log).toHaveBeenCalledExactlyOnceWith(failure);
  });

  it('a hook that returns a rejected promise is logged the same way', async () => {
    const h = await running({ tray: true });
    const failure = new Error('the registry refused');
    h.settingsSaved.mockReturnValue(Promise.reject(failure));
    await h.pageSettings().update({ startAtSignIn: true });
    await flush();
    expect(h.file().startAtSignIn).toBe(true);
    expect(h.log).toHaveBeenCalledExactlyOnceWith(failure);
  });
});

describe('Open AIM, Other devices… and Open the log folder (design 6.6)', () => {
  it('Open AIM shows the window and it is no longer hidden', async () => {
    const h = await running({ tray: true });
    close(h);
    expect(h.shell.windowHidden()).toBe(true);
    h.trayActions().open();
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
    expect(h.shell.windowHidden()).toBe(false);
  });

  it('Other devices… shows the window and opens Settings at the switch of the app\'s own origin, when the app is loaded', async () => {
    const h = await running({ tray: true });
    close(h);
    h.trayActions().otherDevices();
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
    expect(h.window.loadApp).toHaveBeenLastCalledWith('http://127.0.0.1:8000', '/settings#desktop-app');
    expect(OTHER_DEVICES_PATH).toBe('/settings#desktop-app');
  });

  it.each(['starting', 'stopping', 'failed, no server'] as const)('Other devices… in %s only shows the window', async (kind) => {
    const h = await inState(kind, { tray: true });
    const loads = h.window.loadApp.mock.calls.length;
    h.trayActions().otherDevices();
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
    expect(h.window.loadApp.mock.calls).toHaveLength(loads);
  });

  it('Open the log folder opens the folder of the log file, and only that folder, with the file manager', async () => {
    const h = await running({ tray: true });
    await h.trayActions().openLogFolder();
    const logFile = h.deps.paths.logFile;
    const folder = logFile.slice(0, logFile.lastIndexOf('\\'));
    expect(h.openPath).toHaveBeenCalledExactlyOnceWith(folder);
    expect(folder.endsWith('\\logs')).toBe(true);
  });

  it('logs the text the file manager answers when it could not open the folder', async () => {
    const h = await running({ tray: true, openPathResult: 'no file manager' });
    await h.trayActions().openLogFolder();
    expect(h.log).toHaveBeenCalledTimes(1);
  });

  it('a second launch shows the window and it is no longer hidden', async () => {
    const h = await running({ tray: true });
    close(h);
    h.shell.secondInstance();
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
    expect(h.shell.windowHidden()).toBe(false);
  });

  it('the seam for what comes next: openApp shows the window and opens the path, also from a hidden window', async () => {
    const h = await running({ tray: true });
    close(h);
    h.shell.openApp('/jobs/7');
    expect(h.window.loadApp).toHaveBeenLastCalledWith('http://127.0.0.1:8000', '/jobs/7');
    expect(h.shell.windowHidden()).toBe(false);
  });
});

describe('Quit AIM (design 6.6)', () => {
  it('with nothing running asks nothing: the window shows the stopping page, the stop is asked once, and the app quits when the supervisor has exited, the tray gone first', async () => {
    const h = await running({ tray: true });
    close(h);
    await h.trayActions().quit();
    expect(h.window.askToQuit).not.toHaveBeenCalled();
    expect(h.shell.state()).toBe('stopping');
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
    expect(h.window.showStatus).toHaveBeenLastCalledWith('Stopping AIM…', expect.any(String));
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    expect(h.quits()).toBe(0);
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(1);
    expect(h.events.indexOf('trayRemove')).toBeLessThan(h.events.indexOf('quit'));
    expect(h.trayHandle.remove).toHaveBeenCalledTimes(1);
  });

  it('with an import running asks first, on the shown window, and quits when the answer is yes', async () => {
    const h = await running({ tray: true });
    h.shell.setActivity('Importing 41 of 120');
    close(h);
    const quitting = h.trayActions().quit();
    await flush();
    expect(h.openQuestions()).toBe(1);
    expect(h.events.lastIndexOf('reveal')).toBeLessThan(h.events.lastIndexOf('ask'));
    expect(h.server.stop).not.toHaveBeenCalled();
    h.answer(true);
    await quitting;
    expect(h.shell.state()).toBe('stopping');
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(1);
  });

  it('a cancelled question changes nothing: no stop, still running, and a window that was hidden is hidden again', async () => {
    const h = await running({ tray: true });
    h.shell.setActivity('Importing 41 of 120');
    close(h);
    const quitting = h.trayActions().quit();
    await flush();
    h.answer(false);
    await quitting;
    expect(h.shell.state()).toBe('running');
    expect(h.server.stop).not.toHaveBeenCalled();
    expect(h.window.showStatus).toHaveBeenCalledTimes(1);
    expect(h.shell.windowHidden()).toBe(true);
    expect(h.events.at(-1)).toBe('hide');
    expect(h.trayView().status).toBe('Importing 41 of 120');
  });

  it('a Quit while the question for other devices is open brings the window forward and asks nothing more, and stops nothing', async () => {
    const h = await running({ tray: true });
    h.shell.setActivity('Importing 41 of 120');
    const asking = h.handlers().otherDevices.set(true);
    asking.catch(() => undefined);
    await flush();
    expect(h.openDeviceQuestions()).toBe(1);
    const revealed = h.window.reveal.mock.calls.length;
    await h.trayActions().quit();
    expect(h.openQuestions()).toBe(0);
    expect(h.window.askToQuit).not.toHaveBeenCalled();
    expect(h.window.reveal.mock.calls).toHaveLength(revealed + 1);
    expect(h.server.stop).not.toHaveBeenCalled();
    expect(h.shell.state()).toBe('running');
    h.answerDevices(false);
    await asking.catch(() => undefined);
  });

  it('the question for other devices while the quit question is open is refused with nothing shown (it counts as Keep off and is logged), and the quit question is still the one open', async () => {
    const h = await running({ tray: true });
    h.shell.setActivity('Importing 41 of 120');
    const quitting = h.trayActions().quit();
    await flush();
    expect(h.openQuestions()).toBe(1);
    await expect(h.handlers().otherDevices.set(true)).resolves.toMatchObject({ on: false });
    expect(h.log).toHaveBeenCalledWith(expect.objectContaining({ message: 'a question is already open' }));
    expect(h.openDeviceQuestions()).toBe(0);
    expect(h.openQuestions()).toBe(1);
    h.answer(false);
    await quitting;
    expect(h.shell.state()).toBe('running');
  });

  it('a second Quit while the quit question is open asks no second question and brings the window forward', async () => {
    const h = await running({ tray: true });
    h.shell.setActivity('Importing 41 of 120');
    const first = h.trayActions().quit();
    await flush();
    const revealed = h.window.reveal.mock.calls.length;
    await h.trayActions().quit();
    expect(h.openQuestions()).toBe(1);
    expect(h.window.reveal.mock.calls).toHaveLength(revealed + 1);
    h.answer(false);
    await first;
    expect(h.server.stop).not.toHaveBeenCalled();
  });

  it('a cancelled question leaves a window that was showing showing', async () => {
    const h = await running({ tray: true });
    h.shell.setActivity('Importing');
    const quitting = h.trayActions().quit();
    await flush();
    h.answer(false);
    await quitting;
    expect(h.window.hide).not.toHaveBeenCalled();
    expect(h.shell.windowHidden()).toBe(false);
  });

  it('one question at a time: a second Quit while it is open asks nothing more, and the answer is for both', async () => {
    const h = await running({ tray: true });
    h.shell.setActivity('Importing');
    const first = h.trayActions().quit();
    await flush();
    const second = h.trayActions().quit();
    await flush();
    expect(h.window.askToQuit).toHaveBeenCalledTimes(1);
    h.answer(false);
    await Promise.all([first, second]);
    const third = h.trayActions().quit();
    await flush();
    expect(h.window.askToQuit).toHaveBeenCalledTimes(2);
    h.answer(false);
    await third;
    expect(h.server.stop).not.toHaveBeenCalled();
  });

  it('a close while the question is open hides the window and the question stands; yes then quits, no leaves the window hidden', async () => {
    const h = await running({ tray: true });
    h.shell.setActivity('Importing');
    const quitting = h.trayActions().quit();
    await flush();
    expect(close(h)).toBe(false);
    expect(h.shell.windowHidden()).toBe(true);
    expect(h.window.askToQuit).toHaveBeenCalledTimes(1);
    h.answer(false);
    await quitting;
    expect(h.shell.windowHidden()).toBe(true);
    expect(h.shell.state()).toBe('running');
    const again = h.trayActions().quit();
    await flush();
    h.answer(true);
    await again;
    expect(h.shell.state()).toBe('stopping');
  });

  it('a second launch while the question is open shows the window, and a cancel then does not hide it again', async () => {
    const h = await running({ tray: true });
    h.shell.setActivity('Importing');
    close(h);
    const quitting = h.trayActions().quit();
    await flush();
    const hides = h.window.hide.mock.calls.length;
    h.shell.secondInstance();
    h.answer(false);
    await quitting;
    expect(h.window.hide.mock.calls).toHaveLength(hides);
    expect(h.shell.windowHidden()).toBe(false);
  });

  it('the server ending by itself while the question is open shows the failed page; yes then quits at once, no leaves it shown', async () => {
    const yes = await running({ tray: true });
    yes.shell.setActivity('Importing');
    close(yes);
    const quitting = yes.trayActions().quit();
    await flush();
    yes.server.exit(1);
    await flush();
    expect(yes.shell.state()).toBe('failed');
    expect(yes.window.showFailure).toHaveBeenCalledTimes(1);
    yes.answer(true);
    await quitting;
    expect(yes.quits()).toBe(1);
    expect(yes.server.stop).not.toHaveBeenCalled();

    const no = await running({ tray: true });
    no.shell.setActivity('Importing');
    close(no);
    const declined = no.trayActions().quit();
    await flush();
    no.server.exit(1);
    await flush();
    no.answer(false);
    await declined;
    expect(no.quits()).toBe(0);
    expect(no.shell.windowHidden()).toBe(false);
    expect(no.trayView().status).toBe('AIM has stopped');
  });

  it('a --quit that arrives while the question is open stops AIM without asking again, and a yes after it asks for nothing more', async () => {
    const h = await running({ tray: true });
    h.shell.setActivity('Importing');
    const quitting = h.trayActions().quit();
    await flush();
    h.shell.secondInstance(['AIM.exe', '--quit']);
    expect(h.shell.state()).toBe('stopping');
    h.answer(true);
    await quitting;
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    expect(h.window.askToQuit).toHaveBeenCalledTimes(1);
  });

  it('a question that cannot be shown is logged and changes nothing, and the next Quit goes through without it', async () => {
    const h = await running({ tray: true });
    h.shell.setActivity('Importing');
    close(h);
    const quitting = h.trayActions().quit();
    await flush();
    h.failQuestion(new Error('no dialog'));
    await expect(quitting).resolves.toBeUndefined();
    expect(h.log).toHaveBeenCalledTimes(1);
    expect(h.shell.state()).toBe('running');
    expect(h.server.stop).not.toHaveBeenCalled();
    await h.trayActions().quit();
    expect(h.window.askToQuit).toHaveBeenCalledTimes(1);
    expect(h.shell.state()).toBe('stopping');
  });

  it('asks nothing while AIM starts, and stops the start', async () => {
    const h = await inState('starting', { tray: true });
    await h.trayActions().quit();
    expect(h.window.askToQuit).not.toHaveBeenCalled();
    expect(h.shell.state()).toBe('stopping');
  });

  it('asks nothing while it is already stopping, and asks the supervisor once', async () => {
    const h = await inState('stopping', { tray: true });
    await h.trayActions().quit();
    await h.trayActions().quit();
    expect(h.window.askToQuit).not.toHaveBeenCalled();
    expect(h.server.stop).toHaveBeenCalledTimes(1);
  });

  it('quits at once, with no stopping page, when the server has gone and the failed page is up', async () => {
    const h = await inState('failed, no server', { tray: true });
    await h.trayActions().quit();
    expect(h.window.askToQuit).not.toHaveBeenCalled();
    expect(h.window.showStatus).toHaveBeenCalledTimes(1);
    expect(h.quits()).toBe(1);
    expect(h.trayHandle.remove).toHaveBeenCalledTimes(1);
  });

  it('stops a server that still lives behind a failed page, in order', async () => {
    const h = await inState('failed, server alive', { tray: true });
    await h.trayActions().quit();
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    expect(h.quits()).toBe(0);
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(1);
  });

  it('never ends the server any other way than the supervisor\'s own stop', async () => {
    const h = await running({ tray: true });
    h.shell.setActivity('Importing');
    const quitting = h.trayActions().quit();
    await flush();
    h.answer(true);
    await quitting;
    expect(Object.keys(h.server.handle).toSorted()).toEqual(['exited', 'lan', 'quitNow', 'ready', 'stop']);
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    // Quit now is the window's button while a file is finished, never part of the tray's Quit.
    expect(h.server.quitNow).not.toHaveBeenCalled();
    expect(h.quits()).toBe(0);
  });

  it('a quit after the end does nothing', async () => {
    const h = await inState('stopping', { tray: true });
    h.server.exit(0);
    await flush();
    await h.trayActions().quit();
    expect(h.quits()).toBe(1);
  });
});

describe('--quit while the window is hidden (the installer)', () => {
  it('while importing: no question, the stopping page, the stop once, the quit at the exit', async () => {
    const h = await running({ tray: true });
    h.shell.setActivity('Importing 41 of 120');
    close(h);
    h.shell.secondInstance(['AIM.exe', '--quit']);
    expect(h.window.askToQuit).not.toHaveBeenCalled();
    expect(h.shell.state()).toBe('stopping');
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(1);
  });

  it('while idle: the same, with no question', async () => {
    const h = await running({ tray: true });
    close(h);
    h.shell.secondInstance(['AIM.exe', '--quit']);
    expect(h.window.askToQuit).not.toHaveBeenCalled();
    expect(h.server.stop).toHaveBeenCalledTimes(1);
  });
});

describe('a hidden window is still AIM running (design 6.6)', () => {
  it('a server that ends by itself shows the window with the failed page, in that order', async () => {
    const h = await running({ tray: true });
    close(h);
    await flush();
    h.events.length = 0;
    h.server.exit(7);
    await flush();
    expect(h.shell.state()).toBe('failed');
    expect(h.events).toEqual(['distrust', 'trayRefresh', 'failure', 'reveal']);
    expect(h.shell.windowHidden()).toBe(false);
    expect(h.trayView().status).toBe('AIM has stopped');
  });

  it('a start that fails while the window is hidden shows the window with the failed page', async () => {
    const h = harness({ tray: true });
    const started = h.shell.start();
    await flush();
    close(h);
    h.server.fail(new ServerStartError('exited', 'x', 2));
    await started;
    await flush();
    expect(h.shell.state()).toBe('failed');
    expect(h.window.showFailure).toHaveBeenCalledTimes(1);
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
  });

  it('a failed page shown to a window that is showing does not show it again', async () => {
    const h = await running({ tray: true });
    h.server.exit(7);
    await flush();
    expect(h.window.reveal).not.toHaveBeenCalled();
  });

  it('a system shut-down asked while the window is hidden is held back, the stop is asked at once, and the app quits when the supervisor has exited', async () => {
    const h = await running({ tray: true });
    close(h);
    expect(h.handlers().holdSessionEnd(['shutdown'])).toBe(true);
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    expect(h.quits()).toBe(0);
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(1);
  });

  it('a critical end of the session is not held back, but the stop is asked all the same', async () => {
    const h = await running({ tray: true });
    close(h);
    expect(h.handlers().holdSessionEnd(['critical'])).toBe(false);
    expect(h.server.stop).toHaveBeenCalledTimes(1);
  });

  it('the final end of the session sends the stop once, whether or not the shut-down was asked about before', async () => {
    const h = await running({ tray: true });
    close(h);
    h.handlers().sessionEnded();
    h.handlers().sessionEnded();
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    const asked = await running({ tray: true });
    close(asked);
    asked.handlers().holdSessionEnd(['shutdown']);
    asked.handlers().sessionEnded();
    expect(asked.server.stop).toHaveBeenCalledTimes(1);
  });

  it('the signals and the system\'s quit, which main.ts gives the shell, stop AIM from a hidden window as they always did', async () => {
    const h = await running({ tray: true });
    close(h);
    expect(h.shell.mayQuit()).toBe(false);
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    h.shell.requestStop();
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(1);
    expect(h.shell.mayQuit()).toBe(true);
  });

  it('the tray goes when the app quits by any way: at the end of a stop, and for a second launch there is none to remove', async () => {
    const h = await running({ tray: true });
    h.shell.requestStop();
    h.server.exit(0);
    await flush();
    expect(h.trayHandle.remove).toHaveBeenCalledTimes(1);
    expect(h.events.indexOf('trayRemove')).toBeLessThan(h.events.indexOf('quit'));
    h.shell.requestStop();
    expect(h.trayHandle.remove).toHaveBeenCalledTimes(1);
  });

  it('a tray that cannot be removed does not stop the quit', async () => {
    const h = await running({ tray: true });
    h.trayHandle.remove.mockImplementation(() => {
      throw new Error('already gone');
    });
    h.shell.requestStop();
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(1);
  });
});

describe('one chain for every change of the settings file: the page, the menu, the hint and the ports', () => {
  it('a menu click and a page write made together are both in the file, and the page is answered with the document that holds both', async () => {
    const h = await running({ tray: true });
    h.holdWrites(true);
    const reads = h.readSettings.mock.calls.length;
    const menu = h.trayActions().setSwitch('openOnCard', false);
    const page = h.pageSettings().update({ trayHintShown: true });
    await flush();
    expect(h.heldWrites()).toBe(1);
    expect(h.readSettings.mock.calls).toHaveLength(reads + 1);
    h.releaseWrite();
    await flush();
    expect(h.readSettings.mock.calls).toHaveLength(reads + 2);
    h.releaseWrite();
    await menu;
    await expect(page).resolves.toMatchObject({ ...DEFAULT_SETTINGS, openOnCard: false, trayHintShown: true });
    expect(h.file()).toEqual({ ...DEFAULT_SETTINGS, openOnCard: false, trayHintShown: true });
    await expect(h.pageSettings().read()).resolves.toMatchObject(h.file());
  });

  it('the hint of the first hide and a menu click made together are both in the file', async () => {
    const h = await running({ tray: true });
    h.holdWrites(true);
    close(h);
    await flush();
    expect(h.heldWrites()).toBe(1);
    const menu = h.trayActions().setSwitch('startAtSignIn', true);
    await flush();
    h.releaseWrite();
    await flush();
    h.releaseWrite();
    await menu;
    expect(h.file()).toEqual({ ...DEFAULT_SETTINGS, trayHintShown: true, startAtSignIn: true });
  });

  it('the ports a start chooses and a page write made together are both in the file', async () => {
    const h = harness({ tray: true, busy: [8000] });
    h.holdWrites(true);
    void h.shell.start();
    await flush();
    expect(h.heldWrites()).toBe(1);
    const page = h.pageSettings().update({ trayHintShown: true });
    await flush();
    h.releaseWrite();
    await flush();
    h.releaseWrite();
    await page;
    await flush();
    expect(h.file().trayHintShown).toBe(true);
    expect(h.file().webPort).not.toBe(8000);
    expect(h.file().webPort).toBe(h.serverDeps().webPort);
  });

  it('a change that fails inside the chain is told to its own caller only, and the next one is made', async () => {
    const h = await running({ tray: true });
    h.holdWrites(true);
    const page = h.pageSettings().update({ trayHintShown: true });
    const menu = h.trayActions().setSwitch('openOnCard', false);
    const refused = expect(page).rejects.toThrow('disk full');
    await flush();
    h.breakWrites(true);
    h.releaseWrite();
    await refused;
    h.breakWrites(false);
    await flush();
    h.releaseWrite();
    await menu;
    expect(h.file()).toEqual({ ...DEFAULT_SETTINGS, openOnCard: false });
    expect(h.log).not.toHaveBeenCalled();
  });
});

describe('a Quit that must not be impossible (design 6.6)', () => {
  it('a question that could not be shown arms the next Quit of the run to quit without asking, as with nothing running', async () => {
    const h = await running({ tray: true });
    h.shell.setActivity('Importing');
    const first = h.trayActions().quit();
    await flush();
    h.failQuestion(new Error('no dialog'));
    await first;
    expect(h.server.stop).not.toHaveBeenCalled();
    await h.trayActions().quit();
    expect(h.window.askToQuit).toHaveBeenCalledTimes(1);
    expect(h.shell.state()).toBe('stopping');
    expect(h.server.stop).toHaveBeenCalledTimes(1);
  });

  it('a question that was answered Cancel arms nothing: the next Quit asks again', async () => {
    const h = await running({ tray: true });
    h.shell.setActivity('Importing');
    const first = h.trayActions().quit();
    await flush();
    h.answer(false);
    await first;
    const second = h.trayActions().quit();
    await flush();
    expect(h.window.askToQuit).toHaveBeenCalledTimes(2);
    expect(h.server.stop).not.toHaveBeenCalled();
    h.answer(false);
    await second;
  });
});

describe('--quit and the end of the session while the window is hidden during the start', () => {
  it('--quit stops the start without a question and the app quits at the exit', async () => {
    const h = await inState('starting', { tray: true });
    close(h);
    h.shell.secondInstance(['AIM.exe', '--quit']);
    expect(h.window.askToQuit).not.toHaveBeenCalled();
    expect(h.shell.state()).toBe('stopping');
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(1);
  });

  it('a system shut-down is held back, the stop is asked at once, and the app quits at the exit', async () => {
    const h = await inState('starting', { tray: true });
    close(h);
    expect(h.handlers().holdSessionEnd(['shutdown'])).toBe(true);
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(1);
  });
});
