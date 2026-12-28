// The page's bridge to the shell: `window.aimDesktop`, as the preload exposes it. The shape is defined once, here, as types
// that a test and the preload both import; the web mirrors it in `apps/web/src/lib/desktop.ts`, and `web-mirror.test.ts` fails when the two differ. Plain logic: the IPC call and the
// preload's `exposeInMainWorld` come in as parameters, and nothing here loads Electron.
//
// What the page gets is only what it could not do for itself and what it may know: the app's version, the platform, a sentence about the
// import folder, and the shell's own switches. It gets no call that returns the window's secret, an environment variable or a file path the
// page did not already have; the main process refuses a call from anywhere but the window's own page (`ipc.ts`).
import type { StoppingView } from './finishing.ts';
import type { InstallKind } from './install-kind.ts';
import type { OtherDevicesState } from './network.ts';
import type { DesktopPlatform } from './paths.ts';
import type { PageNotice } from './page-calls.ts';
import type { FileKind } from './pickers.ts';
import type { DesktopSettings } from './settings.ts';
import type { FailedWhat, UpdateState } from './updates.ts';

/** Who has AIM's entry in the applications menu: AIM itself, another program (an entry of its own names this AppImage), or nobody can (AIM does not run from an AppImage, or the system is Windows). */
export type MenuEntryKind = 'own' | 'elsewhere' | 'unavailable';

/** What the page is told at once, without a call: the window is started with it (`infoArgument`). */
export interface AimDesktopInfo {
  version: string;
  platform: DesktopPlatform;
  /** The sentence that says the default import folder was kept out of OneDrive, or `null` when it was not. */
  importFolderNote: string | null;
  /** Chromium's sandbox is off in this run (Linux: the system does not let AIM use it, and AIM runs without it). Always `false` on Windows. */
  sandboxOff: boolean;
  /** Who has AIM's entry in the applications menu. Always `'unavailable'` on Windows. */
  menuEntry: MenuEntryKind;
  /** How this copy of AIM was installed: the Settings pane has no switch for automatic updates in a zip, and none of the updater's part in an unpacked run. */
  installKind: InstallKind;
}

/** The information as the shell makes it: Windows has neither a sandbox that is off nor a menu entry, whatever the parts say. */
export function desktopInfo(parts: AimDesktopInfo): AimDesktopInfo {
  return parts.platform === 'linux' ? parts : { ...parts, sandboxOff: false, menuEntry: 'unavailable' };
}

/**
 * The settings the page may change: the shell's switches. The ports are the shell's to choose, and so is `otherDevices` (it is
 * written only after the native question, through `setOtherDevices`), so the type and the main process both refuse them. `menuEntryWritten` is the shell's own mark too.
 */
export const PAGE_SETTINGS = ['startAtSignIn', 'showWindowAtSignIn', 'openOnCard', 'trayHintShown', 'menuEntry', 'autoUpdate', 'keepAwake'] as const;

export type PageSetting = (typeof PAGE_SETTINGS)[number];

/**
 * The settings document as the page gets it: every call that answers with it and the push of a change carry `revision`, a number that grows with each change of the document in the
 * shell's run (it is not stored in `desktop.json`). The page adopts a document only when its `revision` is newer than the one it holds, so an answer that is older than a push it has already
 * seen is dropped, whatever order Electron delivers them in.
 */
export interface PageSettings extends DesktopSettings {
  revision: number;
}

/** What `setSettings` takes. */
export type PageSettingsPatch = Partial<Pick<DesktopSettings, PageSetting>>;

/**
 * What `pickFolder` takes: a folder for the dialog to start in, which need not exist. Nothing else: the dialog is the user's, not the
 * page's (`pickers.ts`).
 */
export interface PickFolderOptions {
  defaultPath?: string;
}

/** What `pickFile` takes: the kind of file from the shell's fixed list (`FILE_KINDS`), and a folder to start in. Never a filter of the page's own. */
export interface PickFileOptions {
  kind: FileKind;
  defaultPath?: string;
}

