// The four calls that tell the shell what is going on, as the main process receives them: each is checked like the settings calls
// (`isTrustedCall`, then the payload), does nothing when refused, and answers the page nothing either way.
import { describe, expect, it, vi } from 'vitest';
import { CHANNELS } from './bridge.ts';
import { createHandlers } from './ipc.ts';
import type { CallerRule, InvokeEventLike, SettingsAccess } from './ipc.ts';
import { MAX_BODY_CHARS, MAX_TITLE_CHARS } from './page-calls.ts';
import type { PageCalls } from './page-calls.ts';
import type { PickerDialog } from './pickers.ts';
import { DEFAULT_SETTINGS } from './settings.ts';

const ORIGIN = 'http://127.0.0.1:8000';
const OWN = { id: 'own contents' };
const rule: CallerRule = { origin: ORIGIN, isOwnContents: (sender) => sender === OWN };
const good: InvokeEventLike = { sender: OWN, senderFrame: { url: `${ORIGIN}/jobs`, parent: null } };

const NOTICE = { id: 7, title: 'SONY-1 imported', body: '340 files (6.4 GB) in 4 min 12 s.', href: '/jobs/12' };

/** The handlers over a shell whose four calls are stubs that record what they were given. */
function made() {
  const settings = { read: vi.fn(() => Promise.resolve({ ...DEFAULT_SETTINGS, revision: 1 })), update: vi.fn(() => Promise.resolve({ ...DEFAULT_SETTINGS, revision: 1 })) } satisfies SettingsAccess;
  const dialog = { showOpenDialog: vi.fn(() => Promise.reject(new Error('no dialog expected'))) } satisfies PickerDialog;
  const calls = {
    notify: vi.fn<PageCalls['notify']>(),
    setUnread: vi.fn<PageCalls['setUnread']>(),
    deviceAttached: vi.fn<PageCalls['deviceAttached']>(),
    setActivity: vi.fn<PageCalls['setActivity']>(),
  } satisfies PageCalls;
  const log = vi.fn();
  const handlers = createHandlers({ platform: 'win32', rule, settings, dialog, log, calls });
  return { settings, dialog, calls, log, handlers };
}

