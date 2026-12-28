// The shell and the four calls the page makes: a system notification while the user cannot see the page, the tray's unread
// picture, the window opening when a card is plugged in, and the menu's status line. The shell, its server, window, settings file and tray are
// the fakes of shell-harness.ts.
import { describe, expect, it, vi } from 'vitest';
import { MAX_SHOWN, SHOWN_WINDOW_MS } from './page-notices.ts';
import { OPEN_ON_CARD_GAP_MS } from './shell.ts';
import type { PageNotice } from './page-calls.ts';
import { flush, harness, running } from '../test/shell-harness.ts';
import type { Options } from '../test/shell-harness.ts';
import { ServerStartError } from './server.ts';

type Harness = ReturnType<typeof harness>;

const ORIGIN = 'http://127.0.0.1:8000';
const notice = (id: number, over: Partial<PageNotice> = {}): PageNotice => ({ id, title: `Card ${id} imported`, body: '340 files (6.4 GB)', href: `/jobs/${id}`, ...over });

/** What `deps.notify` was given: the notice, the tray, and the click. */
const shown = (h: Harness) => h.notify.mock.calls as Array<[{ title: string; body: string }, unknown, (() => void) | undefined]>;
/** Clicks the notification shown `index`-th. */
const clickOn = (h: Harness, index = 0): void => {
  const click = shown(h)[index]?.[2];
  if (click === undefined) throw new Error('that notification has no click');
  click();
};

/** A running shell with a tray. */
const started = (options: Options = {}): Promise<Harness> => running({ tray: true, ...options });

describe('a notification while the user cannot see the page', () => {
  it('is shown with its title and body, and the tray, so Windows can use the balloon', async () => {
    const h = await started();
    h.handlers().page.notify(notice(1));
    expect(h.notify).toHaveBeenCalledExactlyOnceWith({ title: 'Card 1 imported', body: '340 files (6.4 GB)' }, h.trayHandle, expect.any(Function));
  });

  it('is shown when the window is hidden to the tray', async () => {
    const h = await started();
    h.handlers().mayClose();
    await flush();
    h.notify.mockClear();
    h.handlers().page.notify(notice(1));
    expect(h.notify).toHaveBeenCalledTimes(1);
  });

  it('is not shown while the window is in front and focused: the page\'s own toast is there', async () => {
    const h = await started({ front: true });
    h.handlers().page.notify(notice(1));
    expect(h.notify).not.toHaveBeenCalled();
  });

  it('asks the window each time: a window that was in front and is not now (hidden, minimised, another window in front) shows the next one', async () => {
    const h = await started({ front: true });
    h.handlers().page.notify(notice(1));
    h.setFront(false);
    h.handlers().page.notify(notice(2));
    expect(shown(h).map(([n]) => n.title)).toEqual(['Card 2 imported']);
  });

  it('is shown once for each id', async () => {
    const h = await started();
    h.handlers().page.notify(notice(4));
    h.handlers().page.notify(notice(4));
    h.handlers().page.notify(notice(5));
    expect(h.notify).toHaveBeenCalledTimes(2);
  });

  it('is shown at most five in a minute: the sixth is dropped, and the first one after the minute is shown', async () => {
    const h = await started();
    for (let id = 1; id <= MAX_SHOWN; id++) h.handlers().page.notify(notice(id));
    h.handlers().page.notify(notice(MAX_SHOWN + 1));
    expect(h.notify).toHaveBeenCalledTimes(MAX_SHOWN);
    h.advanceMonotonic(SHOWN_WINDOW_MS);
    h.handlers().page.notify(notice(MAX_SHOWN + 2));
    expect(h.notify).toHaveBeenCalledTimes(MAX_SHOWN + 1);
    expect(shown(h).at(-1)?.[0].title).toBe(`Card ${MAX_SHOWN + 2} imported`);
  });

  it('is not shown once AIM is not running: the page of a stopping or stopped AIM has nothing to tell', async () => {
    const h = await started();
    h.shell.requestStop();
    h.handlers().page.notify(notice(1));
    expect(h.notify).not.toHaveBeenCalled();
  });

  it('is shown by a shell with no notifier as nothing at all, and logs a notifier that throws', async () => {
    const bare = await running();
    expect(() => bare.handlers().page.notify(notice(1))).not.toThrow();
    const h = await started();
    h.notify.mockImplementation(() => {
      throw new Error('no notification service');
    });
    expect(() => h.handlers().page.notify(notice(1))).not.toThrow();
    expect(h.log).toHaveBeenCalledTimes(1);
  });
});