/**
 * `window.aimDesktop`: the information, the settings calls, the system's folder and file dialogs, the four calls by which
 * the page tells the shell what is going on, and the two calls of the switch for other devices. A picker answers with the path the user chose, or `null` when they cancelled.
 * The four calls are fire-and-forget: they answer nothing, and a refused one is dropped without a word to the page.
 */
export interface AimDesktop extends AimDesktopInfo {
  getSettings: () => Promise<PageSettings>;
  setSettings: (patch: PageSettingsPatch) => Promise<PageSettings>;
  pickFolder: (options: PickFolderOptions) => Promise<string | null>;
  pickFile: (options: PickFileOptions) => Promise<string | null>;
  /** A notification AIM recorded, new now: the shell shows it when the user cannot see the page (`page-notices.ts`). */
  notify: (notice: PageNotice) => void;
  /** How many notifications are unread: the tray's icon shows the unread picture while it is above zero. */
  setUnread: (count: number) => void;
  /** A device was plugged in (a card, a camera, a phone): the window opens when the switch says so. */
  deviceAttached: () => void;
  /** What AIM is doing: the tray menu's second line. The empty text means no job is running. */
  setActivity: (text: string) => void;
  /** The switch "Let other devices open AIM" as it is now: what the shell remembers, the addresses to type, and what is wrong. */
  getOtherDevices: () => Promise<OtherDevicesState>;
  /** Turns the switch. Turning it on asks the user in a message box of the shell; the call answers when the supervisor has said something about the door, or after 10 seconds. A refusal rejects with a sentence. */
  setOtherDevices: (on: boolean) => Promise<OtherDevicesState>;
  /**
   * The settings document the shell pushes whenever it changes, whoever changed it (the tray, this page, the real start entry): `listener` gets the document. The answer is
   * the function that stops the listening. Nothing is sent to a page that has not asked, and the shell sends only to the app's own window.
   */
  onSettingsChanged: (listener: (settings: PageSettings) => void) => () => void;
  /** Opens the shell's own log folder in the file manager (the tray's "Open the log folder"); the page passes no path. A refusal rejects with a sentence. */
  openLogFolder: () => Promise<void>;
  /** Where the updater is now. A shell that sends something that is not a state is taken for one with no updater (`off`). */
  getUpdateState: () => Promise<UpdateState>;
  /** Starts one check for an update and answers at once, without waiting for it: the state follows over `onUpdateState`. A refusal rejects with a sentence. */
  checkForUpdates: () => Promise<void>;
  /** Does the one thing the person can do about an update now (download it, restart to install it, or open the release page) and answers at once: the state follows over `onUpdateState`. A refusal rejects with a sentence. */
  updateAction: () => Promise<void>;
  /** The state the shell pushes at every change of the updater (a download's percent too): `listener` gets each one that is a state. The answer is the function that stops the listening. */
  onUpdateState: (listener: (state: UpdateState) => void) => () => void;
}

/** The IPC channels, one per call of the bridge that goes to the main process. */
export const CHANNELS = {
  getSettings: 'aim:settings:get',
  setSettings: 'aim:settings:set',
  pickFolder: 'aim:pick:folder',
  pickFile: 'aim:pick:file',
  notify: 'aim:notify',
  setUnread: 'aim:unread',
  deviceAttached: 'aim:device-attached',
  setActivity: 'aim:activity',
  getOtherDevices: 'aim:other-devices:get',
  setOtherDevices: 'aim:other-devices:set',
  openLogFolder: 'aim:log-folder',
  getUpdateState: 'aim:update:get',
  checkForUpdates: 'aim:update:check',
  updateAction: 'aim:update:act',
} as const;

/** The channel the shell pushes the changed settings document over, to the window's own page only (`onSettingsChanged`). It is not a call of the page, so it is not in `CHANNELS`. */
export const SETTINGS_CHANGED = 'aim:settings:changed';

/** The channel the shell pushes the updater's state over, to the window's own page only (`onUpdateState`); not a call of the page either. */
export const UPDATE_CHANGED = 'aim:update:changed';

