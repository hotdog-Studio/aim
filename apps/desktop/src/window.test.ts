import { describe, expect, it, vi } from 'vitest';
import { CHANNELS, INFO_ARGUMENT, parseInfo } from './bridge.ts';
import type { AimDesktopInfo } from './bridge.ts';
import type { InvokeEventLike } from './ipc.ts';
import { DEFAULT_SETTINGS } from './settings.ts';
import type { WindowHandlers } from './shell.ts';
import { ALLOWED_PERMISSIONS, EXTERNAL_OPEN_GAP_MS, SECRET_HEADER, attachSecret, createShellWindow, guardNavigation, pageUrl, refusePermissions, windowOptions } from './window.ts';
import type { ContentsLike, NavigationDetails, SessionLike, WindowLike } from './window.ts';

const ORIGIN = 'http://127.0.0.1:8000';
const SECRET = 'ab'.repeat(32);

type HeadersListener = Parameters<SessionLike['webRequest']['onBeforeSendHeaders']>[1];

/** A session that remembers what was registered, and sends a request through the registered listener the way Electron does. */
function fakeSession() {
  let filter: { urls: string[] } | undefined;
  let listener: HeadersListener | undefined;
  let permissionRequest: Parameters<SessionLike['setPermissionRequestHandler']>[0] | undefined;
  let permissionCheck: Parameters<SessionLike['setPermissionCheckHandler']>[0] | undefined;
  let device: Parameters<SessionLike['setDevicePermissionHandler']>[0] | undefined;
  const session: SessionLike = {
    webRequest: {
      onBeforeSendHeaders: (f, l) => {
        filter = f;
        listener = l;
      },
    },
    setPermissionRequestHandler: (handler) => (permissionRequest = handler),
    setPermissionCheckHandler: (handler) => (permissionCheck = handler),
    setDevicePermissionHandler: (handler) => (device = handler),
  };
  return {
    session,
    get filter() {
      return filter;
    },
    send(url: string, requestHeaders: Record<string, string> = {}): Record<string, string> {
      let result: Record<string, string> = requestHeaders;
      listener?.({ url, requestHeaders }, (response) => (result = response.requestHeaders));
      return result;
    },
    request: (permission: string) => {
      let granted: boolean | undefined;
      permissionRequest?.({}, permission, (value) => (granted = value));
      return granted;
    },
    check: (permission: string) => permissionCheck?.({}, permission),
    device: () => device?.(),
  };
}

describe('attachSecret (design 6.4: the header on every request to the window\'s own origin, and on nothing else)', () => {
  const sent = () => {
    const fake = fakeSession();
    attachSecret(fake.session, ORIGIN, SECRET);
    return fake;
  };

  it('uses the header x-aim-desktop, and asks Electron only for requests to the origin', () => {
    expect(SECRET_HEADER).toBe('x-aim-desktop');
    expect(sent().filter).toEqual({ urls: [`${ORIGIN}/*`] });
  });

  it.each([
    ['a page load', `${ORIGIN}/`],
    ['a page of the app', `${ORIGIN}/jobs/12?tab=files`],
    ['the framework\'s data request', `${ORIGIN}/_next/data/build/jobs.json`],
    ['a script of the framework', `${ORIGIN}/_next/static/chunks/main.js`],
    ['the event stream', `${ORIGIN}/api/events`],
    ['a download', `${ORIGIN}/api/jobs/12/files/3/download`],
    ['a redirect that stays on the origin (the request after it)', `${ORIGIN}/login?next=%2F`],
    ['a path with a user name and password look-alike', `${ORIGIN}/a@b/`],
  ])('adds it to %s', (_name, url) => {
    expect(sent().send(url)[SECRET_HEADER]).toBe(SECRET);
  });

  it.each([
    ['localhost (not the same origin as the loopback address)', 'http://localhost:8000/'],
    ['another port', 'http://127.0.0.1:8001/api/health'],
    ['the worker', 'http://127.0.0.1:8001/state'],
    ['https on the same host and port', 'https://127.0.0.1:8000/'],
    ['another site', 'https://example.com/'],
    ['a redirect to another site', 'https://example.org/landing'],
    ['a host that starts like the origin', 'http://127.0.0.1:8000.evil.example/'],
    ['an address with the origin in its user name', `${ORIGIN}@evil.example/`],
    ['a port that only starts like the origin', 'http://127.0.0.1:80001/'],
    ['a web socket on the same host and port', 'ws://127.0.0.1:8000/socket'],
    ['a file', 'file:///C:/Users/a/Pictures/x.jpg'],
    ['a custom scheme', 'aim://start'],
    ['an address that is not one', 'not a url'],
    ['nothing', ''],
  ])('does not add it to %s', (_name, url) => {
    expect(sent().send(url, { Accept: '*/*' })).toEqual({ Accept: '*/*' });
  });

  it('keeps the other headers, and replaces one the page set under this name in any case', () => {
    const headers = sent().send(`${ORIGIN}/api/events`, { Accept: 'text/event-stream', 'X-AIM-Desktop': 'guess', Cookie: 'a=b' });
    expect(headers).toEqual({ Accept: 'text/event-stream', Cookie: 'a=b', [SECRET_HEADER]: SECRET });
  });

  it('does not change the headers it was given', () => {
    const given = { Accept: '*/*' };
    sent().send(`${ORIGIN}/`, given);
    expect(given).toEqual({ Accept: '*/*' });
  });

  it('is exact for another port: the origin is the one it was made for', () => {
    const fake = fakeSession();
    attachSecret(fake.session, 'http://127.0.0.1:8002', SECRET);
    expect(fake.send('http://127.0.0.1:8002/')[SECRET_HEADER]).toBe(SECRET);
    expect(fake.send(`${ORIGIN}/`)[SECRET_HEADER]).toBeUndefined();
  });
});

