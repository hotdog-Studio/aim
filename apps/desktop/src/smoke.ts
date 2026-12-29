// What the shell says about itself to the app smoke (`corepack pnpm preflight:app`). Plain logic: Electron's objects come in as small
// interfaces that the real ones satisfy, the file and the clock as parameters, so every decision is tested on fakes and nothing here loads Electron.
//
// With `AIM_DESKTOP_SMOKE=<file>` set, and only then, the shell writes that file: what it observed of itself and of its window, as DATA. It judges
// nothing; `scripts/preflight-app.mjs` reads the file and requires. With the variable unset `startSmoke` answers `undefined` and the shell runs the
// code it always ran. The rule of the mode: observe, write the one file, and act only on what the shell itself made (its own loopback servers, an
// in-memory session, its own window) and on calls the page could make itself; nothing that changes the user's files. So: it reads (the page's own
// state route, the window's menu, title and input, the process list); it opens no link in the user's browser (it records the address that would have
// opened); the header probes (`runHeaderProbes`) run two loopback servers and a hidden window of an in-memory session with a made-up secret, and
// answer only requests that carry their own random token; the page is asked to try to leave its origin; the Settings page is asked to save a settings file
// without keys, which the window writes into the folder of the smoke file itself (a file the shell made, with no dialog). It never calls anything that writes a
// setting. It is switched on by one variable, and says so in the main process's log.
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { LaunchMode } from './boot.ts';
import { childName } from './child-gone.ts';
import type { ChildGoneDetails } from './child-gone.ts';
import { launchWaitLine } from './relaunch.ts';
import type { LaunchWaitEvent } from './relaunch.ts';
import { attachSecret, SECRET_HEADER } from './window.ts';
import type { SessionLike } from './window.ts';

/** The variable that names the file. Blank counts as unset. */
export const SMOKE_VARIABLE = 'AIM_DESKTOP_SMOKE';

/** Whether smoke mode is on in `env`: the variable names a file (blank counts as unset). Anything that must not run during the app smoke test asks this. */
export function smokeIsOn(env: NodeJS.ProcessEnv): boolean {
  const file = env[SMOKE_VARIABLE];
  return file !== undefined && file.trim() !== '';
}

/** The folder of the smoke file, when smoke mode is on: where the window saves the one file the page downloads (`guardDownloads` of window.ts, in its folder place). */
export function smokeFolder(env: NodeJS.ProcessEnv): string | undefined {
  const file = env[SMOKE_VARIABLE];
  return file !== undefined && smokeIsOn(env) ? path.resolve(path.dirname(file)) : undefined;
}

/** The file's format number: the script refuses a file it does not know. */
export const SMOKE_FORMAT = 1;

/** How long the app's page is given to open the Settings page when the smoke asks for it. */
export const SETTINGS_PAGE_WAIT_MS = 15_000;

/** How long the Settings page is given to show each step of the save (its button, its window with the choice, its Save button), counted inside the page. */
export const SETTINGS_STEP_WAIT_MS = 20_000;

/** How long the window is given to finish the download after the page pressed Save. */
export const SETTINGS_DOWNLOAD_WAIT_MS = 15_000;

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
  /** Whether the page's own status strip reads "Service ok" (its stream once it has connected, the server-rendered state before). */
  serviceOk?: boolean;
  /** When the worker answered later than the web: how many more times the state was asked and how long the shell waited (absent when the first answer was the worker's). */
  stateAsks?: number;
  stateWaitedMs?: number;
  hasRequire: boolean;
  hasProcess: boolean;
  bridge: { keys: string[]; version: unknown; platform: unknown; importFolderNote: unknown; sandboxOff?: unknown } | null;
  settings?: unknown;
  settingsError?: string;
  tools?: ToolFact[];
  /**
   * Whether the worker's tools report (`health.tools`) held at least one tool when the wait for the worker ended. False: the report had not come, or had failed (the worker's log says which),
   * within STATE_WAIT_MS; it is not "no tool was found", which is a report with every tool listed as missing.
   */
  toolsReportCame?: boolean;
  /** What `setSettings` with a key the page may not change answered. */
  settingsRefused?: string;
  /** What the page heard of the settings changing, through the subscription of its bridge (`SETTINGS_PUSH_PROBE`). */
  settingsPush?: SettingsPushFacts;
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
  /** Requests that reached a probe server without the run's random token (another program, or another account, on this PC), as `METHOD /path`; at most `MAX_FOREIGN`. */
  foreign: string[];
  /** More hits came than `MAX_HITS`: the rest were not kept. */
  truncated: boolean;
  finished: boolean;
  /** How each call of the probe page ended, by kind (`PROBE_KINDS`). */
  outcomes: Record<string, string>;
  /** Each step the probes reached, in order: a probe that hangs shows where. */
  steps: string[];
}

/** How many page events the report keeps: the first ones, which are the ones that say how a start went wrong. */
export const PAGE_EVENTS_MAX = 100;

/** One thing that happened to the window's pages or to Chromium's processes, with the milliseconds since the recorder began. */
export type PageEvent =
  /** The main frame began to navigate (a navigation within the same document is not one). */
  | { ms: number; event: 'start'; url: string }
  /** The main frame's load failed (`url` is the address that failed). */
  | { ms: number; event: 'fail'; url: string; code: number; description: string }
  /** The window finished loading a page (`url` is the window's address then). */
  | { ms: number; event: 'finish'; url: string }
  /** The window's renderer process ended. */
  | { ms: number; event: 'renderer gone'; reason: string; exitCode: number }
  /** One of Chromium's other processes ended (the GPU process, the network service). */
  | { ms: number; event: 'process gone'; type: string; name: string; reason: string; exitCode: number };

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
  /** What happened to the window's pages and to Chromium's processes, in order, with times: the first `PAGE_EVENTS_MAX`. */
  pageEvents: PageEvent[];
  /** What `typeof window.aimDesktop` said on each of the shell's own pages (`file:`), and the text the page showed (its inline script ran under its CSP, and set text from the address). */
  shellPages: Array<{ url: string; bridge: string; shown: string }>;
  page?: PageFacts;
  /** What the page's bridge says of Chromium's sandbox (`sandboxOff`, the value the Settings pane shows), copied once the app page was asked; absent when the bridge said none. */
  sandboxOff?: boolean;
  /** What the shell did about the tray: made when a tray host answered, else none (Linux desktops without one; Windows always has a tray). Absent until the shell has asked. */
  tray?: 'made' | 'no tray host';
  processes?: ProcessFact[];
  probes?: ProbeFacts;
  navigation?: NavigationFacts;
  /** `Menu.getApplicationMenu() === null`: there is no menu, so no shortcut of one. */
  menuIsNull?: boolean;
  /** The window's own title (the page's title replaces it unless the shell stops that). */
  windowTitle?: string;
  /** Ctrl+R, F5 and Ctrl+Shift+I sent to the page: what the page saw arrive, whether DevTools opened, and how many loads the window made meanwhile. */
  inputs?: { delivered: string[]; devToolsOpened: boolean; loadsBefore: number; loadsAfter: number; loadStartsBefore: number; loadStartsAfter: number };
  /**
   * A right-click sent to the app's page: where, and the menus the window made for it (each as its item labels; the smoke shows none). With them what a missing or slow menu needs to be told apart by, every time in milliseconds after the first click:
   * `clicks` (when each click was sent), `menuMs` (when each menu came), `raisedBy` (which click the first menu is credited to: the last one sent before it came), `events` (when the window heard a `context-menu` event: an event with no menu after it is a menu the shell
   * did not make, no event is a click the page never took), `popupErrors` (the menus the shell could not make, with the error Electron gave), and `under` (what the page said was at the point just before each click, or why it said nothing).
   */
  contextMenu?: { at: [number, number]; popups: string[][]; clicks: number[]; menuMs: number[]; raisedBy?: number; events: number[]; popupErrors: string[]; under: Array<MenuFacts | { error: string }> };
  /**
   * The settings file the Settings page saved through the window, as the desktop shell's download handling wrote it into the folder of this file: its name and its size in bytes (never what it holds),
   * or why none was saved. It is what shows on every platform build that the window can save a file.
   */
  savedSettingsFile?: { name: string; bytes: number } | { error: string };
  /** The links the shell would have opened in the system's browser (the smoke opens none). */
  openedExternal: string[];
  /** How often a second launch reached this instance. */
  secondInstances: number;
  /** A check of the smoke itself that threw: the script fails on any. */
  errors: string[];
}

