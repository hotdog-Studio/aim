// What the shell says about itself to the app smoke (design 6.13, `corepack pnpm preflight:app`). Plain logic: Electron's objects come in as small
// interfaces that the real ones satisfy, the file and the clock as parameters, so every decision is tested on fakes and nothing here loads Electron.
//
// With `AIM_DESKTOP_SMOKE=<file>` set, and only then, the shell writes that file: what it observed of itself and of its window, as DATA. It judges
// nothing; `scripts/preflight-app.mjs` reads the file and requires. With the variable unset `startSmoke` answers `undefined` and the shell runs the
// code it always ran. The mode weakens nothing: it reads (the page's own state route, the window's preferences, the process list), it
// writes only the file the variable names, it opens no link in the user's browser (it records the address that would have opened), and no
// page can reach any of it. The one thing it starts is a probe of the header rule (`runHeaderProbes`): two loopback servers and a hidden window of
// its own session, with a made-up secret, that the real session and the real secret never touch.
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { attachSecret, SECRET_HEADER } from './window.ts';
import type { SessionLike } from './window.ts';

/** The variable that names the file. Blank counts as unset. */
export const SMOKE_VARIABLE = 'AIM_DESKTOP_SMOKE';

/** The file's format number: the script refuses a file it does not know. */
export const SMOKE_FORMAT = 1;

/** How long the header probes may take before they are reported as not finished. */
export const PROBE_LIMIT_MS = 15_000;

/** How long a probe's server may take to close its connections. */
const CLOSE_LIMIT_MS = 3000;

/** The facts about the app, read when the shell is wired (the folders are Electron's answers after the shell has set its own `userData`). */
export interface AppFacts {
  version: string;
  electron: string;
  chrome: string;
  node: string;
  platform: string;
  arch: string;
  packaged: boolean;
  execPath: string;
  resourcesPath: string;
  appPath: string;
  paths: Record<string, string>;
}

/** One of Electron's own processes, as `app.getAppMetrics()` names it. */
export interface ProcessFact {
  pid: number;
  type: string;
  name?: string;
  sandboxed?: boolean;
  integrityLevel?: string;
}

/** A tool as the page's state route reports it (`health.tools`). */
export interface ToolFact {
  name: string;
  found: boolean;
  path: string | null;
  bundled: boolean;
  unavailable: boolean;
}

/** What the app's page showed when it was asked from inside (`PAGE_SCRIPT`). */
export interface PageFacts {
  url: string;
  title: string;
  stateStatus: number;
  hasRequire: boolean;
  hasProcess: boolean;
  bridge: { keys: string[]; version: unknown; platform: unknown; importFolderNote: unknown } | null;
  settings?: unknown;
  settingsError?: string;
  tools?: ToolFact[];
  /** What `setSettings` with a key the page may not change answered. */
  settingsRefused?: string;
  /** What `setSettings({})` answered: it writes the settings file as it is, so it says what a write that fails says. */
  settingsWrite?: string;
  frameBridge: string;
  permissions: Record<string, string>;
  notificationPermission: string;
  directoryPicker: string;
}

/** What one request of a header probe met at a server of the probe. */
export interface ProbeHit {
  server: 'origin' | 'echo';
  path: string;
  kind: string;
  /** Whether the request carried the header (`x-aim-desktop`). */
  header: boolean;
  host: string;
}

/** What the header probes found: every request that reached the probe's servers, and what the page saw. */
export interface ProbeFacts {
  hits: ProbeHit[];
  finished: boolean;
  /** How each call of the probe page ended, by kind (`fetch`, `image`, `events`, `localhost`, `api`). */
  outcomes: Record<string, string>;
  /** Each step the probes reached, in order: a probe that hangs shows where. */
  steps: string[];
}

/** The file's content. */
export interface SmokeReport {
  format: number;
  pid: number;
  startedAt: string;
  /** `starting` until the app's page has been loaded and asked; `checked` after. */
  stage: 'starting' | 'checked';
  app?: AppFacts;
  /** Every main-frame address the window finished loading, in order. */
  loads: string[];
  /** What `typeof window.aimDesktop` said on each of the shell's own pages (`file:`), and the text the page showed (its inline script ran under its CSP, and set text from the address). */
  shellPages: Array<{ url: string; bridge: string; shown: string }>;
  page?: PageFacts;
  processes?: ProcessFact[];
  probes?: ProbeFacts;
  navigation?: NavigationFacts;
  /** The links the shell would have opened in the system's browser (the smoke opens none). */
  openedExternal: string[];
  /** How often a second launch reached this instance. */
  secondInstances: number;
  /** A check of the smoke itself that threw: the script fails on any. */
  errors: string[];
}

