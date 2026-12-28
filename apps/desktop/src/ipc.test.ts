import { describe, expect, it, vi } from 'vitest';
import { CHANNELS, PAGE_SETTINGS } from './bridge.ts';
import { LOG_FOLDER_FAILED, OTHER_DEVICES_FAILED, START_ENTRY_REFUSED } from './texts.ts';
import type { PageSettings, PageSettingsPatch } from './bridge.ts';
import { NO_UPDATES, PICKER_FAILED, REFUSED, SETTINGS_NOT_READ, SETTINGS_NOT_SAVED, UPDATE_STATE_NOT_READ, SettingsRefusedError, createHandlers, isTrustedCall, registerHandlers, validatePatch } from './ipc.ts';
import type { CallerRule, Handler, InvokeEventLike, UpdatesAccess } from './ipc.ts';
import { NO_OTHER_DEVICES, OtherDevicesError } from './network.ts';
import type { UpdateState } from './updates.ts';
import type { OtherDevicesAccess, OtherDevicesState } from './network.ts';
import { MAX_START_LENGTH } from './pickers.ts';
import type { OpenDialogOptions, PickerDialog } from './pickers.ts';
import { DEFAULT_SETTINGS, SettingsReadError } from './settings.ts';
import { createSettingsStore } from './settings-store.ts';
import type { DesktopSettings } from './settings.ts';

const ORIGIN = 'http://127.0.0.1:8000';
const OWN = { id: 'own contents' };
const rule: CallerRule = { origin: ORIGIN, isOwnContents: (sender) => sender === OWN };
const good: InvokeEventLike = { sender: OWN, senderFrame: { url: `${ORIGIN}/settings`, parent: null } };

/** The sequence number the fake's documents carry (the shell's own grows with each change: shell-settings-push.test.ts). */
const REVISION = 7;

function fakeSettings(start: DesktopSettings = { ...DEFAULT_SETTINGS }) {
  let stored = start;
  const writes: DesktopSettings[] = [];
  /** What the handlers are given to read: the document with its sequence number, as the shell gives it. */
  const read = vi.fn((): Promise<PageSettings> => Promise.resolve({ ...stored, revision: REVISION }));
  const write = vi.fn((next: DesktopSettings) => {
    writes.push(next);
    stored = next;
    return Promise.resolve();
  });
  // What the handlers are given: the file's read and the shell's own `update` over the file's read and write (`settings-store.ts`), which the mocks stand behind.
  const store = createSettingsStore({
    read: async () => {
      const { webPort, workerPort, startAtSignIn, showWindowAtSignIn, openOnCard, otherDevices, trayHintShown, menuEntry, menuEntryWritten, autoUpdate, keepAwake } = await read();
      return { webPort, workerPort, startAtSignIn, showWindowAtSignIn, openOnCard, otherDevices, trayHintShown, menuEntry, menuEntryWritten, autoUpdate, keepAwake };
    },
    write,
    log: () => undefined,
  });
  return { writes, read, write, update: (patch: PageSettingsPatch): Promise<PageSettings> => store.update(patch).then((document) => ({ ...document, revision: REVISION })) };
}

/** A dialog that is never opened: the settings tests do not use it, and a call that reaches it fails loudly. */
function noDialog(): PickerDialog {
  return { showOpenDialog: vi.fn(() => Promise.reject(new Error('no dialog expected'))) };
}

type Answer = { canceled: boolean; filePaths: string[] };

/** A dialog that answers with what the "user" chose, and records the options it was opened with. */
function fakeDialog(answer: Answer = { canceled: false, filePaths: [String.raw`D:\Photos`] }) {
  const opened: OpenDialogOptions[] = [];
  const dialog: PickerDialog = {
    showOpenDialog: vi.fn(async (options: OpenDialogOptions) => {
      opened.push(options);
      return answer;
    }),
  };
  return { dialog, opened };
}

