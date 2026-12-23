// A stand-in for the desktop app's bridge, `window.aimDesktop`, for the component specs: the page is mounted in an ordinary
// browser, so the shell's preload is not there and a spec sets the object itself. Each picker is a stub that answers with what the spec
// says the "user" chose in the system's dialog, so what the page asks of the dialog can be read back. The four calls that tell the shell what is
// going on are stubs too: `@notify`, `@setUnread`, `@deviceAttached` and `@setActivity` record what the page passed. The two calls of the switch
// for other devices are `@getOtherDevices` and `@setOtherDevices`, and the shell behind them is what `installBridge` gives back: it remembers the switch
// as the shell does (turning it on makes the state the spec said it becomes, turning it off makes it off), and the spec may change what it says or make it refuse.

import type { AimDesktop, DesktopPlatform, DesktopSettings, MenuEntryKind, OtherDevicesState, PageSettings } from '../../src/lib/desktop.ts';

const holder = (win: Window): { aimDesktop?: unknown } => win as unknown as { aimDesktop?: unknown };

export interface StandInOptions {
  /** What the folder dialog answers: the folder chosen, or `null` for a cancel. */
  folder?: string | null;
  /** What the file dialog answers: the file chosen, or `null` for a cancel. */
  file?: string | null;
  /** The sentence the shell gave for under the import folder, or `null`. */
  note?: string | null;
  /** The pickers fail instead (the dialog could not be opened). */
  fail?: boolean;
  /** The system the app runs on. Default: win32. */
  platform?: DesktopPlatform;
  /** The switch for other devices: the state `getOtherDevices` answers first (default: off), the state turning it on makes it (default: the first one), and the sentence a change is refused with. */
  otherDevices?: { state?: OtherDevicesState; turnedOn?: OtherDevicesState; refuse?: string };
  /** The shell's settings document at the start, over the defaults of a first start (the pane's switches). */
  settings?: Partial<DesktopSettings>;
  /** Who has AIM's entry in the applications menu. Default: AIM itself on Linux, nobody on Windows. */
  menuEntry?: MenuEntryKind;
  /** Chromium's sandbox is off (Linux). Default: on. */
  sandboxOff?: boolean;
}

/** What the shell's settings document is at a first start. */
export const FIRST_SETTINGS: DesktopSettings = { webPort: 8000, workerPort: 8001, startAtSignIn: false, showWindowAtSignIn: false, openOnCard: true, otherDevices: false, trayHintShown: false, menuEntry: true, menuEntryWritten: false, autoUpdate: true };

/** The shell behind the settings calls, the push and the log folder: what a spec changes while the page is mounted. */
export interface SettingsShell {
  /** The document the shell holds now, with its sequence number. */
  now: () => PageSettings;
  /** The shell changes the document itself (the tray's item): its sequence number grows and every listener is pushed it. */
  change: (patch: Partial<DesktopSettings>) => void;
  /** Pushes `settings` to every listener as it is, whatever the shell holds (a push that arrives late, or out of order). */
  pushRaw: (settings: PageSettings) => void;
  /** The document changes with no push (Task Manager turned the entry off): only a read finds it, and its sequence number grows then. */
  changeSilently: (patch: Partial<DesktopSettings>) => void;
  /** The sentence the next `setSettings` calls are refused with (a rejection; the document stays as it is), or `undefined` for none. */
  refuseWith: (sentence: string | undefined) => void;
  /** The sentence the next `getSettings` calls fail with, or `undefined` for none. */
  failReadWith: (sentence: string | undefined) => void;
  /** The sentence `openLogFolder` is refused with, or `undefined` for none. */
  failLogFolderWith: (sentence: string | undefined) => void;
  /** How many listeners are subscribed through `onSettingsChanged` now. */
  listeners: () => number;
}

/** The settings calls, the subscription and the log folder, as stubs the spec reads back by their aliases, over a shell the spec can change. */
function settingsStubs(start: Partial<DesktopSettings> = {}): { calls: Pick<AimDesktop, 'getSettings' | 'setSettings' | 'onSettingsChanged' | 'openLogFolder'>; shell: SettingsShell } {
  let current: PageSettings = { ...FIRST_SETTINGS, ...start, revision: 1 };
  let refusal: string | undefined;
  let readFailure: string | undefined;
  let folderFailure: string | undefined;
  const listeners = new Set<(settings: PageSettings) => void>();
  const push = (): void => listeners.forEach((listener) => listener({ ...current }));
  const getStub = cy.stub().as('getSettings').callsFake(() => (readFailure === undefined ? Promise.resolve({ ...current }) : Promise.reject(new Error(readFailure))));
  const setStub = cy.stub().as('setSettings').callsFake((patch: Partial<DesktopSettings>) => {
    if (refusal !== undefined) return Promise.reject(new Error(refusal));
    // As the shell does: turning the menu entry on is the entry being written.
    current = { ...current, ...patch, ...(patch.menuEntry === true ? { menuEntryWritten: true } : {}), revision: current.revision + 1 };
    push();
    return Promise.resolve({ ...current });
  });
  const onStub = cy.stub().as('onSettingsChanged').callsFake((listener: (settings: PageSettings) => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });
  const folderStub = cy.stub().as('openLogFolder').callsFake(() => (folderFailure === undefined ? Promise.resolve() : Promise.reject(new Error(folderFailure))));
  return {
    calls: {
      getSettings: getStub as unknown as AimDesktop['getSettings'],
      setSettings: setStub as unknown as AimDesktop['setSettings'],
      onSettingsChanged: onStub as unknown as AimDesktop['onSettingsChanged'],
      openLogFolder: folderStub as unknown as AimDesktop['openLogFolder'],
    },
    shell: {
      now: () => ({ ...current }),
      change: (patch) => {
        current = { ...current, ...patch, revision: current.revision + 1 };
        push();
      },
      pushRaw: (settings) => listeners.forEach((listener) => listener({ ...settings })),
      changeSilently: (patch) => {
        current = { ...current, ...patch, revision: current.revision + 1 };
      },
      refuseWith: (sentence) => {
        refusal = sentence;
      },
      failReadWith: (sentence) => {
        readFailure = sentence;
      },
      failLogFolderWith: (sentence) => {
        folderFailure = sentence;
      },
      listeners: () => listeners.size,
    },
  };
}

