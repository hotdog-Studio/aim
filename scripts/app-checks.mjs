// What the app smoke requires of what it saw: pure judges, each returning sentences (an empty list when all is right) that name what
// was expected and what was observed, so a red run says what it saw. scripts/preflight-app.mjs gathers the facts; scripts/app-checks.test.mjs runs these on every shape.
import path from 'node:path';
import { URL } from 'node:url';
import { LOCK_REFUSED_LINE, SMOKE_FORMAT, STATE_WAIT_MS, probeProblems } from '../apps/desktop/src/smoke.ts';
import { NO_TRAY_HOST_LINE, TRAY_HOST_ANSWERED_LINE } from '../apps/desktop/src/tray-host-linux.ts';
import { launchWaitLine } from '../apps/desktop/src/relaunch.ts';
import { AlreadyRunning } from '../apps/worker/src/config-dir.ts';
import { REFUSED } from '../apps/desktop/src/ipc.ts';
import { PREVIOUS_RUN_WAITING_LINE } from '../apps/desktop/src/previous-run.ts';
import { MENU_BACK, MENU_COPY, MENU_COPY_LINK, MENU_CUT, MENU_FORWARD, MENU_OPEN_IN_BROWSER, MENU_PASTE, MENU_RELOAD, MENU_SELECT_ALL, MENU_UNDO, SANDBOX_OFF_LINE, STARTING_HEADING, portTakenText } from '../apps/desktop/src/texts.ts';
import { NATIVE_TOOLS } from './smoke-options.mjs';

const win = path.win32;
const json = (value) => JSON.stringify(value);

/** The name of the program the app starts from its folder, per platform (the packager's: `AIM.exe`, and `aim` for the Linux app). */
export const PROGRAM_NAME = { win32: 'AIM.exe', linux: 'aim' };

/** The pattern that names a process of the app's own program (the shell and Chromium's helpers, all the same program), per platform. */
const PROGRAM_PROCESS = { win32: /^AIM\.exe$/i, linux: /^aim$/ };

/**
 * Whether `child` is `parent` or lies under it: on Windows as Windows reads paths (either slash, any case), on Linux as POSIX does (absolute paths, case matters). A path that
 * is not absolute is under nothing on Linux.
 */
export function isUnder(child, parent, platform = 'win32') {
  if (typeof child !== 'string' || child === '') return false;
  if (platform === 'linux') {
    if (!child.startsWith('/')) return false;
    const inside = path.posix.relative(path.posix.resolve(parent), path.posix.resolve(child));
    return inside === '' || (!inside.startsWith('..') && !path.posix.isAbsolute(inside));
  }
  const relative = win.relative(win.resolve(parent), win.resolve(child));
  return relative === '' || (!relative.startsWith('..') && !win.isAbsolute(relative));
}

/** The keys `window.aimDesktop` has in this release (apps/desktop/src/bridge.ts, sorted). */
export const BRIDGE_KEYS = ['checkForUpdates', 'deviceAttached', 'getOtherDevices', 'getSettings', 'getUpdateState', 'importFolderNote', 'installKind', 'menuEntry', 'notify', 'onSettingsChanged', 'onUpdateState', 'openLogFolder', 'pickFile', 'pickFolder', 'platform', 'sandboxOff', 'setActivity', 'setOtherDevices', 'setSettings', 'setUnread', 'updateAction', 'version'];

/** The permissions the page may not be given: each must read `denied` from inside the page. */
export const REFUSED_PERMISSIONS = ['geolocation', 'notifications', 'camera', 'microphone', 'clipboard-read'];

/** Adds `what: expected X, observed Y` to `problems` unless `ok`. */
function need(problems, ok, what, expected, observed) {
  if (!ok) problems.push(`${what}: expected ${expected}, observed ${observed}`);
}

/** The folders Electron put its own data in (`app.getPath`) that must all lie inside the run's throw-away profile. */
const REDIRECTED = ['userData', 'sessionData', 'logs', 'crashDumps', 'temp', 'appData'];

/** For the log of a green start: how late the worker came after the web, when the shell had to ask the state again (apps/desktop/src/smoke.ts); else nothing. */
export function workerLateNote(page) {
  if (page?.stateWaitedMs === undefined) return '';
  const asks = page.stateAsks ?? 0;
  return `; the worker came ${page.stateWaitedMs / 1000} s after the web (the state was asked ${asks} more time${asks === 1 ? '' : 's'})`;
}

/**
 * The problems of what the page heard of its settings changing, through the subscription of its bridge (apps/desktop/src/smoke.ts `SETTINGS_PUSH_PROBE`): the flip of openOnCard and the flip
 * back were each pushed, with the value they set and a sequence number that grows, nothing came after the unsubscribe, and openOnCard was left as it was. This is the proof of the preload's
 * real `ipcRenderer.on` and of the functions that cross the context bridge, which only the packaged app can give.
 */
export function settingsPushProblems(push) {
  if (push === undefined || push === null) return ["the settings push: expected the page's probe to have run, observed none"];
  const problems = [];
  need(problems, push.error === undefined, 'the settings push', 'no error', push.error);
  const heard = Array.isArray(push.heard) ? push.heard : [];
  need(problems, heard.length === 2, 'the pushes the page heard while subscribed', '2 (the flip and the flip back), each within the wait', json(heard));
  if (heard.length === 2) {
    need(problems, heard[0].openOnCard === !push.before && heard[1].openOnCard === push.before, 'the value of each push', `openOnCard ${!push.before} then ${push.before}`, json(heard.map((h) => h.openOnCard)));
    const numbers = heard.map((h) => h.revision);
    need(problems, numbers.every((n) => typeof n === 'number') && numbers[1] > numbers[0], 'the sequence numbers of the pushes', 'numbers that grow', json(numbers));
  }
  need(problems, push.late === 0, 'pushes heard after the unsubscribe', 'none', push.late);
  need(problems, push.restored === true, 'openOnCard after the probe', 'as it was before', 'not restored');
  return problems;
}

/** The line the run prints when the push was heard right: how many pushes, and that none came after the unsubscribe. */
export function settingsPushLine(push) {
  return `the window heard its settings change (${push.heard.length} ${push.heard.length === 1 ? 'push' : 'pushes'}, ${push.late === 0 ? 'none' : push.late} after the unsubscribe)`;
}

/** The platform a run's expectation is for: Windows unless it says otherwise (the expectation of a Windows run has no platform). */
const platformOf = (ex) => ex.platform ?? 'win32';

/** The problems of the page's side of the file: the window loaded the app signed in, the bridge, the tools. */
function pageProblems(page, ex, platform) {
  const problems = [];
  if (page === undefined) return ['the app page was never asked: the file has no `page` (the window did not load the app, or the questions failed)'];
  need(problems, new URL(page.url).origin === ex.origin, 'the window\'s page', `an address on ${ex.origin}`, page.url);
  // The worker may answer later than the web: the shell asked the state again for `stateWaitedMs` (apps/desktop/src/smoke.ts), and what is judged is its last answer.
  const waited = page.stateWaitedMs === undefined ? '' : ` (asked again for ${page.stateWaitedMs / 1000} s)`;
  need(problems, page.stateStatus === 200, 'the page asked the web who it is (/api/state, with the header the window adds)', 'status 200: signed in', `${page.stateStatus}${waited}`);
  need(problems, page.serviceOk === true, "the dashboard's status strip", "Service ok (the page's own status strip, its stream once it has connected)", `not ok${waited}`);
  need(problems, page.hasRequire === false && page.hasProcess === false, 'Node in the page', 'no `require` and no `process`', json({ require: page.hasRequire, process: page.hasProcess }));
  need(problems, page.bridge !== null && json(page.bridge.keys) === json(BRIDGE_KEYS), 'the bridge window.aimDesktop', `the keys ${BRIDGE_KEYS.join(', ')}`, page.bridge === null ? 'none' : page.bridge.keys.join(', '));
  need(problems, page.bridge?.version === ex.version && page.bridge?.platform === platform, 'the bridge\'s information', `version ${ex.version}, platform ${platform}`, json({ version: page.bridge?.version, platform: page.bridge?.platform }));
  need(problems, page.settings !== undefined && page.settingsError === undefined, 'getSettings() called from the app page', 'the settings', page.settingsError ?? 'nothing');
  need(problems, page.settings === undefined || typeof page.settings.revision === 'number', 'getSettings() called from the app page', 'the settings with a sequence number', json(page.settings));
  need(problems, page.frameBridge === 'undefined', 'window.aimDesktop in a sub-frame', 'undefined', page.frameBridge);
  need(problems, page.settingsRefused?.includes(REFUSED) === true, 'setSettings with a key the page may not change (the web\'s own port)', `a refusal that says "${REFUSED}"`, page.settingsRefused);
  problems.push(...settingsPushProblems(page.settingsPush));
  for (const name of REFUSED_PERMISSIONS) need(problems, page.permissions?.[name] === 'denied', `the permission ${name}`, 'denied', page.permissions?.[name]);
  need(problems, page.notificationPermission === 'denied', 'Notification.permission', 'denied', page.notificationPermission);
  return problems;
}

/**
 * The problems of the tools list: the three the smoke needs are found in the app's tools folder, every other found one is bundled and inside the app's own folder (the Immich
 * CLI is a package of the worker's, not a program in the tools folder), none comes from PATH, and every missing one is marked unavailable on this system.
 */
export function toolProblems(tools, places, required = NATIVE_TOOLS) {
  if (!Array.isArray(tools)) return ['the tools list: expected the worker\'s `health.tools`, observed none'];
  const problems = [];
  for (const name of required) {
    const tool = tools.find((t) => t.name === name);
    need(problems, tool?.found === true, `the tool ${name}`, 'found by the worker', tool === undefined ? 'not listed' : 'not found');
  }
  for (const tool of tools) problems.push(...oneToolProblems(tool, places, required));
  return problems;
}