describe('isTrustedCall', () => {
  it('accepts the window\'s own top frame on the origin', () => {
    expect(isTrustedCall(good, rule)).toBe(true);
  });

  it.each([
    ['another window\'s contents', { sender: { id: 'other' }, senderFrame: good.senderFrame }],
    ['a frame that is gone', { sender: OWN, senderFrame: null }],
    ['a frame that is not there at all', { sender: OWN, senderFrame: undefined as unknown as null }],
    ['a frame inside a page', { sender: OWN, senderFrame: { url: `${ORIGIN}/`, parent: {} } }],
    ['a frame object with no parent member (not a top frame: only a parent of null is)', { sender: OWN, senderFrame: { url: `${ORIGIN}/` } }],
    ['a frame whose parent is undefined', { sender: OWN, senderFrame: { url: `${ORIGIN}/`, parent: undefined } }],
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
    expect(validatePatch({ trayHintShown: true, startAtSignIn: false })).toEqual({ trayHintShown: true, startAtSignIn: false });
    expect(validatePatch({})).toEqual({});
    expect(validatePatch(Object.assign(Object.create(null) as object, { openOnCard: true }))).toEqual({ openOnCard: true });
    expect([...PAGE_SETTINGS].sort()).toEqual(['autoUpdate', 'keepAwake', 'menuEntry', 'openOnCard', 'showWindowAtSignIn', 'startAtSignIn', 'trayHintShown']);
  });

  it('takes the switch for automatic updates, a true or false, and nothing that only looks like it', () => {
    expect(validatePatch({ autoUpdate: false })).toEqual({ autoUpdate: false });
    expect(() => validatePatch({ autoUpdate: 'off' })).toThrow(REFUSED);
    expect(() => validatePatch({ autoUpdated: true })).toThrow(REFUSED);
  });

  it('takes the switch that keeps the computer awake during imports, a true or false, and refuses another type', () => {
    expect(validatePatch({ keepAwake: false })).toEqual({ keepAwake: false });
    expect(validatePatch({ keepAwake: true })).toEqual({ keepAwake: true });
    expect(() => validatePatch({ keepAwake: 'no' })).toThrow(REFUSED);
    expect(() => validatePatch({ keepAwake: 0 })).toThrow(REFUSED);
    expect(() => validatePatch({ keepAwake: null })).toThrow(REFUSED);
  });

  it('takes the menu entry\'s switch, and refuses the mark of whether AIM wrote it, which is the shell\'s own', () => {
    expect(validatePatch({ menuEntry: false })).toEqual({ menuEntry: false });
    expect(() => validatePatch({ menuEntryWritten: true })).toThrow(REFUSED);
    expect(() => validatePatch({ menuEntry: 'yes' })).toThrow(REFUSED);
  });

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['a string', 'trayHintShown'],
    ['a number', 1],
    ['an array', [true]],
    ['a class instance', new Date()],
    ['a port (the shell chooses them)', { webPort: 9000 }],
    ['a port beside a switch', { trayHintShown: true, workerPort: 9001 }],
    ['a key nobody knows', { color: 'red' }],
    ['a switch that is not a boolean', { trayHintShown: 'yes' }],
    ['a switch that is 1', { trayHintShown: 1 }],
    ['a switch that is null', { trayHintShown: null }],
    ['an own __proto__ key', JSON.parse('{"__proto__": {"trayHintShown": true}}') as unknown],
  ])('refuses %s', (_name, payload) => {
    expect(() => validatePatch(payload)).toThrow(REFUSED);
  });
});

describe('the handlers', () => {
  it('reads the settings for the window\'s own page', async () => {
    const settings = fakeSettings({ ...DEFAULT_SETTINGS, trayHintShown: true });
    const handlers = createHandlers({ platform: 'win32', rule, settings, dialog: noDialog() });
    await expect(handlers[CHANNELS.getSettings](good)).resolves.toEqual({ ...DEFAULT_SETTINGS, trayHintShown: true, revision: REVISION });
  });

  it('changes the settings: merges the patch into what is stored, writes it and answers with it', async () => {
    const settings = fakeSettings();
    const handlers = createHandlers({ platform: 'win32', rule, settings, dialog: noDialog() });
    const next = await handlers[CHANNELS.setSettings](good, { startAtSignIn: true });
    expect(next).toEqual({ ...DEFAULT_SETTINGS, startAtSignIn: true, revision: REVISION });
    expect(settings.writes).toEqual([{ ...DEFAULT_SETTINGS, startAtSignIn: true }]);
  });

  it('changes them through the one update of the settings, with only the patch the page sent', async () => {
    const settings = fakeSettings();
    const update = vi.spyOn(settings, 'update');
    const handlers = createHandlers({ platform: 'win32', rule, settings, dialog: noDialog() });
    await handlers[CHANNELS.setSettings](good, { trayHintShown: true });
    expect(update).toHaveBeenCalledExactlyOnceWith({ trayHintShown: true });
  });

  it('does a call from another frame or origin refuse before it reads or writes anything, for each channel', async () => {
    const settings = fakeSettings();
    const handlers = createHandlers({ platform: 'win32', rule, settings, dialog: noDialog() });
    const bad: InvokeEventLike[] = [
      { sender: { id: 'x' }, senderFrame: good.senderFrame },
      { sender: OWN, senderFrame: { url: 'https://example.com/', parent: null } },
      { sender: OWN, senderFrame: { url: `${ORIGIN}/`, parent: {} } },
      { sender: OWN, senderFrame: null },
    ];
    for (const event of bad) {
      await expect(handlers[CHANNELS.getSettings](event)).rejects.toThrow(REFUSED);
      await expect(handlers[CHANNELS.setSettings](event, { trayHintShown: true })).rejects.toThrow(REFUSED);
    }
    expect(settings.read).not.toHaveBeenCalled();
    expect(settings.write).not.toHaveBeenCalled();
  });

  it('refuses a malformed payload from the right page and writes nothing', async () => {
    const settings = fakeSettings();
    const handlers = createHandlers({ platform: 'win32', rule, settings, dialog: noDialog() });
    await expect(handlers[CHANNELS.setSettings](good, { webPort: 1 })).rejects.toThrow(REFUSED);
    await expect(handlers[CHANNELS.setSettings](good)).rejects.toThrow(REFUSED);
    expect(settings.write).not.toHaveBeenCalled();
  });

  it('applies two changes made at once one after the other, so neither is lost', async () => {
    const settings = fakeSettings();
    const handlers = createHandlers({ platform: 'win32', rule, settings, dialog: noDialog() });
    const [a, b] = await Promise.all([handlers[CHANNELS.setSettings](good, { trayHintShown: true }), handlers[CHANNELS.setSettings](good, { openOnCard: false })]);
    expect(a).toEqual({ ...DEFAULT_SETTINGS, trayHintShown: true, revision: REVISION });
    expect(b).toEqual({ ...DEFAULT_SETTINGS, trayHintShown: true, openOnCard: false, revision: REVISION });
  });

  it('goes on after a write that failed: the next change is applied and the failed one is told', async () => {
    const settings = fakeSettings();
    settings.write.mockRejectedValueOnce(new Error('disk full'));
    const handlers = createHandlers({ platform: 'win32', rule, settings, dialog: noDialog() });
    const failed = handlers[CHANNELS.setSettings](good, { trayHintShown: true });
    const next = handlers[CHANNELS.setSettings](good, { openOnCard: false });
    await expect(failed).rejects.toThrow(SETTINGS_NOT_SAVED);
    await expect(next).resolves.toEqual({ ...DEFAULT_SETTINGS, openOnCard: false, revision: REVISION });
  });
});