export type ChannelName = (typeof CHANNELS)[keyof typeof CHANNELS];

/** The start of the command-line argument that carries `AimDesktopInfo` to the preload (`webPreferences.additionalArguments`). */
export const INFO_ARGUMENT = '--aim-desktop-info=';

/** The argument that tells the preload `info`. The values are not secret: the page may know every one of them. */
export const infoArgument = (info: AimDesktopInfo): string => `${INFO_ARGUMENT}${encodeURIComponent(JSON.stringify(info))}`;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The information in the command line `argv`, or `null` when it is not there or not what `infoArgument` makes. */
export function parseInfo(argv: readonly string[]): AimDesktopInfo | null {
  const argument = argv.find((item) => item.startsWith(INFO_ARGUMENT));
  if (argument === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeURIComponent(argument.slice(INFO_ARGUMENT.length)));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { version, platform, importFolderNote, sandboxOff, menuEntry, installKind } = parsed;
  if (typeof version !== 'string' || (platform !== 'win32' && platform !== 'linux')) return null;
  if (importFolderNote !== null && typeof importFolderNote !== 'string') return null;
  if (typeof sandboxOff !== 'boolean' || (menuEntry !== 'own' && menuEntry !== 'elsewhere' && menuEntry !== 'unavailable')) return null;
  if (installKind !== 'installer' && installKind !== 'zip' && installKind !== 'appimage' && installKind !== 'unpacked') return null;
  return { version, platform, importFolderNote, sandboxOff, menuEntry, installKind };
}

const isText = (value: unknown): value is string => typeof value === 'string';
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;
const isFailedWhat = (value: unknown): value is FailedWhat => value === 'check' || value === 'download' || value === 'update';
const isPercent = (value: unknown): value is number => isCount(value) && value <= 100;

/**
 * How each kind of state is read from what the shell sent: the members it has, and no others. A kind that is not here is not a state. (A `Map`, not an object: a kind named `constructor` is
 * not one.) The shell's own `UpdateState` is the type; `web-mirror.test.ts` compares it with the web's.
 */
const UPDATE_STATES = new Map<unknown, (value: Record<string, unknown>) => UpdateState | undefined>([
  ['off', () => ({ kind: 'off' })],
  ['checking', () => ({ kind: 'checking' })],
  [
    'idle',
    ({ lastCheck }) => {
      if (lastCheck === undefined) return { kind: 'idle' };
      return isCount(lastCheck) ? { kind: 'idle', lastCheck } : undefined;
    },
  ],
  ['available', ({ version, canInstall }) => (isText(version) && typeof canInstall === 'boolean' ? { kind: 'available', version, canInstall } : undefined)],
  ['downloading', ({ version, percent }) => (isText(version) && isPercent(percent) ? { kind: 'downloading', version, percent } : undefined)],
  ['preparing', ({ version }) => (isText(version) ? { kind: 'preparing', version } : undefined)],
  ['ready', ({ version }) => (isText(version) ? { kind: 'ready', version } : undefined)],
  ['failed', ({ what, message }) => (isFailedWhat(what) && isText(message) ? { kind: 'failed', what, message } : undefined)],
]);

/** The updater's state in `value`, with its own members and no others, or `undefined` when it is not one: an unknown kind, or a member of the wrong type. The page is given nothing else. */
export function updateStateOf(value: unknown): UpdateState | undefined {
  return isRecord(value) ? UPDATE_STATES.get(value.kind)?.(value) : undefined;
}

/** The IPC call the preload has: Electron's `ipcRenderer.invoke`. */
export type Invoke = (channel: string, ...args: unknown[]) => Promise<unknown>;

/** What the preload has to listen to the shell with: Electron's `ipcRenderer.on`, which gives the page the payload only (never the event) and answers the function that stops it. */
export type Subscribe = (channel: string, listener: (payload: unknown) => void) => () => void;

/**
 * A call that answers nothing: whatever the main process says back (a refusal rejects the call), and whatever stops the call being made (a
 * value that cannot be cloned), is dropped here, so the page never has to handle either.
 */