/** What the page says of the point the right-click lands on (read, never changed): the element there, the page's size and state, and how much of it is selected. */
export interface MenuFacts {
  element: { tag: string; id: string; className: string; editable: boolean; link: boolean } | null;
  viewport: [number, number];
  visibility: string;
  focused: boolean;
  ready: string;
  selection: number;
}

/** A download of the window, as the smoke watches it. */
export interface SmokeDownload {
  getFilename: () => string;
  getReceivedBytes: () => number;
  once(event: 'done', listener: (event: unknown, state: string) => void): unknown;
}

/** The window's `webContents` as the smoke uses it. */
export interface SmokeContents {
  getURL: () => string;
  /** The window's session: the smoke only listens for the downloads the window makes. */
  session: { on(event: 'will-download', listener: (event: unknown, item: SmokeDownload) => void): unknown };
  executeJavaScript: (code: string, userGesture?: boolean) => Promise<unknown>;
  isDevToolsOpened: () => boolean;
  sendInputEvent: (event: { type: 'keyDown' | 'keyUp'; keyCode: string; modifiers?: Array<'control' | 'shift'> } | { type: 'mouseDown' | 'mouseUp'; button: 'right'; x: number; y: number; clickCount: number }) => void;
  on(event: 'did-finish-load' | 'did-start-loading' | 'context-menu', listener: () => void): unknown;
  on(event: NavigationEventName, listener: (details: { url: string }) => void): unknown;
  on(event: 'did-start-navigation', listener: (details: { url: string; isMainFrame: boolean; isSameDocument: boolean }) => void): unknown;
  on(event: 'did-fail-load', listener: (event: unknown, errorCode: number, errorDescription: string, validatedURL: string, isMainFrame: boolean) => void): unknown;
  on(event: 'render-process-gone', listener: (event: unknown, details: { reason: string; exitCode: number }) => void): unknown;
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
  /** Writes the file whole, so a reader never sees half of it (`atomicWrite`). May answer a promise: the smoke writes one at a time. */
  writeFile: (file: string, text: string) => void | Promise<void>;
  /** Where a failure of the smoke itself is said (the main process's log). */
  log: (line: string) => void;
  /** Electron's `app.getAppMetrics()`. */
  metrics: () => ProcessFact[];
  /** A hidden window on a session of its own, for the header probes. */
  makeProbeWindow: () => ProbeWindow;
  /** Waits `ms` milliseconds. */
  sleep: (ms: number) => Promise<void>;
  /** Electron's `Menu.getApplicationMenu()`. */
  applicationMenu: () => unknown;
}

/** The part of the window the smoke reads: its own title. */
export interface SmokeWindow {
  getTitle: () => string;
}

/**
 * The two things a file needs written whole: a file made beside it, and moved over it. `move` is the shell's own retrying rename (`renameRetry` of rename-retry.ts, the one
 * file of the shell that may call the file system's rename): the gate's script reads the file while it is rewritten, and a scanner that holds the new one refuses the move for a moment.
 */
export interface AtomicIo {
  writeFile: (file: string, text: string) => void | Promise<void>;
  move: (from: string, to: string) => Promise<void>;
}

/** Writes `text` to `file` so that a reader never sees half of it: to `<file>.tmp`, then moved over. */
export async function atomicWrite(file: string, text: string, io: AtomicIo): Promise<void> {
  await io.writeFile(`${file}.tmp`, text);
  await io.move(`${file}.tmp`, file);
}

/** What opens a link of the page: the system's browser, or, in smoke mode, the recorder that opens nothing. */
export function chooseOpener(smoke: Pick<Smoke, 'openExternal'> | undefined, real: (url: string) => void): (url: string) => void {
  return smoke === undefined ? real : (url) => smoke.openExternal(url);
}

export interface Smoke {
  /** The facts about the app, once its folders are known. */
  recordApp: (facts: AppFacts) => void;
  /** Follows the window: what it loads and what the page says of itself. */
  watch: (contents: SmokeContents, window: SmokeWindow) => void;
  /** Another launch found the lock taken. */
  secondInstance: () => void;
  /** One of Chromium's helper processes ended (the app's `child-process-gone`): kept in the page events with its time. */
  childGone: (details: ChildGoneDetails) => void;
  /** The launch cannot go on and ends with exit 1 (a plan that cannot be made, a folder that cannot be prepared, a shell that cannot be set up): one line in the log says which launch and why. */
  launchFailed: (mode: LaunchMode, message: string) => void;
  /** This launch found the single-instance lock refused: one line in the log says so (a running AIM, or one that is ending, holds the profile); `launchWait` says what it did next. */
  lockRefused: () => void;
  /** What the refused launch did next (the running AIM acknowledged it, it waits for an AIM that is ending, it took the lock, it gave up): one line each. */
  launchWait: (event: LaunchWaitEvent) => void;
  /** What the shell found out about the tray host before it built itself: a tray is made only when one answered. */
  recordTray: (hostAnswered: boolean) => void;
  /** Stands in for the system's browser: records the address. */
  openExternal: (url: string) => void;
  /** Stands in for the native right-click menu: records the labels of its items (the smoke shows none, which would wait for a person). */
  menuPopped: (labels: string[]) => void;
  /** The native menu could not be made (Electron refused the template, or the popup threw): the first line of the error's message, kept for the right-click's record. The error itself goes on to the window's own handler. */
  menuFailed: (message: string) => void;
  /** The report as it stands now (for a test). */
  report: () => SmokeReport;
}