describe('the log folder call', () => {
  it("opens the shell's own folder for the window's own page, passing nothing the page said", async () => {
    const logFolder = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const handlers = createHandlers({ platform: 'win32', rule, settings: fakeSettings(), dialog: noDialog(), logFolder });
    await expect(handlers[CHANNELS.openLogFolder](good, { path: String.raw`C:\Windows` })).resolves.toBeUndefined();
    expect(logFolder).toHaveBeenCalledExactlyOnceWith();
  });

  it("refuses a caller that is not the window's own page, before it opens anything", async () => {
    const logFolder = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const handlers = createHandlers({ platform: 'win32', rule, settings: fakeSettings(), dialog: noDialog(), logFolder });
    await expect(handlers[CHANNELS.openLogFolder]({ sender: { id: 'other' }, senderFrame: good.senderFrame })).rejects.toThrow(REFUSED);
    await expect(handlers[CHANNELS.openLogFolder]({ sender: OWN, senderFrame: { url: 'https://example.com/', parent: null } })).rejects.toThrow(REFUSED);
    expect(logFolder).not.toHaveBeenCalled();
  });

  it('refuses every call once the web is no longer trusted', async () => {
    const logFolder = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const handlers = createHandlers({ platform: 'win32', rule: { ...rule, distrusted: () => true }, settings: fakeSettings(), dialog: noDialog(), logFolder });
    await expect(handlers[CHANNELS.openLogFolder](good)).rejects.toThrow(REFUSED);
    expect(logFolder).not.toHaveBeenCalled();
  });

  it('tells the page a fixed sentence when the folder could not be opened, and keeps the real error in the main process', async () => {
    const log = vi.fn();
    const failure = new Error(String.raw`EPERM: C:\Users\José Müller\AppData\Local\AIM\logs`);
    const handlers = createHandlers({ platform: 'win32', rule, settings: fakeSettings(), dialog: noDialog(), log, logFolder: () => Promise.reject(failure) });
    const told = await handlers[CHANNELS.openLogFolder](good).then(
      () => new Error('it did not fail'),
      (error: unknown) => error as Error,
    );
    expect(told.message).toBe(LOG_FOLDER_FAILED);
    expect(log).toHaveBeenCalledWith(failure);
    expect(LOG_FOLDER_FAILED).not.toMatch(/[\\/:]|EPERM/);
  });

  it('is a call that fails with that sentence in a shell that has no folder to open', async () => {
    const handlers = createHandlers({ platform: 'win32', rule, settings: fakeSettings(), dialog: noDialog() });
    await expect(handlers[CHANNELS.openLogFolder](good)).rejects.toThrow(LOG_FOLDER_FAILED);
  });
});

