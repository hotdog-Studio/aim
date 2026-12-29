// The window and what keeps it safe. Plain logic: Electron's session, web contents and window come in as small
// interfaces that the real objects satisfy, so the rules are tested on fakes, and nothing here loads Electron.
//
// The page is trusted with nothing. It has no Node and no way to read the window's secret (the secret is added to its requests below,
// in the main process, where the page cannot see it); it may only stay inside its own origin; every permission the web does not need is
// refused; a call to the main process is answered only for the window's own top frame (`ipc.ts`).
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SETTINGS_CHANGED, STOPPING_VIEW, UPDATE_CHANGED, infoArgument } from './bridge.ts';
import type { AimDesktopInfo } from './bridge.ts';
import { attachContextMenu } from './context-menu.ts';
import type { MenuContents, MenuItem, PopupContext } from './context-menu.ts';
import { classifyLink, createOpenBudget, originOf } from './external-link.ts';
import { createHandlers, registerHandlers } from './ipc.ts';
import type { IpcMainLike, SettingsAccess } from './ipc.ts';
import { askAllowOtherDevices } from './network.ts';
import type { DesktopPlatform } from './paths.ts';
import type { PickerDialog } from './pickers.ts';
import { askToQuit } from './quit-question.ts';
import type { QuestionDialog } from './quit-question.ts';
import type { ShellWindow, WindowHandlers } from './shell.ts';
import { createStoppingHandlers, isStoppingPageAddress, registerStoppingHandlers, stoppingPagePath } from './stopping-ipc.ts';

/** The request header the window's secret travels in; the web reads it (`apps/web/src/server/desktop.ts`). */
export const SECRET_HEADER = 'x-aim-desktop';

/** The storages that can run code in the page before the real web is asked anything: a service worker, or a script in the cache storage. */
export type ClearableStorage = 'serviceworkers' | 'cachestorage';

/**
 * What `prepare` clears from the window's persistent session at every start: service workers and cache storage (and the HTTP
 * cache and the code caches, beside them). What it keeps is the page's own state that AIM relies on, none of which runs code before the
 * page does: local storage, IndexedDB (the theme, the upload identity, the kept folders) and the cookies are data the page reads.
 */
export const CLEARED_STORAGES: readonly ClearableStorage[] = ['serviceworkers', 'cachestorage'];

/** The part of Electron's `Session` that sets the secret and the permissions. */
export interface SessionLike {
  clearStorageData: (options: { storages: ClearableStorage[] }) => Promise<void>;
  clearCache: () => Promise<void>;
  clearCodeCaches: (options: { urls?: string[] }) => Promise<void>;
  webRequest: {
    /** Registered with NO filter: the listener must see every request of the session (see `attachSecret`). */
    onBeforeSendHeaders: (listener: (details: { url: string; requestHeaders: Record<string, string> }, callback: (response: { requestHeaders: Record<string, string> }) => void) => void) => void;
    onHeadersReceived: (
      listener: (
        details: { url: string; statusCode: number; resourceType: string; responseHeaders?: Record<string, string[]> },
        callback: (response: { cancel?: boolean }) => void,
      ) => void,
    ) => void;
    /** Registered with NO filter, once: a session keeps one listener for each event, so every rule about a request about to be made is in the one this module registers (`refuseAfterDistrust`). */
    onBeforeRequest: (listener: (details: { url: string }, callback: (response: { cancel?: boolean }) => void) => void) => void;
  };
  setPermissionRequestHandler: (handler: (contents: unknown, permission: string, callback: (granted: boolean) => void) => void) => void;
  setPermissionCheckHandler: (handler: (contents: unknown, permission: string) => boolean) => void;
  setDevicePermissionHandler: (handler: () => boolean) => void;
  /** A download is about to start (`guardDownloads`). */
  on(event: 'will-download', listener: (event: unknown, item: DownloadItemLike) => void): unknown;
}

/** The Location of a response, whatever the case of the header's name. */
function locationOf(headers: Record<string, string[]> | undefined): string | undefined {
  const found = Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === 'location');
  return found?.[1][0];
}