describe('the four calls that tell the shell what is going on', () => {
  it('pass what the page gave to the shell, and answer nothing', async () => {
    const { calls, handlers } = made();
    await expect(handlers[CHANNELS.notify](good, NOTICE)).resolves.toBeUndefined();
    await expect(handlers[CHANNELS.setUnread](good, 3)).resolves.toBeUndefined();
    await expect(handlers[CHANNELS.deviceAttached](good)).resolves.toBeUndefined();
    await expect(handlers[CHANNELS.setActivity](good, 'Importing 41 of 120')).resolves.toBeUndefined();
    expect(calls.notify).toHaveBeenCalledExactlyOnceWith(NOTICE);
    expect(calls.setUnread).toHaveBeenCalledExactlyOnceWith(3);
    expect(calls.deviceAttached).toHaveBeenCalledOnce();
    expect(calls.setActivity).toHaveBeenCalledExactlyOnceWith('Importing 41 of 120');
  });

  it('take the empty activity text (no job is running) and a count of zero', async () => {
    const { calls, handlers } = made();
    await handlers[CHANNELS.setActivity](good, '');
    await handlers[CHANNELS.setUnread](good, 0);
    expect(calls.setActivity).toHaveBeenCalledExactlyOnceWith('');
    expect(calls.setUnread).toHaveBeenCalledExactlyOnceWith(0);
  });

  it.each([
    ['another window\'s contents', { sender: { id: 'x' }, senderFrame: good.senderFrame }],
    ['another origin', { sender: OWN, senderFrame: { url: 'https://example.com/', parent: null } }],
    ['the loopback address by name', { sender: OWN, senderFrame: { url: 'http://localhost:8000/', parent: null } }],
    ['another port', { sender: OWN, senderFrame: { url: 'http://127.0.0.1:8001/', parent: null } }],
    ['a frame inside a page', { sender: OWN, senderFrame: { url: `${ORIGIN}/`, parent: {} } }],
    ['a frame that is gone', { sender: OWN, senderFrame: null }],
    ['a page of the shell\'s own (file:)', { sender: OWN, senderFrame: { url: 'file:///C:/app/static/failed.html', parent: null } }],
  ] as [string, InvokeEventLike][])('are refused from %s: nothing is done, nothing is logged and the page is told nothing', async (_name, event) => {
    const { calls, log, handlers } = made();
    await expect(handlers[CHANNELS.notify](event, NOTICE)).resolves.toBeUndefined();
    await expect(handlers[CHANNELS.setUnread](event, 3)).resolves.toBeUndefined();
    await expect(handlers[CHANNELS.deviceAttached](event)).resolves.toBeUndefined();
    await expect(handlers[CHANNELS.setActivity](event, 'Importing')).resolves.toBeUndefined();
    for (const call of Object.values(calls)) expect(call).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it.each([
    ['nothing', undefined],
    ['text', 'SONY-1 imported'],
    ['a notice with an id of zero', { ...NOTICE, id: 0 }],
    ['a notice with an id that is text', { ...NOTICE, id: '7' }],
    ['a notice with no title', { ...NOTICE, title: '' }],
    ['a notice with a title over the limit', { ...NOTICE, title: 'a'.repeat(MAX_TITLE_CHARS + 1) }],
    ['a notice with a NUL in its title', { ...NOTICE, title: 'Card\u0000' }],
    ['a notice with a tab in its body', { ...NOTICE, body: '340\tfiles' }],
    ['a notice with a body over the limit', { ...NOTICE, body: 'a'.repeat(MAX_BODY_CHARS + 1) }],
    ['a notice that leads to another host', { ...NOTICE, href: '//host/x' }],
    ['a notice that leads to a backslash host', { ...NOTICE, href: String.raw`/\host` }],
    ['a notice that leads to an address', { ...NOTICE, href: 'https://host/' }],
    ['a notice whose path has a control character', { ...NOTICE, href: '/jobs/\u0007' }],
    ['a notice whose path is over the limit', { ...NOTICE, href: `/${'a'.repeat(600)}` }],
    ['a notice with a key more', { ...NOTICE, extra: 1 }],
  ])('refuse a malformed notice from the right page, %s, and do nothing', async (_name, payload) => {
    const { calls, handlers } = made();
    await expect(handlers[CHANNELS.notify](good, payload)).resolves.toBeUndefined();
    expect(calls.notify).not.toHaveBeenCalled();
  });

  it.each([-1, 1.5, Number.NaN, '3', null, undefined, {}, true])('refuse an unread count of %s and do nothing', async (count) => {
    const { calls, handlers } = made();
    await expect(handlers[CHANNELS.setUnread](good, count)).resolves.toBeUndefined();
    expect(calls.setUnread).not.toHaveBeenCalled();
  });

  it.each([undefined, null, 4, {}, ['x'], 'a'.repeat(500)])('refuse an activity text of %s and do nothing (it is not the empty text)', async (text) => {
    const { calls, handlers } = made();
    await expect(handlers[CHANNELS.setActivity](good, text)).resolves.toBeUndefined();
    expect(calls.setActivity).not.toHaveBeenCalled();
  });

  it('log a shell that fails, and still answer nothing to the page', async () => {
    const { calls, log, handlers } = made();
    const failure = new Error('the tray is gone');
    for (const call of [calls.notify, calls.setUnread, calls.deviceAttached, calls.setActivity]) {
      call.mockImplementation(() => {
        throw failure;
      });
    }
    await expect(handlers[CHANNELS.notify](good, NOTICE)).resolves.toBeUndefined();
    await expect(handlers[CHANNELS.setUnread](good, 1)).resolves.toBeUndefined();
    await expect(handlers[CHANNELS.deviceAttached](good)).resolves.toBeUndefined();
    await expect(handlers[CHANNELS.setActivity](good, 'x')).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledTimes(4);
    expect(log).toHaveBeenCalledWith(failure);
  });

  it('do nothing when the handlers were made without them, and never touch the settings or a dialog', async () => {
    const { settings, dialog } = made();
    const bare = createHandlers({ platform: 'win32', rule, settings, dialog });
    await expect(bare[CHANNELS.notify](good, NOTICE)).resolves.toBeUndefined();
    await expect(bare[CHANNELS.deviceAttached](good)).resolves.toBeUndefined();
    expect(settings.read).not.toHaveBeenCalled();
    expect(settings.update).not.toHaveBeenCalled();
    expect(dialog.showOpenDialog).not.toHaveBeenCalled();
  });
});