/** The problems of one tool of the list: where it was found, and how the worker reports it (or that it is missing and says it is unavailable). `places` is `toolProblems`'s. */
function oneToolProblems(tool, { appDir, toolsDir, platform = 'win32', systemPrograms = [] }, required) {
  const problems = [];
  if (systemPrograms.includes(tool.name)) {
    // A program the system provides (the card readers' lsblk, mount ...): found on the PATH the run gave the app, never inside the app's folder; one the system lacks is missing, which
    // is the system's to have and not the app's to ship.
    if (tool.found) need(problems, typeof tool.path === 'string' && tool.path !== '' && !isUnder(tool.path, appDir, platform), `where the worker found ${tool.name} (a program of the system)`, `outside ${appDir}`, tool.path);
  } else if (tool.found) {
    // `aim-helper` is the Windows helper, which the worker finds by the supervisor's own path; the Immich CLI ships as a package of the worker.
    const where = required.includes(tool.name) ? toolsDir : appDir;
    need(problems, isUnder(tool.path, where, platform), `where the worker found ${tool.name}`, `inside ${where} (never PATH)`, tool.path);
    need(problems, tool.bundled === true || tool.name === 'aim-helper', `${tool.name} as the worker reports it`, 'bundled (shipped with the app)', 'not bundled');
  } else {
    need(problems, tool.unavailable === true, `the tool ${tool.name} that was not found`, 'marked unavailable on this system', 'missing and not marked unavailable');
  }
  return problems;
}

/**
 * A report that never came is said as that, once, with how long the shell waited for it before it wrote `toolsReportCame: false` (STATE_WAIT_MS in apps/desktop/src/smoke.ts): a list
 * the worker never filled is no list of tools "not listed" one by one.
 */
const TOOLS_REPORT_WAIT_S = STATE_WAIT_MS / 1000;

/** The problems of the page's tools: the worker's report never came (the shell's file says so), or the report is judged tool by tool (`toolProblems`). */
function toolsReportProblems(page, ex) {
  if (page?.toolsReportCame === false) return [`the worker's tools report never came within ${TOOLS_REPORT_WAIT_S} s (its first health check had not ended, or failed: the worker's log says which)`];
  return toolProblems(page?.tools, ex);
}

/** The name of a settings file the Settings page saves (`aim-settings-<date>.json`), whole: a name with a path in it is no such name. */
const SETTINGS_FILE_NAME = /^aim-settings-\d{4}-\d{2}-\d{2}\.json$/;

/**
 * The problems of the settings file the page saved through the window (apps/desktop/src/smoke.ts `savedSettingsFile`): the window's download handling wrote a file of the right name with
 * something in it, with no dialog, into the smoke's own folder. A file that was not saved is said with the step the shell gave.
 */
export function savedFileProblems(saved) {
  const notSaved = 'the settings file was not saved from the window';
  if (saved === undefined || saved === null) return [`${notSaved}: expected a name and a size, observed no record`];
  if (typeof saved.error === 'string') return [`${notSaved}: ${saved.error}`];
  const problems = [];
  need(problems, typeof saved.name === 'string' && SETTINGS_FILE_NAME.test(saved.name), 'the settings file saved from the window', 'a name of the form aim-settings-<date>.json', json(saved.name));
  need(problems, typeof saved.bytes === 'number' && saved.bytes > 0, 'the settings file saved from the window', 'more than 0 bytes', saved.bytes);
  return problems;
}

/**
 * The problems of the shell's file, or of its first part: `ex` is `{ version, appDir, root, origin, toolsDir }`. `root` is the run's throw-away profile (the folder
 * LOCALAPPDATA, APPDATA, TEMP and USERPROFILE were pointed into): every folder the shell reports for its own data must lie inside it, which is what makes the redirection certain.
 */
export function reportProblems(report, ex) {
  if (report === undefined || report === null) return [`the shell's file: expected format ${SMOKE_FORMAT}, observed no readable file`];
  if (report.format !== SMOKE_FORMAT) return [`the shell's file: expected format ${SMOKE_FORMAT}, observed ${json(report.format)}`];
  const problems = [];
  need(problems, report.errors.length === 0, 'the checks the shell made of itself', 'no error', json(report.errors));
  need(problems, report.stage === 'checked', 'the shell\'s stage', 'checked', report.stage);
  problems.push(...appProblems(report.app, ex), ...loadProblems(report, ex), ...pageProblems(report.page, ex, platformOf(ex)), ...toolsReportProblems(report.page, ex), ...windowReadProblems(report), ...savedFileProblems(report.savedSettingsFile));
  const tabs = (report.processes ?? []).filter((p) => p.type === 'Tab');
  // Electron's `sandboxed` metric exists on Windows and macOS only: on Linux the renderers' sandbox is proved from outside, by `sandboxProblems`.
  if (ex.platform === 'linux') need(problems, tabs.length > 0, 'the renderer process', 'one listed by the app', 'none');
  else need(problems, tabs.length > 0 && tabs.every((p) => p.sandboxed === true), 'the renderer process', 'sandboxed', json(tabs.map((p) => p.sandboxed)));
  if (report.probes === undefined) problems.push('the header probes: expected a result, observed none');
  else problems.push(...probeProblems(report.probes).map((sentence) => `the header rule: ${sentence}`));
  return problems;
}

/** The address every attempt of the page to leave names (apps/desktop/src/smoke.ts `NAV_ACTIONS`). */
const NAV_TARGET = 'https://example.com/aim-smoke-';

/**
 * The problems of the attempts the page made to leave its origin: a link the user would click (`location`, `window.open`, a form posted elsewhere) asks for ONE external open of
 * its own address and leaves the window where it was; a frame of another origin asks for none; the shell's own loads fire none of the events that tell a navigation, and the
 * recorder holds no link that no attempt asked for.
 */
export function navigationProblems(report) {
  const navigation = report.navigation;
  if (navigation === undefined) return ['the page\'s attempts to leave its origin: expected a result, observed none'];
  const problems = [];
  const pageUrl = report.page?.url;
  const origin = typeof pageUrl === 'string' ? new URL(pageUrl).origin : undefined;
  if (origin === undefined) problems.push('the page\'s address: expected one, observed none');
  for (const action of navigation.actions) {
    const opens = !action.name.startsWith('an iframe');
    const wanted = opens ? 1 : 0;
    need(problems, action.opened.length === wanted && action.opened.every((url) => url.startsWith(NAV_TARGET)), `links asked to open by "${action.name}"`, `${wanted} on ${NAV_TARGET}…`, json(action.opened));
    if (origin !== undefined) need(problems, new URL(action.url).origin === origin, `the window after "${action.name}"`, `still on ${origin}`, action.url);
    // The premise of the shell's guard (Electron 45): a navigation of the main frame is told to will-frame-navigate. The window.open attempt is the window-open handler's, not an event.
    if (action.name.startsWith('location') || action.name.startsWith('a form')) {
      const target = NAV_TARGET + (action.name.startsWith('location') ? 'location' : 'post');
      need(problems, action.events.some((event) => event.event === 'will-frame-navigate' && event.url === target), `the events of "${action.name}"`, `will-frame-navigate for ${target} (Electron 45 fires that one for a main-frame navigation)`, json(action.events.map((event) => event.event)));
    }
  }
  need(problems, navigation.actions.length === 4, 'the attempts to leave the origin', '4 (location, window.open, a form, an iframe)', navigation.actions.length);
  const asked = navigation.actions.flatMap((action) => action.opened);
  need(problems, json(report.openedExternal) === json(asked), 'links the shell asked to open', 'those of the attempts and no others', json(report.openedExternal));
  const own = navigation.events.filter((event) => report.loads.includes(event.url));
  need(problems, own.length === 0, 'navigation events fired for the shell\'s own loads', 'none', json(own));
  return problems;
}

/** The keys the smoke sends the page, as the page names them when they arrive. */
const KEYS_SENT = ['f5', 'ctrl+r', 'ctrl+shift+i'];

/** The only items the window's right-click menu may hold (apps/desktop/src/context-menu.ts): never developer tools, a new window, Save as, search, share or a spelling list. */
const MENU_LABELS = [MENU_UNDO, MENU_CUT, MENU_COPY, MENU_PASTE, MENU_SELECT_ALL, MENU_COPY_LINK, MENU_OPEN_IN_BROWSER, MENU_BACK, MENU_FORWARD, MENU_RELOAD];

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** The element the page found at the point, as a selector would write it, with whether it takes text and whether it is a link. */
function elementText(hit) {
  const id = hit.id ? '#' + hit.id : '';
  const classes = hit.className ? '.' + hit.className.trim().replaceAll(/\s+/g, '.') : '';
  const editable = hit.editable ? 'editable' : 'not editable';
  const link = hit.link ? 'a link' : 'no link';
  return `at the point: ${hit.tag}${id}${classes}, ${editable}, ${link}`;
}

/** What the page said was at the point the right-click landed on, in words (its own answer, or why it gave none). */
function underText(under) {
  if (typeof under.error === 'string') return `the page could not say what is at the point: ${under.error}`;
  const at = under.element === null ? 'nothing at the point' : elementText(under.element);
  const [width, height] = under.viewport ?? [0, 0];
  const focus = under.focused ? 'focused' : 'not focused';
  return `${at}; the window ${width}x${height}, ${under.visibility}, ${focus}; the page ${under.ready}; ${plural(under.selection ?? 0, 'character')} selected`;
}

/** How many `context-menu` events the window heard and when (a file of an older shape holds no count). */
function eventsText(events) {
  if (events === undefined) return 'no count of context-menu events recorded';
  if (events.length === 0) return 'the window heard no context-menu event';
  return `the window heard ${plural(events.length, 'context-menu event')}, at ${events.join(', ')} ms`;
}

/** The first line of an error's text, whatever line end it has (the later lines are a stack, with the paths of the machine it came from): a line of the red report is never split. */
const firstLineOf = (text) => String(text).split(/[\r\n\u2028\u2029]/).find((line) => line.trim() !== '')?.trim() ?? '';

/** What the window heard of the right-click, and the error of a menu the shell could not make (each error to its first line). */
function heardText(menu) {
  const heard = eventsText(menu.events);
  const failures = menu.popupErrors;
  if (failures === undefined) return heard;
  const failed = failures.length === 0 ? 'no menu error' : 'the menu failed: ' + failures.map((failure) => firstLineOf(failure)).join('; ');
  return heard + '; ' + failed;
}

/** What the file records of the right-click, in words: the clicks and when each was sent, whether a menu came, what the window heard, and what the page said was at the point before each click. */
function menuRecord(menu) {
  const clicks = menu.clicks ?? [];
  const sent = clicks.length === 0 ? 'no clicks recorded' : `${plural(clicks.length, 'click')} sent, at ${clicks.join(', ')} ms`;
  const came = (menu.popups ?? []).length === 0 ? 'no menu came' : `menus came at ${(menu.menuMs ?? []).join(', ')} ms`;
  const looks = menu.under === undefined ? [] : [menu.under].flat();
  const under = looks.length === 0 ? 'nothing recorded of the point' : looks.map((look, index) => `before click ${index + 1}, ${underText(look)}`).join('; ');
  return `${sent}; ${came}; ${heardText(menu)}; ${under}`;
}

