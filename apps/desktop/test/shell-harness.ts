// What the shell's tests are built on (shell.test.ts, shell-tray.test.ts): a shell over fakes, with a server, a window, a settings file and a
// tray whose every step the test decides. It holds no test of its own, and nothing here loads Electron.
import { vi } from 'vitest';
import type { AutostartControl } from '../src/autostart.ts';
import type { MenuEntryControl } from '../src/menu-entry-linux.ts';
import { createKeepAwake } from '../src/keep-awake.ts';
import { desktopPaths } from '../src/paths.ts';
import type { DesktopPlatform } from '../src/paths.ts';
import { expectedProof } from '../src/proof.ts';
import type { LaunchWaitEvent } from '../src/relaunch.ts';
import type { ProofAnswer } from '../src/proof.ts';
import { DEFAULT_SETTINGS } from '../src/settings.ts';
import type { DesktopSettings } from '../src/settings.ts';
import type { PortHolders } from '../src/port-holder.ts';
import type { ServerStartError } from '../src/server.ts';
import type { StatusLine } from '../src/status-lines.ts';
import type { ServerDeps, ServerHandle } from '../src/server.ts';
import { createShell } from '../src/shell.ts';
import type { ShellDeps, ShellWindow, WindowHandlers } from '../src/shell.ts';
import type { SettingsAccess } from '../src/ipc.ts';
import type { TrayActions, TrayHandle, TrayView } from '../src/tray.ts';
import type { UpdateState } from '../src/updates.ts';

