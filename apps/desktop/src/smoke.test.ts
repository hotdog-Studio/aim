import net from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { NAV_ACTIONS, NAV_SETTLE_MS, PAGE_SCRIPT, SHELL_PAGE_SCRIPT, PROBE_LIMIT_MS, SMOKE_FORMAT, SMOKE_VARIABLE, probeProblems, runHeaderProbes, startSmoke } from './smoke.ts';
import type { AppFacts, NavigationEventName, PageFacts, ProbeFacts, ProbeHit, ProbeWindow, ProcessFact, SmokeContents, SmokeDeps, SmokeReport } from './smoke.ts';
import { SECRET_HEADER } from './window.ts';
import type { SessionLike } from './window.ts';

const FILE = String.raw`C:\smoke\José Müller\smoke.json`;
const APP_URL = 'http://127.0.0.1:8123/';
const STARTING = 'file:///C:/app/static/starting.html?heading=Starting';
const FAILED = 'file:///C:/app/static/failed.html?heading=x';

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

const PAGE: PageFacts = {
  url: APP_URL,
  title: 'AIM',
  stateStatus: 200,
  hasRequire: false,
  hasProcess: false,
  bridge: { keys: ['getSettings', 'platform', 'version'], version: '1.19.0', platform: 'win32', importFolderNote: null },
  frameBridge: 'undefined',
  permissions: { geolocation: 'denied' },
  notificationPermission: 'denied',
  directoryPicker: 'function',
};

/** The window's contents: it answers what the smoke asks of the page, and `load(url)` plays a finished load. */
function fakeContents(answers: { page?: unknown; bridge?: unknown; fails?: boolean; onScript?: (code: string, emit: (event: NavigationEventName, address: string) => void) => void } = {}) {
  const listeners = new Map<string, Array<(details: { url: string }) => void>>();
  let url = STARTING;
  const asked: string[] = [];
  const emit = (event: NavigationEventName, address: string): void => {
    for (const handler of listeners.get(event) ?? []) handler({ url: address });
  };
  const contents = {
    getURL: () => url,
    executeJavaScript: (code: string) => {
      asked.push(code);
      if (answers.fails === true) return Promise.reject(new Error('the page is gone'));
      answers.onScript?.(code, emit);
      return Promise.resolve(code === PAGE_SCRIPT ? (answers.page ?? PAGE) : (answers.bridge ?? { bridge: 'undefined', shown: 'Starting AIM…' }));
    },
    on: (event: string, handler: (details: { url: string }) => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), handler]);
    },
  } as SmokeContents;
  return {
    contents,
    asked,
    emit,
    load: async (next: string) => {
      url = next;
      for (const handler of listeners.get('did-finish-load') ?? []) handler({ url: next });
      await flush();
    },
  };
}

/** Lets every promise that is ready run, and the ones they make. */
const flush = async (): Promise<void> => {
  for (let round = 0; round < 10; round++) await new Promise<void>((resolve) => setImmediate(resolve));
};

/** A probe window that the test drives: the real servers of the probe are real, the window is not. */
function fakeProbeWindow(options: { loadFails?: boolean; hang?: boolean } = {}) {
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
    run: (code) => {
      ran.push(code);
      return options.hang === true ? new Promise<never>(() => undefined) : Promise.resolve({ fetch: 'failed: TypeError', api: 'ok' });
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
  };
  const last = (): SmokeReport => JSON.parse(written.at(-1)?.text ?? '{}') as SmokeReport;
  return { deps, written, log, last, probe };
}