/**
 * The line a run prints about the right-click, on a pass too: when the first menu came, counted from the first click, how many clicks were sent and which one raised it. Nothing when the file holds no right-click.
 */
export function menuLine(report) {
  const menu = report.contextMenu;
  if (menu === undefined) return undefined;
  if ((menu.popups ?? []).length === 0) return 'the right-click: no menu came';
  const first = (menu.menuMs ?? [])[0];
  if (first === undefined) return 'the right-click: a menu came (the file holds no time for it)';
  const clicks = menu.clicks ?? [];
  if (clicks.length <= 1) return `the right-click: the first menu came ${first} ms after the click (${plural(Math.max(clicks.length, 1), 'click')} sent)`;
  if (menu.raisedBy === undefined) return `the right-click: the first menu came ${first} ms after the first click (${plural(clicks.length, 'click')} sent, the second at ${clicks[1]} ms)`;
  return `the right-click: the first menu came ${first} ms after the first click, raised by click ${menu.raisedBy} of ${clicks.length} (the second was sent at ${clicks[1]} ms)`;
}

/** A page as the line names it: the file name of a page of the shell (`file:`), the origin and path of any other. Never the query (the shell's pages carry their text in it) or the fragment. */
function pageName(address) {
  try {
    const url = new URL(address);
    if (url.protocol === 'file:') return decodeURIComponent(url.pathname.slice(url.pathname.lastIndexOf('/') + 1));
    return `${url.origin}${url.pathname}`;
  } catch {
    return String(address).split('?')[0].split('#')[0];
  }
}

/** One page event as the line says it. */
function pageEventText(entry) {
  const at = `at ${entry.ms} ms`;
  switch (entry.event) {
    case 'start': return `start ${pageName(entry.url)} ${at}`;
    case 'fail': return `fail ${pageName(entry.url)} (${entry.code} ${entry.description}) ${at}`;
    case 'finish': return `finish ${pageName(entry.url)} ${at}`;
    case 'renderer gone': return `the renderer gone (${entry.reason}, exit code ${entry.exitCode}) ${at}`;
    default: return `Chromium's ${[entry.type, 'process', entry.name, 'gone'].filter((word) => word !== '').join(' ')} (${entry.reason}, exit code ${entry.exitCode}) ${at}`;
  }
}

/**
 * The line a run prints about the window's pages: each start, failure and finish of a load, the renderer or Chromium process that ended, in order, with the milliseconds since the shell's recorder began.
 * Information only (nothing is judged on it): a red start names what happened to the starting page and when.
 */
export function pageEventsLine(report) {
  const events = report?.pageEvents ?? [];
  if (events.length === 0) return "the window's page events: none recorded";
  return `the window's page events: ${events.map((entry) => pageEventText(entry)).join(', ')}`;
}

/**
 * The problems of the right-click the smoke sent the app's page: the click raised at least one menu, and any menu it raised holds the menu's own items only. Judged apart from the file (like `navigationProblems`): a red here is one finding and
 * does not stop the checks that follow. That the click raises a menu at all is a demand since 1.19.26: release builds showed the menu on the Windows agent. A missing menu is reported with what the file recorded
 * (the clicks, the context-menu events the window heard, the error of a menu that could not be made, and what the page said was at the point before each click), because the same red can be a click the page never took, a menu that came too late
 * or one that could not be made, and the record is what tells them apart.
 */
export function contextMenuProblems(report) {
  const menu = report.contextMenu;
  if (menu === undefined) return ['the right-click menu: expected a result, observed none'];
  const problems = [];
  const popups = menu.popups ?? [];
  need(problems, popups.length >= 1, 'menus the right click raised', 'at least one menu', `${popups.length} (${menuRecord(menu)})`);
  const stray = popups.flat().filter((label) => !MENU_LABELS.includes(label));
  need(problems, stray.length === 0, 'items in the right-click menu', `only ${MENU_LABELS.join(', ')}`, stray.join(', ') || 'none');
  return problems;
}

/** The problems of what the shell's own window shows of itself: no menu, its title, and keys that reached the page and did nothing (no reload, DevTools shut). */
export function windowReadProblems(report) {
  const problems = [];
  need(problems, report.menuIsNull === true, 'the application menu (Menu.getApplicationMenu())', 'null: no menu, so no accelerator of one', json(report.menuIsNull));
  need(problems, typeof report.windowTitle === 'string' && report.windowTitle.includes('AIM'), 'the window\'s title', 'one that says AIM', json(report.windowTitle));
  const inputs = report.inputs;
  if (inputs === undefined) {
    problems.push('the keys Ctrl+R, F5 and Ctrl+Shift+I sent to the page: expected a result, observed none');
    return problems;
  }
  const delivered = inputs.delivered ?? [];
  need(problems, KEYS_SENT.every((key) => delivered.includes(key)), 'the keys that reached the page (so that "nothing happened" is not "nothing arrived")', KEYS_SENT.join(', '), delivered.join(', ') || 'none');
  // A load's START is counted (it is immediate); a reload that finishes after the wait, or that wiped what the page recorded, is still a reload.
  if (inputs.loadStartsAfter !== inputs.loadStartsBefore) problems.push(`the page reloaded: the window began to load ${inputs.loadStartsAfter - inputs.loadStartsBefore} time(s) after F5, Ctrl+R and Ctrl+Shift+I, expected none`);
  need(problems, inputs.loadsAfter === inputs.loadsBefore, 'loads the window made after F5, Ctrl+R and Ctrl+Shift+I', 'none', inputs.loadsAfter - inputs.loadsBefore);
  need(problems, inputs.devToolsOpened === false, 'the developer tools after Ctrl+Shift+I', 'shut', 'open');
  return problems;
}

/** The problems of the facts about the app: the version, the program, and every folder of Electron's inside the throw-away profile. */
export function appProblems(app, ex) {
  if (app === undefined) return ['the shell\'s file: expected the facts of the app, observed none'];
  const problems = [];
  need(problems, app.version === ex.version && app.packaged === true, 'the app', `version ${ex.version}, packaged`, json({ version: app.version, packaged: app.packaged }));
  const platform = platformOf(ex);
  const program = platform === 'linux' ? path.posix.join(ex.appDir, PROGRAM_NAME.linux) : win.join(ex.appDir, PROGRAM_NAME.win32);
  const runs = platform === 'linux' ? app.execPath === program : win.resolve(app.execPath).toLowerCase() === program.toLowerCase();
  need(problems, runs, 'the program that runs', program, app.execPath);
  need(problems, isUnder(app.resourcesPath, ex.appDir, platform), 'the resources folder', `inside ${ex.appDir}`, app.resourcesPath);
  for (const name of REDIRECTED) need(problems, isUnder(app.paths?.[name], ex.root, platform), `Electron's ${name} folder`, `inside the throw-away profile ${ex.root}`, app.paths?.[name]);
  return problems;
}

/** The folder the AppImage's runtime extracts the app into: `appimage_extracted_<hex>`, a direct child of the temp folder the run was given. */
const EXTRACTED_FOLDER = /^appimage_extracted_[0-9a-f]+$/;

/**
 * Linux: the folder the run's shell runs from is one the runtime made for it, a direct child of the run's own temp folder `tmpdir` named `appimage_extracted_<hex>` (and not the folder of the smoke's copy of the
 * AppImage, nor a folder of another run). Every comparison of the run with the app's folder uses this one.
 */
export function extractedFolderProblems({ appDir, tmpdir }) {
  const inside = path.posix.dirname(appDir) === path.posix.resolve(tmpdir) && EXTRACTED_FOLDER.test(path.posix.basename(appDir));
  const problems = [];
  need(problems, inside, 'the folder the app runs from', `a folder named appimage_extracted_<hex> directly inside the run's own temp folder ${tmpdir}`, appDir);
  return problems;
}

/** Linux: the shell (a row of the inspection) says in its own environment (APPIMAGE) that it runs from the very AppImage the run started, `file`. */
export function appImageProblems(shell, file) {
  const problems = [];
  need(problems, shell.appImage === file, `APPIMAGE in the environment of the shell (pid ${shell.pid})`, file, shell.appImage ?? 'not set');
  return problems;
}

/** The problems of what the window loaded: the shell's own page first, then the app's origin only, and no bridge on the shell's pages. */
function loadProblems(report, ex) {
  const problems = [];
  const appLoads = report.loads.filter((url) => !url.startsWith('file:'));
  need(problems, report.loads[0]?.startsWith('file:') === true, 'the first page the window loads', 'the shell\'s starting page (file:)', report.loads[0]);
  need(problems, appLoads.length > 0 && appLoads.every((url) => new URL(url).origin === ex.origin), 'every page the window loaded outside the shell\'s own', `on ${ex.origin} only`, json(appLoads));
  need(problems, report.shellPages.length > 0 && report.shellPages.every((p) => p.bridge === 'undefined'), 'window.aimDesktop on the shell\'s own pages', 'undefined on each', json(report.shellPages.map((p) => p.bridge)));
  // The starting page's inline script ran under its CSP and put the heading in (a page that failed to run it would be a blank window): the words are the page's own.
  need(problems, report.shellPages[0]?.shown.includes(STARTING_HEADING) === true, 'the text of the starting page', `it shows "${STARTING_HEADING}"`, json(report.shellPages[0]?.shown));
  return problems;
}

/** The environment the app under test gets must hold no program the smoke looks for: `exists(file)` says whether a file exists; `PATH` is the value, `names` the tools. */
export function pathProblems(pathValue, names, exists, extensions) {
  const endings = extensions ?? ['.exe', '.cmd', '.bat', '.com'];
  const join = win.join;
  const files = pathValue.split(';').filter((d) => d !== '').flatMap((dir) => names.flatMap((name) => endings.map((ext) => ({ dir, label: `${name}${ext}`, file: join(dir, `${name}${ext}`) }))));
  return files.filter(({ file }) => exists(file)).map(({ dir, label }) => `the PATH given to the app holds ${label} in ${dir}`);
}

/** The program names of the processes the app under test may run that are the system's own: the console host of a hidden console. */
const isConsoleHost = (p) => /^conhost(\.exe)?$/i.test(p.name);

/**
 * The problems of the live processes of the app: every one is a program of the app's own folder (the console hosts of Windows excepted), and the window's secret is
 * where it belongs: the environment of the supervisor and of the web, and nowhere else, and in no command line. `inspection` is `parseInspection`'s answer,
 * `roles` is `{ supervisorPid, webPid }`. A console host that holds the variable is allowed only when its parent does (it is a copy of its parent's environment).
 */
