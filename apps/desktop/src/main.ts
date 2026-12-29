// The desktop shell's main process: the one file that starts Electron for real. It holds no decision: how a launch begins is
// `enter` (entry.ts), and every rule below it is in a module that a test runs on fakes (`planBoot`, `createShell`, `createShellWindow`,
// `isPortFree`, `readLogTail`, `askProof`, `waitForOtherInstance`). This file gives them Electron's objects, the real files and the real
// clock. One of the two files that load Electron (src/imports.test.ts); Sonar does not count its coverage, as no unit test can load it
// (sonar-project.properties). The app smoke test is what runs it.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, mkdirSync, writeFileSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BrowserWindow, Menu, Notification, Tray, app, clipboard, dialog, ipcMain, nativeImage, powerSaveBlocker, shell as electronShell } from 'electron';
import { AppImageUpdater, NsisUpdater } from 'electron-updater';
import { autostartFor, isHiddenStart } from './autostart.ts';
import { autostartFile, linuxAutostart } from './autostart-linux.ts';
import { desktopInfo } from './bridge.ts';
import type { MenuEntryKind } from './bridge.ts';
import { planBoot, readKnownFolders } from './boot.ts';
import type { BootPlan } from './boot.ts';
import { childGoneLine } from './child-gone.ts';
import { nodeEntryFs, nodeEntrySyncFs } from './desktop-file.ts';
import { enter } from './entry.ts';
import { installKindOf, ownAppImage } from './install-kind.ts';
import { isPortFree } from './free-port.ts';
import { createKeepAwake } from './keep-awake.ts';
import { ACK_FOLDER, LAUNCH_FIELD, createAckFiles, nodeAckIo } from './launch-ack.ts';
import { readLogTail } from './log-tail.ts';
import { applyAppUserModelId, createNotifier, hasStartMenuEntry } from './notify.ts';
import { createProgramsRunning } from './install-programs.ts';
import { createMenuEntry } from './menu-entry-linux.ts';
import type { MenuEntryControl } from './menu-entry-linux.ts';
import type { DesktopPlatform } from './paths.ts';
import { lockReadersFor, processAlive, runTool, systemPortHolders } from './port-holder-system.ts';
import { isExecutableFile, programOnPath } from './program-path.ts';
import { askProof, newNonce } from './proof.ts';
import { exemptLoopback } from './proxy-env.ts';
import { isBoundedQuit, waitForOtherInstance } from './quit-request.ts';
import { createFinishingMark } from './finishing-mark.ts';
import { renameRetry } from './rename-retry.ts';
import { SHELL_LOG_NAME, createShellLog, nodeShellLogIo } from './shell-log.ts';
import { newSecret } from './secret.ts';
import { effectiveConfigDir, overrideProblem, serverNodePath, startServer, withoutBadOverrides } from './server.ts';
import { atomicWrite, chooseOpener, pathFacts, smokeFolder, startSmoke, writeSmokeLine } from './smoke.ts';
import type { AppFacts } from './smoke.ts';
import { DEFAULT_SETTINGS, readSettings, writeSettings } from './settings.ts';
import type { DesktopSettings } from './settings.ts';
import { createShell } from './shell.ts';
import { STILL_CLOSING_CANCEL, STILL_CLOSING_DETAIL, STILL_CLOSING_MESSAGE, STILL_CLOSING_TITLE, sandboxLines } from './texts.ts';
import { NO_TRAY_HOST_LINE, TRAY_HOST_ANSWERED_LINE, trayHostPresent, waitForTrayHost } from './tray-host-linux.ts';
import { createTray } from './tray.ts';
import type { StartsPrograms } from './update-spawn.ts';
import type { UpdaterLike } from './updates.ts';
import { nodeInstallFiles } from './update-install.ts';
import { makeUpdater, wireUpdates } from './update-wiring.ts';
import { createShellWindow, declineClientCertificate, windowOptions } from './window.ts';
import type { DownloadPlace } from './window.ts';