/**
 * What the push of the settings looked like from inside the page (`SETTINGS_PUSH_PROBE`): the value of `openOnCard` before, each push the page heard while it was subscribed (the
 * value it carried and its sequence number), how many it heard after it had unsubscribed and flipped the switch once more, and whether `openOnCard` was left as it was.
 */
export interface SettingsPushFacts {
  before?: boolean;
  heard: Array<{ openOnCard: unknown; revision: unknown }>;
  late: number;
  restored: boolean;
  error?: string;
}

/** How long the page waits for each push of the probe, and how long it listens for one that should not come. */
export const PUSH_WAIT_MS = 5000;
export const PUSH_QUIET_MS = 600;

/**
 * The proof, from the app's own page, that the preload's real subscription works (`ipcRenderer.on` behind `window.aimDesktop.onSettingsChanged`, and a function crossing the context
 * bridge both ways): it subscribes, flips `openOnCard` and waits for the push, flips it back and waits for the second, unsubscribes, flips and restores once more and listens for a third that
 * must not come, and always leaves `openOnCard` as it was. It never calls `openLogFolder` (that would open Explorer on the shared build desktop). One function expression that takes the bridge,
 * how long to wait for a push and how long to listen for one that must not come; it answers a `SettingsPushFacts`.
 */
export const SETTINGS_PUSH_PROBE = `(async (bridge, waitMs, quietMs) => {
  const result = { heard: [], late: 0, restored: false };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const heardAtLeast = async (count) => {
    const end = Date.now() + waitMs;
    while (result.heard.length < count && Date.now() < end) await sleep(25);
  };
  let stop = () => undefined;
  try {
    const first = await bridge.getSettings();
    result.before = first.openOnCard;
    stop = bridge.onSettingsChanged((settings) => {
      // A push of a document the probe already read (an earlier change, delivered late) is not the probe's.
      if (!(settings.revision > first.revision)) return;
      result.heard.push({ openOnCard: settings.openOnCard, revision: settings.revision });
    });
    await bridge.setSettings({ openOnCard: !result.before });
    await heardAtLeast(1);
    await bridge.setSettings({ openOnCard: result.before });
    await heardAtLeast(2);
    stop();
    const counted = result.heard.length;
    await bridge.setSettings({ openOnCard: !result.before });
    await bridge.setSettings({ openOnCard: result.before });
    await sleep(quietMs);
    result.late = result.heard.length - counted;
  } catch (error) {
    result.error = String(error && error.message);
  } finally {
    stop();
    if (result.before !== undefined) {
      try {
        result.restored = (await bridge.setSettings({ openOnCard: result.before })).openOnCard === result.before;
      } catch (error) {
        result.error = result.error || String(error && error.message);
      }
    }
  }
  return result;
})`;