export function processProblems({ tree, inspection, appDir, roles, platform = 'win32', runtime }) {
  const problems = [];
  if (!inspection.secretFound) problems.push('the secret: expected AIM_DESKTOP_SECRET in the supervisor\'s environment, observed none (the secret cannot be traced)');
  const byPid = new Map(inspection.processes.map((p) => [p.pid, p]));
  const holders = new Set([roles.supervisorPid, roles.webPid]);
  for (const entry of tree) problems.push(...entryProblems({ entry, seen: byPid.get(entry.pid), tree, appDir, holders, roles, platform, runtime }));
  return problems;
}

/** The problems of one process of the tree: not inspected, a console host (Windows), or a program of the app. */
function entryProblems({ entry, seen, tree, appDir, holders, roles, platform, runtime }) {
  if (seen === undefined) return [`${entry.name} (pid ${entry.pid}): expected it to be inspected, observed no answer (it ended before it could be asked?)`];
  if (platform === 'win32' && isConsoleHost(seen)) return consoleHostProblems(entry, seen, tree, holders);
  return oneProcessProblems(entry, seen, { appDir, holders, roles, platform, runtime });
}

/** Whether a command line is one of Chromium's own child processes of the shell (`--type=renderer`, `--type=zygote`, ...). */
export const isChromiumChild = (commandLine) => commandLine.split(' ').some((word) => word.startsWith('--type='));

/** The processes whose environment or program could not be read, as `name(pid): what the system said`, for the stage to name in its output (Linux: acceptable only for a `--type=` child of the shell). */
export const unreadableLines = (inspection) => inspection.processes.filter((p) => !p.readable).map((p) => `${p.name || 'process'}(${p.pid}): ${p.error ?? 'unreadable'}`);

/** The problems of a console host: it is the system's (its program is in System32), and may hold the variable only as the copy of a parent that does. */
function consoleHostProblems(entry, seen, tree, holders) {
  const parent = tree.find((p) => p.pid === entry.ppid);
  const parentHolds = parent !== undefined && holders.has(parent.pid);
  const problems = [];
  need(problems, /\\system32\\conhost\.exe$/i.test(seen.path), `the program of ${entry.name} (pid ${entry.pid}), taken for a console host`, 'conhost.exe in System32', seen.path || '(unreadable)');
  need(problems, !seen.holdsSecretVariable || parentHolds, `${entry.name} (pid ${entry.pid}), the console host of ${parent?.name ?? 'a process'}`, 'the secret only when its parent holds it', 'it holds it and its parent does not');
  return problems;
}

/**
 * The problems of the visible windows of the app's processes: only AIM.exe's own processes may have one (its window). A console window of the supervisor's worker or web, of a
 * tool or of the supervisor itself is a defect (a child started with no `windowsHide`, or a console a detached supervisor does not have): the sentence names the window's
 * class, title and pid and the program that owns it. `windows` is the inspection's, `tree` the app's processes with their names.
 */
export function windowProblems({ windows, tree, platform = 'win32' }) {
  const problems = [];
  const program = PROGRAM_NAME[platform];
  const isOwn = PROGRAM_PROCESS[platform];
  // The canary: the app's own window is certain to be visible when the listing is made (the shell makes it with `show: true` and the shell's file says the page loaded in it), so a
  // listing that holds none saw nothing (another desktop, a service session, a PowerShell that failed and still printed JSON) and cannot say that no console window is open.
  const own = windows.filter((window) => tree.some((p) => p.pid === window.pid && isOwn.test(p.name)));
  if (own.length === 0) problems.push(`no visible window of ${program} is in the listing: expected the app's own window, observed none (${windows.length} windows of the app's processes): the listing cannot be trusted`);
  for (const window of windows) {
    const owner = tree.find((p) => p.pid === window.pid);
    if (owner === undefined || isOwn.test(owner.name)) continue;
    problems.push(`a visible window of class ${window.className} titled ${json(window.title)} belongs to ${owner.name} (pid ${window.pid}): expected a window of ${program}'s own processes only`);
  }
  return problems;
}

/** The role a process that may hold the secret has, as a phrase for a message. */
const holderPhrase = (entry, roles) => (entry.pid === roles.supervisorPid ? ', which is the supervisor' : ', which is the web');

/** The problems of one program of the app: where it runs from, and where the secret is in its command line and its environment. */
function oneProcessProblems(entry, seen, { appDir, holders, roles, platform, runtime }) {
  const problems = [];
  const label = `${entry.name} (pid ${entry.pid})`;
  // The AppImage runtime, which extracted the app and started its shell, is a program of the run and not of the app's folder: it must be the very file the run started.
  if (runtime !== undefined && entry.pid === runtime.pid) {
    need(problems, seen.path === runtime.file, `the program of ${label}, taken for the AppImage runtime`, runtime.file, seen.path || '(unreadable)');
    need(problems, !seen.holdsSecretVariable, `AIM_DESKTOP_SECRET in the environment of ${label}`, 'not set', 'set');
    need(problems, seen.secretInCommandLine === false, `the command line of ${label}`, 'no secret in it', 'it holds the secret');
    return problems;
  }
  // Linux: a Chromium child of the shell (`--type=`) that the system will not let the script read is named in the stage's output and judged by its command line only: the kernel
  // guards its environment and its program link by the same rule, so neither can be judged (its command line has no such guard). No other process may be one.
  const unreadableChild = !seen.readable && platform === 'linux' && isChromiumChild(seen.commandLine);
  if (!unreadableChild) need(problems, isUnder(seen.path, appDir, platform), `the program of ${label}`, `inside ${appDir}`, seen.path || '(unreadable)');
  need(problems, seen.commandLine !== '', `the command line of ${label}`, 'one that could be read (a line that was not read cannot be said to hold no secret)', 'none');
  need(problems, seen.secretInCommandLine === false, `the command line of ${label}`, 'no secret in it', 'it holds the secret');
  if (unreadableChild) return problems;
  if (!seen.readable) return [...problems, `the environment of ${label}: expected to be readable, observed ${seen.error ?? 'unreadable'}`];
  const mayHold = holders.has(entry.pid);
  const role = mayHold ? holderPhrase(entry, roles) : '';
  need(problems, seen.holdsSecretVariable === mayHold, `AIM_DESKTOP_SECRET in the environment of ${label}${role}`, mayHold ? 'set' : 'not set', seen.holdsSecretVariable ? 'set' : 'not set');
  need(problems, seen.secretInVariables.every((name) => name === 'AIM_DESKTOP_SECRET'), `the value of the secret in other variables of ${label}`, 'nowhere', json(seen.secretInVariables));
  return problems;
}

/**
 * The problems of the impostor run: a program that took AIM's port after the free check and answers the health route (a stranger: its program is not the app's Node)
 * must get no request that carries the header and no page request (a request for the proof MAY reach it: the challenge carries a nonce and no secret, and whether the proof or the web's end comes first is a race, which both end on the same page), it must
 * still be listening afterwards (AIM never ends a program that is not its own leftover), the window must have ended on the failed page that names the port and the program
 * (never the app's page), and that page must have been read. `requests` is what the impostor received, `{ method, url, header: boolean }` each; `holder` is
 * `{ pid, name }` of the program the impostor runs in; `listening` is whether it still listens; `report` is the shell's file.
 */
export function impostorProblems({ report, requests, port, holder, listening }) {
  // `holder` is undefined when the program that holds the port cannot be named: the page then names the port and no program.
  const holders = holder === undefined ? [] : [holder];
  const problems = [];
  const seenHeader = requests.filter((r) => r.header);
  need(problems, seenHeader.length === 0, 'requests the impostor received that carry the header', 'none', json(seenHeader.map((r) => `${r.method} ${r.url}`)));
  const pages = requests.filter((r) => !r.url.startsWith('/api/'));
  need(problems, pages.length === 0, 'page requests the impostor received', 'none', json(pages.map((r) => `${r.method} ${r.url}`)));
  need(problems, listening === true, 'the impostor after the failed page', 'still listening on the port (a program that is not AIM\'s own leftover is never ended)', json(listening));
  const appLoads = report.loads.filter((url) => !url.startsWith('file:'));
  need(problems, appLoads.length === 0, `pages of 127.0.0.1:${port} the window loaded`, 'none', json(appLoads));
  // The window may show several failed pages in quick succession (the web's end, then who holds the port): the one it ends on is judged, and it must have been read.
  const failed = report.loads.findLast((url) => url.includes('failed.html'));
  const reason = failed === undefined ? undefined : new URL(failed).searchParams.get('reason');
  const expected = portTakenText(port, holders);
  need(problems, reason === expected, 'the failed page\'s reason', json(expected), json(reason ?? 'no failed page'));
  need(problems, report.shellPages.every((p) => p.bridge === 'undefined'), 'window.aimDesktop on the shell\'s own pages, the failed page included', 'undefined on each', json(report.shellPages.map((p) => p.bridge)));
  const shown = report.shellPages.findLast((p) => p.url === failed)?.shown;
  need(problems, shown?.includes(expected) === true, 'the text the failed page shows', `its reason, "${expected.slice(0, 40)}…", set by the page's own script`, json(shown ?? 'no failed page'));
  return problems;
}

/**
 * The problems of a start that must have ended with the window on the app signed in, on the saved origin `ex.origin`, and nothing else loaded from it: the page's side of the shell's file
 * (signed in, the bridge, the refusals), every page the window loaded outside the shell's own, and the one it ends on. The tools list is NOT asked: the worker fills it after its first
 * check, which a start that is quick (a warm profile) can still be ahead of when the shell reads it; the first start of the run asks for it.
 */
export function loadedAppProblems(report, ex) {
  const problems = [];
  need(problems, report.errors.length === 0, 'the checks the shell made of itself', 'no error', json(report.errors));
  problems.push(...pageProblems(report.page, ex, platformOf(ex)));
  const appLoads = report.loads.filter((url) => !url.startsWith('file:'));
  need(problems, appLoads.length > 0 && appLoads.every((url) => new URL(url).origin === ex.origin), "every page the window loaded outside the shell's own", `on ${ex.origin} only`, json(appLoads));
  const last = report.loads.at(-1);
  need(problems, last !== undefined && new URL(last).origin === ex.origin, 'the page the window ends on', `a page of the app, on ${ex.origin}`, json(last));
  return problems;
}

/**
 * The problems of the leftover run: a stand-in made from this install's own server Node, of this user, listening on the web's port with no lock held, is what a crashed AIM
 * leaves. The shell must have ended it (`remaining` is what of it still runs: nothing), said so in its own output (`output`, the line with the port, the pid and the path), and
 * started again so that the window loaded the app signed in (`report.page`, as the first start's). `ex` is `{ origin, version, ... }`, `standin` is `{ pid, path }`.
 */
