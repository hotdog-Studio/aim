// The judges of the app smoke (scripts/app-checks.mjs): each is run on a right fact and on each way it can be wrong, and every failure must name what was
// expected and what was observed. They are pure: no Electron and no app is needed, which is the point (the gate does not need Electron to test the script).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createBridge } from '../apps/desktop/src/bridge.ts';
import { LOCK_REFUSED_LINE, SMOKE_FORMAT, STATE_WAIT_MS } from '../apps/desktop/src/smoke.ts';
import { launchWaitLine } from '../apps/desktop/src/relaunch.ts';
import { PREVIOUS_RUN_WAITING_LINE, previousRunStoppedLine } from '../apps/desktop/src/previous-run.ts';
import { AlreadyRunning } from '../apps/worker/src/config-dir.ts';
import { PROOF_FAILED_TEXT, portTakenText } from '../apps/desktop/src/texts.ts';
import {
  BRIDGE_KEYS, ORDERLY_STOP_EXIT, QUIT_LOG, interruptedJobProblems, accountDeny, accountOf, ackedLaunchProblems, stopLaunchHow, stopLaunchProblems, budgetProblems, buildProblems, fuseProblems, impostorProblems, isHtmlPage, isUnder, killedShellProblems, launchWaitSteps, leftoverProblems, lockTakenMsOf, loadedAppProblems, logProblems, contextMenuProblems, manifestProblems, menuLine, navigationProblems, pageEventsLine, pathProblems, previousRunProblems, readFailure, relaunchProblems, settingsPushLine, startLeftoverProblems, stopTookOf,
  movedPortOf, previousRunDecision, WORKER_REFUSAL, processProblems, reportProblems, sessionCookieOf, splitSmokeOutput, toolProblems, workerLateNote, visitProblems, waitedMsOf, windowProblems, windowReadProblems,
} from './app-checks.mjs';
import { NAV_ACTIONS, PROBE_KINDS } from '../apps/desktop/src/smoke.ts';
import { EXTERNAL_OPEN_LIMIT } from '../apps/desktop/src/window.ts';

const APP = String.raw`C:\ws\dist\desktop-smoke\José Müller app`;
const ROOT = String.raw`C:\ws\dist\desktop-smoke\profiles\main\José Müller`;
const TOOLS = String.raw`${APP}\resources\aim\tools\win32-x64`;
const ORIGIN = 'http://127.0.0.1:8123';
const EX = { version: '1.19.0', appDir: APP, root: ROOT, origin: ORIGIN, toolsDir: TOOLS };
const PLACES = { appDir: APP, toolsDir: TOOLS };

const tool = (name, over = {}) => ({ name, found: true, path: `${TOOLS}\\${name}\\${name}.exe`, bundled: true, unavailable: false, ...over });

const hit = (server, path, kind, header, host = '127.0.0.1:1') => ({ server, path, kind, header, host });

/** What a right header probe leaves in the file: every kind of call made, the header where the origin is and nowhere else. */
function rightProbes() {
  return {
    finished: true,
    foreign: [],
    truncated: false,
    steps: [],
    outcomes: Object.fromEntries(PROBE_KINDS.map((kind) => [kind, 'ok'])),
    hits: [
      hit('origin', '/page', '', true), hit('origin', '/redirect', 'fetch', true), hit('origin', '/redirect', 'image', true), hit('origin', '/redirect', 'events', true), hit('origin', '/api', 'api', true),
      hit('origin', '/hop', 'hop', true), hit('origin', '/api', 'hop', true), hit('origin', '/api', 'localhost', false, 'localhost:1'), hit('echo', '/api', 'port', false, '127.0.0.1:2'),
    ],
  };
}

/** What the page says of the point the right-click lands on. */
const MENU_UNDER = { element: { tag: 'DIV', id: 'root', className: 'page', editable: false, link: false }, viewport: [1280, 721], visibility: 'visible', focused: true, ready: 'complete', selection: 0 };

/** The shell's file of a right run. */
function goodReport() {
  const local = `${ROOT}\\AppData\\Local\\AIM\\window`;
  return {
    format: SMOKE_FORMAT,
    pid: 10,
    startedAt: '2026-11-20T10:00:00.000Z',
    stage: 'checked',
    app: {
      version: '1.19.0', electron: '45.3.4', chrome: '1', node: '24', platform: 'win32', arch: 'x64', packaged: true,
      execPath: `${APP}\\AIM.exe`, resourcesPath: `${APP}\\resources`, appPath: `${APP}\\resources\\app.asar`,
      paths: { userData: local, sessionData: local, logs: `${local}\\logs`, crashDumps: `${local}\\Crashpad`, temp: `${ROOT}\\Temp`, appData: `${ROOT}\\AppData\\Roaming`, home: String.raw`C:\Users\someone` },
    },
    loads: ['file:///C:/x/app.asar/static/starting.html?heading=Starting', `${ORIGIN}/`, `${ORIGIN}/settings`],
    shellPages: [{ url: 'file:///C:/x/starting.html', bridge: 'undefined', shown: 'Starting AIM…\nThe first start takes a little longer' }],
    page: {
      url: `${ORIGIN}/`, title: 'Dashboard', stateStatus: 200, serviceOk: true, hasRequire: false, hasProcess: false,
      bridge: { keys: [...BRIDGE_KEYS], version: '1.19.0', platform: 'win32', importFolderNote: null },
      settings: { webPort: 8123, workerPort: 8124, revision: 3 }, frameBridge: 'undefined',
      settingsPush: { before: true, heard: [{ openOnCard: false, revision: 4 }, { openOnCard: true, revision: 5 }], late: 0, restored: true },
      settingsRefused: "Error invoking remote method 'aim:settings:set': Error: AIM refused this call",
      permissions: { geolocation: 'denied', notifications: 'denied', camera: 'denied', microphone: 'denied', 'clipboard-read': 'denied' },
      notificationPermission: 'denied', directoryPicker: 'function',
      tools: [tool('ffmpeg'), tool('ffprobe'), tool('rclone'), tool('lsblk', { found: false, path: null, bundled: false, unavailable: true })],
    },
    processes: [{ pid: 10, type: 'Browser', sandboxed: false }, { pid: 11, type: 'Tab', sandboxed: true }],
    probes: rightProbes(),
    menuIsNull: true,
    windowTitle: 'Dashboard · AIM',
    savedSettingsFile: { name: 'aim-settings-2026-12-29.json', bytes: 812 },
    inputs: { delivered: ['f5', 'ctrl+r', 'ctrl+shift+i'], devToolsOpened: false, loadsBefore: 2, loadsAfter: 2, loadStartsBefore: 1, loadStartsAfter: 1 },
    contextMenu: { at: [470, 470], popups: [['Back', 'Forward', 'Reload']], clicks: [0], menuMs: [40], under: [MENU_UNDER], events: [], popupErrors: [], raisedBy: 1 },
    navigation: {
      actions: [
        { name: 'location to an https address', opened: ['https://example.com/aim-smoke-location'], events: [{ event: 'will-frame-navigate', url: 'https://example.com/aim-smoke-location' }], url: `${ORIGIN}/` },
        { name: 'window.open of an https address', opened: ['https://example.com/aim-smoke-open'], events: [], url: `${ORIGIN}/` },
        { name: 'a form posted to another origin', opened: ['https://example.com/aim-smoke-post'], events: [{ event: 'will-frame-navigate', url: 'https://example.com/aim-smoke-post' }], url: `${ORIGIN}/` },
        { name: 'an iframe of another origin', opened: [], events: [{ event: 'will-frame-navigate', url: 'https://example.com/aim-smoke-frame' }], url: `${ORIGIN}/` },
      ],
      events: [],
    },
    openedExternal: ['https://example.com/aim-smoke-location', 'https://example.com/aim-smoke-open', 'https://example.com/aim-smoke-post'],
    secondInstances: 0,
    errors: [],
  };
}

describe('isUnder', () => {
  it('is true for the folder itself and for what is inside, either slash, any case', () => {
    assert.equal(isUnder(APP, APP), true);
    assert.equal(isUnder(`${APP}\\resources\\aim`, APP), true);
    assert.equal(isUnder(`${APP.toLowerCase()}/resources`.replaceAll('\\', '/'), APP), true);
  });

  it('is false for a sibling that starts with the same letters, for a parent, and for nothing', () => {
    assert.equal(isUnder(`${APP} two\\x.exe`, APP), false);
    assert.equal(isUnder(String.raw`C:\ws\dist`, APP), false);
    assert.equal(isUnder(undefined, APP), false);
    assert.equal(isUnder('', APP), false);
  });
});

describe('BRIDGE_KEYS', () => {
  it("is exactly the members the shell's bridge builds (apps/desktop/src/bridge.ts createBridge, what the preload exposes), sorted: a call the bridge gains or loses is a change here too", () => {
    const built = createBridge({ version: '1.19.0', platform: 'win32', importFolderNote: null, sandboxOff: false, menuEntry: 'unavailable', installKind: 'installer' }, () => Promise.resolve(undefined), () => () => undefined);
    assert.deepEqual([...BRIDGE_KEYS], Object.keys(built).toSorted());
  });

  it('has a member for each call of the shell (the tray, the page calls, other devices) and of the desktop pane (the push of the settings, the log folder, the state of the updater and its two steps)', () => {
    for (const call of ['notify', 'setUnread', 'deviceAttached', 'setActivity', 'getOtherDevices', 'setOtherDevices', 'onSettingsChanged', 'openLogFolder', 'getUpdateState', 'checkForUpdates', 'updateAction', 'onUpdateState']) assert.ok(BRIDGE_KEYS.includes(call), call);
  });
});

describe('pageEventsLine', () => {
  const STATUS = 'file:///C:/Users/José Müller/AIM/resources/static/status.html?heading=Starting%20AIM&line=a%20private%20text';
  const APP_ADDRESS = 'http://127.0.0.1:56057/';

  it('lists the events of a start that failed to show the starting page, in order, with the file name of a page of the shell and the origin and path of the app\'s', () => {
    const report = {
      pageEvents: [
        { ms: 5, event: 'start', url: STATUS },
        { ms: 900, event: 'start', url: `${APP_ADDRESS}?token=secret` },
        { ms: 901, event: 'fail', url: STATUS, code: -3, description: 'ERR_ABORTED' },
        { ms: 1500, event: 'finish', url: `${APP_ADDRESS}#top` },
        { ms: 17190, event: 'process gone', type: 'Utility', name: 'network.mojom.NetworkService', reason: 'crashed', exitCode: -1073741819 },
      ],
    };
    assert.equal(
      pageEventsLine(report),
      "the window's page events: start status.html at 5 ms, start http://127.0.0.1:56057/ at 900 ms, fail status.html (-3 ERR_ABORTED) at 901 ms, finish http://127.0.0.1:56057/ at 1500 ms, Chromium's Utility process network.mojom.NetworkService gone (crashed, exit code -1073741819) at 17190 ms",
    );
  });

  it('says a gone renderer, and a gone process with no name', () => {
    const report = { pageEvents: [{ ms: 70, event: 'renderer gone', reason: 'oom', exitCode: 9 }, { ms: 80, event: 'process gone', type: 'GPU', name: '', reason: 'killed', exitCode: 1 }] };
    assert.equal(pageEventsLine(report), "the window's page events: the renderer gone (oom, exit code 9) at 70 ms, Chromium's GPU process gone (killed, exit code 1) at 80 ms");
  });

  it('says none recorded for a report without the field, with an empty list, and for no report', () => {
    const none = "the window's page events: none recorded";
    assert.equal(pageEventsLine({}), none);
    assert.equal(pageEventsLine({ pageEvents: [] }), none);
    assert.equal(pageEventsLine(undefined), none);
  });

  it('never carries a query or a fragment, even of an address that is not one', () => {
    assert.equal(pageEventsLine({ pageEvents: [{ ms: 1, event: 'start', url: 'not an address?text=private#x' }] }), "the window's page events: start not an address at 1 ms");
  });
});

