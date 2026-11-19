// The main process's side of the bridge (design 6.4): every handler checks who is calling before it does anything, and what it was sent.
// Plain logic: Electron's `ipcMain` comes in as a parameter, and nothing here loads Electron.
import { CHANNELS } from './bridge.ts';
import type { ChannelName } from './bridge.ts';
import type { DesktopSettings } from './settings.ts';

/** The frame a call came from: the part of Electron's `WebFrameMain` that the check reads. */
export interface FrameLike {
  url: string;
  /** `null` for the top frame of a page. */
  parent: unknown;
}

/** What a handler is given about the call: the part of Electron's `IpcMainInvokeEvent` that the check reads. */
export interface InvokeEventLike {
  sender: unknown;
  /** `null` when the frame has navigated or gone since the call. */
  senderFrame: FrameLike | null;
}

/** Who may call: the window's own contents (`isOwnContents`), its top frame, on the app's origin. */
export interface CallerRule {
  /** The web's origin, `http://127.0.0.1:<port>`. */
  origin: string;
  isOwnContents: (sender: unknown) => boolean;
}

/** The message of every refusal. It says nothing about why, so a page learns nothing from the difference. */
export const REFUSED = 'AIM refused this call';

/**
 * Whether the call comes from the window's own top frame, on the app's origin. A frame inside a page, a page of another origin
 * (including one reached by a redirect or a link), another window's contents, and a frame that is gone are all refused.
 */
export function isTrustedCall(event: InvokeEventLike, rule: CallerRule): boolean {
  if (!rule.isOwnContents(event.sender)) return false;
  const frame = event.senderFrame;
  if (frame === null || frame.parent !== null) return false;
  try {
    return new URL(frame.url).origin === rule.origin;
  } catch {
    return false;
  }
}

/** The settings the page may change: the shell's switches. The ports are the shell's to choose (design 6.2), so a patch that names one is refused. */
export const PAGE_SETTINGS = ['startAtSignIn', 'openOnCard', 'network', 'trayHintShown'] as const;

type PageSetting = (typeof PAGE_SETTINGS)[number];

/** The patch the page sent, checked: an object of switches that the page may change, each a true or false. Anything else throws `REFUSED`. */
export function validatePatch(payload: unknown): Partial<Pick<DesktopSettings, PageSetting>> {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) throw new Error(REFUSED);
  const prototype: unknown = Object.getPrototypeOf(payload);
  if (prototype !== Object.prototype && prototype !== null) throw new Error(REFUSED);
  const patch: Partial<Pick<DesktopSettings, PageSetting>> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (!(PAGE_SETTINGS as readonly string[]).includes(key) || typeof value !== 'boolean') throw new Error(REFUSED);
    patch[key as PageSetting] = value;
  }
  return patch;
}

/** The settings file as the handlers use it. */
export interface SettingsAccess {
  read: () => Promise<DesktopSettings>;
  write: (settings: DesktopSettings) => Promise<void>;
}

export type Handler = (event: InvokeEventLike, payload?: unknown) => Promise<unknown>;

/**
 * The handlers of the bridge's calls. A call from anyone but `rule` allows is refused before its payload is read. A change is read,
 * merged and written one at a time, so two calls do not each start from the file the other has not written yet.
 */
export function createHandlers(rule: CallerRule, settings: SettingsAccess): Record<ChannelName, Handler> {
  let changing: Promise<unknown> = Promise.resolve();
  return {
    [CHANNELS.getSettings]: async (event) => {
      if (!isTrustedCall(event, rule)) throw new Error(REFUSED);
      return await settings.read();
    },
    [CHANNELS.setSettings]: async (event, payload) => {
      if (!isTrustedCall(event, rule)) throw new Error(REFUSED);
      const patch = validatePatch(payload);
      const change = changing.then(async () => {
        const next: DesktopSettings = { ...(await settings.read()), ...patch };
        await settings.write(next);
        return next;
      });
      changing = change.catch(() => undefined);
      return await change;
    },
  };
}

/** The part of Electron's `ipcMain` that registers handlers. */
export interface IpcMainLike {
  handle: (channel: string, listener: (event: InvokeEventLike, ...args: unknown[]) => unknown) => void;
  removeHandler: (channel: string) => void;
}

/** Registers `handlers` on `ipc`, replacing any earlier handler of the same channel; returns the function that removes them. */
export function registerHandlers(ipc: IpcMainLike, handlers: Record<ChannelName, Handler>): () => void {
  const channels = Object.keys(handlers) as ChannelName[];
  for (const channel of channels) {
    ipc.removeHandler(channel);
    ipc.handle(channel, (event, ...args) => handlers[channel](event, args[0]));
  }
  return () => {
    for (const channel of channels) ipc.removeHandler(channel);
  };
}