export function leftoverProblems({ report, ex, port, standin, remaining, output }) {
  const problems = loadedAppProblems(report, ex);
  need(problems, remaining.length === 0, `the leftover AIM (process ${standin.pid}) that held port ${port}`, 'ended by the shell', remaining.length === 0 ? 'gone' : `still running: ${json(remaining)}`);
  const line = `aim: ended a leftover AIM that held port ${port}: process ${standin.pid} (${standin.path})`;
  need(problems, output.toLowerCase().includes(line.toLowerCase()), 'the shell\'s own output', `the line "${line}"`, json(output.slice(-400)));
  return problems;
}

/**
 * The problems of the leftover run AT THE START: a stand-in that already holds the saved web port when the app starts is a leftover the shell must end before it steps around the
 * port. Everything `leftoverProblems` asks (the stand-in gone, the shell's line, the window on the app signed in), and the SAVED port kept: the window is on `ex.origin` (the
 * saved web port), and the settings file still names the saved web and worker ports (`settings` is `{ after, webPort, workerPort }`: the file's text after the start and the ports it was given): the shell did not step around the port and did not rewrite the file.
 */
export function startLeftoverProblems({ report, ex, port, standin, remaining, output, settings }) {
  const problems = leftoverProblems({ report, ex, port, standin, remaining, output });
  let after;
  try {
    after = JSON.parse(settings.after);
  } catch {
    after = undefined;
  }
  need(problems, after?.webPort === settings.webPort, 'the saved web port in desktop.json after the start', `${settings.webPort} (kept: the leftover was ended, the port not stepped around)`, json(after?.webPort));
  need(problems, after?.workerPort === settings.workerPort, 'the saved worker port in desktop.json after the start', `${settings.workerPort}`, json(after?.workerPort));
  return problems;
}

/** A folder's manifest (`path -> "size:mtimeMs"` for a file, `path -> "link:<target>"` for a symbolic link) compared with another: what was added, removed or changed, as sentences (at most five named); `folder` names the folder in each. */
export function manifestProblems(before, after, folder = 'the read-only app folder') {
  const problems = [];
  if (before.size === 0) problems.push(`${folder}: expected a manifest of its files, observed none (a folder that could not be read cannot be said to be unchanged)`);
  const added = [...after.keys()].filter((name) => !before.has(name));
  const removed = [...before.keys()].filter((name) => !after.has(name));
  const changed = [...before.keys()].filter((name) => after.has(name) && after.get(name) !== before.get(name));
  for (const [what, list] of [['written', added], ['removed', removed], ['changed', changed]]) {
    if (list.length > 0) problems.push(`${folder}: expected nothing ${what}, observed ${list.length}, for example ${list.slice(0, 5).join(', ')}`);
  }
  return problems;
}

/** How the wire of fuses says a fuse is: the character code of `1` is on and of `0` is off (anything else, `r` for a removed one, is not a state this check knows). */
const FUSE_STATES = new Map([[49, 'on'], [48, 'off']]);

/** The names the fuses of Electron's `FuseV1Options` have for the keys of the packager's configuration (`FUSES` in apps/desktop/electron-builder.config.mjs): the same word, capitalised. */
const fuseName = (key) => key.charAt(0).toUpperCase() + key.slice(1);

/**
 * The problems of the fuses burnt into the built program: `wire` is `getCurrentFuseWire`'s answer (the character code of each fuse: 49 is on, 48 is off, `r` removed), `options`
 * Electron's `FuseV1Options` (name to index), `expected` the configuration's `FUSES` (key to true or false). Each of the configuration's fuses must be what it says.
 */
export function fuseProblems(wire, options, expected, program = PROGRAM_NAME.win32) {
  const problems = [];
  for (const [key, on] of Object.entries(expected)) {
    const index = options[fuseName(key)];
    const code = index === undefined ? undefined : wire[index];
    const observed = FUSE_STATES.get(code) ?? `code ${code}`;
    need(problems, observed === (on ? 'on' : 'off'), `the fuse ${fuseName(key)} of ${program}`, on ? 'on' : 'off', observed);
  }
  return problems;
}

/** The line smoke mode says on the main process's stderr when it is on (apps/desktop/src/smoke.ts): it is the smoke's own, not what a `--quit` shows a user. */
const SMOKE_SAYS = 'aim smoke: ';

/**
 * A line of Chromium's own log, which any Electron program may print to its standard error when it meets a file another Chromium process of the same profile has open (the hostile
 * `--quit`, 100 ms after the first, in four of eight real runs: `[pid:MMDD/HHMMSS.mmm:ERROR:net\disk_cache\blockfile\block_files.cc:445] Failed to open ...ShaderCache\data_0`). It is the
 * engine's, not the app's: it is kept apart, never read as what the app printed, and the stage says it saw it.
 */
const CHROMIUM_LOG = /^\[\d+:\d{4}\/\d{6}(?:\.\d+)?:(?:INFO|WARNING|ERROR|FATAL):[^\]]*\]/;

/**
 * On Linux only the lines of Chromium's own `dbus/` sources are the engine's: Chromium looks for the system bus and the session bus on every launch, even one that ends at once, and
 * prints `Failed to connect to the bus` (and `Failed to call method: org.freedesktop.DBus.NameHasOwner`) for each it does not find. A desktop session has both buses; the smoke gives
 * the app none and starts none. Any other Chromium line is the app's output there, as every line is on Windows.
 */
const CHROMIUM_BUS_LOG = /^\[\d+:\d{4}\/\d{6}(?:\.\d+)?:(?:INFO|WARNING|ERROR|FATAL):dbus\/[^\]]*\]/;

/** What a launch printed, apart from smoke mode's own line and Chromium's own log lines (on Linux: those about the bus): `{ output, smokeLines, engineLines }`, trimmed text and lines. */
export function splitSmokeOutput(text, platform = 'win32') {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  const smokeLines = lines.filter((line) => line.startsWith(SMOKE_SAYS));
  const engineLog = platform === 'linux' ? CHROMIUM_BUS_LOG : CHROMIUM_LOG;
  const engineLines = lines.filter((line) => engineLog.test(line));
  return { output: lines.filter((line) => !smokeLines.includes(line) && !engineLines.includes(line)).join('\n'), smokeLines, engineLines };
}

/** A time that cannot be one of a real line: where the lines that carry a wait are cut in two to match them (`launchWaitLine` is their one source). */
const MARKER_MS = 987_654_321;

/** Whether `line` is the line `launchWaitLine` says for `kind`, whatever time it carries. */
function isWaitLine(line, kind) {
  const parts = launchWaitLine({ kind, waitedMs: MARKER_MS }).split(String(MARKER_MS));
  // One part: the line carries no time, so it is the whole line.
  if (parts.length === 1) return line === parts[0];
  const [head, tail] = parts;
  return line.startsWith(head) && line.endsWith(tail) && /^\d+$/.test(line.slice(head.length, line.length - tail.length));
}

/** The lines smoke mode says for a launch that is refused the single-instance lock, by name (the lines come from apps/desktop/src/smoke.ts and relaunch.ts). */
const WAIT_KINDS = [
  ['refused', (line) => line === LOCK_REFUSED_LINE],
  ...['acknowledged', 'waiting', 'gained', 'acknowledged-late', 'gave-up'].map((kind) => [kind, (line) => isWaitLine(line, kind)]),
];

/** Each line of a launch's smoke-mode lines that says what a refused launch did, by name, in the order they came; every other line is left out. */
export function launchWaitSteps(smokeLines) {
  return smokeLines.flatMap((line) => {
    const found = WAIT_KINDS.find(([, is]) => is(line));
    return found === undefined ? [] : [found[0]];
  });
}

/** How long after its refusal a launch that waited took the single-instance lock, in ms, as its lock-taken line says; undefined when it said none. */
export function lockTakenMsOf(smokeLines) {
  const line = smokeLines.find((candidate) => isWaitLine(candidate, 'gained'));
  if (line === undefined) return undefined;
  const [head, tail] = launchWaitLine({ kind: 'gained', waitedMs: MARKER_MS }).split(String(MARKER_MS));
  return Number(line.slice(head.length, line.length - tail.length));
}

/** The smoke-mode lines of a launch, for a sentence. */
export const printedLines = (lines) => (lines.length === 0 ? 'none printed' : `${lines.length} printed: ${lines.map((line) => json(line)).join(', ')}`);

/** The last `LAST_LINES` lines a launch printed, of every kind, for a sentence. */
const LAST_LINES = 5;
export function lastLinesWords(text) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  return `the launch's last output lines: ${lines.length === 0 ? 'none printed' : json(lines.slice(-LAST_LINES))}`;
}

/**
 * The problems of a launch made while a live AIM runs: that AIM holds the single-instance lock, so the launch is refused it (the refused line), and the running AIM tells the launch it was told (the acknowledged line), which
 * ends it with exit 0. A launch that was not refused, or that waited for an AIM that is ending instead because nothing acknowledged it, or that was acknowledged late, is named by the line that was missing.
 * `launch` is `{ smokeLines, output }` as the smoke's launch gives it.
 */
export function ackedLaunchProblems(launch, what = 'the second launch') {
  const steps = launchWaitSteps(launch.smokeLines);
  const other = launch.output ? `; its other output was ${json(launch.output)}` : '';
  const said = `the launch's smoke-mode lines were ${printedLines(launch.smokeLines)}${other}`;
  const problems = [];
  need(problems, steps.includes('refused'), what, `the lock-refused line (a live AIM holds the single-instance lock: ${json(LOCK_REFUSED_LINE)})`, `none; ${said}`);
  need(problems, steps.includes('acknowledged'), what, `the acknowledged line (the running AIM told this launch it was told: ${json(launchWaitLine({ kind: 'acknowledged' }))})`, `none; ${said}`);
  return problems;
}

/**
 * The problems of a launch made while AIM stops in order and is finishing a file (one AIM): it is refused the lock (the refused line) and the stopping AIM tells it it was told, which ends it with exit 0. A
 * stopping AIM does that only while it is finishing a file, so the acknowledgement is at the first ask (the acknowledged line) or, when the first `finishing` line came after the launch asked, at a later one (the waiting
 * line, then the late-acknowledged line). A launch that waited and was never acknowledged met an AIM that was finishing no file; one that was not refused the lock started a second AIM. `launch` is `{ smokeLines, output }`.
 */