/** The window's `webContents` as the smoke uses it. */
export interface SmokeContents {
  getURL: () => string;
  executeJavaScript: (code: string, userGesture?: boolean) => Promise<unknown>;
  on(event: 'did-finish-load', listener: () => void): unknown;
  on(event: NavigationEventName, listener: (details: { url: string }) => void): unknown;
}

/** The three events with which Electron tells a navigation of the window before it happens (the guard of window.ts listens to the same ones). */
export type NavigationEventName = 'will-navigate' | 'will-frame-navigate' | 'will-redirect';

/** One such event: its name and the address it was for. */
export interface NavigationEvent {
  event: NavigationEventName;
  url: string;
}

/** What one attempt of the app's page to leave its origin did: the links the shell would have opened, the events fired, and where the window stood after. */
export interface NavigationAction {
  name: string;
  opened: string[];
  events: NavigationEvent[];
  url: string;
}

/** What the navigation probes found: each attempt, and every event the window fired from the start (the shell's own loads must fire none of them). */
export interface NavigationFacts {
  actions: NavigationAction[];
  events: NavigationEvent[];
}

/** A window the probes may use: its own session, hidden, and closed when they are done. */
export interface ProbeWindow {
  session: SessionLike;
  load: (url: string) => Promise<void>;
  run: (code: string) => Promise<unknown>;
  close: () => void;
}

export interface SmokeDeps {
  env: NodeJS.ProcessEnv;
  pid: number;
  now: () => Date;
  /** Writes the file whole, so a reader never sees half of it (a temporary file and a rename). */
  writeFile: (file: string, text: string) => void;
  /** Where a failure of the smoke itself is said (the main process's log). */
  log: (line: string) => void;
  /** Electron's `app.getAppMetrics()`. */
  metrics: () => ProcessFact[];
  /** A hidden window on a session of its own, for the header probes. */
  makeProbeWindow: () => ProbeWindow;
  /** Waits `ms` milliseconds. */
  sleep: (ms: number) => Promise<void>;
}

export interface Smoke {
  /** The facts about the app, once its folders are known. */
  recordApp: (facts: AppFacts) => void;
  /** Follows the window: what it loads and what the page says of itself. */
  watch: (contents: SmokeContents) => void;
  /** Another launch found the lock taken. */
  secondInstance: () => void;
  /** Stands in for the system's browser: records the address. */
  openExternal: (url: string) => void;
  /** The report as it stands now (for a test). */
  report: () => SmokeReport;
}

/** The page's own questions, run inside the app's page: one expression that answers with the facts as JSON-safe data. */
export const PAGE_SCRIPT = `(async () => {
  const facts = { url: location.href, title: document.title, hasRequire: typeof require !== 'undefined', hasProcess: typeof process !== 'undefined' };
  const bridge = window.aimDesktop;
  facts.bridge = bridge ? { keys: Object.keys(bridge).sort(), version: bridge.version, platform: bridge.platform, importFolderNote: bridge.importFolderNote } : null;
  if (bridge) {
    try { facts.settings = await bridge.getSettings(); } catch (error) { facts.settingsError = String(error && error.message); }
    try { await bridge.setSettings({ webPort: 9 }); facts.settingsRefused = 'accepted'; } catch (error) { facts.settingsRefused = String(error && error.message); }
    try { await bridge.setSettings({}); facts.settingsWrite = 'saved'; } catch (error) { facts.settingsWrite = String(error && error.message); }
  }
  const state = await fetch('/api/state', { credentials: 'same-origin', cache: 'no-store' });
  facts.stateStatus = state.status;
  if (state.ok) {
    const body = await state.json();
    facts.tools = ((body.health && body.health.tools) || []).map((t) => ({ name: t.name, found: t.found === true, path: t.path || null, bundled: t.bundled === true, unavailable: t.unavailable === true }));
  }
  const frame = document.createElement('iframe');
  frame.src = 'about:blank';
  document.body.appendChild(frame);
  facts.frameBridge = typeof frame.contentWindow.aimDesktop;
  frame.remove();
  facts.permissions = {};
  for (const name of ['geolocation', 'notifications', 'camera', 'microphone', 'clipboard-read']) {
    try { facts.permissions[name] = (await navigator.permissions.query({ name })).state; } catch (error) { facts.permissions[name] = 'error: ' + (error && error.name); }
  }
  facts.notificationPermission = typeof Notification === 'undefined' ? 'none' : Notification.permission;
  facts.directoryPicker = typeof window.showDirectoryPicker;
  return facts;
})()`;

