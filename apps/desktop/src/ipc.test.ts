import { describe, expect, it, vi } from 'vitest';
import { CHANNELS, PAGE_SETTINGS } from './bridge.ts';
import { REFUSED, SETTINGS_NOT_READ, SETTINGS_NOT_SAVED, createHandlers, isTrustedCall, registerHandlers, validatePatch } from './ipc.ts';
import type { CallerRule, Handler, InvokeEventLike } from './ipc.ts';
import { DEFAULT_SETTINGS, SettingsReadError } from './settings.ts';
import type { DesktopSettings } from './settings.ts';

const ORIGIN = 'http://127.0.0.1:8000';
const OWN = { id: 'own contents' };
const rule: CallerRule = { origin: ORIGIN, isOwnContents: (sender) => sender === OWN };
const good: InvokeEventLike = { sender: OWN, senderFrame: { url: `${ORIGIN}/settings`, parent: null } };

function fakeSettings(start: DesktopSettings = { ...DEFAULT_SETTINGS }) {
  let stored = start;
  const writes: DesktopSettings[] = [];
  return {
    writes,
    read: vi.fn(async () => ({ ...stored })),
    write: vi.fn(async (next: DesktopSettings) => {
      writes.push(next);
      stored = next;
    }),
  };
}

describe('isTrustedCall', () => {
  it('accepts the window\'s own top frame on the origin', () => {
    expect(isTrustedCall(good, rule)).toBe(true);
  });

  it.each([
    ['another window\'s contents', { sender: { id: 'other' }, senderFrame: good.senderFrame }],
    ['a frame that is gone', { sender: OWN, senderFrame: null }],
    ['a frame inside a page', { sender: OWN, senderFrame: { url: `${ORIGIN}/`, parent: {} } }],
    ['another origin', { sender: OWN, senderFrame: { url: 'https://example.com/', parent: null } }],
    ['localhost instead of the loopback address', { sender: OWN, senderFrame: { url: 'http://localhost:8000/', parent: null } }],
    ['another port', { sender: OWN, senderFrame: { url: 'http://127.0.0.1:8001/', parent: null } }],
    ['a file page (the starting and failed pages)', { sender: OWN, senderFrame: { url: 'file:///C:/app/static/failed.html', parent: null } }],
    ['a page with the origin only in its user name', { sender: OWN, senderFrame: { url: `${ORIGIN}@evil.example/`, parent: null } }],
    ['a url that is not one', { sender: OWN, senderFrame: { url: 'not a url', parent: null } }],
  ] as [string, InvokeEventLike][])('refuses %s', (_name, event) => {
    expect(isTrustedCall(event, rule)).toBe(false);
  });
});

describe('validatePatch', () => {
  it('takes a patch of the shell\'s switches, each true or false, and an empty one', () => {
    expect(validatePatch({ network: true, startAtSignIn: false })).toEqual({ network: true, startAtSignIn: false });
    expect(validatePatch({})).toEqual({});
    expect(validatePatch(Object.assign(Object.create(null) as object, { openOnCard: true }))).toEqual({ openOnCard: true });
    expect([...PAGE_SETTINGS].sort()).toEqual(['network', 'openOnCard', 'startAtSignIn', 'trayHintShown']);
  });

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['a string', 'network'],
    ['a number', 1],
    ['an array', [true]],
    ['a class instance', new Date()],
    ['a port (the shell chooses them)', { webPort: 9000 }],
    ['a port beside a switch', { network: true, workerPort: 9001 }],
    ['a key nobody knows', { color: 'red' }],
    ['a switch that is not a boolean', { network: 'yes' }],
    ['a switch that is 1', { network: 1 }],
    ['a switch that is null', { network: null }],
    ['an own __proto__ key', JSON.parse('{"__proto__": {"network": true}}') as unknown],
  ])('refuses %s', (_name, payload) => {
    expect(() => validatePatch(payload)).toThrow(REFUSED);
  });
});

