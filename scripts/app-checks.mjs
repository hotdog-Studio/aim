// What the app smoke requires of what it saw (design 6.13, Task 222): pure judges, each returning sentences (an empty list when all is right) that name what
// was expected and what was observed, so a red run says what it saw. scripts/preflight-app.mjs gathers the facts; scripts/app-checks.test.mjs runs these on every shape.
import path from 'node:path';
import { URL } from 'node:url';
import { LOCK_REFUSED_LINE, SMOKE_FORMAT, STATE_WAIT_MS, probeProblems } from '../apps/desktop/src/smoke.ts';
import { launchWaitLine } from '../apps/desktop/src/relaunch.ts';
import { AlreadyRunning } from '../apps/worker/src/config-dir.ts';
import { REFUSED } from '../apps/desktop/src/ipc.ts';
import { PREVIOUS_RUN_WAITING_LINE } from '../apps/desktop/src/previous-run.ts';
import { MENU_BACK, MENU_COPY, MENU_COPY_LINK, MENU_CUT, MENU_FORWARD, MENU_OPEN_IN_BROWSER, MENU_PASTE, MENU_RELOAD, MENU_SELECT_ALL, MENU_UNDO, STARTING_HEADING, portTakenText } from '../apps/desktop/src/texts.ts';
import { NATIVE_TOOLS } from './smoke-options.mjs';

const win = path.win32;
const json = (value) => JSON.stringify(value);

/** The name of the program the app starts from its folder (the packager's). */
export const PROGRAM_NAME = { win32: 'AIM.exe' };

/** The pattern that names a process of the app's own program (the shell and Chromium's helpers, all the same program). */
const PROGRAM_PROCESS = { win32: /^AIM\.exe$/i };

/** Whether `child` is `parent` or lies under it, as Windows reads paths (either slash, any case). */
export function isUnder(child, parent) {
  if (typeof child !== 'string' || child === '') return false;
  const relative = win.relative(win.resolve(parent), win.resolve(child));
  return relative === '' || (!relative.startsWith('..') && !win.isAbsolute(relative));
}

/** The keys `window.aimDesktop` has in this release (apps/desktop/src/bridge.ts, sorted). */
export const BRIDGE_KEYS = ['deviceAttached', 'getOtherDevices', 'getSettings', 'importFolderNote', 'notify', 'onSettingsChanged', 'openLogFolder', 'pickFile', 'pickFolder', 'platform', 'setActivity', 'setOtherDevices', 'setSettings', 'setUnread', 'version'];

/** The permissions the page may not be given (design 6.4): each must read `denied` from inside the page. */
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