describe('the updater\'s calls', () => {
  const READY: UpdateState = { kind: 'ready', version: '1.20.4' };

  /** An updater whose `check` and `act` start something that does not end until the test says so: a download, or a stop. */
  function updater(state: UpdateState = READY) {
    const check = vi.fn<() => Promise<void>>(() => new Promise<void>(() => undefined));
    const act = vi.fn<() => Promise<void>>(() => new Promise<void>(() => undefined));
    const access: UpdatesAccess = { state: () => state, check, act };
    return { access, check, act };
  }
  const handlersOf = (access: UpdatesAccess, extra: { log?: (error: unknown) => void; distrusted?: boolean } = {}): Record<string, Handler> =>
    createHandlers({ platform: 'win32', rule: { ...rule, distrusted: () => extra.distrusted === true }, settings: fakeSettings(), dialog: noDialog(), updates: access, log: extra.log });

  it('answers the state to the window\'s own page', async () => {
    const { access } = updater();
    await expect(handlersOf(access)[CHANNELS.getUpdateState]?.(good)).resolves.toEqual(READY);
  });

  it('rejects the call with a fixed sentence and logs the failure when the state cannot be read, as the other calls\' failures are (a throw inside the handler is a rejection, not a throw)', async () => {
    const failure = new Error('the updater is gone at /home/anna/.cache/aim-updater');
    const logged: unknown[] = [];
    const access: UpdatesAccess = {
      state: () => {
        throw failure;
      },
      check: () => Promise.resolve(),
      act: () => Promise.resolve(),
    };
    const call = handlersOf(access, { log: (error) => logged.push(error) })[CHANNELS.getUpdateState]?.(good);
    expect(call).toBeInstanceOf(Promise);
    await expect(call).rejects.toThrow(new Error(UPDATE_STATE_NOT_READ));
    expect(UPDATE_STATE_NOT_READ).not.toMatch(/home|updater is gone/);
    expect(logged).toEqual([failure]);
  });

  it('starts the check and the action and answers at once, without waiting for either (a download or a stop would never answer)', async () => {
    const { access, check, act } = updater();
    const handlers = handlersOf(access);
    await expect(handlers[CHANNELS.checkForUpdates]?.(good, { anything: 1 })).resolves.toBeUndefined();
    await expect(handlers[CHANNELS.updateAction]?.(good, 'ignored')).resolves.toBeUndefined();
    expect(check).toHaveBeenCalledExactlyOnceWith();
    expect(act).toHaveBeenCalledExactlyOnceWith();
  });

  it('logs a check or an action that fails after it was answered, and tells the page nothing of it', async () => {
    const log = vi.fn();
    const failure = new Error('the release page could not be opened');
    const access: UpdatesAccess = { state: () => READY, check: () => Promise.reject(failure), act: () => Promise.reject(failure) };
    const handlers = handlersOf(access, { log });
    await expect(handlers[CHANNELS.checkForUpdates]?.(good)).resolves.toBeUndefined();
    await expect(handlers[CHANNELS.updateAction]?.(good)).resolves.toBeUndefined();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith(failure);
  });

  it('logs a check that throws at once, and still answers the page without waiting', async () => {
    const log = vi.fn();
    const failure = new Error('boom');
    const access: UpdatesAccess = {
      state: () => READY,
      check: () => {
        throw failure;
      },
      act: () => Promise.resolve(),
    };
    await expect(handlersOf(access, { log })[CHANNELS.checkForUpdates]?.(good)).resolves.toBeUndefined();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(log).toHaveBeenCalledExactlyOnceWith(failure);
  });

  it.each([CHANNELS.getUpdateState, CHANNELS.checkForUpdates, CHANNELS.updateAction])('%s refuses another window, another origin, a frame inside a page and a frame that is gone, before the updater is asked', async (channel) => {
    const { access, check, act } = updater();
    const handlers = handlersOf(access);
    for (const event of [
      { sender: { id: 'other' }, senderFrame: good.senderFrame },
      { sender: OWN, senderFrame: { url: 'https://example.com/', parent: null } },
      { sender: OWN, senderFrame: { url: `${ORIGIN}/`, parent: {} } },
      { sender: OWN, senderFrame: null },
    ] as InvokeEventLike[]) {
      await expect(handlers[channel]?.(event), JSON.stringify(event)).rejects.toThrow(REFUSED);
    }
    expect(check).not.toHaveBeenCalled();
    expect(act).not.toHaveBeenCalled();
  });

  it.each([CHANNELS.getUpdateState, CHANNELS.checkForUpdates, CHANNELS.updateAction])('%s refuses every call once the web is no longer trusted', async (channel) => {
    const { access, check, act } = updater();
    await expect(handlersOf(access, { distrusted: true })[channel]?.(good)).rejects.toThrow(REFUSED);
    expect(check).not.toHaveBeenCalled();
    expect(act).not.toHaveBeenCalled();
  });

  it('is a shell with no updater when none was given: the state is off and nothing is started', async () => {
    const handlers = createHandlers({ platform: 'win32', rule, settings: fakeSettings(), dialog: noDialog() });
    await expect(handlers[CHANNELS.getUpdateState](good)).resolves.toEqual({ kind: 'off' });
    await expect(handlers[CHANNELS.checkForUpdates](good)).resolves.toBeUndefined();
    await expect(handlers[CHANNELS.updateAction](good)).resolves.toBeUndefined();
    await expect(NO_UPDATES.check()).resolves.toBeUndefined();
    await expect(NO_UPDATES.act()).resolves.toBeUndefined();
    expect(NO_UPDATES.state()).toEqual({ kind: 'off' });
  });
});

describe('a refusal of the system, which is a sentence for the page', () => {
  it('keeps the sentence of a SettingsRefusedError and logs nothing, while any other failure stays the fixed sentence', async () => {
    const settings = fakeSettings();
    const log = vi.fn();
    const refusal = new SettingsRefusedError(START_ENTRY_REFUSED);
    const update = vi.fn<(patch: PageSettingsPatch) => Promise<PageSettings>>().mockRejectedValueOnce(refusal).mockRejectedValueOnce(new Error('disk full'));
    const handlers = createHandlers({ platform: 'win32', rule, settings: { read: settings.read, update }, dialog: noDialog(), log });
    await expect(handlers[CHANNELS.setSettings](good, { startAtSignIn: true })).rejects.toBe(refusal);
    expect(log).not.toHaveBeenCalled();
    await expect(handlers[CHANNELS.setSettings](good, { startAtSignIn: true })).rejects.toThrow(SETTINGS_NOT_SAVED);
    expect(log).toHaveBeenCalledTimes(1);
  });
});

