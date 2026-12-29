import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CHANNELS, INFO_ARGUMENT, SETTINGS_CHANGED, STOPPING_CHANNELS, STOPPING_VIEW, UPDATE_CHANGED, parseInfo } from './bridge.ts';
import type { AimDesktopInfo } from './bridge.ts';
import type { ContextParams, MenuContents, MenuItem, PopupContext } from './context-menu.ts';
import type { StoppingView } from './finishing.ts';
import { NO_UPDATES } from './ipc.ts';
import type { InvokeEventLike } from './ipc.ts';
import { NO_PAGE_CALLS } from './page-calls.ts';
import type { PageCalls } from './page-calls.ts';
import type { PickerDialog } from './pickers.ts';
import type { QuestionDialog } from './quit-question.ts';
import { DEFAULT_SETTINGS } from './settings.ts';
import type { UpdateState } from './updates.ts';
import type { WindowHandlers } from './shell.ts';
import { MENU_BACK, MENU_COPY, MENU_COPY_LINK, MENU_FORWARD, MENU_OPEN_IN_BROWSER, MENU_RELOAD } from './texts.ts';
import { NO_OTHER_DEVICES } from './network.ts';
import { NO_STOPPING_CALLS } from './stopping-ipc.ts';
import type { OtherDevicesAccess } from './network.ts';
import { ALLOWED_PERMISSIONS, CLEARED_STORAGES, EXTERNAL_OPEN_LIMIT, EXTERNAL_OPEN_WINDOW_MS, SECRET_HEADER, attachSecret, createDistrust, createShellWindow, declineClientCertificate, guardDownloads, guardNavigation, pageUrl, refusePermissions, refuseAfterDistrust, windowOptions } from './window.ts';
import type { ContentsLike, DownloadItemLike, DownloadPlace, NavigationDetails, SessionLike, WindowLike } from './window.ts';

const ORIGIN = 'http://127.0.0.1:8000';
const SECRET = 'ab'.repeat(32);

type BeforeSend = Parameters<SessionLike['webRequest']['onBeforeSendHeaders']>[0];
type Received = Parameters<SessionLike['webRequest']['onHeadersReceived']>[0];
type BeforeRequest = Parameters<SessionLike['webRequest']['onBeforeRequest']>[0];
type Headers = Record<string, string>;

/** A request followed through its redirects: the headers each hop left with, and where a response was cancelled. */
interface Followed {
  sent: Headers[];
  cancelledAt: number | undefined;
}

/**
 * A session that remembers what was registered and behaves as Electron does: its listeners see EVERY request (they were registered with no
 * filter), and a redirected request arrives at the next hop with the headers the last hop left with (Chromium carries a custom header
 * across a redirect; only the listener can take it off).
 */
function fakeSession() {
  let beforeSend: BeforeSend | undefined;
  let received: Received | undefined;
  let beforeRequest: BeforeRequest | undefined;
  let permissionRequest: Parameters<SessionLike['setPermissionRequestHandler']>[0] | undefined;
  let permissionCheck: Parameters<SessionLike['setPermissionCheckHandler']>[0] | undefined;
  let device: Parameters<SessionLike['setDevicePermissionHandler']>[0] | undefined;
  let willDownload: ((event: unknown, item: DownloadItemLike) => void) | undefined;
  const cleared: string[] = [];
  const codeCacheOptions: unknown[] = [];
  let clearFails: string | undefined;
  const clearing = async (what: string): Promise<void> => {
    cleared.push(what);
    if (clearFails === what) throw new Error(`could not clear ${what}`);
  };
  const session: SessionLike = {
    clearStorageData: (options) => clearing(`storage:${options.storages.join('+')}`),
    clearCache: () => clearing('cache'),
    clearCodeCaches: (options) => {
      codeCacheOptions.push(options);
      return clearing('code');
    },
    webRequest: {
      onBeforeSendHeaders: (listener) => {
        beforeSend = listener;
      },
      onHeadersReceived: (listener) => {
        received = listener;
      },
      onBeforeRequest: (listener) => {
        beforeRequest = listener;
      },
    },
    setPermissionRequestHandler: (handler) => (permissionRequest = handler),
    setPermissionCheckHandler: (handler) => (permissionCheck = handler),
    setDevicePermissionHandler: (handler) => (device = handler),
    on: (_event, listener) => {
      willDownload = listener;
    },
  };
  /** Follows `urls` as a chain of redirects (each answers 302 to the next), the first with `headers`. */
  const follow = (urls: string[], options: { headers?: Headers; resourceType?: string; status?: number } = {}): Followed => {
    const sent: Headers[] = [];
    let carried: Headers = { ...options.headers };
    for (const [index, url] of urls.entries()) {
      beforeSend?.({ url, requestHeaders: carried }, (response) => (carried = response.requestHeaders));
      sent.push(carried);
      const next = urls[index + 1];
      if (next === undefined) break;
      let cancelled = false;
      received?.({ url, statusCode: options.status ?? 302, resourceType: options.resourceType ?? 'xhr', responseHeaders: { Location: [next] } }, (response) => (cancelled = response.cancel === true));
      if (cancelled) return { sent, cancelledAt: index };
    }
    return { sent, cancelledAt: undefined };
  };
  return {
    session,
    cleared,
    codeCacheOptions,
    failClearing: (what: string) => {
      clearFails = what;
    },
    follow,
    registered: () => ({ beforeSend: beforeSend !== undefined, received: received !== undefined }),
    registeredBeforeRequest: () => beforeRequest !== undefined,
    /** Whether the listener cancels a request about to be made to `url`. */
    cancelled: (url: string): boolean => {
      let cancel = false;
      beforeRequest?.({ url }, (response) => (cancel = response.cancel === true));
      return cancel;
    },
    send: (url: string, requestHeaders: Headers = {}): Headers => follow([url], { headers: requestHeaders }).sent[0] ?? {},
    /** What the response listener answers for one response. */
    answer: (details: Parameters<Received>[0]): { cancel?: boolean } => {
      let result: { cancel?: boolean } = {};
      received?.(details, (response) => (result = response));
      return result;
    },
    request: (permission: string) => {
      let granted: boolean | undefined;
      permissionRequest?.({}, permission, (value) => (granted = value));
      return granted;
    },
    check: (permission: string) => permissionCheck?.({}, permission),
    device: () => device?.(),
    registeredDownload: () => willDownload !== undefined,
    /** A download of `url` named `filename` starts: what the shell did with it, as the calls it made on the item. */
    download: (url: string, filename = 'aim-settings-2026-12-29.json'): string[] => {
      const calls: string[] = [];
      const item: DownloadItemLike = {
        getURL: () => url,
        getFilename: () => filename,
        setSavePath: (to) => calls.push(`savePath ${to}`),
        setSaveDialogOptions: (options) => calls.push(`dialog ${JSON.stringify(options)}`),
        cancel: () => calls.push('cancel'),
      };
      willDownload?.({}, item);
      return calls;
    },
  };
}

