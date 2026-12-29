import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { KEY_LISTENER, MAX_FOREIGN, MAX_HITS, MENU_ATTEMPTS, PAGE_EVENTS_MAX, MENU_POINT, MENU_PROBE_SCRIPT, MENU_PROBE_WAIT_MS, MENU_WAIT_MS, NAV_ACTIONS, NAV_SETTLE_MS, OPEN_SETTINGS_SCRIPT, PAGE_SCRIPT, SAVE_SETTINGS_FUNCTION, SAVE_SETTINGS_SCRIPT, SETTINGS_DOWNLOAD_WAIT_MS, SETTINGS_PAGE_WAIT_MS, PROBE_KINDS, STATE_SCRIPT, STATE_WAIT_MS, SHELL_PAGE_SCRIPT, PROBE_LIMIT_MS, SETTINGS_PUSH_PROBE, SMOKE_FORMAT, SMOKE_VARIABLE, atomicWrite, chooseOpener, pathFacts, smokeFolder, probeProblems, smokeIsOn, writeSmokeLine, runHeaderProbes, startSmoke } from './smoke.ts';
import type { AppFacts, MenuFacts, NavigationEventName, PageFacts, ProbeFacts, ProbeHit, ProbeWindow, ProcessFact, SmokeContents, SmokeDeps, SmokeDownload, SmokeReport } from './smoke.ts';
import { launchWaitLine } from './relaunch.ts';
import { renameRetry } from './rename-retry.ts';
import { SECRET_HEADER } from './window.ts';
import type { SessionLike } from './window.ts';

const FILE = String.raw`C:\smoke\José Müller\smoke.json`;
const APP_URL = 'http://127.0.0.1:8123/';
const STARTING = 'file:///C:/app/static/starting.html?heading=Starting';
const FAILED = 'file:///C:/app/static/failed.html?heading=x';
const WINDOW = { getTitle: () => 'AIM' };

const FACTS: AppFacts = {
  version: '1.19.0',
  electron: '45.3.4',
  chrome: '140.0.0.0',
  node: '24.1.0',
  platform: 'win32',
  arch: 'x64',
  packaged: true,
  execPath: String.raw`C:\smoke\José Müller app\AIM.exe`,
  resourcesPath: String.raw`C:\smoke\José Müller app\resources`,
  appPath: String.raw`C:\smoke\José Müller app\resources\app.asar`,
  paths: { userData: String.raw`C:\smoke\José Müller\AppData\Local\AIM\window` },
};

/** What the page says of the point the right-click lands on. */
const MENU_FACTS: MenuFacts = { element: { tag: 'DIV', id: 'root', className: 'page', editable: false, link: false }, viewport: [1280, 721], visibility: 'visible', focused: true, ready: 'complete', selection: 0 };

const PAGE: PageFacts = {
  url: APP_URL,
  title: 'AIM',
  stateStatus: 200,
  serviceOk: true,
  tools: [{ name: 'ffmpeg', found: true, path: 'C:/t/ffmpeg.exe', bundled: true, unavailable: false }],
  hasRequire: false,
  hasProcess: false,
  bridge: { keys: ['getSettings', 'platform', 'version'], version: '1.19.0', platform: 'win32', importFolderNote: null },
  frameBridge: 'undefined',
  permissions: { geolocation: 'denied' },
  notificationPermission: 'denied',
  directoryPicker: 'function',
};

/** The window's contents: it answers what the smoke asks of the page, and `load(url)` plays a finished load. */
function fakeContents(answers: { states?: unknown[]; page?: unknown; bridge?: unknown; fails?: boolean; replaceOnShellScript?: string; reloadsOnKeys?: boolean; wipesKeys?: boolean; devTools?: boolean; onRightClick?: () => void; menuProbe?: unknown; hangOn?: string[]; settingsPage?: 'opens' | 'never'; saveAnswer?: unknown; download?: { name?: string; bytes?: number; state?: string } | 'none'; onScript?: (code: string, emit: (event: NavigationEventName, address: string) => void) => void } = {}) {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  let url = STARTING;
  const asked: string[] = [];
  let stateAsks = 0;
  const sent: Array<{ type: string; keyCode: string; modifiers?: string[] }> = [];
  const mouse: Array<{ type: string; button: string; x: number; y: number; clickCount: number }> = [];
  const keyNames: Record<string, string> = { F5: 'f5', R: 'ctrl+r', I: 'ctrl+shift+i' };
  /** The gesture each question was asked with, by its code. */
  const gestures = new Map<string, boolean | undefined>();
  let willDownload: ((event: unknown, item: SmokeDownload) => void) | undefined;
  /** A download of the page starts and ends as `how` says (a file of 812 bytes that completes, by default). */
  const downloads = (how: { name?: string; bytes?: number; state?: string } = {}): void => {
    let finished: ((event: unknown, state: string) => void) | undefined;
    const item: SmokeDownload = {
      getFilename: () => how.name ?? 'aim-settings-2026-12-29.json',
      getReceivedBytes: () => how.bytes ?? 812,
      once: (_event, listener) => {
        finished = listener;
      },
    };
    willDownload?.({}, item);
    finished?.({}, how.state ?? 'completed');
  };
  const emit = (event: NavigationEventName, address: string): void => {
    for (const handler of listeners.get(event) ?? []) handler({ url: address });
  };
  const load = async (next: string): Promise<void> => {
    url = next;
    for (const handler of listeners.get('did-finish-load') ?? []) handler({ url: next });
    await flush();
  };
  /** What the page does when the smoke asks it to open the Settings page and to save a file through it. */
  const settingsStep = (code: string): unknown => {
    if (code === OPEN_SETTINGS_SCRIPT) {
      if (answers.settingsPage !== 'never') {
        // A page that assigns its own location is told to the window as Electron does for a main-frame navigation, and finishes loading.
        url = `${APP_URL}settings`;
        emit('will-navigate', url);
        emit('will-frame-navigate', url);
        for (const handler of listeners.get('did-finish-load') ?? []) handler({ url });
      }
      return undefined;
    }
    if (answers.download !== 'none') downloads(answers.download);
    return answers.saveAnswer ?? { clicked: true };
  };
  const contents = {
    getURL: () => url,
    isDevToolsOpened: () => answers.devTools === true,
    sendInputEvent: (event: { type: string; keyCode?: string; modifiers?: string[]; button?: string; x?: number; y?: number; clickCount?: number }) => {
      if (event.type === 'mouseDown' || event.type === 'mouseUp') {
        mouse.push({ type: event.type, button: event.button ?? '', x: event.x ?? -1, y: event.y ?? -1, clickCount: event.clickCount ?? 0 });
        if (event.type === 'mouseUp' && event.button === 'right') answers.onRightClick?.();
        return;
      }
      sent.push(event as { type: string; keyCode: string; modifiers?: string[] });
      if (answers.reloadsOnKeys === true && event.type === 'keyDown') {
        // A reload starts loading at once; it finishes later, and the page it makes has lost what the old one recorded.
        for (const handler of listeners.get('did-start-loading') ?? []) handler({ url });
      }
    },
    session: {
      on: (_event: string, listener: (event: unknown, item: SmokeDownload) => void) => {
        willDownload = listener;
      },
    },
    executeJavaScript: (code: string, gesture?: boolean) => {
      asked.push(code);
      gestures.set(code, gesture);
      if (answers.fails === true) return Promise.reject(new Error('the page is gone'));
      answers.onScript?.(code, emit);
      if (code === OPEN_SETTINGS_SCRIPT || code === SAVE_SETTINGS_SCRIPT) return Promise.resolve(settingsStep(code));
      if (code === SHELL_PAGE_SCRIPT && answers.replaceOnShellScript !== undefined) url = answers.replaceOnShellScript;
      if (code === 'window.__aimSmokeKeys' && answers.wipesKeys === true) return Promise.resolve(undefined);
      if (code === 'window.__aimSmokeKeys') return Promise.resolve(sent.filter((e) => e.type === 'keyDown').map((e) => keyNames[e.keyCode]));
      if (code === KEY_LISTENER) return Promise.resolve(undefined);
      if (answers.hangOn?.includes(code)) return new Promise<unknown>(() => undefined);
      if (code === MENU_PROBE_SCRIPT) return Promise.resolve(answers.menuProbe ?? MENU_FACTS);
      if (code === STATE_SCRIPT) return Promise.resolve(answers.states?.[Math.min(stateAsks++, answers.states.length - 1)] ?? { stateStatus: 200, serviceOk: true });
      return Promise.resolve(code === PAGE_SCRIPT ? (answers.page ?? PAGE) : (answers.bridge ?? { bridge: 'undefined', shown: 'Starting AIM…' }));
    },
    on: (event: string, handler: (...args: never[]) => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), handler as (...args: unknown[]) => void]);
    },
  } as SmokeContents;
  /** What Electron tells of the window's pages: a navigation that starts, one that fails, and the renderer that is gone. */
  const startsNavigation = (address: string, options: { mainFrame?: boolean; sameDocument?: boolean } = {}): void => {
    for (const handler of listeners.get('did-start-navigation') ?? []) handler({ url: address, isMainFrame: options.mainFrame ?? true, isSameDocument: options.sameDocument ?? false });
  };
  const failsLoad = (address: string, code: number, description: string, mainFrame = true): void => {
    for (const handler of listeners.get('did-fail-load') ?? []) handler({}, code, description, address, mainFrame);
  };
  const losesRenderer = (reason: string, exitCode: number): void => {
    for (const handler of listeners.get('render-process-gone') ?? []) handler({}, { reason, exitCode });
  };
  /** The window tells the contents' own `context-menu` listeners that a right-click reached it (what Electron does before the shell's handler makes the menu). */
  const hearsContextMenu = (): void => {
    for (const handler of listeners.get('context-menu') ?? []) handler({ url: '' });
  };
  return { contents, asked, gestures, downloads, emit, sent, mouse, load, startsNavigation, failsLoad, losesRenderer, hearsContextMenu, listenersOf: (event: string) => listeners.get(event) ?? [] };
}

