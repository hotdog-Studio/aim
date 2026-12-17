// The main process's side of the Stopping page's bridge (D155): the page of the shell's own that says AIM is stopping asks for the view the shell holds and for Quit now. Plain logic:
// Electron's `ipcMain` comes in as a parameter, and nothing here loads Electron.
//
// The rule of who may call is stricter than the app's and different from it: the app's page is refused once the web is no longer trusted (a stop began), and this page exists only
// then. So the caller is the window's own contents, its top frame, and the one page `starting.html` of the shell's own folder: not the app's page, not a page of another site, not
// another file of the folder, and not a frame inside the page. Whether Quit now is taken at all is the shell's (`createStoppingSide`: only while AIM is stopping and a file is finished).
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { STOPPING_CHANNELS } from './bridge.ts';
import type { StoppingView } from './finishing.ts';
import { REFUSED } from './ipc.ts';
import type { Handler, InvokeEventLike, IpcMainLike } from './ipc.ts';

/** What the page is told when the shell fails in a call: no message of the failure (it is logged in the main process). */
export const STOPPING_CALL_FAILED = 'AIM could not do that just now.';

/** What the shell does for the Stopping page. */
export interface StoppingCalls {
  /** The view the shell holds now: none until a file is being finished. */
  view: () => StoppingView | undefined;
  /** Quit now, pressed on the page: true when the shell took it (a file is being finished and it was not asked yet). */
  quitNow: () => boolean;
}

/** A shell with nothing to say: no view, and Quit now is never taken. */
export const NO_STOPPING_CALLS: StoppingCalls = { view: () => undefined, quitNow: () => false };

/** The page's own path as a URL's path is written (decoded, in lower case: Windows paths are not case-sensitive): what a call's frame must be at. */
export function stoppingPagePath(staticDir: string): string {
  return pathOf(pathToFileURL(path.join(staticDir, 'starting.html')).href) ?? '';
}

/** The decoded, lower-case path of a `file:` address (its query and fragment dropped), or undefined for any other address. */
function pathOf(address: string): string | undefined {
  try {
    const url = new URL(address);
    return url.protocol === 'file:' && url.host === '' ? decodeURIComponent(url.pathname).toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `address` is the Stopping page (`pagePath` is `stoppingPagePath`'s): the window's page now is one that may be told the views. */
export function isStoppingPageAddress(address: string, pagePath: string): boolean {
  return pathOf(address) === pagePath;
}

/** Who may call: the window's own contents, and the page of the shell's own that is at `pagePath`. */
export interface StoppingRule {
  isOwnContents: (sender: unknown) => boolean;
  pagePath: string;
}

/** Whether the call comes from the window's own top frame, and that frame is the Stopping page. A frame inside it, another page and a frame that is gone are refused. */
export function isStoppingPageCall(event: InvokeEventLike, rule: StoppingRule): boolean {
  if (!rule.isOwnContents(event.sender)) return false;
  const frame = event.senderFrame;
  // Only a parent of exactly `null` is a top frame: a gone frame (`null`) and a frame with a parent, or with none said, are refused.
  if (frame?.parent !== null) return false;
  return isStoppingPageAddress(frame.url, rule.pagePath);
}

export type StoppingChannel = (typeof STOPPING_CHANNELS)[keyof typeof STOPPING_CHANNELS];

export interface StoppingHandlerParts {
  rule: StoppingRule;
  calls: StoppingCalls;
  /** Where a failure the page is not told about goes. */
  log: (error: unknown) => void;
}

/** The two handlers: each checks who is calling before it asks the shell anything, and a failure of the shell is logged and answered with a fixed sentence. */
export function createStoppingHandlers(parts: StoppingHandlerParts): Record<StoppingChannel, Handler> {
  const { rule, calls, log } = parts;
  const guarded = (event: InvokeEventLike, answer: () => unknown): Promise<unknown> => {
    if (!isStoppingPageCall(event, rule)) return Promise.reject(new Error(REFUSED));
    try {
      return Promise.resolve(answer());
    } catch (error) {
      log(error);
      return Promise.reject(new Error(STOPPING_CALL_FAILED));
    }
  };
  return {
    [STOPPING_CHANNELS.getView]: (event) => guarded(event, () => calls.view() ?? null),
    [STOPPING_CHANNELS.quitNow]: (event) => guarded(event, () => calls.quitNow()),
  };
}

/** Registers `handlers` on `ipc`, replacing any earlier handler of the same channel; returns the function that removes them. */
export function registerStoppingHandlers(ipc: IpcMainLike, handlers: Record<StoppingChannel, Handler>): () => void {
  const channels = Object.keys(handlers) as StoppingChannel[];
  for (const channel of channels) {
    ipc.removeHandler(channel);
    ipc.handle(channel, (event, ...args) => handlers[channel](event, args[0]));
  }
  return () => {
    for (const channel of channels) ipc.removeHandler(channel);
  };
}
