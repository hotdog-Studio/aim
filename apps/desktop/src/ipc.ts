// The main process's side of the bridge: every handler checks who is calling before it does anything, and what it was sent.
// Plain logic: Electron's `ipcMain` comes in as a parameter, and nothing here loads Electron.
import { CHANNELS, PAGE_SETTINGS } from './bridge.ts';
import type { ChannelName, PageSetting, PageSettings, PageSettingsPatch } from './bridge.ts';
import { NO_OTHER_DEVICES, OtherDevicesError } from './network.ts';
import type { OtherDevicesAccess } from './network.ts';
import { NO_PAGE_CALLS, parseActivity, parseNotice, parseUnread } from './page-calls.ts';
import type { PageCalls } from './page-calls.ts';
import { parseFileRequest, parseFolderRequest, pickFile, pickFolder } from './pickers.ts';
import type { PickerDialog } from './pickers.ts';
import type { DesktopPlatform } from './paths.ts';
import { LOG_FOLDER_FAILED, OTHER_DEVICES_FAILED } from './texts.ts';
import type { UpdateState } from './updates.ts';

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
  /**
   * True once the shell no longer trusts the web on the origin (the web ended, or a stop began): from then on every call is refused, whatever the
   * page says it is. Absent: never.
   */
  distrusted?: () => boolean;
}

/** The message of every refusal. It says nothing about why, so a page learns nothing from the difference. */
export const REFUSED = 'AIM refused this call';

/**
 * Whether the call comes from the window's own top frame, on the app's origin. A frame inside a page, a page of another origin
 * (including one reached by a redirect or a link), another window's contents, and a frame that is gone are all refused.
 */
export function isTrustedCall(event: InvokeEventLike, rule: CallerRule): boolean {
  if (rule.distrusted?.() === true) return false;
  if (!rule.isOwnContents(event.sender)) return false;
  const frame = event.senderFrame;
  // Only a parent of exactly `null` is a top frame: a gone frame (`null`) and a frame with a parent, or with none said, are refused.
  if (frame?.parent !== null) return false;
  try {
    return new URL(frame.url).origin === rule.origin;
  } catch {
    return false;
  }
}

/** What the page is told when the settings file fails: no path, no system message (those are logged in the main process). */
export const SETTINGS_NOT_READ = 'AIM could not read its settings';
export const SETTINGS_NOT_SAVED = 'AIM could not save its settings';

/** What the page is told when the updater's state cannot be read. */
export const UPDATE_STATE_NOT_READ = 'AIM could not read where its updater is';

/**
 * A change of the settings that the system refused (the start entry): its message is a fixed sentence of the shell's own for the page, so the handler passes it on
 * as it is. Any other failure of a settings call stays `SETTINGS_NOT_SAVED`.
 */
export class SettingsRefusedError extends Error {
  constructor(sentence: string) {
    super(sentence);
    this.name = 'SettingsRefusedError';
  }
}

/** The patch the page sent, checked: an object of switches that the page may change, each a true or false. Anything else throws `REFUSED`. */
export function validatePatch(payload: unknown): PageSettingsPatch {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) throw new Error(REFUSED);
  const prototype: unknown = Object.getPrototypeOf(payload);
  if (prototype !== Object.prototype && prototype !== null) throw new Error(REFUSED);
  const patch: PageSettingsPatch = {};
  for (const [key, value] of Object.entries(payload)) {
    if (!(PAGE_SETTINGS as readonly string[]).includes(key) || typeof value !== 'boolean') throw new Error(REFUSED);
    patch[key as PageSetting] = value;
  }
  return patch;
}

/**
 * The settings file as the handlers use it: a read, and `update`, which reads the file, puts the patch over it, writes it and answers with the
 * document written. The shell's one chain makes every change one after another (`settings-store.ts`), the page's among the tray's and the rest.
 */
export interface SettingsAccess {
  read: () => Promise<PageSettings>;
  update: (patch: PageSettingsPatch) => Promise<PageSettings>;
}

/**
 * The updater as the page's calls use it. `check` and `act` are STARTED by a call and never awaited: a download takes minutes, and a restart to update stops the shell, so a call that
 * waited would hang or never answer. What they do shows in the state, which the shell pushes.
 */
export interface UpdatesAccess {
  state: () => UpdateState;
  check: () => Promise<void>;
  act: () => Promise<void>;
}