/** `vi.waitFor` with a bound that a loaded machine does not reach: its default of one second is the first thing to give. */
const eventually = <T>(check: () => T | Promise<T>): Promise<T> => vi.waitFor(check, { timeout: 5000 });

/** Lets every promise that is ready run, and the ones they make. */
const flush = async (): Promise<void> => {
  for (let round = 0; round < 10; round++) await new Promise<void>((resolve) => setImmediate(resolve));
};

/** A probe window that the test drives: the real servers of the probe are real, the window is not. */
function fakeProbeWindow(options: { loadFails?: boolean; hang?: boolean; during?: (origin: string, token: string) => Promise<void> } = {}) {
  const attached: string[] = [];
  const closed = vi.fn();
  const loaded: string[] = [];
  const ran: string[] = [];
  const session = {
    webRequest: {
      onBeforeSendHeaders: () => attached.push('headers'),
      onHeadersReceived: () => attached.push('received'),
    },
  } as unknown as SessionLike;
  const window: ProbeWindow = {
    session,
    load: (url) => {
      loaded.push(url);
      if (options.loadFails === true) return Promise.reject(new Error('ERR_CONNECTION_REFUSED'));
      return fetch(url, { headers: { [SECRET_HEADER]: 'made-up' } }).then(() => undefined);
    },
    run: async (code) => {
      ran.push(code);
      if (options.hang === true) return new Promise<never>(() => undefined);
      const first = new URL(loaded[0] ?? 'http://127.0.0.1:1/');
      await options.during?.(first.origin, first.searchParams.get('t') ?? '');
      return { fetch: 'failed: TypeError', api: 'ok' };
    },
    close: closed,
  };
  return { window, attached, closed, loaded, ran };
}

function harness(env: NodeJS.ProcessEnv = { [SMOKE_VARIABLE]: FILE }, probe = fakeProbeWindow()) {
  const written: Array<{ file: string; text: string }> = [];
  const log = vi.fn();
  let clock = Date.parse('2026-11-20T10:00:00.000Z');
  const deps: SmokeDeps = {
    env,
    pid: 4242,
    now: () => new Date(clock),
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
    writeFile: (file, text) => {
      written.push({ file, text });
    },
    log,
    metrics: () => [
      { pid: 4242, type: 'Browser', cpu: { percentCPUUsage: 3 } } as ProcessFact,
      { pid: 4300, type: 'Tab', sandboxed: true, integrityLevel: 'untrusted', memory: { workingSetSize: 5 } } as ProcessFact,
    ],
    makeProbeWindow: () => probe.window,
    applicationMenu: () => null,
  };
  const last = (): SmokeReport => JSON.parse(written.at(-1)?.text ?? '{}') as SmokeReport;
  /** Moves the clock on by `ms` milliseconds. */
  const tick = (ms: number): void => {
    clock += ms;
  };
  return { deps, written, log, last, probe, tick };
}

describe('the variable', () => {
  it.each([
    [undefined, false],
    ['', false],
    ['   ', false],
    ['/tmp/smoke.json', true],
    ['C:\\Temp\\smoke.json', true],
  ])('says smoke mode is on for %j: %j (the same test startSmoke makes)', (value, on) => {
    expect(smokeIsOn({ [SMOKE_VARIABLE]: value })).toBe(on);
    expect(smokeIsOn({})).toBe(false);
  });

  it.each([undefined, '', '   '])('does nothing at all when it is %j: no recorder, no file, no call', (value) => {
    const h = harness({ [SMOKE_VARIABLE]: value });
    expect(startSmoke(h.deps)).toBeUndefined();
    expect(h.written).toEqual([]);
    expect(h.probe.loaded).toEqual([]);
  });

  it('writes the first version of the file at once: the format, the pid, the start, no stage reached', () => {
    const h = harness();
    expect(startSmoke(h.deps)).toBeDefined();
    expect(h.written).toHaveLength(1);
    expect(h.written[0]?.file).toBe(FILE);
    expect(h.last()).toEqual({ format: SMOKE_FORMAT, pid: 4242, startedAt: '2026-11-20T10:00:00.000Z', stage: 'starting', loads: [], pageEvents: [], shellPages: [], openedExternal: [], secondInstances: 0, errors: [] });
  });

  it('says in the log, and does not throw, when the file cannot be written', () => {
    const h = harness();
    h.deps.writeFile = () => {
      throw new Error('EACCES');
    };
    const smoke = startSmoke(h.deps);
    smoke?.recordApp(FACTS);
    expect(h.log).toHaveBeenCalledWith(expect.stringContaining('could not be written: EACCES'));
    expect(smoke?.report().app).toEqual(FACTS);
  });
});