/** Whether a response of the origin redirects a request outside it (a Location that cannot be read counts as outside). */
function redirectsOutside(details: { url: string; statusCode: number; resourceType: string; responseHeaders?: Record<string, string[]> }, origin: string): boolean {
  if (originOf(details.url) !== origin || details.statusCode < 300 || details.statusCode >= 400) return false;
  // A top-level navigation is the navigation guard's: it refuses the redirect and opens nothing.
  if (details.resourceType === 'mainFrame') return false;
  const location = locationOf(details.responseHeaders);
  if (location === undefined) return false;
  try {
    return new URL(location, details.url).origin !== origin;
  } catch {
    return true;
  }
}

/**
 * Whether the shell still trusts the web on the window's origin. It starts trusting and is thrown once, by the shell, the moment the web has ended or a stop
 * began: from then on the secret is attached to nothing, every request to the origin is cancelled, the app is never loaded again and every call of the bridge is refused.
 * There is no way back: a web that is trusted again is a new start, with a new window state, a new secret and a new proof. The one exception is a start that never got as far
 * as `secure` (nothing was ever trusted, no secret was ever attached, no page of the app was ever loaded): `reset` takes the distrust back for it (`ShellWindow.rearm`).
 */
export interface Distrust {
  distrusted: () => boolean;
  distrust: () => void;
  reset: () => void;
}

export function createDistrust(): Distrust {
  let thrown = false;
  return {
    distrusted: () => thrown,
    distrust: () => {
      thrown = true;
    },
    reset: () => {
      thrown = false;
    },
  };
}

/** Whether `hostname` (as `URL` writes it: lower case, an IPv4 address in dotted decimal, an IPv6 one in brackets) is the machine's own address, in any of its spellings. */
function isLoopbackName(hostname: string): boolean {
  const name = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
  if (name === 'localhost' || name.endsWith('.localhost') || name === '[::1]' || name === '[::]' || name === '0.0.0.0') return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(name)) return true;
  // `::ffff:127.0.0.1` is written `[::ffff:7f00:1]`.
  const mapped = /^\[::ffff:([\da-f]{1,4}):[\da-f]{1,4}\]$/.exec(name);
  return mapped !== null && Number.parseInt(mapped[1] ?? '0', 16) >> 8 === 127;
}

/**
 * Whether `url`, of any scheme, is on the host and port of `origin`, or on the web's port at any spelling of this machine's own address (`localhost`, `[::1]`, anything in 127/8):
 * after the web is no longer trusted nothing is asked of that port, whoever may have taken it and however the page spells the address.
 */
function onOriginHost(url: string, origin: string): boolean {
  try {
    const target = new URL(url);
    const web = new URL(origin);
    return target.host === web.host || (target.port === web.port && isLoopbackName(target.hostname));
  } catch {
    return false;
  }
}

/**
 * Puts the secret on every request the window's session sends to `origin`, and on nothing else. `origin` is exactly
 * `http://127.0.0.1:<port>`: not `localhost`, not another port. The listener sees EVERY request of the session, because Chromium carries a
 * custom header across a redirect: a request that arrives at a hop with the header (or one the page set under this name, in any case)
 * has it taken off unless the hop's own URL is on the origin. A response of the origin that redirects a request outside it is cancelled
 * (except a top-level navigation, which `guardNavigation` refuses), so the request never leaves, with the header or without it. This
 * is the one place that does it. Once `trust` is thrown it attaches the secret to nothing, and cancels every response from the origin's host.
 */
export function attachSecret(session: Pick<SessionLike, 'webRequest'>, origin: string, secret: string, trust?: Pick<Distrust, 'distrusted'>): void {
  session.webRequest.onBeforeSendHeaders((details, callback) => {
    const requestHeaders = Object.fromEntries(Object.entries(details.requestHeaders).filter(([name]) => name.toLowerCase() !== SECRET_HEADER));
    if (trust?.distrusted() !== true && originOf(details.url) === origin) requestHeaders[SECRET_HEADER] = secret;
    callback({ requestHeaders });
  });
  session.webRequest.onHeadersReceived((details, callback) => {
    const cancel = (trust?.distrusted() === true && onOriginHost(details.url, origin)) || redirectsOutside(details, origin);
    callback(cancel ? { cancel: true } : {});
  });
}