/** The problems of the page's side of the file: the window loaded the app signed in, the bridge, the tools. */
function pageProblems(page, ex) {
  const problems = [];
  if (page === undefined) return ['the app page was never asked: the file has no `page` (the window did not load the app, or the questions failed)'];
  need(problems, new URL(page.url).origin === ex.origin, 'the window\'s page', `an address on ${ex.origin}`, page.url);
  // The worker may answer later than the web: the shell asked the state again for `stateWaitedMs` (apps/desktop/src/smoke.ts), and what is judged is its last answer.
  const waited = page.stateWaitedMs === undefined ? '' : ` (asked again for ${page.stateWaitedMs / 1000} s)`;
  need(problems, page.stateStatus === 200, 'the page asked the web who it is (/api/state, with the header the window adds)', 'status 200: signed in', `${page.stateStatus}${waited}`);
  need(problems, page.serviceOk === true, "the dashboard's status strip", "Service ok (the page's own status strip, its stream once it has connected)", `not ok${waited}`);
  need(problems, page.hasRequire === false && page.hasProcess === false, 'Node in the page', 'no `require` and no `process`', json({ require: page.hasRequire, process: page.hasProcess }));
  need(problems, page.bridge !== null && json(page.bridge.keys) === json(BRIDGE_KEYS), 'the bridge window.aimDesktop', `the keys ${BRIDGE_KEYS.join(', ')}`, page.bridge === null ? 'none' : page.bridge.keys.join(', '));
  need(problems, page.bridge?.version === ex.version && page.bridge?.platform === 'win32', 'the bridge\'s information', `version ${ex.version}, platform win32`, json({ version: page.bridge?.version, platform: page.bridge?.platform }));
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
function oneToolProblems(tool, { appDir, toolsDir }, required) {
  const problems = [];
  if (tool.found) {
    // `aim-helper` is the Windows helper, which the worker finds by the supervisor's own path; the Immich CLI ships as a package of the worker.
    const where = required.includes(tool.name) ? toolsDir : appDir;
    need(problems, isUnder(tool.path, where), `where the worker found ${tool.name}`, `inside ${where} (never PATH)`, tool.path);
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
  problems.push(...appProblems(report.app, ex), ...loadProblems(report, ex), ...pageProblems(report.page, ex), ...toolsReportProblems(report.page, ex), ...windowReadProblems(report));
  const tabs = (report.processes ?? []).filter((p) => p.type === 'Tab');
  need(problems, tabs.length > 0 && tabs.every((p) => p.sandboxed === true), 'the renderer process', 'sandboxed', json(tabs.map((p) => p.sandboxed)));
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

/**
 * The problems of the right-click the smoke sent the app's page: any menu it raised holds the menu's own items only. Judged apart from the file (like `navigationProblems`): its premise is a guess about a real run, so a red here is one finding and
 * does not stop the checks that follow. That the click raises a menu AT ALL is not demanded for this release (see `contextMenuNotice`): once a platform build has shown a menu on the Windows agent, `popups.length >= 1` becomes a demand here.
 */
export function contextMenuProblems(report) {
  const menu = report.contextMenu;
  if (menu === undefined) return ['the right-click menu: expected a result, observed none'];
  const problems = [];
  const popups = menu.popups ?? [];
  const stray = popups.flat().filter((label) => !MENU_LABELS.includes(label));
  need(problems, stray.length === 0, 'items in the right-click menu', `only ${MENU_LABELS.join(', ')}`, stray.join(', ') || 'none');
  return problems;
}

/**
 * The line for a right click that raised no menu, or undefined: nobody has seen an injected right click raise a menu on the Windows agent, so for this release that is a clearly marked line in the output and not a red. The owner tries the
 * menu by hand.
 */
export function contextMenuNotice(report) {
  const menu = report.contextMenu;
  if (menu === undefined || (menu.popups ?? []).length > 0) return undefined;
  return 'NOT OBSERVED, not a failure: the right click the smoke sent the app\'s page raised no menu, so the menu\'s items were not checked (nobody has seen an injected right click raise a menu on the Windows agent yet); try the right-click menu by hand';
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
  const program = win.join(ex.appDir, PROGRAM_NAME.win32);
  const runs = win.resolve(app.execPath).toLowerCase() === program.toLowerCase();
  need(problems, runs, 'the program that runs', program, app.execPath);
  need(problems, isUnder(app.resourcesPath, ex.appDir), 'the resources folder', `inside ${ex.appDir}`, app.resourcesPath);
  for (const name of REDIRECTED) need(problems, isUnder(app.paths?.[name], ex.root), `Electron's ${name} folder`, `inside the throw-away profile ${ex.root}`, app.paths?.[name]);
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
 * where design 6.4 puts it: the environment of the supervisor and of the web, and nowhere else, and in no command line. `inspection` is `parseInspection`'s answer,
 * `roles` is `{ supervisorPid, webPid }`. A console host that holds the variable is allowed only when its parent does (it is a copy of its parent's environment).
 */
export function processProblems({ tree, inspection, appDir, roles }) {
  const problems = [];
  if (!inspection.secretFound) problems.push('the secret: expected AIM_DESKTOP_SECRET in the supervisor\'s environment, observed none (the secret cannot be traced)');
  const byPid = new Map(inspection.processes.map((p) => [p.pid, p]));
  const holders = new Set([roles.supervisorPid, roles.webPid]);
  for (const entry of tree) problems.push(...entryProblems({ entry, seen: byPid.get(entry.pid), tree, appDir, holders, roles }));
  return problems;
}

/** The problems of one process of the tree: not inspected, a console host (Windows), or a program of the app. */
function entryProblems({ entry, seen, tree, appDir, holders, roles }) {
  if (seen === undefined) return [`${entry.name} (pid ${entry.pid}): expected it to be inspected, observed no answer (it ended before it could be asked?)`];
  if (isConsoleHost(seen)) return consoleHostProblems(entry, seen, tree, holders);
  return oneProcessProblems(entry, seen, appDir, holders, roles);
}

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
export function windowProblems({ windows, tree }) {
  const problems = [];
  const program = PROGRAM_NAME.win32;
  const isOwn = PROGRAM_PROCESS.win32;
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
function oneProcessProblems(entry, seen, appDir, holders, roles) {
  const problems = [];
  const label = `${entry.name} (pid ${entry.pid})`;
  need(problems, isUnder(seen.path, appDir), `the program of ${label}`, `inside ${appDir}`, seen.path || '(unreadable)');
  need(problems, seen.commandLine !== '', `the command line of ${label}`, 'one that could be read (a line that was not read cannot be said to hold no secret)', 'none');
  need(problems, seen.secretInCommandLine === false, `the command line of ${label}`, 'no secret in it', 'it holds the secret');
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
  problems.push(...pageProblems(report.page, ex));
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

/** A folder's manifest (`path -> "size:mtimeMs"`) compared with another: what was added, removed or changed, as sentences (at most five named). */
export function manifestProblems(before, after) {
  const problems = [];
  if (before.size === 0) problems.push('the read-only app folder: expected a manifest of its files, observed none (a folder that could not be read cannot be said to be unchanged)');
  const added = [...after.keys()].filter((name) => !before.has(name));
  const removed = [...before.keys()].filter((name) => !after.has(name));
  const changed = [...before.keys()].filter((name) => after.has(name) && after.get(name) !== before.get(name));
  for (const [what, list] of [['written', added], ['removed', removed], ['changed', changed]]) {
    if (list.length > 0) problems.push(`the read-only app folder: expected nothing ${what}, observed ${list.length}, for example ${list.slice(0, 5).join(', ')}`);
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

/** What a launch printed, apart from smoke mode's own line and Chromium's own log lines: `{ output, smokeLines, engineLines }`, trimmed text and lines. */
export function splitSmokeOutput(text) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  const smokeLines = lines.filter((line) => line.startsWith(SMOKE_SAYS));
  const engineLines = lines.filter((line) => CHROMIUM_LOG.test(line));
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
 * The problems of a launch made while AIM stops in order and is finishing a file (one AIM, D157): it is refused the lock (the refused line) and the stopping AIM tells it it was told, which ends it with exit 0. A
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
export function killedShellProblems(text) {
  const problems = [];
  const lacking = (what, found) => {
    if (!found) problems.push(`the supervisor's log of this start, after the shell was killed: expected ${what}, observed ${text === '' ? 'no log' : 'the log without it'}`);
  };
  lacking('a line that says the parent is gone ("stdin closed" or "stdin failed")', /start: stop: stdin (?:closed|failed[^\n]*): the parent is gone/.test(text));
  // Windows asks the worker to stop through its route and logs that it took the request.
  lacking('the worker taking the stop request', /start: stop: the worker took the stop request/.test(text));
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
 * (on the Windows agent dead processes stay listed for a minute, Jenkins build 57), and neither does the order of the old run's lines against the restart's web banner: the worker starts before the web, so a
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
 * The problems of a start that was made RIGHT AFTER the shell of an earlier run was killed, while that run's supervisor was still stopping and may have held the config folder (D1): the shell's own output
 * (`output`, from where this start began) must say it waited for the previous run and that the run had stopped, how long it waited (the wait is above zero: it did wait), and that it then started.
 * `killToStartMs` and `killToGoneMs` (when the old tree was seen gone) are in the message when the line is missing, so a red says whether the old run ended before the start could find it.
 *
 * Whether those lines are DEMANDED is `waitDemanded` (`previousRunDecision`: the restart's worker was refused the lock, which AIM's log holds; the default is demanded). A launch that found the config folder free has nothing to wait
 * for and says nothing, and a process LISTING does not say whether the folder was held: dead processes stay listed on the Windows agent for a minute (Jenkins build 57 called a correct start red on it). A wait the output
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
 * around a web port that is still held (an old web that is still dying: on the Windows agent it takes a minute, Jenkins build 57) and saves the pair it took in desktop.json (portsForStart in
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
