import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { STOPPING_CHANNELS } from './bridge.ts';
import type { StoppingView } from './finishing.ts';
import { REFUSED } from './ipc.ts';
import type { InvokeEventLike } from './ipc.ts';
import { NO_STOPPING_CALLS, createStoppingHandlers, isStoppingPageCall, registerStoppingHandlers, stoppingPagePath } from './stopping-ipc.ts';
import type { StoppingCalls } from './stopping-ipc.ts';

const STATIC_DIR = process.platform === 'win32' ? String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\app.asar.unpacked\static` : '/home/josé müller/aim/static';
const PAGE = pathToFileURL(path.join(STATIC_DIR, 'starting.html')).href;
const OWN = { id: 'own contents' };
const rule = { isOwnContents: (sender: unknown) => sender === OWN, pagePath: stoppingPagePath(STATIC_DIR) };
const fromPage = (url: string, parent: unknown = null): InvokeEventLike => ({ sender: OWN, senderFrame: { url, parent } });

const VIEW: StoppingView = { n: 3, progress: 'Finishing BIG_0001.MOV (3.2 GB of 8 GB)', announce: 'Finishing BIG_0001.MOV.', quit: { state: 'offered', label: 'Quit now', cost: 'cost' } };

describe('isStoppingPageCall: only the shell\'s own Stopping page, in the window\'s own top frame', () => {
  it('accepts the page whatever its query and fragment say, and in any case of its path (Windows paths are not case-sensitive)', () => {
    expect(isStoppingPageCall(fromPage(PAGE), rule)).toBe(true);
    expect(isStoppingPageCall(fromPage(`${PAGE}?heading=Stopping%20AIM%E2%80%A6&detail=x`), rule)).toBe(true);
    expect(isStoppingPageCall(fromPage(`${PAGE}#top`), rule)).toBe(true);
    expect(isStoppingPageCall(fromPage(PAGE.replace('starting', 'STARTING').replace('/resources', '/RESOURCES')), rule)).toBe(true);
  });

  it.each([
    ['the failed page', PAGE.replace('starting.html', 'failed.html')],
    ['a file next to it', `${PAGE}.evil`],
    ['a longer name', PAGE.replace('starting.html', 'starting.html.html')],
    ['the same name in another folder', 'file:///C:/elsewhere/static/starting.html'],
    ['the app\'s own page', 'http://127.0.0.1:8000/starting.html'],
    ['another site that names the path', 'https://example.com/starting.html'],
    ['a data page', 'data:text/html,<p>x</p>'],
    ['an address that is not one', 'not a url'],
    ['an empty address', ''],
  ])('refuses %s', (_name, url) => {
    expect(isStoppingPageCall(fromPage(url), rule)).toBe(false);
  });

  it('refuses another window\'s contents, a frame inside the page, and a frame that has gone', () => {
    expect(isStoppingPageCall({ sender: { id: 'another window' }, senderFrame: { url: PAGE, parent: null } }, rule)).toBe(false);
    expect(isStoppingPageCall(fromPage(PAGE, { frame: 'the page' }), rule)).toBe(false);
    expect(isStoppingPageCall({ sender: OWN, senderFrame: { url: PAGE, parent: undefined } }, rule)).toBe(false);
    expect(isStoppingPageCall({ sender: OWN, senderFrame: null }, rule)).toBe(false);
  });
});

function made(calls: Partial<StoppingCalls> = {}) {
  const full: StoppingCalls = { view: vi.fn(() => VIEW), quitNow: vi.fn(() => true), ...calls };
  const log = vi.fn();
  return { full, log, handlers: createStoppingHandlers({ rule, calls: full, log }) };
}

describe('the two handlers of the Stopping page', () => {
  it('give the page the view the shell holds, or null when there is none yet', async () => {
    const some = made();
    await expect(some.handlers[STOPPING_CHANNELS.getView](fromPage(PAGE))).resolves.toEqual(VIEW);
    const none = made({ view: () => undefined });
    await expect(none.handlers[STOPPING_CHANNELS.getView](fromPage(PAGE))).resolves.toBeNull();
  });

  it('ask the shell for Quit now once, and say whether it was taken', async () => {
    const taken = made();
    await expect(taken.handlers[STOPPING_CHANNELS.quitNow](fromPage(PAGE))).resolves.toBe(true);
    expect(taken.full.quitNow).toHaveBeenCalledTimes(1);
    const refused = made({ quitNow: vi.fn(() => false) });
    await expect(refused.handlers[STOPPING_CHANNELS.quitNow](fromPage(PAGE))).resolves.toBe(false);
  });

  it('refuse every call that does not come from the Stopping page, and ask the shell nothing', async () => {
    const m = made();
    for (const event of [fromPage('http://127.0.0.1:8000/'), fromPage(PAGE.replace('starting', 'failed')), fromPage(PAGE, {}), { sender: {}, senderFrame: { url: PAGE, parent: null } }]) {
      await expect(m.handlers[STOPPING_CHANNELS.getView](event)).rejects.toThrow(REFUSED);
      await expect(m.handlers[STOPPING_CHANNELS.quitNow](event)).rejects.toThrow(REFUSED);
    }
    expect(m.full.view).not.toHaveBeenCalled();
    expect(m.full.quitNow).not.toHaveBeenCalled();
  });

  it('log a shell that fails and tell the page nothing of why', async () => {
    const m = made({
      quitNow: () => {
        throw new Error('the pipe is broken at C:\\secret');
      },
      view: () => {
        throw new Error('no view');
      },
    });
    await expect(m.handlers[STOPPING_CHANNELS.quitNow](fromPage(PAGE))).rejects.toThrow('AIM could not do that just now.');
    await expect(m.handlers[STOPPING_CHANNELS.getView](fromPage(PAGE))).rejects.toThrow('AIM could not do that just now.');
    expect(m.log).toHaveBeenCalledTimes(2);
  });

  it('are a shell with nothing to say by default', () => {
    expect(NO_STOPPING_CALLS.view()).toBeUndefined();
    expect(NO_STOPPING_CALLS.quitNow()).toBe(false);
  });
});

describe('registerStoppingHandlers', () => {
  it('registers both channels, replacing earlier ones, and the answer removes them', () => {
    const registered = new Map<string, unknown>();
    const ipc = { handle: vi.fn((channel: string, listener: unknown) => registered.set(channel, listener)), removeHandler: vi.fn((channel: string) => registered.delete(channel)) };
    const remove = registerStoppingHandlers(ipc, made().handlers);
    expect([...registered.keys()].toSorted()).toEqual(Object.values(STOPPING_CHANNELS).toSorted());
    expect(ipc.removeHandler).toHaveBeenCalledTimes(2);
    remove();
    expect(registered.size).toBe(0);
  });
});