describe('refusePermissions', () => {
  it('refuses every permission the web does not need, as a request, a check and a device', () => {
    const fake = fakeSession();
    refusePermissions(fake.session);
    for (const permission of ['media', 'geolocation', 'notifications', 'midi', 'openExternal', 'fileSystem', 'clipboard-read', 'fullscreen', 'pointerLock', 'hid', 'serial', 'usb']) {
      expect(fake.request(permission), permission).toBe(false);
      expect(fake.check(permission), permission).toBe(false);
    }
    expect(fake.device()).toBe(false);
  });

  it('allows what the allow-list names, and only that', () => {
    const fake = fakeSession();
    refusePermissions(fake.session);
    expect(ALLOWED_PERMISSIONS).toEqual(['clipboard-sanitized-write']);
    for (const permission of ALLOWED_PERMISSIONS) {
      expect(fake.request(permission)).toBe(true);
      expect(fake.check(permission)).toBe(true);
    }
  });
});

type Listener = (details: NavigationDetails) => void;

function fakeContents() {
  const listeners = new Map<string, Listener>();
  let openHandler: ((details: { url: string }) => { action: 'deny' }) | undefined;
  const contents: ContentsLike = {
    on: (event: string, listener: Listener) => {
      listeners.set(event, listener);
    },
    setWindowOpenHandler: (handler) => {
      openHandler = handler;
    },
  };
  /** Fires `event` for `url`; says whether the shell prevented it. */
  const fire = (event: string, url: string, extra: Partial<NavigationDetails> = {}): boolean => {
    const preventDefault = vi.fn();
    listeners.get(event)?.({ url, isMainFrame: true, preventDefault, ...extra });
    return preventDefault.mock.calls.length > 0;
  };
  return { contents, fire, open: (url: string) => openHandler?.({ url }), listeners };
}