describe('menuLine', () => {
  it('says when the first menu came, and how many clicks it took, on a right run too', () => {
    assert.equal(menuLine(goodReport()), 'the right-click: the first menu came 40 ms after the click (1 click sent)');
    const slow = goodReport();
    slow.contextMenu.clicks = [0, 5000];
    slow.contextMenu.menuMs = [5230, 5400];
    slow.contextMenu.raisedBy = 2;
    assert.equal(menuLine(slow), 'the right-click: the first menu came 5230 ms after the first click, raised by click 2 of 2 (the second was sent at 5000 ms)');
    slow.contextMenu.menuMs = [300];
    slow.contextMenu.raisedBy = 1;
    assert.equal(menuLine(slow), 'the right-click: the first menu came 300 ms after the first click, raised by click 1 of 2 (the second was sent at 5000 ms)');
    delete slow.contextMenu.raisedBy;
    assert.equal(menuLine(slow), 'the right-click: the first menu came 300 ms after the first click (2 clicks sent, the second at 5000 ms)');
  });

  it('says so when no menu came, and when the file does not hold the times', () => {
    const none = goodReport();
    none.contextMenu.popups = [];
    none.contextMenu.menuMs = [];
    assert.equal(menuLine(none), 'the right-click: no menu came');
    const old = goodReport();
    delete old.contextMenu.menuMs;
    delete old.contextMenu.clicks;
    assert.equal(menuLine(old), 'the right-click: a menu came (the file holds no time for it)');
    const nothing = goodReport();
    delete nothing.contextMenu;
    assert.equal(menuLine(nothing), undefined);
  });
});

describe('settingsPushLine', () => {
  it('says how many pushes the window heard and that none came after the unsubscribe', () => {
    assert.equal(settingsPushLine(goodReport().page.settingsPush), 'the window heard its settings change (2 pushes, none after the unsubscribe)');
    assert.equal(settingsPushLine({ heard: [{}], late: 3 }), 'the window heard its settings change (1 push, 3 after the unsubscribe)');
  });
});