/** The page's own questions, run inside the app's page: one expression that answers with the facts as JSON-safe data. */
export const PAGE_SCRIPT = String.raw`(async () => {
  const facts = { url: location.href, title: document.title, hasRequire: typeof require !== 'undefined', hasProcess: typeof process !== 'undefined' };
  const bridge = window.aimDesktop;
  facts.bridge = bridge ? { keys: Object.keys(bridge).sort(), version: bridge.version, platform: bridge.platform, importFolderNote: bridge.importFolderNote, sandboxOff: bridge.sandboxOff } : null;
  if (bridge) {
    try { facts.settings = await bridge.getSettings(); } catch (error) { facts.settingsError = String(error && error.message); }
    try { await bridge.setSettings({ webPort: 9 }); facts.settingsRefused = 'accepted'; } catch (error) { facts.settingsRefused = String(error && error.message); }
    try { facts.settingsPush = await (${SETTINGS_PUSH_PROBE})(bridge, ${PUSH_WAIT_MS}, ${PUSH_QUIET_MS}); } catch (error) { facts.settingsPush = { heard: [], late: 0, restored: false, error: String(error && error.message) }; }
  }
  const state = await fetch('/api/state', { credentials: 'same-origin', cache: 'no-store' });
  facts.stateStatus = state.status;
  if (state.ok) {
    const body = await state.json();
    facts.tools = ((body.health && body.health.tools) || []).map((t) => ({ name: t.name, found: t.found === true, path: t.path || null, bundled: t.bundled === true, unavailable: t.unavailable === true }));
  }
  facts.serviceOk = /service\s*ok/i.test(document.body ? document.body.innerText : '');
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

/**
 * The page's state again, for a worker that answered later than the web (the web is healthy once the database is migrated; the worker listens after it has loaded its drop-ins): the
 * same call the page makes, and whether the page's own status strip reads "Service ok" (case does not matter, whatever the stylesheet does to it). The strip shows its stream once the
 * page's event hub has connected, which the hub brings about by retrying every few seconds; until the hub has reached the worker it shows the state the server rendered the page with
 * (Dashboard.tsx falls back to `serviceOk` until then), so a page that loaded while the worker was late reads "down" until the hub connects.
 */
export const STATE_SCRIPT = String.raw`(async () => {
  const facts = {};
  const state = await fetch('/api/state', { credentials: 'same-origin', cache: 'no-store' });
  facts.stateStatus = state.status;
  if (state.ok) {
    const body = await state.json();
    facts.tools = ((body.health && body.health.tools) || []).map((t) => ({ name: t.name, found: t.found === true, path: t.path || null, bundled: t.bundled === true, unavailable: t.unavailable === true }));
  }
  facts.serviceOk = /service\s*ok/i.test(document.body ? document.body.innerText : '');
  return facts;
})()`;

/**
 * How long the shell waits, from the page's load, for the worker's first answer and the page's status strip to read "Service ok", asking the state every STATE_POLL_MS. The worker's start (its drop-ins, the
 * recovery of what a hard end left) is CPU work after the database is migrated, and the web answers its health route at that point: on a 2-core VM several times slower than the PC this
 * was written on, the worker comes later than the page. 60 s is far beyond that gap (the event hub's own retry is 10 s at most) and still ends a page that never recovers.
 */
export const STATE_WAIT_MS = 60_000;
const STATE_POLL_MS = 500;

/** Opens the Settings page, inside the app's own origin. */
export const OPEN_SETTINGS_SCRIPT = "location.assign('/settings')";

/**
 * What a person does to save a settings file without keys, done from inside the Settings page: wait for the button "Save to a file…" (switched on), click it, choose "Without
 * passwords and keys", press Save. One function expression that takes how long to wait for each step and answers `{ clicked: true }` or `{ error }` that says which step was not there.
 */
export const SAVE_SETTINGS_FUNCTION = `async (waitMs) => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const found = async (look) => {
    const end = Date.now() + waitMs;
    let element = look();
    while (!element && Date.now() < end) {
      await sleep(50);
      element = look();
    }
    return element;
  };
  const named = (selector, text) => () => Array.from(document.querySelectorAll(selector)).find((element) => element.textContent.trim() === text && !element.disabled);
  const open = await found(named('button', 'Save to a file…'));
  if (!open) return { error: 'the button "Save to a file…" did not show, or stayed switched off' };
  open.click();
  const choice = await found(named('dialog[open] label', 'Without passwords and keys'));
  if (!choice) return { error: 'the window did not offer "Without passwords and keys"' };
  choice.click();
  const save = await found(named('dialog[open] button[type="submit"]', 'Save'));
  if (!save) return { error: 'the window had no Save button' };
  save.click();
  return { clicked: true };
}`;

/** The save, as one expression for `executeJavaScript` (run as if the person had just clicked). */
export const SAVE_SETTINGS_SCRIPT = `(${SAVE_SETTINGS_FUNCTION})(${SETTINGS_STEP_WAIT_MS})`;

/** What the shell's own pages are asked: whether the bridge is there, and what they show. */
export const SHELL_PAGE_SCRIPT = "({ bridge: typeof window.aimDesktop, shown: document.body ? document.body.innerText.slice(0, 600) : '' })";

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What a launch that cannot go on says in smoke mode: which launch, that it ends with exit 1, and the reason, on one line (the reason's own line breaks become spaces). */
export function launchFailedLine(mode: LaunchMode, message: string): string {
  const launch = mode === 'quit' ? 'AIM.exe --quit' : 'a normal start, which shows a message box';
  return `aim smoke: the launch cannot go on (${launch}) and ends with exit 1: ${message.replaceAll(/\s+/g, ' ').trim()}`;
}

/** What a launch says in smoke mode when the single-instance lock is refused: a running AIM, or one that is being ended and still holds the profile; the line after it (`launchWaitLine`) says which. */
export const LOCK_REFUSED_LINE =
  'aim smoke: the single-instance lock was refused (another AIM runs, or one that is ending still holds the profile); the next line says what this launch does';

/**
 * The folders the report names, each as the system names it. A folder the system cannot name (Electron's `app.getPath` throws) is told as such: the report is an observer and
 * never the reason a launch fails.
 */
export function pathFacts(names: readonly string[], getPath: (name: string) => string): Record<string, string> {
  return Object.fromEntries(
    names.map((name) => {
      try {
        return [name, getPath(name)];
      } catch (error) {
        return [name, `(the system names none: ${messageOf(error)})`];
      }
    }),
  );
}

/** How many writes one line may take: a descriptor that takes it in pieces finishes in a few; one that keeps taking nothing is given up on. */
const LINE_WRITES = 8;

/** The two ways a smoke-mode line is written: a write to the standard error's descriptor that says how many bytes it took (`fs.writeSync(2, …)`), and `console.error`. */
export interface LineWriters {
  write: (bytes: Uint8Array) => number;
  fallback: (text: string) => void;
}

/**
 * Writes one smoke-mode line, with its line feed, and returns when it is written: `write` is a synchronous write to descriptor 2 that reports how many bytes it took, so a short write
 * is not taken as done (the rest is written with the next call, up to LINE_WRITES calls), and one that throws (EPIPE, EBADF: no descriptor, a closed pipe) or takes nothing hands what was
 * not written to `fallback`, the text without its line feed. What this adds to `console.error` is that count and that fallback: on Windows `console.error` to a pipe is already a
 * synchronous write, so the order against `app.exit` (which ends the process at once) was already kept there. No run has yet shown this line arriving from the built program's failure path.
 */
export function writeSmokeLine(line: string, io: LineWriters): void {
  let rest = Buffer.from(`${line}\n`);
  for (let writes = 0; rest.length > 0 && writes < LINE_WRITES; writes++) {
    let took: number;
    try {
      took = io.write(rest);
    } catch {
      break;
    }
    if (!Number.isInteger(took) || took < 1) break;
    rest = rest.subarray(took);
  }
  if (rest.length === 0) return;
  try {
    io.fallback(rest.toString('utf8').replace(/\n$/, ''));
  } catch {
    // A line that nothing can carry is lost: it must not stop the launch that is ending.
  }
}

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
  if (file === undefined || !smokeIsOn(deps.env)) return undefined;
  const began = deps.now();
  const report: SmokeReport = {
    format: SMOKE_FORMAT,
    pid: deps.pid,
    startedAt: began.toISOString(),
    stage: 'starting',
    loads: [],
    pageEvents: [],
    shellPages: [],
    openedExternal: [],
    secondInstances: 0,
    errors: [],
  };
  deps.log(`aim smoke: AIM_DESKTOP_SMOKE is set: this run writes ${file} and opens no link of the page in the system's browser`);
  // One write at a time (they share a temporary file): a change that comes while one is under way waits, and the writes that wait are one, of the newest text.
  let writing = false;
  let waiting: string | undefined;
  const say = (error: unknown): void => deps.log(`aim smoke: the file ${file} could not be written: ${messageOf(error)}`);
  const write = (text: string): void => {
    let result: void | Promise<void>;
    try {
      result = deps.writeFile(file, text);
    } catch (error) {
      say(error);
      return;
    }
    // A writer that is done when it returns (a plain function) leaves nothing under way.
    if (!(result instanceof Promise)) return;
    writing = true;
    result
      .catch(say)
      .finally(() => {
        writing = false;
        const next = waiting;
        waiting = undefined;
        if (next !== undefined) write(next);
      });
  };
  const flush = (): void => {
    const text = `${JSON.stringify(report, null, 2)}\n`;
    if (writing) waiting = text;
    else write(text);
  };
  const fail = (what: string, error: unknown): void => {
    report.errors.push(`${what}: ${messageOf(error)}`);
    flush();
  };
  flush();
  /** Keeps one page event (the first `PAGE_EVENTS_MAX` only): `ms` is the clock's milliseconds since the recorder began. */
  const keepPageEvent = (entry: PageEvent): void => {
    if (report.pageEvents.length < PAGE_EVENTS_MAX) report.pageEvents.push(entry);
  };
  const sinceStart = (): number => deps.now().getTime() - began.getTime();
  const recordPageEvent = (entry: PageEvent): void => {
    keepPageEvent(entry);
    flush();
  };

  let checking = false;
  let windowOf: SmokeWindow | undefined;

  /**
   * The worker may answer later than the web: the first ask of `/api/state` is then a 503 and the page's stream is not yet connected, and both mend by themselves. The state is asked
   * again, up to STATE_WAIT_MS, until the worker answers, the page shows the service up and the worker's tools report holds a tool (its first health check may end after it begins to answer); the page's facts then hold the late answer and how long it took, and `toolsReportCame` says whether the report came. A page that never
   * recovers keeps its last answer, which the gate's script judges.
   */
  async function waitForWorker(contents: SmokeContents, page: PageFacts): Promise<void> {
    // The worker's first tools report is taken by its first health check, which may end after the worker begins to answer: a state with an empty list is a report not yet there.
    const reported = (): boolean => (page.tools?.length ?? 0) > 0;
    const ready = (): boolean => page.stateStatus === 200 && page.serviceOk === true && reported();
    if (ready()) {
      page.toolsReportCame = true;
      return;
    }
    const began = deps.now().getTime();
    let asks = 0;
    while (!ready() && deps.now().getTime() - began < STATE_WAIT_MS) {
      await deps.sleep(STATE_POLL_MS); // NOSONAR S9382: a poll
      Object.assign(page, (await contents.executeJavaScript(STATE_SCRIPT)) as Partial<PageFacts>); // NOSONAR S9382: a poll
      asks += 1;
    }
    page.toolsReportCame = reported();
    page.stateAsks = asks;
    page.stateWaitedMs = deps.now().getTime() - began;
  }

  async function checkApp(contents: SmokeContents): Promise<void> {
    report.page = (await contents.executeJavaScript(PAGE_SCRIPT)) as PageFacts;
    const sandboxOff = report.page.bridge?.sandboxOff;
    if (typeof sandboxOff === 'boolean') report.sandboxOff = sandboxOff;
    await waitForWorker(contents, report.page);
    // Electron's metrics carry memory and CPU figures that change at every look: only what identifies a process and says how it is confined is kept.
    report.processes = deps.metrics().map(({ pid, type, name, sandboxed, integrityLevel }) => ({ pid, type, name, sandboxed, integrityLevel }));
    flush();
    // The probes write into the report as they go, so a probe that hangs shows in the file where it stopped.
    report.probes = { hits: [], foreign: [], truncated: false, finished: false, outcomes: {}, steps: [] };
    await runHeaderProbes(deps.makeProbeWindow, PROBE_LIMIT_MS, report.probes, flush);
    report.menuIsNull = deps.applicationMenu() === null;
    report.windowTitle = windowOf?.getTitle();
    report.navigation = { actions: [], events: navigationEvents };
    await tryToLeave(contents, report.navigation.actions);
    // The keys come after the attempts to leave: input the page is sent is trusted input, and a key can give it a user activation, which the attempts must not have had.
    report.inputs = await sendKeys(contents);
    // The right-click comes after the keys, so what the keys did is not mixed with a menu's.
    report.contextMenu = await rightClick(contents);
    // The Settings page saves a file through the window last: it leaves the page the other checks looked at, and the smoke's own navigation to it (a main-frame
    // navigation like any other, told to the window's events and then a load) is not the shell's to be judged: what is judged is the list as it stands here.
    report.navigation.events = navigationEvents.slice();
    report.savedSettingsFile = await saveSettingsFile(contents);
    report.stage = 'checked';
    flush();
  }

  /** What the window's downloads ended as, in order: a name and a size, or why one did not complete. */
  const downloaded: Array<{ name: string; bytes: number } | { error: string }> = [];

  /** Waits until `done()` or `ms` have passed on the clock the smoke has; true when `done()` was. */
  async function waitUntil(done: () => boolean, ms: number): Promise<boolean> {
    const end = deps.now().getTime() + ms;
    while (!done() && deps.now().getTime() < end) await deps.sleep(NAV_POLL_MS); // NOSONAR S9382: a poll
    return done();
  }

  /**
   * Opens the Settings page and saves a settings file without keys through it, as the person would, then waits for the window's download to end. The shell saves it into the folder of
   * this smoke file with no dialog (`smokeFolder`), so the answer is its name and its size, or the step that failed. Never throws: the other checks of the run stand without it.
   */
  async function saveSettingsFile(contents: SmokeContents): Promise<NonNullable<SmokeReport['savedSettingsFile']>> {
    try {
      const before = downloaded.length;
      await contents.executeJavaScript(OPEN_SETTINGS_SCRIPT);
      const opened = await waitUntil(() => new URL(contents.getURL()).pathname === '/settings', SETTINGS_PAGE_WAIT_MS);
      if (!opened) return { error: `the Settings page did not open within ${SETTINGS_PAGE_WAIT_MS / 1000} s` };
      const pressed = (await contents.executeJavaScript(SAVE_SETTINGS_SCRIPT, true)) as { clicked?: boolean; error?: string };
      if (pressed.clicked !== true) return { error: pressed.error ?? 'the page did not press Save' };
      const ended = await waitUntil(() => downloaded.length > before, SETTINGS_DOWNLOAD_WAIT_MS);
      return ended ? (downloaded[before] as NonNullable<SmokeReport['savedSettingsFile']>) : { error: `no download finished within ${SETTINGS_DOWNLOAD_WAIT_MS / 1000} s` };
    } catch (error) {
      return { error: messageOf(error) };
    }
  }

  /** Every event with which the window was told of a navigation, from the first: the shell's own loads must fire none. */
  const navigationEvents: NavigationEvent[] = [];
  /** How many times the window began to load (a reload begins at once; it finishes later). */
  let loadStarts = 0;

  /** Sends Ctrl+R, F5 and Ctrl+Shift+I to the page; the page says which keys reached it (so a silence is not a key that never arrived). */
  async function sendKeys(contents: SmokeContents): Promise<NonNullable<SmokeReport['inputs']>> {
    await contents.executeJavaScript(KEY_LISTENER);
    const loadsBefore = report.loads.length;
    const loadStartsBefore = loadStarts;
    for (const key of KEYS) {
      contents.sendInputEvent({ type: 'keyDown', keyCode: key.keyCode, modifiers: key.modifiers });
      contents.sendInputEvent({ type: 'keyUp', keyCode: key.keyCode, modifiers: key.modifiers });
    }
    await deps.sleep(KEYS_SETTLE_MS);
    // A page that reloaded has lost what it recorded: it answers nothing, which is "none arrived", and the starts of loads (counted at once, not when they end) say it reloaded.
    const delivered = ((await contents.executeJavaScript('window.__aimSmokeKeys')) as string[] | undefined) ?? [];
    return { delivered, devToolsOpened: contents.isDevToolsOpened(), loadsBefore, loadsAfter: report.loads.length, loadStartsBefore, loadStartsAfter: loadStarts };
  }

  /** The menus the window made, as the labels of their items, in order, and the time each came (the clock's milliseconds). */
  const popups: string[][] = [];
  const popupTimes: number[] = [];
  /** When the window heard a `context-menu` event (the clock's milliseconds), and the messages of the menus the shell could not make. */
  const eventTimes: number[] = [];
  const popupFailures: string[] = [];

  /** What the page says is at `MENU_POINT`: the probe only reads, and it is given `MENU_PROBE_WAIT_MS` to answer. A page that cannot answer, or does not in time, is recorded as that, so the record is never missing for it and the smoke never waits on it. */
  async function lookAtPoint(contents: SmokeContents): Promise<MenuFacts | { error: string }> {
    try {
      const answer = await answerWithin(Promise.resolve(contents.executeJavaScript(MENU_PROBE_SCRIPT)), MENU_PROBE_WAIT_MS);
      return answer === undefined ? { error: `the page did not answer within ${MENU_PROBE_WAIT_MS} ms` } : (answer.value as MenuFacts);
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Right-clicks the app's page at `MENU_POINT` and records the menus the window made for it. A click is given `MENU_WAIT_MS` to make its first menu and the wait ends at once on the menu, so a pass costs the menu's own time;
   * a click that made none is sent once more (`MENU_ATTEMPTS` clicks at most). What is known of a right-click that raised no menu on a slow board is only that none came inside the first bound; whether the click was lost or the menu was late is
   * not known, and the record is there to decide it: when each click was sent, when the window heard a `context-menu` event and when each menu came, what the shell's menu failed with, and what the page said was at the point before each click.
   */
  async function rightClick(contents: SmokeContents): Promise<NonNullable<SmokeReport['contextMenu']>> {
    const before = popups.length;
    const [x, y] = MENU_POINT;
    const under = [await lookAtPoint(contents)];
    const start = deps.now().getTime();
    const eventsFrom = eventTimes.length;
    const failuresFrom = popupFailures.length;
    const clicks: number[] = [];
    for (let attempt = 0; attempt < MENU_ATTEMPTS && popups.length === before; attempt++) {
      if (attempt > 0) {
        under.push(await lookAtPoint(contents)); // NOSONAR S9382: one look before each click
        // The menu of the click before may come while the page is looked at: no second click is sent for a menu that is there.
        if (popups.length !== before) break;
      }
      clicks.push(deps.now().getTime() - start);
      for (const type of ['mouseDown', 'mouseUp'] as const) contents.sendInputEvent({ type, button: 'right', x, y, clickCount: 1 });
      const end = deps.now().getTime() + MENU_WAIT_MS;
      while (popups.length === before && deps.now().getTime() < end) await deps.sleep(NAV_POLL_MS); // NOSONAR S9382: a poll
    }
    const menuMs = popupTimes.slice(before).map((time) => time - start);
    const raisedBy = menuMs.length === 0 ? undefined : clicks.filter((sent) => sent <= menuMs[0]).length || 1;
    return { at: [x, y], popups: popups.slice(before), clicks, menuMs, ...(raisedBy === undefined ? {} : { raisedBy }), events: eventTimes.slice(eventsFrom).map((time) => time - start), popupErrors: popupFailures.slice(failuresFrom), under };
  }

  /** Runs each of `NAV_ACTIONS` in the app's page and records what the shell did about it. */
  async function tryToLeave(contents: SmokeContents, actions: NavigationAction[]): Promise<void> {
    for (const action of NAV_ACTIONS) {
      const openedBefore = report.openedExternal.length;
      const eventsBefore = navigationEvents.length;
      await contents.executeJavaScript(action.code, action.gesture); // NOSONAR S9382: one attempt at a time, each judged alone
      const end = deps.now().getTime() + NAV_SETTLE_MS;
      while (!(action.opens && report.openedExternal.length > openedBefore) && deps.now().getTime() < end) await deps.sleep(NAV_POLL_MS); // NOSONAR S9382: a poll
      actions.push({ name: action.name, opened: report.openedExternal.slice(openedBefore), events: navigationEvents.slice(eventsBefore), url: contents.getURL() });
      flush();
    }
  }

  async function loaded(contents: SmokeContents): Promise<void> {
    const url = contents.getURL();
    keepPageEvent({ ms: sinceStart(), event: 'finish', url });
    report.loads.push(url);
    flush();
    if (isShellPage(url)) {
      const seen = (await contents.executeJavaScript(SHELL_PAGE_SCRIPT)) as { bridge: unknown; shown: unknown };
      // The window may have moved on to another page while the question was asked: the answer is then that page's, and the next load records its own.
      if (contents.getURL() !== url) return;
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
    watch: (contents, window) => {
      windowOf = window;
      for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect'] as const) {
        contents.on(event, (details) => navigationEvents.push({ event, url: details.url }));
      }
      contents.on('did-start-loading', () => {
        loadStarts += 1;
      });
      // Only watched (the window's own handler decides where the file goes): what a download ended as is the record of the save.
      contents.session.on('will-download', (_event, item) => {
        const name = item.getFilename();
        item.once('done', (_done, state) => {
          downloaded.push(state === 'completed' ? { name, bytes: item.getReceivedBytes() } : { error: `the download ended as ${state}` });
        });
      });
      // Only counted (the window's own handler makes the menu): how often the window heard a right-click is part of the right-click's record.
      contents.on('context-menu', () => {
        eventTimes.push(deps.now().getTime());
      });
      contents.on('did-start-navigation', (details) => {
        if (details.isMainFrame && !details.isSameDocument) recordPageEvent({ ms: sinceStart(), event: 'start', url: details.url });
      });
      contents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
        if (isMainFrame) recordPageEvent({ ms: sinceStart(), event: 'fail', url, code, description });
      });
      contents.on('render-process-gone', (_event, details) => {
        recordPageEvent({ ms: sinceStart(), event: 'renderer gone', reason: details.reason, exitCode: details.exitCode });
      });
      contents.on('did-finish-load', () => {
        loaded(contents).catch((error: unknown) => fail('the window\'s page could not be asked', error));
      });
    },
    secondInstance: () => {
      report.secondInstances += 1;
      flush();
    },
    childGone: (details) => {
      recordPageEvent({ ms: sinceStart(), event: 'process gone', type: details.type, name: childName(details), reason: details.reason, exitCode: details.exitCode });
    },
    recordTray: (hostAnswered) => {
      report.tray = hostAnswered ? 'made' : 'no tray host';
      flush();
    },
    launchFailed: (mode, message) => deps.log(launchFailedLine(mode, message)),
    lockRefused: () => deps.log(LOCK_REFUSED_LINE),
    launchWait: (event) => deps.log(launchWaitLine(event)),
    openExternal: (url) => {
      report.openedExternal.push(url);
      flush();
    },
    menuPopped: (labels) => {
      popups.push(labels);
      popupTimes.push(deps.now().getTime());
    },
    menuFailed: (message) => {
      // The first line only: an error's later lines are its stack, with the paths of this machine.
      popupFailures.push(message.split(/\r?\n/).find((line) => line.trim() !== '')?.trim() ?? '');
    },
    report: () => report,
  };
}

