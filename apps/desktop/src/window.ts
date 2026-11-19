// The window and what keeps it safe (design 6.4, D104). Plain logic: Electron's session, web contents and window come in as small
// interfaces that the real objects satisfy, so the rules are tested on fakes, and nothing here loads Electron.
//
// The page is trusted with nothing. It has no Node and no way to read the window's secret (the secret is added to its requests below,
// in the main process, where the page cannot see it); it may only stay inside its own origin; every permission the web does not need is
// refused; a call to the main process is answered only for the window's own top frame (`ipc.ts`).
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { infoArgument } from './bridge.ts';
import type { AimDesktopInfo } from './bridge.ts';
import { createHandlers, registerHandlers } from './ipc.ts';
import type { IpcMainLike, SettingsAccess } from './ipc.ts';
import type { ShellWindow, WindowHandlers } from './shell.ts';

/** The request header the window's secret travels in; the web reads it (`apps/web/src/server/desktop.ts`). */
export const SECRET_HEADER = 'x-aim-desktop';

/** The part of Electron's `Session` that sets the secret and the permissions. */
export interface SessionLike {
  webRequest: {
    onBeforeSendHeaders: (
      filter: { urls: string[] },
      listener: (details: { url: string; requestHeaders: Record<string, string> }, callback: (response: { requestHeaders: Record<string, string> }) => void) => void,
    ) => void;
  };
  setPermissionRequestHandler: (handler: (contents: unknown, permission: string, callback: (granted: boolean) => void) => void) => void;
  setPermissionCheckHandler: (handler: (contents: unknown, permission: string) => boolean) => void;
  setDevicePermissionHandler: (handler: () => boolean) => void;
}

/** The true origin of a URL, or `undefined` when it is not one. */
function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/**
 * Puts the secret on every request the window's session sends to `origin`, and on nothing else: page loads, the framework's data
 * requests, the event stream, downloads, and the request a redirect inside the origin makes. A request to any other origin, a
 * redirect that leaves it included (each hop is a request of its own), gets none. A header of that name that the page set is replaced.
 * This is the one place that does it (design 6.4). `origin` is exactly `http://127.0.0.1:<port>`: not `localhost`, not another port.
 */
export function attachSecret(session: Pick<SessionLike, 'webRequest'>, origin: string, secret: string): void {
  session.webRequest.onBeforeSendHeaders({ urls: [`${origin}/*`] }, (details, callback) => {
    if (originOf(details.url) !== origin) {
      callback({ requestHeaders: details.requestHeaders });
      return;
    }
    const requestHeaders = Object.fromEntries(Object.entries(details.requestHeaders).filter(([name]) => name.toLowerCase() !== SECRET_HEADER));
    requestHeaders[SECRET_HEADER] = secret;
    callback({ requestHeaders });
  });
}

/** The permissions the web needs: copying text with the clipboard. Anything else it asks for is refused (the pickers are native, Task 220). */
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
  setWindowOpenHandler: (handler: (details: { url: string }) => { action: 'deny' }) => void;
}

/** The shortest time between two links that open in the system's browser: a page cannot open a hundred of them. */
export const EXTERNAL_OPEN_GAP_MS = 1000;

/** `inside` the origin, `external` (an http or https address elsewhere, to open in the system's browser) or `refused`. */
function classify(url: string, origin: string): { kind: 'inside' } | { kind: 'external'; href: string } | { kind: 'refused' } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { kind: 'refused' };
  }
  if (parsed.origin === origin) return { kind: 'inside' };
  const web = parsed.protocol === 'http:' || parsed.protocol === 'https:';
  if (web && parsed.username === '' && parsed.password === '') return { kind: 'external', href: parsed.href };
  return { kind: 'refused' };
}

/**
 * Keeps the window inside `origin` (design 6.4). A navigation of the page, a frame in it or a redirect to anywhere else is stopped. A
 * link that goes to an http or https address elsewhere is opened by `openExternal`, at most once each `EXTERNAL_OPEN_GAP_MS`; a redirect
 * or a frame that goes elsewhere opens nothing (a server or an embedded page did that, not the user), and anything but http and https
 * (`file:`, a custom scheme, `javascript:`, an address with a password) is refused outright. Every new window is denied.
 */
