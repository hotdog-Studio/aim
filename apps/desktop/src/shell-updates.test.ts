// The shell and the updater's state: the tray's menu follows it, the window's page is pushed it, a notification says when an update is ready (once for each version), and the
// page's calls start a check or the one action without waiting. The shell, its window, its tray and its updater are the fakes of shell-harness.ts.
import { describe, expect, it } from 'vitest';
import { OTHER_DEVICES_PATH } from './shell.ts';
import { DEFAULT_SETTINGS } from './settings.ts';
import type { UpdateState } from './updates.ts';
import { flush, harness, running } from '../test/shell-harness.ts';

const READY: UpdateState = { kind: 'ready', version: '1.20.4' };
const OFFERED: UpdateState = { kind: 'available', version: '1.20.4', canInstall: true };

describe('the state the tray shows', () => {
  it('is off for a shell that was given no updater, and nothing listens', async () => {
    const h = await running({ tray: true });
    expect(h.trayView().update).toEqual({ kind: 'off' });
    expect(h.updateListeners()).toBe(0);
    await h.trayActions().checkForUpdates();
    await h.trayActions().updateAction();
    expect(h.updates.check).not.toHaveBeenCalled();
    expect(h.updates.act).not.toHaveBeenCalled();
  });

  it('is the updater\'s state at each look of the menu', async () => {
    const h = await running({ tray: true, updates: { state: { kind: 'idle', lastCheck: 5 } } });
    expect(h.trayView().update).toEqual({ kind: 'idle', lastCheck: 5 });
    h.pushUpdate(READY);
    expect(h.trayView().update).toEqual(READY);
  });

  it('the two items run the updater\'s check and its one action, once each, and the click does not wait for either', async () => {
    const h = await running({ tray: true, updates: {} });
    // Both settle never: a download and a restart to update do not end where they were asked.
    void h.trayActions().checkForUpdates();
    void h.trayActions().updateAction();
    await flush();
    expect(h.updates.check).toHaveBeenCalledTimes(1);
    expect(h.updates.act).toHaveBeenCalledTimes(1);
    expect(h.events).toContain('updates:check');
  });
});

describe('when the tray is built again', () => {
  const refreshes = (h: Awaited<ReturnType<typeof running>>): number => h.events.filter((event) => event === 'trayRefresh').length;

  it('when the update item appears or changes its words, and when "Check for updates" is greyed or comes back', async () => {
    const h = await running({ tray: true, updates: {} });
    const before = refreshes(h);
    h.pushUpdate({ kind: 'checking' });
    expect(refreshes(h)).toBe(before + 1);
    h.pushUpdate(OFFERED);
    expect(refreshes(h)).toBe(before + 2);
    h.pushUpdate({ kind: 'downloading', version: '1.20.4', percent: 0 });
    expect(refreshes(h)).toBe(before + 3);
    h.pushUpdate(READY);
    expect(refreshes(h)).toBe(before + 4);
    h.pushUpdate({ kind: 'available', version: '1.20.4', canInstall: false });
    expect(refreshes(h)).toBe(before + 5);
  });

  it('never for a download\'s percent, and never for a state that shows the same menu', async () => {
    const h = await running({ tray: true, updates: {} });
    h.pushUpdate({ kind: 'downloading', version: '1.20.4', percent: 0 });
    const before = refreshes(h);
    for (const percent of [1, 2, 50, 99, 100]) h.pushUpdate({ kind: 'downloading', version: '1.20.4', percent });
    expect(refreshes(h)).toBe(before);
    // "idle" with a time, and "idle" without one, show the same two items.
    h.pushUpdate({ kind: 'idle' });
    const idle = refreshes(h);
    h.pushUpdate({ kind: 'idle', lastCheck: 9 });
    h.pushUpdate({ kind: 'failed', what: 'check', message: 'no network' });
    expect(refreshes(h)).toBe(idle);
  });

  it('is only the page that is told of a percent', async () => {
    const h = await running({ tray: true, updates: {} });
    h.pushUpdate({ kind: 'downloading', version: '1.20.4', percent: 3 });
    h.pushUpdate({ kind: 'downloading', version: '1.20.4', percent: 4 });
    expect(h.window.updateChanged.mock.calls.map(([state]) => state)).toEqual([
      { kind: 'downloading', version: '1.20.4', percent: 3 },
      { kind: 'downloading', version: '1.20.4', percent: 4 },
    ]);
  });

  it('is nothing for a shell with no tray, which still pushes to the page', async () => {
    const h = await running({ updates: {} });
    expect(() => h.pushUpdate(READY)).not.toThrow();
    expect(h.window.updateChanged).toHaveBeenCalledExactlyOnceWith(READY);
  });
});