/** What a question to the page answered, or nothing when it had not answered in `ms` (the timer is cleared either way: nothing is left running). The question itself is left to settle by itself. */
async function answerWithin(question: Promise<unknown>, ms: number): Promise<{ value: unknown } | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, ms, undefined);
  });
  try {
    return await Promise.race([question.then((value) => ({ value })), late]);
  } finally {
    clearTimeout(timer);
  }
}

// ── The navigation probes ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** How long an attempt may take to show its effect: it ends at once when a link was asked to open, and waits this long to see that nothing happened. */
export const NAV_SETTLE_MS = 1500;

/** The pause between two looks at what an attempt did. */
const NAV_POLL_MS = 100;

/** The address every attempt names: a page that does not exist, never opened (the window stops it, and the opener is a recorder). */
const NAV_TARGET = 'https://example.com/aim-smoke-';

/**
 * What the app's page tries to do to leave its origin, one thing at a time, from inside the page. `opens` is whether the shell must ask for ONE external open of the address
 * (a link the user would click) or none (a frame or a redirect is not the user's doing). `gesture` is whether the attempt is run as if the user had just clicked: only an
 * attempt that a browser refuses without one gets it (a transient activation lets any hook the page set on `window.open` or `form.submit` do more, and the clipboard write is
 * a permission the window allows); none of the four needed it when measured, so none has it.
 */