describe('a click on a notification', () => {
  it('shows the window and opens the app at the notification\'s page', async () => {
    const h = await started();
    h.handlers().mayClose();
    await flush();
    // The first close shows the hint, which has no click: the notification under test is the one after it.
    h.notify.mockClear();
    h.handlers().page.notify(notice(12));
    h.window.loadApp.mockClear();
    h.window.reveal.mockClear();
    clickOn(h);
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
    expect(h.shell.windowHidden()).toBe(false);
    expect(h.window.loadApp).toHaveBeenCalledExactlyOnceWith(ORIGIN, '/jobs/12?aim_read=12');
  });

  it('opens only the path it was given: the origin is the app\'s own, whatever the page said', async () => {
    const h = await started();
    // The main process refuses a path that is not the app's own, so a notification that leads elsewhere is never shown at all.
    for (const href of ['//host/x', String.raw`/\host`, 'https://host/', '/a\u0007']) h.handlers().page.notify(notice(9, { href }));
    expect(h.notify).not.toHaveBeenCalled();
    h.handlers().page.notify(notice(10, { href: '/notifications' }));
    h.window.loadApp.mockClear();
    clickOn(h);
    expect(h.window.loadApp.mock.calls.map(([origin]) => origin)).toEqual([ORIGIN]);
  });

  it('while AIM stops, only shows the window: nothing is loaded into a page that is going', async () => {
    const h = await started();
    h.handlers().page.notify(notice(1));
    h.window.loadApp.mockClear();
    h.shell.requestStop();
    h.window.reveal.mockClear();
    clickOn(h);
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
    expect(h.window.loadApp).not.toHaveBeenCalled();
  });

  it('after a failure, only shows the window (the failed page)', async () => {
    const h = await started();
    h.handlers().page.notify(notice(1));
    h.window.loadApp.mockClear();
    h.server.exit(5);
    await flush();
    h.window.reveal.mockClear();
    clickOn(h);
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
    expect(h.window.loadApp).not.toHaveBeenCalled();
  });

  it('after AIM has quit, does nothing at all', async () => {
    const h = await started();
    h.handlers().page.notify(notice(1));
    h.shell.requestStop();
    h.server.exit(0);
    await flush();
    expect(h.shell.state()).toBe('ended');
    h.window.reveal.mockClear();
    h.window.loadApp.mockClear();
    expect(() => clickOn(h)).not.toThrow();
    expect(h.window.reveal).not.toHaveBeenCalled();
    expect(h.window.loadApp).not.toHaveBeenCalled();
  });

  it('never throws into the system when the window is gone', async () => {
    const h = await started();
    h.handlers().page.notify(notice(1));
    h.window.reveal.mockImplementation(() => {
      throw new Error('the window is gone');
    });
    expect(() => clickOn(h)).not.toThrow();
  });
});

describe('the unread icon', () => {
  it('is the unread picture while the count is above zero, and the plain one at zero', async () => {
    const h = await started();
    expect(h.trayView().unread).toBe(false);
    h.handlers().page.setUnread(3);
    expect(h.trayView().unread).toBe(true);
    h.handlers().page.setUnread(0);
    expect(h.trayView().unread).toBe(false);
  });

  it('refreshes the tray when the picture changes, and only then (not for 3, then 5, then 2)', async () => {
    const h = await started();
    const refreshes = (): number => h.events.filter((event) => event === 'trayRefresh').length;
    const before = refreshes();
    h.handlers().page.setUnread(3);
    expect(refreshes()).toBe(before + 1);
    h.handlers().page.setUnread(5);
    h.handlers().page.setUnread(2);
    expect(refreshes()).toBe(before + 1);
    h.handlers().page.setUnread(0);
    expect(refreshes()).toBe(before + 2);
  });

  it('is the plain picture whenever the state is not running: stopping, failed, and the end', async () => {
    const stopping = await started();
    stopping.handlers().page.setUnread(4);
    stopping.shell.requestStop();
    expect(stopping.trayView().unread).toBe(false);

    const failed = await started();
    failed.handlers().page.setUnread(4);
    expect(failed.trayView().unread).toBe(true);
    failed.server.exit(5);
    await flush();
    expect(failed.shell.state()).toBe('failed');
    expect(failed.trayView().unread).toBe(false);
  });

  it('refreshes the tray when the state leaves running, so the plain picture is set at once', async () => {
    const h = await started();
    h.handlers().page.setUnread(4);
    const before = h.events.filter((event) => event === 'trayRefresh').length;
    h.shell.requestStop();
    expect(h.events.filter((event) => event === 'trayRefresh').length).toBeGreaterThan(before);
  });

  it('takes no count before AIM is running', async () => {
    const h = harness({ tray: true });
    void h.shell.start();
    await flush();
    h.handlers().page.setUnread(4);
    h.server.up();
    await flush();
    expect(h.shell.state()).toBe('running');
    expect(h.trayView().unread).toBe(false);
  });
});