describe('the push to the window\'s page', () => {
  it('sends every state the updater says, in order, and nothing before the first', async () => {
    const h = await running({ updates: {} });
    expect(h.window.updateChanged).not.toHaveBeenCalled();
    const states: UpdateState[] = [{ kind: 'checking' }, { kind: 'idle', lastCheck: 7 }, OFFERED, { kind: 'failed', what: 'check', message: 'x' }];
    for (const state of states) h.pushUpdate(state);
    expect(h.window.updateChanged.mock.calls.map(([state]) => state)).toEqual(states);
  });

  it('a window whose push fails does not stop the shell: the tray still follows and the notice still comes', async () => {
    const h = await running({ tray: true, updates: {} });
    h.window.updateChanged.mockImplementation(() => {
      throw new Error('the frame is gone');
    });
    expect(() => h.pushUpdate(READY)).not.toThrow();
    expect(h.notify).toHaveBeenCalledTimes(1);
  });
});

describe('the notification that an update is ready', () => {
  it('says which version is ready, and that AIM updates at the next stop or now, while the switch is on', async () => {
    const h = await running({ tray: true, updates: {} });
    h.notify.mockClear();
    h.pushUpdate(READY);
    expect(h.notify).toHaveBeenCalledExactlyOnceWith({ title: 'AIM 1.20.4 is ready', body: 'AIM updates when you next quit AIM, or now with "Restart to update".' }, h.trayHandle, expect.any(Function));
  });

  it('says that only the person\'s own choice updates while the switch is off, because a quit then installs nothing', async () => {
    const h = await running({ tray: true, updates: {}, saved: { ...DEFAULT_SETTINGS, autoUpdate: false } });
    h.notify.mockClear();
    h.pushUpdate(READY);
    expect(h.notify.mock.calls[0]?.[0]).toEqual({ title: 'AIM 1.20.4 is ready', body: 'AIM updates when you choose "Restart to update".' });
  });

  it('follows the switch as it is when the update becomes ready, not as it was at the start', async () => {
    const h = await running({ tray: true, updates: {} });
    h.notify.mockClear();
    await h.pageSettings().update({ autoUpdate: false });
    h.pushUpdate(READY);
    expect(h.notify.mock.calls[0]?.[0]).toMatchObject({ body: 'AIM updates when you choose "Restart to update".' });
  });

  it('comes once for each version in a run, whatever the state does between', async () => {
    const h = await running({ tray: true, updates: {} });
    h.notify.mockClear();
    h.pushUpdate(READY);
    h.pushUpdate({ kind: 'available', version: '1.20.4', canInstall: false });
    h.pushUpdate(READY);
    h.pushUpdate({ kind: 'idle' });
    h.pushUpdate(READY);
    expect(h.notify).toHaveBeenCalledTimes(1);
    h.pushUpdate({ kind: 'ready', version: '1.20.5' });
    expect(h.notify).toHaveBeenCalledTimes(2);
    expect(h.notify.mock.calls[1]?.[0]).toMatchObject({ title: 'AIM 1.20.5 is ready' });
  });

  it('comes for no other state', async () => {
    const h = await running({ tray: true, updates: {} });
    h.notify.mockClear();
    for (const state of [{ kind: 'off' }, { kind: 'idle' }, { kind: 'checking' }, OFFERED, { kind: 'downloading', version: '1.20.4', percent: 99 }, { kind: 'preparing', version: '1.20.4' }, { kind: 'failed', what: 'check', message: 'x' }] as UpdateState[]) h.pushUpdate(state);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it('comes whether or not the window is in front', async () => {
    const h = await running({ tray: true, updates: {}, front: true });
    h.notify.mockClear();
    h.pushUpdate(READY);
    expect(h.notify).toHaveBeenCalledTimes(1);
  });

  it('a click shows the window and opens the Settings pane at its anchor', async () => {
    const h = await running({ tray: true, updates: {} });
    h.notify.mockClear();
    h.pushUpdate(READY);
    const onClick = h.notify.mock.calls[0]?.[2] as () => void;
    h.window.loadApp.mockClear();
    h.window.reveal.mockClear();
    onClick();
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
    expect(h.window.loadApp).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:8000', '/settings#desktop-app');
    expect(OTHER_DEVICES_PATH).toBe('/settings#desktop-app');
  });

  it('a click after AIM has ended does nothing', async () => {
    const h = await running({ tray: true, updates: {} });
    h.notify.mockClear();
    h.pushUpdate(READY);
    const onClick = h.notify.mock.calls[0]?.[2] as () => void;
    h.shell.requestStop();
    h.server.exit(0);
    await flush();
    expect(h.shell.state()).toBe('ended');
    h.window.reveal.mockClear();
    onClick();
    expect(h.window.reveal).not.toHaveBeenCalled();
  });

  it('a notifier that throws is logged and the tray and the page still follow', async () => {
    const h = await running({ tray: true, updates: {} });
    const failure = new Error('no notification service');
    h.notify.mockImplementation(() => {
      throw failure;
    });
    expect(() => h.pushUpdate(READY)).not.toThrow();
    expect(h.log).toHaveBeenCalledWith(failure);
    expect(h.window.updateChanged).toHaveBeenCalledTimes(1);
  });

  it('is not made at all by a shell that has no notifier', async () => {
    const h = await running({ updates: {} });
    expect(() => h.pushUpdate(READY)).not.toThrow();
    expect(h.notify).not.toHaveBeenCalled();
  });
});

describe('the page\'s calls', () => {
  it('answer the state, and start a check and the action without waiting for them', async () => {
    const h = await running({ updates: { state: READY } });
    expect(h.handlers().updates.state()).toEqual(READY);
    void h.handlers().updates.check();
    void h.handlers().updates.act();
    expect(h.updates.check).toHaveBeenCalledTimes(1);
    expect(h.updates.act).toHaveBeenCalledTimes(1);
  });

  it('answer off, and start nothing, in a shell with no updater', async () => {
    const h = await running();
    expect(h.handlers().updates.state()).toEqual({ kind: 'off' });
    await expect(h.handlers().updates.check()).resolves.toBeUndefined();
    await expect(h.handlers().updates.act()).resolves.toBeUndefined();
  });

  it('the page\'s switch for automatic updates is stored like the others', async () => {
    const h = await running({ updates: {} });
    await h.pageSettings().update({ autoUpdate: false });
    expect(h.file().autoUpdate).toBe(false);
  });
});

describe('the end of the shell', () => {
  it('lets go of the updater\'s state when the app ends, and a late change does nothing', async () => {
    const h = await running({ tray: true, updates: {} });
    expect(h.updateListeners()).toBe(1);
    h.shell.requestStop();
    h.server.exit(0);
    await flush();
    expect(h.shell.state()).toBe('ended');
    expect(h.updateListeners()).toBe(0);
    h.notify.mockClear();
    h.window.updateChanged.mockClear();
    h.pushUpdate(READY);
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.window.updateChanged).not.toHaveBeenCalled();
  });

  it('a launch that was refused the lock has no window to push to and lets go of the updater at once', async () => {
    const h = harness({ tray: true, updates: {}, lock: false });
    await h.shell.start();
    expect(h.updateListeners()).toBe(0);
    h.pushUpdate(READY);
    expect(h.window.updateChanged).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
  });
});
