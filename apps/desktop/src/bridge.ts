// The page's bridge to the shell (design 6.2, 6.5): `window.aimDesktop`, as the preload exposes it. The shape is defined once, here, as types
// that a test and the preload both import; the web mirrors it in `apps/web/src/lib/desktop.ts` (Task 220). Plain logic: the IPC call and the
// preload's `exposeInMainWorld` come in as parameters, and nothing here loads Electron.
//
// What the page gets is only what it could not do for itself and what it may know: the app's version, the platform, a sentence about the
// import folder, and the shell's own switches. It gets no call that returns the window's secret, an environment variable or a file path the
// page did not already have (design 6.4); the main process refuses a call from anywhere but the window's own page (`ipc.ts`).
import type { DesktopPlatform } from './paths.ts';
import type { DesktopSettings } from './settings.ts';

/** What the page is told at once, without a call: the window is started with it (`infoArgument`). */
export interface AimDesktopInfo {
  version: string;
  platform: DesktopPlatform;
  /** The sentence that says the default import folder was kept out of OneDrive (D119), or `null` when it was not. */
  importFolderNote: string | null;
}

/** The settings the page may change: the shell's switches. The ports are the shell's to choose (design 6.2), so the type and the main process both refuse them. */
export const PAGE_SETTINGS = ['startAtSignIn', 'openOnCard', 'network', 'trayHintShown'] as const;

export type PageSetting = (typeof PAGE_SETTINGS)[number];

/** What `setSettings` takes. */
export type PageSettingsPatch = Partial<Pick<DesktopSettings, PageSetting>>;

/** `window.aimDesktop` in this wave: the information and the settings calls. The pickers come with Task 220 and the rest in wave 3. */
export interface AimDesktop extends AimDesktopInfo {
  getSettings: () => Promise<DesktopSettings>;
  setSettings: (patch: PageSettingsPatch) => Promise<DesktopSettings>;
}

/** The IPC channels, one per call of the bridge that goes to the main process. */
export const CHANNELS = {
  getSettings: 'aim:settings:get',
  setSettings: 'aim:settings:set',
} as const;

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
  const { version, platform, importFolderNote } = parsed;
  if (typeof version !== 'string' || (platform !== 'win32' && platform !== 'linux')) return null;
  if (importFolderNote !== null && typeof importFolderNote !== 'string') return null;
  return { version, platform, importFolderNote };
}

/** The IPC call the preload has: Electron's `ipcRenderer.invoke`. */
export type Invoke = (channel: string, ...args: unknown[]) => Promise<unknown>;

/** The bridge: the information, and the settings calls over `invoke`. Each call carries the patch the page gave and nothing else. */
export function createBridge(info: AimDesktopInfo, invoke: Invoke): AimDesktop {
  return {
    version: info.version,
    platform: info.platform,
    importFolderNote: info.importFolderNote,
    getSettings: async () => (await invoke(CHANNELS.getSettings)) as DesktopSettings,
    setSettings: async (patch) => (await invoke(CHANNELS.setSettings, patch)) as DesktopSettings,
  };
}

/** The name the bridge has on the page's `window`. */
export const BRIDGE_NAME = 'aimDesktop';

/** The kind of page that gets the bridge: the app's own, served over http on the loopback address. The shell's own pages (`file:`) get none (design 6.2). */
export const BRIDGE_PROTOCOL = 'http:';

/**
 * What the preload does: when the page is the app's own (`protocol` is the page's `location.protocol`) and the command line carries the
 * information, exposes the bridge as `window.aimDesktop` (`expose` is `contextBridge.exposeInMainWorld`) and says true; else exposes
 * nothing and says false.
 */
export function installBridge(argv: readonly string[], protocol: string, invoke: Invoke, expose: (name: string, api: AimDesktop) => void): boolean {
  if (protocol !== BRIDGE_PROTOCOL) return false;
  const info = parseInfo(argv);
  if (info === null) return false;
  expose(BRIDGE_NAME, createBridge(info, invoke));
  return true;
}