describe('a failure inside a handler', () => {
  const PATH_MESSAGE = String.raw`EPERM: operation not permitted, open 'C:\Users\José Müller\AppData\Local\AIM\desktop.json.4242.0.tmp'`;

  it('tells the page the fixed sentence for a settings file that could not be read, and writes nothing after it', async () => {
    const settings = fakeSettings();
    const log = vi.fn();
    const handlers = createHandlers({ platform: 'win32', rule, settings, dialog: noDialog(), log });
    const failure = new SettingsReadError(String.raw`C:\Users\José Müller\AppData\Local\AIM\desktop.json`, new Error('EBUSY'));
    settings.read.mockRejectedValue(failure);
    const read = await handlers[CHANNELS.getSettings](good).then(() => new Error('it did not fail'), (error: unknown) => error as Error);
    expect(read.message).toBe(SETTINGS_NOT_READ);
    const save = await handlers[CHANNELS.setSettings](good, { trayHintShown: true }).then(() => new Error('it did not fail'), (error: unknown) => error as Error);
    expect(save.message).toBe(SETTINGS_NOT_SAVED);
    expect(settings.write).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(failure);
  });

  it('tells the page a fixed sentence and keeps the real error (with its path) in the main process', async () => {
    const settings = fakeSettings();
    const log = vi.fn();
    const handlers = createHandlers({ platform: 'win32', rule, settings, dialog: noDialog(), log });
    const failure = new Error(PATH_MESSAGE);
    settings.read.mockRejectedValueOnce(failure);
    const read = handlers[CHANNELS.getSettings](good).then(() => new Error('it did not fail'), (error: unknown) => error as Error);
    expect((await read).message).toBe(SETTINGS_NOT_READ);
    expect(log).toHaveBeenCalledWith(failure);
    settings.write.mockRejectedValueOnce(failure);
    const write = handlers[CHANNELS.setSettings](good, { trayHintShown: true }).then(() => new Error('it did not fail'), (error: unknown) => error as Error);
    expect((await write).message).toBe(SETTINGS_NOT_SAVED);
    settings.read.mockRejectedValueOnce(failure);
    const readBeforeWrite = handlers[CHANNELS.setSettings](good, { trayHintShown: true }).then(() => new Error('it did not fail'), (error: unknown) => error as Error);
    expect((await readBeforeWrite).message).toBe(SETTINGS_NOT_SAVED);
    expect(log).toHaveBeenCalledTimes(3);
    for (const sentence of [SETTINGS_NOT_READ, SETTINGS_NOT_SAVED]) expect(sentence).not.toMatch(/[\\/:]|EPERM|desktop\.json/);
  });
});