function send(invoke: Invoke, channel: string, ...args: unknown[]): void {
  void (async () => {
    try {
      await invoke(channel, ...args);
    } catch {
      // Nothing to tell the page: the call was refused, or could not be made.
    }
  })();
}

/** What the page is shown when a refusal comes back with no sentence of the shell's (`OTHER_DEVICES_FAILED` in texts.ts, which this file does not import: the preload is one file with no module but Electron; `bridge.test.ts` compares the two). */
export const CALL_FAILED = 'AIM could not change that just now.';

/** The longest sentence passed to the page; the shell's own are far shorter. */
const MAX_SENTENCE = 300;

/** What Electron puts before the message of a call the main process refused: `Error invoking remote method 'channel': Error: the sentence`. */
const REMOTE_PREFIX = /^Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?/;

/**
 * A call whose refusal is a sentence the page shows: the switch for other devices and the settings (a start entry the system refused). The main process rejects with the shell's own fixed sentence;
 * Electron wraps it, and the wrapper is taken off here, so the page gets the sentence and nothing else. Anything that is not a short message is the general sentence.
 */
async function sentenceCall(invoke: Invoke, channel: string, ...args: unknown[]): Promise<unknown> {
  try {
    return await invoke(channel, ...args);
  } catch (error) {
    const message = error instanceof Error ? error.message.replace(REMOTE_PREFIX, '').trim() : '';
    throw new Error(message === '' || message.length > MAX_SENTENCE ? CALL_FAILED : message);
  }
}

/** The bridge: the information, and the calls over `invoke`. Each call carries what the page gave and nothing else; the main process checks it (`ipc.ts`). */
export function createBridge(info: AimDesktopInfo, invoke: Invoke, subscribe: Subscribe): AimDesktop {
  return {
    version: info.version,
    platform: info.platform,
    importFolderNote: info.importFolderNote,
    sandboxOff: info.sandboxOff,
    menuEntry: info.menuEntry,
    installKind: info.installKind,
    getSettings: async () => (await sentenceCall(invoke, CHANNELS.getSettings)) as PageSettings,
    setSettings: async (patch) => (await sentenceCall(invoke, CHANNELS.setSettings, patch)) as PageSettings,
    pickFolder: async (options) => (await invoke(CHANNELS.pickFolder, options)) as string | null,
    pickFile: async (options) => (await invoke(CHANNELS.pickFile, options)) as string | null,
    notify: (notice) => send(invoke, CHANNELS.notify, notice),
    setUnread: (count) => send(invoke, CHANNELS.setUnread, count),
    deviceAttached: () => send(invoke, CHANNELS.deviceAttached),
    setActivity: (text) => send(invoke, CHANNELS.setActivity, text),
    getOtherDevices: async () => (await sentenceCall(invoke, CHANNELS.getOtherDevices)) as OtherDevicesState,
    setOtherDevices: async (on) => (await sentenceCall(invoke, CHANNELS.setOtherDevices, on)) as OtherDevicesState,
    onSettingsChanged: (listener) => {
      // Something that is not a function is nothing to call: the answer is an unsubscribe that does nothing, and the shell is not listened to for it.
      if (typeof listener !== 'function') return () => undefined;
      return subscribe(SETTINGS_CHANGED, (payload) => {
        // A push without a finite sequence number is dropped like one that is not an object: it could not be ordered, and the page's held number must never become undefined.
        if (isRecord(payload) && typeof payload.revision === 'number' && Number.isFinite(payload.revision)) listener(payload as unknown as PageSettings);
      });
    },
    openLogFolder: async () => {
      await sentenceCall(invoke, CHANNELS.openLogFolder);
    },
    getUpdateState: async () => updateStateOf(await sentenceCall(invoke, CHANNELS.getUpdateState)) ?? { kind: 'off' },
    checkForUpdates: async () => {
      await sentenceCall(invoke, CHANNELS.checkForUpdates);
    },
    updateAction: async () => {
      await sentenceCall(invoke, CHANNELS.updateAction);
    },
    onUpdateState: (listener) => {
      if (typeof listener !== 'function') return () => undefined;
      return subscribe(UPDATE_CHANGED, (payload) => {
        const state = updateStateOf(payload);
        if (state !== undefined) listener(state);
      });
    },
  };
}