describe('the handlers', () => {
  it('reads the settings for the window\'s own page', async () => {
    const settings = fakeSettings({ ...DEFAULT_SETTINGS, network: true });
    const handlers = createHandlers(rule, settings);
    await expect(handlers[CHANNELS.getSettings](good)).resolves.toEqual({ ...DEFAULT_SETTINGS, network: true });
  });

  it('changes the settings: merges the patch into what is stored, writes it and answers with it', async () => {
    const settings = fakeSettings();
    const handlers = createHandlers(rule, settings);
    const next = await handlers[CHANNELS.setSettings](good, { startAtSignIn: true });
    expect(next).toEqual({ ...DEFAULT_SETTINGS, startAtSignIn: true });
    expect(settings.writes).toEqual([{ ...DEFAULT_SETTINGS, startAtSignIn: true }]);
  });

  it('does a call from another frame or origin refuse before it reads or writes anything, for each channel', async () => {
    const settings = fakeSettings();
    const handlers = createHandlers(rule, settings);
    const bad: InvokeEventLike[] = [
      { sender: { id: 'x' }, senderFrame: good.senderFrame },
      { sender: OWN, senderFrame: { url: 'https://example.com/', parent: null } },
      { sender: OWN, senderFrame: { url: `${ORIGIN}/`, parent: {} } },
      { sender: OWN, senderFrame: null },
    ];
    for (const event of bad) {
      await expect(handlers[CHANNELS.getSettings](event)).rejects.toThrow(REFUSED);
      await expect(handlers[CHANNELS.setSettings](event, { network: true })).rejects.toThrow(REFUSED);
    }
    expect(settings.read).not.toHaveBeenCalled();
    expect(settings.write).not.toHaveBeenCalled();
  });

  it('refuses a malformed payload from the right page and writes nothing', async () => {
    const settings = fakeSettings();
    const handlers = createHandlers(rule, settings);
    await expect(handlers[CHANNELS.setSettings](good, { webPort: 1 })).rejects.toThrow(REFUSED);
    await expect(handlers[CHANNELS.setSettings](good)).rejects.toThrow(REFUSED);
    expect(settings.write).not.toHaveBeenCalled();
  });

  it('applies two changes made at once one after the other, so neither is lost', async () => {
    const settings = fakeSettings();
    const handlers = createHandlers(rule, settings);
    const [a, b] = await Promise.all([handlers[CHANNELS.setSettings](good, { network: true }), handlers[CHANNELS.setSettings](good, { openOnCard: false })]);
    expect(a).toEqual({ ...DEFAULT_SETTINGS, network: true });
    expect(b).toEqual({ ...DEFAULT_SETTINGS, network: true, openOnCard: false });
  });

  it('goes on after a write that failed: the next change is applied and the failed one is told', async () => {
    const settings = fakeSettings();
    settings.write.mockRejectedValueOnce(new Error('disk full'));
    const handlers = createHandlers(rule, settings);
    const failed = handlers[CHANNELS.setSettings](good, { network: true });
    const next = handlers[CHANNELS.setSettings](good, { openOnCard: false });
    await expect(failed).rejects.toThrow(SETTINGS_NOT_SAVED);
    await expect(next).resolves.toEqual({ ...DEFAULT_SETTINGS, openOnCard: false });
  });
});

describe('a failure inside a handler', () => {
  const PATH_MESSAGE = String.raw`EPERM: operation not permitted, open 'C:\Users\José Müller\AppData\Local\AIM\desktop.json.4242.0.tmp'`;

  it('tells the page the fixed sentence for a settings file that could not be read, and writes nothing after it', async () => {
    const settings = fakeSettings();
    const log = vi.fn();
    const handlers = createHandlers(rule, settings, log);
    const failure = new SettingsReadError(String.raw`C:\Users\José Müller\AppData\Local\AIM\desktop.json`, new Error('EBUSY'));
    settings.read.mockRejectedValue(failure);
    const read = await handlers[CHANNELS.getSettings](good).then(() => new Error('it did not fail'), (error: unknown) => error as Error);
    expect(read.message).toBe(SETTINGS_NOT_READ);
    const save = await handlers[CHANNELS.setSettings](good, { network: true }).then(() => new Error('it did not fail'), (error: unknown) => error as Error);
    expect(save.message).toBe(SETTINGS_NOT_SAVED);
    expect(settings.write).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(failure);
  });

  it('tells the page a fixed sentence and keeps the real error (with its path) in the main process', async () => {
    const settings = fakeSettings();
    const log = vi.fn();
    const handlers = createHandlers(rule, settings, log);
    const failure = new Error(PATH_MESSAGE);
    settings.read.mockRejectedValueOnce(failure);
    const read = handlers[CHANNELS.getSettings](good).then(() => new Error('it did not fail'), (error: unknown) => error as Error);
    expect((await read).message).toBe(SETTINGS_NOT_READ);
    expect(log).toHaveBeenCalledWith(failure);
    settings.write.mockRejectedValueOnce(failure);
    const write = handlers[CHANNELS.setSettings](good, { network: true }).then(() => new Error('it did not fail'), (error: unknown) => error as Error);
    expect((await write).message).toBe(SETTINGS_NOT_SAVED);
    settings.read.mockRejectedValueOnce(failure);
    const readBeforeWrite = handlers[CHANNELS.setSettings](good, { network: true }).then(() => new Error('it did not fail'), (error: unknown) => error as Error);
    expect((await readBeforeWrite).message).toBe(SETTINGS_NOT_SAVED);
    expect(log).toHaveBeenCalledTimes(3);
    for (const sentence of [SETTINGS_NOT_READ, SETTINGS_NOT_SAVED]) expect(sentence).not.toMatch(/[\\/:]|EPERM|desktop\.json/);
  });
});

describe('registerHandlers', () => {
  it('registers each channel once, replacing an earlier handler, and removes them on request', async () => {
    const registered = new Map<string, (event: InvokeEventLike, ...args: unknown[]) => unknown>();
    const ipc = {
      handle: vi.fn((channel: string, listener: (event: InvokeEventLike, ...args: unknown[]) => unknown) => registered.set(channel, listener)),
      removeHandler: vi.fn((channel: string) => registered.delete(channel)),
    };
    const seen = vi.fn(async () => 'ok');
    const handlers = { [CHANNELS.getSettings]: seen as Handler, [CHANNELS.setSettings]: seen as Handler };
    const dispose = registerHandlers(ipc, handlers);
    expect([...registered.keys()].sort()).toEqual([CHANNELS.getSettings, CHANNELS.setSettings]);
    expect(ipc.removeHandler).toHaveBeenCalledTimes(2);
    await registered.get(CHANNELS.setSettings)?.(good, { network: true }, 'ignored');
    expect(seen).toHaveBeenCalledWith(good, { network: true });
    dispose();
    expect(registered.size).toBe(0);
  });
});