describe('guardNavigation (design 6.4: the window stays inside its own origin)', () => {
  const guarded = (now = () => 1_000_000) => {
    const fake = fakeContents();
    const openExternal = vi.fn();
    guardNavigation(fake.contents, ORIGIN, openExternal, now);
    return { ...fake, openExternal };
  };

  it('lets a navigation inside the origin go on, and opens nothing', () => {
    const g = guarded();
    expect(g.fire('will-navigate', `${ORIGIN}/jobs/1`)).toBe(false);
    expect(g.fire('will-redirect', `${ORIGIN}/login`)).toBe(false);
    expect(g.fire('will-frame-navigate', `${ORIGIN}/embedded`, { isMainFrame: false })).toBe(false);
    expect(g.openExternal).not.toHaveBeenCalled();
  });

  it('opens a link to another site in the system\'s browser and never inside (http and https)', () => {
    const g = guarded();
    expect(g.fire('will-navigate', 'https://example.com/docs')).toBe(true);
    expect(g.openExternal).toHaveBeenCalledWith('https://example.com/docs');
  });

  it('treats localhost, another port and https on the origin\'s host as another site', () => {
    for (const url of ['http://localhost:8000/', 'http://127.0.0.1:8001/', 'https://127.0.0.1:8000/']) {
      const g = guarded();
      expect(g.fire('will-navigate', url), url).toBe(true);
      expect(g.openExternal, url).toHaveBeenCalledWith(url);
    }
  });

  it.each([
    ['a file', 'file:///C:/Windows/System32/calc.exe'],
    ['a custom scheme', 'aim-helper://run'],
    ['javascript', 'javascript:alert(1)'],
    ['data', 'data:text/html,<script>1</script>'],
    ['about', 'about:blank'],
    ['ftp', 'ftp://example.com/x'],
    ['an address with a user name and password', 'https://user:pass@example.com/'],
    ['an address that is not one', 'not a url'],
    ['nothing', ''],
  ])('refuses %s: it is neither opened inside nor outside', (_name, url) => {
    const g = guarded();
    expect(g.fire('will-navigate', url)).toBe(true);
    expect(g.openExternal).not.toHaveBeenCalled();
  });

  it('refuses a redirect out of the origin and opens nothing for it (a server did that, the user did not click)', () => {
    const g = guarded();
    expect(g.fire('will-redirect', 'https://example.com/landing')).toBe(true);
    expect(g.fire('will-redirect', 'file:///C:/x')).toBe(true);
    expect(g.openExternal).not.toHaveBeenCalled();
  });

  it('refuses a frame inside the page that goes anywhere else, and opens nothing for it', () => {
    const g = guarded();
    expect(g.fire('will-frame-navigate', 'https://example.com/ad', { isMainFrame: false })).toBe(true);
    expect(g.fire('will-frame-navigate', 'file:///C:/x', { isMainFrame: false })).toBe(true);
    expect(g.openExternal).not.toHaveBeenCalled();
  });

  it('leaves the main frame to will-navigate, which can open the link outside', () => {
    const g = guarded();
    expect(g.fire('will-frame-navigate', 'https://example.com/', { isMainFrame: true })).toBe(false);
    expect(g.openExternal).not.toHaveBeenCalled();
  });

  it('denies every new window; an http or https link goes to the system\'s browser, anything else nowhere', () => {
    const g = guarded();
    expect(g.open('https://example.com/')).toEqual({ action: 'deny' });
    expect(g.openExternal).toHaveBeenCalledWith('https://example.com/');
    expect(g.open(`${ORIGIN}/new`)).toEqual({ action: 'deny' });
    expect(g.open('file:///C:/x')).toEqual({ action: 'deny' });
    expect(g.open('aim://x')).toEqual({ action: 'deny' });
    expect(g.open('not a url')).toEqual({ action: 'deny' });
    expect(g.openExternal).toHaveBeenCalledTimes(1);
  });

  it('opens at most one link in the system\'s browser each gap, so a page cannot open a hundred', () => {
    let time = 1_000_000;
    const g = guarded(() => time);
    g.open('https://example.com/1');
    g.open('https://example.com/2');
    g.fire('will-navigate', 'https://example.com/3');
    expect(g.openExternal.mock.calls).toEqual([['https://example.com/1']]);
    time += EXTERNAL_OPEN_GAP_MS;
    g.open('https://example.com/4');
    expect(g.openExternal.mock.calls).toEqual([['https://example.com/1'], ['https://example.com/4']]);
  });

  it('opens the normalised address, as the URL parser reads it', () => {
    const g = guarded();
    g.open('HTTPS://EXAMPLE.com:443/a b');
    expect(g.openExternal).toHaveBeenCalledWith('https://example.com/a%20b');
  });
});

describe('windowOptions', () => {
  const info: AimDesktopInfo = { version: '1.19.0', platform: 'win32', importFolderNote: null };
  const options = windowOptions({ preload: 'C:\\app\\dist\\preload.cjs', info, devTools: false });

  it('has context isolation and the sandbox on and no Node in the page (design 6.4)', () => {
    expect(options.webPreferences).toMatchObject({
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
      preload: 'C:\\app\\dist\\preload.cjs',
    });
  });

  it('is shown at once, titled AIM, so the starting page is seen', () => {
    expect(options.show).toBe(true);
    expect(options.title).toBe('AIM');
  });

  it('hands the preload the information in its command line, and nothing secret', () => {
    const argument = options.webPreferences.additionalArguments?.[0] ?? '';
    expect(argument.startsWith(INFO_ARGUMENT)).toBe(true);
    expect(parseInfo(options.webPreferences.additionalArguments ?? [])).toEqual(info);
    expect(JSON.stringify(options)).not.toMatch(/secret/i);
  });

  it('allows the developer tools only when asked (an unpackaged run)', () => {
    expect(options.webPreferences.devTools).toBe(false);
    expect(windowOptions({ preload: 'p', info, devTools: true }).webPreferences.devTools).toBe(true);
  });
});