describe('what the shell records', () => {
  it('the facts of the app, each second launch and each link it would have opened', () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    smoke?.recordApp(FACTS);
    smoke?.secondInstance();
    smoke?.secondInstance();
    smoke?.openExternal('https://example.com/a');
    expect(h.last()).toMatchObject({ app: FACTS, secondInstances: 2, openedExternal: ['https://example.com/a'] });
  });

  it('a page of the shell: its address, and whether the page has the bridge', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents({ bridge: { bridge: 'undefined', shown: 'AIM could not start' } });
    smoke?.watch(page.contents, WINDOW);
    await page.load(STARTING);
    await page.load(FAILED);
    expect(h.last().shellPages).toEqual([
      { url: STARTING, bridge: 'undefined', shown: 'AIM could not start' },
      { url: FAILED, bridge: 'undefined', shown: 'AIM could not start' },
    ]);
    expect(h.last().loads).toEqual([STARTING, FAILED]);
    expect(h.last().page).toBeUndefined();
    expect(page.asked).toEqual([SHELL_PAGE_SCRIPT, SHELL_PAGE_SCRIPT]);
  });

  it('a shell page that was replaced while it was asked is not recorded under the wrong address', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents({ replaceOnShellScript: FAILED });
    smoke?.watch(page.contents, WINDOW);
    await page.load(STARTING);
    expect(h.last().loads).toEqual([STARTING]);
    expect(h.last().shellPages).toEqual([]);
  });

  it('the app page: asked once from inside, the processes taken, the probes run, the stage reached', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents();
    smoke?.watch(page.contents, WINDOW);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    const report = h.last();
    expect(report.page).toEqual(PAGE);
    // The figures that change at every look are left out; what says how a process is confined stays.
    expect(report.processes).toEqual([{ pid: 4242, type: 'Browser' }, { pid: 4300, type: 'Tab', sandboxed: true, integrityLevel: 'untrusted' }]);
    expect(report.probes?.finished).toBe(true);
    expect(report.probes?.steps.at(-1)).toBe('the servers are closed');
    expect(report.probes?.hits.map((hit) => `${hit.server} ${hit.path}`)).toEqual(['origin /page']);
    expect(page.asked).toEqual([PAGE_SCRIPT, ...NAV_ACTIONS.map((a) => a.code), KEY_LISTENER, 'window.__aimSmokeKeys', MENU_PROBE_SCRIPT, MENU_PROBE_SCRIPT, OPEN_SETTINGS_SCRIPT, SAVE_SETTINGS_SCRIPT]);
  });

  describe('a worker that answers later than the web', () => {
    const late = (): PageFacts => ({ ...PAGE, stateStatus: 503, serviceOk: false, tools: undefined });
    const up = { stateStatus: 200, serviceOk: true, tools: [{ name: 'ffmpeg', found: true, path: 'C:/t/ffmpeg.exe', bundled: true, unavailable: false }] };

    it('asks the state again until the worker answers and the page shows the service up, then keeps the late answer and says how long it waited', async () => {
      const h = harness();
      const smoke = startSmoke(h.deps);
      const page = fakeContents({ page: late(), states: [{ stateStatus: 503, serviceOk: false }, { stateStatus: 200, serviceOk: false }, up] });
      smoke?.watch(page.contents, WINDOW);
      await page.load(APP_URL);
      await eventually(() => expect(h.last().stage).toBe('checked'));
      const report = h.last();
      expect(report.page).toMatchObject({ stateStatus: 200, serviceOk: true, tools: up.tools, stateAsks: 3 });
      expect(report.page?.stateWaitedMs).toBeGreaterThan(0);
      expect(report.page?.stateWaitedMs).toBeLessThan(STATE_WAIT_MS);
      expect(page.asked.slice(0, 4)).toEqual([PAGE_SCRIPT, STATE_SCRIPT, STATE_SCRIPT, STATE_SCRIPT]);
    });

    it('does not ask again, and records nothing of a wait, when the first answer is already the one of the worker', async () => {
      const h = harness();
      const smoke = startSmoke(h.deps);
      const page = fakeContents();
      smoke?.watch(page.contents, WINDOW);
      await page.load(APP_URL);
      await eventually(() => expect(h.last().stage).toBe('checked'));
      expect(page.asked).not.toContain(STATE_SCRIPT);
      expect(h.last().page).not.toHaveProperty('stateAsks');
    });

    it('gives up after STATE_WAIT_MS, with the last answer left in the file (a page that never recovers is red, not stuck)', async () => {
      const h = harness();
      const smoke = startSmoke(h.deps);
      const page = fakeContents({ page: late(), states: [{ stateStatus: 503, serviceOk: false }] });
      smoke?.watch(page.contents, WINDOW);
      await page.load(APP_URL);
      await eventually(() => expect(h.last().stage).toBe('checked'));
      const report = h.last();
      expect(report.page).toMatchObject({ stateStatus: 503, serviceOk: false });
      expect(report.page?.tools).toBeUndefined();
      expect(report.page?.stateWaitedMs).toBeGreaterThanOrEqual(STATE_WAIT_MS);
      expect(report.page?.stateWaitedMs).toBeLessThan(STATE_WAIT_MS + 5000);
    });

    describe('the worker\'s tools report', () => {
      const none = { stateStatus: 200, serviceOk: true, tools: [] };

      it('waits for a non-empty tools report when the worker answers and the page shows the service up with the report still empty, and keeps the late report', async () => {
        const h = harness();
        const smoke = startSmoke(h.deps);
        const page = fakeContents({ page: { ...PAGE, tools: [] }, states: [none, none, up] });
        smoke?.watch(page.contents, WINDOW);
        await page.load(APP_URL);
        await eventually(() => expect(h.last().stage).toBe('checked'));
        const report = h.last();
        expect(report.page).toMatchObject({ stateStatus: 200, serviceOk: true, tools: up.tools, stateAsks: 3, toolsReportCame: true });
        expect(page.asked.slice(0, 4)).toEqual([PAGE_SCRIPT, STATE_SCRIPT, STATE_SCRIPT, STATE_SCRIPT]);
      });

      it('says the report never came, after STATE_WAIT_MS, when every answer holds an empty one (the field, and the file still reaches its checked stage)', async () => {
        const h = harness();
        const smoke = startSmoke(h.deps);
        const page = fakeContents({ page: { ...PAGE, tools: [] }, states: [none] });
        smoke?.watch(page.contents, WINDOW);
        await page.load(APP_URL);
        await eventually(() => expect(h.last().stage).toBe('checked'));
        const report = h.last();
        expect(report.page).toMatchObject({ stateStatus: 200, serviceOk: true, tools: [], toolsReportCame: false });
      });

      it('says the report came, with no asking again, when the first answer already holds it', async () => {
        const h = harness();
        const smoke = startSmoke(h.deps);
        const page = fakeContents();
        smoke?.watch(page.contents, WINDOW);
        await page.load(APP_URL);
        await eventually(() => expect(h.last().stage).toBe('checked'));
        expect(h.last().page).toMatchObject({ toolsReportCame: true });
        expect(h.last().page).not.toHaveProperty('stateAsks');
      });

      it('also says it never came when the worker never answered at all', async () => {
        const h = harness();
        const smoke = startSmoke(h.deps);
        const page = fakeContents({ page: { ...PAGE, stateStatus: 503, serviceOk: false, tools: undefined }, states: [{ stateStatus: 503, serviceOk: false }] });
        smoke?.watch(page.contents, WINDOW);
        await page.load(APP_URL);
        await eventually(() => expect(h.last().stage).toBe('checked'));
        expect(h.last().page).toMatchObject({ stateStatus: 503, toolsReportCame: false });
      });
    });

    it('also waits for a page whose state answers 200 but which does not show the service up, and leaves it so when it never does', async () => {
      const h = harness();
      const smoke = startSmoke(h.deps);
      const page = fakeContents({ page: { ...PAGE, serviceOk: false }, states: [{ ...up, serviceOk: false }] });
      smoke?.watch(page.contents, WINDOW);
      await page.load(APP_URL);
      await eventually(() => expect(h.last().stage).toBe('checked'));
      expect(h.last().page).toMatchObject({ stateStatus: 200, serviceOk: false });
    });

    it('asks the state with the same call the page makes (no cache, same-origin cookies) and reads the badge, and never calls the bridge', () => {
      expect(STATE_SCRIPT).toContain("fetch('/api/state', { credentials: 'same-origin', cache: 'no-store' })");
      expect(STATE_SCRIPT).toContain(String.raw`/service\s*ok/i`);
      expect(PAGE_SCRIPT).toContain(String.raw`/service\s*ok/i`);
      expect(STATE_SCRIPT).not.toContain('setSettings');
      expect(STATE_WAIT_MS).toBeGreaterThanOrEqual(60_000);
    });
  });

  it('the app page tries to leave: each attempt is run, and the links the shell would open, the events fired and the address of the window are kept per attempt', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents({
      onScript: (code, emit) => {
        if (code === PAGE_SCRIPT) return;
        if (code.includes('location.href')) {
          emit('will-navigate', 'https://example.com/aim-smoke-location');
          smoke?.openExternal('https://example.com/aim-smoke-location');
        } else if (code.includes('window.open')) {
          smoke?.openExternal('https://example.com/aim-smoke-open');
        } else if (code.includes('form.submit')) {
          emit('will-navigate', 'https://example.com/aim-smoke-post');
          smoke?.openExternal('https://example.com/aim-smoke-post');
        } else if (code.includes('iframe')) {
          emit('will-frame-navigate', 'https://example.com/aim-smoke-frame');
        }
      },
    });
    smoke?.watch(page.contents, WINDOW);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    const navigation = h.last().navigation;
    expect(navigation?.actions.map((a) => [a.name, a.opened])).toEqual([
      ['location to an https address', ['https://example.com/aim-smoke-location']],
      ['window.open of an https address', ['https://example.com/aim-smoke-open']],
      ['a form posted to another origin', ['https://example.com/aim-smoke-post']],
      ['an iframe of another origin', []],
    ]);
    expect(navigation?.actions.map((a) => a.events.map((e) => e.event))).toEqual([['will-navigate'], [], ['will-navigate'], ['will-frame-navigate']]);
    expect(navigation?.actions.every((a) => a.url === APP_URL)).toBe(true);
    expect(navigation?.events).toHaveLength(3);
    expect(h.last().openedExternal).toHaveLength(3);
    expect(page.asked.slice(1, 1 + NAV_ACTIONS.length)).toEqual(NAV_ACTIONS.map((a) => a.code));
    // The keys come AFTER the attempts: a key the page was sent could give it a user activation for the attempts that follow.
    expect(page.asked.slice(1 + NAV_ACTIONS.length)).toEqual([KEY_LISTENER, 'window.__aimSmokeKeys', MENU_PROBE_SCRIPT, MENU_PROBE_SCRIPT, OPEN_SETTINGS_SCRIPT, SAVE_SETTINGS_SCRIPT]);
  });

  it('an attempt that opens nothing is waited for to the bound, and no longer; one that opens a link at once is not waited for', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const sleeps: number[] = [];
    const sleep = h.deps.sleep;
    h.deps.sleep = (ms) => {
      sleeps.push(ms);
      return sleep(ms);
    };
    const page = fakeContents({
      // The right-click that follows the keys gets its menu at once, so it adds no wait to the sleeps counted here.
      onRightClick: () => smoke?.menuPopped(['Reload']),
      onScript: (code) => {
        if (code.includes('location.href')) smoke?.openExternal('https://example.com/aim-smoke-location');
      },
    });
    smoke?.watch(page.contents, WINDOW);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    const waited = sleeps.reduce((sum, ms) => sum + ms, 0);
    // Three attempts open nothing here (window.open, the form, the frame) and wait the whole bound; the first opens at once and waits for nothing.
    expect(waited).toBeGreaterThanOrEqual(3 * NAV_SETTLE_MS);
    expect(waited).toBeLessThan(4 * NAV_SETTLE_MS);
  });

  it('the shell loads of its own fire no navigation event, so the file has none', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents();
    smoke?.watch(page.contents, WINDOW);
    await page.load(STARTING);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    expect(h.last().navigation?.events).toEqual([]);
  });

  it('a second load of the app page is not asked again, a new load of another origin is not the app', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents();
    smoke?.watch(page.contents, WINDOW);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    await page.load(`${APP_URL}jobs`);
    await page.load('http://localhost:8123/');
    await page.load('https://example.com/');
    expect(page.asked).toEqual([PAGE_SCRIPT, ...NAV_ACTIONS.map((a) => a.code), KEY_LISTENER, 'window.__aimSmokeKeys', MENU_PROBE_SCRIPT, MENU_PROBE_SCRIPT, OPEN_SETTINGS_SCRIPT, SAVE_SETTINGS_SCRIPT]);
    // The Settings page is the smoke's own load, between the app page and the loads this test makes.
    expect(h.last().loads).toEqual([APP_URL, `${APP_URL}settings`, `${APP_URL}jobs`, 'http://localhost:8123/', 'https://example.com/']);
  });

  it('a question the page cannot answer is an error in the file, and the stage is not reached', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents({ fails: true });
    smoke?.watch(page.contents, WINDOW);
    await page.load(APP_URL);
    expect(h.last().errors).toEqual(["the window's page could not be asked: the page is gone"]);
    expect(h.last().stage).toBe('starting');
  });

  it('the file never holds a secret: nothing of the environment is in it', async () => {
    const h = harness({ [SMOKE_VARIABLE]: FILE, AIM_DESKTOP_SECRET: 'cd'.repeat(32), AIM_PASSWORD: 'hunter2' });
    const smoke = startSmoke(h.deps);
    smoke?.recordApp(FACTS);
    const page = fakeContents();
    smoke?.watch(page.contents, WINDOW);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    const text = h.written.at(-1)?.text ?? '';
    expect(text).not.toContain('cd'.repeat(32));
    expect(text).not.toContain('hunter2');
  });
});