/**
 * Once `trust` is thrown, every request to the origin's host is cancelled before it is made (and a response of one already in flight is cancelled by
 * `attachSecret`'s listener). Registered with no filter, and the only listener this module registers for the event: a session keeps one listener for each event.
 */
export function refuseAfterDistrust(session: Pick<SessionLike, 'webRequest'>, origin: string, trust: Pick<Distrust, 'distrusted'>): void {
  session.webRequest.onBeforeRequest((details, callback) => callback(trust.distrusted() && onOriginHost(details.url, origin) ? { cancel: true } : {}));
}

/** The permissions the web needs: copying text with the clipboard. Anything else it asks for is refused (the pickers are native: `pickers.ts`). */
export const ALLOWED_PERMISSIONS: readonly string[] = ['clipboard-sanitized-write'];

/** Refuses every permission request and check, and every device, except the ones in `ALLOWED_PERMISSIONS`. */
export function refusePermissions(session: SessionLike): void {
  session.setPermissionRequestHandler((_contents, permission, callback) => callback(ALLOWED_PERMISSIONS.includes(permission)));
  session.setPermissionCheckHandler((_contents, permission) => ALLOWED_PERMISSIONS.includes(permission));
  session.setDevicePermissionHandler(() => false);
}

/** What the guard reads of a navigation event. */
export interface NavigationDetails {
  url: string;
  isMainFrame?: boolean;
  preventDefault: () => void;
}

/** The part of Electron's `WebContents` that guards navigation. */
export interface ContentsLike {
  on(event: 'will-navigate', listener: (details: NavigationDetails) => void): unknown;
  on(event: 'will-frame-navigate', listener: (details: NavigationDetails) => void): unknown;
  on(event: 'will-redirect', listener: (details: NavigationDetails) => void): unknown;
  /** The page's renderer process ended: `details.reason` is `clean-exit`, `crashed`, `oom`, `killed` and so on. */
  on(event: 'render-process-gone', listener: (event: unknown, details: { reason: string }) => void): unknown;
  /** The main frame finished a navigation to another document (not emitted for a move inside the same document). */
  on(event: 'did-navigate', listener: () => void): unknown;
  /** A load failed: `errorCode` is Chromium's (-3 is a load that the next one cut off), `validatedURL` the address, `isMainFrame` false for a frame inside the page. */
  on(event: 'did-fail-load', listener: (event: unknown, errorCode: number, errorDescription: string, validatedURL: string, isMainFrame: boolean) => void): unknown;
  setWindowOpenHandler: (handler: (details: { url: string }) => { action: 'deny' }) => void;
}

export { EXTERNAL_OPEN_LIMIT, EXTERNAL_OPEN_WINDOW_MS } from './external-link.ts';

/**
 * Keeps the window inside `origin`. A navigation of the page, a frame in it or a redirect to anywhere else is stopped. A
 * link that goes to an http or https address elsewhere is opened by `openExternal`, within a budget (`EXTERNAL_OPEN_LIMIT` a minute); a redirect
 * or a frame that goes elsewhere opens nothing (a server or an embedded page did that, not the user), and anything but http and https
 * (`file:`, a custom scheme, `javascript:`, an address with a password) is refused outright. Every new window is denied. `open` is the budgeted opener (made from `openExternal`
 * and `now` unless one is given): the window gives the right-click menu's "Open in browser" the same one, so both draw on one budget.
 */
