// A page that dies or does not load while AIM runs (the final review's I1): the shell loads the app again a few times, then shows a page of its own, and does nothing when AIM is not
// running or its web is no longer trusted. The shell, its server, window and tray are the fakes of shell-harness.ts.
import { describe, expect, it } from 'vitest';
import { PAGE_RELOAD_MAX, PAGE_RELOAD_WINDOW_MS } from './page-loss.ts';
import { PAGE_LOST_HEADING, PAGE_LOST_TEXT } from './texts.ts';
import { flush, harness, running } from '../test/shell-harness.ts';

const ORIGIN = 'http://127.0.0.1:8000';

type Running = Awaited<ReturnType<typeof running>>;
const loads = (h: Running): number => h.window.loadApp.mock.calls.length;
const lose = async (h: Running, times = 1): Promise<void> => {
  for (let n = 0; n < times; n++) h.handlers().pageLost();
  await flush();
};

describe('a page that is lost while AIM runs', () => {
  it('is loaded again at the app\'s origin, and AIM stays running', async () => {
    const h = await running({ tray: true });
    expect(loads(h)).toBe(1);
    await lose(h);
    expect(loads(h)).toBe(2);
    expect(h.window.loadApp).toHaveBeenLastCalledWith(ORIGIN);
    expect(h.shell.state()).toBe('running');
    expect(h.window.showFailure).not.toHaveBeenCalled();
  });

  it('is loaded again at most three times in a minute, and the fourth loss shows the shell\'s own page for it, with the server left running', async () => {
    const h = await running({ tray: true });
    await lose(h, PAGE_RELOAD_MAX);
    expect(loads(h)).toBe(1 + PAGE_RELOAD_MAX);
    expect(h.shell.state()).toBe('running');
    await lose(h);
    expect(loads(h)).toBe(1 + PAGE_RELOAD_MAX);
    expect(h.shell.state()).toBe('failed');
    expect(h.window.showFailure).toHaveBeenCalledWith(expect.objectContaining({ heading: PAGE_LOST_HEADING, reason: PAGE_LOST_TEXT }));
    expect(h.server.stop).not.toHaveBeenCalled();
    expect(h.trayView().status).toBe(PAGE_LOST_HEADING);
    // The close of that window is what quits AIM, in order.
    expect(h.handlers().mayClose()).toBe(false);
  });

  it('counts the minute on the clock that cannot go backwards: a page lost again after the minute is loaded again', async () => {
    const h = await running({ tray: true });
    await lose(h, PAGE_RELOAD_MAX);
    h.advanceMonotonic(PAGE_RELOAD_WINDOW_MS - 1);
    // Still inside the minute: this one would be the fourth.
    const before = loads(h);
    h.advanceMonotonic(1);
    await lose(h);
    expect(loads(h)).toBe(before + 1);
    expect(h.shell.state()).toBe('running');
  });

  it('brings a window that is hidden in the tray forward when it gives up', async () => {
    const h = await running({ tray: true });
    h.handlers().mayClose();
    await flush();
    expect(h.shell.windowHidden()).toBe(true);
    const revealed = h.window.reveal.mock.calls.length;
    await lose(h, PAGE_RELOAD_MAX + 1);
    expect(h.window.reveal.mock.calls).toHaveLength(revealed + 1);
    expect(h.shell.windowHidden()).toBe(false);
  });

  it('does nothing while AIM is still starting', async () => {
    const h = harness({});
    void h.shell.start();
    await flush();
    h.handlers().pageLost();
    await flush();
    expect(h.window.loadApp).not.toHaveBeenCalled();
    expect(h.window.showFailure).not.toHaveBeenCalled();
  });

  it('does nothing while AIM stops', async () => {
    const h = await running({ tray: true });
    h.shell.requestStop();
    const before = loads(h);
    await lose(h, PAGE_RELOAD_MAX + 1);
    expect(loads(h)).toBe(before);
    expect(h.window.showFailure).not.toHaveBeenCalled();
    expect(h.shell.state()).toBe('stopping');
  });

  it('does nothing once AIM has failed', async () => {
    const h = await running({ tray: true });
    h.server.exit(7);
    await flush();
    expect(h.shell.state()).toBe('failed');
    const before = loads(h);
    const shown = h.window.showFailure.mock.calls.length;
    await lose(h, PAGE_RELOAD_MAX + 1);
    expect(loads(h)).toBe(before);
    expect(h.window.showFailure.mock.calls).toHaveLength(shown);
  });

  it('does nothing when the web is no longer trusted (a stop nobody asked for has begun)', async () => {
    const h = await running({ tray: true });
    h.say({ type: 'stopping' });
    await flush();
    const before = loads(h);
    await lose(h, PAGE_RELOAD_MAX + 1);
    expect(loads(h)).toBe(before);
    expect(h.window.showFailure.mock.calls.every(([failure]) => failure.heading !== PAGE_LOST_HEADING)).toBe(true);
  });
});