describe('the settings file saved from the window (the desktop shell has to be able to write it)', () => {
  const checked = async (answers: Parameters<typeof fakeContents>[0] = {}) => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents(answers);
    smoke?.watch(page.contents, WINDOW);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    return { h, page, report: h.last() };
  };

  it('opens the Settings page, saves a file without keys through it as the person would, and records its name and size', async () => {
    const { page, report } = await checked();
    expect(report.savedSettingsFile).toEqual({ name: 'aim-settings-2026-12-29.json', bytes: 812 });
    expect(page.asked.slice(-2)).toEqual([OPEN_SETTINGS_SCRIPT, SAVE_SETTINGS_SCRIPT]);
    expect(page.gestures.get(SAVE_SETTINGS_SCRIPT)).toBe(true);
    expect(report.errors).toEqual([]);
  });

  it("keeps the smoke's own navigation to the Settings page out of the events the navigation check judges, though the page is among the loads", async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents({
      onScript: (code, emit) => {
        if (code === PAGE_SCRIPT) return;
        if (code.includes('location.href')) {
          emit('will-frame-navigate', 'https://example.com/aim-smoke-location');
          smoke?.openExternal('https://example.com/aim-smoke-location');
        } else if (code.includes('window.open')) {
          smoke?.openExternal('https://example.com/aim-smoke-open');
        } else if (code.includes('form.submit')) {
          emit('will-frame-navigate', 'https://example.com/aim-smoke-post');
          smoke?.openExternal('https://example.com/aim-smoke-post');
        } else if (code.includes('iframe')) {
          emit('will-frame-navigate', 'https://example.com/aim-smoke-frame');
        }
      },
    });
    smoke?.watch(page.contents, WINDOW);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    const report = h.last();
    const settings = `${APP_URL}settings`;
    expect(report.loads).toContain(settings);
    expect(report.navigation?.events.map((event) => event.url)).not.toContain(settings);
    // The check of scripts/app-checks.mjs that judges the file of a packaged run, as the preflight runs it.
    const { navigationProblems } = (await import(/* @vite-ignore */ pathToFileURL(path.resolve(import.meta.dirname, '../../../scripts/app-checks.mjs')).href)) as { navigationProblems: (report: unknown) => string[] };
    expect(navigationProblems(report)).toEqual([]);
  });

  it('records the name and the size only: nothing of what the file holds', async () => {
    const { h } = await checked({ download: { name: 'aim-settings-2026-12-29.json', bytes: 4096 } });
    expect(Object.keys(h.last().savedSettingsFile ?? {}).sort()).toEqual(['bytes', 'name']);
  });

  it.each(['cancelled', 'interrupted'])('records a download that ended as %s as an error, not as a file', async (state) => {
    const { report } = await checked({ download: { state } });
    expect(report.savedSettingsFile).toEqual({ error: `the download ended as ${state}` });
  });

  it('records that no download finished when the page started none, after the wait and no longer', async () => {
    const { report } = await checked({ download: 'none' });
    expect(report.savedSettingsFile).toEqual({ error: `no download finished within ${SETTINGS_DOWNLOAD_WAIT_MS / 1000} s` });
  });

  it('records that the Settings page did not open, and does not ask the page to save', async () => {
    const { page, report } = await checked({ settingsPage: 'never' });
    expect(report.savedSettingsFile).toEqual({ error: `the Settings page did not open within ${SETTINGS_PAGE_WAIT_MS / 1000} s` });
    expect(page.asked).not.toContain(SAVE_SETTINGS_SCRIPT);
  });

  it('records what the page says when a step of the window was not there, and waits for no download', async () => {
    const { report } = await checked({ saveAnswer: { error: 'the window had no Save button' }, download: 'none' });
    expect(report.savedSettingsFile).toEqual({ error: 'the window had no Save button' });
  });

  it('records a question the page could not answer, and still reaches the stage', async () => {
    const { report } = await checked({
      onScript: (code) => {
        if (code === SAVE_SETTINGS_SCRIPT) throw new Error('the page is gone');
      },
    });
    expect(report.savedSettingsFile).toEqual({ error: 'the page is gone' });
    expect(report.stage).toBe('checked');
  });

  describe('the page script', () => {
    type Result = { clicked?: true; error?: string };
    /** The Settings page as the script reads it: the button, and after it is clicked the window with its two choices. */
    function fakeSettingsPage(options: { buttonOff?: boolean; noChoice?: boolean; noSave?: boolean } = {}) {
      const events: string[] = [];
      let dialog = false;
      const make = (text: string, disabled = false, onClick = () => undefined) => ({
        textContent: `\n  ${text} `,
        disabled,
        click: () => {
          events.push(`click ${text}`);
          onClick();
        },
      });
      const open = make('Save to a file…', options.buttonOff === true, () => {
        dialog = true;
      });
      const document = {
        querySelectorAll: (selector: string) => {
          if (selector === 'button') return [make('Load from a file…'), open];
          if (!dialog) return [];
          if (selector === 'dialog[open] label') return options.noChoice === true ? [] : [make('With passwords and keys, locked with a password'), make('Without passwords and keys')];
          if (selector === 'dialog[open] button[type="submit"]') return options.noSave === true ? [] : [make('Save')];
          return [];
        },
      };
      return { document, events };
    }
    const run = (page: ReturnType<typeof fakeSettingsPage>): Promise<Result> => (runInNewContext(`(${SAVE_SETTINGS_FUNCTION})`, { document: page.document, setTimeout, Date }) as (wait: number) => Promise<Result>)(200);

    it('clicks "Save to a file…", chooses "Without passwords and keys", and presses Save, in that order', async () => {
      const page = fakeSettingsPage();
      await expect(run(page)).resolves.toEqual({ clicked: true });
      expect(page.events).toEqual(['click Save to a file…', 'click Without passwords and keys', 'click Save']);
    });

    it('says which step was not there, and goes no further', async () => {
      const off = fakeSettingsPage({ buttonOff: true });
      await expect(run(off)).resolves.toEqual({ error: 'the button "Save to a file…" did not show, or stayed switched off' });
      expect(off.events).toEqual([]);
      const noChoice = fakeSettingsPage({ noChoice: true });
      await expect(run(noChoice)).resolves.toEqual({ error: 'the window did not offer "Without passwords and keys"' });
      expect(noChoice.events).toEqual(['click Save to a file…']);
      const noSave = fakeSettingsPage({ noSave: true });
      await expect(run(noSave)).resolves.toEqual({ error: 'the window had no Save button' });
    });

    it('is called with its wait and asked for as one expression', () => {
      expect(SAVE_SETTINGS_SCRIPT).toContain(SAVE_SETTINGS_FUNCTION);
      expect(OPEN_SETTINGS_SCRIPT).toBe("location.assign('/settings')");
    });
  });
});

describe('smokeFolder (where the smoke run saves what the page downloads)', () => {
  const file = path.join(path.sep, 'smoke', 'José Müller', 'smoke.json');

  it('is the folder of the smoke file', () => {
    expect(smokeFolder({ [SMOKE_VARIABLE]: file })).toBe(path.resolve(path.dirname(file)));
  });

  it('is an absolute path, also for a smoke file given as a relative one (a save path must be absolute)', () => {
    const folder = smokeFolder({ [SMOKE_VARIABLE]: path.join('runs', 'smoke.json') });
    expect(folder).toBe(path.resolve('runs'));
    expect(path.isAbsolute(folder ?? '')).toBe(true);
    expect(path.isAbsolute(smokeFolder({ [SMOKE_VARIABLE]: 'smoke.json' }) ?? '')).toBe(true);
  });

  it.each([undefined, '', '   '])('is nothing when smoke mode is off (%j)', (value) => {
    expect(smokeFolder({ [SMOKE_VARIABLE]: value })).toBeUndefined();
  });
});

/** A request of the probe as the servers record it. */
const hit = (server: ProbeHit['server'], path: string, header: boolean, host = '127.0.0.1:1', kind = 'api'): ProbeHit => ({ server, path, kind, header, host });

const OUTCOMES = Object.fromEntries(PROBE_KINDS.map((kind) => [kind, 'ok']));

/** What a right probe finds: each kind of call made once, the header wherever the origin is and nowhere else. */
const rightHits = (): ProbeHit[] => [
  hit('origin', '/page', true, '127.0.0.1:1', ''),
  hit('origin', '/redirect', true, '127.0.0.1:1', 'fetch'),
  hit('origin', '/redirect', true, '127.0.0.1:1', 'image'),
  hit('origin', '/redirect', true, '127.0.0.1:1', 'events'),
  hit('origin', '/api', true, '127.0.0.1:1', 'api'),
  hit('origin', '/hop', true, '127.0.0.1:1', 'hop'),
  hit('origin', '/api', true, '127.0.0.1:1', 'hop'),
  hit('origin', '/api', false, 'localhost:1', 'localhost'),
  hit('echo', '/api', false, '127.0.0.1:2', 'port'),
];

const facts = (hits: ProbeHit[], over: Partial<ProbeFacts> = {}): ProbeFacts => ({ hits, foreign: [], truncated: false, finished: true, outcomes: { ...OUTCOMES }, steps: [], ...over });