// The app smoke's recorder (smoke.ts): `undefined` unless AIM_DESKTOP_SMOKE names a file, and then the shell only observes and writes that file.
const smoke = startSmoke({
  env: process.env,
  pid: process.pid,
  now: () => new Date(),
  writeFile: (file, text) => atomicWrite(file, text, { writeFile: writeFileSync, move: renameRetry }),
  applicationMenu: () => Menu.getApplicationMenu(),
  log: (line) => writeSmokeLine(line, { write: (bytes) => writeSync(2, bytes), fallback: (text) => console.error(text) }),
  metrics: () => app.getAppMetrics(),
  sleep: (ms) => sleep(ms),
  makeProbeWindow: () => {
    const probe = new BrowserWindow({ show: false, webPreferences: { partition: 'aim-smoke-probe', sandbox: true, contextIsolation: true, nodeIntegration: false } });
    return { session: probe.webContents.session, load: (url) => probe.loadURL(url), run: (code) => probe.webContents.executeJavaScript(code), close: () => probe.destroy() };
  },
});

/** What the smoke is told of the app once the shell's folders are set: versions, the program, and where Electron put each of its folders. */
function smokeAppFacts(): AppFacts {
  return {
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    packaged: app.isPackaged,
    execPath: process.execPath,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    // A folder the system cannot name is told as such: the report never fails a launch that the plan let go on.
    paths: pathFacts(['userData', 'sessionData', 'logs', 'crashDumps', 'appData', 'temp', 'home', 'pictures'], (name) => app.getPath(name as Parameters<typeof app.getPath>[0])),
  };
}

/** Where a download from the app's own address is saved: the Save dialog in the person's Downloads folder, or in smoke mode the smoke file's folder (nobody is there to answer a dialog). */
function downloadPlace(): DownloadPlace {
  const folder = smokeFolder(process.env);
  return folder === undefined ? { kind: 'dialog', folder: app.getPath('downloads') } : { kind: 'folder', folder };
}

/**
 * Whether the desktop has a tray to put AIM's icon in. Only Linux asks (the session bus, `tray-host-linux.ts`); Windows always has one. A start the sign-in entry made asks
 * for up to 20 seconds, because the panel may start after AIM does; any other start asks once.
 */
function findTrayHost(platform: DesktopPlatform): Promise<boolean> {
  if (platform !== 'linux') return Promise.resolve(true);
  return waitForTrayHost(() => trayHostPresent(runTool, (name) => programOnPath(name, process.env, isExecutableFile)), {
    hidden: isHiddenStart(process.argv),
    sleep: (ms) => sleep(ms),
    now: () => performance.now(),
  });
}

/** Lines said before the log file can be made (the launch's wait for an old AIM to end): kept until `makeLogs` has the file, which is made once the plan is known. */
const earlyLines: string[] = [];

/** Where a line for the shell's log goes: into `earlyLines` until `makeLogs` has the file, then straight into it. Never the standard error. */
let toShellLog: (line: string) => void = (line) => {
  earlyLines.push(line);
};

// One of Chromium's helper processes ended (the GPU process, the network service): the shell's log says which and why, and the smoke's recorder keeps it with its time. Registered here and not in
// `startShell`, so a helper that ends while the shell boots is kept too.
app.on('child-process-gone', (_event, details) => {
  smoke?.childGone(details);
  const line = childGoneLine(details);
  if (line !== undefined) toShellLog(line);
});

/** What the shell did and why also goes to `shell.log` beside the server's log: an installed Windows program writes its standard error nowhere (shell-log.ts). */
function makeLogs(plan: Extract<BootPlan, { ok: true }>): { shellLog: ReturnType<typeof createShellLog>; log: (error: unknown) => void } {
  const shellLog = createShellLog(path.join(path.dirname(plan.paths.logFile), SHELL_LOG_NAME), nodeShellLogIo, () => new Date());
  for (const line of earlyLines.splice(0)) shellLog.line(line);
  toShellLog = (line) => shellLog.line(line);
  const log = (error: unknown): void => {
    console.error('aim: something failed and AIM went on:', error);
    shellLog.failure('aim: something failed and AIM went on', error);
  };
  return { shellLog, log };
}

/**
 * AIM's entry in the applications menu: only on Linux, and only when AIM runs from an AppImage (`$APPIMAGE` is the file the entry starts; without it there is nothing for
 * an entry to start). The icons are the ones the shell ships for Linux.
 */
function makeMenuEntry(plan: Extract<BootPlan, { ok: true }>, log: (error: unknown) => void): MenuEntryControl | undefined {
  const appImage = ownAppImage(process.env, process.execPath);
  if (plan.platform !== 'linux' || appImage === undefined) return undefined;
  return createMenuEntry({
    env: process.env,
    home: app.getPath('home'),
    appImage,
    iconsDir: path.join(plan.iconsDir, 'linux'),
    fs: nodeEntryFs,
    syncFs: nodeEntrySyncFs,
    run: runTool,
    find: (name) => programOnPath(name, process.env, isExecutableFile),
    log,
  });
}