export const SECRET = 'cd'.repeat(32);
const WIN_PATHS = desktopPaths('win32', { LOCALAPPDATA: String.raw`C:\Users\José Müller\AppData\Local` }, { pictures: String.raw`C:\Users\José Müller\Pictures`, home: String.raw`C:\Users\José Müller` });
const WIN_AIM = String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\aim`;
const LINUX_PATHS = desktopPaths('linux', { HOME: '/home/José Müller' }, { pictures: '/home/José Müller/Bilder', home: '/home/José Müller' });
const LINUX_AIM = '/tmp/.mount_AIMa1b2c3/resources/aim';

/** Lets every promise that is ready run, and the ones they make. */
export const flush = async (): Promise<void> => {
  for (let round = 0; round < 5; round++) await new Promise<void>((resolve) => setImmediate(resolve));
};

/** A server whose start and end the test decides. `stop` records the asking and, like the real one, waits for the exit. */
export function fakeServer() {
  const ready = Promise.withResolvers<void>();
  const exited = Promise.withResolvers<number>();
  ready.promise.catch(() => undefined);
  const stop = vi.fn(() => exited.promise);
  /** What the shell wrote for the door: `lan on` and `lan off`, as the typed choice. */
  const lan = vi.fn<(command: 'on' | 'off') => void>();
  /** Quit now: what the shell asked of the supervisor beyond the stop. */
  const quitNow = vi.fn<() => void>();
  const handle: ServerHandle = { ready: ready.promise, stop, quitNow, exited: exited.promise, lan };
  return {
    handle,
    stop,
    quitNow,
    lan,
    up: () => ready.resolve(),
    // As the real one: a start that fails ends with the supervisor gone, except a timeout, which leaves it running.
    fail: (error: ServerStartError) => {
      ready.reject(error);
      if (error.reason !== 'timeout') exited.resolve(error.exitCode ?? -1);
    },
    exit: (code: number) => exited.resolve(code),
  };
}

export interface Options {
  /** The system the shell runs on (`ShellDeps.platform`): its folders and server folder have that system's shape. Default: `win32`. */
  platform?: DesktopPlatform;
  lock?: boolean;
  /** Whether the running AIM's ack for this launch is there when the refused launch looks (default: yes, as for a running AIM that was told). */
  ack?: boolean;
  /** Writing an ack (the running AIM's side) fails. */
  writeAckFails?: boolean;
  /** The box "AIM is still closing" fails to show (its promise rejects). */
  boxFails?: boolean;
  /** `ShellDeps.exit` throws. */
  exitThrows?: boolean;
  /** The shell is given smoke mode's way of saying what a refused launch did (`ShellDeps.launchWait`): the lines it was told are in `waits`. */
  launchWait?: boolean;
  /** The shell is given smoke mode's way of saying that the lock was refused (default: none, as without smoke mode); 'throws' makes it fail. */
  lockRefused?: true | 'throws';
  saved?: DesktopSettings;
  busy?: number[];
  log?: string[];
  writeFails?: boolean;
  /** The settings file cannot be read: what `readSettings` throws. */
  readFails?: Error;
  settingsGate?: Promise<void>;
  /** What answers on the web's port: the web that holds the secret (default), a program that does not, or none. */
  proof?: 'genuine' | 'impostor' | 'silent';
  createWindowThrows?: boolean;
  prepareFails?: boolean;
  showErrorThrows?: boolean;
  quitThrows?: boolean;
  logRejects?: boolean;
  /** The shell is given a tray (default: none, as a shell whose system gave none). */
  tray?: boolean;
  /** Making the tray throws. */
  trayThrows?: boolean;
  /** `Shell.openPath` answers this (an error text); empty when it worked. */
  openPathResult?: string;
  hideThrows?: boolean;
  /** The launch was the sign-in entry's (`--hidden`): the window is made and not shown. */
  startHidden?: boolean;
  /** The shell is given this control instead of the fake one (the real control over a fake registry: `autostart` is then ignored). */
  autostartControl?: AutostartControl;
  /**
   * The shell is given the start entry's control (default: none). `entry` is what the system holds at the start (true, false, or null for "nothing
   * was read": an unpackaged run); `syncFails` and `applyFails` make that call reject.
   */
  autostart?: { entry?: boolean | null; syncFails?: Error; readFails?: Error; applyFails?: Error; applyGate?: Promise<void>; applyKeepsOnFail?: boolean };
  /** The shell is given this applications-menu entry control (Linux; default: none, as on Windows and for a run that is not an AppImage). */
  menuEntry?: MenuEntryControl;
  /** The user can see the page (the window is shown, in front and focused) from the start. Default: no. */
  front?: boolean;
  /** The shell's own environment (`ShellDeps.env`). Default: `{ PATH: 'x' }`. */
  env?: NodeJS.ProcessEnv;
  /** The computer's name. Default: `anna-pc`. */
  hostName?: string;
  /** The shell is given the port holders' reader; default: none. */
  portHolders?: PortHolders;
  /** The shell is given the lock's token (`ShellDeps.lockToken`); default: none. */
  lockToken?: () => Promise<string | undefined>;
  /** The window refuses to begin again (it was secured): what `canRearm` answers. Default: it agrees. */
  rearmRefused?: boolean;
  /**
   * The shell is given the updater's three calls (`ShellDeps.installUpdate`, `onRunning`, `onEnded`; default: none, as for a run that never updates).
   * `installs` is what the install answers: true (the updater takes over the quit), false (nothing was installed), or `throws`. `later` answers with a promise that the test settles
   * with `settleInstall` (an AppImage still being put in place): `later`, `later-false` and `later-rejects` say how it ends.
   */
  update?: { installs: boolean | 'throws' | 'later' | 'later-false' | 'later-rejects' };
  /**
   * The shell is given an updater to show (`ShellDeps.updates`; default: none, as for a shell that never updates): `state` is where it stands at the start (default `idle`).
   * `check` and `act` are never settled until the test says: a download and a stop do not end where they were asked.
   */
  updates?: { state?: UpdateState; checkThrows?: boolean };
}

/** Smoke mode's way of saying that the lock was refused, as `ShellDeps.lockRefused`: none unless the test asks for it (then it records `lock refused` in `events`, and fails when told to). */
function lockRefusedDep(option: Options['lockRefused'], events: string[]): Pick<ShellDeps, 'lockRefused'> {
  if (option === undefined) return {};
  return {
    lockRefused: vi.fn(() => {
      events.push('lock refused');
      if (option === 'throws') throw new Error('no descriptor');
    }),
  };
}

export function harness(options: Options = {}) {
  const server = fakeServer();
  const events: string[] = [];
  const showError = vi.fn((message: string) => {
    events.push(`error:${message}`);
    if (options.showErrorThrows === true) throw new Error('no message box');
  });
  /** Whether the user can see the page now. */
  let front = options.front === true;
  /** The clock that cannot go backwards (`performance.now()`), which the notices' rate, the card's gap and the switch's bounds are measured on: it moves only when the test moves it. */
  let monotonicNow = 5_000;
  /** The quit question, as the window's dialog: each one waits until the test answers it. */
  const questions: Array<PromiseWithResolvers<boolean>> = [];
  /** The question for other devices, as the window's dialog: each one waits until the test answers it. */
  const deviceQuestions: Array<PromiseWithResolvers<boolean>> = [];
  /** The pauses the shell asked its clock for, and the means to end one. */
  const sleeps: Array<{ ms: number; end: () => void }> = [];
  /** What the lock answers when the shell asks (a refused launch asks again), and whether the running AIM's ack for this launch is there. */
  let lockNow = options.lock ?? true;
  let ackNow = options.ack ?? true;
  /** The boxes "AIM is still closing" that are open, and the means to click Cancel on one. */
  const boxes: Array<() => void> = [];
  /** What smoke mode was told of a refused launch. */
  const waits: LaunchWaitEvent[] = [];
  const window = {
    showStatus: vi.fn((heading: string) => events.push(`status:${heading}`)),
    showFailure: vi.fn<ShellWindow['showFailure']>(() => events.push('failure')),
    prepare: vi.fn(() => {
      events.push('prepare');
      return options.prepareFails === true ? Promise.reject(new Error('could not clear the storage')) : Promise.resolve();
    }),
    secure: vi.fn(() => events.push('secure')),
    loadApp: vi.fn<ShellWindow['loadApp']>(() => events.push('loadApp')),
    reveal: vi.fn(() => events.push('reveal')),
    hide: vi.fn(() => {
      events.push('hide');
      if (options.hideThrows === true) throw new Error('the window is gone');
    }),
    inFront: vi.fn(() => front),
    askToQuit: vi.fn(() => {
      events.push('ask');
      const question = Promise.withResolvers<boolean>();
      questions.push(question);
      return question.promise;
    }),
    askOtherDevices: vi.fn(() => {
      events.push('askDevices');
      const question = Promise.withResolvers<boolean>();
      deviceQuestions.push(question);
      return question.promise;
    }),
    settingsChanged: vi.fn<ShellWindow['settingsChanged']>(),
    updateChanged: vi.fn<ShellWindow['updateChanged']>(),
    showStopping: vi.fn<ShellWindow['showStopping']>(),
    distrust: vi.fn(() => events.push('distrust')),
    canRearm: vi.fn(() => options.rearmRefused !== true),
    rearm: vi.fn(() => {
      events.push('rearm');
      return true;
    }),
  } satisfies ShellWindow;
  let handlers: WindowHandlers | undefined;
  let pageSettings: SettingsAccess | undefined;
  /** Every supervisor the shell started, in order: the first is `server`, a start again gets a new one. */
  const servers = [server];
  const startServer = vi.fn<(deps: ServerDeps) => ServerHandle>(() => {
    events.push('startServer');
    if (startServer.mock.calls.length <= 1) return server.handle;
    const next = fakeServer();
    servers.push(next);
    return next.handle;
  });
  /** The settings file: what `writeSettings` last wrote is what `readSettings` next reads. */
  let store: DesktopSettings = options.saved ?? { ...DEFAULT_SETTINGS };
  let readError: Error | undefined = options.readFails;
  let writeFails = options.writeFails === true;
  /** Writes held back until the test lets one go: a change that is mid-write while another is asked. */
  const heldWrites: Array<PromiseWithResolvers<void>> = [];
  let holdWrites = false;
  const writeSettings = vi.fn<(settings: DesktopSettings) => Promise<void>>(async (settings) => {
    if (holdWrites) {
      const gate = Promise.withResolvers<void>();
      heldWrites.push(gate);
      await gate.promise;
    }
    if (writeFails) throw new Error('disk full');
    store = { ...settings };
  });
  const readSettings = vi.fn(async () => {
    await options.settingsGate;
    if (readError !== undefined) throw readError;
    return { ...store };
  });
  const trayHandle = {
    refresh: vi.fn(() => events.push('trayRefresh')),
    balloon: vi.fn(),
    remove: vi.fn(() => events.push('trayRemove')),
  } satisfies TrayHandle;
  let control: { view: () => TrayView; actions: TrayActions } | undefined;
  const createTray = vi.fn((given: { view: () => TrayView; actions: TrayActions }) => {
    if (options.trayThrows === true) throw new Error('the system gives no tray');
    events.push('createTray');
    control = given;
    return trayHandle;
  });
  /** The system's start entry: `apply` changes what `sync` reads, as the real one does. */
  const entry = { is: options.autostart?.entry ?? null, syncFails: options.autostart?.syncFails, readFails: options.autostart?.readFails, applyFails: options.autostart?.applyFails };
  const autostart = {
    sync: vi.fn(() => {
      events.push('autostart:sync');
      if (entry.syncFails !== undefined) return Promise.reject(entry.syncFails);
      return Promise.resolve(entry.is ?? undefined);
    }),
    read: vi.fn(() => {
      events.push('autostart:read');
      if (entry.readFails !== undefined) return Promise.reject(entry.readFails);
      return Promise.resolve(entry.is ?? undefined);
    }),
    apply: vi.fn(async (on: boolean) => {
      events.push(`autostart:apply:${on}`);
      await options.autostart?.applyGate;
      if (entry.applyFails !== undefined) {
        // The system may refuse the call and still hold the entry as asked (what the read-back then says).
        if (options.autostart?.applyKeepsOnFail === true) entry.is = on;
        throw entry.applyFails;
      }
      entry.is = on;
    }),
  } satisfies AutostartControl;
  const log = vi.fn();
  const note = vi.fn<(line: string) => void>();
  const notify = vi.fn();
  const settingsSaved = vi.fn();
  /** The computer's power service, as `createKeepAwake` reaches it: each request it takes gets the next id, and `awakeHeld` is what is held now. */
  const awakeHeld = new Set<number>();
  let awakeNext = 0;
  const awakeStart = vi.fn(() => {
    awakeNext += 1;
    awakeHeld.add(awakeNext);
    return awakeNext;
  });
  const awakeStop = vi.fn((id: number) => void awakeHeld.delete(id));
  const awakeBlocker = createKeepAwake({ start: awakeStart, stop: awakeStop, log: note });
  /** Every call to let go the shell made, and the shell's state at each (a state change asks, and the quit makes its own call after it). */
  const awakeRelease = vi.fn(() => awakeBlocker.release());
  const awakeReleasedIn: string[] = [];
  const windowOptions: Array<{ hidden: boolean }> = [];
  const installLater = Promise.withResolvers<boolean>();
  const installUpdate = vi.fn((restart: boolean): boolean | Promise<boolean> => {
    events.push(`install:${restart}`);
    const installs = options.update?.installs;
    if (installs === 'throws') throw new Error('spawn EACCES');
    if (typeof installs === 'string' && installs.startsWith('later')) return installLater.promise;
    return installs === true;
  });
  /** Ends the install that was answered with a promise, the way the option said. */
  const settleInstall = (): void => {
    const installs = options.update?.installs;
    if (installs === 'later-rejects') installLater.reject(new Error('the copy failed'));
    else installLater.resolve(installs === 'later');
  };
  const onRunning = vi.fn(() => void events.push('onRunning'));
  const onEnded = vi.fn(() => void events.push('onEnded'));
  /** The updater as the shell is given it: its state is what the test last pushed, and each listener is one the shell holds. */
  let updateState: UpdateState = options.updates?.state ?? { kind: 'idle' };
  const updateListeners = new Set<(state: UpdateState) => void>();
  const updates = {
    state: vi.fn(() => updateState),
    check: vi.fn((): Promise<void> => {
      events.push('updates:check');
      if (options.updates?.checkThrows === true) throw new Error('the updater is broken');
      return new Promise<void>(() => undefined);
    }),
    act: vi.fn((): Promise<void> => {
      events.push('updates:act');
      return new Promise<void>(() => undefined);
    }),
    onChange: vi.fn((listener: (state: UpdateState) => void) => {
      updateListeners.add(listener);
      return () => void updateListeners.delete(listener);
    }),
  };
  const openPath = vi.fn<ShellDeps['openPath']>(() => Promise.resolve(options.openPathResult ?? ''));
  const deps: ShellDeps = {
    platform: options.platform ?? 'win32',
    arch: 'x64',
    aimDir: options.platform === 'linux' ? LINUX_AIM : WIN_AIM,
    paths: options.platform === 'linux' ? LINUX_PATHS : WIN_PATHS,
    env: options.env ?? { PATH: 'x' },
    hostName: () => options.hostName ?? 'anna-pc',
    requestLock: vi.fn(() => lockNow),
    ...lockRefusedDep(options.lockRefused, events),
    ackFound: vi.fn(() => ackNow),
    removeAck: vi.fn(),
    touchFinishing: vi.fn(() => Promise.resolve()),
    clearFinishing: vi.fn(),
    writeAck: vi.fn((id: string) => {
      events.push(`ack:${id}`);
      return options.writeAckFails === true ? Promise.reject(new Error('the folder is read-only')) : Promise.resolve();
    }),
    stillClosingBox: vi.fn((signal: AbortSignal) => {
      events.push('box');
      if (options.boxFails === true) return Promise.reject(new Error('no message box'));
      return new Promise<void>((resolve) => {
        boxes.push(resolve);
        signal.addEventListener(
          'abort',
          () => {
            events.push('boxClosed');
            resolve();
          },
          { once: true },
        );
      });
    }),
    exit: vi.fn((code: number) => {
      events.push(`exit:${code}`);
      if (options.exitThrows === true) throw new Error('cannot exit');
    }),
    ...(options.launchWait === true ? { launchWait: vi.fn((event: LaunchWaitEvent) => void waits.push(event)) } : {}),
    quit: vi.fn(() => {
      events.push('quit');
      if (options.quitThrows === true) throw new Error('cannot quit');
    }),
    createWindow: vi.fn((given: WindowHandlers, settings: SettingsAccess, made: { hidden: boolean }) => {
      windowOptions.push(made);
      if (options.createWindowThrows === true) throw new Error('no display');
      handlers = given;
      pageSettings = settings;
      events.push('createWindow');
      return window;
    }),
    readSettings,
    writeSettings,
    isPortFree: vi.fn((port: number) => Promise.resolve(!(options.busy ?? []).includes(port))),
    newSecret: vi.fn(() => SECRET),
    readLog: vi.fn(() => (options.logRejects === true ? Promise.reject(new Error('the log is locked')) : Promise.resolve(options.log ?? ['the last line']))),
    showError,
    newNonce: vi.fn(() => 'ee'.repeat(32)),
    askProof: vi.fn((_port: number, nonce: string): Promise<ProofAnswer> => {
      events.push('askProof');
      if (options.proof === 'silent') return Promise.resolve({ answered: false });
      return Promise.resolve({ answered: true, proof: options.proof === 'impostor' ? 'f'.repeat(64) : expectedProof(SECRET, nonce) });
    }),
    startServer,
    spawn: vi.fn(),
    fetch: vi.fn(),
    clock: {
      // A pause the test ends when it wants to: each one is recorded, and rejects when the shell cancels it, as the real clock's does.
      sleep: vi.fn(
        (ms: number, signal?: AbortSignal) =>
          new Promise<void>((resolve, reject) => {
            sleeps.push({ ms, end: resolve });
            signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          }),
      ),
    },
    log,
    openPath,
    settingsSaved,
    monotonic: () => monotonicNow,
    note,
    keepAwake: {
      hold: () => awakeBlocker.hold(),
      release: () => {
        awakeReleasedIn.push(shell.state());
        awakeRelease();
      },
    },
    ...(options.portHolders === undefined ? {} : { portHolders: options.portHolders }),
    ...(options.lockToken === undefined ? {} : { lockToken: options.lockToken }),
    ...(options.startHidden === undefined ? {} : { startHidden: options.startHidden }),
    ...(options.autostart === undefined ? {} : { autostart }),
    ...(options.autostartControl === undefined ? {} : { autostart: options.autostartControl }),
    ...(options.menuEntry === undefined ? {} : { menuEntry: options.menuEntry }),
    ...(options.update === undefined ? {} : { installUpdate, onRunning, onEnded }),
    ...(options.updates === undefined ? {} : { updates }),
    ...(options.tray === true || options.trayThrows === true ? { createTray, notify } : {}),
  };
  const shell = createShell(deps);
  const required = <T>(value: T | undefined, what: string): T => {
    if (value === undefined) throw new Error(`no ${what} yet`);
    return value;
  };
  return {
    shell,
    deps,
    window,
    server,
    servers,
    note,
    showError,
    events,
    startServer,
    writeSettings,
    readSettings,
    log,
    notify,
    openPath,
    settingsSaved,
    /** The keep-awake requests the shell made of the system: how many are held now, and the calls. */
    awake: { held: () => awakeHeld.size, start: awakeStart, stop: awakeStop, release: awakeRelease, releasedIn: awakeReleasedIn },
    /** The updater's calls, when the shell was given them (`Options.update`). */
    installUpdate,
    settleInstall,
    onRunning,
    onEnded,
    autostart,
    /** The updater the shell was given (`Options.updates`), and the means to change its state as the updater does: every listener the shell holds hears it. */
    updates,
    pushUpdate: (state: UpdateState) => {
      updateState = state;
      for (const listener of updateListeners) listener(state);
    },
    updateListeners: () => updateListeners.size,
    /** What the system's start entry holds now, and the means to change it behind the shell's back. */
    entry,
    /** Whether the user can see the page: the window's answer, and the clock the notices' rate limit reads. */
    setFront: (value: boolean) => {
      front = value;
    },
    /** Moves the clock that cannot go backwards. */
    advanceMonotonic: (ms: number) => {
      monotonicNow += ms;
    },
    /** What the shell told `createWindow` for each window it made. */
    windowOptions,
    createTray,
    trayHandle,
    /** What the menu shows now, and what its items do. */
    trayView: () => required(control, 'tray').view(),
    trayActions: () => required(control, 'tray').actions,
    /** The settings file as the window's page reads and writes it. */
    pageSettings: () => required(pageSettings, 'window'),
    /** The file as it is now, and the means to break it. */
    file: () => ({ ...store }),
    breakReads: (error: Error | undefined) => {
      readError = error;
    },
    breakWrites: (broken: boolean) => {
      writeFails = broken;
    },
    /** Holds every write back until `releaseWrite()` lets the oldest one go. */
    holdWrites: (held: boolean) => {
      holdWrites = held;
    },
    heldWrites: () => heldWrites.length,
    releaseWrite: () => required(heldWrites.shift(), 'held write').resolve(),
    /** The question for other devices that is open, and its answer. */
    openDeviceQuestions: () => deviceQuestions.length,
    answerDevices: (allowed: boolean) => required(deviceQuestions.shift(), 'question for other devices').resolve(allowed),
    failDevices: (error: Error) => required(deviceQuestions.shift(), 'question for other devices').reject(error),
    /** The supervisor's status lines, as the shell hears them. */
    say: (status: StatusLine) => required(startServer.mock.calls[0]?.[0].onStatus, 'status listener')(status),
    /** The status line of the `index`th supervisor (a start again is the second). */
    sayTo: (index: number, status: StatusLine) => required(startServer.mock.calls[index]?.[0].onStatus, 'status listener')(status),
    /** The pauses the shell asked its clock for. */
    sleeps,
    /** The clock moves `ms` and the oldest pause ends: one look of a wait. */
    tick: async (ms: number) => {
      monotonicNow += ms;
      required(sleeps.shift(), 'pause').end();
      await flush();
    },
    /** What the lock answers from now on, and whether the ack is there from now on. */
    setLock: (taken: boolean) => {
      lockNow = taken;
    },
    setAck: (there: boolean) => {
      ackNow = there;
    },
    /** The user clicks Cancel on the box that is open. */
    clickCancel: () => required(boxes.shift(), 'box')(),
    /** What smoke mode was told of a refused launch, in order. */
    waits,
    /** The server's `lan` sends. */
    lan: server.lan,
    /** The quit question that is open, and its answer. */
    openQuestions: () => questions.length,
    answer: (confirmed: boolean) => required(questions.shift(), 'question').resolve(confirmed),
    failQuestion: (error: Error) => required(questions.shift(), 'question').reject(error),
    handlers: () => required(handlers, 'window'),
    quits: () => events.filter((event) => event === 'quit').length,
    serverDeps: () => startServer.mock.calls[0]?.[0] as ServerDeps,
  };
}

/** A shell that has started and whose server is up. */
export async function running(options: Options = {}) {
  const h = harness(options);
  const started = h.shell.start();
  await flush();
  h.server.up();
  await started;
  await flush();
  return h;
}