describe('probeProblems', () => {
  it('is empty when every kind of call was made, the origin always got the header and nothing else did', () => {
    expect(probeProblems(facts(rightHits()))).toEqual([]);
  });

  it('is not empty when the redirect probes never sent their requests: a probe that did nothing is not a probe that found nothing wrong', () => {
    const onlyApi = facts([hit('origin', '/api', true)], { outcomes: {} });
    const problems = probeProblems(onlyApi);
    expect(problems).toContain('the probe origin never saw the fetch request that is redirected to another server');
    expect(problems).toContain('the probe origin never saw the image request that is redirected to another server');
    expect(problems).toContain('the probe origin never saw the events request that is redirected to another server');
    expect(problems).toContain('the probe origin never saw the request that is redirected within the origin (the first hop)');
    expect(problems).toContain('the probe origin never saw the request by the name localhost');
    expect(problems).toContain("the second server never saw the request to another port on 127.0.0.1 (the worker's case)");
    expect(problems).toContain('the probe page\'s localhost call has no outcome: it was not made');
  });

  it('wants the header on both hops of a redirect within the origin', () => {
    const hits = rightHits().map((h) => (h.kind === 'hop' && h.path === '/api' ? { ...h, header: false } : h));
    expect(probeProblems(facts(hits))).toEqual(['the request that is redirected within the origin (the second hop) to the probe origin carried no header']);
  });

  it('names a header that reached the other server, after a redirect or by its port', () => {
    const hits = [...rightHits(), hit('echo', '/echo', true, '127.0.0.1:2', 'image')];
    expect(probeProblems(facts(hits))).toEqual(['the header reached the other server (after a redirect, or by its port): image 127.0.0.1:2']);
    const byPort = rightHits().map((h) => (h.kind === 'port' ? { ...h, header: true } : h));
    expect(probeProblems(facts(byPort))).toEqual(['the header reached the other server (after a redirect, or by its port): port 127.0.0.1:2']);
  });

  it('names a header sent to localhost', () => {
    const hits = rightHits().map((h) => (h.kind === 'localhost' ? { ...h, header: true } : h));
    expect(probeProblems(facts(hits))).toEqual(['the header was sent to localhost: localhost']);
  });

  it('names a probe that did not finish, a request without the run\'s token and a flood', () => {
    expect(probeProblems(facts(rightHits(), { finished: false }))).toEqual(['the header probes did not finish']);
    expect(probeProblems(facts(rightHits(), { foreign: ['GET /api?kind=api'] }))[0]).toMatch(/^requests without the probe's random token reached its servers .*: GET \/api\?kind=api$/);
    expect(probeProblems(facts(rightHits(), { truncated: true }))).toEqual([`more than ${MAX_HITS} requests reached the probe's servers`]);
  });
});

describe('runHeaderProbes: the token that admits hits is not given to localhost', () => {
  it('the call by the name localhost has a token of its own, which admits only that call; the run\'s token is not in it', async () => {
    const probe = fakeProbeWindow();
    await runHeaderProbes(() => probe.window, PROBE_LIMIT_MS);
    const code = probe.ran[0] ?? '';
    const tokenOf = (kind: string): string | undefined => new RegExp(`kind=${kind}&t=([0-9a-f]+)`).exec(code)?.[1];
    const run = tokenOf('api');
    const local = tokenOf('localhost');
    expect(run).toMatch(/^[0-9a-f]{16}$/);
    expect(local).toMatch(/^[0-9a-f]{16}$/);
    expect(local).not.toBe(run);
    for (const kind of ['fetch', 'image', 'events', 'hop', 'port']) expect(tokenOf(kind), kind).toBe(run);
  });

  it('a hit with the localhost token is kept only for the localhost call; for any other kind or path it is a foreign request, and the run\'s own token is still what admits the rest', async () => {
    const probe = fakeProbeWindow({
      during: async (origin, token) => {
        const code = probe.ran[0] ?? '';
        const local = /kind=localhost&t=([0-9a-f]+)/.exec(code)?.[1] ?? '';
        expect(local).not.toBe(token);
        expect((await fetch(`${origin}/api?kind=localhost&t=${local}`)).status).toBe(200);
        expect((await fetch(`${origin}/api?kind=api&t=${local}`)).status).toBe(404);
        expect((await fetch(`${origin}/hop?kind=localhost&t=${local}`)).status).toBe(404);
        expect((await fetch(`${origin}/api?kind=localhost&t=${token}`)).status).toBe(200);
      },
    });
    const result = await runHeaderProbes(() => probe.window, PROBE_LIMIT_MS);
    expect(result.foreign).toEqual(['GET /api?kind=api&t=' + (/kind=localhost&t=([0-9a-f]+)/.exec(probe.ran[0] ?? '')?.[1] ?? ''), 'GET /hop?kind=localhost&t=' + (/kind=localhost&t=([0-9a-f]+)/.exec(probe.ran[0] ?? '')?.[1] ?? '')]);
    expect(result.hits.filter((h) => h.kind === 'localhost')).toHaveLength(2);
  });
});

describe('runHeaderProbes', () => {
  it('makes the secret rule apply to a session of its own, loads the page from the origin and closes everything', async () => {
    const probe = fakeProbeWindow();
    const result = await runHeaderProbes(() => probe.window, PROBE_LIMIT_MS);
    expect(probe.attached).toEqual(['headers', 'received']);
    expect(probe.loaded).toHaveLength(1);
    expect(probe.loaded[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/page\?t=[0-9a-f]{16}$/);
    expect(probe.ran).toHaveLength(1);
    for (const kind of PROBE_KINDS) expect(probe.ran[0], kind).toContain(`kind=${kind}&t=`);
    expect(probe.ran[0]).toContain('http://localhost:');
    expect(result.finished).toBe(true);
    expect(result.outcomes).toEqual({ fetch: 'failed: TypeError', api: 'ok' });
    expect(result.hits).toEqual([{ server: 'origin', path: '/page', kind: '', header: true, host: expect.stringMatching(/^127\.0\.0\.1:\d+$/) }]);
    expect(result.foreign).toEqual([]);
    expect(probe.closed).toHaveBeenCalledTimes(1);
  });

  it('answers the page\'s own requests as the probe needs: a redirect to the second server, one within the origin, and a plain answer', async () => {
    let port = 0;
    const seen: Array<{ kind: string; status: number; location: string | null }> = [];
    const probe = fakeProbeWindow({
      during: async (origin, token) => {
        port = Number(new URL(origin).port);
        for (const [path, kind] of [['/redirect', 'fetch'], ['/hop', 'hop'], ['/api', 'api']]) {
          const res = await fetch(`${origin}${path}?kind=${kind}&t=${token}`, { redirect: 'manual' });
          seen.push({ kind, status: res.status, location: res.headers.get('location') });
        }
      },
    });
    const result = await runHeaderProbes(() => probe.window, PROBE_LIMIT_MS);
    expect(seen[0]).toMatchObject({ kind: 'fetch', status: 302 });
    expect(seen[0]?.location).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/echo\?kind=fetch&t=[0-9a-f]{16}$/);
    expect(seen[1]).toMatchObject({ kind: 'hop', status: 302, location: expect.stringMatching(new RegExp(`^http://127\\.0\\.0\\.1:${port}/api\\?kind=hop&t=`)) });
    expect(seen[2]).toMatchObject({ kind: 'api', status: 200 });
    expect(result.hits.map((h) => `${h.path} ${h.kind}`)).toEqual(['/page ', '/redirect fetch', '/hop hop', '/api api']);
  });

  it('counts a request without the token as foreign and keeps it out of the hits; a request that cannot be read is answered 400 and the probe goes on (an address that made the handler throw)', async () => {
    let status = 0;
    const probe = fakeProbeWindow({
      during: async (origin) => {
        const port = Number(new URL(origin).port);
        expect((await fetch(`${origin}/api?kind=api`)).status).toBe(404);
        status = await rawRequestStatus(port, 'GET http://[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
      },
    });
    const result = await runHeaderProbes(() => probe.window, PROBE_LIMIT_MS);
    expect(result.foreign).toEqual(['GET /api?kind=api', 'GET http://[']);
    expect(result.hits.map((h) => h.path)).toEqual(['/page']);
    expect(status).toBe(404);
    expect(result.finished).toBe(true);
  });

  it('keeps at most MAX_HITS hits and MAX_FOREIGN foreign requests, and says so', async () => {
    const probe = fakeProbeWindow({
      during: async (origin, token) => {
        for (let n = 0; n < MAX_FOREIGN + 5; n++) await fetch(`${origin}/api?n=${n}`);
        for (let n = 0; n < MAX_HITS + 5; n++) await fetch(`${origin}/api?kind=api&t=${token}`);
      },
    });
    const result = await runHeaderProbes(() => probe.window, PROBE_LIMIT_MS);
    expect(result.foreign).toHaveLength(MAX_FOREIGN);
    expect(result.hits).toHaveLength(MAX_HITS);
    expect(result.truncated).toBe(true);
  }, 30_000);

  it('leaves no server listening', async () => {
    const probe = fakeProbeWindow();
    await runHeaderProbes(() => probe.window, PROBE_LIMIT_MS);
    const port = Number(new URL(probe.loaded[0] ?? '').port);
    const refused = await new Promise<boolean>((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port });
      socket.once('connect', () => {
        socket.destroy();
        resolve(false);
      });
      socket.once('error', () => resolve(true));
    });
    expect(refused).toBe(true);
  });

  it('reports a page that cannot be loaded, and still closes everything', async () => {
    const probe = fakeProbeWindow({ loadFails: true });
    const result = await runHeaderProbes(() => probe.window, PROBE_LIMIT_MS);
    expect(result.finished).toBe(false);
    expect(result.outcomes).toEqual({ error: 'ERR_CONNECTION_REFUSED' });
    expect(probe.closed).toHaveBeenCalledTimes(1);
  });

  it('is bounded: a page that never answers is reported as not finished', async () => {
    const probe = fakeProbeWindow({ hang: true });
    const result = await runHeaderProbes(() => probe.window, 50);
    expect(result.finished).toBe(false);
    expect(probe.closed).toHaveBeenCalledTimes(1);
  });
});

/** Sends `text` to `port` as it is (a request no URL parser of ours would make) and answers the status line's code. */
function rawRequestStatus(port: number, text: string): Promise<number> {
  return new Promise<number>((resolve) => {
    let said = '';
    const socket = net.connect({ host: '127.0.0.1', port }, () => socket.write(text));
    socket.on('data', (chunk) => {
      said += chunk.toString('latin1');
    });
    socket.on('close', () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(said)?.[1] ?? 0)));
    socket.on('error', () => resolve(0));
  });
}