/** A shell with no updater: the state is `off` and nothing can be started. */
export const NO_UPDATES: UpdatesAccess = { state: () => ({ kind: 'off' }), check: () => Promise.resolve(), act: () => Promise.resolve() };

export type Handler = (event: InvokeEventLike, payload?: unknown) => Promise<unknown>;

/** What the page is told when a dialog fails to open: no path, no system message (the real error is logged in the main process). */
export const PICKER_FAILED = 'AIM could not open the dialog';

/** Whether a dialog is open on a window: one flag per dialog object, so the handlers made again for the same window (the shell secures it at every start) share it. */
const slots = new WeakMap<PickerDialog, { open: boolean }>();
function slotOf(dialog: PickerDialog): { open: boolean } {
  const known = slots.get(dialog);
  if (known !== undefined) return known;
  const made = { open: false };
  slots.set(dialog, made);
  return made;
}

/** What `createHandlers` is made of, by name. */
export interface HandlerParts {
  rule: CallerRule;
  settings: SettingsAccess;
  dialog: PickerDialog;
  /** The system the shell runs on: a starting folder for a dialog is a path of it (`pickers.ts`). */
  platform: DesktopPlatform;
  /** Where a failure the page is not told about goes. Default: nowhere. */
  log?: (error: unknown) => void;
  /** The four calls that tell the shell what is going on. Default: a shell that has none. */
  calls?: PageCalls;
  /** The two calls of the switch for other devices. Default: a shell that has none (each fails with the general sentence). */
  otherDevices?: OtherDevicesAccess;
  /** Opens the shell's own log folder in the file manager; rejects when it could not. Default: a shell that has none (the call fails with its sentence). */
  logFolder?: () => Promise<void>;
  /** The updater's three calls. Default: a shell with none (the state is `off`). */
  updates?: UpdatesAccess;
}

/**
 * The handlers of the bridge's calls. A call from anyone but `rule` allows is refused before its payload is read. A change is the settings' own `update`, which reads, merges and writes one change at a time. A picker opens the
 * system's dialog (`dialog`, on the app's window) for a payload `pickers.ts` accepts, one dialog at a time: a call while one is open
 * is refused, so a page cannot stack dialogs (the flag belongs to `dialog`, not to this call, so handlers made again for the same window still see it). A starting folder that is not a plain local absolute path of `platform` is dropped (`pickers.ts`). The pickers do not go through the settings.
 *
 * The four calls that tell the shell what is going on (`calls`) are checked the same way and then do not answer: a refused or malformed
 * call is dropped (the page is told nothing, so it learns nothing either), and a shell that fails in one is logged.
 *
 * The two calls of the switch for other devices (`otherDevices`) answer the state; the shell's own refusals (`OtherDevicesError`) keep their sentence, and
 * any other failure is logged and answered with a fixed one. `rule.distrusted` makes every handler refuse, the four fire-and-forget calls by dropping.
 */