describe('attachSecret (the header on every request to the window\'s own origin, and on nothing else)', () => {
  const sent = () => {
    const fake = fakeSession();
    attachSecret(fake.session, ORIGIN, SECRET);
    return fake;
  };

  it('uses the header x-aim-desktop, and listens to every request of the session (a filtered listener is never called for the hop that matters)', () => {
    expect(SECRET_HEADER).toBe('x-aim-desktop');
    expect(sent().registered()).toEqual({ beforeSend: true, received: true });
  });

  it.each([
    ['a page load', `${ORIGIN}/`],
    ['a page of the app', `${ORIGIN}/jobs/12?tab=files`],
    ['the framework\'s data request', `${ORIGIN}/_next/data/build/jobs.json`],
    ['a script of the framework', `${ORIGIN}/_next/static/chunks/main.js`],
    ['the event stream', `${ORIGIN}/api/events`],
    ['a download', `${ORIGIN}/api/jobs/12/files/3/download`],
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

  it('takes it OFF a request to another origin that arrives with it, in any case of the name (a redirect carries it)', () => {
    for (const name of ['x-aim-desktop', 'X-AIM-Desktop', 'X-Aim-Desktop']) {
      expect(sent().send('https://example.com/', { Accept: '*/*', [name]: SECRET })).toEqual({ Accept: '*/*' });
    }
  });

  it('a redirect to the origin\'s own page keeps exactly one copy on every hop', () => {
    const { sent: hops, cancelledAt } = sent().follow([`${ORIGIN}/a`, `${ORIGIN}/login?next=%2Fa`]);
    expect(cancelledAt).toBeUndefined();
    expect(hops.map((headers) => headers[SECRET_HEADER])).toEqual([SECRET, SECRET]);
    expect(Object.keys(hops[1] ?? {}).filter((name) => name.toLowerCase() === SECRET_HEADER)).toEqual([SECRET_HEADER]);
  });

  it('a navigation redirected off the origin leaves WITHOUT the header (the hop that Chromium would have carried it to)', () => {
    const { sent: hops, cancelledAt } = sent().follow([`${ORIGIN}/api/out`, 'https://example.com/landing'], { resourceType: 'mainFrame' });
    expect(cancelledAt).toBeUndefined();
    expect(hops[0]?.[SECRET_HEADER]).toBe(SECRET);
    expect(hops[1]?.[SECRET_HEADER]).toBeUndefined();
    expect(hops[1]).toEqual({});
  });

  it.each(['xhr', 'script', 'image', 'stylesheet', 'font', 'media', 'subFrame', 'ping', 'other', 'webSocket'])('cancels a %s request that the origin redirects outside it, so it never leaves', (resourceType) => {
    const { sent: hops, cancelledAt } = sent().follow([`${ORIGIN}/api/events`, 'https://example.com/steal'], { resourceType });
    expect(cancelledAt).toBe(0);
    expect(hops).toHaveLength(1);
  });

  it('cancels it for every redirect status, with the Location in any case and relative to the page', () => {
    const fake = sent();
    for (const statusCode of [301, 302, 303, 307, 308]) {
      expect(fake.answer({ url: `${ORIGIN}/a`, statusCode, resourceType: 'xhr', responseHeaders: { location: ['//example.com/x'] } }), String(statusCode)).toEqual({ cancel: true });
    }
    expect(fake.answer({ url: `${ORIGIN}/a`, statusCode: 302, resourceType: 'xhr', responseHeaders: { LOCATION: ['https://example.com/'] } })).toEqual({ cancel: true });
  });

  it('cancels one whose Location cannot be read, and lets pass what stays inside, what is no redirect and what is not the origin\'s', () => {
    const fake = sent();
    expect(fake.answer({ url: `${ORIGIN}/a`, statusCode: 302, resourceType: 'xhr', responseHeaders: { Location: ['http://'] } })).toEqual({ cancel: true });
    expect(fake.answer({ url: `${ORIGIN}/a`, statusCode: 302, resourceType: 'xhr', responseHeaders: { Location: ['/login'] } })).toEqual({});
    expect(fake.answer({ url: `${ORIGIN}/a`, statusCode: 302, resourceType: 'xhr', responseHeaders: { Location: [`${ORIGIN}/b`] } })).toEqual({});
    expect(fake.answer({ url: `${ORIGIN}/a`, statusCode: 200, resourceType: 'xhr', responseHeaders: { Location: ['https://example.com/'] } })).toEqual({});
    expect(fake.answer({ url: `${ORIGIN}/a`, statusCode: 302, resourceType: 'xhr' })).toEqual({});
    expect(fake.answer({ url: 'https://example.com/a', statusCode: 302, resourceType: 'xhr', responseHeaders: { Location: ['https://example.org/'] } })).toEqual({});
  });

  it('leaves a top-level navigation\'s redirect to the navigation guard (it is refused there, with nothing opened)', () => {
    expect(sent().answer({ url: `${ORIGIN}/a`, statusCode: 302, resourceType: 'mainFrame', responseHeaders: { Location: ['https://example.com/'] } })).toEqual({});
  });

  it('keeps the other headers, and replaces one the page set under this name in any case', () => {
    const headers = sent().send(`${ORIGIN}/api/events`, { Accept: 'text/event-stream', 'X-AIM-Desktop': 'guess', Cookie: 'a=b' });
    expect(headers).toEqual({ Accept: 'text/event-stream', Cookie: 'a=b', [SECRET_HEADER]: SECRET });
  });

  it('does not change the headers it was given', () => {
    const given = { Accept: '*/*', 'X-AIM-Desktop': 'guess' };
    sent().send(`${ORIGIN}/`, given);
    expect(given).toEqual({ Accept: '*/*', 'X-AIM-Desktop': 'guess' });
  });

  it('is exact for another port: the origin is the one it was made for', () => {
    const fake = fakeSession();
    attachSecret(fake.session, 'http://127.0.0.1:8002', SECRET);
    expect(fake.send('http://127.0.0.1:8002/')[SECRET_HEADER]).toBe(SECRET);
    expect(fake.send(`${ORIGIN}/`)[SECRET_HEADER]).toBeUndefined();
  });
});

describe('guardDownloads (a download from the app\'s own address is saved where the person chooses, any other is refused)', () => {
  const FOLDER = path.join(path.sep, 'people', 'Downloads');
  const dialog: DownloadPlace = { kind: 'dialog', folder: FOLDER };
  const guarded = (place: DownloadPlace = dialog, trust?: Parameters<typeof guardDownloads>[3]) => {
    const fake = fakeSession();
    guardDownloads(fake.session, ORIGIN, place, trust);
    return fake;
  };

  it('listens for the session\'s will-download', () => {
    expect(guarded().registeredDownload()).toBe(true);
  });

  it('opens the system\'s Save dialog on the file\'s own name in the Downloads folder for a download from the app\'s own address', () => {
    const calls = guarded().download(`${ORIGIN}/api/export.json`, 'aim-settings-2026-12-29.json');
    expect(calls).toEqual([`dialog ${JSON.stringify({ defaultPath: path.join(FOLDER, 'aim-settings-2026-12-29.json'), properties: ['showOverwriteConfirmation'] })}`]);
  });

  it('does the same for a blob: address made by the app\'s own page (what the Settings page\'s link makes)', () => {
    const calls = guarded().download(`blob:${ORIGIN}/0b6c1f1e-3a52-4c0e-9d1c-5a2f4a7d9a10`);
    expect(calls).toEqual([`dialog ${JSON.stringify({ defaultPath: path.join(FOLDER, 'aim-settings-2026-12-29.json'), properties: ['showOverwriteConfirmation'] })}`]);
  });

  it.each([
    ['another site', 'https://example.com/aim-settings.json'],
    ['another port on this machine', 'http://127.0.0.1:8001/aim-settings.json'],
    ['the name localhost', 'http://localhost:8000/aim-settings.json'],
    ['a blob: address of another site', 'blob:https://example.com/0b6c1f1e'],
    ['a blob: address with no origin', 'blob:null/0b6c1f1e'],
    ['a data: address', 'data:application/json;base64,e30='],
    ['a file: address', 'file:///C:/Users/x/secret.json'],
    ['an address that is not one', 'not a url'],
  ])('cancels a download from %s, and opens no dialog and saves nothing', (_name, url) => {
    expect(guarded().download(url)).toEqual(['cancel']);
  });

  it('cancels every download once the web is no longer trusted, even from the app\'s own address', () => {
    const trust = createDistrust();
    const fake = guarded(dialog, trust);
    expect(fake.download(`${ORIGIN}/a.json`)).toHaveLength(1);
    trust.distrust();
    expect(fake.download(`${ORIGIN}/a.json`)).toEqual(['cancel']);
  });

  it('saves into the folder it is given with no dialog when the place is a folder (the app smoke test)', () => {
    const work = path.join(path.sep, 'work', 'smoke');
    expect(guarded({ kind: 'folder', folder: work }).download(`blob:${ORIGIN}/x`)).toEqual([`savePath ${path.join(work, 'aim-settings-2026-12-29.json')}`]);
  });

  it.each([
    ['a name that climbs out of the folder', '..\\..\\evil.json', 'evil.json'],
    ['a name with a path in it', '/etc/cron.d/evil', 'evil'],
    ['a name that is a dot', '..', 'download'],
    ['an empty name', '', 'download'],
    ['a name with a colon (a stream of a Windows file)', 'aim-settings.json:stream', 'aim-settings.json-stream'],
    ['a name with each character a Windows file name cannot hold', 'a<b>c:d"e|f?g*h.json', 'a-b-c-d-e-f-g-h.json'],
    ['a name with control characters', 'a\u0000b\u001fc\u007fd.json', 'a-b-c-d.json'],
  ])('keeps %s inside the folder it is given', (_name, filename, saved) => {
    const work = path.join(path.sep, 'work', 'smoke');
    expect(guarded({ kind: 'folder', folder: work }).download(`${ORIGIN}/x`, filename)).toEqual([`savePath ${path.join(work, saved)}`]);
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
  /** The same listeners as `on` was given them, for the events whose arguments are not a navigation's. */
  const raw = new Map<string, (...args: unknown[]) => void>();
  let openHandler: ((details: { url: string }) => { action: 'deny' }) | undefined;
  const contents: ContentsLike & Pick<MenuContents, 'on'> = {
    on: (event: string, listener: (...args: never[]) => void) => {
      listeners.set(event, listener as Listener);
      raw.set(event, listener as (...args: unknown[]) => void);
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
  return { contents, fire, open: (url: string) => openHandler?.({ url }), listeners, emit: (event: string, ...args: unknown[]) => raw.get(event)?.(...args) };
}

describe('guardNavigation (the window stays inside its own origin)', () => {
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

  it('opens a link to another site in the system\'s browser from will-frame-navigate of the main frame, once, and never inside (http and https)', () => {
    const g = guarded();
    expect(g.fire('will-frame-navigate', 'https://example.com/docs', { isMainFrame: true })).toBe(true);
    expect(g.openExternal).toHaveBeenCalledTimes(1);
    expect(g.openExternal).toHaveBeenCalledWith('https://example.com/docs');
  });

  it('opens nothing for a frame inside the page that goes to another site, even a top-level one is the main frame\'s and a sub-frame\'s own is refused', () => {
    const g = guarded();
    expect(g.fire('will-frame-navigate', 'https://example.com/ad', { isMainFrame: false })).toBe(true);
    expect(g.openExternal).not.toHaveBeenCalled();
  });

  it('a will-navigate that follows the same navigation prevents it and adds no second open (Electron 45 fires will-frame-navigate first, and a prevented one stops there)', () => {
    const g = guarded();
    g.fire('will-frame-navigate', 'https://example.com/docs', { isMainFrame: true });
    expect(g.fire('will-navigate', 'https://example.com/docs')).toBe(true);
    expect(g.openExternal).toHaveBeenCalledTimes(1);
  });

  it('shares the three-a-minute budget between the main frame\'s links and window.open', () => {
    const g = guarded();
    g.open('https://example.com/1');
    g.fire('will-frame-navigate', 'https://example.com/2', { isMainFrame: true });
    g.open('https://example.com/3');
    g.fire('will-frame-navigate', 'https://example.com/4', { isMainFrame: true });
    expect(g.openExternal.mock.calls).toEqual([['https://example.com/1'], ['https://example.com/2'], ['https://example.com/3']]);
  });

  it('treats localhost, another port and https on the origin\'s host as another site', () => {
    for (const url of ['http://localhost:8000/', 'http://127.0.0.1:8001/', 'https://127.0.0.1:8000/']) {
      const g = guarded();
      expect(g.fire('will-frame-navigate', url, { isMainFrame: true }), url).toBe(true);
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
    expect(g.fire('will-frame-navigate', url, { isMainFrame: true })).toBe(true);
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

  it('lets a main-frame navigation inside the origin go on from will-frame-navigate, and refuses a file: one without opening it', () => {
    const g = guarded();
    expect(g.fire('will-frame-navigate', 'file:///C:/x', { isMainFrame: true })).toBe(true);
    expect(g.fire('will-frame-navigate', `${ORIGIN}/jobs`, { isMainFrame: true })).toBe(false);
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

  it('opens at most 3 links a minute in the system\'s browser, so a page cannot open them without end', () => {
    expect([EXTERNAL_OPEN_LIMIT, EXTERNAL_OPEN_WINDOW_MS]).toEqual([3, 60_000]);
    let time = 1_000_000;
    const g = guarded(() => time);
    for (const n of [1, 2, 3, 4, 5]) {
      g.open(`https://example.com/${n}`);
      time += 1000;
    }
    g.fire('will-frame-navigate', 'https://example.com/6', { isMainFrame: true });
    expect(g.openExternal.mock.calls).toEqual([['https://example.com/1'], ['https://example.com/2'], ['https://example.com/3']]);
    // The first one leaves the minute, a place is free again.
    time = 1_000_000 + EXTERNAL_OPEN_WINDOW_MS;
    g.open('https://example.com/7');
    expect(g.openExternal.mock.calls.at(-1)).toEqual(['https://example.com/7']);
    expect(g.openExternal).toHaveBeenCalledTimes(4);
    g.open('https://example.com/8');
    expect(g.openExternal).toHaveBeenCalledTimes(4);
  });

  it('opens the normalised address, as the URL parser reads it', () => {
    const g = guarded();
    g.open('HTTPS://EXAMPLE.com:443/a b');
    expect(g.openExternal).toHaveBeenCalledWith('https://example.com/a%20b');
  });
});

describe('windowOptions', () => {
  const info: AimDesktopInfo = { version: '1.19.0', platform: 'win32', importFolderNote: null, sandboxOff: false, menuEntry: 'unavailable', installKind: 'installer' };
  const options = windowOptions({ preload: 'C:\\app\\dist\\preload.cjs', info, devTools: false });

  it('has context isolation and the sandbox on and no Node in the page', () => {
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
      spellcheck: false,
      preload: 'C:\\app\\dist\\preload.cjs',
    });
  });

  it('keeps the page awake while the window is hidden: timers and the event stream are not throttled', () => {
    // A hidden window's page must still receive AIM's events and run its handlers on time, for hours: that is what the notifications, the unread
    // icon and "open when a card is plugged in" rest on. Electron's default (true) slows a hidden page's timers; the page's reconnect and its
    // stream watchdog are timers.
    expect(options.webPreferences.backgroundThrottling).toBe(false);
    expect(windowOptions({ preload: 'p', info, devTools: false, show: false }).webPreferences.backgroundThrottling).toBe(false);
  });

  it('is shown at once, titled AIM, so the starting page is seen', () => {
    expect(options.show).toBe(true);
    expect(options.title).toBe('AIM');
  });

  it('is made without being shown for a hidden start, and that changes no other option', () => {
    const { preload } = options.webPreferences;
    const hidden = windowOptions({ preload, info, devTools: false, show: false });
    expect(hidden.show).toBe(false);
    expect({ ...hidden, show: true }).toEqual(options);
    expect(windowOptions({ preload, info, devTools: false, show: true })).toEqual(options);
  });

  it('hands the preload the information in its command line, and nothing secret', () => {
    const argument = options.webPreferences.additionalArguments?.[0] ?? '';
    expect(argument.startsWith(INFO_ARGUMENT)).toBe(true);
    expect(parseInfo(options.webPreferences.additionalArguments ?? [])).toEqual(info);
    expect(JSON.stringify(options)).not.toMatch(/secret/i);
  });

  it('gives the window a session of its own, kept between runs: the secret and the permissions are on no other session', () => {
    expect(options.webPreferences.partition).toBe('persist:aim');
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
  const events = new Map<string, (event: { preventDefault: () => void; reasons?: string[] }) => void>();
  const state = { minimized: false, destroyed: false, visible: true, focused: true, calls: [] as string[] };
  /** What the shell sent the page over a channel, as `webContents.send` would: the channel and what went with it. */
  const sent: Array<{ channel: string; args: unknown[] }> = [];
  /** The address of the page now: the last one loaded (a load that was refused would not change it, but the fake loads at once). */
  let current = 'about:blank';
  let loadResult: Promise<void> = Promise.resolve();
  /** The page's history as Chromium keeps it: a load of an address adds an entry after the current one (and drops the ones that were ahead). */
  const history = { entries: [] as string[], at: -1 };
  /** What the right-click menu did to the page: edit commands, the reload and the moves in its history. */
  const menuCalls: string[] = [];
  const win: WindowLike = {
    webContents: {
      id: 7,
      session: session.session,
      loadURL: (url: string) => {
        loaded.push(url);
        current = url;
        history.entries.splice(history.at + 1);
        history.entries.push(url);
        history.at = history.entries.length - 1;
        return loadResult;
      },
      getURL: () => current,
      reload: () => menuCalls.push('reload'),
      undo: () => menuCalls.push('undo'),
      cut: () => menuCalls.push('cut'),
      copy: () => menuCalls.push('copy'),
      paste: () => menuCalls.push('paste'),
      selectAll: () => menuCalls.push('selectAll'),
      navigationHistory: {
        getActiveIndex: () => history.at,
        length: () => history.entries.length,
        getEntryAtIndex: (index: number) => ({ url: history.entries[index] ?? '' }),
        goBack: () => menuCalls.push('goBack'),
        goForward: () => menuCalls.push('goForward'),
      },
      send: (channel: string, ...args: unknown[]) => {
        sent.push({ channel, args });
      },
      ...nav.contents,
    },
    on: (event: string, listener: (event: { preventDefault: () => void; reasons?: string[] }) => void) => {
      events.set(event, listener);
    },
    isDestroyed: () => state.destroyed,
    isMinimized: () => state.minimized,
    isVisible: () => state.visible,
    isFocused: () => state.focused,
    restore: () => state.calls.push('restore'),
    show: () => state.calls.push('show'),
    hide: () => state.calls.push('hide'),
    focus: () => state.calls.push('focus'),
  };
  return {
    win,
    session,
    nav,
    loaded,
    sent,
    state,
    menuCalls,
    failLoads: () => {
      loadResult = Promise.reject(new Error('ERR_ABORTED'));
    },
    fire: (event: string, reasons?: string[]): boolean => {
      const preventDefault = vi.fn();
      events.get(event)?.({ preventDefault, reasons });
      return preventDefault.mock.calls.length > 0;
    },
  };
}

function shellWindow(handlers: Partial<WindowHandlers> = {}, now?: () => number) {
  const fake = fakeWindow();
  const showOpenDialog = vi.fn<PickerDialog['showOpenDialog']>(async () => ({ canceled: false, filePaths: [String.raw`D:\Photos`] }));
  const registered = new Map<string, (event: InvokeEventLike, ...args: unknown[]) => unknown>();
  const showMessageBox = vi.fn<QuestionDialog['showMessageBox']>(async () => ({ response: 0 }));
  const openExternal = vi.fn();
  const popped: MenuItem[][] = [];
  const poppedWith: PopupContext[] = [];
  const clipboard: string[] = [];
  let stored = { ...DEFAULT_SETTINGS, revision: 1 };
  const full: WindowHandlers = { mayClose: () => true, holdSessionEnd: () => false, sessionEnded: () => undefined, pageLost: () => undefined, pageNavigated: () => undefined, page: NO_PAGE_CALLS, otherDevices: NO_OTHER_DEVICES, logFolder: () => Promise.resolve(), updates: NO_UPDATES, stopping: NO_STOPPING_CALLS, ...handlers };
  const shell = createShellWindow({
    win: fake.win,
    staticDir: process.platform === 'win32' ? String.raw`C:\app\static` : '/app/static',
    openExternal,
    now,
    popupMenu: (template, options) => {
      popped.push(template);
      poppedWith.push(options);
    },
    writeText: (text) => clipboard.push(text),
    ipc: { handle: (channel, listener) => registered.set(channel, listener), removeHandler: (channel) => registered.delete(channel) },
    settings: { read: async () => ({ ...stored }), update: async (patch) => (stored = { ...stored, ...patch }) },
    dialog: { showOpenDialog },
    questionDialog: { showMessageBox },
    platform: 'win32',
    downloads: { kind: 'dialog', folder: path.join(path.sep, 'people', 'Downloads') },
    handlers: full,
  });
  return { ...fake, shell, registered, openExternal, showOpenDialog, showMessageBox, popped, poppedWith, clipboard };
}

describe('a new document in the window', () => {
  const navigate = (w: ReturnType<typeof shellWindow>, url: string): void => {
    w.nav.emit('did-navigate', {}, url, 200, 'OK');
  };

  it('tells the shell when the main frame has finished a navigation to a new document, once for each', () => {
    const pageNavigated = vi.fn();
    const w = shellWindow({ pageNavigated });
    navigate(w, `${ORIGIN}/jobs/4`);
    navigate(w, `${ORIGIN}/no-such-page`);
    expect(pageNavigated).toHaveBeenCalledTimes(2);
  });

  it('says nothing for a move inside the same document (the page changing its address with its history)', () => {
    const pageNavigated = vi.fn();
    const w = shellWindow({ pageNavigated });
    w.nav.emit('did-navigate-in-page', {}, `${ORIGIN}/jobs/4`, true);
    expect(pageNavigated).not.toHaveBeenCalled();
  });

  it('a handler that throws does not throw out of the event', () => {
    const w = shellWindow({
      pageNavigated: () => {
        throw new Error('boom');
      },
    });
    expect(() => navigate(w, `${ORIGIN}/`)).not.toThrow();
  });
});

describe('a page that dies or does not load', () => {
  const ERR_ABORTED = -3;
  const ERR_CONNECTION_REFUSED = -102;
  const failLoad = (w: ReturnType<typeof shellWindow>, url: string, code = ERR_CONNECTION_REFUSED, mainFrame = true): void => {
    w.nav.emit('did-fail-load', {}, code, 'ERR', url, mainFrame);
  };

  it('tells the shell when the renderer is gone, for any reason but a clean exit', () => {
    const pageLost = vi.fn();
    const w = shellWindow({ pageLost });
    for (const reason of ['crashed', 'oom', 'killed', 'abnormal-exit', 'launch-failed', 'integrity-failure']) w.nav.emit('render-process-gone', {}, { reason });
    expect(pageLost).toHaveBeenCalledTimes(6);
    pageLost.mockClear();
    w.nav.emit('render-process-gone', {}, { reason: 'clean-exit' });
    expect(pageLost).not.toHaveBeenCalled();
  });

  it('tells the shell when the main frame of the origin of the app fails to load', () => {
    const pageLost = vi.fn();
    const w = shellWindow({ pageLost });
    w.shell.secure(ORIGIN, SECRET);
    failLoad(w, `${ORIGIN}/jobs/4`);
    expect(pageLost).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a load the next load cut (ERR_ABORTED)', `${ORIGIN}/`, ERR_ABORTED, true],
    ['a frame inside the page', `${ORIGIN}/frame`, ERR_CONNECTION_REFUSED, false],
    ['another origin', 'https://example.com/', ERR_CONNECTION_REFUSED, true],
    ['a page of the shell itself', 'file:///C:/app/static/failed.html', ERR_CONNECTION_REFUSED, true],
    ['an address that is not one', 'not a url', ERR_CONNECTION_REFUSED, true],
  ])('says nothing for %s', (_name, url, code, mainFrame) => {
    const pageLost = vi.fn();
    const w = shellWindow({ pageLost });
    w.shell.secure(ORIGIN, SECRET);
    failLoad(w, url, code, mainFrame);
    expect(pageLost).not.toHaveBeenCalled();
  });

  it('says nothing for a failed load before the window is secured for an origin', () => {
    const pageLost = vi.fn();
    const w = shellWindow({ pageLost });
    failLoad(w, `${ORIGIN}/`);
    expect(pageLost).not.toHaveBeenCalled();
  });

  it('a handler that throws does not throw out of the event', () => {
    const w = shellWindow({
      pageLost: () => {
        throw new Error('boom');
      },
    });
    expect(() => w.nav.emit('render-process-gone', {}, { reason: 'crashed' })).not.toThrow();
  });
});

describe('the right-click menu of the window', () => {
  const NO_FLAGS = { canUndo: false, canCut: false, canCopy: false, canPaste: false, canSelectAll: false };
  /** A window as it is after a start: the Starting page, then the app (the history is `[starting, app]`). */
  const running = (handlers: Partial<WindowHandlers> = {}) => {
    const w = shellWindow(handlers);
    w.shell.showStatus('Starting AIM…', 'wait');
    w.shell.secure(ORIGIN, SECRET);
    w.shell.loadApp(ORIGIN);
    return w;
  };
  const rightClick = (w: ReturnType<typeof shellWindow>, params: Partial<ContextParams> = {}): void => {
    w.nav.emit('context-menu', {}, { linkURL: '', selectionText: '', isEditable: false, formControlType: 'none', editFlags: NO_FLAGS, ...params });
  };
  const shown = (w: ReturnType<typeof shellWindow>): MenuItem[] => w.popped.at(-1) ?? [];
  const labelsOf = (items: MenuItem[]): string[] => items.flatMap((one) => (one.label === undefined ? [] : [one.label]));
  const click = (items: MenuItem[], label: string): void => items.find((one) => one.label === label)?.click?.();

  it('shows Back, Forward and Reload on the app\'s page, and after a start Back is greyed: the history is [the Starting page, the app]', () => {
    const w = running();
    rightClick(w);
    expect(labelsOf(shown(w))).toEqual([MENU_BACK, MENU_FORWARD, MENU_RELOAD]);
    expect(shown(w).find((one) => one.label === MENU_BACK)?.enabled).toBe(false);
    click(shown(w), MENU_BACK);
    expect(w.menuCalls).toEqual([]);
  });

  it('goes Back to the app\'s own earlier page once the page has gone somewhere inside the app', () => {
    const w = running();
    w.shell.loadApp(ORIGIN, '/jobs');
    rightClick(w);
    expect(shown(w).find((one) => one.label === MENU_BACK)?.enabled).toBe(true);
    click(shown(w), MENU_BACK);
    expect(w.menuCalls).toEqual(['goBack']);
  });

  it('reloads the page itself: it loads nothing by the shell, and the shell is told of no loss', () => {
    const pageLost = vi.fn();
    const w = running({ pageLost });
    const loadsBefore = w.loaded.length;
    rightClick(w);
    click(shown(w), MENU_RELOAD);
    expect(w.menuCalls).toEqual(['reload']);
    expect(w.loaded).toHaveLength(loadsBefore);
    expect(pageLost).not.toHaveBeenCalled();
  });

  it('a reload of the menu does not use up the bounded reload of a lost page (the menu\'s own reload is not counted by the shell)', () => {
    const pageLost = vi.fn();
    const w = running({ pageLost });
    rightClick(w);
    for (let n = 0; n < 5; n++) click(shown(w), MENU_RELOAD);
    expect(w.menuCalls).toEqual(['reload', 'reload', 'reload', 'reload', 'reload']);
    expect(pageLost).not.toHaveBeenCalled();
  });

  it('shows nothing on the Starting page, before the window is secured, and nothing on the failed page after', () => {
    const w = shellWindow();
    w.shell.showStatus('Starting AIM…', 'wait');
    rightClick(w);
    expect(w.popped).toEqual([]);
    w.shell.secure(ORIGIN, SECRET);
    w.shell.showFailure({ heading: 'AIM could not start', reason: 'why', log: ['a line'] });
    rightClick(w);
    expect(w.popped).toEqual([]);
  });

  it('copies selected text on the shell\'s own pages (the log of the failed page), through the page\'s copy command', () => {
    const w = shellWindow();
    w.shell.showFailure({ heading: 'AIM could not start', reason: 'why', log: ['a line'] });
    rightClick(w, { selectionText: 'a line', editFlags: { ...NO_FLAGS, canCopy: true } });
    expect(labelsOf(shown(w))).toEqual([MENU_COPY]);
    click(shown(w), MENU_COPY);
    expect(w.menuCalls).toEqual(['copy']);
  });

  it('shows no menu on the app\'s address once the web is no longer trusted, and a menu that was open cannot reload it', () => {
    const w = running();
    rightClick(w);
    const open = shown(w);
    w.shell.distrust();
    click(open, MENU_RELOAD);
    expect(w.menuCalls).toEqual([]);
    w.popped.length = 0;
    rightClick(w);
    expect(w.popped).toEqual([]);
  });

  it('opens a link in the browser through the same budget as a clicked link: three a minute between them', () => {
    let clock = 5_000_000;
    const w = shellWindow({}, () => clock);
    w.shell.secure(ORIGIN, SECRET);
    w.shell.loadApp(ORIGIN);
    w.nav.fire('will-frame-navigate', 'https://example.com/1', { isMainFrame: true });
    rightClick(w, { linkURL: 'https://example.com/2' });
    click(shown(w), MENU_OPEN_IN_BROWSER);
    rightClick(w, { linkURL: 'https://example.com/3' });
    click(shown(w), MENU_OPEN_IN_BROWSER);
    expect(w.openExternal.mock.calls).toEqual([['https://example.com/1'], ['https://example.com/2'], ['https://example.com/3']]);
    // The budget is used up: neither a click nor the menu opens a fourth.
    rightClick(w, { linkURL: 'https://example.com/4' });
    click(shown(w), MENU_OPEN_IN_BROWSER);
    w.nav.fire('will-frame-navigate', 'https://example.com/5', { isMainFrame: true });
    expect(w.openExternal).toHaveBeenCalledTimes(EXTERNAL_OPEN_LIMIT);
    clock += EXTERNAL_OPEN_WINDOW_MS;
    rightClick(w, { linkURL: 'https://example.com/6' });
    click(shown(w), MENU_OPEN_IN_BROWSER);
    expect(w.openExternal).toHaveBeenLastCalledWith('https://example.com/6');
  });

  it('copies a link as plain text through the clipboard it was given, and never opens or offers a file: javascript: or data: address', () => {
    const w = running();
    rightClick(w, { linkURL: 'https://example.com/docs' });
    expect(labelsOf(shown(w))).toEqual([MENU_COPY_LINK, MENU_OPEN_IN_BROWSER]);
    click(shown(w), MENU_COPY_LINK);
    expect(w.clipboard).toEqual(['https://example.com/docs']);
    w.popped.length = 0;
    for (const linkURL of ['file:///C:/Windows/System32/calc.exe', 'javascript:alert(1)', 'data:text/html,x']) rightClick(w, { linkURL });
    expect(w.popped).toEqual([]);
    expect(w.clipboard).toHaveLength(1);
    expect(w.openExternal).not.toHaveBeenCalled();
  });

  it('pops nothing and throws nothing for a right-click whose window is destroyed', () => {
    const w = running();
    w.state.destroyed = true;
    expect(() => rightClick(w)).not.toThrow();
    expect(w.popped).toEqual([]);
  });

  it('hands the frame and the source of the menu to the native popup', () => {
    const w = running();
    const frame = { routingId: 9 } as unknown as NonNullable<ContextParams['frame']>;
    rightClick(w, { frame, menuSourceType: 'keyboard' });
    expect(w.poppedWith).toEqual([{ frame, sourceType: 'keyboard' }]);
  });

  it('adds no permission: a paste in a field is the page\'s edit command, and the window\'s permissions stay as they were', () => {
    const w = running();
    rightClick(w, { isEditable: true, formControlType: 'input-text', editFlags: { ...NO_FLAGS, canPaste: true } });
    click(shown(w), 'Paste');
    expect(w.menuCalls).toEqual(['paste']);
    expect(w.session.request('clipboard-read')).toBe(false);
    expect(w.session.request('clipboard-sanitized-write')).toBe(true);
  });
});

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
    expect(w.nav.fire('will-frame-navigate', 'https://example.com/')).toBe(true);
    expect(w.openExternal).toHaveBeenCalledWith('https://example.com/');
    expect(w.session.request('media')).toBe(false);
    expect([...w.registered.keys()].sort()).toEqual([...Object.values(CHANNELS), ...Object.values(STOPPING_CHANNELS)].sort());
    expect(w.session.registeredBeforeRequest()).toBe(true);
  });

  it('guards the downloads of the window once it is secured: the app\'s own address gets the Save dialog, another address is cancelled, and none before', () => {
    const w = shellWindow();
    expect(w.session.registeredDownload()).toBe(false);
    w.shell.secure(ORIGIN, SECRET);
    expect(w.session.download(`blob:${ORIGIN}/x`)).toEqual([`dialog ${JSON.stringify({ defaultPath: path.join(path.sep, 'people', 'Downloads', 'aim-settings-2026-12-29.json'), properties: ['showOverwriteConfirmation'] })}`]);
    expect(w.session.download('https://example.com/x.json')).toEqual(['cancel']);
    w.shell.distrust();
    expect(w.session.download(`${ORIGIN}/x.json`)).toEqual(['cancel']);
  });

  it('hands the four calls that tell the shell what is going on to the handlers: the shell\'s own, only for the window\'s own page', async () => {
    const page = { notify: vi.fn(), setUnread: vi.fn(), deviceAttached: vi.fn(), setActivity: vi.fn() } satisfies PageCalls;
    const w = shellWindow({ page });
    w.shell.secure(ORIGIN, SECRET);
    const own = { sender: { id: 7 }, senderFrame: { url: `${ORIGIN}/jobs`, parent: null } };
    await w.registered.get(CHANNELS.setUnread)?.(own, 2);
    await w.registered.get(CHANNELS.deviceAttached)?.(own);
    await w.registered.get(CHANNELS.setActivity)?.(own, 'Importing…');
    await w.registered.get(CHANNELS.notify)?.(own, { id: 4, title: 'a', body: '', href: '/jobs/4' });
    await w.registered.get(CHANNELS.setUnread)?.({ ...own, sender: { id: 8 } }, 3);
    await w.registered.get(CHANNELS.deviceAttached)?.({ ...own, senderFrame: { url: 'https://example.com/', parent: null } });
    expect(page.setUnread).toHaveBeenCalledExactlyOnceWith(2);
    expect(page.deviceAttached).toHaveBeenCalledOnce();
    expect(page.setActivity).toHaveBeenCalledExactlyOnceWith('Importing…');
    expect(page.notify).toHaveBeenCalledExactlyOnceWith({ id: 4, title: 'a', body: '', href: '/jobs/4' });
  });

  it('answers the pickers\' calls through the window\'s own dialog, and only for the window\'s own top frame', async () => {
    const w = shellWindow();
    w.shell.secure(ORIGIN, SECRET);
    const own = { sender: { id: 7 }, senderFrame: { url: `${ORIGIN}/settings`, parent: null } };
    await expect(w.registered.get(CHANNELS.pickFolder)?.(own, { defaultPath: String.raw`C:\Users` })).resolves.toBe(String.raw`D:\Photos`);
    expect(w.showOpenDialog).toHaveBeenCalledWith({ properties: ['openDirectory', 'createDirectory'], defaultPath: String.raw`C:\Users` });
    await expect(w.registered.get(CHANNELS.pickFile)?.({ ...own, sender: { id: 8 } }, { kind: 'lut' })).rejects.toThrow();
    await expect(w.registered.get(CHANNELS.pickFile)?.({ ...own, senderFrame: { url: 'https://example.com/', parent: null } }, { kind: 'lut' })).rejects.toThrow();
    expect(w.showOpenDialog).toHaveBeenCalledTimes(1);
  });

  it('answers the bridge\'s calls only for the window\'s own contents, by id, from its top frame on the origin', async () => {
    const w = shellWindow();
    w.shell.secure(ORIGIN, SECRET);
    const call = (event: InvokeEventLike) => w.registered.get(CHANNELS.getSettings)?.(event);
    await expect(call({ sender: { id: 7 }, senderFrame: { url: `${ORIGIN}/`, parent: null } })).resolves.toEqual({ ...DEFAULT_SETTINGS, revision: 1 });
    await expect(call({ sender: { id: 8 }, senderFrame: { url: `${ORIGIN}/`, parent: null } })).rejects.toThrow();
    await expect(call({ sender: { id: 7 }, senderFrame: { url: 'file:///C:/app/static/failed.html', parent: null } })).rejects.toThrow();
    await expect(call({ sender: null, senderFrame: { url: `${ORIGIN}/`, parent: null } })).rejects.toThrow();
    await expect(call({ sender: 7, senderFrame: { url: `${ORIGIN}/`, parent: null } })).rejects.toThrow();
  });

  describe('the push of a changed settings document', () => {
    const CHANGED = { ...DEFAULT_SETTINGS, startAtSignIn: true, revision: 2 };

    it("goes to the window's own page, over its own channel, with the document and nothing else", () => {
      const w = shellWindow();
      w.shell.secure(ORIGIN, SECRET);
      w.shell.loadApp(ORIGIN, '/settings');
      w.shell.settingsChanged(CHANGED);
      expect(w.sent).toEqual([{ channel: SETTINGS_CHANGED, args: [CHANGED] }]);
      expect(Object.values(CHANNELS)).not.toContain(SETTINGS_CHANGED);
    });

    it("goes to no page of the shell's own (the starting, stopping and failed pages), nor to a page of another origin", () => {
      const w = shellWindow();
      w.shell.secure(ORIGIN, SECRET);
      w.shell.showStatus('Starting AIM…', '');
      w.shell.settingsChanged(CHANGED);
      w.shell.showFailure({ heading: 'x', reason: 'y', log: [] });
      w.shell.settingsChanged(CHANGED);
      w.win.webContents.loadURL('https://example.com/').catch(() => undefined);
      w.shell.settingsChanged(CHANGED);
      w.win.webContents.loadURL(`${ORIGIN}.evil.example/`).catch(() => undefined);
      w.shell.settingsChanged(CHANGED);
      expect(w.sent).toEqual([]);
    });

    it('goes nowhere before the window is secured for an origin, after the web is distrusted, or to a window that is gone', () => {
      const w = shellWindow();
      w.win.webContents.loadURL(`${ORIGIN}/`).catch(() => undefined);
      w.shell.settingsChanged(CHANGED);
      expect(w.sent).toEqual([]);
      w.shell.secure(ORIGIN, SECRET);
      w.shell.settingsChanged(CHANGED);
      expect(w.sent).toHaveLength(1);
      w.shell.distrust();
      w.shell.settingsChanged(CHANGED);
      expect(w.sent).toHaveLength(1);
      const gone = shellWindow();
      gone.shell.secure(ORIGIN, SECRET);
      gone.shell.loadApp(ORIGIN);
      gone.state.destroyed = true;
      gone.shell.settingsChanged(CHANGED);
      expect(gone.sent).toEqual([]);
    });

    it('a failing send is not thrown into the shell', () => {
      const w = shellWindow();
      w.shell.secure(ORIGIN, SECRET);
      w.shell.loadApp(ORIGIN);
      w.win.webContents.send = () => {
        throw new Error('the frame is gone');
      };
      expect(() => w.shell.settingsChanged(CHANGED)).not.toThrow();
    });
  });

  describe('the push of a changed update state', () => {
    const STATE: UpdateState = { kind: 'downloading', version: '1.20.4', percent: 40 };

    it("goes to the window's own page, over its own channel, with the state and nothing else", () => {
      const w = shellWindow();
      w.shell.secure(ORIGIN, SECRET);
      w.shell.loadApp(ORIGIN, '/settings');
      w.shell.updateChanged(STATE);
      expect(w.sent).toEqual([{ channel: UPDATE_CHANGED, args: [STATE] }]);
      expect(Object.values(CHANNELS)).not.toContain(UPDATE_CHANGED);
      expect(UPDATE_CHANGED).not.toBe(SETTINGS_CHANGED);
    });

    it("goes to no page of the shell's own (the starting, stopping and failed pages), nor to a page of another origin", () => {
      const w = shellWindow();
      w.shell.secure(ORIGIN, SECRET);
      w.shell.showStatus('Starting AIM…', '');
      w.shell.updateChanged(STATE);
      w.shell.showFailure({ heading: 'x', reason: 'y', log: [] });
      w.shell.updateChanged(STATE);
      w.win.webContents.loadURL('https://example.com/').catch(() => undefined);
      w.shell.updateChanged(STATE);
      w.win.webContents.loadURL(`${ORIGIN}.evil.example/`).catch(() => undefined);
      w.shell.updateChanged(STATE);
      expect(w.sent).toEqual([]);
    });

    it('goes nowhere before the window is secured for an origin, after the web is distrusted, or to a window that is gone', () => {
      const w = shellWindow();
      w.win.webContents.loadURL(`${ORIGIN}/`).catch(() => undefined);
      w.shell.updateChanged(STATE);
      expect(w.sent).toEqual([]);
      w.shell.secure(ORIGIN, SECRET);
      w.shell.updateChanged(STATE);
      expect(w.sent).toHaveLength(1);
      w.shell.distrust();
      w.shell.updateChanged(STATE);
      expect(w.sent).toHaveLength(1);
      const gone = shellWindow();
      gone.shell.secure(ORIGIN, SECRET);
      gone.shell.loadApp(ORIGIN);
      gone.state.destroyed = true;
      gone.shell.updateChanged(STATE);
      expect(gone.sent).toEqual([]);
    });

    it('a failing send is not thrown into the shell', () => {
      const w = shellWindow();
      w.shell.secure(ORIGIN, SECRET);
      w.shell.loadApp(ORIGIN);
      w.win.webContents.send = () => {
        throw new Error('the frame is gone');
      };
      expect(() => w.shell.updateChanged(STATE)).not.toThrow();
    });
  });

  it("answers the updater's calls through the shell, for the window's own page only", async () => {
    const check = vi.fn(() => Promise.resolve());
    const act = vi.fn(() => Promise.resolve());
    const w = shellWindow({ updates: { state: () => ({ kind: 'ready', version: '1.20.4' }), check, act } });
    w.shell.secure(ORIGIN, SECRET);
    const own = { sender: { id: 7 }, senderFrame: { url: `${ORIGIN}/settings`, parent: null } };
    await expect(w.registered.get(CHANNELS.getUpdateState)?.({ ...own, sender: { id: 8 } })).rejects.toThrow();
    await expect(w.registered.get(CHANNELS.checkForUpdates)?.({ ...own, sender: { id: 8 } })).rejects.toThrow();
    expect(check).not.toHaveBeenCalled();
    await expect(w.registered.get(CHANNELS.getUpdateState)?.(own)).resolves.toEqual({ kind: 'ready', version: '1.20.4' });
    await expect(w.registered.get(CHANNELS.checkForUpdates)?.(own)).resolves.toBeUndefined();
    await expect(w.registered.get(CHANNELS.updateAction)?.(own)).resolves.toBeUndefined();
    expect(check).toHaveBeenCalledTimes(1);
    expect(act).toHaveBeenCalledTimes(1);
  });

  it("opens the log folder through the shell, for the window's own page only", async () => {
    const logFolder = vi.fn(() => Promise.resolve());
    const w = shellWindow({ logFolder });
    w.shell.secure(ORIGIN, SECRET);
    const own = { sender: { id: 7 }, senderFrame: { url: `${ORIGIN}/settings`, parent: null } };
    await expect(w.registered.get(CHANNELS.openLogFolder)?.({ ...own, sender: { id: 8 } })).rejects.toThrow();
    expect(logFolder).not.toHaveBeenCalled();
    await expect(w.registered.get(CHANNELS.openLogFolder)?.(own)).resolves.toBeUndefined();
    expect(logFolder).toHaveBeenCalledTimes(1);
  });

  it('loads the app at the origin\'s root once it is secured', () => {
    const w = shellWindow();
    w.shell.secure(ORIGIN, SECRET);
    w.shell.loadApp(ORIGIN);
    expect(w.loaded).toEqual([`${ORIGIN}/`]);
  });

  it('loads the app at a path of its own origin, with a fragment (Other devices opens Settings at its switch)', () => {
    const w = shellWindow();
    w.shell.secure(ORIGIN, SECRET);
    w.shell.loadApp(ORIGIN, '/settings#other-devices');
    expect(w.loaded).toEqual([`${ORIGIN}/settings#other-devices`]);
  });

  it('loads nothing for a path that would leave the origin (another host, another scheme)', () => {
    const w = shellWindow();
    w.shell.secure(ORIGIN, SECRET);
    for (const path of ['https://example.com/', '//example.com/x', String.raw`/\example.com/x`, String.raw`\\example.com\x`, 'file:///C:/x', 'javascript:alert(1)']) w.shell.loadApp(ORIGIN, path);
    expect(w.loaded).toEqual([]);
  });

  it('hides the window, and does nothing to one that is gone', () => {
    const w = shellWindow();
    w.shell.hide();
    expect(w.state.calls).toEqual(['hide']);
    w.state.destroyed = true;
    w.shell.hide();
    expect(w.state.calls).toEqual(['hide']);
  });

  it('asks the quit question on its own dialog and gives its answer', async () => {
    const w = shellWindow();
    await expect(w.shell.askToQuit()).resolves.toBe(true);
    w.showMessageBox.mockResolvedValueOnce({ response: 1 });
    await expect(w.shell.askToQuit()).resolves.toBe(false);
    expect(w.showMessageBox).toHaveBeenCalledTimes(2);
  });

  it('prevents a close that the shell does not allow, and lets one it allows go', () => {
    const refusing = shellWindow({ mayClose: () => false });
    expect(refusing.fire('close')).toBe(true);
    const allowing = shellWindow({ mayClose: () => true });
    expect(allowing.fire('close')).toBe(false);
  });

  it('holds a shut-down back on query-session-end when the shell says to, with the reasons Windows gave, and lets it go when it does not', () => {
    const holdSessionEnd = vi.fn(() => true);
    const w = shellWindow({ holdSessionEnd });
    expect(w.fire('query-session-end', ['shutdown'])).toBe(true);
    expect(holdSessionEnd).toHaveBeenCalledWith(['shutdown']);
    const free = shellWindow({ holdSessionEnd: () => false });
    expect(free.fire('query-session-end', ['logoff'])).toBe(false);
    expect(free.fire('query-session-end')).toBe(false);
  });

  it('tells the shell on session-end, the final one, and never holds that back', () => {
    const sessionEnded = vi.fn();
    const w = shellWindow({ sessionEnded, holdSessionEnd: () => true });
    expect(w.fire('session-end', ['shutdown'])).toBe(false);
    expect(sessionEnded).toHaveBeenCalledTimes(1);
  });

  it('does not touch a window that is gone: a second launch during the quit, or a page that loads late', () => {
    const w = shellWindow();
    w.state.destroyed = true;
    w.shell.reveal();
    w.shell.showStatus('Starting AIM…', '');
    w.shell.loadApp(ORIGIN);
    expect(w.state.calls).toEqual([]);
    expect(w.loaded).toEqual([]);
  });

  it('clears the stale state of the window\'s session: service workers, cache storage, the HTTP cache and the code caches; and keeps the page\'s own state', async () => {
    const w = shellWindow();
    await w.shell.prepare();
    expect(w.session.cleared).toEqual(['storage:serviceworkers+cachestorage', 'cache', 'code']);
    // An empty list of addresses is how the typings say "all entries"; an empty options object says nothing.
    expect(w.session.codeCacheOptions).toEqual([{ urls: [] }]);
    expect(CLEARED_STORAGES).toEqual(['serviceworkers', 'cachestorage']);
    for (const kept of ['localstorage', 'indexdb', 'cookies', 'filesystem']) expect(CLEARED_STORAGES as readonly string[]).not.toContain(kept);
  });

  it.each(['storage:serviceworkers+cachestorage', 'cache', 'code'])('says so when the clearing of %s fails, and stops there', async (what) => {
    const w = shellWindow();
    w.session.failClearing(what);
    await expect(w.shell.prepare()).rejects.toThrow('could not clear');
    expect(w.session.cleared.at(-1)).toBe(what);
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

  it.each([
    ['shown, in front and focused', {}, true],
    ['hidden', { visible: false }, false],
    ['minimised', { minimized: true }, false],
    ['not focused (another window is in front)', { focused: false }, false],
    ['gone', { destroyed: true }, false],
  ] as const)('says whether the user can see the page with the window %s', (_name, change, seen) => {
    const w = shellWindow();
    Object.assign(w.state, change);
    expect(w.shell.inFront()).toBe(seen);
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

describe('declineClientCertificate', () => {
  it('stops Electron from choosing the first certificate of the store for a host the page names, and answers with none', () => {
    const preventDefault = vi.fn();
    const callback = vi.fn();
    declineClientCertificate({ preventDefault }, callback);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith();
  });
});

describe('a web that is no longer trusted (the web ended, or a stop began)', () => {
  const ALL_URLS = [`${ORIGIN}/`, `${ORIGIN}/api/events`, `${ORIGIN}/_next/static/chunks/main.js`, 'ws://127.0.0.1:8000/socket', 'https://127.0.0.1:8000/', 'http://127.0.0.1:8000/a@b/'];
  const OTHER_URLS = ['https://example.com/', 'http://127.0.0.1:8001/state', 'http://127.0.0.1:80001/', 'file:///C:/app/static/failed.html', 'not a url', ''];

  // The web's port may change hands under any spelling of the machine's own address, so after the throw all of them are cancelled.
  const LOOPBACK_URLS = [
    'http://localhost:8000/',
    'http://LOCALHOST:8000/x',
    'http://localhost.:8000/',
    'http://app.localhost:8000/',
    'https://localhost:8000/',
    'http://[::1]:8000/',
    'ws://[::1]:8000/socket',
    'http://127.0.0.2:8000/',
    'http://127.255.255.255:8000/',
    'http://127.1:8000/',
    'http://2130706433:8000/',
    'http://0x7f.1:8000/',
    'http://0.0.0.0:8000/',
    'http://[::]:8000/',
    'http://[::ffff:127.0.0.1]:8000/',
    'http://[::ffff:7f00:1]:8000/',
  ];
  const NOT_THE_PORT = [
    'http://localhost:8001/',
    'http://localhost/',
    'http://127.0.0.2:8001/',
    'http://[::1]:80001/',
    'http://128.0.0.1:8000/',
    'http://126.255.255.255:8000/',
    'http://localhost.example.com:8000/',
    'http://notlocalhost:8000/',
    'http://example.com:8000/',
    'http://[::2]:8000/',
    'http://[::ffff:10.0.0.1]:8000/',
    'http://10.0.0.1:8000/',
  ];

  it('cancels every spelling of the machine\'s own address on the web\'s port once thrown (localhost, ::1, all of 127/8), before and in flight, and no other host or port', () => {
    const fake = fakeSession();
    const trust = createDistrust();
    attachSecret(fake.session, ORIGIN, SECRET, trust);
    refuseAfterDistrust(fake.session, ORIGIN, trust);
    const ok = { statusCode: 200, resourceType: 'xhr' };
    for (const url of [...LOOPBACK_URLS, ...NOT_THE_PORT]) {
      expect(fake.cancelled(url), `before: ${url}`).toBe(false);
      expect(fake.answer({ url, ...ok }), `before: ${url}`).toEqual({});
    }
    trust.distrust();
    for (const url of LOOPBACK_URLS) {
      expect(fake.cancelled(url), url).toBe(true);
      expect(fake.answer({ url, ...ok }), url).toEqual({ cancel: true });
    }
    for (const url of NOT_THE_PORT) {
      expect(fake.cancelled(url), url).toBe(false);
      expect(fake.answer({ url, ...ok }), url).toEqual({});
    }
  });

  it('is a switch that is off, can be thrown once, and has no way back but `reset`, which only the window\'s `rearm` calls, and only before it was secured', () => {
    const trust = createDistrust();
    expect(trust.distrusted()).toBe(false);
    trust.distrust();
    trust.distrust();
    expect(trust.distrusted()).toBe(true);
    expect(Object.keys(trust).sort()).toEqual(['distrust', 'distrusted', 'reset']);
    trust.reset();
    expect(trust.distrusted()).toBe(false);
  });

  it('stops attaching the secret to any request once thrown, and still takes a copy a page set off every request', () => {
    const fake = fakeSession();
    const trust = createDistrust();
    attachSecret(fake.session, ORIGIN, SECRET, trust);
    expect(fake.send(`${ORIGIN}/`)[SECRET_HEADER]).toBe(SECRET);
    trust.distrust();
    for (const url of [...ALL_URLS, ...OTHER_URLS]) expect(fake.send(url, { Accept: '*/*' }), url).toEqual({ Accept: '*/*' });
    for (const name of ['x-aim-desktop', 'X-AIM-Desktop']) expect(fake.send(`${ORIGIN}/`, { [name]: 'guess' })).toEqual({});
  });

  it('cancels a response of the origin\'s host, of any kind, once thrown; before that only a redirect outside is cancelled', () => {
    const fake = fakeSession();
    const trust = createDistrust();
    attachSecret(fake.session, ORIGIN, SECRET, trust);
    const ok = { statusCode: 200, resourceType: 'xhr' };
    expect(fake.answer({ url: `${ORIGIN}/api/state`, ...ok })).toEqual({});
    trust.distrust();
    for (const url of ALL_URLS) expect(fake.answer({ url, ...ok }), url).toEqual({ cancel: true });
    expect(fake.answer({ url: `${ORIGIN}/`, statusCode: 200, resourceType: 'mainFrame' })).toEqual({ cancel: true });
    for (const url of OTHER_URLS) expect(fake.answer({ url, ...ok }), url).toEqual({});
  });

  it('cancels a request about to be made to the origin\'s host, of any scheme, once thrown, and no other', () => {
    const fake = fakeSession();
    const trust = createDistrust();
    refuseAfterDistrust(fake.session, ORIGIN, trust);
    expect(fake.registeredBeforeRequest()).toBe(true);
    for (const url of [...ALL_URLS, ...OTHER_URLS]) expect(fake.cancelled(url), url).toBe(false);
    trust.distrust();
    for (const url of ALL_URLS) expect(fake.cancelled(url), url).toBe(true);
    for (const url of OTHER_URLS) expect(fake.cancelled(url), url).toBe(false);
  });

  it('registers one listener for each event of the session, so what Electron keeps (one listener for each event) is all of it', () => {
    const w = shellWindow();
    const registrations = { beforeSend: 0, received: 0, beforeRequest: 0 };
    const original = w.win.webContents.session.webRequest;
    w.win.webContents.session.webRequest = {
      onBeforeSendHeaders: (listener) => (registrations.beforeSend++, original.onBeforeSendHeaders(listener)),
      onHeadersReceived: (listener) => (registrations.received++, original.onHeadersReceived(listener)),
      onBeforeRequest: (listener) => (registrations.beforeRequest++, original.onBeforeRequest(listener)),
    };
    w.shell.secure(ORIGIN, SECRET);
    expect(registrations).toEqual({ beforeSend: 1, received: 1, beforeRequest: 1 });
  });

  it('the window: once distrusted, the secret is off, the origin\'s requests are cancelled, the app is never loaded again, and every call is refused', async () => {
    const page = { notify: vi.fn(), setUnread: vi.fn(), deviceAttached: vi.fn(), setActivity: vi.fn() } satisfies PageCalls;
    const otherDevices: OtherDevicesAccess = { get: vi.fn(() => Promise.reject(new Error('should not be asked'))), set: vi.fn(() => Promise.reject(new Error('should not be asked'))) };
    const w = shellWindow({ page, otherDevices });
    w.shell.secure(ORIGIN, SECRET);
    const own = { sender: { id: 7 }, senderFrame: { url: `${ORIGIN}/settings`, parent: null } };
    expect(w.session.send(`${ORIGIN}/`)[SECRET_HEADER]).toBe(SECRET);
    await expect(w.registered.get(CHANNELS.getSettings)?.(own)).resolves.toEqual({ ...DEFAULT_SETTINGS, revision: 1 });
    w.shell.loadApp(ORIGIN);
    expect(w.loaded).toEqual([`${ORIGIN}/`]);

    w.shell.distrust();

    expect(w.session.send(`${ORIGIN}/`)).toEqual({});
    expect(w.session.cancelled(`${ORIGIN}/api/state`)).toBe(true);
    w.shell.loadApp(ORIGIN);
    w.shell.loadApp(ORIGIN, '/settings');
    expect(w.loaded).toEqual([`${ORIGIN}/`]);
    // Even a page that claims to be the app's own, in the window's own contents, is refused: every channel.
    for (const channel of Object.values(CHANNELS)) {
      const call = w.registered.get(channel)?.(own, channel === CHANNELS.setOtherDevices ? true : { defaultPath: '/x', kind: 'lut' });
      await Promise.resolve(call).catch(() => undefined);
    }
    await expect(w.registered.get(CHANNELS.getSettings)?.(own)).rejects.toThrow();
    await expect(w.registered.get(CHANNELS.setOtherDevices)?.(own, true)).rejects.toThrow();
    await expect(w.registered.get(CHANNELS.getOtherDevices)?.(own)).rejects.toThrow();
    expect(w.showOpenDialog).not.toHaveBeenCalled();
    expect(page.setUnread).not.toHaveBeenCalled();
    expect(otherDevices.get).not.toHaveBeenCalled();
    expect(otherDevices.set).not.toHaveBeenCalled();
    // The shell's own pages still load.
    w.shell.showFailure({ heading: 'AIM has stopped', reason: 'because', log: [] });
    expect(w.loaded).toHaveLength(2);
    expect(w.loaded.at(-1)).toMatch(/failed\.html/);
  });

  it('rearm: a window that was distrusted before it was ever secured can begin again, with the secret, the app and the calls as for any start', async () => {
    const w = shellWindow();
    w.shell.distrust();
    w.shell.loadApp(ORIGIN);
    expect(w.loaded).toEqual([]);
    expect(w.shell.rearm()).toBe(true);
    w.shell.secure(ORIGIN, SECRET);
    expect(w.session.send(`${ORIGIN}/`)[SECRET_HEADER]).toBe(SECRET);
    w.shell.loadApp(ORIGIN);
    expect(w.loaded).toEqual([`${ORIGIN}/`]);
    const own = { sender: { id: 7 }, senderFrame: { url: `${ORIGIN}/settings`, parent: null } };
    await expect(w.registered.get(CHANNELS.getSettings)?.(own)).resolves.toEqual({ ...DEFAULT_SETTINGS, revision: 1 });
  });

  it('canRearm says so before anything is reset: yes until the window is secured, never after, and asking changes nothing', () => {
    const w = shellWindow();
    w.shell.distrust();
    expect(w.shell.canRearm()).toBe(true);
    expect(w.shell.canRearm()).toBe(true);
    w.shell.loadApp(ORIGIN);
    expect(w.loaded).toEqual([]);
    const secured = shellWindow();
    secured.shell.secure(ORIGIN, SECRET);
    expect(secured.shell.canRearm()).toBe(false);
  });

  it('rearm: a window that was ever secured has no way back: the distrust stays, whatever is asked', async () => {
    const w = shellWindow();
    w.shell.secure(ORIGIN, SECRET);
    w.shell.distrust();
    expect(w.shell.rearm()).toBe(false);
    expect(w.session.send(`${ORIGIN}/`)).toEqual({});
    expect(w.session.cancelled(`${ORIGIN}/api/state`)).toBe(true);
    w.shell.loadApp(ORIGIN);
    expect(w.loaded).toEqual([]);
    const own = { sender: { id: 7 }, senderFrame: { url: `${ORIGIN}/settings`, parent: null } };
    await expect(w.registered.get(CHANNELS.getSettings)?.(own)).rejects.toThrow();
  });

  it('a window not yet distrusted answers the switch\'s two calls through the shell\'s own access, for its own page only', async () => {
    const state = { on: false, port: 8000, addresses: [], nameUrl: null, warnings: [], problem: null };
    const otherDevices: OtherDevicesAccess = { get: vi.fn(() => Promise.resolve(state)), set: vi.fn(() => Promise.resolve({ ...state, on: true })) };
    const w = shellWindow({ otherDevices });
    w.shell.secure(ORIGIN, SECRET);
    const own = { sender: { id: 7 }, senderFrame: { url: `${ORIGIN}/settings`, parent: null } };
    await expect(w.registered.get(CHANNELS.getOtherDevices)?.(own)).resolves.toEqual(state);
    await expect(w.registered.get(CHANNELS.setOtherDevices)?.(own, true)).resolves.toMatchObject({ on: true });
    await expect(w.registered.get(CHANNELS.setOtherDevices)?.({ ...own, sender: { id: 8 } }, true)).rejects.toThrow();
    await expect(w.registered.get(CHANNELS.setOtherDevices)?.({ ...own, senderFrame: { url: 'https://example.com/', parent: null } }, true)).rejects.toThrow();
    expect(otherDevices.set).toHaveBeenCalledTimes(1);
  });

  it('asks the native question for other devices on its own dialog, in the shell\'s words, and gives its answer', async () => {
    const w = shellWindow();
    w.showMessageBox.mockResolvedValueOnce({ response: 0 });
    await expect(w.shell.askOtherDevices()).resolves.toBe(true);
    w.showMessageBox.mockResolvedValueOnce({ response: 1 });
    await expect(w.shell.askOtherDevices()).resolves.toBe(false);
    expect(w.showMessageBox.mock.calls[0]?.[0]).toMatchObject({ message: 'Let other devices open AIM?', buttons: ['Allow', 'Keep off'], defaultId: 1, cancelId: 1 });
    w.showMessageBox.mockRejectedValueOnce(new Error('no window'));
    await expect(w.shell.askOtherDevices()).rejects.toThrow('no window');
  });
});

describe('the Stopping page of the window', () => {
  const VIEW: StoppingView = { n: 4, progress: 'Finishing BIG_0001.MOV (3.2 GB of 8 GB)', announce: 'Finishing BIG_0001.MOV.', quit: { state: 'offered', label: 'Quit now', cost: 'It costs.' } };
  const stoppingPage = (w: ReturnType<typeof shellWindow>): InvokeEventLike => ({ sender: { id: 7 }, senderFrame: { url: w.loaded.at(-1) ?? '', parent: null } });

  it('has its two channels from the start, before the window is secured, and the app\'s calls only after it', () => {
    const w = shellWindow();
    expect([...w.registered.keys()].sort()).toEqual(Object.values(STOPPING_CHANNELS).sort());
    w.shell.secure(ORIGIN, SECRET);
    expect(w.registered.size).toBe(Object.values(CHANNELS).length + Object.values(STOPPING_CHANNELS).length);
  });

  it('pushes a view to the Stopping page over its own channel, and to no other page: not the app\'s, not the failed page, not another site, not a window that is gone', () => {
    const w = shellWindow();
    w.shell.secure(ORIGIN, SECRET);
    w.shell.loadApp(ORIGIN, '/settings');
    w.shell.showStopping(VIEW);
    w.shell.showFailure({ heading: 'x', reason: 'y', log: [] });
    w.shell.showStopping(VIEW);
    w.win.webContents.loadURL('https://example.com/starting.html').catch(() => undefined);
    w.shell.showStopping(VIEW);
    expect(w.sent).toEqual([]);
    w.shell.showStatus('Stopping AIM…', 'wait');
    w.shell.showStopping(VIEW);
    expect(w.sent).toEqual([{ channel: STOPPING_VIEW, args: [VIEW] }]);
    w.state.destroyed = true;
    w.shell.showStopping(VIEW);
    expect(w.sent).toHaveLength(1);
  });

  it('pushes to the Stopping page of a window that was never secured, and after the web is distrusted (a stop is why the page is there)', () => {
    const w = shellWindow();
    w.shell.showStatus('Stopping AIM…', 'wait');
    w.shell.showStopping(VIEW);
    w.shell.secure(ORIGIN, SECRET);
    w.shell.distrust();
    w.shell.showStopping(VIEW);
    expect(w.sent).toHaveLength(2);
  });

  it('a failing send is not thrown into the shell', () => {
    const w = shellWindow();
    w.shell.showStatus('Stopping AIM…', 'wait');
    w.win.webContents.send = () => {
      throw new Error('the frame is gone');
    };
    expect(() => w.shell.showStopping(VIEW)).not.toThrow();
  });

  it('answers the page\'s calls from the shell\'s own handlers, after the web was distrusted too, and refuses the app\'s page', async () => {
    const stopping = { view: vi.fn(() => VIEW), quitNow: vi.fn(() => true) };
    const w = shellWindow({ stopping });
    w.shell.showStatus('Stopping AIM…', 'wait');
    w.shell.secure(ORIGIN, SECRET);
    w.shell.distrust();
    await expect(w.registered.get(STOPPING_CHANNELS.getView)?.(stoppingPage(w))).resolves.toEqual(VIEW);
    await expect(w.registered.get(STOPPING_CHANNELS.quitNow)?.(stoppingPage(w))).resolves.toBe(true);
    expect(stopping.quitNow).toHaveBeenCalledTimes(1);
    const app = { sender: { id: 7 }, senderFrame: { url: `${ORIGIN}/`, parent: null } };
    await expect(w.registered.get(STOPPING_CHANNELS.quitNow)?.(app)).rejects.toThrow();
    await expect(w.registered.get(STOPPING_CHANNELS.quitNow)?.({ ...stoppingPage(w), sender: { id: 8 } })).rejects.toThrow();
    expect(stopping.quitNow).toHaveBeenCalledTimes(1);
  });
});