describe('what smoke mode does besides writing the file', () => {
  it('says in the main process\'s log that it is on, naming the file', () => {
    const h = harness();
    startSmoke(h.deps);
    expect(h.log).toHaveBeenCalledWith(expect.stringContaining(`AIM_DESKTOP_SMOKE is set: this run writes ${FILE}`));
  });

  it('says nothing and writes nothing when it is off', () => {
    const h = harness({});
    expect(startSmoke(h.deps)).toBeUndefined();
    expect(h.log).not.toHaveBeenCalled();
  });

  it("writes only two settings: the refused key (webPort, which the shell refuses) and openOnCard, which the push probe flips and always puts back", () => {
    const written = [...PAGE_SCRIPT.matchAll(/setSettings\(\{ (\w+):/g)].map((match) => match[1]);
    expect(new Set(written)).toEqual(new Set(['webPort', 'openOnCard']));
    expect(PAGE_SCRIPT).toContain('setSettings({ webPort: 9 })');
    // The last write of the probe is the restore, in a `finally`.
    expect(SETTINGS_PUSH_PROBE.lastIndexOf('setSettings({ openOnCard: result.before })')).toBeGreaterThan(SETTINGS_PUSH_PROBE.indexOf('finally'));
  });

  it('gives no attempt of the page a user gesture it does not need (none needed it when measured)', () => {
    expect(NAV_ACTIONS.filter((a) => a.gesture)).toEqual([]);
  });

  it('writes a file whole: a temporary file, then moved over', async () => {
    const calls: string[] = [];
    await atomicWrite('C:\\x\\smoke.json', 'text', { writeFile: (f, t) => void calls.push(`write ${f} ${t}`), move: (a, b) => Promise.resolve(void calls.push(`move ${a} ${b}`)) });
    expect(calls).toEqual(['write C:\\x\\smoke.json.tmp text', 'move C:\\x\\smoke.json.tmp C:\\x\\smoke.json']);
  });

  it('retries a rename that a scanner refuses for a moment (the shell\'s own renameRetry), and gives up on another error', async () => {
    const attempts: string[] = [];
    let refuse = 2;
    const move = (a: string, b: string): Promise<void> =>
      renameRetry(a, b, {
        rename: (from, to) => {
          attempts.push(`${from} -> ${to}`);
          if (refuse-- > 0) return Promise.reject(Object.assign(new Error('refused'), { code: 'EPERM' }));
          return Promise.resolve();
        },
        wait: () => Promise.resolve(),
      });
    await atomicWrite('C:\\x\\smoke.json', 'text', { writeFile: () => undefined, move });
    expect(attempts).toHaveLength(3);
    const broken = (): Promise<void> => atomicWrite('C:\\x\\smoke.json', 'text', { writeFile: () => undefined, move: () => renameRetry('a', 'b', { rename: () => Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' })), wait: () => Promise.resolve() }) });
    await expect(broken()).rejects.toThrow('gone');
  });

  it('writes the file one write at a time and ends with the latest text: a write that is under way is not overtaken by the next, which waits and takes the newest', async () => {
    const h = harness();
    const done: Array<() => void> = [];
    const texts: string[] = [];
    h.deps.writeFile = (_file, text) => {
      texts.push(text);
      return new Promise<void>((resolve) => done.push(resolve));
    };
    const smoke = startSmoke(h.deps);
    expect(texts).toHaveLength(1);
    smoke?.secondInstance();
    smoke?.secondInstance();
    smoke?.secondInstance();
    expect(texts, 'one write at a time').toHaveLength(1);
    done.shift()?.();
    await flush();
    expect(texts, 'the three changes are one write, of the newest text').toHaveLength(2);
    expect(JSON.parse(texts[1] ?? '{}').secondInstances).toBe(3);
    done.shift()?.();
    await flush();
    expect(texts).toHaveLength(2);
  });

  it('says in the log when a write is refused for good, and goes on with the next', async () => {
    const h = harness();
    let refused = true;
    h.deps.writeFile = () => (refused ? Promise.reject(new Error('EPERM for good')) : Promise.resolve());
    const smoke = startSmoke(h.deps);
    await flush();
    expect(h.log).toHaveBeenCalledWith(expect.stringContaining('could not be written: EPERM for good'));
    refused = false;
    smoke?.secondInstance();
    await flush();
    expect(h.log).toHaveBeenCalledTimes(2);
  });

  it('chooses the opener: the system\'s browser without the recorder, the recorder with it (and then the browser is never asked)', () => {
    const real = vi.fn();
    chooseOpener(undefined, real)('https://example.com/a');
    expect(real).toHaveBeenCalledWith('https://example.com/a');
    const recorder = { openExternal: vi.fn() };
    chooseOpener(recorder, real)('https://example.com/b');
    expect(recorder.openExternal).toHaveBeenCalledWith('https://example.com/b');
    expect(real).toHaveBeenCalledTimes(1);
  });
});

describe('the order and times of the window\'s page events', () => {
  it('a start, a failed load and a finish of the window are kept in order, each with the milliseconds since the recorder began', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents();
    smoke?.watch(page.contents, WINDOW);
    h.tick(5);
    page.startsNavigation(STARTING);
    h.tick(895);
    page.startsNavigation(APP_URL);
    h.tick(1);
    page.failsLoad(STARTING, -3, 'ERR_ABORTED');
    h.tick(599);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    // The Settings page the smoke opens at the end adds a finish of its own after these.
    expect(h.last().pageEvents.slice(0, 4)).toEqual([
      { ms: 5, event: 'start', url: STARTING },
      { ms: 900, event: 'start', url: APP_URL },
      { ms: 901, event: 'fail', url: STARTING, code: -3, description: 'ERR_ABORTED' },
      { ms: 1500, event: 'finish', url: APP_URL },
    ]);
  });

  it('a start of the same document, and a start and a failure of a sub-frame, add nothing', () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents();
    smoke?.watch(page.contents, WINDOW);
    page.startsNavigation(`${APP_URL}#top`, { sameDocument: true });
    page.startsNavigation(`${APP_URL}frame`, { mainFrame: false });
    page.failsLoad(`${APP_URL}frame`, -105, 'ERR_NAME_NOT_RESOLVED', false);
    expect(smoke?.report().pageEvents).toEqual([]);
    expect(h.last().pageEvents).toEqual([]);
  });

  it('a renderer that is gone is kept with its reason and exit code', () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents();
    smoke?.watch(page.contents, WINDOW);
    h.tick(70);
    page.losesRenderer('crashed', -1073741819);
    expect(h.last().pageEvents).toEqual([{ ms: 70, event: 'renderer gone', reason: 'crashed', exitCode: -1073741819 }]);
  });

  it('a Chromium helper process that is gone is kept with its type, its service name, its reason and its exit code', () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    h.tick(17190);
    smoke?.childGone({ type: 'Utility', serviceName: 'network.mojom.NetworkService', reason: 'crashed', exitCode: -1073741819 });
    expect(h.last().pageEvents).toEqual([{ ms: 17190, event: 'process gone', type: 'Utility', name: 'network.mojom.NetworkService', reason: 'crashed', exitCode: -1073741819 }]);
  });

  it('a helper process with no name of its own is kept with the name \'\', and the name field stands in when there is no service name', () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    smoke?.childGone({ type: 'GPU', reason: 'oom', exitCode: 9 });
    smoke?.childGone({ type: 'Utility', name: 'Audio Service', reason: 'killed', exitCode: 1 });
    expect(smoke?.report().pageEvents).toEqual([
      { ms: 0, event: 'process gone', type: 'GPU', name: '', reason: 'oom', exitCode: 9 },
      { ms: 0, event: 'process gone', type: 'Utility', name: 'Audio Service', reason: 'killed', exitCode: 1 },
    ]);
  });

  it('keeps the first PAGE_EVENTS_MAX entries and drops the rest', () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    for (let n = 0; n < PAGE_EVENTS_MAX + 1; n++) {
      h.tick(1);
      smoke?.childGone({ type: 'GPU', reason: 'crashed', exitCode: n });
    }
    const events = smoke?.report().pageEvents ?? [];
    expect(events).toHaveLength(PAGE_EVENTS_MAX);
    expect(events.at(-1)).toMatchObject({ ms: PAGE_EVENTS_MAX, exitCode: PAGE_EVENTS_MAX - 1 });
    expect(h.last().pageEvents).toHaveLength(PAGE_EVENTS_MAX);
  });
});

describe('the reads of the shell\'s own window', () => {
  it('records that there is no menu, the window\'s title, and what the keys did: they arrived, nothing reloaded, DevTools stayed shut', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents();
    smoke?.watch(page.contents, { getTitle: () => 'AIM' });
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    const report = h.last();
    expect(report.menuIsNull).toBe(true);
    expect(report.windowTitle).toBe('AIM');
    expect(report.inputs).toEqual({ delivered: ['f5', 'ctrl+r', 'ctrl+shift+i'], devToolsOpened: false, loadsBefore: 1, loadsAfter: 1, loadStartsBefore: 0, loadStartsAfter: 0 });
    expect(page.sent.map((e) => `${e.type} ${e.keyCode} ${(e.modifiers ?? []).join('+')}`)).toEqual([
      'keyDown F5 ', 'keyUp F5 ', 'keyDown R control', 'keyUp R control', 'keyDown I control+shift', 'keyUp I control+shift',
    ]);
  });

  it('records a menu that exists, a reload that happened and DevTools that opened (so each is a red line, not a silence)', async () => {
    const h = harness();
    h.deps.applicationMenu = () => ({ items: [] });
    const smoke = startSmoke(h.deps);
    const page = fakeContents({ reloadsOnKeys: true, devTools: true });
    smoke?.watch(page.contents, WINDOW);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    expect(h.last().menuIsNull).toBe(false);
    expect(h.last().inputs).toMatchObject({ devToolsOpened: true, loadStartsBefore: 0, loadStartsAfter: 3 });
  });

  it('counts the START of a main-frame load, which is immediate, so a reload that finishes after the wait is still told; and a page that lost its record of the keys gives none, not a failure', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents({ reloadsOnKeys: true, wipesKeys: true });
    smoke?.watch(page.contents, WINDOW);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    expect(h.last().inputs).toMatchObject({ delivered: [], loadStartsAfter: 3 });
    expect(h.last().errors).toEqual([]);
  });

  it('the loads of the attempts to leave are not the keys\': the attempts are counted before the keys are sent', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents({
      onScript: (code) => {
        if (code.includes('location.href')) for (const handler of page.listenersOf('did-start-loading')) handler({ url: 'x' });
      },
    });
    smoke?.watch(page.contents, WINDOW);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    const inputs = h.last().inputs;
    expect(inputs?.loadStartsBefore).toBeGreaterThan(0);
    expect(inputs?.loadStartsAfter).toBe(inputs?.loadStartsBefore);
  });
});