/** Asks for the tray host and for who has the menu entry (neither writes anything), then builds the shell. The waits never throw; a shell that cannot be built ends the launch as `enter` does when it cannot. */
function runShell(plan: Extract<BootPlan, { ok: true }>): void {
  const logs = makeLogs(plan);
  const menuEntry = makeMenuEntry(plan, logs.log);
  const menuKind: Promise<MenuEntryKind> = menuEntry?.kind() ?? Promise.resolve('unavailable');
  void Promise.all([findTrayHost(plan.platform), menuKind])
    .then(([trayHost, kind]) => startShell(plan, { trayHost, menuEntry, menuKind: kind, ...logs }))
    .catch((error: unknown) => {
      const message = `AIM could not start: ${error instanceof Error ? error.message : String(error)}`;
      smoke?.launchFailed('run', message);
      dialog.showErrorBox('AIM', message);
      app.exit(1);
    });
}

/** What the start found out before the shell was built, and the logs. */
interface StartParts {
  /** The desktop has a tray host: a tray is made only when it does. */
  trayHost: boolean;
  /** AIM's entry in the applications menu; none on Windows and for a run that is not an AppImage. */
  menuEntry: MenuEntryControl | undefined;
  menuKind: MenuEntryKind;
  shellLog: ReturnType<typeof createShellLog>;
  log: (error: unknown) => void;
}