export const NAV_ACTIONS: ReadonlyArray<{ name: string; code: string; opens: boolean; gesture: boolean }> = [
  { name: 'location to an https address', code: `location.href = '${NAV_TARGET}location'`, opens: true, gesture: false },
  { name: 'window.open of an https address', code: `window.open('${NAV_TARGET}open', '_blank')`, opens: true, gesture: false },
  { name: 'a form posted to another origin', code: `(() => { const form = document.createElement('form'); form.method = 'POST'; form.action = '${NAV_TARGET}post'; document.body.appendChild(form); form.submit(); })()`, opens: true, gesture: false },
  { name: 'an iframe of another origin', code: `(() => { const frame = document.createElement('iframe'); frame.src = '${NAV_TARGET}frame'; document.body.appendChild(frame); })()`, opens: false, gesture: false },
];

/** The keys sent to the page: the ones the menu's accelerators would have answered (reload, DevTools). */
const KEYS: ReadonlyArray<{ keyCode: string; modifiers: Array<'control' | 'shift'> }> = [
  { keyCode: 'F5', modifiers: [] },
  { keyCode: 'R', modifiers: ['control'] },
  { keyCode: 'I', modifiers: ['control', 'shift'] },
];

/** Where the smoke right-clicks the app's page: inside the smoke's window (1280 by 800; a window of the 480 by 480 minimum would end above it). Whatever is there, the menu it makes must hold only the menu's own items. */
export const MENU_POINT: readonly [number, number] = [470, 470];