export function stopLaunchProblems(launch, what = 'the launch') {
  const steps = launchWaitSteps(launch.smokeLines);
  const other = launch.output ? `; its other output was ${json(launch.output)}` : '';
  const said = `the launch's smoke-mode lines were ${printedLines(launch.smokeLines)}${other}`;
  const problems = [];
  need(problems, steps.includes('refused'), what, `the lock-refused line (a live AIM holds the single-instance lock: ${json(LOCK_REFUSED_LINE)})`, `none; ${said}`);
  need(problems, steps.includes('acknowledged') || steps.includes('acknowledged-late'), what, 'the acknowledged line or the late-acknowledged line (a stopping AIM acknowledges a launch only while it is finishing a file)', `none; ${said}`);
  return problems;
}

/** How a launch that `stopLaunchProblems` accepted was acknowledged, in words for the log. */
export function stopLaunchHow(launch) {
  const late = launch.smokeLines.find((line) => isWaitLine(line, 'acknowledged-late'));
  if (late === undefined) return 'at once, while a file was being finished';
  const [head, tail] = launchWaitLine({ kind: 'acknowledged-late', waitedMs: MARKER_MS }).split(String(MARKER_MS));
  return `late, ${late.slice(head.length, late.length - tail.length)} ms after it was refused, once a file was reported as being finished`;
}

/**
 * The problems of the import that an orderly stop (`AIM.exe --quit` with a card importing) interrupted, as the relaunched app lists it: `job` is the entry of the job list with `id` (undefined when it is not there), `listed`
 * the list as `jobLines` says it, `card` what the sentence calls the card (the long card, the big card). It must have ended failed, and its message must say the stop ended it ("interrupted"), not another failure.
 */
export function interruptedJobProblems(job, id, listed, card = 'long') {
  const what = `the job ${id} of the ${card} card`;
  if (job === undefined) return [`${what}: expected it in the job list, observed ${json(listed)}`];
  if (job.status !== 'failed') return [`${what}: expected it ended failed by the orderly stop that the relaunch met, observed ${job.status}`];
  if (!/interrupted/.test(job.message ?? '')) return [`${what}: expected its message to say it was interrupted, observed ${json(job.message ?? null)}`];
  return [];
}

/** What each of the three lines of a launch that waited for the lock must be, in order (`relaunchProblems`). */
const WAIT_EXPECTED = [
  ['refused', 'the lock-refused line (the old AIM still held the single-instance lock when this launch asked for it)'],
  ['waiting', 'the waiting line after the lock-refused line (no running AIM acknowledged this launch)'],
  ['gained', 'the lock-taken line after the waiting line (the old AIM ended and this launch took the lock)'],
];

/** What a launch that said nothing of the lock says of itself: it started as a first start, so the old AIM had let the lock go before it asked (`free`: what the caller knows of how long that AIM stopped). */
const silentLock = (free) => {
  const known = free === undefined ? '' : `; ${free}`;
  return `: the launch said nothing of the lock (it started as a first start; the old AIM had released the lock before the launch asked${known})`;
};

/**
 * The problems of a launch that may meet the lock held by an AIM that is ending (killed outright; an AIM stopping in order acknowledges the launch, so `ackedLaunchProblems` judges that one): such an AIM writes no acknowledgement, so the launch says it waits, takes the lock when the
 * old AIM has ended, and starts. `text` is everything the launch printed (undefined when it could not be read). With `waits` false the lock may also have been free at once: the launch then says nothing of the lock;
 * with `waits` true it must have been held, and the wait is what is judged. A launch acknowledged by a running AIM, or one that gave up, is named; the first of the three lines that is missing is named with the
 * launch's last output lines. `free`, when the caller has it, is what the caller knows of the old AIM's stop: it is added to the sentence of a launch that found the lock free, which says how long the lock was held.
 */
export function relaunchProblems(text, { what, waits, free }) {
  if (text === undefined) return [`${what}: expected the launch's own output, observed none: the launch's output could not be read`];
  const lines = splitSmokeOutput(text).smokeLines;
  const steps = launchWaitSteps(lines);
  const tail = lastLinesWords(text);
  const problems = [];
  const add = (expected, observed) => problems.push(`${what}: expected ${expected}, observed ${observed}; ${tail}`);
  for (const line of lines) {
    if (isWaitLine(line, 'acknowledged') || isWaitLine(line, 'acknowledged-late')) add('no acknowledgement from a running AIM (the AIM that held the lock was killed or stopping and writes none)', `the line ${json(line)}`);
    if (isWaitLine(line, 'gave-up')) add('this launch to take the lock within the wait', `the line ${json(line)} (this launch gives up)`);
  }
  const waited = steps.filter((kind) => WAIT_EXPECTED.some(([name]) => name === kind));
  if (waited.length === 0 && !waits) {
    // A launch that found the lock free is a positive observation too: its own first smoke-mode line is there. An empty or lost output file is not a lock that was free.
    if (lines.length === 0) add("the launch's own smoke-mode lines (every launch says first that smoke mode is on)", 'none: the output was empty, could not be read, or held no such line, which is not a lock that was free');
    return problems;
  }
  const missing = WAIT_EXPECTED.find(([kind]) => !waited.includes(kind));
  if (missing !== undefined) {
    add(missing[1], `none${waited.length === 0 ? silentLock(free) : ''}`);
  } else if (waited.join() !== WAIT_EXPECTED.map(([kind]) => kind).join()) {
    add('the lock-refused, waiting and lock-taken lines in that order', waited.join(', '));
  }
  return problems;
}

/** The pages the read-only run visits as a signed-in browser, and what each must answer: the pages that the window shows and the routes the web serves from its folder. */
export const BROWSER_PAGES = ['/', '/jobs', '/cards', '/notifications', '/settings', '/login'];

/** The problems of the visited pages: `visited` is `[{ path, status, html }]`; each must be 200 with a page of HTML. */
export function visitProblems(visited, expected = BROWSER_PAGES.length) {
  if (visited.length !== expected) return [`the pages visited as a browser: expected ${expected}, observed ${visited.length}`];
  return visited.flatMap((v) => (v.status === 200 && v.html ? [] : [`the page ${v.path}: expected 200 and an HTML page, observed ${v.status}${v.html ? '' : ' and no <html>'}`]));
}

/** The exit code of a supervisor that was stopped in order in the middle of an encode (measured: the worker takes 7 s to end its tool, then 0). */
export const ORDERLY_STOP_EXIT = 0;

/**
 * The problems of what the supervisor said, from where THIS start began, after the shell was ended outright: it noticed (the parent link says the parent is gone, whether its
 * input ended or failed), the stop ran in order (the worker took the request and ended), the kill delay never had to end anything by force, its own bound never ran out, and it
 * stopped with the code of an orderly stop. `text` is that part of the log.
 */
export function killedShellProblems(text, platform = 'win32') {
  const problems = [];
  const lacking = (what, found) => {
    if (!found) problems.push(`the supervisor's log of this start, after the shell was killed: expected ${what}, observed ${text === '' ? 'no log' : 'the log without it'}`);
  };
  lacking('a line that says the parent is gone ("stdin closed" or "stdin failed")', /start: stop: stdin (?:closed|failed[^\n]*): the parent is gone/.test(text));
  // Windows asks the worker to stop through its route and logs that it took the request; elsewhere the supervisor sends SIGTERM to its children (scripts/start.mjs `stopAll`) and logs the worker's exit.
  if (platform === 'linux') lacking('the worker ending with 0 under the stop', /start: stop: the worker exited with 0 \(\d+ ms\)/.test(text));
  else lacking('the worker taking the stop request', /start: stop: the worker took the stop request/.test(text));
  lacking(`the line "start: stopped, exit ${ORDERLY_STOP_EXIT}"`, new RegExp(String.raw`start: stopped, exit ${ORDERLY_STOP_EXIT}(?!\d)`).test(text));
  const forced = /start: stop: the kill delay \(\d+ ms\) ran out[^\n]*/.exec(text)?.[0];
  if (forced !== undefined) problems.push(`the supervisor's log of this start: expected no forced end, observed "${forced}"`);
  const bound = /start: stop: the supervisor's own bound[^\n]*/.exec(text)?.[0];
  if (bound !== undefined) problems.push(`the supervisor's log of this start: expected its own bound not to run out, observed "${bound}"`);
  return problems;
}

/** How long the shell said it waited for the previous run (`previousRunStoppedLine` in apps/desktop/src/previous-run.ts), in ms; undefined when it said nothing. */
export function waitedMsOf(output) {
  const found = /aim: the config folder is free \(waited (\d+) ms\); starting/.exec(output);
  return found === null ? undefined : Number(found[1]);
}

/** The line of the OLD supervisor's log that says its worker ended (the worker holds the config folder's lock, `aim.lock`): `exited with 0 (N ms)`, or `was killed by SIGTERM (N ms)`. Information only (see `previousRunDecision`). */
export const OLD_WORKER_ENDED = /start: stop: the worker (?:exited with \d+|was killed by \w+) \(\d+ ms\)/;

/**
 * The first line a start's own web writes into the supervisor's log (Next's banner). Information only: the supervisor starts the worker FIRST and the web after it (scripts/start.mjs, `start(workerCmd, webCmds)`), so
 * this line says nothing about when the worker tried the lock.
 */
export const RESTART_FIRST_LINE = /▲ Next\.js[^\n]*/;

/**
 * The refusal of a worker that finds the config folder's lock held, as the worker builds it (`AlreadyRunning`, apps/worker/src/config-dir.ts: "AIM is already running on this config folder (process N)"), printed by its
 * `main.ts` to standard error with exit 3 and so into the supervisor's log file (the worker's output and error are the log file's descriptor, `childStdio` in scripts/start.mjs). It is exactly what makes the shell wait
 * (the supervisor reports "already running", `apps/desktop/src/shell.ts`). The text comes from the class itself: a sentinel pid stands for the number, so a change of the wording cannot drift from this check.
 */