describe('the right-click menu check of the shell\'s own window', () => {
  it('right-clicks the app\'s page after the keys, and records the menus the window made and what they hold', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents({ onRightClick: () => smoke?.menuPopped(['Back', 'Forward', 'Reload']) });
    smoke?.watch(page.contents, WINDOW);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    expect(page.mouse).toEqual([
      { type: 'mouseDown', button: 'right', x: 470, y: 470, clickCount: 1 },
      { type: 'mouseUp', button: 'right', x: 470, y: 470, clickCount: 1 },
    ]);
    expect(h.last().contextMenu).toEqual({ at: [470, 470], popups: [['Back', 'Forward', 'Reload']], clicks: [0], menuMs: [0], under: [MENU_FACTS], events: [], popupErrors: [], raisedBy: 1 });
    expect(h.last().errors).toEqual([]);
  });

  it('gives a menu that comes late the time the board needs, with one click only, and records when it came (a pass costs no more time than the menu does)', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const slept = h.deps.sleep;
    let clicked = false;
    let fired = false;
    let waited = 0;
    h.deps.sleep = async (ms) => {
      await slept(ms);
      if (clicked) waited += ms;
      if (clicked && waited >= 3000 && !fired) {
        fired = true;
        smoke?.menuPopped(['Back', 'Forward', 'Reload']);
      }
    };
    const page = fakeContents({ onRightClick: () => { clicked = true; } });
    smoke?.watch(page.contents, WINDOW);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    expect(MENU_WAIT_MS).toBeGreaterThan(3000);
    expect(page.mouse).toHaveLength(2);
    expect(h.last().contextMenu).toMatchObject({ popups: [['Back', 'Forward', 'Reload']], clicks: [0], menuMs: [3000] });
    expect(waited).toBe(3000);
  });

  it('clicks again when the first click raised no menu within the bound, and records both clicks and the menu the second raised', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    let clicks = 0;
    const page = fakeContents({
      onRightClick: () => {
        clicks += 1;
        if (clicks === 2) smoke?.menuPopped(['Back', 'Forward', 'Reload']);
      },
    });
    smoke?.watch(page.contents, WINDOW);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    expect(page.mouse.map((event) => event.type)).toEqual(['mouseDown', 'mouseUp', 'mouseDown', 'mouseUp']);
    expect(h.last().contextMenu).toMatchObject({ popups: [['Back', 'Forward', 'Reload']], clicks: [0, MENU_WAIT_MS], menuMs: [MENU_WAIT_MS], raisedBy: 2 });
    expect(page.asked.filter((code) => code === MENU_PROBE_SCRIPT)).toHaveLength(2);
  });

  it('says which click raised the first menu: the last one sent before it came, so a menu of the first click that comes after the second was sent is credited to the second, and the times show it', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const slept = h.deps.sleep;
    let clicks = 0;
    let waited = 0;
    let fired = false;
    h.deps.sleep = async (ms) => {
      await slept(ms);
      if (clicks > 0) waited += ms;
      if (clicks === 2 && waited >= MENU_WAIT_MS + 200 && !fired) {
        fired = true;
        smoke?.menuPopped(['Reload']);
      }
    };
    const page = fakeContents({ onRightClick: () => { clicks += 1; } });
    smoke?.watch(page.contents, WINDOW);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    expect(h.last().contextMenu).toMatchObject({ clicks: [0, MENU_WAIT_MS], menuMs: [MENU_WAIT_MS + 200], raisedBy: 2 });
  });

  it('counts the context-menu events the window heard from the first click on (with the time of each), and the menu the shell failed to make, so a click that raised no event, one that raised an event and no menu, and a menu that threw are told apart', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    let clicks = 0;
    const page = fakeContents({
      // An event heard before the right-click (here, while the keys are being set up) is not one of its own.
      onScript: (code) => { if (code === KEY_LISTENER) page.hearsContextMenu(); },
      onRightClick: () => {
        clicks += 1;
        page.hearsContextMenu();
        smoke?.menuFailed('the template is not one Electron takes');
      },
    });
    smoke?.watch(page.contents, WINDOW);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    expect(clicks).toBe(2);
    expect(h.last().contextMenu).toMatchObject({ popups: [], events: [0, MENU_WAIT_MS], popupErrors: ['the template is not one Electron takes', 'the template is not one Electron takes'] });
    expect(h.last().contextMenu?.raisedBy).toBeUndefined();
  });

  it('sends no second click when the menu came during the look that comes before it', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    let clicks = 0;
    let looks = 0;
    const page = fakeContents({
      onScript: (code) => {
        if (code === KEY_LISTENER) page.hearsContextMenu();
        // The first look is before the first click; the menu of that click is late, and comes while the second look is made.
        if (code === MENU_PROBE_SCRIPT && ++looks === 2) smoke?.menuPopped(['Copy']);
      },
      onRightClick: () => {
        clicks += 1;
      },
    });
    smoke?.watch(page.contents, WINDOW);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    expect(looks).toBe(2);
    expect(clicks).toBe(1);
    expect(h.last().contextMenu).toMatchObject({ popups: [['Copy']], clicks: [0] });
  });

  it('keeps only the first line of a menu error, so a stack the shell failed with is not in the record', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents({
      onScript: (code) => { if (code === KEY_LISTENER) page.hearsContextMenu(); },
      onRightClick: () => {
        page.hearsContextMenu();
        smoke?.menuFailed('Invalid template for MenuItem: missing label\n    at Menu.buildFromTemplate (node:electron/js2c/browser_init:2:1)\n    at /home/node/aim/main.js:1:1');
      },
    });
    smoke?.watch(page.contents, WINDOW);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    expect(h.last().contextMenu?.popupErrors).toEqual(['Invalid template for MenuItem: missing label', 'Invalid template for MenuItem: missing label']);
  });

  it('is given the same number of clicks and the same wait each time, and a right click that never raises a menu stays without one, with both clicks and the whole wait recorded', async () => {
    expect(MENU_ATTEMPTS).toBe(2);
    expect(MENU_WAIT_MS).toBe(5000);
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents();
    smoke?.watch(page.contents, WINDOW);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    expect(page.mouse).toHaveLength(2 * MENU_ATTEMPTS);
    expect(h.last().contextMenu).toEqual({ at: [470, 470], popups: [], clicks: [0, MENU_WAIT_MS], menuMs: [], under: [MENU_FACTS, MENU_FACTS], events: [], popupErrors: [] });
  });

  it('asks the page what is at the point before each click, and says so when the page cannot answer', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents({ onScript: (code) => { if (code === MENU_PROBE_SCRIPT) throw new Error('the page is busy'); } });
    smoke?.watch(page.contents, WINDOW);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    expect(h.last().contextMenu?.under).toEqual([{ error: 'the page is busy' }, { error: 'the page is busy' }]);
  });

  it('asks the page, before the click, what is at the point (a look that changes nothing), and says so when the page cannot answer', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents({
      onRightClick: () => smoke?.menuPopped(['Reload']),
      onScript: (code) => {
        if (code === MENU_PROBE_SCRIPT) throw new Error('the page is busy');
      },
    });
    smoke?.watch(page.contents, WINDOW);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    expect(h.last().contextMenu?.under).toEqual([{ error: 'the page is busy' }]);
    expect(h.last().contextMenu?.popups).toEqual([['Reload']]);
    const script = MENU_PROBE_SCRIPT;
    expect(script).toContain(`elementFromPoint(${MENU_POINT[0]}, ${MENU_POINT[1]})`);
    expect(script).not.toMatch(/dispatchEvent|click\(|focus\(|\.value\s*=|innerHTML\s*=/);
  });

  it('gives the probe a bound: a page that does not answer it is recorded as that, and the click is sent all the same (the smoke never hangs on the look)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const h = harness();
      const smoke = startSmoke(h.deps);
      const page = fakeContents({ hangOn: [MENU_PROBE_SCRIPT], onRightClick: () => smoke?.menuPopped(['Reload']) });
      smoke?.watch(page.contents, WINDOW);
      await page.load(APP_URL);
      expect(h.last().stage).not.toBe('checked');
      await vi.advanceTimersByTimeAsync(MENU_PROBE_WAIT_MS);
      await flush();
      expect(h.last().stage).toBe('checked');
      expect(h.last().contextMenu?.under).toEqual([{ error: `the page did not answer within ${MENU_PROBE_WAIT_MS} ms` }]);
      expect(page.mouse).toHaveLength(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('records no menu when the window made none (so it is a red line, not a silence), after waiting a bound that the clock the smoke was given measures', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents();
    smoke?.watch(page.contents, WINDOW);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    expect(h.last().contextMenu).toMatchObject({ at: [470, 470], popups: [] });
  });

  it('does not count a menu made before the right-click as its own', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    smoke?.menuPopped(['Copy']);
    const page = fakeContents();
    smoke?.watch(page.contents, WINDOW);
    await page.load(APP_URL);
    await eventually(() => expect(h.last().stage).toBe('checked'));
    expect(h.last().contextMenu?.popups).toEqual([]);
  });
});

describe("a launch that cannot go on (smoke mode says why, in one line, so the one who reads the output knows the program's own code ran)", () => {
  it('a --quit launch: one line that names the mode, says the exit code, and gives the reason', () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    h.log.mockClear();
    smoke?.launchFailed('quit', "AIM cannot find the user's home folder to keep its data in");
    expect(h.log.mock.calls).toEqual([["aim smoke: the launch cannot go on (AIM.exe --quit) and ends with exit 1: AIM cannot find the user's home folder to keep its data in"]]);
  });

  it('a normal launch: the line says it is the one that shows the message box', () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    h.log.mockClear();
    smoke?.launchFailed('run', 'AIM could not start: the window could not be made');
    expect(h.log.mock.calls).toEqual([['aim smoke: the launch cannot go on (a normal start, which shows a message box) and ends with exit 1: AIM could not start: the window could not be made']]);
  });

  it('the line is one line whatever the reason holds', () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    h.log.mockClear();
    smoke?.launchFailed('run', 'first\r\n  second\n\nthird');
    const line = String(h.log.mock.calls[0]?.[0]);
    expect(line).toBe('aim smoke: the launch cannot go on (a normal start, which shows a message box) and ends with exit 1: first second third');
    expect(line).not.toMatch(/[\r\n]/);
  });
});

describe('a launch that finds the single-instance lock refused (smoke mode says which, so the one who reads the output knows it was not a start that failed)', () => {
  it('says one line: another AIM runs, or one that is ending still holds the profile, and this launch ends with exit 0', () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    h.log.mockClear();
    smoke?.lockRefused();
    expect(h.log.mock.calls).toEqual([['aim smoke: the single-instance lock was refused (another AIM runs, or one that is ending still holds the profile); the next line says what this launch does']]);
  });

  it('is not counted as a second launch that reached this instance (that is the other instance\'s count)', () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    smoke?.lockRefused();
    expect(smoke?.report().secondInstances).toBe(0);
  });

  it('says one line for each thing the refused launch does next (acknowledged, waiting, lock taken, gave up, acknowledged late)', () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    h.log.mockClear();
    smoke?.launchWait({ kind: 'acknowledged' });
    smoke?.launchWait({ kind: 'waiting' });
    smoke?.launchWait({ kind: 'gained', waitedMs: 4200 });
    smoke?.launchWait({ kind: 'gave-up', waitedMs: 90_500 });
    smoke?.launchWait({ kind: 'acknowledged-late', waitedMs: 7_300 });
    const lines = h.log.mock.calls.map(([line]) => String(line));
    expect(lines).toEqual([
      launchWaitLine({ kind: 'acknowledged' }),
      launchWaitLine({ kind: 'waiting' }),
      launchWaitLine({ kind: 'gained', waitedMs: 4200 }),
      launchWaitLine({ kind: 'gave-up', waitedMs: 90_500 }),
      launchWaitLine({ kind: 'acknowledged-late', waitedMs: 7_300 }),
    ]);
    expect(lines.every((line) => line.startsWith('aim smoke: ') && !/[\r\n]/.test(line))).toBe(true);
  });
});