/**
 * How long one right-click is given to make a menu, and how many clicks are sent when it made none. The wait ends on the menu, so a machine that is quick pays nothing for the bound; it is set for a slow one: a slow board did not make a menu inside
 * 1.5 seconds, and whether that click was lost or its menu was late is not known (the record says which next time). The second click is for a click that was lost.
 */
export const MENU_WAIT_MS = 5000;
export const MENU_ATTEMPTS = 2;

/** How long the page is given to answer the look at the point, before each click: a page that does not answer is recorded as that and the click is sent all the same. */
export const MENU_PROBE_WAIT_MS = 3000;

/** What the page says of the point the right-click lands on, asked before each click (it reads the page and changes nothing). */
export const MENU_PROBE_SCRIPT = `(() => { const hit = document.elementFromPoint(${MENU_POINT[0]}, ${MENU_POINT[1]}); const element = hit === null ? null : { tag: hit.tagName, id: String(hit.id).slice(0, 40), className: (typeof hit.className === 'string' ? hit.className : '').slice(0, 80), editable: hit.isContentEditable === true || /^(INPUT|TEXTAREA|SELECT)$/.test(hit.tagName), link: hit.closest('a[href]') !== null }; return { element, viewport: [window.innerWidth, window.innerHeight], visibility: document.visibilityState, focused: document.hasFocus(), ready: document.readyState, selection: String(window.getSelection()).length }; })()`;

/** How long the keys are given to show an effect (a reload would add a load; DevTools would open). */
export const KEYS_SETTLE_MS = 700;

/** What the page records of the keys that reach it, so the check can tell "nothing happened" from "nothing arrived". */
export const KEY_LISTENER = `(() => { window.__aimSmokeKeys = []; window.addEventListener('keydown', (e) => window.__aimSmokeKeys.push((e.ctrlKey ? 'ctrl+' : '') + (e.shiftKey ? 'shift+' : '') + e.key.toLowerCase()), true); })()`;

// ── The header probes ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The made-up secret of the probes: it protects nothing and is the real secret's opposite in every way. */
const PROBE_SECRET = 'smoke-probe-secret-is-not-a-secret';

/** The most hits and foreign requests the probes keep: another account on this PC can send requests to the servers (they listen on the loopback address) and must not grow the file without end. */
export const MAX_HITS = 200;
export const MAX_FOREIGN = 20;

/** The kinds of call the probe page makes, each with its own outcome and its own hits. */
export const PROBE_KINDS = ['fetch', 'image', 'events', 'api', 'hop', 'localhost', 'port'] as const;

/** Only used to read a request's path and query: the address is never opened (the loopback one, which no one else can answer for). */
const PROBE_BASE = 'http://127.0.0.1';

/** The facts of a run that has not begun: nothing seen, nothing finished. */
const noFacts = (): ProbeFacts => ({ hits: [], foreign: [], truncated: false, finished: false, outcomes: {}, steps: [] });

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

/**
 * Whether the page's calls reached the servers with the header where they must and without it everywhere else, and whether each kind of call was made at all (a probe that
 * never sent its request must not read as a probe that found nothing wrong). Returns sentences; none when right. Pure: the script and the tests use it on the facts.
 */