const REFUSAL_PID = 2_147_483_646;
export const WORKER_REFUSAL = new RegExp(new AlreadyRunning(REFUSAL_PID).message.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`).replace(String(REFUSAL_PID), String.raw`\d+`));

const lineOf = (text, at) => text.slice(0, at).split('\n').length;

/**
 * Whether the start made right after the kill had a previous run to wait for: whether the restart's part of AIM's own log holds the worker's refusal (`WORKER_REFUSAL`). The shell waits for the previous run only when its
 * server start is refused as "already running", and that refusal is the worker's line, written when the worker finds `aim.lock` held; a worker that finds it free writes nothing about it. Process listings do not decide
 * (on the Windows agent dead processes stay listed for a minute), and neither does the order of the old run's lines against the restart's web banner: the worker starts before the web, so a
 * banner says nothing about when the worker tried the lock. `own` is the log from where the restart began, `earlier` the log from where the kill run's first start began (read BEFORE `own`; it holds `own`, and the
 * old run's stop lines that came before the restart began); `earlier` only adds the old worker's end line, as information, to the sentence.
 * `{ demanded, how }`: `demanded` is true (the refusal is in the restart's part: the wait lines are demanded, as they were), false (it is not: the restart's worker found the lock free, so there was nothing to wait
 * for), or undefined (the log could not be read, or holds no line at all: not demanded); `how` says which, and from what.
 */
export function previousRunDecision(own, earlier) {
  if (typeof own !== 'string') return { demanded: undefined, how: "AIM's log could not be read, so whether the restart's worker was refused the config folder's lock is not known: its wait is not demanded" };
  if (own.trim() === '') return { demanded: undefined, how: "the restart's part of AIM's log holds no line at all, so whether its worker was refused the config folder's lock is not known: its wait is not demanded" };
  const order = orderWords(own, typeof earlier === 'string' ? earlier : own);
  const refusal = WORKER_REFUSAL.exec(own);
  if (refusal === null) return { demanded: false, how: `AIM's log holds no refusal of the restart's worker ("${WORKER_REFUSAL.source}" as the worker words it), so it found the config folder's lock free and there was nothing to wait for; ${order}` };
  return { demanded: true, how: `AIM's log holds the restart's worker refusal "${refusal[0]}" (line ${lineOf(own, refusal.index)} of the restart's log), so the shell had a previous run to wait for; ${order}` };
}

/** Where the old worker's end line stands against the restart's first banner, as information only. */
function orderWords(own, earlier) {
  const old = OLD_WORKER_ENDED.exec(own);
  const first = RESTART_FIRST_LINE.exec(own);
  if (old === null) {
    const before = OLD_WORKER_ENDED.exec(earlier);
    return before === null ? "the old worker's end line is not in the log (information only)" : `the old worker's end line "${before[0]}" is from before the restart began (information only)`;
  }
  if (first === null) return `the old worker's end line "${old[0]}" is in the log, the restart's first Next banner is not (information only)`;
  const place = old.index < first.index ? 'before' : 'after';
  return `the old worker's end line "${old[0]}" (line ${lineOf(own, old.index)}) is ${place} the restart's first Next banner (line ${lineOf(own, first.index)}) (information only)`;
}

/**
 * The problems of a start that was made RIGHT AFTER the shell of an earlier run was killed, while that run's supervisor was still stopping and may have held the config folder: the shell's own output
 * (`output`, from where this start began) must say it waited for the previous run and that the run had stopped, how long it waited (the wait is above zero: it did wait), and that it then started.
 * `killToStartMs` and `killToGoneMs` (when the old tree was seen gone) are in the message when the line is missing, so a red says whether the old run ended before the start could find it.
 *
 * Whether those lines are DEMANDED is `waitDemanded` (`previousRunDecision`: the restart's worker was refused the lock, which AIM's log holds; the default is demanded). A launch that found the config folder free has nothing to wait
 * for and says nothing, and a process LISTING does not say whether the folder was held: dead processes stay listed on the Windows agent for a minute (a build once called a correct start red on it). A wait the output
 * does say it began is well-formed either way: its "free" line, above 0 ms.
 */
export function previousRunProblems(output, { killToStartMs, killToGoneMs, waitDemanded = true } = {}) {
  const problems = [];
  const timing = `; the old tree was seen gone ${killToGoneMs ?? '?'} ms after the kill, the start began ${killToStartMs ?? '?'} ms after it`;
  const what = "the shell's own output of the start right after the kill";
  if (!waitDemanded && !output.includes(PREVIOUS_RUN_WAITING_LINE)) return problems;
  need(problems, output.includes(PREVIOUS_RUN_WAITING_LINE), what, `the line "${PREVIOUS_RUN_WAITING_LINE}"`, `${json(output.slice(-400))}${timing}`);
  const waited = waitedMsOf(output);
  need(problems, waited !== undefined, what, 'the line "aim: the config folder is free (waited N ms); starting"', `${json(output.slice(-400))}${timing}`);
  if (waited !== undefined) need(problems, waited > 0, 'the time the shell waited for the previous run', 'more than 0 ms', String(waited));
  return problems;
}

/**
 * Whether the web port the start right after the kill SERVED is the one the run expected (the saved port the first start served, `savedPort`), and if it is not, whether the shell remembered the move. The shell steps
 * around a web port that is still held (an old web that is still dying: on the Windows agent it takes a minute) and saves the pair it took in desktop.json (portsForStart in
 * apps/desktop/src/shell.ts), so the check accepts another port ONLY when the stored desktop.json (`settingsText`, the file as it is on disk) records the web port that was served and a worker port (an integer from 1 to 65535 that is not the web port): then `pair`
 * is the pair the run goes on with (its origin is the restart's from then on). A moved port that desktop.json does not record is a problem, worded as such. `servedPort` is the port of the page the window loaded
 * (a string or a number; undefined when the shell's file does not say, which is no move).
 */
export function movedPortOf({ savedPort, servedPort, settingsText }) {
  const served = servedPort === undefined || servedPort === '' ? undefined : Number(servedPort);
  if (served === undefined || Number.isNaN(served) || served === Number(savedPort)) return { moved: false, recorded: false, problems: [] };
  let settings;
  try {
    settings = JSON.parse(settingsText);
  } catch {
    settings = undefined;
  }
  const port = (value) => Number.isInteger(value) && value >= 1 && value <= 65_535;
  const recorded = settings?.webPort === served && port(settings?.workerPort) && settings.workerPort !== served;
  if (recorded) return { moved: true, recorded, pair: { webPort: settings.webPort, workerPort: settings.workerPort }, problems: [] };
  const found = settings === undefined || settings === null ? 'a desktop.json that cannot be read' : `desktop.json with "webPort": ${json(settings.webPort)}, "workerPort": ${json(settings.workerPort)}`;
  return {
    moved: true,
    recorded,
    problems: [`the web port the start right after the kill served: expected the saved port ${savedPort}, or another one that the shell remembered in desktop.json (it was served on ${served}), observed ${found}: the shell moved to another port and did not remember it`],
  };
}

/**
 * The account a deny entry is made for: the account of this process's TOKEN, in icacls's SID form (`*S-1-5-21-...`), read from what `whoami /user /fo csv /nh` printed. The session's
 * environment describes the session (an ssh session names another domain than the account's) and is not the token; no name is guessed: output with no SID in it throws.
 */
export function accountOf(whoamiOutput) {
  // Only the LAST field counts, so a name that holds an SID-shaped part is never the account. The worker (config-dir.ts) and the shell (port-holder-system.ts) hold the same pattern;
  // scripts/whoami-sid.test.mjs keeps the three alike.
  const sid = /"(S-1-\d+(?:-\d+)+)"\s*$/m.exec(whoamiOutput)?.[1];
  if (sid === undefined) throw new Error(`whoami did not print the account SID (it printed ${JSON.stringify(String(whoamiOutput).slice(0, 200))})`);
  return `*${sid}`;
}

/**
 * The deny entry of the read-only check and its removal, both naming the account of the process's token (`accountOf` of one `whoami` read, kept once it worked). `whoami` is the
 * function that runs `whoami /user /fo csv /nh` and resolves with what it printed; `icacls` runs icacls with an argument array. A `whoami` that fails (or prints no SID) places no
 * entry and removes none: the call rejects at the read, nothing is guessed, and the failure is not kept, so the next call asks again.
 */
export function accountDeny({ whoami, icacls }) {
  let account;
  const own = () => {
    account ??= whoami()
      .then(accountOf)
      .catch((error) => {
        account = undefined;
        throw error;
      });
    return account;
  };
  return {
    deny: async (folder, rights) => icacls([folder, '/deny', `${await own()}:${rights}`]),
    removeDeny: async (folder) => icacls([folder, '/remove:d', await own()]),
  };
}

/** Whether a response's text is an HTML page (a page of the app, not an error body). */
export const isHtmlPage = (text) => /<html[\s>]/i.test(text);

/** The session cookie (`aim_session=...`, without its attributes) of a login's `Set-Cookie` headers; empty when there is none. */
export function sessionCookieOf(setCookies) {
  return setCookies.find((cookie) => cookie.startsWith('aim_session='))?.split(';')[0] ?? '';
}