describe('opening the window when a card is plugged in', () => {
  it('shows the window, as Open AIM does, when the switch is on (it is, by default)', async () => {
    const h = await started();
    h.handlers().mayClose();
    await flush();
    expect(h.shell.windowHidden()).toBe(true);
    h.window.reveal.mockClear();
    h.handlers().page.deviceAttached();
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
    expect(h.shell.windowHidden()).toBe(false);
  });

  it('shows the window at most once in five seconds: a page that calls in a loop cannot hold the foreground, and the first call after the gap shows it again', async () => {
    const h = await started();
    h.window.reveal.mockClear();
    h.handlers().page.deviceAttached();
    h.advanceMonotonic(OPEN_ON_CARD_GAP_MS - 1);
    h.handlers().page.deviceAttached();
    h.handlers().page.deviceAttached();
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
    h.advanceMonotonic(1);
    h.handlers().page.deviceAttached();
    expect(h.window.reveal).toHaveBeenCalledTimes(2);
    expect(OPEN_ON_CARD_GAP_MS).toBe(5000);
  });

  it('does not count a call the switch refused: turning it on and plugging a card in at once still shows the window', async () => {
    const h = await started({ saved: { webPort: 8000, workerPort: 8001, startAtSignIn: false, showWindowAtSignIn: false, openOnCard: false, otherDevices: false, trayHintShown: false, menuEntry: true, menuEntryWritten: false, autoUpdate: true, keepAwake: true } });
    h.window.reveal.mockClear();
    h.handlers().page.deviceAttached();
    await h.trayActions().setSwitch('openOnCard', true);
    h.handlers().page.deviceAttached();
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
  });

  it('never navigates: the page the user was on stays', async () => {
    const h = await started();
    h.window.loadApp.mockClear();
    h.handlers().page.deviceAttached();
    expect(h.window.loadApp).not.toHaveBeenCalled();
  });

  it('does nothing when the switch is off', async () => {
    const h = await started({ saved: { webPort: 8000, workerPort: 8001, startAtSignIn: false, showWindowAtSignIn: false, openOnCard: false, otherDevices: false, trayHintShown: false, menuEntry: true, menuEntryWritten: false, autoUpdate: true, keepAwake: true } });
    h.window.reveal.mockClear();
    h.handlers().page.deviceAttached();
    expect(h.window.reveal).not.toHaveBeenCalled();
  });

  it('follows the switch as the tray\'s menu changes it, either way', async () => {
    const h = await started();
    await h.trayActions().setSwitch('openOnCard', false);
    h.window.reveal.mockClear();
    h.handlers().page.deviceAttached();
    expect(h.window.reveal).not.toHaveBeenCalled();
    await h.trayActions().setSwitch('openOnCard', true);
    h.handlers().page.deviceAttached();
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
  });

  it('follows the switch as the page changes it', async () => {
    const h = await started();
    await h.pageSettings().update({ openOnCard: false });
    h.window.reveal.mockClear();
    h.handlers().page.deviceAttached();
    expect(h.window.reveal).not.toHaveBeenCalled();
  });

  it('does nothing when the settings could not be read, so the switch cannot be known', async () => {
    const h = harness({ tray: true, readFails: new Error('locked by a scanner') });
    await h.shell.start();
    await flush();
    expect(h.shell.state()).toBe('failed');
    h.window.reveal.mockClear();
    h.handlers().page.deviceAttached();
    expect(h.window.reveal).not.toHaveBeenCalled();
  });

  it('does nothing once AIM is stopping or has failed', async () => {
    const h = await started();
    h.shell.requestStop();
    h.window.reveal.mockClear();
    h.handlers().page.deviceAttached();
    expect(h.window.reveal).not.toHaveBeenCalled();
  });

  it('does nothing before the app is loaded, even from a stale page', async () => {
    const h = harness({ tray: true });
    void h.shell.start();
    await flush();
    h.window.reveal.mockClear();
    h.handlers().page.deviceAttached();
    expect(h.window.reveal).not.toHaveBeenCalled();
    h.server.fail(new ServerStartError('exited', 'x', 1));
    await flush();
  });
});

describe('the activity line', () => {
  it('is what the page says AIM is doing, and Idle for the empty text', async () => {
    const h = await started();
    h.handlers().page.setActivity('Importing 41 of 120');
    expect(h.trayView().status).toBe('Importing 41 of 120');
    h.handlers().page.setActivity('');
    expect(h.trayView().status).toBe('Idle');
  });

  it('is shown as the menu line only, and the Quit question is asked only while it is not empty', async () => {
    const h = await started();
    h.handlers().page.setActivity('2 imports running');
    const quit = h.trayActions().quit();
    await flush();
    expect(h.openQuestions()).toBe(1);
    h.answer(false);
    await quit;
    h.handlers().page.setActivity('');
    const again = vi.fn();
    void h.trayActions().quit().then(again);
    await flush();
    expect(h.openQuestions()).toBe(0);
  });
});