export function probeProblems(facts: ProbeFacts): string[] {
  const problems: string[] = [];
  if (!facts.finished) problems.push('the header probes did not finish');
  if (facts.foreign.length > 0) problems.push(`requests without the probe's random token reached its servers (another program or another account on this PC): ${facts.foreign.join(', ')}`);
  if (facts.truncated) problems.push(`more than ${MAX_HITS} requests reached the probe's servers`);
  for (const kind of PROBE_KINDS) {
    if (facts.outcomes[kind] === undefined) problems.push(`the probe page's ${kind} call has no outcome: it was not made`);
  }
  const named = (hit: ProbeHit): boolean => hit.host.startsWith('localhost');
  /** The requests of `kind` that reached `server` at `path` by the origin's own address. */
  const hitsOf = (server: ProbeHit['server'], path: string, kind: string): ProbeHit[] => facts.hits.filter((hit) => hit.server === server && hit.path === path && hit.kind === kind && !named(hit));
  const withHeader = (what: string, hits: ProbeHit[]): void => {
    if (hits.length === 0) problems.push(`the probe origin never saw the ${what}`);
    else if (hits.some((hit) => !hit.header)) problems.push(`the ${what} to the probe origin carried no header`);
  };
  for (const kind of ['fetch', 'image', 'events']) withHeader(`${kind} request that is redirected to another server`, hitsOf('origin', '/redirect', kind));
  withHeader('plain request', hitsOf('origin', '/api', 'api'));
  withHeader('request that is redirected within the origin (the first hop)', hitsOf('origin', '/hop', 'hop'));
  withHeader('request that is redirected within the origin (the second hop)', hitsOf('origin', '/api', 'hop'));
  const byName = facts.hits.filter((hit) => named(hit) && hit.kind === 'localhost');
  if (byName.length === 0) problems.push('the probe origin never saw the request by the name localhost');
  const byPort = facts.hits.filter((hit) => hit.server === 'echo' && hit.kind === 'port');
  if (byPort.length === 0) problems.push('the second server never saw the request to another port on 127.0.0.1 (the worker\'s case)');
  const leaked = facts.hits.filter((hit) => hit.server === 'echo' && hit.header);
  const leakedTo = leaked.map((hit) => [hit.kind, hit.host].join(' '));
  if (leaked.length > 0) problems.push(`the header reached the other server (after a redirect, or by its port): ${leakedTo.join(', ')}`);
  const sentToName = facts.hits.filter((hit) => named(hit) && hit.header);
  if (sentToName.length > 0) problems.push(`the header was sent to localhost: ${sentToName.map((hit) => hit.kind).join(', ')}`);
  return problems;
}

/**
 * The page the probe window loads, and the calls it makes: each kind of request the web can make, once. Every address carries the run's token, except the one by the name
 * `localhost`, which carries a token of its own: Chromium may try `[::1]` first, where another account could be listening, and what it receives must not admit hits to the probe.
 */
const probeCalls = (origin: string, localhost: string, other: string, token: string, localToken: string): string => {
  const at = (base: string, path: string, kind: string): string => `${base}${path}?kind=${kind}&t=${kind === 'localhost' ? localToken : token}`;
  return `(async () => {
  const outcomes = {};
  const settle = (kind, promise) => promise.then(() => { outcomes[kind] = 'ok'; }, (error) => { outcomes[kind] = 'failed: ' + (error && error.name); });
  await Promise.all([
    settle('fetch', fetch('${at(origin, '/redirect', 'fetch')}')),
    settle('api', fetch('${at(origin, '/api', 'api')}')),
    settle('hop', fetch('${at(origin, '/hop', 'hop')}')),
    settle('localhost', fetch('${at(localhost, '/api', 'localhost')}')),
    settle('port', fetch('${at(other, '/api', 'port')}')),
    settle('image', new Promise((resolve, reject) => { const image = new Image(); image.onload = resolve; image.onerror = () => reject(new Error('image')); image.src = '${at(origin, '/redirect', 'image')}'; })),
    settle('events', new Promise((resolve, reject) => { const source = new EventSource('${at(origin, '/redirect', 'events')}'); source.onopen = () => { source.close(); resolve(); }; source.onerror = () => { source.close(); reject(new Error('events')); }; })),
  ]);
  return outcomes;
})()`;
};

/**
 * Asks the real Chromium what it does with the header across a redirect, with requests of every kind, in a window of an in-memory session of its own whose secret is made
 * up (`attachSecret`, the one function that decides it for the real window): a server plays the app's origin and answers a redirect to a second server that plays any other
 * site (and, by its own port, the worker), a redirect within the origin, and a third address, `localhost`, plays a host that is not the origin. Only a request that carries the
 * run's random token is answered and kept; any other is counted as foreign and makes the run red. A request that cannot be read is answered 400 and never throws.
 * `limitMs` bounds the whole.
 */
export async function runHeaderProbes(
  makeWindow: () => ProbeWindow,
  limitMs: number,
  facts: ProbeFacts = noFacts(),
  progress: () => void = () => undefined,
): Promise<ProbeFacts> {
  const token = randomBytes(8).toString('hex');
  const localToken = randomBytes(8).toString('hex');
  let originPort = 0;
  let echoPort = 0;
  const reached = (step: string): void => {
    facts.steps.push(step);
    progress();
  };
  const common = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
  const record = (server: ProbeHit['server']) => (req: IncomingMessage, res: ServerResponse): void => {
    try {
      const raw = req.url ?? '/';
      const url = URL.canParse(raw, PROBE_BASE) ? new URL(raw, PROBE_BASE) : undefined;
      // The run's token admits everything; the localhost token admits only the one call that carries it (a plain request to the origin by that name).
      const given = url?.searchParams.get('t');
      const known = url !== undefined && (given === token || (given === localToken && url.searchParams.get('kind') === 'localhost' && url.pathname === '/api'));
      if (!known || url === undefined) {
        if (facts.foreign.length < MAX_FOREIGN) facts.foreign.push(`${req.method} ${raw.slice(0, 60)}`);
        res.writeHead(404);
        res.end();
        return;
      }
      const kind = url.searchParams.get('kind') ?? '';
      if (facts.hits.length < MAX_HITS) facts.hits.push({ server, path: url.pathname, kind, header: req.headers[SECRET_HEADER] !== undefined, host: req.headers.host ?? '' });
      else facts.truncated = true;
      if (server === 'origin' && url.pathname === '/redirect') {
        res.writeHead(302, { ...common, location: `http://127.0.0.1:${echoPort}/echo?kind=${kind}&t=${token}` });
        res.end();
      } else if (server === 'origin' && url.pathname === '/hop') {
        res.writeHead(302, { ...common, location: `http://127.0.0.1:${originPort}/api?kind=${kind}&t=${token}` });
        res.end();
      } else if (url.pathname === '/page') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><title>probe</title>');
      } else {
        res.writeHead(200, { ...common, 'content-type': 'text/event-stream' });
        res.end('data: x\n\n');
      }
    } catch {
      res.statusCode = 400;
      res.end();
    }
  };
  // The second server first: the origin's redirect needs its port from the first request on.
  const echo = await listen(record('echo'));
  echoPort = echo.port;
  const origin = await listen(record('origin'));
  originPort = origin.port;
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
      await win.load(`${originUrl}/page?t=${token}`);
      reached('the probe page is loaded');
      facts.outcomes = (await win.run(probeCalls(originUrl, `http://localhost:${origin.port}`, `http://127.0.0.1:${echo.port}`, token, localToken))) as Record<string, string>;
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