export function createHandlers(parts: HandlerParts): Record<ChannelName, Handler> {
  const { rule, settings, dialog, platform, log = () => undefined, calls = NO_PAGE_CALLS, otherDevices = NO_OTHER_DEVICES, logFolder = () => Promise.reject(new Error('there is no log folder to open')), updates = NO_UPDATES } = parts;
  const slot = slotOf(dialog);
  /** Runs one of the four calls for a trusted caller and a payload that passed; whatever it does wrong is logged, and the page is told nothing. */
  const tell = (event: InvokeEventLike, act: () => void): Promise<undefined> => {
    if (isTrustedCall(event, rule)) {
      try {
        act();
      } catch (error) {
        log(error);
      }
    }
    return Promise.resolve(undefined);
  };
  /** A failure of the file system: the real error goes to `log` in the main process, the page gets a fixed sentence (no path, no system message). */
  const failed = (error: unknown, sentence: string): Error => {
    log(error);
    return new Error(sentence);
  };
  /**
   * Starts one step of the updater for a trusted caller and answers at once: what the step does is told by the state, not by this answer. A step that fails, whether it throws or rejects
   * (long after the answer, as a download does), is logged.
   */
  const starting = (event: InvokeEventLike, start: () => Promise<void>): Promise<undefined> => {
    if (!isTrustedCall(event, rule)) return Promise.reject(new Error(REFUSED));
    // Begun on the next turn, so a step that throws is a rejection like one that fails later: both are logged, and the answer does not wait for either.
    void Promise.resolve()
      .then(start)
      .catch((error: unknown) => log(error));
    return Promise.resolve(undefined);
  };
  /** Runs one dialog, if none is open. The flag is set before the first `await`, so two calls in one turn cannot both pass. */
  const exclusively = async (open: () => Promise<string | null>): Promise<string | null> => {
    if (slot.open) throw new Error(REFUSED);
    slot.open = true;
    try {
      return await open();
    } catch (error) {
      throw failed(error, PICKER_FAILED);
    } finally {
      slot.open = false;
    }
  };
  /** A call of the switch for other devices: the shell's own sentence of a refusal goes to the page, anything else is logged and the page gets a fixed sentence. */
  const switching = async (answer: () => Promise<unknown>): Promise<unknown> => {
    try {
      return await answer();
    } catch (error) {
      if (error instanceof OtherDevicesError) throw error;
      throw failed(error, OTHER_DEVICES_FAILED);
    }
  };
  return {
    [CHANNELS.getSettings]: async (event) => {
      if (!isTrustedCall(event, rule)) throw new Error(REFUSED);
      try {
        return await settings.read();
      } catch (error) {
        throw failed(error, SETTINGS_NOT_READ);
      }
    },
    [CHANNELS.setSettings]: async (event, payload) => {
      if (!isTrustedCall(event, rule)) throw new Error(REFUSED);
      const patch = validatePatch(payload);
      try {
        return await settings.update(patch);
      } catch (error) {
        if (error instanceof SettingsRefusedError) throw error;
        throw failed(error, SETTINGS_NOT_SAVED);
      }
    },
    [CHANNELS.pickFolder]: async (event, payload) => {
      if (!isTrustedCall(event, rule)) throw new Error(REFUSED);
      const request = parseFolderRequest(payload, platform);
      if (request === undefined) throw new Error(REFUSED);
      return await exclusively(() => pickFolder(dialog, request));
    },
    [CHANNELS.pickFile]: async (event, payload) => {
      if (!isTrustedCall(event, rule)) throw new Error(REFUSED);
      const request = parseFileRequest(payload, platform);
      if (request === undefined) throw new Error(REFUSED);
      return await exclusively(() => pickFile(dialog, request));
    },
    [CHANNELS.notify]: (event, payload) =>
      tell(event, () => {
        const notice = parseNotice(payload);
        if (notice !== undefined) calls.notify(notice);
      }),
    [CHANNELS.setUnread]: (event, payload) =>
      tell(event, () => {
        const count = parseUnread(payload);
        if (count !== undefined) calls.setUnread(count);
      }),
    [CHANNELS.deviceAttached]: (event) => tell(event, () => calls.deviceAttached()),
    [CHANNELS.setActivity]: (event, payload) =>
      tell(event, () => {
        const text = parseActivity(payload);
        if (text !== undefined) calls.setActivity(text);
      }),
    [CHANNELS.getOtherDevices]: async (event) => {
      if (!isTrustedCall(event, rule)) throw new Error(REFUSED);
      return await switching(() => otherDevices.get());
    },
    [CHANNELS.openLogFolder]: async (event) => {
      if (!isTrustedCall(event, rule)) throw new Error(REFUSED);
      try {
        await logFolder();
      } catch (error) {
        throw failed(error, LOG_FOLDER_FAILED);
      }
    },
    [CHANNELS.getUpdateState]: (event) => {
      if (!isTrustedCall(event, rule)) return Promise.reject(new Error(REFUSED));
      // Read inside the promise: a state that cannot be read rejects the call, as the other calls' failures do.
      return Promise.resolve()
        .then(() => updates.state())
        .catch((error: unknown) => {
          throw failed(error, UPDATE_STATE_NOT_READ);
        });
    },
    [CHANNELS.checkForUpdates]: (event) => starting(event, () => updates.check()),
    [CHANNELS.updateAction]: (event) => starting(event, () => updates.act()),
    [CHANNELS.setOtherDevices]: async (event, payload) => {
      if (!isTrustedCall(event, rule)) throw new Error(REFUSED);
      if (typeof payload !== 'boolean') throw new Error(REFUSED);
      return await switching(() => otherDevices.set(payload));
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