/** What the shell's own pages are asked: whether the bridge is there, and what they show. */
export const SHELL_PAGE_SCRIPT = "({ bridge: typeof window.aimDesktop, shown: document.body ? document.body.innerText.slice(0, 600) : '' })";

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Whether `url` is a page of the shell itself (`starting.html`, `failed.html`). */
const isShellPage = (url: string): boolean => url.startsWith('file:');

/** Whether `url` is the app's own page: the web on the loopback address. */
function isAppPage(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1';
  } catch {
    return false;
  }
}

/**
 * The smoke's recorder, or `undefined` when the variable is not set (or blank): the shell then behaves exactly as without this file.
 * The file is written at the start and after each fact, whole each time.
 */
export function startSmoke(deps: SmokeDeps): Smoke | undefined {
  const file = deps.env[SMOKE_VARIABLE];
  if (file === undefined || file.trim() === '') return undefined;
  const report: SmokeReport = {
    format: SMOKE_FORMAT,
    pid: deps.pid,
    startedAt: deps.now().toISOString(),
    stage: 'starting',
    loads: [],
    shellPages: [],
    openedExternal: [],
    secondInstances: 0,
    errors: [],
  };
  const flush = (): void => {
    try {
      deps.writeFile(file, `${JSON.stringify(report, null, 2)}\n`);
    } catch (error) {
      deps.log(`aim smoke: the file ${file} could not be written: ${messageOf(error)}`);
    }
  };
  const fail = (what: string, error: unknown): void => {
    report.errors.push(`${what}: ${messageOf(error)}`);
    flush();
  };
  flush();

  let checking = false;

  async function checkApp(contents: SmokeContents): Promise<void> {
    report.page = (await contents.executeJavaScript(PAGE_SCRIPT)) as PageFacts;
    // Electron's metrics carry memory and CPU figures that change at every look: only what identifies a process and says how it is confined is kept.
    report.processes = deps.metrics().map(({ pid, type, name, sandboxed, integrityLevel }) => ({ pid, type, name, sandboxed, integrityLevel }));
    flush();
    // The probes write into the report as they go, so a probe that hangs shows in the file where it stopped.
    report.probes = { hits: [], finished: false, outcomes: {}, steps: [] };
    await runHeaderProbes(deps.makeProbeWindow, PROBE_LIMIT_MS, report.probes, flush);
    report.navigation = { actions: [], events: navigationEvents };
    await tryToLeave(contents, report.navigation.actions);
    report.stage = 'checked';
    flush();
  }

  /** Every event with which the window was told of a navigation, from the first: the shell's own loads must fire none. */
  const navigationEvents: NavigationEvent[] = [];

  /** Runs each of `NAV_ACTIONS` in the app's page and records what the shell did about it. */
  async function tryToLeave(contents: SmokeContents, actions: NavigationAction[]): Promise<void> {
    for (const action of NAV_ACTIONS) {
      const openedBefore = report.openedExternal.length;
      const eventsBefore = navigationEvents.length;
      await contents.executeJavaScript(action.code, true); // NOSONAR S9382: one attempt at a time, each judged alone
      const end = deps.now().getTime() + NAV_SETTLE_MS;
      while (!(action.opens && report.openedExternal.length > openedBefore) && deps.now().getTime() < end) await deps.sleep(NAV_POLL_MS); // NOSONAR S9382: a poll
      actions.push({ name: action.name, opened: report.openedExternal.slice(openedBefore), events: navigationEvents.slice(eventsBefore), url: contents.getURL() });
      flush();
    }
  }

  async function loaded(contents: SmokeContents): Promise<void> {
    const url = contents.getURL();
    report.loads.push(url);
    flush();
    if (isShellPage(url)) {
      const seen = (await contents.executeJavaScript(SHELL_PAGE_SCRIPT)) as { bridge: unknown; shown: unknown };
      report.shellPages.push({ url, bridge: String(seen.bridge), shown: String(seen.shown) });
      flush();
    } else if (isAppPage(url) && !checking) {
      checking = true;
      await checkApp(contents);
    }
  }

  return {
    recordApp: (facts) => {
      report.app = facts;
      flush();
    },
    watch: (contents) => {
      for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect'] as const) {
        contents.on(event, (details) => navigationEvents.push({ event, url: details.url }));
      }
      contents.on('did-finish-load', () => {
        loaded(contents).catch((error: unknown) => fail('the window\'s page could not be asked', error));
      });
    },
    secondInstance: () => {
      report.secondInstances += 1;
      flush();
    },
    openExternal: (url) => {
      report.openedExternal.push(url);
      flush();
    },
    report: () => report,
  };
}