describe('reportProblems', () => {
  it('has nothing to say about the file of a right run, and nothing about its attempts to leave the origin', () => {
    assert.deepEqual(reportProblems(goodReport(), EX), []);
    assert.deepEqual(navigationProblems(goodReport()), []);
  });

  it('accepts the Settings page the smoke opens itself among the loads of the app\'s origin, with no navigation event judged for it', () => {
    const report = goodReport();
    assert.ok(report.loads.includes(`${ORIGIN}/settings`));
    assert.ok(!report.navigation.events.some((event) => event.url === `${ORIGIN}/settings`));
    assert.deepEqual(navigationProblems(report), []);
    assert.deepEqual(loadedAppProblems(report, EX), []);
  });

  it('keeps the right-click menu out of the file\'s own judgement, and judges it apart', () => {
    assert.deepEqual(contextMenuProblems(goodReport()), []);
    const report = goodReport();
    delete report.contextMenu;
    assert.deepEqual(reportProblems(report, EX), []);
    assert.deepEqual(contextMenuProblems(report), ['the right-click menu: expected a result, observed none']);
  });

  // Since 1.19.26 (release builds showed the menu on the Windows agent) a right click that raises no menu is one red finding.
  it('is red, once, for a right click that raised no menu, and clean for a menu with only the window\'s own items', () => {
    const report = goodReport();
    report.contextMenu.popups = [];
    report.contextMenu.menuMs = [];
    report.contextMenu.clicks = [0, 5000];
    const problems = contextMenuProblems(report);
    assert.equal(problems.length, 1, problems.join('\n'));
    assert.match(problems[0], /menus the right click raised: expected at least one menu, observed 0/);
    // The red line says what was recorded: the clicks and when they were sent, that no menu came, and what is at the point.
    report.contextMenu.under = [MENU_UNDER, MENU_UNDER];
    const red = contextMenuProblems(report)[0];
    assert.match(red, /observed 0 \(2 clicks sent, at 0, 5000 ms; no menu came; the window heard no context-menu event; no menu error; before click 1, at the point: DIV#root\.page, not editable, no link; the window 1280x721, visible, focused; the page complete; 0 characters selected; before click 2, at the point: DIV#root\.page/);
    assert.ok(red.endsWith('0 characters selected)'), red);
    report.contextMenu.popups = [['Back', 'Forward', 'Reload']];
    assert.deepEqual(contextMenuProblems(report), []);
    delete report.contextMenu.popups;
    assert.equal(contextMenuProblems(report).length, 1, 'a report without the popups list is no menu');
  });

  it('says what the file holds when the point could not be looked at, or held nothing, or the file has no record at all', () => {
    const report = goodReport();
    report.contextMenu.popups = [];
    report.contextMenu.under = [{ error: 'the page is busy' }];
    assert.match(contextMenuProblems(report)[0], /observed 0 \(1 click sent, at 0 ms; no menu came; the window heard no context-menu event; no menu error; before click 1, the page could not say what is at the point: the page is busy\)$/);
    report.contextMenu.under = [{ ...MENU_UNDER, element: null, visibility: 'hidden', focused: false, ready: 'loading', selection: 12 }];
    assert.match(contextMenuProblems(report)[0], /before click 1, nothing at the point; the window 1280x721, hidden, not focused; the page loading; 12 characters selected\)$/);
    delete report.contextMenu.under;
    delete report.contextMenu.clicks;
    delete report.contextMenu.events;
    delete report.contextMenu.popupErrors;
    assert.match(contextMenuProblems(report)[0], /observed 0 \(no clicks recorded; no menu came; no count of context-menu events recorded; nothing recorded of the point\)$/);
  });

  it('says what the window heard and what its menu did: the context-menu events with their times, and the error of a menu that could not be made', () => {
    const report = goodReport();
    report.contextMenu.popups = [];
    report.contextMenu.events = [12, 5030];
    report.contextMenu.popupErrors = ['Invalid template for MenuItem: missing label'];
    assert.match(contextMenuProblems(report)[0], /no menu came; the window heard 2 context-menu events, at 12, 5030 ms; the menu failed: Invalid template for MenuItem: missing label; before click 1,/);
    report.contextMenu.events = [12];
    report.contextMenu.popupErrors = [];
    assert.match(contextMenuProblems(report)[0], /the window heard 1 context-menu event, at 12 ms; no menu error;/);
    report.contextMenu.under = MENU_UNDER;
    assert.match(contextMenuProblems(report)[0], /; before click 1, at the point: DIV#root/, 'a file with the one look of the older shape is read too');
  });

  it('keeps the error of a menu that could not be made to its first line, whatever line end the file has in it: the red line is never split and never carries a stack with this machine\'s paths', () => {
    const report = goodReport();
    report.contextMenu.popups = [];
    for (const lineEnd of ['\n', '\r\n', '\r', '\u2028']) {
      report.contextMenu.popupErrors = [`Invalid template for MenuItem: missing label${lineEnd}    at Menu.buildFromTemplate (C:\\Users\\someone\\app.asar\\main.js:1:1)`, `${lineEnd}  second error${lineEnd}  stack`];
      const [problem] = contextMenuProblems(report);
      assert.doesNotMatch(problem, /[\r\n\u2028\u2029]/, JSON.stringify(lineEnd));
      assert.match(problem, /the menu failed: Invalid template for MenuItem: missing label; second error; before click 1,/, JSON.stringify(lineEnd));
      assert.ok(!problem.includes('someone'), 'no stack');
    }
  });

  it('keeps a menu with an item that is not the window\'s own red, whatever else was seen', () => {
    const report = goodReport();
    report.contextMenu.popups = [['Back'], ['Inspect']];
    assert.equal(contextMenuProblems(report).length, 1);
  });

  it('keeps the attempts to leave the origin out of the file\'s own judgement', () => {
    const report = goodReport();
    delete report.navigation;
    assert.deepEqual(reportProblems(report, EX), []);
  });

  it('says the worker\'s tools report never came, once and in those words, when the shell\'s file says so (not that every tool is "not listed")', () => {
    const report = goodReport();
    report.page.tools = [];
    report.page.toolsReportCame = false;
    const problems = reportProblems(report, EX);
    assert.equal(problems.length, 1, problems.join('\n'));
    assert.ok(problems[0].startsWith(`the worker's tools report never came within ${STATE_WAIT_MS / 1000} s `), problems[0]);
    assert.ok(problems.every((p) => !p.includes('not listed')), problems.join('\n'));
  });

  it('names no tools report problem when the shell\'s file says it came, and keeps the per-tool sentences for a file that says nothing of it', () => {
    const came = goodReport();
    came.page.toolsReportCame = true;
    assert.deepEqual(reportProblems(came, EX), []);
    const older = goodReport();
    older.page.tools = [];
    assert.ok(reportProblems(older, EX).some((p) => p.includes('observed not listed')));
  });

  it('names a file that cannot be read or is of another format', () => {
    assert.match(reportProblems(undefined, EX)[0], /expected format 1, observed no readable file/);
    assert.match(reportProblems({ ...goodReport(), format: 2 }, EX)[0], /expected format 1, observed 2/);
  });

  const wrong = [
    ['an error of the shell\'s own checks', (r) => { r.errors = ['the page is gone']; }, /the checks the shell made of itself: expected no error, observed \["the page is gone"\]/],
    ['a stage not reached', (r) => { r.stage = 'starting'; }, /the shell's stage: expected checked, observed starting/],
    ['no facts of the app', (r) => { delete r.app; }, /expected the facts of the app, observed none/],
    ['another version', (r) => { r.app.version = '1.18.6'; }, /the app: expected version 1\.19\.0, packaged/],
    ['an unpackaged app', (r) => { r.app.packaged = false; }, /the app: expected version 1\.19\.0, packaged/],
    ['another program', (r) => { r.app.execPath = String.raw`C:\elsewhere\AIM.exe`; }, /the program that runs: expected .*AIM\.exe, observed C:\\elsewhere\\AIM\.exe/],
    ['the user data folder in the real profile', (r) => { r.app.paths.userData = String.raw`C:\Users\someone\AppData\Local\AIM\window`; }, /Electron's userData folder: expected inside the throw-away profile/],
    ['Roaming outside the profile', (r) => { r.app.paths.appData = String.raw`C:\Users\someone\AppData\Roaming`; }, /Electron's appData folder/],
    ['an app page before the starting page', (r) => { r.loads = [`${ORIGIN}/`]; }, /the first page the window loads: expected the shell's starting page/],
    ['a page of another origin', (r) => { r.loads.push('https://example.com/'); }, /every page the window loaded outside the shell's own: expected on http:\/\/127\.0\.0\.1:8123 only/],
    ['a bridge on a page of the shell', (r) => { r.shellPages[0].bridge = 'object'; }, /window\.aimDesktop on the shell's own pages: expected undefined on each, observed \["object"\]/],
    ['a starting page that shows nothing', (r) => { r.shellPages[0].shown = ''; }, /the text of the starting page: expected it shows "Starting AIM…", observed ""/],
    ['no page', (r) => { delete r.page; }, /the app page was never asked/],
    ['a page of another origin than the web', (r) => { r.page.url = 'http://127.0.0.1:9/'; }, /the window's page: expected an address on http:\/\/127\.0\.0\.1:8123/],
    ['not signed in', (r) => { r.page.stateStatus = 401; }, /expected status 200: signed in, observed 401/],
    ['a worker that never answered', (r) => { r.page.stateStatus = 503; r.page.stateAsks = 120; r.page.stateWaitedMs = 60_000; delete r.page.tools; }, /expected status 200: signed in, observed 503 \(asked again for 60 s\)/],
    ['a page whose own stream never reached the worker', (r) => { r.page.serviceOk = false; r.page.stateAsks = 120; r.page.stateWaitedMs = 60_000; }, /the dashboard's status strip: expected Service ok \(the page's own status strip, its stream once it has connected\), observed not ok \(asked again for 60 s\)/],
    ['a page that shows no status at all', (r) => { delete r.page.serviceOk; }, /the dashboard's status strip: expected Service ok.*observed not ok/],
    ['Node in the page', (r) => { r.page.hasRequire = true; }, /Node in the page: expected no `require` and no `process`/],
    ['a bridge with another set of members', (r) => { r.page.bridge.keys = ['getSettings']; }, /the bridge window\.aimDesktop: expected the keys/],
    ['no bridge', (r) => { r.page.bridge = null; }, /observed none/],
    ['a bridge of another version', (r) => { r.page.bridge.version = '0.0.1'; }, /the bridge's information: expected version 1\.19\.0, platform win32/],
    ['a settings call that failed', (r) => { r.page.settingsError = 'AIM refused this call'; delete r.page.settings; }, /getSettings\(\) called from the app page: expected the settings, observed AIM refused this call/],
    ['a bridge in a sub-frame', (r) => { r.page.frameBridge = 'object'; }, /window\.aimDesktop in a sub-frame: expected undefined, observed object/],
    ['a granted permission', (r) => { r.page.permissions.camera = 'granted'; }, /the permission camera: expected denied, observed granted/],
    ['notifications allowed', (r) => { r.page.notificationPermission = 'granted'; }, /Notification\.permission: expected denied, observed granted/],
    ['a renderer outside the sandbox', (r) => { r.processes[1].sandboxed = false; }, /the renderer process: expected sandboxed, observed \[false\]/],
    ['no renderer at all', (r) => { r.processes = []; }, /the renderer process: expected sandboxed, observed \[\]/],
    ['a link nobody asked for', (r) => { r.openedExternal.push('https://example.com/other'); }, /links the shell asked to open: expected those of the attempts and no others/],
    ['a link that was not asked to open', (r) => { r.navigation.actions[0].opened = []; r.openedExternal.shift(); }, /links asked to open by "location to an https address": expected 1 on https:\/\/example\.com\/aim-smoke-…, observed \[\]/],
    ['a frame that asked to open a link', (r) => { r.navigation.actions[3].opened = ['https://example.com/aim-smoke-frame']; }, /links asked to open by "an iframe of another origin": expected 0/],
    ['a window that left its origin', (r) => { r.navigation.actions[1].url = 'https://example.com/'; }, /the window after "window\.open of an https address": expected still on http:\/\/127\.0\.0\.1:8123/],
    ['an attempt that was not made', (r) => { r.navigation.actions.pop(); }, /the attempts to leave the origin: expected 4/],
    ['no attempts at all', (r) => { delete r.navigation; }, /the page's attempts to leave its origin: expected a result, observed none/],
    ['a page with no address', (r) => { delete r.page.url; }, /the page's address: expected one, observed none/],
    ['a navigation event for the Settings page load', (r) => { r.navigation.events.push({ event: 'will-frame-navigate', url: `${ORIGIN}/settings` }); }, /navigation events fired for the shell's own loads: expected none/],
    ['a navigation event for the shell\'s own load', (r) => { r.navigation.events.push({ event: 'will-navigate', url: r.loads[1] }); }, /navigation events fired for the shell's own loads: expected none/],
    ['a settings answer with no sequence number', (r) => { delete r.page.settings.revision; }, /getSettings\(\) called from the app page: expected the settings with a sequence number/],
    ['no result of the settings push', (r) => { delete r.page.settingsPush; }, /the settings push: expected the page's probe to have run/],
    ['an error in the settings push', (r) => { r.page.settingsPush.error = 'the shell refused'; }, /the settings push: expected no error, observed the shell refused/],
    ['no push at all', (r) => { r.page.settingsPush.heard = []; }, /the pushes the page heard while subscribed: expected 2 .*observed \[\]/],
    ['one push only', (r) => { r.page.settingsPush.heard.pop(); }, /the pushes the page heard while subscribed: expected 2/],
    ['a push that carries the old value', (r) => { r.page.settingsPush.heard[0].openOnCard = true; }, /the value of each push: expected openOnCard false then true/],
    ['pushes that are not in order', (r) => { r.page.settingsPush.heard[1].revision = 4; }, /the sequence numbers of the pushes: expected numbers that grow/],
    ['a push without a number', (r) => { r.page.settingsPush.heard[0].revision = undefined; }, /the sequence numbers of the pushes: expected numbers that grow/],
    ['a push after the unsubscribe', (r) => { r.page.settingsPush.late = 1; }, /pushes heard after the unsubscribe: expected none, observed 1/],
    ['openOnCard not left as it was', (r) => { r.page.settingsPush.restored = false; }, /openOnCard after the probe: expected as it was before, observed not restored/],
    ['a key the page may not change that was accepted', (r) => { r.page.settingsRefused = 'accepted'; }, /setSettings with a key the page may not change .*: expected a refusal that says "AIM refused this call", observed accepted/],

    ['no settings file saved from the window', (r) => { delete r.savedSettingsFile; }, /the settings file was not saved from the window: expected a name and a size, observed no record/],
    ['a settings file that could not be saved', (r) => { r.savedSettingsFile = { error: 'the Settings page did not open within 15 s' }; }, /the settings file was not saved from the window: the Settings page did not open within 15 s/],
    ['a settings file of no bytes', (r) => { r.savedSettingsFile.bytes = 0; }, /the settings file saved from the window: expected more than 0 bytes, observed 0/],
    ['a settings file with no size', (r) => { delete r.savedSettingsFile.bytes; }, /the settings file saved from the window: expected more than 0 bytes, observed undefined/],
    ['a settings file under another name', (r) => { r.savedSettingsFile.name = 'download.json'; }, /the settings file saved from the window: expected a name of the form aim-settings-<date>\.json, observed "download\.json"/],
    ['a settings file with a path in its name', (r) => { r.savedSettingsFile.name = '../aim-settings-2026-12-29.json'; }, /expected a name of the form aim-settings-<date>\.json, observed "\.\.\/aim-settings-2026-12-29\.json"/],
    ['no probes', (r) => { delete r.probes; }, /the header probes: expected a result, observed none/],
    ['a header that reached the other server', (r) => { r.probes.hits.push({ server: 'echo', path: '/echo', kind: 'image', header: true, host: '127.0.0.1:2' }); }, /the header rule: the header reached the other server \(after a redirect, or by its port\): image 127\.0\.0\.1:2/],
    ['a probe that sent no redirect request', (r) => { r.probes.hits = r.probes.hits.filter((h) => h.path !== '/redirect'); }, /the header rule: the probe origin never saw the fetch request that is redirected to another server/],
    ['a request to the probe servers that was not the probe\'s', (r) => { r.probes.foreign = ['GET /api']; }, /the header rule: requests without the probe's random token/],
    ['an application menu', (r) => { r.menuIsNull = false; }, /the application menu \(Menu\.getApplicationMenu\(\)\): expected null/],
    ['a window title without AIM', (r) => { r.windowTitle = 'Electron'; }, /the window's title: expected one that says AIM, observed "Electron"/],
    ['no result of the keys', (r) => { delete r.inputs; }, /the keys Ctrl\+R, F5 and Ctrl\+Shift\+I sent to the page: expected a result, observed none/],
    ['keys that never reached the page', (r) => { r.inputs.delivered = ['f5']; }, /the keys that reached the page .*: expected f5, ctrl\+r, ctrl\+shift\+i, observed f5/],
    ['a reload after the keys', (r) => { r.inputs.loadStartsAfter = 3; }, /the page reloaded: the window began to load 2 time\(s\) after F5, Ctrl\+R and Ctrl\+Shift\+I, expected none/],
    ['a load after the keys that finished', (r) => { r.inputs.loadsAfter = 3; }, /loads the window made after F5, Ctrl\+R and Ctrl\+Shift\+I: expected none, observed 1/],
    ['a reload that wiped what the page recorded', (r) => { r.inputs.delivered = []; r.inputs.loadStartsAfter = 2; }, /the page reloaded: .*expected none/],
    ['a main-frame attempt that fired no will-frame-navigate', (r) => { r.navigation.actions[0].events = []; }, /the events of "location to an https address": expected will-frame-navigate for https:\/\/example\.com\/aim-smoke-location \(Electron 45 fires that one for a main-frame navigation\), observed \[\]/],
    ['the developer tools opened', (r) => { r.inputs.devToolsOpened = true; }, /the developer tools after Ctrl\+Shift\+I: expected shut, observed open/],
    ['no result of the right-click', (r) => { delete r.contextMenu; }, /the right-click menu: expected a result, observed none/],
    ['an item that is not one of the ten', (r) => { r.contextMenu.popups = [['Back', 'Inspect', 'Save image as…']]; }, /items in the right-click menu: expected only Undo, Cut, Copy, Paste, Select all, Copy link, Open in browser, Back, Forward, Reload, observed Inspect, Save image as…/],
  ];
  /** The attempts of the page to leave its origin are judged apart from the rest of the file: a red there does not stop the run. */
  const NAVIGATION = /^(a link nobody asked for|a link that was not asked to open|a frame that asked to open a link|a window that left its origin|an attempt that was not made|a main-frame attempt that fired no will-frame-navigate|no attempts at all|a page with no address|a navigation event for the shell's own load|a navigation event for the Settings page load)$/;
  /** The right-click menu is judged apart too: its premise (a synthetic right-click makes Chromium raise the menu) is a guess about a real run. */
  const CONTEXT_MENU = /^(no result of the right-click|an item that is not one of the ten)$/;
  /** The judge a named case is run through: the navigation and menu ones are judged apart from the file. */
  const judged = (name) => {
    if (NAVIGATION.test(name)) return navigationProblems;
    if (CONTEXT_MENU.test(name)) return contextMenuProblems;
    return (r) => reportProblems(r, EX);
  };
  for (const [name, change, expected] of wrong) {
    it(`names ${name}`, () => {
      const report = goodReport();
      change(report);
      const problems = judged(name)(report);
      assert.ok(problems.some((p) => expected.test(p)), `${expected} not in ${JSON.stringify(problems)}`);
    });
  }
});

describe('navigationProblems without a page address', () => {
  it('says so once and does not read every window as having left an origin it was never given', () => {
    const report = goodReport();
    delete report.page.url;
    assert.deepEqual(navigationProblems(report), ["the page's address: expected one, observed none"]);
  });
});

describe('toolProblems', () => {
  it('wants the three tools of the smoke found, every found one inside the app\'s tools folder, every missing one marked unavailable', () => {
    assert.deepEqual(toolProblems([tool('ffmpeg'), tool('ffprobe'), tool('rclone'), tool('gphoto2', { found: false, path: null, unavailable: true })], PLACES), []);
  });

  it('names a tool that is not listed, one that is not found, one found on PATH and a missing one that is not marked unavailable', () => {
    const problems = toolProblems([tool('ffmpeg', { path: String.raw`C:\Tools\ffmpeg.exe` }), tool('rclone', { found: false, path: null }), tool('dnglab', { found: false, path: null, unavailable: false })], PLACES);
    assert.deepEqual(problems.map((p) => p.replace(/\\\\/g, '\\')), [
      'the tool ffprobe: expected found by the worker, observed not listed',
      'the tool rclone: expected found by the worker, observed not found',
      `where the worker found ffmpeg: expected inside ${TOOLS} (never PATH), observed C:\\Tools\\ffmpeg.exe`,
      'the tool rclone that was not found: expected marked unavailable on this system, observed missing and not marked unavailable',
      'the tool dnglab that was not found: expected marked unavailable on this system, observed missing and not marked unavailable',
    ]);
  });

  it('lets a tool other than the three be anywhere in the app folder (the Immich CLI is a package of the worker) if it is bundled, and nowhere else', () => {
    const immich = tool('immich', { path: String.raw`${APP}\resources\aim\worker\node_modules\@immich\cli\bin\immich` });
    assert.deepEqual(toolProblems([tool('ffmpeg'), tool('ffprobe'), tool('rclone'), immich], PLACES), []);
    const elsewhere = toolProblems([tool('ffmpeg'), tool('ffprobe'), tool('rclone'), { ...immich, path: String.raw`C:\npm\immich`, bundled: false }], PLACES);
    assert.deepEqual(elsewhere.map((p) => p.split(':')[0]), ['where the worker found immich', 'immich as the worker reports it']);
  });

  it('does not ask where the Windows helper is: the worker finds it by the supervisor\'s own path', () => {
    assert.deepEqual(toolProblems([tool('ffmpeg'), tool('ffprobe'), tool('rclone'), tool('aim-helper', { path: `${APP}\\resources\\aim\\helper\\aim-helper.exe`, bundled: false })], PLACES), []);
  });

  it('says so when there is no list', () => {
    assert.match(toolProblems(undefined, PLACES)[0], /expected the worker's `health\.tools`, observed none/);
  });
});

describe('pathProblems', () => {
  const exists = (present) => (file) => present.includes(file);

  it('has nothing to say about a PATH of the system\'s folders', () => {
    assert.deepEqual(pathProblems(String.raw`C:\Windows\System32;C:\Windows`, ['ffmpeg', 'rclone'], exists([])), []);
  });

  it('names each program the PATH would find, in which folder', () => {
    const problems = pathProblems(String.raw`C:\Windows\System32;C:\tools`, ['ffmpeg', 'rclone'], exists([String.raw`C:\tools\rclone.exe`, String.raw`C:\Windows\System32\ffmpeg.cmd`]));
    assert.deepEqual(problems, ['the PATH given to the app holds ffmpeg.cmd in C:\\Windows\\System32', 'the PATH given to the app holds rclone.exe in C:\\tools']);
  });
});

/** The processes of an app: the shell, its children, the supervisor with the worker and the web, a console host of each. */
function world(over = {}) {
  const tree = [
    { pid: 10, ppid: 1, name: 'AIM.exe' }, { pid: 11, ppid: 10, name: 'AIM.exe' }, { pid: 20, ppid: 10, name: 'node.exe' },
    { pid: 21, ppid: 20, name: 'conhost.exe' }, { pid: 30, ppid: 20, name: 'node.exe' }, { pid: 40, ppid: 20, name: 'node.exe' }, { pid: 41, ppid: 40, name: 'conhost.exe' },
  ];
  const row = (pid, name, extra = {}) => ({ pid, name, path: name === 'conhost.exe' ? String.raw`C:\Windows\System32\conhost.exe` : `${APP}\\${name}`, commandLine: name, readable: true, error: undefined, holdsSecretVariable: false, secretInVariables: [], secretInCommandLine: false, ...extra });
  const holder = { holdsSecretVariable: true, secretInVariables: ['AIM_DESKTOP_SECRET'] };
  const inspection = {
    secretFound: true,
    processes: [row(10, 'AIM.exe'), row(11, 'AIM.exe'), row(20, 'node.exe', holder), row(21, 'conhost.exe', holder), row(30, 'node.exe'), row(40, 'node.exe', holder), row(41, 'conhost.exe', holder)],
  };
  return { tree, inspection: { ...inspection, ...over }, appDir: APP, roles: { supervisorPid: 20, webPid: 40 } };
}

describe('windowReadProblems of an empty file', () => {
  it('is red three ways when the file has none of the reads', () => {
    assert.equal(windowReadProblems({}).length, 3);
  });
});

describe('processProblems', () => {
  it('has nothing to say when the secret is in the supervisor and the web only (and in the console host of each)', () => {
    assert.deepEqual(processProblems(world()), []);
  });

  it('names a process that holds the secret and may not, and the one that should and does not', () => {
    const w = world();
    w.inspection.processes.find((p) => p.pid === 30).holdsSecretVariable = true;
    w.inspection.processes.find((p) => p.pid === 40).holdsSecretVariable = false;
    assert.deepEqual(processProblems(w), [
      'AIM_DESKTOP_SECRET in the environment of node.exe (pid 30): expected not set, observed set',
      'AIM_DESKTOP_SECRET in the environment of node.exe (pid 40), which is the web: expected set, observed not set',
    ]);
  });

  it('names a secret in a command line and a secret copied into another variable', () => {
    const w = world();
    Object.assign(w.inspection.processes.find((p) => p.pid === 11), { secretInCommandLine: true, secretInVariables: ['EXTRA'] });
    assert.deepEqual(processProblems(w), ['the command line of AIM.exe (pid 11): expected no secret in it, observed it holds the secret', 'the value of the secret in other variables of AIM.exe (pid 11): expected nowhere, observed ["EXTRA"]']);
  });

  it('names a console host that holds the secret under a parent that does not', () => {
    const w = world();
    w.inspection.processes.find((p) => p.pid === 21).holdsSecretVariable = true;
    w.tree.find((p) => p.pid === 21).ppid = 30;
    assert.match(processProblems(w)[0], /conhost\.exe \(pid 21\), the console host of node\.exe: expected the secret only when its parent holds it/);
  });

  it('names a program outside the app\'s folder, an unreadable environment and a process that was not inspected', () => {
    const w = world();
    w.inspection.processes.find((p) => p.pid === 30).path = String.raw`C:\Program Files\nodejs\node.exe`;
    Object.assign(w.inspection.processes.find((p) => p.pid === 11), { readable: false, error: 'OpenProcess failed with 5' });
    w.inspection.processes = w.inspection.processes.filter((p) => p.pid !== 41);
    const problems = processProblems(w);
    assert.ok(problems.some((p) => p.startsWith('the program of node.exe (pid 30): expected inside')));
    assert.ok(problems.includes('the environment of AIM.exe (pid 11): expected to be readable, observed OpenProcess failed with 5'));
    assert.ok(problems.some((p) => p.startsWith('conhost.exe (pid 41): expected it to be inspected')));
  });

  it('names a command line that was not read (it cannot be said to hold no secret), and a "console host" that is not the system\'s', () => {
    const w = world();
    w.inspection.processes.find((p) => p.pid === 30).commandLine = '';
    w.inspection.processes.find((p) => p.pid === 21).path = String.raw`C:\Users\x\conhost.exe`;
    const problems = processProblems(w);
    assert.ok(problems.includes('the command line of node.exe (pid 30): expected one that could be read (a line that was not read cannot be said to hold no secret), observed none'), JSON.stringify(problems));
    assert.ok(problems.some((p) => p.startsWith('the program of conhost.exe (pid 21), taken for a console host: expected conhost.exe in System32')), JSON.stringify(problems));
  });

  it('says so when no secret could be found to trace', () => {
    assert.match(processProblems(world({ secretFound: false }))[0], /the secret: expected AIM_DESKTOP_SECRET in the supervisor's environment, observed none/);
  });
});

describe('impostorProblems', () => {
  const HOLDER = { pid: 4242, name: 'node.exe' };
  const REASON = portTakenText(8123, [HOLDER]);
  const failedPage = `file:///C:/x/failed.html?heading=AIM+could+not+start&reason=${encodeURIComponent(REASON)}&log=`;
  const report = () => ({ loads: ['file:///C:/x/starting.html?heading=Starting', failedPage], shellPages: [{ url: 'x', bridge: 'undefined', shown: 'Starting AIM…' }, { url: failedPage, bridge: 'undefined', shown: `AIM could not start\n${REASON}` }] });
  const asked = [{ method: 'GET', url: '/api/health', header: false }];
  const check = (over = {}) => impostorProblems({ report: report(), requests: asked, port: 8123, holder: HOLDER, listening: true, ...over });

  it('has nothing to say when the impostor got no header and no page (a proof request is allowed), still listens, and the window ends on the failed page that names the port and the program', () => {
    assert.deepEqual(check(), []);
  });

  it('judges the failed page the window ENDS on: an earlier one with another reason (the web\'s end, shown first) does not count', () => {
    const early = 'file:///C:/x/failed.html?reason=AIM%27s+web+part+stopped&log=';
    const r = report();
    r.loads.splice(1, 0, early);
    r.shellPages.splice(1, 0, { url: early, bridge: 'undefined', shown: 'AIM has stopped' });
    assert.deepEqual(check({ report: r }), []);
  });

  it('names a request with the header, a page request, a program that was ended, a page of the port in the window and a failed page with another reason', () => {
    const r = report();
    r.loads.push('http://127.0.0.1:8123/');
    r.loads[1] = 'file:///C:/x/failed.html?reason=something+else';
    const problems = check({ report: r, requests: [{ method: 'GET', url: '/', header: true }], listening: false });
    assert.deepEqual(problems.map((p) => p.split(':')[0]), [
      'requests the impostor received that carry the header', 'page requests the impostor received', 'the impostor after the failed page', 'pages of 127.0.0.1', 'the failed page\'s reason', 'the text the failed page shows',
    ]);
  });

  it('names the old text of "another program is answering": a window that ended on it did not look at who holds the port', () => {
    const r = report();
    r.loads[1] = `file:///C:/x/failed.html?reason=${encodeURIComponent(PROOF_FAILED_TEXT)}`;
    assert.ok(check({ report: r }).some((p) => /^the failed page's reason: expected /.test(p)));
  });

  it('names the wrong program: another name or process id is another sentence', () => {
    assert.ok(check({ holder: { pid: 1, name: 'python.exe' } }).some((p) => /^the failed page's reason: expected /.test(p)));
  });

  it('names a bridge on the failed page', () => {
    const r = report();
    r.shellPages[1].bridge = 'object';
    assert.match(check({ report: r })[0], /window\.aimDesktop on the shell's own pages, the failed page included/);
  });

  it('names a failed page that shows another text (its script did not run), and one whose reading was dropped', () => {
    const r = report();
    r.shellPages[1].shown = '';
    assert.match(check({ report: r })[0], /the text the failed page shows: expected its reason, "Another program is using port 8123, whic…", set by the page's own script, observed ""/);
    r.shellPages.pop();
    assert.match(check({ report: r })[0], /the text the failed page shows: .*observed "no failed page"/);
  });

  it('names a window that never showed a failed page', () => {
    const r = { loads: ['file:///C:/x/starting.html'], shellPages: [] };
    assert.ok(check({ report: r }).some((p) => /^the failed page's reason: expected .*, observed "no failed page"$/.test(p)));
  });
});

describe('loadedAppProblems (a start that must end on the app, signed in, without asking the tools list)', () => {
  const right = () => {
    const r = goodReport();
    r.loads = ['file:///C:/x/starting.html', 'file:///C:/x/starting.html', `${ORIGIN}/`];
    return r;
  };

  it('has nothing to say for a window that loaded the app signed in on the saved origin, even when the worker had not listed its tools yet', () => {
    assert.deepEqual(loadedAppProblems(right(), EX), []);
    const quick = right();
    quick.page.tools = [];
    assert.deepEqual(loadedAppProblems(quick, EX), []);
  });

  it('names a window on another origin (the ports moved), one that was not signed in, a page that was never asked and an error the shell found', () => {
    const moved = right();
    moved.loads = ['file:///C:/x/starting.html', 'http://127.0.0.1:9999/'];
    moved.page.url = 'http://127.0.0.1:9999/';
    const problems = loadedAppProblems(moved, EX);
    assert.ok(problems.some((p) => /every page the window loaded outside the shell's own: expected on .* only/.test(p)), problems.join('\n'));
    assert.ok(problems.some((p) => /the window's page: expected an address on/.test(p)), problems.join('\n'));
    const anonymous = right();
    anonymous.page.stateStatus = 401;
    assert.match(loadedAppProblems(anonymous, EX)[0], /status 200: signed in, observed 401/);
    const none = right();
    delete none.page;
    assert.match(loadedAppProblems(none, EX)[0], /the app page was never asked/);
    const errored = right();
    errored.errors = ['boom'];
    assert.match(loadedAppProblems(errored, EX)[0], /the checks the shell made of itself: expected no error, observed \["boom"\]/);
  });
});

describe('leftoverProblems', () => {
  const STANDIN = { pid: 5150, path: String.raw`C:\ws\dist\desktop-smoke\José Müller app\resources\aim\node\node.exe` };
  const LINE = `aim: ended a leftover AIM that held port 8123: process 5150 (${STANDIN.path})`;
  const right = () => {
    const r = goodReport();
    r.loads = ['file:///C:/x/starting.html', 'file:///C:/x/failed.html?reason=x', 'file:///C:/x/starting.html', `${ORIGIN}/`];
    return r;
  };
  const check = (over = {}) => leftoverProblems({ report: right(), ex: EX, port: 8123, standin: STANDIN, remaining: [], output: `noise\n${LINE}\nmore`, ...over });

  it('has nothing to say when the stand-in is gone, the shell said so and the window loaded the app signed in', () => {
    assert.deepEqual(check(), []);
  });

  it('reads the line without minding the case Windows spells the path in', () => {
    assert.deepEqual(check({ output: LINE.toUpperCase() }), []);
  });

  it('names a stand-in that still runs, a line that was not said, or said of another process', () => {
    assert.match(check({ remaining: [{ pid: 5150, name: 'node.exe' }] })[0], /the leftover AIM \(process 5150\) that held port 8123: expected ended by the shell, observed still running/);
    assert.match(check({ output: '' })[0], /the shell's own output: expected the line "aim: ended a leftover AIM that held port 8123: process 5150/);
    assert.match(check({ output: LINE.replace('5150', '9') })[0], /the shell's own output/);
  });

  it('names a window that did not load the app (the page of the first start is not asked) or ended on a page of the shell', () => {
    const r = right();
    delete r.page;
    assert.match(check({ report: r })[0], /the app page was never asked/);
    const failed = right();
    failed.loads.push('file:///C:/x/failed.html?reason=y');
    assert.match(check({ report: failed }).join('\n'), /the page the window ends on: expected a page of the app/);
  });

  it('judges the page as the first start does: not signed in, a bridge with other members, Node in the page', () => {
    const r = right();
    r.page.stateStatus = 401;
    r.page.bridge.keys = ['getSettings'];
    r.page.hasRequire = true;
    assert.equal(check({ report: r }).length, 3);
  });
});

describe('startLeftoverProblems', () => {
  const STANDIN = { pid: 5150, path: String.raw`C:\ws\dist\desktop-smoke\José Müller app\resources\aim\node\node.exe` };
  const LINE = `aim: ended a leftover AIM that held port 8123: process 5150 (${STANDIN.path})`;
  const report = () => ({ ...goodReport(), loads: ['file:///C:/x/starting.html', `${ORIGIN}/`] });
  const kept = JSON.stringify({ webPort: 8123, workerPort: 8124 });
  const check = (over = {}) =>
    startLeftoverProblems({ report: report(), ex: EX, port: 8123, standin: STANDIN, remaining: [], output: LINE, settings: { after: kept, webPort: 8123, workerPort: 8124 }, ...over });

  it('has nothing to say when the stand-in was ended, the shell said so, the window is on the saved port and desktop.json still names the saved ports', () => {
    assert.deepEqual(check(), []);
  });

  it('names a saved port that moved: the shell stepped around the port instead of ending the leftover', () => {
    const moved = JSON.stringify({ webPort: 8125, workerPort: 8126 });
    const problems = check({ settings: { after: moved, webPort: 8123, workerPort: 8124 } });
    assert.match(problems[0], /the saved web port in desktop\.json after the start: expected 8123 \(kept/);
    assert.match(problems[1], /the saved worker port in desktop\.json after the start: expected 8124, observed 8126/);
  });

  it('names a settings file that cannot be read, and everything the race-time judge names too', () => {
    assert.equal(check({ settings: { after: '', webPort: 8123, workerPort: 8124 } }).length, 2);
    assert.match(check({ remaining: [{ pid: 5150, name: 'node.exe' }] })[0], /the leftover AIM \(process 5150\) that held port 8123: expected ended by the shell/);
    assert.match(check({ output: '' })[0], /the shell's own output: expected the line/);
  });
});

/** What the supervisor says after a shell killed outright while the supervisor stops in order with an encode running (the real run's lines). */
const ORDERLY = [
  'start: stop: stdin closed: the parent is gone',
  "start: stop: the parent's stop received; asking the worker to stop (POST /shutdown)",
  'start: stop: the worker took the stop request (108 ms)',
  'start: stop: the worker exited with 0 (6842 ms)',
  'start: stop: the web was killed by SIGTERM (6855 ms)',
  "start: stop: every child has ended (6855 ms); letting the helper's job go, exit 0",
  `start: stopped, exit ${ORDERLY_STOP_EXIT}`,
].join('\n');

describe('previousRunProblems (a start right after the shell was killed waits for the earlier run)', () => {
  const said = `noise\n${PREVIOUS_RUN_WAITING_LINE}\n${previousRunStoppedLine(6400)}\nmore`;

  it('is empty when the shell said it waited and that the run had stopped, and reads how long', () => {
    assert.deepEqual(previousRunProblems(said), []);
    assert.equal(waitedMsOf(said), 6400);
    assert.equal(waitedMsOf('nothing'), undefined);
  });

  it('names the line that is missing, with the times that tell whether the old run ended before the start could find it', () => {
    const none = previousRunProblems('aim: something else', { killToStartMs: 2100, killToGoneMs: 1800 });
    assert.equal(none.length, 2);
    assert.match(none[0], /expected the line "aim: another run of AIM still uses the config folder/);
    assert.match(none[1], /config folder is free \(waited N ms\)/);
    assert.ok(none.every((p) => p.includes('gone 1800 ms after the kill, the start began 2100 ms after it')), none.join('\n'));
    assert.equal(previousRunProblems(PREVIOUS_RUN_WAITING_LINE).length, 1, 'a start that began waiting and never said it stopped');
  });

  describe('when the restart worker found the lock free (no refusal: nothing to wait for)', () => {
    const gone = { waitDemanded: false };

    it('does not demand the waiting lines: a start that found the folder free says nothing of a wait', () => {
      assert.deepEqual(previousRunProblems('aim: something else', gone), []);
      assert.deepEqual(previousRunProblems('', gone), []);
    });

    it('still wants a wait that was said to be well-formed: its "free" line, and more than 0 ms', () => {
      assert.deepEqual(previousRunProblems(said, gone), []);
      const unfinished = previousRunProblems(PREVIOUS_RUN_WAITING_LINE, gone);
      assert.equal(unfinished.length, 1);
      assert.match(unfinished[0], /config folder is free \(waited N ms\)/);
      const nothing = previousRunProblems(`${PREVIOUS_RUN_WAITING_LINE}\n${previousRunStoppedLine(0)}`, gone);
      assert.equal(nothing.length, 1);
      assert.match(nothing[0], /more than 0 ms, observed 0/);
    });

    it('is the default that the wait is demanded: the lines are demanded when nothing is said', () => {
      assert.equal(previousRunProblems('aim: something else', { waitDemanded: true }).length, 2);
      assert.equal(previousRunProblems('aim: something else').length, 2);
    });
  });

  it('wants a wait of more than 0 ms: a start that found nothing to wait for proved nothing', () => {
    const problems = previousRunProblems(`${PREVIOUS_RUN_WAITING_LINE}\n${previousRunStoppedLine(0)}`);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /more than 0 ms, observed 0/);
  });
});

// On the Windows agent: the killed shell's AIM.exe stayed listed for 60 s, the old worker (the config folder's lock) ended 17.7 s into its stop, the restart's web came up and the restart's worker found
// the folder free (it was never refused the lock), and the old servers' last lines ("the web was killed", "start: stopped, exit 0") came after the restart's web was up. These are the lines of that run's own log (b57logs/main-aim.log), in their order
// (the two long "process list could not be read" lines shortened).
const B57_FIRST_START = ['▲ Next.js 16.4.5', '- Local:         http://127.0.0.1:52192', '✓ Ready in 0ms', 'aim v1.19.23 starting', 'rclone rcd answered on 127.0.0.1:5572 after 1223 ms (pid 348)'];
const B57_OLD_STOP = [
  'start: stop: stdin closed: the parent is gone',
  "start: stop: the parent's stop received; asking the worker to stop (POST /shutdown)",
  'POST /shutdown received; shutting down',
  'start: stop: the worker took the stop request (1315 ms)',
  'The process list could not be read (Command failed: ...Get-WmiObject...): only the tool itself is ended, what it started may be left running.',
  'The process list could not be read (Command failed: ...Get-WmiObject...): only the tool itself is ended, what it started may be left running.',
];
const B57_OLD_WORKER_END = 'start: stop: the worker exited with 0 (17709 ms)';
const B57_RESTART_WEB = ['▲ Next.js 16.4.5', '- Local:         http://127.0.0.1:52194', '- Network:       http://127.0.0.1:52194', '✓ Ready in 0ms'];
const B57_OLD_END = ['start: stop: the web was killed by SIGTERM (18740 ms)', "start: stop: every child has ended (18741 ms); letting the helper's job go, exit 0", 'start: stopped, exit 0'];
const B57_RESTART_WORKER = ['aim v1.19.23 starting'];
const joined = (...parts) => parts.flat().join('\n');

describe("previousRunDecision (whether the start right after the kill had a previous run to wait for: whether AIM's log holds the restart's worker's refusal of the lock, not a process listing)", () => {
  const REFUSAL = new AlreadyRunning(21_392).message;
  // A real log: the restart's worker was never refused (the old worker had ended): its lines hold no refusal.
  const own = joined(B57_OLD_STOP, B57_OLD_WORKER_END, B57_RESTART_WEB, B57_OLD_END, B57_RESTART_WORKER);
  const earlier = joined(B57_FIRST_START, own);
  // the other shape (the lock was held): the restart's worker is refused, exits 3, and the shell waits; the old worker ends after.
  const heldOwn = joined(B57_OLD_STOP, [REFUSAL], B57_RESTART_WEB, B57_OLD_WORKER_END, B57_OLD_END, B57_RESTART_WORKER);
  const said = `aim smoke: x\n${PREVIOUS_RUN_WAITING_LINE}\n${previousRunStoppedLine(6400)}\nmore`;

  it('reads the refusal the way the worker words it: the class itself builds the text, with any pid, and nothing else matches', () => {
    assert.equal(WORKER_REFUSAL.test(REFUSAL), true);
    assert.equal(WORKER_REFUSAL.test(new AlreadyRunning(1).message), true);
    assert.equal(WORKER_REFUSAL.test('AIM is already running'), false);
    assert.equal(WORKER_REFUSAL.test('aim smoke: the single-instance lock was refused'), false);
    assert.equal(WORKER_REFUSAL.test(own), false);
  });

  it("(a) a real log (no refusal; the old worker's end line before the restart's banner): nothing to wait for, no wait lines demanded; the order is said as information", () => {
    const decision = previousRunDecision(own, earlier);
    assert.equal(decision.demanded, false);
    assert.match(decision.how, /holds no refusal of the restart's worker/);
    assert.match(decision.how, /found the config folder's lock free and there was nothing to wait for/);
    assert.match(decision.how, /the old worker's end line "start: stop: the worker exited with 0 \(17709 ms\)" \(line 7\) is before the restart's first Next banner \(line 8\) \(information only\)/);
    assert.deepEqual(previousRunProblems('aim smoke: something else', { waitDemanded: decision.demanded }), []);
  });

  it("(a) the same when the old worker's end line is from before the restart began", () => {
    const restartOnly = joined(B57_RESTART_WEB, B57_OLD_END, B57_RESTART_WORKER);
    const decision = previousRunDecision(restartOnly, joined(B57_FIRST_START, B57_OLD_STOP, B57_OLD_WORKER_END, restartOnly));
    assert.equal(decision.demanded, false);
    assert.match(decision.how, /is from before the restart began \(information only\)/);
  });

  it("the order of the old worker's end line and the banner is information only: after the banner and no refusal is still nothing to wait for", () => {
    const decision = previousRunDecision(joined(B57_OLD_STOP, B57_RESTART_WEB, B57_OLD_WORKER_END, B57_OLD_END), earlier);
    assert.equal(decision.demanded, false);
    assert.match(decision.how, /is after the restart's first Next banner/);
  });

  it('(b) a refusal line in the restart\'s part: the wait is demanded, and a start with no wait lines is red', () => {
    const decision = previousRunDecision(heldOwn, joined(B57_FIRST_START, heldOwn));
    assert.equal(decision.demanded, true);
    assert.match(decision.how, /holds the restart's worker refusal "AIM is already running on this config folder \(process 21392\)" \(line 7 of the restart's log\), so the shell had a previous run to wait for/);
    assert.equal(previousRunProblems('aim smoke: something else', { waitDemanded: decision.demanded }).length, 2);
  });

  it('(c) a refusal and well-formed wait lines are green', () => {
    assert.deepEqual(previousRunProblems(said, { waitDemanded: previousRunDecision(heldOwn, heldOwn).demanded }), []);
  });

  it('(c) wait lines with no refusal in the log are green too (the marker did not land: information, not a problem)', () => {
    const decision = previousRunDecision(own, earlier);
    assert.equal(decision.demanded, false);
    assert.deepEqual(previousRunProblems(said, { waitDemanded: decision.demanded }), []);
  });

  it('(d) a refusal with a malformed wait is red: the "free" line missing, or 0 ms (and the same without a refusal)', () => {
    for (const waitDemanded of [true, false]) {
      const unfinished = previousRunProblems(PREVIOUS_RUN_WAITING_LINE, { waitDemanded });
      assert.equal(unfinished.length, 1, `waitDemanded ${waitDemanded}`);
      assert.match(unfinished[0], /config folder is free \(waited N ms\)/);
      const nothing = previousRunProblems(`${PREVIOUS_RUN_WAITING_LINE}\n${previousRunStoppedLine(0)}`, { waitDemanded });
      assert.equal(nothing.length, 1, `waitDemanded ${waitDemanded}`);
      assert.match(nothing[0], /more than 0 ms, observed 0/);
    }
  });

  describe('(e) not known: the wait is not demanded, and the sentence says why', () => {
    it('a log that could not be read', () => {
      for (const unread of [[undefined, undefined], [undefined, earlier]]) {
        const decision = previousRunDecision(...unread);
        assert.equal(decision.demanded, undefined);
        assert.match(decision.how, /could not be read.*its wait is not demanded/);
      }
    });

    it('an empty log (or one of blank lines) holds no line at all', () => {
      for (const empty of ['', '\n  \n']) {
        const decision = previousRunDecision(empty, empty);
        assert.equal(decision.demanded, undefined);
        assert.match(decision.how, /holds no line at all.*its wait is not demanded/);
      }
    });
  });
});

describe('movedPortOf (the restart may serve another web port only when desktop.json records the pair it took)', () => {
  const file = (over = {}) => JSON.stringify({ webPort: 52194, workerPort: 52195, startAtSignIn: false, ...over });

  it("is no move when the restart served the saved port (as a string or a number), or the shell's file does not say", () => {
    for (const servedPort of ['52192', 52192]) assert.deepEqual(movedPortOf({ savedPort: 52192, servedPort, settingsText: file({ webPort: 52192 }) }), { moved: false, recorded: false, problems: [] });
    for (const servedPort of [undefined, '']) assert.equal(movedPortOf({ savedPort: 52192, servedPort, settingsText: '' }).moved, false);
  });

  it("is a recorded move when desktop.json holds the served web port and a worker port: the pair is what the run goes on with (52194 and 52195)", () => {
    const moved = movedPortOf({ savedPort: 52192, servedPort: '52194', settingsText: file() });
    for (const workerPort of [1, 65_535]) assert.equal(movedPortOf({ savedPort: 52192, servedPort: '52194', settingsText: file({ workerPort }) }).recorded, true, `worker port ${workerPort}`);
    assert.deepEqual(moved, { moved: true, recorded: true, pair: { webPort: 52194, workerPort: 52195 }, problems: [] });
  });

  it('is a problem, worded as a port the shell moved to and did not remember, when desktop.json holds the old pair', () => {
    const moved = movedPortOf({ savedPort: 52192, servedPort: '52194', settingsText: file({ webPort: 52192, workerPort: 52193 }) });
    assert.equal(moved.moved, true);
    assert.equal(moved.recorded, false);
    assert.equal(moved.pair, undefined);
    assert.deepEqual(moved.problems, ['the web port the start right after the kill served: expected the saved port 52192, or another one that the shell remembered in desktop.json (it was served on 52194), observed desktop.json with "webPort": 52192, "workerPort": 52193: the shell moved to another port and did not remember it']);
  });

  it('is a problem when desktop.json cannot be read or is not an object with a web port and a worker port', () => {
    for (const settingsText of ['', 'not json', 'null', file({ workerPort: 'x' }), file({ webPort: 52196 }), file({ workerPort: 0 }), file({ workerPort: 65_536 }), file({ workerPort: -1 }), file({ workerPort: 52195.5 }), file({ workerPort: 52194 }), file({ workerPort: null })]) {
      const moved = movedPortOf({ savedPort: 52192, servedPort: '52194', settingsText });
      assert.equal(moved.recorded, false, settingsText);
      assert.equal(moved.problems.length, 1, settingsText);
      assert.match(moved.problems[0], /the shell moved to another port and did not remember it$/);
    }
    assert.match(movedPortOf({ savedPort: 52192, servedPort: '52194', settingsText: 'not json' }).problems[0], /observed a desktop.json that cannot be read/);
  });
});

describe('killedShellProblems (what the supervisor says after the shell was killed outright)', () => {
  it('is empty for an orderly stop, with either spelling of "the parent is gone"', () => {
    assert.deepEqual(killedShellProblems(ORDERLY), []);
    assert.deepEqual(killedShellProblems(ORDERLY.replace('stdin closed: the parent is gone', 'stdin failed (read ECONNRESET): the parent is gone')), []);
  });

  it('names the half a stop a killed supervisor leaves: the parent noticed and nothing after', () => {
    const half = ORDERLY.split('\n').slice(0, 2).join('\n');
    assert.deepEqual(killedShellProblems(half).map((p) => p.replace(/^.*expected /, '')), ['the worker taking the stop request, observed the log without it', `the line "start: stopped, exit ${ORDERLY_STOP_EXIT}", observed the log without it`]);
    assert.equal(killedShellProblems('').length, 3);
    assert.match(killedShellProblems('')[0], /observed no log/);
  });

  it('rejects a stop that ended children by force, one that hit the supervisor\'s own bound, and a stop that ended with another code', () => {
    const forced = `${ORDERLY.replace(/start: stopped, exit 0$/, 'start: stopped, exit 1')}\nstart: stop: the kill delay (38000 ms) ran out: ending 1 child(ren) by force`;
    const problems = killedShellProblems(forced);
    assert.ok(problems.some((p) => p.includes('expected no forced end, observed "start: stop: the kill delay (38000 ms) ran out: ending 1 child(ren) by force"')), JSON.stringify(problems));
    assert.ok(problems.some((p) => p.includes('exit 0')), 'the exit code is the orderly one');
    assert.ok(killedShellProblems(`${ORDERLY}\nstart: stop: the supervisor's own bound (43000 ms) ran out with 1 child(ren) still running: ending now, exit 1`).some((p) => p.includes('its own bound not to run out')));
  });
});

describe('the small decisions of the world', () => {
  it('accountOf: the token\'s account in icacls\'s SID form, from what `whoami /user /fo csv /nh` printed, in any language and whatever a name looks like', () => {
    const sid = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
    assert.equal(accountOf(`"test-pc\\alice","${sid}"\r\n`), `*${sid}`);
    assert.equal(accountOf(`"BENUTZER\\ä","${sid}"`), `*${sid}`);
  });

  it('the smoke names its account from the token only: neither of its files reads the session\'s domain or user variables, and every deny entry goes through accountOf', () => {
    // Whole words only: the smoke's own AIM_USERNAME and SMOKE_USERNAME are AIM's, not the session's.
    const sessionVariables = new RegExp(String.raw`\b(?:${['USER', 'DOMAIN'].join('')}|${['USER', 'NAME'].join('')})\b`);
    for (const file of ['app-checks.mjs', 'preflight-app.mjs']) {
      const source = readFileSync(join(import.meta.dirname, file), 'utf8');
      assert.equal(sessionVariables.test(source), false, `${file} reads a variable of the session's account`);
    }
    const preflight = readFileSync(join(import.meta.dirname, 'preflight-app.mjs'), 'utf8');
    assert.equal(preflight.includes('accountOf(env)'), false);
    assert.ok(preflight.includes("'whoami.exe'"));
    assert.ok(preflight.includes('accountDeny('), 'the world makes its deny entries through accountDeny');
    assert.equal(preflight.includes("'/deny'"), false);
    assert.equal(preflight.includes("'/remove:d'"), false);
  });

  it('accountOf: no name is guessed, so output with no SID in it is an error that says what was printed', () => {
    assert.throws(() => accountOf('ERROR: nope'), /whoami did not print the account SID.*ERROR: nope/);
    assert.throws(() => accountOf(''), /whoami did not print the account SID/);
  });

  it('accountOf: only the LAST field counts, so a name that holds an SID-shaped part is never the account', () => {
    const sid = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
    assert.equal(accountOf(String.raw`"S-1-1-0\evil","${sid}"` + '\r\n'), `*${sid}`);
    assert.equal(accountOf(String.raw`"pc\S-1-1-0","${sid}"`), `*${sid}`);
    assert.throws(() => accountOf(String.raw`"pc\S-1-1-0","not a sid"`), /whoami did not print the account SID/);
    assert.throws(() => accountOf(String.raw`"pc\S-1-1-0"`), /whoami did not print the account SID/);
  });
});

describe('accountDeny: the deny entry of the read-only check and its removal name the same account', () => {
  const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
  const rig = (whoamiAnswers) => {
    const calls = [];
    let reads = 0;
    const deny = accountDeny({
      whoami: () => {
        const answer = whoamiAnswers[Math.min(reads, whoamiAnswers.length - 1)];
        reads += 1;
        return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
      },
      icacls: (args) => {
        calls.push(args);
        return Promise.resolve('');
      },
    });
    return { deny, calls, reads: () => reads };
  };

  it('puts the entry and takes it away by the same *SID, reading whoami once', async () => {
    const { deny, calls, reads } = rig([`"pc\\anna","${SID}"\r\n`]);
    await deny.deny('C:\\app', '(OI)(CI)(WD,AD,WEA,WA,DC)');
    await deny.removeDeny('C:\\app');
    await deny.removeDeny('C:\\other');
    assert.deepEqual(calls, [
      ['C:\\app', '/deny', `*${SID}:(OI)(CI)(WD,AD,WEA,WA,DC)`],
      ['C:\\app', '/remove:d', `*${SID}`],
      ['C:\\other', '/remove:d', `*${SID}`],
    ]);
    assert.equal(reads(), 1);
  });

  it('places no deny when whoami fails, and its clean-up fails at the read, not at a guess; the caller\'s own clean-up goes on', async () => {
    const { deny, calls } = rig([new Error('whoami.exe is missing')]);
    await assert.rejects(() => deny.deny('C:\\app', '(OI)(CI)(WD)'), /whoami\.exe is missing/);
    await assert.rejects(() => deny.removeDeny('C:\\app'), /whoami\.exe is missing/);
    // What preflight-app's clean-up does: it catches the failure and goes on to remove the scratch folder.
    assert.equal(await deny.removeDeny('C:\\app').then(() => 'went on', () => 'went on'), 'went on');
    assert.deepEqual(calls, []);
  });

  it('asks whoami again after a failure (a failed read is not kept for the run), and says what was printed when it has no SID', async () => {
    const { deny, calls, reads } = rig([new Error('busy'), 'ERROR: nope', `"pc\\anna","${SID}"`]);
    await assert.rejects(() => deny.deny('C:\\app', '(WD)'), /busy/);
    await assert.rejects(() => deny.deny('C:\\app', '(WD)'), /whoami did not print the account SID.*ERROR: nope/);
    await deny.deny('C:\\app', '(WD)');
    assert.equal(reads(), 3);
    assert.deepEqual(calls, [['C:\\app', '/deny', `*${SID}:(WD)`]]);
  });
});

describe('the small decisions of the world, continued', () => {

  it('isHtmlPage: a page has an html element; an error body or an empty answer is not one', () => {
    assert.equal(isHtmlPage('<!DOCTYPE html><html lang="en"><body>x'), true);
    assert.equal(isHtmlPage('<HTML>'), true);
    assert.equal(isHtmlPage('{"error":"nope"}'), false);
    assert.equal(isHtmlPage(''), false);
    assert.equal(isHtmlPage('<htmlish>'), false);
  });

  it('sessionCookieOf: the session cookie without its attributes, or nothing', () => {
    assert.equal(sessionCookieOf(['theme=dark; Path=/', 'aim_session=abc123; HttpOnly; Path=/']), 'aim_session=abc123');
    assert.equal(sessionCookieOf([]), '');
    assert.equal(sessionCookieOf(['other=1']), '');
  });

  it('splitSmokeOutput: smoke mode\'s own line is told apart from what a launch printed', () => {
    assert.deepEqual(splitSmokeOutput('aim smoke: AIM_DESKTOP_SMOKE is set: x\r\n'), { output: '', smokeLines: ['aim smoke: AIM_DESKTOP_SMOKE is set: x'], engineLines: [] });
    assert.deepEqual(splitSmokeOutput('boom\naim smoke: y\n\n'), { output: 'boom', smokeLines: ['aim smoke: y'], engineLines: [] });
    assert.deepEqual(splitSmokeOutput(''), { output: '', smokeLines: [], engineLines: [] });
  });

  it('splitSmokeOutput: a line of Chromium\'s own log is the engine\'s and is told apart; anything else that looks like one is the app\'s output', () => {
    const engine = String.raw`[28948:1121/071445.516:ERROR:net\disk_cache\blockfile\block_files.cc:445] Failed to open C:\x\window\ShaderCache\data_0`;
    assert.deepEqual(splitSmokeOutput(`${engine}\r\naim smoke: y\n`), { output: '', smokeLines: ['aim smoke: y'], engineLines: [engine] });
    assert.deepEqual(splitSmokeOutput(`boom\n${engine}`), { output: 'boom', smokeLines: [], engineLines: [engine] });
    const notEngine = ['[a:b] x', '[1:2:ERROR:x] y', 'ERROR: [28948:1121/071445.516:ERROR:x] y', '[28948:1121/071445.516:DEBUG:x] y'];
    for (const line of notEngine) assert.deepEqual(splitSmokeOutput(line), { output: line, smokeLines: [], engineLines: [] }, line);
  });

  it('buildProblems: the layout line of the build script must be in its output (what the packager prints is its own and is not read)', () => {
    assert.deepEqual(buildProblems("x\nbuild-desktop: the layout is right (17 files, the shell's archive, the tools, no link)\ny"), []);
    assert.match(buildProblems('build-desktop: the layout is wrong')[0], /the layout is right/);
  });

  it('budgetProblems: the attempts that open a link must fit the shell\'s budget a minute, or the last would be dropped silently', () => {
    assert.deepEqual(budgetProblems(3, 3), []);
    assert.match(budgetProblems(4, 3)[0], /expected at most 3 that open a link .*, observed 4: the last would be dropped silently/);
  });

  it('the page\'s own attempts that ask to open a link fit the shell\'s real budget (window.ts EXTERNAL_OPEN_LIMIT)', () => {
    assert.deepEqual(budgetProblems(NAV_ACTIONS.filter((a) => a.opens).length, EXTERNAL_OPEN_LIMIT), []);
  });
});

describe('windowProblems (visible windows of the app\'s processes)', () => {
  const tree = [{ pid: 10, name: 'AIM.exe' }, { pid: 20, name: 'node.exe' }, { pid: 30, name: 'node.exe' }, { pid: 31, name: 'conhost.exe' }];
  const own = { pid: 10, className: 'Chrome_WidgetWin_1', title: 'AIM' };

  it('lets AIM.exe\'s own windows and windows of other programs be', () => {
    assert.deepEqual(windowProblems({ windows: [own, { pid: 999, className: 'Notepad', title: 'x' }], tree }), []);
  });

  it('is red when no window at all is listed: the app\'s own window is always visible, so an empty listing is a listing that saw nothing (a canary, as the list of programs has)', () => {
    const problems = windowProblems({ windows: [], tree });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /no visible window of AIM\.exe is in the listing: expected the app's own window, observed none \(0 windows of the app's processes\): the listing cannot be trusted/);
  });

  it('is red when only another process\'s window is listed (the listing has no window of AIM.exe in it), and says it with the console window', () => {
    const problems = windowProblems({ windows: [{ pid: 30, className: 'PseudoConsoleWindow', title: '' }], tree });
    assert.equal(problems.length, 2);
    assert.match(problems[0], /no visible window of AIM\.exe is in the listing/);
    assert.match(problems[1], /class PseudoConsoleWindow/);
  });

  it('names the class, title, pid and program of a window that belongs to another process of the tree', () => {
    assert.deepEqual(windowProblems({ windows: [own, { pid: 30, className: 'PseudoConsoleWindow', title: 'C:\\app\\node.exe' }, { pid: 31, className: 'ConsoleWindowClass', title: '' }], tree }), [
      'a visible window of class PseudoConsoleWindow titled "C:\\\\app\\\\node.exe" belongs to node.exe (pid 30): expected a window of AIM.exe\'s own processes only',
      'a visible window of class ConsoleWindowClass titled "" belongs to conhost.exe (pid 31): expected a window of AIM.exe\'s own processes only',
    ]);
  });
});

describe('fuseProblems', () => {
  const OPTIONS = { RunAsNode: 0, EnableNodeOptionsEnvironmentVariable: 2, OnlyLoadAppFromAsar: 5 };
  const EXPECTED = { runAsNode: false, enableNodeOptionsEnvironmentVariable: false, onlyLoadAppFromAsar: true };

  it('wants each fuse of the configuration as it says: on (49) or off (48)', () => {
    assert.deepEqual(fuseProblems({ 0: 48, 2: 48, 5: 49 }, OPTIONS, EXPECTED), []);
  });

  it('names a fuse that is on and should be off, one that is off and should be on, and one that was removed or is not known', () => {
    assert.deepEqual(fuseProblems({ 0: 49, 2: 48, 5: 48 }, OPTIONS, EXPECTED), ['the fuse RunAsNode of AIM.exe: expected off, observed on', 'the fuse OnlyLoadAppFromAsar of AIM.exe: expected on, observed off']);
    assert.deepEqual(fuseProblems({ 0: 48, 2: 114, 5: 49 }, OPTIONS, EXPECTED), ['the fuse EnableNodeOptionsEnvironmentVariable of AIM.exe: expected off, observed code 114']);
    assert.deepEqual(fuseProblems({ 0: 48, 2: 48, 5: 49 }, OPTIONS, { ...EXPECTED, someNewFuse: true }), ['the fuse SomeNewFuse of AIM.exe: expected on, observed code undefined']);
  });
});

describe('manifestProblems, visitProblems, logProblems', () => {
  it('manifestProblems compares two manifests: written, removed and changed files, at most five named', () => {
    const before = new Map([['a', '1:1'], ['b', '2:2'], ['c', '3:3']]);
    const after = new Map([['a', '1:1'], ['b', '2:9'], ['d', '4:4']]);
    assert.deepEqual(manifestProblems(before, after), [
      'the read-only app folder: expected nothing written, observed 1, for example d',
      'the read-only app folder: expected nothing removed, observed 1, for example c',
      'the read-only app folder: expected nothing changed, observed 1, for example b',
    ]);
    assert.deepEqual(manifestProblems(before, new Map(before)), []);
    const many = new Map(Array.from({ length: 9 }, (_, i) => [`f${i}`, '1:1']));
    assert.equal(manifestProblems(new Map([['x', '1:1']]), new Map([['x', '1:1'], ...many]))[0], 'the read-only app folder: expected nothing written, observed 9, for example f0, f1, f2, f3, f4');
  });

  it('visitProblems wants each page 200 and HTML', () => {
    assert.deepEqual(visitProblems([{ path: '/', status: 200, html: true }], 1), []);
    assert.deepEqual(visitProblems([{ path: '/jobs', status: 500, html: false }, { path: '/cards', status: 200, html: false }], 2), [
      'the page /jobs: expected 200 and an HTML page, observed 500 and no <html>',
      'the page /cards: expected 200 and an HTML page, observed 200 and no <html>',
    ]);
  });

  it('logProblems wants each line in the log, and says when there is no log', () => {
    assert.deepEqual(logProblems(`x\n${QUIT_LOG.join('\n')}\n`, QUIT_LOG, 'the log'), []);
    assert.deepEqual(logProblems('', QUIT_LOG, 'the log after the quit'), QUIT_LOG.map((line) => `the log after the quit: expected the line "${line}" in the log, observed no log`));
    assert.match(logProblems('start: stopped, exit 0', QUIT_LOG, 'x')[0], /observed the log without it/);
  });

  it('visitProblems says so when it was given no page, or fewer than were to be visited; manifestProblems says so for an empty manifest', () => {
    assert.deepEqual(visitProblems([]), ['the pages visited as a browser: expected 6, observed 0']);
    assert.deepEqual(visitProblems([{ path: '/', status: 200, html: true }], 1), []);
    assert.match(manifestProblems(new Map(), new Map())[0], /expected a manifest of its files, observed none/);
  });
});

describe('workerLateNote', () => {
  it('says nothing when the first answer came from the worker, and how late it came and how often the state was asked when it was not', () => {
    assert.equal(workerLateNote({ stateStatus: 200, serviceOk: true }), '');
    assert.equal(workerLateNote(undefined), '');
    assert.equal(workerLateNote({ stateAsks: 3, stateWaitedMs: 1500 }), '; the worker came 1.5 s after the web (the state was asked 3 more times)');
    assert.equal(workerLateNote({ stateAsks: 1, stateWaitedMs: 500 }), '; the worker came 0.5 s after the web (the state was asked 1 more time)');
  });
});

// What a launch that was refused the single-instance lock says in smoke mode (apps/desktop/src/relaunch.ts, smoke.ts): the smoke reads the lines to tell a launch that a running AIM acknowledged from one that waited for an AIM
// that was still ending, and a start that found the lock free from one that had to wait for it.
describe('the lines a refused launch says (launchWaitSteps, ackedLaunchProblems, relaunchProblems)', () => {
  const ON = "aim smoke: AIM_DESKTOP_SMOKE is set: this run writes C:/x/shell.json and opens no link of the page in the system's browser";
  const refused = LOCK_REFUSED_LINE;
  const acknowledged = launchWaitLine({ kind: 'acknowledged' });
  const late = launchWaitLine({ kind: 'acknowledged-late', waitedMs: 4100 });
  const waiting = launchWaitLine({ kind: 'waiting' });
  const gained = launchWaitLine({ kind: 'gained', waitedMs: 41_234 });
  const gaveUp = launchWaitLine({ kind: 'gave-up', waitedMs: 90_050 });
  const text = (...lines) => `${lines.join('\n')}\n`;

  it('names each line of a refused launch, in the order they came, and leaves every other line out', () => {
    assert.deepEqual(launchWaitSteps([ON, refused, waiting, gained]), ['refused', 'waiting', 'gained']);
    assert.deepEqual(launchWaitSteps([ON, refused, acknowledged]), ['refused', 'acknowledged']);
    assert.deepEqual(launchWaitSteps([refused, waiting, late]), ['refused', 'waiting', 'acknowledged-late']);
    assert.deepEqual(launchWaitSteps([refused, waiting, gaveUp]), ['refused', 'waiting', 'gave-up']);
    assert.deepEqual(launchWaitSteps([ON]), []);
    assert.deepEqual(launchWaitSteps([`${gained} and more`, `x ${waiting}`]), [], 'a line is the whole line');
  });

  it('reads how long after its refusal a launch took the lock from its lock-taken line, and says nothing when it has none', () => {
    assert.equal(lockTakenMsOf([ON, refused, waiting, gained]), 41_234);
    assert.equal(lockTakenMsOf([ON, refused, waiting]), undefined);
    assert.equal(lockTakenMsOf([]), undefined);
  });

  describe('ackedLaunchProblems: a launch while a live AIM runs is refused the lock and acknowledged', () => {
    it('has nothing to say when both lines are there', () => {
      assert.deepEqual(ackedLaunchProblems({ smokeLines: [ON, refused, acknowledged], output: '' }), []);
    });

    it('names the acknowledged line when the launch waited for an AIM that was ending instead, and quotes what the launch said', () => {
      const problems = ackedLaunchProblems({ smokeLines: [ON, refused, waiting], output: '' });
      assert.equal(problems.length, 1, problems.join('\n'));
      assert.match(problems[0], /^the second launch: expected the acknowledged line \(the running AIM told this launch it was told: "aim smoke: the single-instance lock was refused and the running AIM acknowledged this launch; this launch ends with exit 0"\), observed none; the launch's smoke-mode lines were 3 printed: /);
      assert.ok(problems[0].includes(JSON.stringify(waiting)), problems[0]);
    });

    it('names the refused line when the launch was not refused the lock, and both when it said nothing of either', () => {
      const unrefused = ackedLaunchProblems({ smokeLines: [ON, acknowledged], output: '' });
      assert.equal(unrefused.length, 1);
      assert.match(unrefused[0], /^the second launch: expected the lock-refused line \(a live AIM holds the single-instance lock: "aim smoke: the single-instance lock was refused \(another AIM runs, or one that is ending still holds the profile\)/);
      const nothing = ackedLaunchProblems({ smokeLines: [ON], output: 'a Chromium line' });
      assert.equal(nothing.length, 2, nothing.join('\n'));
      assert.match(nothing[0], /expected the lock-refused line/);
      assert.match(nothing[1], /expected the acknowledged line/);
      assert.ok(nothing[1].includes('its other output was "a Chromium line"'), nothing[1]);
    });

    it('does not take an acknowledgement that came late for the one at once: the line says how late it was', () => {
      const problems = ackedLaunchProblems({ smokeLines: [ON, refused, waiting, late], output: '' });
      assert.equal(problems.length, 1);
      assert.match(problems[0], /expected the acknowledged line .*, observed none/);
      assert.ok(problems[0].includes(JSON.stringify(late)), problems[0]);
    });

    it('says what it judges in the words it is given', () => {
      assert.match(ackedLaunchProblems({ smokeLines: [], output: '' }, 'a third launch')[0], /^a third launch: expected the lock-refused line/);
    });
  });

  describe('stopLaunchProblems: a launch made while AIM stops is refused the lock and acknowledged, at once or at a later ask once a file is being finished', () => {
    it('has nothing to say for the lock-refused line and the acknowledged line, and calls it "at once"', () => {
      const launch = { smokeLines: [ON, refused, acknowledged], output: '' };
      assert.deepEqual(stopLaunchProblems(launch, 'its own output'), []);
      assert.equal(stopLaunchHow(launch), 'at once, while a file was being finished');
    });

    it('has nothing to say for an acknowledgement at a later ask (the waiting line, then the late line), and says that a file was reported after the launch asked', () => {
      const launch = { smokeLines: [ON, refused, waiting, late], output: '' };
      assert.deepEqual(stopLaunchProblems(launch, 'its own output'), []);
      assert.equal(stopLaunchHow(launch), 'late, 4100 ms after it was refused, once a file was reported as being finished');
    });

    it('names a launch that waited and was never acknowledged: no file was being finished while it asked', () => {
      const problems = stopLaunchProblems({ smokeLines: [ON, refused, waiting], output: '' }, 'its own output');
      assert.equal(problems.length, 1);
      assert.match(problems[0], /^its own output: expected the acknowledged line or the late-acknowledged line \(a stopping AIM acknowledges a launch only while it is finishing a file\), observed none; the launch's smoke-mode lines were 3 printed: /);
    });

    it('names a launch that was not refused the lock at all (the old AIM had ended and the launch started a second AIM)', () => {
      const problems = stopLaunchProblems({ smokeLines: [ON], output: '' }, 'its own output');
      assert.match(problems[0], /^its own output: expected the lock-refused line/);
    });
  });

  describe('relaunchProblems: a launch that finds the lock held by an AIM that is ending waits for it, takes the lock, and starts', () => {
    const free = text(ON);
    const waited = text(ON, refused, waiting, gained);

    it('accepts the two ways a start right after a kill can go: the lock was free, or the launch waited and took it', () => {
      assert.deepEqual(relaunchProblems(free, { what: 'the start', waits: false }), []);
      assert.deepEqual(relaunchProblems(waited, { what: 'the start', waits: false }), []);
    });

    it('takes a launch that found the lock free only when its own smoke-mode lines are there: an empty or lost output is not a free lock', () => {
      for (const lost of ['', '\n', `${'[1:1/1:ERROR:net\\x.cc:1] a line of Chromium'}\n`]) {
        const problems = relaunchProblems(lost, { what: 'the start', waits: false });
        assert.equal(problems.length, 1, JSON.stringify(lost));
        assert.match(problems[0], /^the start: expected the launch's own smoke-mode lines \(every launch says first that smoke mode is on\), observed none: the output was empty, could not be read, or held no such line, which is not a lock that was free; the launch's last output lines: /);
      }
      assert.deepEqual(relaunchProblems(`${ON}\n`, { what: 'the start', waits: false }), []);
    });

    it('accepts only the wait when the launch must have waited, and says the lock had been free when it did not', () => {
      assert.deepEqual(relaunchProblems(waited, { what: 'the relaunch', waits: true }), []);
      const problems = relaunchProblems(free, { what: 'the relaunch', waits: true });
      assert.equal(problems.length, 1, problems.join('\n'));
      assert.match(problems[0], /^the relaunch: expected the lock-refused line \(the old AIM still held the single-instance lock when this launch asked for it\), observed none: the launch said nothing of the lock \(it started as a first start; the old AIM had released the lock before the launch asked\); the launch's last output lines: \["aim smoke: AIM_DESKTOP_SMOKE is set/);
    });

    it("adds what the caller knows of the old AIM's stop to the sentence of a launch that found the lock free, and only then", () => {
      const note = "the old AIM's stop took 3053 ms by the supervisor's own count";
      const problems = relaunchProblems(free, { what: 'the relaunch', waits: true, free: note });
      assert.equal(problems.length, 1, problems.join('\n'));
      assert.ok(problems[0].includes(`before the launch asked; ${note}); the launch's last output lines: `), problems[0]);
      assert.deepEqual(relaunchProblems(waited, { what: 'the relaunch', waits: true, free: note }), []);
      const noWait = relaunchProblems(text(ON, refused, gained), { what: 'the start', waits: true, free: note });
      assert.ok(!noWait.join('\n').includes(note), 'a launch that was refused the lock says nothing of how long the old stop was');
    });

    it('names the waiting line when a refused launch did not say it waited, and the lock-taken line when it never took the lock', () => {
      const noWait = relaunchProblems(text(ON, refused, gained), { what: 'the start', waits: false });
      assert.equal(noWait.length, 1, noWait.join('\n'));
      assert.match(noWait[0], /^the start: expected the waiting line after the lock-refused line \(no running AIM acknowledged this launch\), observed none/);
      const noGain = relaunchProblems(text(ON, refused, waiting), { what: 'the start', waits: false });
      assert.equal(noGain.length, 1, noGain.join('\n'));
      assert.match(noGain[0], /^the start: expected the lock-taken line after the waiting line \(the old AIM ended and this launch took the lock\), observed none/);
      assert.ok(noGain[0].includes(JSON.stringify(waiting)), "the launch's last lines are quoted");
    });

    it('names a launch that was acknowledged, or gave up, as one that did not do what a launch after a kill or during a stop does', () => {
      const acked = relaunchProblems(text(ON, refused, acknowledged), { what: 'the start', waits: false });
      assert.ok(acked.some((p) => /^the start: expected no acknowledgement from a running AIM \(the AIM that held the lock was killed or stopping and writes none\), observed the line/.test(p)), acked.join('\n'));
      const lateAck = relaunchProblems(text(ON, refused, waiting, late), { what: 'the start', waits: false });
      assert.ok(lateAck.some((p) => p.includes('expected no acknowledgement')), lateAck.join('\n'));
      const gave = relaunchProblems(text(ON, refused, waiting, gaveUp), { what: 'the start', waits: false });
      assert.ok(gave.some((p) => /^the start: expected this launch to take the lock within the wait, observed the line/.test(p) && p.includes('gives up')), gave.join('\n'));
    });

    it('names lines that came in the wrong order', () => {
      const problems = relaunchProblems(text(ON, waiting, refused, gained), { what: 'the start', waits: false });
      assert.equal(problems.length, 1, problems.join('\n'));
      assert.match(problems[0], /expected the lock-refused, waiting and lock-taken lines in that order, observed waiting, refused, gained/);
    });

    it('quotes the last five lines of what the launch printed, of every kind, and says when it printed none', () => {
      const lines = Array.from({ length: 8 }, (_, i) => `line ${i}`);
      const problems = relaunchProblems(text(...lines, refused, waiting), { what: 'the start', waits: false });
      assert.equal(problems.length, 1);
      assert.ok(problems[0].includes(`the launch's last output lines: ${JSON.stringify(['line 5', 'line 6', 'line 7', refused, waiting])}`), problems[0]);
      assert.match(relaunchProblems('', { what: 'the relaunch', waits: true })[0], /the launch's last output lines: none printed/);
      assert.match(relaunchProblems(undefined, { what: 'the relaunch', waits: true })[0], /the launch's output could not be read/);
    });
  });
});

describe("stopTookOf (how long the old AIM's stop took, from the supervisor's own log)", () => {
  it("reads the supervisor's count of the whole stop when the log has it, and says which line it read", () => {
    const log = ['start: stop: the line "stop" on stdin', 'start: stop: the worker took the stop request (441 ms)', 'start: stop: the worker exited with 0 (2839 ms)', "start: stop: every child has ended (3053 ms); letting the helper's job go, exit 0", 'start: stopped, exit 0'].join('\n');
    assert.deepEqual(stopTookOf(log), { ms: 3053, line: 'start: stop: every child has ended (3053 ms)' });
  });

  it("falls back to the worker's end when the log has no line for the whole stop", () => {
    const log = 'start: stop: the line "stop" on stdin\nstart: stop: the worker exited with 0 (8423 ms)\nstart: stopped, exit 0';
    assert.deepEqual(stopTookOf(log), { ms: 8423, line: 'start: stop: the worker exited with 0 (8423 ms)' });
  });

  it('gives the last of two counts of the same kind (a log of two stops names the later one) and nothing for a log without any', () => {
    assert.equal(stopTookOf('start: stop: every child has ended (10 ms)\nstart: stop: every child has ended (20 ms)').ms, 20);
    assert.equal(stopTookOf('start: stopped, exit 0'), undefined);
    assert.equal(stopTookOf(''), undefined);
    assert.equal(stopTookOf(undefined), undefined);
  });
});

describe('interruptedJobProblems (the import that an orderly stop ended while the app was relaunched)', () => {
  it('has nothing to say for a job that ended failed with a message that says it was interrupted', () => {
    assert.deepEqual(interruptedJobProblems({ id: 8, status: 'failed', message: 'interrupted' }, 8, ['8:fake-long:failed']), []);
    assert.deepEqual(interruptedJobProblems({ id: 8, status: 'failed', message: 'The job was interrupted by a stop' }, 8, []), []);
  });

  it('names the job that is not in the list, one that is not failed, and a failure that was not the stop', () => {
    assert.deepEqual(interruptedJobProblems(undefined, 8, ['7:fake-long:failed']), ['the job 8 of the long card: expected it in the job list, observed ["7:fake-long:failed"]']);
    assert.deepEqual(interruptedJobProblems({ id: 8, status: 'running', message: null }, 8, []), ['the job 8 of the long card: expected it ended failed by the orderly stop that the relaunch met, observed running']);
    assert.deepEqual(interruptedJobProblems({ id: 8, status: 'failed', message: 'ffmpeg exited 1' }, 8, []), ['the job 8 of the long card: expected its message to say it was interrupted, observed "ffmpeg exited 1"']);
    assert.deepEqual(interruptedJobProblems({ id: 8, status: 'failed' }, 8, []), ['the job 8 of the long card: expected its message to say it was interrupted, observed null']);
  });

  it('names the card the caller says the job was of, the long card when it says none', () => {
    assert.deepEqual(interruptedJobProblems({ id: 8, status: 'running', message: null }, 8, [], 'big'), ['the job 8 of the big card: expected it ended failed by the orderly stop that the relaunch met, observed running']);
    assert.deepEqual(interruptedJobProblems(undefined, 8, ['7:fake-big:failed'], 'big'), ['the job 8 of the big card: expected it in the job list, observed ["7:fake-big:failed"]']);
    assert.deepEqual(interruptedJobProblems({ id: 8, status: 'failed', message: 'interrupted' }, 8, [], 'big'), []);
  });
});

describe('readFailure (a read of the app\'s web that failed names its step, what it read, and where)', () => {
  it('names the step, what was read and the address, and what undici said and why', () => {
    const refused = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:41263'), { code: 'ECONNREFUSED' }) });
    assert.equal(readFailure('relaunch during a quit', 'the job list', 'http://127.0.0.1:41263', refused), 'relaunch during a quit: could not read the job list from http://127.0.0.1:41263: fetch failed (ECONNREFUSED: connect ECONNREFUSED 127.0.0.1:41263)');
  });

  it('says only what it was told when the error has no cause, and takes a message that is not an error as it is', () => {
    assert.equal(readFailure('read-only run', 'the pages', 'http://127.0.0.1:1', new Error('GET /api/jobs answered 500')), 'read-only run: could not read the pages from http://127.0.0.1:1: GET /api/jobs answered 500');
    assert.equal(readFailure('s', 'x', 'o', 'broken'), 's: could not read x from o: broken');
    assert.equal(readFailure('s', 'x', 'o', Object.assign(new Error('fetch failed'), { cause: new Error('socket hang up') })), 's: could not read x from o: fetch failed (socket hang up)');
  });
});