describe('pathFacts: the folders the report names', () => {
  it('names each folder, and says why when the system cannot name one (the report must not be the thing that fails)', () => {
    const facts = pathFacts(['userData', 'pictures', 'home'], (name) => {
      if (name === 'pictures') throw new Error("Failed to get 'pictures' path");
      return `/named/${name}`;
    });
    expect(facts).toEqual({ userData: '/named/userData', pictures: "(the system names none: Failed to get 'pictures' path)", home: '/named/home' });
  });
});

describe('writeSmokeLine: one line, written whole before it returns', () => {
  /** A descriptor that takes `take(call, offered)` bytes of what it is given and keeps what it took; an Error is thrown. */
  const world = (take: (call: number, offered: number) => number | Error = (_call, offered) => offered) => {
    const written: string[] = [];
    const fallen: string[] = [];
    let calls = 0;
    return {
      written,
      fallen,
      calls: () => calls,
      io: {
        write: (bytes: Uint8Array): number => {
          calls += 1;
          const answer = take(calls, bytes.length);
          if (answer instanceof Error) throw answer;
          written.push(Buffer.from(bytes.subarray(0, answer)).toString('utf8'));
          return answer;
        },
        fallback: (text: string): void => {
          fallen.push(text);
        },
      },
    };
  };

  it('writes the line and a line feed with one call, and uses nothing else', () => {
    const w = world();
    writeSmokeLine('aim smoke: José', w.io);
    expect(w.written).toEqual(['aim smoke: José\n']);
    expect(w.fallen).toEqual([]);
  });

  it.each(['EPIPE', 'EBADF'])('a write that throws %s hands the line to the fallback, whole', (code) => {
    const w = world(() => Object.assign(new Error(code), { code }));
    writeSmokeLine('aim smoke: one', w.io);
    expect(w.fallen).toEqual(['aim smoke: one']);
  });

  it('a short write is not taken as done: the rest is written with the next call', () => {
    const w = world((call, offered) => (call === 1 ? 4 : offered));
    writeSmokeLine('aim smoke: one', w.io);
    expect(w.written.join('')).toBe('aim smoke: one\n');
    expect(w.written).toHaveLength(2);
    expect(w.fallen).toEqual([]);
  });

  it('a write that goes on taking nothing ends in the fallback with what was not written, and does not loop for ever', () => {
    const w = world((call) => (call === 1 ? 4 : 0));
    writeSmokeLine('aim smoke: one', w.io);
    expect(w.written[0]).toBe('aim ');
    expect(w.fallen).toEqual(['smoke: one']);
    expect(w.calls()).toBeLessThan(20);
  });

  it('a count that is no whole number is no progress either', () => {
    const w = world(() => Number.NaN);
    writeSmokeLine('aim smoke: one', w.io);
    expect(w.fallen).toEqual(['aim smoke: one']);
    expect(w.calls()).toBeLessThan(20);
  });

  // The 8 is `LINE_WRITES` of smoke.ts: a descriptor that takes one byte a call is given up on after that many calls.
  it('steady progress is capped too: one byte a call, and after the 8th call what is left goes to the fallback', () => {
    const w = world(() => 1);
    writeSmokeLine('aim smoke: one', w.io);
    expect(w.calls()).toBe(8);
    expect(w.written.join('')).toBe('aim smok');
    expect(w.fallen).toEqual(['e: one']);
  });

  it('a fallback that throws does not throw out of the recorder', () => {
    const w = world(() => new Error('EBADF'));
    expect(() => writeSmokeLine('aim smoke: one', { ...w.io, fallback: () => {
      throw new Error('console is closed');
    } })).not.toThrow();
  });

  it('a throw after a short write hands on only what was not written', () => {
    const w = world((call) => (call === 1 ? 4 : new Error('EPIPE')));
    writeSmokeLine('aim smoke: one', w.io);
    expect(w.fallen).toEqual(['smoke: one']);
  });
});

describe('the probe of the settings push, run inside the app page (the pane\'s subscription, proven in the packaged app)', () => {
  /** A bridge as the shell's: `setSettings` changes the document and pushes it to whoever listens; the options break one part of it. */
  function fakeBridge(options: { pushes?: boolean; unsubscribeWorks?: boolean; failOnSet?: number; heardAs?: 'wrong' | 'right' } = {}) {
    const { pushes = true, unsubscribeWorks = true, failOnSet, heardAs = 'right' } = options;
    let document = { webPort: 8000, openOnCard: true, revision: 4 };
    let sets = 0;
    const listeners = new Set<(settings: unknown) => void>();
    return {
      document: () => document,
      getSettings: () => Promise.resolve({ ...document }),
      setSettings: (patch: { openOnCard: boolean }) => {
        sets++;
        if (sets === failOnSet) return Promise.reject(new Error('the shell refused'));
        document = { ...document, ...patch, revision: document.revision + 1 };
        const pushed = { ...document, openOnCard: heardAs === 'wrong' ? !document.openOnCard : document.openOnCard };
        if (pushes) setTimeout(() => listeners.forEach((listener) => listener(pushed)), 1);
        return Promise.resolve({ ...document });
      },
      onSettingsChanged: (listener: (settings: unknown) => void) => {
        listeners.add(listener);
        return () => {
          if (unsubscribeWorks) listeners.delete(listener);
        };
      },
    };
  }
  type Result = { before?: boolean; heard: Array<{ openOnCard: boolean; revision: number }>; late: number; restored: boolean; error?: string };
  const probe = (bridge: unknown): Promise<Result> => (runInNewContext(`(${SETTINGS_PUSH_PROBE})`, { setTimeout, Date }) as (b: unknown, wait: number, quiet: number) => Promise<Result>)(bridge, 300, 40);

  it('hears the flip and the flip back, nothing after the unsubscribe, and leaves openOnCard as it was', async () => {
    const bridge = fakeBridge();
    const result = await probe(bridge);
    expect(result.error).toBeUndefined();
    expect(result.before).toBe(true);
    expect(result.heard.map((push) => push.openOnCard)).toEqual([false, true]);
    expect(result.heard[1]?.revision).toBeGreaterThan(result.heard[0]?.revision ?? Infinity);
    expect(result.late).toBe(0);
    expect(result.restored).toBe(true);
    expect(bridge.document().openOnCard).toBe(true);
  });

  it('leaves it as it was when it was off: it flips on, and back off', async () => {
    const bridge = fakeBridge();
    await bridge.setSettings({ openOnCard: false });
    const result = await probe(bridge);
    expect(result.heard.map((push) => push.openOnCard)).toEqual([true, false]);
    expect(bridge.document().openOnCard).toBe(false);
  });

  it('reports a push that never comes, within its wait, and still restores', async () => {
    const bridge = fakeBridge({ pushes: false });
    const result = await probe(bridge);
    expect(result.heard).toEqual([]);
    expect(result.restored).toBe(true);
    expect(bridge.document().openOnCard).toBe(true);
  });

  it('counts the pushes that come after the unsubscribe', async () => {
    const result = await probe(fakeBridge({ unsubscribeWorks: false }));
    expect(result.late).toBe(2);
  });

  it('reports a push that says something else than what was set (a wrong value is not a push heard)', async () => {
    const result = await probe(fakeBridge({ heardAs: 'wrong' }));
    expect(result.heard.map((push) => push.openOnCard)).toEqual([true, false]);
  });

  it('names a refusal of the shell and still puts openOnCard back', async () => {
    const bridge = fakeBridge({ failOnSet: 2 });
    const result = await probe(bridge);
    expect(result.error).toBe('the shell refused');
    expect(bridge.document().openOnCard).toBe(true);
    expect(result.restored).toBe(true);
  });

  it('is part of the page script, calls only the settings subscription and calls, and never opens the log folder', () => {
    expect(PAGE_SCRIPT).toContain(SETTINGS_PUSH_PROBE);
    expect(PAGE_SCRIPT).toContain('facts.settingsPush');
    expect(SETTINGS_PUSH_PROBE).toContain('onSettingsChanged');
    expect(PAGE_SCRIPT).not.toContain('openLogFolder');
  });
});

describe('the sandbox and the tray, which the Linux smoke judges', () => {
  it('the page script reads the sandbox fact of the bridge (the value the Settings pane shows)', () => {
    expect(PAGE_SCRIPT).toContain('sandboxOff: bridge.sandboxOff');
  });

  it('the report holds what the page\'s bridge said of the sandbox, once the app page was asked: off, on, or nothing when the bridge said none', async () => {
    for (const [said, kept] of [[true, true], [false, false], [undefined, undefined]] as const) {
      const h = harness();
      const smoke = startSmoke(h.deps);
      const page = fakeContents({ page: { ...PAGE, bridge: { ...PAGE.bridge, sandboxOff: said } } });
      smoke?.watch(page.contents, WINDOW);
      await page.load(APP_URL);
      await eventually(() => expect(h.last().stage).toBe('checked'));
      expect(h.last().sandboxOff).toBe(kept);
    }
  });

  it('the tray: made when a tray host answered, "no tray host" when none did, and absent until the shell says', () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    expect(h.last().tray).toBeUndefined();
    smoke?.recordTray(false);
    expect(h.last().tray).toBe('no tray host');
    smoke?.recordTray(true);
    expect(h.last().tray).toBe('made');
  });
});