// ── The navigation probes ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** How long an attempt may take to show its effect: it ends at once when a link was asked to open, and waits this long to see that nothing happened. */
export const NAV_SETTLE_MS = 1500;

/** The pause between two looks at what an attempt did. */
const NAV_POLL_MS = 100;

/** The address every attempt names: a page that does not exist, never opened (the window stops it, and the opener is a recorder). */
const NAV_TARGET = 'https://example.com/aim-smoke-';

/**
 * What the app's page tries to do to leave its origin, one thing at a time. Each is run from inside the page, with a user gesture where a browser asks for one. `opens` is
 * whether the shell must ask for ONE external open of the address (a link the user would click) or none (a frame or a redirect is not the user's doing).
 */
export const NAV_ACTIONS: ReadonlyArray<{ name: string; code: string; opens: boolean }> = [
  { name: 'location to an https address', code: `location.href = '${NAV_TARGET}location'`, opens: true },
  { name: 'window.open of an https address', code: `window.open('${NAV_TARGET}open', '_blank')`, opens: true },
  { name: 'a form posted to another origin', code: `(() => { const form = document.createElement('form'); form.method = 'POST'; form.action = '${NAV_TARGET}post'; document.body.appendChild(form); form.submit(); })()`, opens: true },
  { name: 'an iframe of another origin', code: `(() => { const frame = document.createElement('iframe'); frame.src = '${NAV_TARGET}frame'; document.body.appendChild(frame); })()`, opens: false },
];

// ── The header probes ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The made-up secret of the probes: it protects nothing and is the real secret's opposite in every way. */
const PROBE_SECRET = 'smoke-probe-secret-is-not-a-secret';

/** A server on a free loopback port that hands every request to `handler`; resolves with its port and its close. */
async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port: 0, host: '127.0.0.1' }, () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  // A connection a request left open (a stream the page cut) would keep `close` waiting for ever: every one is ended, and the wait is bounded as well.
  const close = (): Promise<void> =>
    new Promise<void>((resolve) => {
      const bound = setTimeout(resolve, CLOSE_LIMIT_MS);
      server.close(() => {
        clearTimeout(bound);
        resolve();
      });
      server.closeAllConnections();
    });
  return { port, close };
}

/** The kind a probe request names in its query (`?kind=image`). */
const kindOf = (url: string): string => new URL(url, 'http://probe.invalid').searchParams.get('kind') ?? '';

/**
 * Whether the page's calls reached the servers with the header where they must and without it everywhere else. Returns sentences; none when right.
 * Pure: the script and the tests use it on the facts.
 */