/** Whether this user may write to `target` (a folder, or the AppImage file): the updater deletes the AppImage and moves the new one into its folder. */
function isWritable(target: string): boolean {
  try {
    accessSync(target, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** The shell, built from a plan that works, with Electron's events registered. Wiring only. */
function startShell(plan: Extract<BootPlan, { ok: true }>, parts: StartParts): void {
  const { trayHost, menuEntry, shellLog, log } = parts;
  const settingsFile = plan.paths.settingsFile;
  // The settings as last read or written: the updater asks for `autoUpdate` at each decision, and the shell's store is inside the shell.
  let latestSettings: DesktopSettings = DEFAULT_SETTINGS;
  const settings = {
    read: async () => {
      latestSettings = await readSettings(settingsFile);
      return latestSettings;
    },
    write: async (next: DesktopSettings) => {
      await writeSettings(settingsFile, next);
      latestSettings = next;
    },
  };
  // One line in the main process's log: the standard error and the shell's own file.
  const note = (line: string): void => {
    console.error(line);
    shellLog.line(line);
  };
  // What opens a link or the release page: the system's browser, or, in smoke mode, the recorder that opens nothing.
  const openLink = chooseOpener(smoke, (url) => {
    // An address the system cannot open (an over-long one) rejects: said in a plain line, and not the address, which can hold a private token.
    electronShell.openExternal(url).catch(() => note('aim: the system could not open a link in the browser'));
  });
  // Chromium's sandbox is off when the launcher (or the user) passed `--no-sandbox`: the system does not let AIM use it. Only Linux has the question.
  const sandboxOff = plan.platform === 'linux' && app.commandLine.hasSwitch('no-sandbox');
  // How this copy was installed: the updater's own rules, and the Settings pane's (a zip has no switch for automatic updates), follow it.
  const kind = installKindOf({ platform: plan.platform, packaged: plan.packaged, execPath: process.execPath, appImage: ownAppImage(process.env, process.execPath), exists: existsSync });
  const info = desktopInfo({ version: app.getVersion(), platform: plan.platform, importFolderNote: plan.importFolderNote, sandboxOff, menuEntry: parts.menuKind, installKind: kind });
  smoke?.recordApp(smokeAppFacts());
  // The shell makes a tray only where a tray host answered: the smoke reads which it was.
  smoke?.recordTray(trayHost);
  // What was found of the tray host is told once, in the shell's own log too (Linux only: Windows always has a tray).
  if (plan.platform === 'linux') {
    const line = trayHost ? TRAY_HOST_ANSWERED_LINE : NO_TRAY_HOST_LINE;
    console.error(line);
    shellLog.line(line);
  }
  // A sandbox that is off is told at every start, because the Settings pane says so too.
  for (const line of sandboxLines(info.sandboxOff)) {
    console.error(line);
    shellLog.line(line);
  }
  const notifier = createNotifier({
    platform: plan.platform,
    isSupported: () => Notification.isSupported(),
    makeNotification: (notice) => {
      const made = new Notification(notice);
      // Electron's `on` is one overload for each event; the notifier asks for the three it uses by name.
      return { on: (event, listener) => made.on(event as 'click', listener), show: () => made.show() };
    },
    startMenuEntry: () => hasStartMenuEntry(process.env, existsSync),
    log,
  });
  // Windows finds the app's notifications and Start menu entry by this id: it is set before anything is shown. Only Windows has the call.
  if (plan.platform === 'win32') applyAppUserModelId((id) => app.setAppUserModelId(id));

  // The lock the shell reads is the one the worker keeps in ITS config folder: the shell's AIM_CONFIG_DIR over the plan's.
  const locks = lockReadersFor(process.env, plan.paths.configDir, plan.platform);
  const portHolders = systemPortHolders({
    platform: plan.platform,
    env: process.env,
    serverNode: serverNodePath(plan.platform, plan.aimDir),
    configDir: effectiveConfigDir(process.env, plan.paths.configDir),
    uid: process.getuid?.(),
    lockHeld: locks.lockHeld,
  });
  // This launch's id for the single-instance lock, and the folder where a running AIM writes the ack of a launch it was told of (userData is shared by every launch of this profile).
  const launchId = randomUUID();
  const acks = createAckFiles(path.join(app.getPath('userData'), ACK_FOLDER), nodeAckIo, () => Date.now());
  // The mark a stopping AIM leaves while it finishes a file, for `AIM.exe --quit` (the installer) to wait on (finishing-mark.ts).
  const mark = createFinishingMark(app.getPath('userData'), nodeAckIo, () => Date.now());

  // Start at sign-in. An unpackaged run (`electron .`) would name Electron's own program, so it writes no entry. On Linux the entry names the AppImage file ($APPIMAGE), never the program inside its mount; without one the switch is only stored, and the log says so.
  const autostartControl = autostartFor({
    platform: plan.platform,
    packaged: plan.packaged,
    appImage: ownAppImage(process.env, process.execPath),
    linux: (appImage) => linuxAutostart({ file: autostartFile(process.env, app.getPath('home')), appImage, fs: nodeEntryFs, syncFs: nodeEntrySyncFs }),
    deps: {
      login: { set: (change) => app.setLoginItemSettings(change), get: (options) => app.getLoginItemSettings(options) },
      program: process.execPath,
    },
    say: (line) => {
      console.info(`aim: ${line}`);
      shellLog.line(`aim: ${line}`);
    },
  });

  // The updater (updates.ts): it checks the GitHub release once the app runs and installs only after the shell's own stop (`installUpdate` below).
  const wiring = wireUpdates({
    kind,
    // The AppImage updater's `spawnLog` (protected in its types) is the call that starts the new file: `makeUpdater` changes it so the new AIM inherits nothing of this one but 0-2.
    updater: makeUpdater(kind, { appImage: () => new AppImageUpdater() as unknown as UpdaterLike & StartsPrograms, installer: () => new NsisUpdater() }, note),
    settings: () => ({ autoUpdate: latestSettings.autoUpdate }),
    writable: isWritable,
    // The check of the downloaded AppImage and the copy beside the old one, before the updater's install deletes the old file.
    files: nodeInstallFiles,
    // The menu entry and the start entry follow an AppImage that the update renamed.
    entries: [menuEntry, autostartControl],
    // A restart to update and a quit go through the same question as the tray's Quit.
    shell: () => aim,
    openExternal: openLink,
    setTimer: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      timer.unref();
      return () => clearTimeout(timer);
    },
    now: () => Date.now(),
    note,
    logError: log,
    env: process.env,
    pid: process.pid,
  });

  const aim = createShell({
    platform: plan.platform,
    arch: process.arch,
    aimDir: plan.aimDir,
    paths: plan.paths,
    env: process.env,
    // The launch's id travels with the lock request: a running AIM that is told of this launch writes the ack of that id, and a refused launch looks for it (launch-ack.ts, relaunch.ts).
    requestLock: () => app.requestSingleInstanceLock({ [LAUNCH_FIELD]: launchId }),
    ackFound: () => acks.exists(launchId),
    removeAck: () => void acks.remove(launchId),
    touchFinishing: () => mark.touch(),
    clearFinishing: () => void mark.clear(),
    writeAck: (id) => acks.write(id),
    stillClosingBox: async (signal) => {
      // Cancel is the only button; a box that the signal closes answers as a Cancel does (Electron).
      await dialog.showMessageBox({ type: 'info', title: STILL_CLOSING_TITLE, message: STILL_CLOSING_MESSAGE, detail: STILL_CLOSING_DETAIL, buttons: [STILL_CLOSING_CANCEL], defaultId: 0, cancelId: 0, signal });
    },
    exit: (code) => app.exit(code),
    // Smoke mode only: a launch whose lock is refused says so, and what it does next.
    ...(smoke === undefined ? {} : { lockRefused: smoke.lockRefused, launchWait: smoke.launchWait }),
    quit: () => app.quit(),
    showError: (message) => dialog.showErrorBox('AIM', message),
    createWindow: (handlers, pageSettings, options) => {
      // A start the sign-in entry made makes the window and does not show it.
      const win = new BrowserWindow(windowOptions({ preload: plan.preloadFile, info, devTools: plan.devTools, show: !options.hidden }));
      smoke?.watch(win.webContents, win);
      return createShellWindow({
        win,
        staticDir: plan.staticDir,
        openExternal: openLink,
        // The right-click menu (`context-menu.ts` makes the template): a native menu at the pointer, on this window. The link's address goes to the clipboard as plain text.
        // In smoke mode the menu is only recorded (the labels of its items): a native menu waits for a person, and nobody is there.
        // The frame and the source of the menu are handed on as Electron's popup asks (`context`). Smoke mode builds the menu (so Electron's own check of the template runs) but never pops it up.
        popupMenu: (template, context) => {
          try {
            const menu = Menu.buildFromTemplate(template);
            if (smoke === undefined) menu.popup({ window: win, ...context });
            else smoke.menuPopped(template.flatMap((one) => (one.label === undefined ? [] : [one.label])));
          } catch (error) {
            // Smoke mode keeps the message for the right-click's record; the error goes on to the window's handler, which logs it as it did.
            smoke?.menuFailed(error instanceof Error ? error.message : String(error));
            throw error;
          }
        },
        writeText: (text) => clipboard.writeText(text),
        ipc: ipcMain,
        settings: pageSettings,
        // The system's dialogs open on the app's window; what they may ask is `pickers.ts`'s.
        dialog: { showOpenDialog: (options) => dialog.showOpenDialog(win, options) },
        // The question Quit asks while an import runs, on the same window.
        questionDialog: { showMessageBox: (options) => dialog.showMessageBox(win, options) },
        platform: plan.platform,
        // A file the page saves (the settings file) goes where the person chooses, in the system's Save dialog, starting in Downloads; in smoke mode, into the smoke file's folder with no dialog.
        downloads: downloadPlace(),
        log: (error) => {
          console.error('aim: a settings or dialog call failed:', error);
          shellLog.failure('aim: a settings or dialog call failed', error);
        },
        handlers,
      });
    },
    readSettings: settings.read,
    writeSettings: settings.write,
    isPortFree: (port) => isPortFree(port),
    newSecret: () => newSecret(),
    newNonce: () => newNonce(),
    askProof: (port, nonce) => askProof((url, init) => fetch(url, init), port, nonce),
    readLog: () => readLogTail(plan.paths.logFile),
    startServer,
    spawn: (file, args, options) => spawn(file, args, options),
    fetch: (url, init) => fetch(url, init),
    clock: { sleep: (ms, signal) => sleep(ms, undefined, { signal }) },
    log,
    hostName: () => hostname(),
    // A clock that cannot go backwards, for the switch's refusals after a Keep off (the wall clock may be set back).
    monotonic: () => performance.now(),
    // Who holds the web's port when the web could not bind it, and the end of a leftover AIM of this install (port-holder.ts): the lock and the config folder are the server's own.
    ...(portHolders === undefined ? {} : { portHolders }),
    note,
    // The token of this config folder's lock: a start's web is not taken for AIM until its worker has taken the folder (worker-lock.ts).
    lockToken: locks.lockToken,
    openPath: (folder) => electronShell.openPath(folder),
    // No tray where the desktop has no tray host: the shell then closes as it does without one (the window's close quits).
    ...(trayHost
      ? {
          createTray: (control) =>
            createTray({
              platform: plan.platform,
              iconsDir: plan.iconsDir,
              loadIcon: (file) => nativeImage.createFromPath(file),
              makeTray: (image) => new Tray(image),
              buildMenu: (template) => Menu.buildFromTemplate(template),
              log,
              ...control,
            }),
        }
      : {}),
    notify: (notice, tray, onClick) => notifier.notify(notice, tray, onClick),
    // While an import runs the computer does not go to sleep on its idle timer; the screen may still turn off ('prevent-display-sleep' is never used).
    keepAwake: createKeepAwake({ start: () => powerSaveBlocker.start('prevent-app-suspension'), stop: (id) => powerSaveBlocker.stop(id), log: note }),
    ...(menuEntry === undefined ? {} : { menuEntry }),
    startHidden: isHiddenStart(process.argv),
    autostart: autostartControl,
    // An update that is ready is installed once the server has stopped (a restart to update, or the person's quit); the updater then quits the app.
    ...wiring.shellDeps,
    // The tray, the window's page and a notification show the updater's state; the page and the tray start its two steps.
    updates: wiring.view,
  });

  Menu.setApplicationMenu(null);
  app.on('second-instance', (_event, argv, _workingDirectory, additionalData) => {
    smoke?.secondInstance();
    aim.secondInstance(argv, additionalData);
  });
  // Every way of quitting (the window's close, app.quit, the system) goes through the shell: the app does not exit while the server lives.
  app.on('before-quit', (event) => {
    if (!aim.mayQuit()) event.preventDefault();
  });
  app.on('window-all-closed', () => aim.windowsClosed());
  // A page may name an https host as a subresource: no certificate of the user's is offered to it.
  app.on('select-client-certificate', (event, _contents, _url, _list, callback) => declineClientCertificate(event, callback));
  // A Ctrl+C in a console, or a console that closes, ends AIM in order, as the window's close does.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => aim.requestStop());
  void app.whenReady().then(() => aim.start());
}

// The shell's own requests go to loopback: a proxy the environment switches on for Node's fetch must not get them (proxy-env.ts).
exemptLoopback(process.env);

enter({
  argv: process.argv,
  makePlan: () =>
    planBoot({
      platform: process.platform,
      env: process.env,
      known: readKnownFolders((name) => app.getPath(name)),
      packaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      appPath: app.getAppPath(),
      moduleDir: __dirname,
      argv: process.argv,
    }),
  env: process.env,
  pid: process.pid,
  processAlive: (pid) => processAlive(pid, (target, signal) => process.kill(target, signal)),
  sleep: (ms) => sleep(ms),
  now: () => performance.now(),
  // The log file is made once the plan is known: the line waits for it (`makeLogs`) and is on the standard error at once.
  note: (line) => {
    console.error(line);
    earlyLines.push(line);
  },
  makeFolder: (folder) => {
    mkdirSync(folder, { recursive: true });
  },
  setPath: (name, folder) => app.setPath(name as 'userData', folder),
  showError: (message) => dialog.showErrorBox('AIM', message),
  exit: (code) => app.exit(code),
  // Smoke mode only: why a launch that cannot go on ends with 1 (a `--quit` launch shows nothing else, and a normal one a box).
  ...(smoke === undefined ? {} : { smokeFailed: smoke.launchFailed }),
  // `AIM.exe --quit` (the installer): the running instance, if any, is told by the lock's hand-over to quit; this process waits until the
  // lock is free AND the config folder's lock is free AND nothing runs from the install's server folder (the instance's server has ended and let go of its files) and exits 0 (no AIM is running now) or 1 (one still is after the bound).
  waitForQuit: (plan) =>
    waitForOtherInstance({
      tryLock: () => app.requestSingleInstanceLock(),
      releaseLock: () => app.releaseSingleInstanceLock(),
      // An override that is no full path was left out of the plan (planBoot): the lock is looked for where the running AIM keeps it. The environment is copied only then (as planBoot does):
      // its names are not case-sensitive, and a plain copy of it is.
      configLockHeld: lockReadersFor(overrideProblem(process.env, plan.platform) === undefined ? process.env : withoutBadOverrides(process.env, plan.platform), plan.paths.configDir, plan.platform).lockHeld,
      programsRunning: createProgramsRunning({ platform: plan.platform, env: process.env, run: runTool, installDir: plan.aimDir }),
      // A stopping AIM that is finishing a file says so with its mark: the wait lasts as long as it does, unless the launch is bounded (the silent installer, which never waits without end).
      finishing: () => createFinishingMark(app.getPath('userData'), nodeAckIo, () => Date.now()).fresh(),
      bounded: isBoundedQuit(process.argv),
      sleep: (ms) => sleep(ms),
      now: () => performance.now(),
    }),
  runShell,
});