/**
 * The Stopping page's own bridge, `window.aimStopping`: the page of the shell's own (`file:`) that says AIM is stopping asks for the view the shell holds, hears the newer ones, and
 * asks for Quit now. It carries no setting, path or secret; the main process answers it only for that page (`stopping-ipc.ts`).
 */
export interface AimStopping {
  /** The views the shell pushes while AIM finishes a file; the answer is the function that stops the listening. */
  onView: (listener: (view: StoppingView) => void) => () => void;
  /** The view the shell holds now, or null when it has none (no file is being finished). */
  getView: () => Promise<StoppingView | null>;
  /** Quit now: true when the shell took it. */
  quitNow: () => Promise<boolean>;
}

/** The channels of the Stopping page's calls, and the one the shell pushes its views over. They are not calls of the app's page, so they are not in `CHANNELS`. */
export const STOPPING_CHANNELS = { getView: 'aim:stopping:get', quitNow: 'aim:stopping:quit-now' } as const;
export const STOPPING_VIEW = 'aim:stopping:view';

/** The name the Stopping bridge has on the page's `window`, and the kind of page that gets it: the shell's own pages (`file:`), never the app's. */
export const STOPPING_BRIDGE_NAME = 'aimStopping';
export const STOPPING_PROTOCOL = 'file:';

/** A view as the shell makes it (`stoppingViewOf`): what is not shaped so is dropped by the bridge, not shown. */
function isView(value: unknown): value is StoppingView {
  if (!isRecord(value) || typeof value.n !== 'number' || !Number.isFinite(value.n) || typeof value.progress !== 'string' || typeof value.announce !== 'string') return false;
  const { quit } = value;
  if (!isRecord(quit)) return false;
  return quit.state === 'asked' || (quit.state === 'offered' && typeof quit.label === 'string' && typeof quit.cost === 'string');
}

/** The Stopping bridge over the preload's `invoke` and `subscribe`. */
export function createStoppingBridge(invoke: Invoke, subscribe: Subscribe): AimStopping {
  return {
    onView: (listener) => {
      if (typeof listener !== 'function') return () => undefined;
      return subscribe(STOPPING_VIEW, (payload) => {
        if (isView(payload)) listener(payload);
      });
    },
    getView: async () => {
      const view = await invoke(STOPPING_CHANNELS.getView);
      return isView(view) ? view : null;
    },
    quitNow: async () => (await invoke(STOPPING_CHANNELS.quitNow)) === true,
  };
}

/** The name the bridge has on the page's `window`. */
export const BRIDGE_NAME = 'aimDesktop';

/** The kind of page that gets the bridge: the app's own, served over http on the loopback address. The shell's own pages (`file:`) get none. */
export const BRIDGE_PROTOCOL = 'http:';

/**
 * What the preload does: when the page is the app's own (`protocol` is the page's `location.protocol`) and the command line carries the
 * information, exposes the bridge as `window.aimDesktop` (`expose` is `contextBridge.exposeInMainWorld`) and says true; when it is a page of the shell's own (`file:`),
 * exposes the Stopping bridge as `window.aimStopping` and says true; else exposes nothing and says false.
 */
export function installBridge(argv: readonly string[], protocol: string, invoke: Invoke, expose: (name: string, api: AimDesktop | AimStopping) => void, subscribe: Subscribe): boolean {
  if (protocol === STOPPING_PROTOCOL) {
    expose(STOPPING_BRIDGE_NAME, createStoppingBridge(invoke, subscribe));
    return true;
  }
  if (protocol !== BRIDGE_PROTOCOL) return false;
  const info = parseInfo(argv);
  if (info === null) return false;
  expose(BRIDGE_NAME, createBridge(info, invoke, subscribe));
  return true;
}