describe('the pickers\' handlers', () => {
  type Handlers = ReturnType<typeof createHandlers>;
  const folderCall = (handlers: Handlers, event: InvokeEventLike, payload?: unknown) => handlers[CHANNELS.pickFolder](event, payload);
  const fileCall = (handlers: Handlers, event: InvokeEventLike, payload?: unknown) => handlers[CHANNELS.pickFile](event, payload);
  const failureOf = (call: Promise<unknown>) => call.then(() => new Error('it did not fail'), (error: unknown) => error as Error);

  it('opens the folder dialog at the starting folder as given and answers with the folder the user chose', async () => {
    const { dialog, opened } = fakeDialog({ canceled: false, filePaths: [String.raw`D:\Photos\Trip`] });
    const handlers = createHandlers({ platform: 'win32', rule, settings: fakeSettings(), dialog });
    await expect(folderCall(handlers, good, { defaultPath: String.raw`C:\Users\José Müller\AIM` })).resolves.toBe(String.raw`D:\Photos\Trip`);
    expect(opened).toEqual([{ properties: ['openDirectory', 'createDirectory'], defaultPath: String.raw`C:\Users\José Müller\AIM` }]);
  });

  it('opens the file dialog through the kind\'s filter and answers with the file the user chose', async () => {
    const { dialog, opened } = fakeDialog({ canceled: false, filePaths: ['/luts/film.cube'] });
    const handlers = createHandlers({ platform: 'win32', rule, settings: fakeSettings(), dialog });
    await expect(fileCall(handlers, good, { kind: 'lut', defaultPath: 'D:/Luts' })).resolves.toBe('/luts/film.cube');
    expect(opened).toEqual([{ properties: ['openFile'], filters: [{ name: 'LUT files', extensions: ['cube'] }], defaultPath: 'D:/Luts' }]);
  });

  it('answers null for a cancel', async () => {
    const { dialog } = fakeDialog({ canceled: true, filePaths: [] });
    const handlers = createHandlers({ platform: 'win32', rule, settings: fakeSettings(), dialog });
    await expect(folderCall(handlers, good, {})).resolves.toBeNull();
    await expect(fileCall(handlers, good, { kind: 'lut' })).resolves.toBeNull();
  });

  it('refuses a call from another frame, window or origin before it opens any dialog, for each picker', async () => {
    const { dialog } = fakeDialog();
    const handlers = createHandlers({ platform: 'win32', rule, settings: fakeSettings(), dialog });
    const bad: InvokeEventLike[] = [
      { sender: { id: 'x' }, senderFrame: good.senderFrame },
      { sender: OWN, senderFrame: { url: 'https://example.com/', parent: null } },
      { sender: OWN, senderFrame: { url: 'http://localhost:8000/', parent: null } },
      { sender: OWN, senderFrame: { url: `${ORIGIN}/`, parent: {} } },
      { sender: OWN, senderFrame: { url: 'file:///C:/app/static/failed.html', parent: null } },
      { sender: OWN, senderFrame: null },
    ];
    for (const event of bad) {
      await expect(folderCall(handlers, event, {})).rejects.toThrow(REFUSED);
      await expect(fileCall(handlers, event, { kind: 'lut' })).rejects.toThrow(REFUSED);
    }
    expect(dialog.showOpenDialog).not.toHaveBeenCalled();
  });

  it('refuses a payload that is not what the picker takes, from the right page, and opens no dialog', async () => {
    const { dialog } = fakeDialog();
    const handlers = createHandlers({ platform: 'win32', rule, settings: fakeSettings(), dialog });
    const folderPayloads = [undefined, null, 'C:\\', { defaultPath: 7 }, { title: 'x' }, { filters: [] }, { properties: ['multiSelections'] }, { defaultPath: 'a'.repeat(MAX_START_LENGTH + 1) }];
    for (const payload of folderPayloads) {
      await expect(folderCall(handlers, good, payload), JSON.stringify(payload)).rejects.toThrow(REFUSED);
    }
    const filePayloads = [undefined, {}, { kind: 'photo' }, { kind: 'lut', extensions: ['*'] }, { kind: 'lut', filters: [] }, { kind: 'lut', defaultPath: [] }];
    for (const payload of filePayloads) {
      await expect(fileCall(handlers, good, payload), JSON.stringify(payload)).rejects.toThrow(REFUSED);
    }
    expect(dialog.showOpenDialog).not.toHaveBeenCalled();
  });

  it('refuses a call while a dialog is open, for either picker, and takes the next one once it has closed', async () => {
    let close: (answer: Answer) => void = () => undefined;
    const showOpenDialog = vi.fn(
      () =>
        new Promise<Answer>((resolve) => {
          close = resolve;
        }),
    );
    const handlers = createHandlers({ platform: 'win32', rule, settings: fakeSettings(), dialog: { showOpenDialog } });
    const first = folderCall(handlers, good, {});
    await expect(folderCall(handlers, good, {})).rejects.toThrow(REFUSED);
    await expect(fileCall(handlers, good, { kind: 'lut' })).rejects.toThrow(REFUSED);
    expect(showOpenDialog).toHaveBeenCalledTimes(1);
    close({ canceled: false, filePaths: ['/a'] });
    await expect(first).resolves.toBe('/a');
    const second = fileCall(handlers, good, { kind: 'lut' });
    expect(showOpenDialog).toHaveBeenCalledTimes(2);
    close({ canceled: true, filePaths: [] });
    await expect(second).resolves.toBeNull();
  });

  it('refuses a second dialog across handlers made twice for the same window, while one is open (the shell secures a window at every start)', async () => {
    let close: (answer: Answer) => void = () => undefined;
    const showOpenDialog = vi.fn(
      () =>
        new Promise<Answer>((resolve) => {
          close = resolve;
        }),
    );
    const dialog: PickerDialog = { showOpenDialog };
    const first = folderCall(createHandlers({ platform: 'win32', rule, settings: fakeSettings(), dialog }), good, {});
    const again = createHandlers({ platform: 'win32', rule, settings: fakeSettings(), dialog });
    await expect(folderCall(again, good, {})).rejects.toThrow(REFUSED);
    await expect(fileCall(again, good, { kind: 'lut' })).rejects.toThrow(REFUSED);
    expect(showOpenDialog).toHaveBeenCalledTimes(1);
    // Another window has its own dialog, and its own flag.
    const other = fakeDialog();
    await expect(folderCall(createHandlers({ platform: 'win32', rule, settings: fakeSettings(), dialog: other.dialog }), good, {})).resolves.toBe(String.raw`D:\Photos`);
    close({ canceled: true, filePaths: [] });
    await expect(first).resolves.toBeNull();
    // Closed, the flag is down: the next call reaches the dialog (and is not refused).
    const next = folderCall(again, good, {});
    expect(showOpenDialog).toHaveBeenCalledTimes(2);
    close({ canceled: true, filePaths: [] });
    await expect(next).resolves.toBeNull();
  });

  it('opens the dialog without a starting folder when the hint is not a plain local path (a drive and a folder), and does not refuse the call', async () => {
    const win = fakeDialog({ canceled: false, filePaths: [String.raw`D:\x`] });
    const windows = createHandlers({ platform: 'win32', rule, settings: fakeSettings(), dialog: win.dialog });
    const hints = [String.raw`\\attacker\share\x`, '//attacker/share/x', String.raw`\\?\C:\x`, String.raw`\\.\pipe\x`, 'rest:https://host:8000/repo', 's3:bucket/x', String.raw`relative\path`, '/home/me'];
    for (const defaultPath of hints) await expect(folderCall(windows, good, { defaultPath }), defaultPath).resolves.toBe(String.raw`D:\x`);
    await expect(fileCall(windows, good, { kind: 'lut', defaultPath: String.raw`\\attacker\share\a.cube` })).resolves.toBe(String.raw`D:\x`);
    expect(win.opened).toHaveLength(hints.length + 1);
    for (const options of win.opened) expect(Object.keys(options)).not.toContain('defaultPath');
  });

  it('on Linux keeps a POSIX starting folder and opens without one for a Windows path or a double slash', async () => {
    const linux = fakeDialog({ canceled: false, filePaths: ['/home/ana/x'] });
    const handlers = createHandlers({ platform: 'linux', rule, settings: fakeSettings(), dialog: linux.dialog });
    await expect(folderCall(handlers, good, { defaultPath: '/home/ana' })).resolves.toBe('/home/ana/x');
    await expect(folderCall(handlers, good, { defaultPath: String.raw`C:\Users\ana` })).resolves.toBe('/home/ana/x');
    await expect(fileCall(handlers, good, { kind: 'lut', defaultPath: '//server/share' })).resolves.toBe('/home/ana/x');
    expect(linux.opened[0]).toEqual({ properties: ['openDirectory', 'createDirectory'], defaultPath: '/home/ana' });
    expect(Object.keys(linux.opened[1] ?? {})).not.toContain('defaultPath');
    expect(Object.keys(linux.opened[2] ?? {})).not.toContain('defaultPath');
  });

  it('tells the page a fixed sentence when the dialog fails, keeps the real error in the main process, and takes the next call', async () => {
    const failure = new Error(String.raw`Cannot open C:\Users\José Müller\Pictures`);
    const showOpenDialog = vi.fn<PickerDialog['showOpenDialog']>().mockRejectedValueOnce(failure).mockResolvedValue({ canceled: false, filePaths: ['/ok'] });
    const log = vi.fn();
    const handlers = createHandlers({ platform: 'win32', rule, settings: fakeSettings(), dialog: { showOpenDialog }, log });
    expect((await failureOf(folderCall(handlers, good, {}))).message).toBe(PICKER_FAILED);
    expect(PICKER_FAILED).not.toMatch(/[\\/:]|Users|Pictures/);
    expect(log).toHaveBeenCalledWith(failure);
    await expect(folderCall(handlers, good, {})).resolves.toBe('/ok');
  });

  it('does not touch the settings: a pick, a cancel and a failure read and write none', async () => {
    const settings = fakeSettings();
    const showOpenDialog = vi
      .fn<PickerDialog['showOpenDialog']>()
      .mockResolvedValueOnce({ canceled: false, filePaths: ['/a'] })
      .mockResolvedValueOnce({ canceled: true, filePaths: [] })
      .mockRejectedValueOnce(new Error('x'));
    const handlers = createHandlers({ platform: 'win32', rule, settings, dialog: { showOpenDialog } });
    await folderCall(handlers, good, {});
    await fileCall(handlers, good, { kind: 'lut' });
    await failureOf(folderCall(handlers, good, {}));
    expect(settings.read).not.toHaveBeenCalled();
    expect(settings.write).not.toHaveBeenCalled();
  });
});