describe('pageUrl', () => {
  const DIR = process.platform === 'win32' ? String.raw`C:\Users\José Müller\app\static` : '/home/josé müller/app/static';

  it('is a file URL of the starting page with the heading and detail as text in the query', () => {
    const url = new URL(pageUrl(DIR, { kind: 'status', heading: 'Starting AIM…', detail: 'A & B <b>' }));
    expect(url.protocol).toBe('file:');
    expect(decodeURIComponent(url.pathname)).toMatch(/\/static\/starting\.html$/);
    expect(url.searchParams.get('heading')).toBe('Starting AIM…');
    expect(url.searchParams.get('detail')).toBe('A & B <b>');
  });

  it('is the failed page with the reason and the log lines as one text, line breaks and markup kept as characters', () => {
    const log = ['line one', '<script>alert(1)</script>', 'tab\there', 'ümlaut'];
    const url = new URL(pageUrl(DIR, { kind: 'failed', heading: 'AIM could not start', reason: 'AIM is already running on this config folder.', log }));
    expect(decodeURIComponent(url.pathname)).toMatch(/\/static\/failed\.html$/);
    expect(url.searchParams.get('reason')).toBe('AIM is already running on this config folder.');
    expect(url.searchParams.get('log')).toBe(log.join('\n'));
    expect(url.searchParams.get('heading')).toBe('AIM could not start');
  });

  it('keeps the end of a log that is too long for a page', () => {
    const log = Array.from({ length: 3000 }, (_, index) => `entry ${index} ${'x'.repeat(40)}`);
    const url = new URL(pageUrl(DIR, { kind: 'failed', heading: 'h', reason: 'r', log }));
    const text = url.searchParams.get('log') ?? '';
    expect(text.length).toBeLessThanOrEqual(20_000);
    expect(text.endsWith('entry 2999 ' + 'x'.repeat(40))).toBe(true);
  });
});

/** A window with a fake session and contents. */
function fakeWindow() {
  const session = fakeSession();
  const nav = fakeContents();
  const loaded: string[] = [];
  const events = new Map<string, (event: { preventDefault: () => void }) => void>();
  const state = { minimized: false, calls: [] as string[] };
  let loadResult: Promise<void> = Promise.resolve();
  const win: WindowLike = {
    webContents: {
      id: 7,
      session: session.session,
      loadURL: (url: string) => {
        loaded.push(url);
        return loadResult;
      },
      ...nav.contents,
    },
    on: (event: string, listener: (event: { preventDefault: () => void }) => void) => {
      events.set(event, listener);
    },
    isMinimized: () => state.minimized,
    restore: () => state.calls.push('restore'),
    show: () => state.calls.push('show'),
    focus: () => state.calls.push('focus'),
  };
  return {
    win,
    session,
    nav,
    loaded,
    state,
    failLoads: () => {
      loadResult = Promise.reject(new Error('ERR_ABORTED'));
    },
    fire: (event: string): boolean => {
      const preventDefault = vi.fn();
      events.get(event)?.({ preventDefault });
      return preventDefault.mock.calls.length > 0;
    },
  };
}

function shellWindow(handlers: Partial<WindowHandlers> = {}) {
  const fake = fakeWindow();
  const registered = new Map<string, (event: InvokeEventLike, ...args: unknown[]) => unknown>();
  const openExternal = vi.fn();
  let stored = { ...DEFAULT_SETTINGS };
  const full: WindowHandlers = { mayClose: () => true, sessionEnding: () => undefined, ...handlers };
  const shell = createShellWindow({
    win: fake.win,
    staticDir: process.platform === 'win32' ? String.raw`C:\app\static` : '/app/static',
    openExternal,
    ipc: { handle: (channel, listener) => registered.set(channel, listener), removeHandler: (channel) => registered.delete(channel) },
    settings: { read: async () => ({ ...stored }), write: async (next) => void (stored = next) },
    handlers: full,
  });
  return { ...fake, shell, registered, openExternal };
}