/** The shell behind the two calls of the switch: what a spec changes while the page is mounted. */
export interface OtherDevicesShell {
  /** What `getOtherDevices` answers from now on. */
  say: (state: OtherDevicesState) => void;
  /** The sentence the next changes are refused with (a rejection), or `undefined` for none. */
  refuseWith: (sentence: string | undefined) => void;
  /** The sentence the next asks for the state fail with (a rejection), or `undefined` for none. */
  failAskWith: (sentence: string | undefined) => void;
}

/** The state of a switch that is off and has nothing to say. */
export const OFF: OtherDevicesState = { on: false, port: null, addresses: [], nameUrl: null, warnings: [], problem: null };

/** The two calls of the switch for other devices, as stubs the spec reads back by their aliases, over a shell the spec can change. */
function otherDevicesStubs(options: StandInOptions['otherDevices'] = {}): { calls: Pick<AimDesktop, 'getOtherDevices' | 'setOtherDevices'>; shell: OtherDevicesShell } {
  const { state = OFF, turnedOn = state, refuse } = options;
  let current = state;
  let refusal = refuse;
  let askFailure: string | undefined;
  const getStub = cy.stub().as('getOtherDevices').callsFake(() => (askFailure === undefined ? Promise.resolve(current) : Promise.reject(new Error(askFailure))));
  const setStub = cy.stub().as('setOtherDevices').callsFake((on: boolean) => {
    if (refusal !== undefined) return Promise.reject(new Error(refusal));
    current = on ? turnedOn : OFF;
    return Promise.resolve(current);
  });
  return {
    calls: { getOtherDevices: getStub as unknown as AimDesktop['getOtherDevices'], setOtherDevices: setStub as unknown as AimDesktop['setOtherDevices'] },
    shell: {
      say: (next) => {
        current = next;
      },
      refuseWith: (sentence) => {
        refusal = sentence;
      },
      failAskWith: (sentence) => {
        askFailure = sentence;
      },
    },
  };
}

/** Puts a bridge on the page's window; its pickers are the stubs `@pickFolder` and `@pickFile`. It gives back the shell behind the switch for other devices. */
export function installBridge(options: StandInOptions = {}): OtherDevicesShell & { settings: SettingsShell } {
  const { folder = null, file = null, note = null, fail = false, platform = 'win32' } = options;
  const pickFolder = cy.stub().as('pickFolder');
  const pickFile = cy.stub().as('pickFile');
  if (fail) {
    pickFolder.rejects(new Error('AIM could not open the dialog'));
    pickFile.rejects(new Error('AIM could not open the dialog'));
  } else {
    pickFolder.resolves(folder);
    pickFile.resolves(file);
  }
  const devices = otherDevicesStubs(options.otherDevices);
  const settings = settingsStubs(options.settings);
  const bridge: AimDesktop = {
    version: '1.19.0',
    platform,
    importFolderNote: note,
    sandboxOff: options.sandboxOff === true,
    menuEntry: options.menuEntry ?? (platform === 'linux' ? 'own' : 'unavailable'),
    ...settings.calls,
    pickFolder: pickFolder as unknown as AimDesktop['pickFolder'],
    pickFile: pickFile as unknown as AimDesktop['pickFile'],
    ...tellStubs(),
    ...devices.calls,
  };
  cy.window().then((win) => {
    holder(win).aimDesktop = bridge;
  });
  return { ...devices.shell, settings: settings.shell };
}

/** The four calls that tell the shell what is going on, as stubs the spec reads back by their aliases. */
function tellStubs(): Pick<AimDesktop, 'notify' | 'setUnread' | 'deviceAttached' | 'setActivity'> {
  return {
    notify: cy.stub().as('notify') as unknown as AimDesktop['notify'],
    setUnread: cy.stub().as('setUnread') as unknown as AimDesktop['setUnread'],
    deviceAttached: cy.stub().as('deviceAttached') as unknown as AimDesktop['deviceAttached'],
    setActivity: cy.stub().as('setActivity') as unknown as AimDesktop['setActivity'],
  };
}

/** A bridge whose folder dialog stays open until the spec calls the returned `close` with the answer. */
export function installHeldBridge(): { close(answer: string | null): void } {
  let close: (answer: string | null) => void = () => undefined;
  const pickFolder = cy.stub().as('pickFolder').callsFake(
    () =>
      new Promise<string | null>((resolve) => {
        close = resolve;
      }),
  );
  const bridge = {
    version: '1.19.0',
    platform: 'win32',
    importFolderNote: null,
    sandboxOff: false,
    menuEntry: 'unavailable',
    ...settingsStubs().calls,
    pickFolder,
    pickFile: cy.stub().as('pickFile').resolves(null),
    ...tellStubs(),
    ...otherDevicesStubs().calls,
  };
  cy.window().then((win) => {
    holder(win).aimDesktop = bridge;
  });
  return { close: (answer) => close(answer) };
}

/** Takes the bridge off the page's window: the next mount is a browser's. */
export function removeBridge(): void {
  cy.window().then((win) => {
    delete holder(win).aimDesktop;
  });
}