export function guardNavigation(contents: ContentsLike, origin: string, openExternal: (url: string) => void, now: () => number = Date.now): void {
  let lastOpen = Number.NEGATIVE_INFINITY;
  const open = (href: string): void => {
    if (now() - lastOpen < EXTERNAL_OPEN_GAP_MS) return;
    lastOpen = now();
    openExternal(href);
  };
  contents.on('will-navigate', (details) => {
    const where = classify(details.url, origin);
    if (where.kind === 'inside') return;
    details.preventDefault();
    if (where.kind === 'external') open(where.href);
  });
  // A frame inside the page: the main frame's own navigation is will-navigate's, so it can open a link outside.
  contents.on('will-frame-navigate', (details) => {
    if (details.isMainFrame === true) return;
    if (classify(details.url, origin).kind !== 'inside') details.preventDefault();
  });
  contents.on('will-redirect', (details) => {
    if (classify(details.url, origin).kind !== 'inside') details.preventDefault();
  });
  contents.setWindowOpenHandler((details) => {
    const where = classify(details.url, origin);
    if (where.kind === 'external') open(where.href);
    return { action: 'deny' };
  });
}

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
    devTools: boolean;
  };
}

/**
 * The window's options (design 6.4): context isolation and the sandbox on, no Node anywhere in the page, no webview, web security as
 * the browser has it. The preload is told `info`, which is not secret. `devTools` is true only in an unpackaged run.
 */
export function windowOptions(input: { preload: string; info: AimDesktopInfo; devTools: boolean }): WindowOptions {
  return {
    width: 1280,
    height: 800,
    minWidth: 480,
    minHeight: 480,
    show: true,
    title: 'AIM',
    autoHideMenuBar: true,
    webPreferences: {
      preload: input.preload,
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
      devTools: input.devTools,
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

/** The part of Electron's `BrowserWindow` that the shell uses. */
export interface WindowLike {
  webContents: ContentsLike & {
    id: number;
    session: SessionLike;
    loadURL: (url: string) => Promise<void>;
  };
  on(event: 'close', listener: (event: { preventDefault: () => void }) => void): unknown;
  on(event: 'query-session-end', listener: (event: { preventDefault: () => void }) => void): unknown;
  on(event: 'session-end', listener: (event: { preventDefault: () => void }) => void): unknown;
  isMinimized: () => boolean;
  restore: () => void;
  show: () => void;
  focus: () => void;
}

export interface ShellWindowDeps {
  win: WindowLike;
  /** The folder of `starting.html` and `failed.html`. */
  staticDir: string;
  /** Electron's `shell.openExternal`. */
  openExternal: (url: string) => void;
  /** Electron's `ipcMain`. */
  ipc: IpcMainLike;
  settings: SettingsAccess;
  handlers: WindowHandlers;
  now?: () => number;
}

/** The shell's window over a `BrowserWindow`: its pages, its security and its close. */
export function createShellWindow(deps: ShellWindowDeps): ShellWindow {
  const { win } = deps;
  // A load that fails, or is cut by the next one (ERR_ABORTED), is not an error of the shell: the next page replaces it.
  const load = (url: string): void => {
    win.webContents.loadURL(url).catch(() => undefined);
  };
  win.on('close', (event) => {
    if (!deps.handlers.mayClose()) event.preventDefault();
  });
  // Windows tells the window twice that the session is ending; the stop is asked for at the first and again, harmlessly, at the second.
  // The shut-down is not held back: that is the user's choice to end the session.
  win.on('query-session-end', () => deps.handlers.sessionEnding());
  win.on('session-end', () => deps.handlers.sessionEnding());

  return {
    showStatus: (heading, detail) => load(pageUrl(deps.staticDir, { kind: 'status', heading, detail })),
    showFailure: ({ heading, reason, log }) => load(pageUrl(deps.staticDir, { kind: 'failed', heading, reason, log })),
    secure: (origin, secret) => {
      const { session } = win.webContents;
      attachSecret(session, origin, secret);
      refusePermissions(session);
      guardNavigation(win.webContents, origin, deps.openExternal, deps.now);
      const isOwnContents = (sender: unknown): boolean => typeof sender === 'object' && sender !== null && (sender as { id?: unknown }).id === win.webContents.id;
      registerHandlers(deps.ipc, createHandlers({ origin, isOwnContents }, deps.settings));
    },
    loadApp: (origin) => load(`${origin}/`),
    reveal: () => {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    },
  };
}