describe('createShellWindow', () => {
  it('shows the starting and stopping pages by loading the shell\'s own file with the heading in the query', () => {
    const w = shellWindow();
    w.shell.showStatus('Starting AIM…', 'Wait');
    w.shell.showStatus('Stopping AIM…', 'Wait');
    expect(w.loaded).toHaveLength(2);
    expect(new URL(w.loaded[0] ?? '').searchParams.get('heading')).toBe('Starting AIM…');
    expect(new URL(w.loaded[1] ?? '').searchParams.get('heading')).toBe('Stopping AIM…');
  });

  it('shows the failure by loading the failed page with the reason and the log', () => {
    const w = shellWindow();
    w.shell.showFailure({ heading: 'AIM could not start', reason: 'because', log: ['a', 'b'] });
    const url = new URL(w.loaded[0] ?? '');
    expect(url.pathname).toMatch(/failed\.html$/);
    expect(url.searchParams.get('reason')).toBe('because');
    expect(url.searchParams.get('log')).toBe('a\nb');
  });

  it('secures the window for its origin and secret: the header, the guards, the permissions and the handlers', () => {
    const w = shellWindow();
    w.shell.secure(ORIGIN, SECRET);
    expect(w.session.send(`${ORIGIN}/`)[SECRET_HEADER]).toBe(SECRET);
    expect(w.session.send('https://example.com/')[SECRET_HEADER]).toBeUndefined();
    expect(w.nav.fire('will-navigate', 'https://example.com/')).toBe(true);
    expect(w.openExternal).toHaveBeenCalledWith('https://example.com/');
    expect(w.session.request('media')).toBe(false);
    expect([...w.registered.keys()].sort()).toEqual([CHANNELS.getSettings, CHANNELS.setSettings]);
  });

  it('answers the bridge\'s calls only for the window\'s own contents, by id, from its top frame on the origin', async () => {
    const w = shellWindow();
    w.shell.secure(ORIGIN, SECRET);
    const call = (event: InvokeEventLike) => w.registered.get(CHANNELS.getSettings)?.(event);
    await expect(call({ sender: { id: 7 }, senderFrame: { url: `${ORIGIN}/`, parent: null } })).resolves.toEqual(DEFAULT_SETTINGS);
    await expect(call({ sender: { id: 8 }, senderFrame: { url: `${ORIGIN}/`, parent: null } })).rejects.toThrow();
    await expect(call({ sender: { id: 7 }, senderFrame: { url: 'file:///C:/app/static/failed.html', parent: null } })).rejects.toThrow();
    await expect(call({ sender: null, senderFrame: { url: `${ORIGIN}/`, parent: null } })).rejects.toThrow();
    await expect(call({ sender: 7, senderFrame: { url: `${ORIGIN}/`, parent: null } })).rejects.toThrow();
  });

  it('loads the app at the origin\'s root once it is secured', () => {
    const w = shellWindow();
    w.shell.secure(ORIGIN, SECRET);
    w.shell.loadApp(ORIGIN);
    expect(w.loaded).toEqual([`${ORIGIN}/`]);
  });

  it('prevents a close that the shell does not allow, and lets one it allows go', () => {
    const refusing = shellWindow({ mayClose: () => false });
    expect(refusing.fire('close')).toBe(true);
    const allowing = shellWindow({ mayClose: () => true });
    expect(allowing.fire('close')).toBe(false);
  });

  it('tells the shell when the system is ending the session, on both of Windows\' events, and does not hold the shut-down back', () => {
    const sessionEnding = vi.fn();
    const w = shellWindow({ sessionEnding });
    expect(w.fire('query-session-end')).toBe(false);
    expect(w.fire('session-end')).toBe(false);
    expect(sessionEnding).toHaveBeenCalledTimes(2);
  });

  it('shows the window again: restores it when it is minimised, then shows and focuses it', () => {
    const w = shellWindow();
    w.shell.reveal();
    expect(w.state.calls).toEqual(['show', 'focus']);
    w.state.calls.length = 0;
    w.state.minimized = true;
    w.shell.reveal();
    expect(w.state.calls).toEqual(['restore', 'show', 'focus']);
  });

  it('does not fail when a load is cut by the next one (a rejected load is not an error of the shell)', async () => {
    const w = shellWindow();
    w.failLoads();
    w.shell.showStatus('Starting AIM…', '');
    w.shell.loadApp(ORIGIN);
    await new Promise((resolve) => setImmediate(resolve));
    expect(w.loaded).toHaveLength(2);
  });
});