export function guardNavigation(contents: ContentsLike, origin: string, openExternal: (url: string) => void, now: () => number = Date.now, open: (href: string) => void = createOpenBudget(openExternal, now)): void {
  // Electron 45 tells a navigation of the main frame to `will-frame-navigate` first, and when that is prevented `will-navigate` is not fired at all (the first real run of the
  // app smoke showed it: a link to another site opened nothing while the open lived in `will-navigate`). So the open is made here, once, for the main frame only: a frame inside
  // the page that goes elsewhere is refused and opens nothing. `will-navigate` stays as a guard that only prevents, for an Electron that fires it.
  contents.on('will-frame-navigate', (details) => {
    const where = classifyLink(details.url, origin);
    if (where.kind === 'inside') return;
    details.preventDefault();
    if (details.isMainFrame === true && where.kind === 'external') open(where.href);
  });
  contents.on('will-navigate', (details) => {
    if (classifyLink(details.url, origin).kind !== 'inside') details.preventDefault();
  });
  contents.on('will-redirect', (details) => {
    if (classifyLink(details.url, origin).kind !== 'inside') details.preventDefault();
  });
  contents.setWindowOpenHandler((details) => {
    const where = classifyLink(details.url, origin);
    if (where.kind === 'external') open(where.href);
    return { action: 'deny' };
  });
}

/** The part of Electron's `DownloadItem` the guard uses. */
export interface DownloadItemLike {
  /** The address the file comes from: the page's own `blob:` address for a file the page made, or the address of a route. */
  getURL: () => string;
  /** The name the file is offered under (from the link's `download` attribute or the response). */
  getFilename: () => string;
  /** Saves to this path with no dialog. */
  setSavePath: (path: string) => void;
  /** Makes Electron show the system's Save dialog with these options. */
  setSaveDialogOptions: (options: { defaultPath: string; properties: ['showOverwriteConfirmation'] }) => void;
  cancel: () => void;
}

/**
 * Where a download goes: the system's Save dialog, starting in `folder` (the person's Downloads), or straight into `folder` with no dialog (the app smoke test, which has
 * nobody to answer a dialog and a folder of its own).
 */
export type DownloadPlace = { kind: 'dialog'; folder: string } | { kind: 'folder'; folder: string };

/**
 * The last part of a file name the page offered, so a name with a path in it cannot reach outside the folder, with each character a Windows file name cannot hold (`< > : " | ? *`
 * and the control characters; a colon is also how Windows names a stream of a file) made a `-`; a name with nothing left is `download`.
 */