describe('the variable', () => {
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
    expect(h.last()).toEqual({ format: SMOKE_FORMAT, pid: 4242, startedAt: '2026-11-20T10:00:00.000Z', stage: 'starting', loads: [], shellPages: [], openedExternal: [], secondInstances: 0, errors: [] });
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
    smoke?.watch(page.contents);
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

  it('the app page: asked once from inside, the processes taken, the probes run, the stage reached', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents();
    smoke?.watch(page.contents);
    await page.load(APP_URL);
    await vi.waitFor(() => expect(h.last().stage).toBe('checked'));
    const report = h.last();
    expect(report.page).toEqual(PAGE);
    // The figures that change at every look are left out; what says how a process is confined stays.
    expect(report.processes).toEqual([{ pid: 4242, type: 'Browser' }, { pid: 4300, type: 'Tab', sandboxed: true, integrityLevel: 'untrusted' }]);
    expect(report.probes?.finished).toBe(true);
    expect(report.probes?.steps.at(-1)).toBe('the servers are closed');
    expect(report.probes?.hits.map((hit) => `${hit.server} ${hit.path}`)).toEqual(['origin /page']);
    expect(page.asked).toEqual([PAGE_SCRIPT, ...NAV_ACTIONS.map((a) => a.code)]);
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
    smoke?.watch(page.contents);
    await page.load(APP_URL);
    await vi.waitFor(() => expect(h.last().stage).toBe('checked'));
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
    expect(page.asked.slice(1)).toEqual(NAV_ACTIONS.map((a) => a.code));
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
      onScript: (code) => {
        if (code.includes('location.href')) smoke?.openExternal('https://example.com/aim-smoke-location');
      },
    });
    smoke?.watch(page.contents);
    await page.load(APP_URL);
    await vi.waitFor(() => expect(h.last().stage).toBe('checked'));
    const waited = sleeps.reduce((sum, ms) => sum + ms, 0);
    // Three attempts open nothing here (window.open, the form, the frame) and wait the whole bound; the first opens at once and waits for nothing.
    expect(waited).toBeGreaterThanOrEqual(3 * NAV_SETTLE_MS);
    expect(waited).toBeLessThan(4 * NAV_SETTLE_MS);
  });

  it('the shell loads of its own fire no navigation event, so the file has none', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents();
    smoke?.watch(page.contents);
    await page.load(STARTING);
    await page.load(APP_URL);
    await vi.waitFor(() => expect(h.last().stage).toBe('checked'));
    expect(h.last().navigation?.events).toEqual([]);
  });

  it('a second load of the app page is not asked again, a new load of another origin is not the app', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents();
    smoke?.watch(page.contents);
    await page.load(APP_URL);
    await vi.waitFor(() => expect(h.last().stage).toBe('checked'));
    await page.load(`${APP_URL}jobs`);
    await page.load('http://localhost:8123/');
    await page.load('https://example.com/');
    expect(page.asked).toEqual([PAGE_SCRIPT, ...NAV_ACTIONS.map((a) => a.code)]);
    expect(h.last().loads).toEqual([APP_URL, `${APP_URL}jobs`, 'http://localhost:8123/', 'https://example.com/']);
  });

  it('a question the page cannot answer is an error in the file, and the stage is not reached', async () => {
    const h = harness();
    const smoke = startSmoke(h.deps);
    const page = fakeContents({ fails: true });
    smoke?.watch(page.contents);
    await page.load(APP_URL);
    expect(h.last().errors).toEqual(["the window's page could not be asked: the page is gone"]);
    expect(h.last().stage).toBe('starting');
  });

  it('the file never holds a secret: nothing of the environment is in it', async () => {
    const h = harness({ [SMOKE_VARIABLE]: FILE, AIM_DESKTOP_SECRET: 'cd'.repeat(32), AIM_PASSWORD: 'hunter2' });
    const smoke = startSmoke(h.deps);
    smoke?.recordApp(FACTS);
    const page = fakeContents();
    smoke?.watch(page.contents);
    await page.load(APP_URL);
    await vi.waitFor(() => expect(h.last().stage).toBe('checked'));
    const text = h.written.at(-1)?.text ?? '';
    expect(text).not.toContain('cd'.repeat(32));
    expect(text).not.toContain('hunter2');
  });
});

/** A request of the probe as the servers record it. */
const hit = (server: ProbeHit['server'], path: string, header: boolean, host = '127.0.0.1:1', kind = 'api'): ProbeHit => ({ server, path, kind, header, host });
const facts = (hits: ProbeHit[], finished = true): ProbeFacts => ({ hits, finished, outcomes: {}, steps: [] });

describe('probeProblems', () => {
  it('is empty when the origin always got the header and nothing else did', () => {
    expect(probeProblems(facts([hit('origin', '/page', true), hit('origin', '/api', true), hit('origin', '/api', false, 'localhost:1', 'localhost'), hit('echo', '/echo', false)]))).toEqual([]);
  });

  it('is empty when the redirect never left (the echo saw no request at all)', () => {
    expect(probeProblems(facts([hit('origin', '/api', true), hit('origin', '/redirect', true)]))).toEqual([]);
  });

  it('names a header that reached the other server after a redirect', () => {
    expect(probeProblems(facts([hit('origin', '/api', true), hit('echo', '/echo', true, '127.0.0.1:2', 'image')]))).toEqual(['the header reached the other server after a redirect: image 127.0.0.1:2']);
  });

  it('names a header sent to localhost', () => {
    expect(probeProblems(facts([hit('origin', '/api', true), hit('origin', '/api', true, 'localhost:1', 'localhost')]))).toEqual(['the header was sent to localhost: localhost']);
  });

  it('names an origin that did not get the header, a probe that never reached the origin and one that did not finish', () => {
    expect(probeProblems(facts([hit('origin', '/api', false)]))).toEqual(['a request to the probe origin carried no header']);
    expect(probeProblems(facts([], false))).toEqual(['the header probes did not finish', 'the probe origin never saw a request to /api']);
  });
});

describe('runHeaderProbes', () => {
  it('makes the secret rule apply to a session of its own, loads the page from the origin and closes everything', async () => {
    const probe = fakeProbeWindow();
    const result = await runHeaderProbes(() => probe.window, PROBE_LIMIT_MS);
    expect(probe.attached).toEqual(['headers', 'received']);
    expect(probe.loaded).toHaveLength(1);
    expect(probe.loaded[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/page$/);
    expect(probe.ran).toHaveLength(1);
    expect(probe.ran[0]).toContain('/redirect?kind=image');
    expect(probe.ran[0]).toContain('http://localhost:');
    expect(result.finished).toBe(true);
    expect(result.outcomes).toEqual({ fetch: 'failed: TypeError', api: 'ok' });
    expect(result.hits).toEqual([{ server: 'origin', path: '/page', kind: '', header: true, host: expect.stringMatching(/^127\.0\.0\.1:\d+$/) }]);
    expect(probe.closed).toHaveBeenCalledTimes(1);
  });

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