describe('the switch for other devices', () => {
  type Handlers = ReturnType<typeof createHandlers>;
  const folderCall = (handlers: Handlers, event: InvokeEventLike, payload?: unknown) => handlers[CHANNELS.pickFolder](event, payload);
  const fileCall = (handlers: Handlers, event: InvokeEventLike, payload?: unknown) => handlers[CHANNELS.pickFile](event, payload);
  const failureOf = (call: Promise<unknown>) => call.then(() => new Error('it did not fail'), (error: unknown) => error as Error);
  const STATE: OtherDevicesState = { on: true, port: 8000, addresses: [{ url: 'http://10.0.0.2:8000', interface: 'Ethernet' }], nameUrl: null, warnings: [], problem: null };

  function devices() {
    const get = vi.fn(() => Promise.resolve(STATE));
    const set = vi.fn((on: boolean) => Promise.resolve({ ...STATE, on }));
    const access: OtherDevicesAccess = { get, set };
    return { access, get, set };
  }

  const handlersOf = (access: OtherDevicesAccess, ruleOf: CallerRule = rule, log: (error: unknown) => void = () => undefined) =>
    createHandlers({ platform: 'win32', rule: ruleOf, settings: fakeSettings(), dialog: noDialog(), log, otherDevices: access });

  it('cannot be changed by the page\'s settings call: neither the new key nor the old one is a switch the page may set', () => {
    for (const key of ['otherDevices', 'network']) {
      expect(() => validatePatch({ [key]: true }), key).toThrow(REFUSED);
      expect(() => validatePatch({ [key]: false }), key).toThrow(REFUSED);
    }
    expect(PAGE_SETTINGS as readonly string[]).not.toContain('otherDevices');
    expect(PAGE_SETTINGS as readonly string[]).not.toContain('network');
  });

  it('answers the state to the window\'s own page, and turns the switch only for a true or false', async () => {
    const { access, get, set } = devices();
    const handlers = handlersOf(access);
    await expect(handlers[CHANNELS.getOtherDevices](good)).resolves.toEqual(STATE);
    await expect(handlers[CHANNELS.setOtherDevices](good, true)).resolves.toMatchObject({ on: true });
    await expect(handlers[CHANNELS.setOtherDevices](good, false)).resolves.toMatchObject({ on: false });
    expect(get).toHaveBeenCalledTimes(1);
    expect(set.mock.calls).toEqual([[true], [false]]);
  });

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['text', 'true'],
    ['a number', 1],
    ['zero', 0],
    ['an object', { on: true }],
    ['a list', [true]],
  ])('refuses a payload of %s, before the shell is asked', async (_name, payload) => {
    const { access, set } = devices();
    await expect(handlersOf(access)[CHANNELS.setOtherDevices](good, payload)).rejects.toThrow(REFUSED);
    expect(set).not.toHaveBeenCalled();
  });

  it('refuses both calls from another frame, another origin, other contents and a frame that is gone, before the shell is asked', async () => {
    const { access, get, set } = devices();
    const handlers = handlersOf(access);
    const bad: InvokeEventLike[] = [
      { sender: { id: 'x' }, senderFrame: good.senderFrame },
      { sender: OWN, senderFrame: { url: 'https://example.com/', parent: null } },
      { sender: OWN, senderFrame: { url: `${ORIGIN}/`, parent: {} } },
      { sender: OWN, senderFrame: { url: 'file:///C:/app/static/failed.html', parent: null } },
      { sender: OWN, senderFrame: null },
    ];
    for (const event of bad) {
      await expect(handlers[CHANNELS.getOtherDevices](event)).rejects.toThrow(REFUSED);
      await expect(handlers[CHANNELS.setOtherDevices](event, true)).rejects.toThrow(REFUSED);
    }
    expect(get).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });

  it('refuses every call, for the right page too, once the shell distrusts the web: whatever origin the page claims', async () => {
    let distrusted = false;
    const calls = vi.fn(() => undefined);
    const { access, get, set } = devices();
    const settings = fakeSettings();
    const handlers = createHandlers({ platform: 'win32', rule: { ...rule, distrusted: () => distrusted }, settings, dialog: noDialog(), calls: { notify: calls, setUnread: calls, deviceAttached: calls, setActivity: calls }, otherDevices: access });
    await expect(handlers[CHANNELS.getOtherDevices](good)).resolves.toEqual(STATE);
    distrusted = true;
    await expect(handlers[CHANNELS.getOtherDevices](good)).rejects.toThrow(REFUSED);
    await expect(handlers[CHANNELS.setOtherDevices](good, true)).rejects.toThrow(REFUSED);
    await expect(handlers[CHANNELS.getSettings](good)).rejects.toThrow(REFUSED);
    await expect(handlers[CHANNELS.setSettings](good, { trayHintShown: true })).rejects.toThrow(REFUSED);
    await expect(folderCall(handlers, good, {})).rejects.toThrow(REFUSED);
    await expect(fileCall(handlers, good, { kind: 'lut' })).rejects.toThrow(REFUSED);
    await handlers[CHANNELS.notify](good, { id: 1, title: 'a', body: 'b', href: '/' });
    await handlers[CHANNELS.setUnread](good, 4);
    await handlers[CHANNELS.deviceAttached](good);
    await handlers[CHANNELS.setActivity](good, 'x');
    expect(get).toHaveBeenCalledTimes(1);
    expect(set).not.toHaveBeenCalled();
    expect(calls).not.toHaveBeenCalled();
    expect(settings.write).not.toHaveBeenCalled();
  });

  it('passes the shell\'s own sentence of a refusal on to the page, and gives any other failure a fixed sentence, keeping the real error in the log', async () => {
    const refusal = new OtherDevicesError('Other devices need the sign-in to be on.');
    const failure = new Error(String.raw`EACCES: C:\Users\José Müller\AppData\desktop.json`);
    const set = vi.fn<OtherDevicesAccess['set']>().mockRejectedValueOnce(refusal).mockRejectedValueOnce(failure);
    const get = vi.fn<OtherDevicesAccess['get']>().mockRejectedValueOnce(failure);
    const log = vi.fn();
    const handlers = handlersOf({ get, set }, rule, log);
    await expect(handlers[CHANNELS.setOtherDevices](good, true)).rejects.toThrow('Other devices need the sign-in to be on.');
    const second = await failureOf(handlers[CHANNELS.setOtherDevices](good, true));
    expect(second.message).toBe(OTHER_DEVICES_FAILED);
    expect(second.message).not.toMatch(/Users|EACCES|[\\/]/);
    expect((await failureOf(handlers[CHANNELS.getOtherDevices](good))).message).toBe(OTHER_DEVICES_FAILED);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith(failure);
  });

  it('refuses with a fixed sentence when the handlers were made with no switch at all', async () => {
    const handlers = createHandlers({ platform: 'win32', rule, settings: fakeSettings(), dialog: noDialog() });
    expect((await failureOf(handlers[CHANNELS.getOtherDevices](good))).message).toBe(OTHER_DEVICES_FAILED);
    await expect(NO_OTHER_DEVICES.set(true)).rejects.toBeInstanceOf(OtherDevicesError);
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
    const handlers = {
      [CHANNELS.getSettings]: seen as Handler,
      [CHANNELS.setSettings]: seen as Handler,
      [CHANNELS.pickFolder]: seen as Handler,
      [CHANNELS.pickFile]: seen as Handler,
      [CHANNELS.notify]: seen as Handler,
      [CHANNELS.setUnread]: seen as Handler,
      [CHANNELS.deviceAttached]: seen as Handler,
      [CHANNELS.setActivity]: seen as Handler,
      [CHANNELS.getOtherDevices]: seen as Handler,
      [CHANNELS.setOtherDevices]: seen as Handler,
      [CHANNELS.openLogFolder]: seen as Handler,
      [CHANNELS.getUpdateState]: seen as Handler,
      [CHANNELS.checkForUpdates]: seen as Handler,
      [CHANNELS.updateAction]: seen as Handler,
    };
    const dispose = registerHandlers(ipc, handlers);
    expect([...registered.keys()].sort()).toEqual(Object.values(CHANNELS).sort());
    expect(ipc.removeHandler).toHaveBeenCalledTimes(Object.keys(CHANNELS).length);
    await registered.get(CHANNELS.setSettings)?.(good, { trayHintShown: true }, 'ignored');
    expect(seen).toHaveBeenCalledWith(good, { trayHintShown: true });
    dispose();
    expect(registered.size).toBe(0);
  });
});