export function probeProblems(facts: ProbeFacts): string[] {
  const problems: string[] = [];
  if (!facts.finished) problems.push('the header probes did not finish');
  const api = facts.hits.filter((hit) => hit.server === 'origin' && hit.path === '/api' && !hit.host.startsWith('localhost'));
  if (api.length === 0) problems.push('the probe origin never saw a request to /api');
  if (api.some((hit) => !hit.header)) problems.push('a request to the probe origin carried no header');
  const echoes = facts.hits.filter((hit) => hit.server === 'echo');
  const leaked = echoes.filter((hit) => hit.header);
  const leakedTo = leaked.map((hit) => [hit.kind, hit.host].join(' '));
  if (leaked.length > 0) problems.push(`the header reached the other server after a redirect: ${leakedTo.join(', ')}`);
  const named = facts.hits.filter((hit) => hit.host.startsWith('localhost') && hit.header);
  if (named.length > 0) problems.push(`the header was sent to localhost: ${named.map((hit) => hit.kind).join(', ')}`);
  return problems;
}

/** The page the probe window loads, and the calls it makes: each kind of request the web can make, once. */
const probeCalls = (origin: string, localhost: string): string => `(async () => {
  const outcomes = {};
  const settle = (kind, promise) => promise.then(() => { outcomes[kind] = 'ok'; }, (error) => { outcomes[kind] = 'failed: ' + (error && error.name); });
  await Promise.all([
    settle('fetch', fetch('${origin}/redirect?kind=fetch')),
    settle('api', fetch('${origin}/api?kind=api')),
    settle('localhost', fetch('${localhost}/api?kind=localhost')),
    settle('image', new Promise((resolve, reject) => { const image = new Image(); image.onload = resolve; image.onerror = () => reject(new Error('image')); image.src = '${origin}/redirect?kind=image'; })),
    settle('events', new Promise((resolve, reject) => { const source = new EventSource('${origin}/redirect?kind=events'); source.onopen = () => { source.close(); resolve(); }; source.onerror = () => { source.close(); reject(new Error('events')); }; })),
  ]);
  return outcomes;
})()`;

/**
 * Asks the real Chromium what it does with the header across a redirect, with requests of every kind, in a window of a session of its own whose
 * secret is made up (`attachSecret`, the one function that decides it for the real window): a server plays the app's origin and answers a
 * redirect to a second server that plays any other site, and a third address, `localhost`, plays a host that is not the origin. `limitMs` bounds the whole.
 */
export async function runHeaderProbes(makeWindow: () => ProbeWindow, limitMs: number, facts: ProbeFacts = { hits: [], finished: false, outcomes: {}, steps: [] }, progress: () => void = () => undefined): Promise<ProbeFacts> {
  const reached = (step: string): void => {
    facts.steps.push(step);
    progress();
  };
  const record = (server: ProbeHit['server']) => (req: IncomingMessage, res: ServerResponse): void => {
    const path = new URL(req.url ?? '/', 'http://probe.invalid').pathname;
    facts.hits.push({ server, path, kind: kindOf(req.url ?? ''), header: req.headers[SECRET_HEADER] !== undefined, host: req.headers.host ?? '' });
    const common = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
    if (server === 'origin' && path === '/redirect') {
      res.writeHead(302, { ...common, location: `http://127.0.0.1:${echo.port}/echo?kind=${kindOf(req.url ?? '')}` });
      res.end();
    } else if (path === '/page') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>probe</title>');
    } else {
      res.writeHead(200, { ...common, 'content-type': 'text/event-stream' });
      res.end('data: x\n\n');
    }
  };
  const origin = await listen(record('origin'));
  const echo = await listen(record('echo'));
  reached('the two servers listen');
  const win = makeWindow();
  reached('the probe window is made');
  let lateTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const originUrl = `http://127.0.0.1:${origin.port}`;
    attachSecret(win.session, originUrl, PROBE_SECRET);
    reached('the secret rule is on the probe session');
    const timer = new Promise<'late'>((resolve) => {
      lateTimer = setTimeout(() => resolve('late'), limitMs);
    });
    const probes = (async () => {
      await win.load(`${originUrl}/page`);
      reached('the probe page is loaded');
      facts.outcomes = (await win.run(probeCalls(originUrl, `http://localhost:${origin.port}`))) as Record<string, string>;
      reached('the calls of the page are answered');
      return 'done' as const;
    })();
    facts.finished = (await Promise.race([probes, timer])) === 'done';
  } catch (error) {
    facts.outcomes.error = messageOf(error);
  } finally {
    clearTimeout(lateTimer);
    win.close();
    reached('the probe window is closed');
    await origin.close();
    await echo.close();
    reached('the servers are closed');
  }
  return facts;
}