function savedName(offered: string): string {
  const last = (offered.split(/[\\/]/).at(-1) ?? '').replaceAll(/[<>:"|?*\p{Cc}]/gu, '-').trim();
  return last === '' || last === '.' || last === '..' ? 'download' : last;
}

/**
 * The downloads of the window. With no handler any address could start a download in the window. A download from the app's own address
 * (a route of it, or a `blob:` address its page made, which `new URL` gives the origin of the page) is saved as `place` says, under the file's own name; one from anywhere else is
 * cancelled, as a navigation there is, and so is every download once `trust` is thrown.
 */
export function guardDownloads(session: Pick<SessionLike, 'on'>, origin: string, place: DownloadPlace, trust?: Pick<Distrust, 'distrusted'>): void {
  session.on('will-download', (_event, item) => {
    if (trust?.distrusted() === true || originOf(item.getURL()) !== origin) {
      item.cancel();
      return;
    }
    const file = path.join(place.folder, savedName(item.getFilename()));
    if (place.kind === 'folder') item.setSavePath(file);
    // `showOverwriteConfirmation` is Electron's Linux-only switch for the question before an existing file is replaced; Windows' own dialog asks anyway.
    else item.setSaveDialogOptions({ defaultPath: file, properties: ['showOverwriteConfirmation'] });
  });
}

/** The window's session: `persist:` keeps the page's own storage (its theme, its upload identity) between runs. */
export const SESSION_PARTITION = 'persist:aim';

/** The options of the window as Electron's `BrowserWindow` takes them (it is passed to `new BrowserWindow`). */
export interface WindowOptions {
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
  show: boolean;
  title: string;
  autoHideMenuBar: boolean;
  webPreferences: {
    preload: string;
    /** The window's own session, kept between runs: the secret's listeners and the permission handlers are on it and on no other. */
    partition: string;
    additionalArguments: string[];
    contextIsolation: boolean;
    sandbox: boolean;
    nodeIntegration: boolean;
    nodeIntegrationInWorker: boolean;
    nodeIntegrationInSubFrames: boolean;
    webviewTag: boolean;
    webSecurity: boolean;
    allowRunningInsecureContent: boolean;
    experimentalFeatures: boolean;
    safeDialogs: boolean;
    /** Whether Electron checks the spelling of the page's text fields (off: the checker fetches its dictionaries from the network). */
    spellcheck: boolean;
    devTools: boolean;
    /** Whether Chromium slows the page's timers and animations while the window is hidden or behind others. */
    backgroundThrottling: boolean;
  };
}

/**
 * The window's options: context isolation and the sandbox on, no Node anywhere in the page, no webview, web security as
 * the browser has it. The preload is told `info`, which is not secret. `devTools` is true only in an unpackaged run.
 */
export function windowOptions(input: { preload: string; info: AimDesktopInfo; devTools: boolean; show?: boolean }): WindowOptions {
  return {
    width: 1280,
    height: 800,
    minWidth: 480,
    minHeight: 480,
    show: input.show ?? true,
    title: 'AIM',
    autoHideMenuBar: true,
    webPreferences: {
      preload: input.preload,
      partition: SESSION_PARTITION,
      additionalArguments: [infoArgument(input.info)],
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      safeDialogs: true,
      // The page talks to loopback only: Electron's checker would fetch its dictionaries from Google the first time a text field is checked.
      spellcheck: false,
      devTools: input.devTools,
      // A hidden window's page is what receives AIM's events and passes the notifications, the unread count and a device being plugged in to the
      // shell, for hours, with the window closed to the tray. Electron's default (true) slows the timers of a page it does not show
      // (to about one a second, then one a minute), and the page's stream reconnect and its silence watchdog are timers: a stream that dropped
      // would stay down while nobody looks. So the page is kept awake. The cost is that a hidden page keeps running its few animations.
      backgroundThrottling: false,
    },
  };
}

/** What a page of the shell's own shows: a heading and a line (starting, stopping), or why a start failed and the log's last lines. */
export type Page =
  | { kind: 'status'; heading: string; detail: string }
  | { kind: 'failed'; heading: string; reason: string; log: readonly string[] };

/** The most of the log that goes into a page's address. */
export const MAX_LOG_CHARS = 20_000;

/**
 * The address of one of the shell's own pages in `staticDir`, with what it shows as text in the query. The pages read the query and set
 * `textContent` (never markup), so nothing in `page` can become anything but text; the pages have no script from anywhere else.
 */
export function pageUrl(staticDir: string, page: Page): string {
  const url = pathToFileURL(path.join(staticDir, page.kind === 'status' ? 'starting.html' : 'failed.html'));
  url.searchParams.set('heading', page.heading);
  if (page.kind === 'status') {
    url.searchParams.set('detail', page.detail);
  } else {
    url.searchParams.set('reason', page.reason);
    url.searchParams.set('log', page.log.join('\n').slice(-MAX_LOG_CHARS));
  }
  return url.href;
}

/** Chromium's code for a load that the next load cut off (`ERR_ABORTED`): the shell's own next page does that, and it is no failure. */
const ERR_ABORTED = -3;

/** The part of Electron's `BrowserWindow` that the shell uses. */
export interface WindowLike {
  webContents: ContentsLike & {
    id: number;
    session: SessionLike;
    loadURL: (url: string) => Promise<void>;
    /** The address of the page in the window now. */
    getURL: () => string;
    /** Sends `args` over `channel` to the page's main frame (`ipcRenderer.on` there); never to another window or a frame inside it. */
    send: (channel: string, ...args: unknown[]) => void;
  } & MenuContents;
  on(event: 'close', listener: (event: { preventDefault: () => void }) => void): unknown;
  on(event: 'query-session-end', listener: (event: { preventDefault: () => void; reasons?: readonly string[] }) => void): unknown;
  on(event: 'session-end', listener: (event: { preventDefault: () => void; reasons?: readonly string[] }) => void): unknown;
  isDestroyed: () => boolean;
  isMinimized: () => boolean;
  isVisible: () => boolean;
  isFocused: () => boolean;
  restore: () => void;
  show: () => void;
  hide: () => void;
  focus: () => void;
}

export interface ShellWindowDeps {
  win: WindowLike;
  /** The folder of `starting.html` and `failed.html`. */
  staticDir: string;
  /** Electron's `shell.openExternal`. */
  openExternal: (url: string) => void;
  /** Builds a native menu from the template and shows it at the pointer, on this window (`Menu.buildFromTemplate(template).popup({ window, ...context })`): the right-click menu (`context-menu.ts`). */
  popupMenu: (template: MenuItem[], context: PopupContext) => void;
  /** Electron's `clipboard.writeText`: what "Copy link" writes, as plain text. */
  writeText: (text: string) => void;
  /** Electron's `ipcMain`. */
  ipc: IpcMainLike;
  settings: SettingsAccess;
  /** The system's open dialog on this window (Electron's `dialog.showOpenDialog` with the window bound): what the pickers open. */
  dialog: PickerDialog;
  /** The system's message box on this window (Electron's `dialog.showMessageBox` with the window bound): the question Quit asks while an import runs. */
  questionDialog: QuestionDialog;
  /** The system the shell runs on: a starting folder for a dialog is a path of it (`pickers.ts`). */
  platform: DesktopPlatform;
  /** Where a download from the app's own address goes (`guardDownloads`). */
  downloads: DownloadPlace;
  /** Where the real error of a failed settings call or dialog goes (the main process's log); the page is told a fixed sentence. */
  log?: (error: unknown) => void;
  handlers: WindowHandlers;
  now?: () => number;
}

/** The shell's window over a `BrowserWindow`: its pages, its security and its close. */
export function createShellWindow(deps: ShellWindowDeps): ShellWindow {
  const { win } = deps;
  const trust = createDistrust();
  /** `secure` was called: the window has trusted an origin, and the distrust can no longer be taken back. */
  let secured = false;
  /** The origin `secure` was given: only a failed load of the app itself is the shell's business. */
  let appOrigin: string | undefined;
  // A load that fails, or is cut by the next one (ERR_ABORTED), is not an error of the shell: the next page replaces it.
  const load = (url: string): void => {
    if (win.isDestroyed()) return;
    win.webContents.loadURL(url).catch(() => undefined);
  };
  const isOwnContents = (sender: unknown): boolean => typeof sender === 'object' && sender !== null && (sender as { id?: unknown }).id === win.webContents.id;
  // The Stopping page is the shell's own, and exists because a stop began: its two calls are answered from the start, for that page only, whether or not the web is trusted.
  const stoppingPath = stoppingPagePath(deps.staticDir);
  registerStoppingHandlers(deps.ipc, createStoppingHandlers({ rule: { isOwnContents, pagePath: stoppingPath }, calls: deps.handlers.stopping, log: (error) => deps.log?.(error) }));
  win.on('close', (event) => {
    if (!deps.handlers.mayClose()) event.preventDefault();
  });
  // Windows asks (`query-session-end`: another program, or the user, may still stop the shut-down) and then tells (`session-end`: final).
  // The shell holds the shut-down back while a server lives, so the orderly stop can finish; it does not hold back the final one.
  win.on('query-session-end', (event) => {
    if (deps.handlers.holdSessionEnd(event.reasons ?? [])) event.preventDefault();
  });
  win.on('session-end', () => deps.handlers.sessionEnded());
  // A page that is gone or never loaded is not reloaded by Electron, and the window has no menu to reload it from: the shell is told, and decides (a bounded reload, then a page of its own).
  const pageLost = (): void => {
    try {
      deps.handlers.pageLost();
    } catch (error) {
      deps.log?.(error);
    }
  };
  win.webContents.on('render-process-gone', (_event, details) => {
    if (details.reason !== 'clean-exit') pageLost();
  });
  win.webContents.on('did-fail-load', (_event, errorCode, _description, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === ERR_ABORTED || appOrigin === undefined) return;
    if (originOf(validatedURL) === appOrigin) pageLost();
  });
  // A new document begins with nothing said: a page outside the app's own layout never says its activity is over, so the shell is told of each new document and forgets the line.
  win.webContents.on('did-navigate', () => {
    try {
      deps.handlers.pageNavigated();
    } catch (error) {
      deps.log?.(error);
    }
  });
  // The one budget of links that open in the system's browser: a clicked link (`guardNavigation`) and the right-click menu's "Open in browser" draw on it together.
  const open = createOpenBudget(deps.openExternal, deps.now);
  // Electron shows no menu on a right-click (or the menu key, which it reports the same way) unless the app makes one; the window has no application menu.
  attachContextMenu({
    contents: win.webContents,
    origin: () => appOrigin,
    distrusted: trust.distrusted,
    open,
    writeText: deps.writeText,
    popup: (template, context) => {
      if (!win.isDestroyed()) deps.popupMenu(template, context);
    },
    log: (error) => deps.log?.(error),
  });

  // The shell's pushes to the page (the settings, the updater's state) share one guard: only the app's own page, in a window that trusts its web. The shell's own pages (file:), a
  // page of another origin and a window that is gone are sent nothing.
  const pushToApp = (channel: string, payload: unknown): void => {
    if (!secured || appOrigin === undefined || trust.distrusted() || win.isDestroyed()) return;
    try {
      if (originOf(win.webContents.getURL()) !== appOrigin) return;
      win.webContents.send(channel, payload);
    } catch (error) {
      deps.log?.(error);
    }
  };

  return {
    showStatus: (heading, detail) => load(pageUrl(deps.staticDir, { kind: 'status', heading, detail })),
    prepare: async () => {
      const { session } = win.webContents;
      await session.clearStorageData({ storages: [...CLEARED_STORAGES] });
      await session.clearCache();
      await session.clearCodeCaches({ urls: [] });
    },
    showFailure: ({ heading, reason, log }) => load(pageUrl(deps.staticDir, { kind: 'failed', heading, reason, log })),
    secure: (origin, secret) => {
      secured = true;
      appOrigin = origin;
      const { session } = win.webContents;
      attachSecret(session, origin, secret, trust);
      refuseAfterDistrust(session, origin, trust);
      refusePermissions(session);
      guardNavigation(win.webContents, origin, deps.openExternal, deps.now, open);
      guardDownloads(session, origin, deps.downloads, trust);
      const rule = { origin, isOwnContents, distrusted: trust.distrusted };
      registerHandlers(
        deps.ipc,
        createHandlers({ rule, settings: deps.settings, dialog: deps.dialog, platform: deps.platform, log: deps.log, calls: deps.handlers.page, otherDevices: deps.handlers.otherDevices, logFolder: deps.handlers.logFolder, updates: deps.handlers.updates }),
      );
    },
    loadApp: (origin, appPath = '/') => {
      // A web that is no longer trusted is never loaded again in this run.
      if (trust.distrusted()) return;
      // A path of the app's own origin only: whatever the path says, the window never leaves it.
      const target = new URL(appPath, origin);
      if (target.origin === origin) load(target.href);
    },
    settingsChanged: (settings) => pushToApp(SETTINGS_CHANGED, settings),
    updateChanged: (state) => pushToApp(UPDATE_CHANGED, state),
    showStopping: (view) => {
      // Only the shell's own Stopping page is sent a view: not the app's page, not the failed page, not another site, and not a window that is gone.
      if (win.isDestroyed()) return;
      try {
        if (isStoppingPageAddress(win.webContents.getURL(), stoppingPath)) win.webContents.send(STOPPING_VIEW, view);
      } catch (error) {
        deps.log?.(error);
      }
    },
    distrust: trust.distrust,
    canRearm: () => !secured,
    rearm: () => {
      if (secured) return false;
      trust.reset();
      return true;
    },
    askOtherDevices: () => askAllowOtherDevices(deps.questionDialog),
    hide: () => {
      if (!win.isDestroyed()) win.hide();
    },
    askToQuit: () => askToQuit(deps.questionDialog),
    inFront: () => !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused(),
    reveal: () => {
      if (win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    },
  };
}

/**
 * Electron's `select-client-certificate`: with no handler it uses the first certificate in the user's store for any https host a page
 * names, which would tell that host who the user is. The window offers none.
 */
export function declineClientCertificate(event: { preventDefault: () => void }, callback: (certificate?: undefined) => void): void {
  event.preventDefault();
  callback();
}
