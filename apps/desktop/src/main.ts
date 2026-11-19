// The desktop shell's main process (design 6.1, 6.2): the one file that starts Electron for real. It holds no decision: every rule is in a module
// that a test runs on fakes (`planBoot`, `createShell`, `createShellWindow`, `isPortFree`, `readLogTail`), and this file gives them Electron's
// objects, the real files and the real clock. One of the two files that load Electron (src/imports.test.ts); Sonar does not count its
// coverage, as no unit test can load it (sonar-project.properties). Task 222's smoke test is what runs it.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BrowserWindow, Menu, app, dialog, ipcMain, shell as electronShell } from 'electron';
import { planBoot } from './boot.ts';
import { isPortFree } from './free-port.ts';
import { readLogTail } from './log-tail.ts';
import { newSecret } from './secret.ts';
import { startServer } from './server.ts';
import { readSettings, writeSettings } from './settings.ts';
import { createShell } from './shell.ts';
import { createShellWindow, windowOptions } from './window.ts';

const plan = planBoot({
  platform: process.platform,
  env: process.env,
  known: { pictures: app.getPath('pictures'), home: app.getPath('home') },
  packaged: app.isPackaged,
  resourcesPath: process.resourcesPath,
  appPath: app.getAppPath(),
});

if (!plan.ok) {
  dialog.showErrorBox('AIM', plan.message);
  app.exit(1);
} else {
  // The window's own storage (and with it the single-instance lock's name) must be set before Electron is ready and before the lock is asked for.
  if (plan.userDataDir !== undefined) app.setPath('userData', plan.userDataDir);
  const settingsFile = plan.paths.settingsFile;
  const settings = { read: () => readSettings(settingsFile), write: (next: Parameters<typeof writeSettings>[1]) => writeSettings(settingsFile, next) };
  const info = { version: app.getVersion(), platform: plan.platform, importFolderNote: plan.importFolderNote };

  const aim = createShell({
    platform: plan.platform,
    arch: process.arch,
    aimDir: plan.aimDir,
    paths: plan.paths,
    env: process.env,
    requestLock: () => app.requestSingleInstanceLock(),
    quit: () => app.quit(),
    createWindow: (handlers) =>
      createShellWindow({
        win: new BrowserWindow(windowOptions({ preload: path.join(__dirname, 'preload.cjs'), info, devTools: !app.isPackaged })),
        staticDir: path.join(__dirname, '..', 'static'),
        openExternal: (url) => void electronShell.openExternal(url),
        ipc: ipcMain,
        settings,
        handlers,
      }),
    readSettings: settings.read,
    writeSettings: settings.write,
    isPortFree: (port) => isPortFree(port),
    newSecret: () => newSecret(),
    readLog: () => readLogTail(plan.paths.logFile),
    startServer,
    spawn: (file, args, options) => spawn(file, args, options),
    fetch: (url, init) => fetch(url, init),
    clock: { sleep: (ms, signal) => sleep(ms, undefined, { signal }) },
  });

  Menu.setApplicationMenu(null);
  app.on('second-instance', () => aim.secondInstance());
  // Every way of quitting (the window's close, app.quit, the system) goes through the shell: the app does not exit while the server lives.
  app.on('before-quit', (event) => {
    if (!aim.mayQuit()) event.preventDefault();
  });
  app.on('window-all-closed', () => aim.windowsClosed());
  // A sign-out or shut-down on Linux, or a Ctrl+C in a console, ends AIM in order, as the window's close does.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => aim.requestStop());
  void app.whenReady().then(() => aim.start());
}