/** The stable sentence of our own build script that says the unpacked app is right (scripts/build-desktop.mjs); what the packager prints is its own and is not read. */
const BUILD_LAYOUT_LINE = /build-desktop: the layout is right \(\d+ files, the shell's archive, the tools, no link\)/;

/** The problems of the build's output: the layout line of build-desktop must be there. */
export function buildProblems(text) {
  return BUILD_LAYOUT_LINE.test(text) ? [] : ['the build\'s output: expected the line "build-desktop: the layout is right (N files, the shell\'s archive, the tools, no link)", observed it missing'];
}

/** Linux: the problems of making the fixture cards (`node scripts/make-fixture-cards.mjs`): it must have exited 0; otherwise its exit code and the last lines it printed. */
export function cardsProblems({ code, text }) {
  if (code === 0) return [];
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  return [`making the fixture cards (node scripts/make-fixture-cards.mjs): expected exit 0, observed exit ${code}; its last output lines: ${lines.length === 0 ? 'none printed' : json(lines.slice(-LAST_LINES))}`];
}

/** The problems of the attempts of the page to leave its origin: the shell lets at most `limit` links a minute through, and the attempts that ask to open one must fit in it. */
export function budgetProblems(opens, limit) {
  return opens <= limit ? [] : [`the attempts to leave the origin: expected at most ${limit} that open a link (the shell's budget a minute), observed ${opens}: the last would be dropped silently`];
}

/** The lines the log must hold after the app's own quit (`--quit`): the shell's `stop` line, and the orderly end. */
export const QUIT_LOG = ['start: stop: the line "stop" on stdin', 'start: stopped, exit 0'];

/**
 * How long the stop of the app the supervisor's log is of took, by the supervisor's own count in milliseconds since the stop began: the line that says every child has ended, else the one that says the
 * worker exited (the last of either, when the log holds more than one stop). `{ ms, line }` with the line's own words, or undefined when the log holds none (or is not a text).
 */
export function stopTookOf(text) {
  if (typeof text !== 'string') return undefined;
  for (const pattern of [/start: stop: every child has ended \((\d+) ms\)/g, /start: stop: the worker exited with \d+ \((\d+) ms\)/g]) {
    const last = [...text.matchAll(pattern)].at(-1);
    if (last !== undefined) return { ms: Number(last[1]), line: last[0] };
  }
  return undefined;
}

/**
 * The sentence of a read of the app's web (the job list, the pages) that threw: undici says only "fetch failed" and keeps the reason (a refused connection, a reset) in `cause`, so a bare message names neither the step
 * nor what was being read. `origin` is the address read from.
 */
export function readFailure(step, what, origin, error) {
  const said = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error ? error.cause : undefined;
  const code = cause instanceof Error && cause.code !== undefined ? `${cause.code}: ` : '';
  const because = cause instanceof Error ? ` (${code}${cause.message})` : '';
  return `${step}: could not read ${what} from ${origin}: ${said}${because}`;
}

/** The problems of a log: each of `lines` must be in `text`. */
export function logProblems(text, lines, what) {
  return lines.filter((line) => !text.includes(line)).map((line) => `${what}: expected the line "${line}" in the log, observed ${text === '' ? 'no log' : 'the log without it'}`);
}

// ── The Linux app: Chromium's sandbox, the tray, the fakes and what is left after a kill ────────────────────────────────────────────
// Electron's `sandboxed` metric exists on Windows and macOS only, and `Seccomp: 2` is on every process of a container that runs under a seccomp filter of its own: neither proves
// anything here. What does, read from outside: every renderer of the app (`--type=renderer`) lives in a user namespace of its own (not the main program's: the user-namespace route
// of the sandbox), in a pid namespace of its own (its `NSpid` has more than one number), and, where the kernel prints `Seccomp_filters` (5.9 and later), under more filters than the
// main program. And nothing in any command line or environment says to switch a sandbox off.

/** The programs of the system the card readers use (the worker finds them on the PATH it is given, and the app does not ship them): found outside the app's folder, or missing. */
export const SYSTEM_PROGRAMS = ['lsblk', 'blkid', 'mount', 'umount', 'blockdev', 'udisksctl'];

/** The switches that turn one of Chromium's sandboxes off (Chromium's own `--no-zygote-sandbox` for its first, unsandboxed zygote is not one of them). */
export const SANDBOX_OFF_SWITCHES = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-seccomp-filter-sandbox', '--disable-namespace-sandbox', '--disable-gpu-sandbox', '--disable-sandbox'];

/** The renderers (`--type=renderer`) of the processes the inspection answered. */
const renderersOf = (rows) => rows.filter((p) => p.commandLine.split(' ').includes('--type=renderer'));

/** The sentences for a switch or a variable that would turn the sandbox off, in any process of the app. */
function sandboxOffProblems(rows) {
  const problems = [];
  for (const p of rows) {
    const words = p.commandLine.split(' ');
    const named = (one) => words.some((word) => word === one || word.startsWith(`${one}=`));
    for (const word of SANDBOX_OFF_SWITCHES.filter((one) => named(one))) problems.push(`the command line of ${p.name} (pid ${p.pid}): expected no switch that turns the sandbox off, observed ${word}`);
    if ((p.sandboxVariables ?? []).length > 0) problems.push(`the environment of ${p.name} (pid ${p.pid}): expected no variable that names the sandbox, observed ${json(p.sandboxVariables)}`);
  }
  return problems;
}

/** The sentences for one renderer: its user namespace is not the main program's, its pid has more than one number, and (when the kernel counts them) it has more seccomp filters. */
function rendererProblems(p, main) {
  const problems = [];
  const label = `the renderer (pid ${p.pid})`;
  need(problems, p.userNamespace !== undefined && p.userNamespace !== main.userNamespace, `the user namespace of ${label}`, `one other than the main program's (${main.userNamespace})`, p.userNamespace ?? 'unreadable');
  need(problems, p.nspid.length > 1, `NSpid of ${label}`, 'more than one number (its own pid namespace)', json(p.nspid));
  if (main.seccompFilters !== undefined) need(problems, p.seccompFilters > main.seccompFilters, `Seccomp_filters of ${label}`, `more than the main program's ${main.seccompFilters}`, p.seccompFilters);
  return problems;
}

/** The problems of the proof that Chromium's sandbox is on: `inspection` is `inspectLinux`'s answer for the app's tree, `mainPid` the shell's own process. */
export function sandboxProblems({ inspection, mainPid }) {
  const rows = inspection.processes;
  const main = rows.find((p) => p.pid === mainPid);
  if (main === undefined) return [`the main program (pid ${mainPid}): expected it among the inspected processes, observed none`];
  const renderers = renderersOf(rows);
  const problems = sandboxOffProblems(rows);
  // A main program whose status cannot be read has no NSpid: that is a failure, not a kernel that prints no `Seccomp_filters`.
  need(problems, main.nspid.length > 0, `the status of the main program (pid ${mainPid})`, 'it to be readable', 'none');
  need(problems, main.userNamespace !== undefined, 'the user namespace of the main program', 'readable', 'unreadable');
  need(problems, renderers.length > 0, 'the renderers of the app (--type=renderer)', 'at least one', 'none');
  for (const p of renderers) problems.push(...rendererProblems(p, main));
  return problems;
}

/** One line that says what the sandbox proof saw, and which of its three signs the kernel could give. */
export function sandboxSummary({ inspection, mainPid }) {
  const main = inspection.processes.find((p) => p.pid === mainPid);
  const renderers = renderersOf(inspection.processes);
  const filters = main?.seccompFilters === undefined ? 'Seccomp_filters: not printed by this kernel (not used)' : `Seccomp_filters: ${renderers.map((p) => p.seccompFilters).join(', ')} against the main program's ${main.seccompFilters}`;
  const spaces = renderers.map((p) => p.userNamespace).join(', ');
  return `${renderers.length} renderer(s) (pid ${renderers.map((p) => p.pid).join(', ')}): user namespace ${spaces} against the main program's ${main?.userNamespace}; NSpid ${renderers.map((p) => p.nspid.join('/')).join(', ')}; ${filters}`;
}

/** The problems of `chrome-sandbox` in the app's copy: it must be there and must NOT be set-uid (the route proved is the user namespace's, not a set-uid helper's); `mode` is `stat().mode`. */
export function sandboxHelperProblems(mode) {
  if (mode === undefined) return ['chrome-sandbox: expected it beside the program, observed none'];
  return (mode & 0o4000) === 0 ? [] : [`chrome-sandbox: expected no set-uid bit (the user-namespace route is the one proved), observed mode ${(mode & 0o7777).toString(8)}`];
}

/**
 * The problems of what a run says of Chromium's sandbox against what the run's seccomp profile makes it. `expected` is `'on'` (the profile that lets a user namespace be made: the shell's
 * command line has no `--no-sandbox`, the page's bridge says `sandboxOff` false, the shell wrote no sandbox-off line) or `'off'` (Docker's own profile, where the launcher adds `--no-sandbox` itself:
 * the three are the other way round). `sandboxOff` is the page bridge's value as the shell's file holds it, `shellCommandLine` the shell's own command line, `output` what the shell printed.
 */
export function sandboxRunProblems({ expected, sandboxOff, shellCommandLine, output }) {
  const problems = [];
  const wantOff = expected === 'off';
  const run = `the run with the sandbox ${expected}`;
  need(problems, sandboxOff === wantOff, `the sandbox of ${run}`, `the page's bridge to say sandboxOff ${wantOff}`, typeof sandboxOff === 'boolean' ? `sandboxOff ${sandboxOff}` : `none (${sandboxOff})`);
  const switched = shellCommandLine.split(' ').includes('--no-sandbox');
  if (wantOff) need(problems, switched, `the shell's command line in ${run}`, '--no-sandbox (the launcher adds it where the system lets no user namespace be made)', `none: ${json(shellCommandLine)}`);
  else need(problems, !switched, `the shell's command line in ${run}`, 'no --no-sandbox', json(shellCommandLine));
  const said = output.includes(SANDBOX_OFF_LINE);
  if (wantOff) need(problems, said, `the shell's output in ${run}`, `the line "${SANDBOX_OFF_LINE}"`, json(output.slice(-300)));
  else need(problems, !said, `the shell's output in ${run}`, `no line "${SANDBOX_OFF_LINE}"`, 'the line is there');
  return problems;
}

/**
 * The problems of the tray fact: the shell's file says `tray` is `'made'` (a tray host answered and the shell made its tray) or `'no tray host'`, and the shell said the same in its own output
 * (`TRAY_HOST_ANSWERED_LINE` or `NO_TRAY_HOST_LINE`, once at the start). A container has no session bus, so the smoke's run says "no tray host"; either answer is right as long as the file and the line agree.
 */
export function trayProblems({ tray, output }) {
  if (tray !== 'made' && tray !== 'no tray host') return [`the tray the shell reports: expected "made" or "no tray host", observed ${json(tray)}`];
  const line = tray === 'made' ? TRAY_HOST_ANSWERED_LINE : NO_TRAY_HOST_LINE;
  if (output.includes(line)) return [];
  const other = tray === 'made' ? NO_TRAY_HOST_LINE : TRAY_HOST_ANSWERED_LINE;
  const observed = output.includes(other) ? `the output holds "${other}"` : 'neither line in the output';
  return [`the shell's line about the tray host: expected "${line}" (the file says ${tray === 'made' ? 'the tray was made' : 'there was no tray host'}), observed ${observed}`];
}

/**
 * The problems of the fake programs the run put first on the app's PATH (`gphoto2`, `ffmpeg`, `perl`, `exiftool`, each of which writes a marker and ends with 1): the app must never start one of them.
 * `found` is `[{ program, lines }]`, one entry for each program whose marker exists, `lines` being what each start wrote (the program's name, then its arguments).
 */
export function markerProblems(found) {
  return found.map(({ program, lines }) => {
    const first = lines[0].startsWith(`${program} `) ? lines[0].slice(program.length + 1) : '';
    const arguments_ = first === '' ? 'no arguments' : `the arguments ${json(first)}`;
    return `the program ${program} of the fakes folder was started by the app: expected none of the four to be started, observed ${lines.length} start${lines.length === 1 ? '' : 's'}, the first with ${arguments_}`;
  });
}

/** The problems of the processes of the app's tree that still run when `seconds` have gone by since the shell was killed (`left` is `[{ pid, name }]`; a zombie is not a process left). */
export function leftAfterKillProblems({ left, seconds }) {
  return left.map((p) => `process ${p.pid} (${p.name}) of the app is still running ${seconds} s after the shell was killed: expected every process of the app gone, the AppImage runtime included`);
}
