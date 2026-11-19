import { describe, expect, it, vi } from 'vitest';
import { desktopPaths } from './paths.ts';
import type { DesktopPlatform } from './paths.ts';
import { PROOF_PREFIX, expectedProof } from './proof.ts';
import type { ProofAnswer } from './proof.ts';
import { DEFAULT_SETTINGS, SettingsReadError } from './settings.ts';
import type { DesktopSettings } from './settings.ts';
import { ServerStartError } from './server.ts';
import type { ServerDeps, ServerHandle } from './server.ts';
import { createShell } from './shell.ts';
import type { ShellDeps, ShellWindow, WindowHandlers } from './shell.ts';
import { CLEAR_FAILED_TEXT, PROOF_FAILED_TEXT, SETTINGS_UNREADABLE_TEXT, PROOF_NO_ANSWER_TEXT, STARTING_HEADING, STOPPING_HEADING, failureText } from './texts.ts';

const SECRET = 'cd'.repeat(32);
const WIN_PATHS = desktopPaths('win32', { LOCALAPPDATA: String.raw`C:\Users\José Müller\AppData\Local` }, { pictures: String.raw`C:\Users\José Müller\Pictures`, home: String.raw`C:\Users\José Müller` });
const LINUX_PATHS = desktopPaths('linux', { HOME: '/home/anna' }, { pictures: '/home/anna/Pictures', home: '/home/anna' });

/** Lets every promise that is ready run, and the ones they make. */
const flush = async (): Promise<void> => {
  for (let round = 0; round < 5; round++) await new Promise<void>((resolve) => setImmediate(resolve));
};

/** A server whose start and end the test decides. `stop` records the asking and, like the real one, waits for the exit. */
function fakeServer() {
  const ready = Promise.withResolvers<void>();
  const exited = Promise.withResolvers<number>();
  ready.promise.catch(() => undefined);
  const stop = vi.fn(() => exited.promise);
  const handle: ServerHandle = { ready: ready.promise, stop, exited: exited.promise };
  return {
    handle,
    stop,
    up: () => ready.resolve(),
    // As the real one: a start that fails ends with the supervisor gone, except a timeout, which leaves it running.
    fail: (error: ServerStartError) => {
      ready.reject(error);
      if (error.reason !== 'timeout') exited.resolve(error.exitCode ?? -1);
    },
    exit: (code: number) => exited.resolve(code),
  };
}

interface Options {
  lock?: boolean;
  platform?: DesktopPlatform;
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
}

function harness(options: Options = {}) {
  const platform = options.platform ?? 'win32';
  const server = fakeServer();
  const events: string[] = [];
  const showError = vi.fn((message: string) => {
    events.push(`error:${message}`);
    if (options.showErrorThrows === true) throw new Error('no message box');
  });
  const window: ShellWindow = {
    showStatus: vi.fn((heading: string) => events.push(`status:${heading}`)),
    showFailure: vi.fn(() => events.push('failure')),
    prepare: vi.fn(async () => {
      events.push('prepare');
      if (options.prepareFails === true) throw new Error('could not clear the storage');
    }),
    secure: vi.fn(() => events.push('secure')),
    loadApp: vi.fn(() => events.push('loadApp')),
    reveal: vi.fn(() => events.push('reveal')),
  };
  let handlers: WindowHandlers | undefined;
  const startServer = vi.fn<(deps: ServerDeps) => ServerHandle>(() => {
    events.push('startServer');
    return server.handle;
  });
  const writeSettings = vi.fn<(settings: DesktopSettings) => Promise<void>>(async () => {
    if (options.writeFails === true) throw new Error('disk full');
  });
  const readSettings = vi.fn(async () => {
    await options.settingsGate;
    if (options.readFails !== undefined) throw options.readFails;
    return options.saved ?? { ...DEFAULT_SETTINGS };
  });
  const deps: ShellDeps = {
    platform,
    arch: 'x64',
    aimDir: platform === 'win32' ? String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\aim` : '/opt/AIM/resources/aim',
    paths: platform === 'win32' ? WIN_PATHS : LINUX_PATHS,
    env: { PATH: 'x' },
    requestLock: vi.fn(() => options.lock ?? true),
    quit: vi.fn(() => {
      events.push('quit');
      if (options.quitThrows === true) throw new Error('cannot quit');
    }),
    createWindow: vi.fn((given: WindowHandlers) => {
      if (options.createWindowThrows === true) throw new Error('no display');
      handlers = given;
      events.push('createWindow');
      return window;
    }),
    readSettings,
    writeSettings,
    isPortFree: vi.fn(async (port: number) => !(options.busy ?? []).includes(port)),
    newSecret: vi.fn(() => SECRET),
    readLog: vi.fn(async () => {
      if (options.logRejects === true) throw new Error('the log is locked');
      return options.log ?? ['the last line'];
    }),
    showError,
    newNonce: vi.fn(() => 'ee'.repeat(32)),
    askProof: vi.fn(async (_port: number, nonce: string): Promise<ProofAnswer> => {
      events.push('askProof');
      if (options.proof === 'silent') return { answered: false };
      return { answered: true, proof: options.proof === 'impostor' ? 'f'.repeat(64) : expectedProof(SECRET, nonce) };
    }),
    startServer,
    spawn: vi.fn(),
    fetch: vi.fn(),
    clock: { sleep: vi.fn() },
  };
  const shell = createShell(deps);
  return {
    shell,
    deps,
    window,
    server,
    showError,
    events,
    startServer,
    writeSettings,
    readSettings,
    handlers: () => {
      if (handlers === undefined) throw new Error('no window yet');
      return handlers;
    },
    quits: () => events.filter((event) => event === 'quit').length,
    serverDeps: () => startServer.mock.calls[0]?.[0] as ServerDeps,
  };
}

/** A shell that has started and whose server is up. */
async function running(options: Options = {}) {
  const h = harness(options);
  const started = h.shell.start();
  await flush();
  h.server.up();
  await started;
  await flush();
  return h;
}

describe('a second launch (review focus 3)', () => {
  it('starts no server, creates no window, reads and writes no file, and exits', async () => {
    const h = harness({ lock: false });
    await h.shell.start();
    expect(h.startServer).not.toHaveBeenCalled();
    expect(h.deps.createWindow).not.toHaveBeenCalled();
    expect(h.readSettings).not.toHaveBeenCalled();
    expect(h.writeSettings).not.toHaveBeenCalled();
    expect(h.deps.newSecret).not.toHaveBeenCalled();
    expect(h.deps.readLog).not.toHaveBeenCalled();
    expect(h.quits()).toBe(1);
    expect(h.shell.state()).toBe('ended');
    expect(h.shell.mayQuit()).toBe(true);
  });

  it('shows the first one\'s window when it is told of the second', async () => {
    const h = await running();
    h.shell.secondInstance();
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
  });

  it('shows it even while the first is starting or stopping, and is nothing before it has a window', async () => {
    const early = harness();
    early.shell.secondInstance();
    const h = harness();
    void h.shell.start();
    await flush();
    h.shell.secondInstance();
    h.shell.requestStop();
    h.shell.secondInstance();
    expect(h.window.reveal).toHaveBeenCalledTimes(2);
  });
});

describe('the start', () => {
  it('goes in order: the window with the starting page, the server, the server\'s proof, the secret on the window, and only then the app', async () => {
    const h = harness();
    const started = h.shell.start();
    await flush();
    expect(h.shell.state()).toBe('starting');
    h.server.up();
    await started;
    await flush();
    expect(h.events).toEqual(['createWindow', `status:${STARTING_HEADING}`, 'startServer', 'askProof', 'prepare', 'secure', 'loadApp']);
    expect(h.shell.state()).toBe('running');
    expect(h.window.loadApp).toHaveBeenCalledWith('http://127.0.0.1:8000');
    expect(h.window.secure).toHaveBeenCalledWith('http://127.0.0.1:8000', SECRET);
  });

  it.each([
    ['win32', String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\aim`],
    ['linux', '/opt/AIM/resources/aim'],
  ] as const)('%s: the server gets the shell\'s folders, ports and secret in its environment', async (platform, aimDir) => {
    const h = harness({ platform });
    void h.shell.start();
    await flush();
    const given = h.serverDeps();
    expect(given.platform).toBe(platform);
    expect(given.aimDir).toBe(aimDir);
    expect(given.webPort).toBe(8000);
    expect(given.env).toMatchObject({
      AIM_DESKTOP: '1',
      AIM_PARENT_LINK: 'stdin',
      AIM_DESKTOP_SECRET: SECRET,
      PORT: '8000',
      HOSTNAME: '127.0.0.1',
      AIM_WORKER_URL: 'http://127.0.0.1:8001',
      AIM_CONFIG_DIR: h.deps.paths.configDir,
      AIM_LOG_FILE: h.deps.paths.logFile,
      PATH: 'x',
    });
    expect(given.env.AIM_BUNDLED_TOOLS_DIR).toContain(`${platform}-x64`);
  });

  it('gives the secret to the server and to the window and to nothing else (design 6.4)', async () => {
    const h = await running({ log: ['a log line'] });
    const everywhere = JSON.stringify([
      (h.window.showStatus as ReturnType<typeof vi.fn>).mock.calls,
      (h.window.showFailure as ReturnType<typeof vi.fn>).mock.calls,
      (h.window.loadApp as ReturnType<typeof vi.fn>).mock.calls,
      h.writeSettings.mock.calls,
      (h.deps.askProof as ReturnType<typeof vi.fn>).mock.calls,
    ]);
    expect(everywhere).not.toContain(SECRET);
    expect(JSON.stringify((h.window.secure as ReturnType<typeof vi.fn>).mock.calls)).toContain(SECRET);
    expect(h.deps.newSecret).toHaveBeenCalledTimes(1);
  });
});

describe('the ports (design 6.2)', () => {
  it('keeps the remembered pair when it is free, and writes no file', async () => {
    const h = await running({ saved: { ...DEFAULT_SETTINGS, webPort: 8100, workerPort: 8101 } });
    expect(h.window.loadApp).toHaveBeenCalledWith('http://127.0.0.1:8100');
    expect(h.writeSettings).not.toHaveBeenCalled();
  });

  it('takes the next free pair when the web\'s port is held, and saves it with the other settings kept', async () => {
    const saved = { ...DEFAULT_SETTINGS, network: true, openOnCard: false };
    const h = await running({ saved, busy: [8000] });
    expect(h.window.loadApp).toHaveBeenCalledWith('http://127.0.0.1:8002');
    expect(h.serverDeps().env).toMatchObject({ PORT: '8002', AIM_WORKER_URL: 'http://127.0.0.1:8003' });
    expect(h.writeSettings).toHaveBeenCalledTimes(1);
    expect(h.writeSettings).toHaveBeenCalledWith({ ...saved, webPort: 8002, workerPort: 8003 });
  });

  it('takes the next pair when only the worker\'s port is held', async () => {
    const h = await running({ busy: [8001] });
    expect(h.window.loadApp).toHaveBeenCalledWith('http://127.0.0.1:8002');
  });

  it('starts all the same when the new pair cannot be saved', async () => {
    const h = await running({ busy: [8000], writeFails: true });
    expect(h.shell.state()).toBe('running');
    expect(h.window.loadApp).toHaveBeenCalledWith('http://127.0.0.1:8002');
  });

  it('shows the failed page, starts no server and lets the window close when no pair is free', async () => {
    const busy = Array.from({ length: 120 }, (_, index) => 8000 + index);
    const h = harness({ busy });
    await h.shell.start();
    await flush();
    expect(h.startServer).not.toHaveBeenCalled();
    expect(h.shell.state()).toBe('failed');
    expect(h.window.showFailure).toHaveBeenCalledTimes(1);
    const shown = (h.window.showFailure as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as { reason: string };
    expect(shown.reason).toContain('No free pair of ports');
    expect(h.handlers().mayClose()).toBe(true);
  });
});

describe('a start that does not come up (design 6.2)', () => {
  it('already running (exit code 3): the failed page says so and carries the last lines of the log; no stop is asked of a server that is gone', async () => {
    const h = harness({ log: ['one', 'two', 'three'] });
    void h.shell.start();
    await flush();
    const error = new ServerStartError('already-running', 'AIM is already running on this config folder', 3);
    h.server.exit(3);
    h.server.fail(error);
    await flush();
    expect(h.shell.state()).toBe('failed');
    expect(h.window.showFailure).toHaveBeenCalledWith({ heading: 'AIM could not start', reason: failureText(error), log: ['one', 'two', 'three'] });
    expect(failureText(error)).toContain('already running on this config folder');
    expect(h.server.stop).not.toHaveBeenCalled();
    expect(h.window.loadApp).not.toHaveBeenCalled();
  });

  it('another exit before it was ready: the code and the log are shown', async () => {
    const h = harness({ log: ['boom'] });
    void h.shell.start();
    await flush();
    h.server.exit(1);
    h.server.fail(new ServerStartError('exited', 'x', 1));
    await flush();
    expect(h.window.showFailure).toHaveBeenCalledWith({ heading: 'AIM could not start', reason: 'AIM stopped while it was starting (exit code 1).', log: ['boom'] });
  });

  it('a program that could not be started: the reason is shown', async () => {
    const h = harness({ log: [] });
    void h.shell.start();
    await flush();
    h.server.exit(-1);
    h.server.fail(new ServerStartError('spawn-failed', 'AIM could not be started: spawn ENOENT', -1));
    await flush();
    expect(h.window.showFailure).toHaveBeenCalledWith({ heading: 'AIM could not start', reason: 'AIM could not be started: spawn ENOENT', log: [] });
  });

  it('a timeout: shows the failed page with the log AND stops the server, which nobody owns, and never exits while it lives', async () => {
    const h = harness({ log: ['still migrating'] });
    void h.shell.start();
    await flush();
    h.server.fail(new ServerStartError('timeout', 'x'));
    await flush();
    expect(h.shell.state()).toBe('failed');
    expect(h.window.showFailure).toHaveBeenCalledWith({ heading: 'AIM could not start', reason: expect.stringContaining('being stopped'), log: ['still migrating'] });
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    // The server still lives: a close is held back and says so, and the app is not allowed to quit.
    expect(h.handlers().mayClose()).toBe(false);
    expect(h.window.showStatus).toHaveBeenLastCalledWith(STOPPING_HEADING, expect.any(String));
    expect(h.shell.mayQuit()).toBe(false);
    expect(h.quits()).toBe(0);
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(1);
    expect(h.shell.mayQuit()).toBe(true);
  });

  it('a timeout the user does not close over: the failed page stays once the server has stopped, and the window may then close', async () => {
    const h = harness();
    void h.shell.start();
    await flush();
    h.server.fail(new ServerStartError('timeout', 'x'));
    await flush();
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(0);
    expect(h.shell.state()).toBe('failed');
    expect(h.handlers().mayClose()).toBe(true);
    h.shell.windowsClosed();
    expect(h.quits()).toBe(1);
  });

  it('stops a server that is running when the start fails some other way (the window could not be made ready for it)', async () => {
    const h = harness({ log: ['x'] });
    (h.window.secure as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('the handler is already registered');
    });
    const started = h.shell.start();
    await flush();
    h.server.up();
    await started;
    await flush();
    expect(h.shell.state()).toBe('failed');
    expect(h.window.showFailure).toHaveBeenCalledWith({ heading: 'AIM could not start', reason: 'AIM could not start: the handler is already registered', log: ['x'] });
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    expect(h.shell.mayQuit()).toBe(false);
  });

  it('shows the failed page and still gives the reason when the log cannot be read', async () => {
    const h = harness({ log: [] });
    void h.shell.start();
    await flush();
    h.server.fail(new ServerStartError('exited', 'x', 2));
    await flush();
    expect((h.window.showFailure as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toMatchObject({ log: [] });
  });
});

describe('the server dying while AIM runs', () => {
  it('moves to failed with the log, and the window may then close', async () => {
    const h = await running({ log: ['last words'] });
    h.server.exit(137);
    await flush();
    expect(h.shell.state()).toBe('failed');
    expect(h.window.showFailure).toHaveBeenCalledWith({ heading: 'AIM has stopped', reason: 'AIM stopped unexpectedly (exit code 137).', log: ['last words'] });
    expect(h.server.stop).not.toHaveBeenCalled();
    expect(h.quits()).toBe(0);
    expect(h.handlers().mayClose()).toBe(true);
  });

  it('does not show a failure for a stop the user asked for', async () => {
    const h = await running();
    h.shell.requestStop();
    h.server.exit(0);
    await flush();
    expect(h.window.showFailure).not.toHaveBeenCalled();
  });
});

describe('closing the window stops AIM, visibly (design 6.2)', () => {
  it('keeps the window and says it is stopping; the app quits when the supervisor has exited, not before', async () => {
    const h = await running();
    expect(h.handlers().mayClose()).toBe(false);
    expect(h.shell.state()).toBe('stopping');
    expect(h.window.showStatus).toHaveBeenLastCalledWith(STOPPING_HEADING, expect.stringContaining('half a minute'));
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    await flush();
    expect(h.quits()).toBe(0);
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(1);
    expect(h.shell.state()).toBe('ended');
  });

  it('a second close while stopping does nothing harmful: still held, no second stop, no second page, no quit', async () => {
    const h = await running();
    h.handlers().mayClose();
    const statusCalls = (h.window.showStatus as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(h.handlers().mayClose()).toBe(false);
    expect(h.handlers().mayClose()).toBe(false);
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    expect((h.window.showStatus as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(statusCalls);
    expect(h.quits()).toBe(0);
  });

  it('a close during the start stops the server that is starting and the failed page never shows', async () => {
    const h = harness();
    void h.shell.start();
    await flush();
    expect(h.handlers().mayClose()).toBe(false);
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    h.server.fail(new ServerStartError('stopped', 'x'));
    h.server.exit(0);
    await flush();
    expect(h.window.showFailure).not.toHaveBeenCalled();
    expect(h.window.loadApp).not.toHaveBeenCalled();
    expect(h.quits()).toBe(1);
  });

  it('a stop before the server exists (the settings are still being read) starts no server and quits', async () => {
    const gate = Promise.withResolvers<void>();
    const h = harness({ settingsGate: gate.promise });
    const started = h.shell.start();
    await flush();
    expect(h.handlers().mayClose()).toBe(false);
    expect(h.quits()).toBe(0);
    gate.resolve();
    await started;
    await flush();
    expect(h.startServer).not.toHaveBeenCalled();
    expect(h.quits()).toBe(1);
    expect(h.window.showFailure).not.toHaveBeenCalled();
  });

  it('a stop while the ports are being chosen does the same, and saves nothing', async () => {
    const h = harness({ busy: [8000] });
    const started = h.shell.start();
    h.shell.requestStop();
    await started;
    await flush();
    expect(h.startServer).not.toHaveBeenCalled();
    expect(h.writeSettings).not.toHaveBeenCalled();
    expect(h.quits()).toBe(1);
  });

  it('a stop asked for twice during the start asks the server once', async () => {
    const h = harness();
    void h.shell.start();
    await flush();
    h.shell.requestStop();
    h.shell.requestStop();
    expect(h.server.stop).toHaveBeenCalledTimes(1);
  });

  it('a shut-down asked while a server lives is held back, the orderly stop is asked at once, and the app quits when the supervisor has exited (design 6.2)', async () => {
    const h = await running();
    expect(h.handlers().holdSessionEnd(['shutdown'])).toBe(true);
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    expect(h.shell.state()).toBe('stopping');
    expect(h.shell.mayQuit()).toBe(false);
    expect(h.handlers().holdSessionEnd(['logoff'])).toBe(true);
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    expect(h.quits()).toBe(0);
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(1);
  });

  it('a critical end of the session is not held back, but the stop is asked all the same', async () => {
    const h = await running();
    expect(h.handlers().holdSessionEnd(['critical'])).toBe(false);
    expect(h.handlers().holdSessionEnd(['shutdown', 'critical'])).toBe(false);
    expect(h.server.stop).toHaveBeenCalledTimes(1);
  });

  it('nothing is held back when no server lives (the failed page of a dead server, a second launch)', async () => {
    const dead = await running();
    dead.server.exit(1);
    await flush();
    expect(dead.shell.state()).toBe('failed');
    expect(dead.handlers().holdSessionEnd(['shutdown'])).toBe(false);
    expect(dead.server.stop).not.toHaveBeenCalled();
    const second = harness({ lock: false });
    await second.shell.start();
    expect(second.shell.state()).toBe('ended');
  });

  it('the final session end sends the stop when it was not sent, and does not send it twice', async () => {
    const direct = await running();
    direct.handlers().sessionEnded();
    expect(direct.server.stop).toHaveBeenCalledTimes(1);
    const held = await running();
    held.handlers().holdSessionEnd(['shutdown']);
    held.handlers().sessionEnded();
    expect(held.server.stop).toHaveBeenCalledTimes(1);
    held.server.exit(0);
    await flush();
    expect(held.quits()).toBe(1);
  });

  it('Quit from anywhere (app.quit, before-quit) is held until the supervisor has exited, and asks it to stop', async () => {
    const h = await running();
    expect(h.shell.mayQuit()).toBe(false);
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    expect(h.shell.state()).toBe('stopping');
    h.server.exit(0);
    await flush();
    expect(h.shell.mayQuit()).toBe(true);
  });

  it('asks for nothing but the stop: the shell has no other way to end the server (never by force)', async () => {
    const h = await running();
    h.shell.requestStop();
    expect(Object.keys(h.serverDeps()).sort()).toEqual(['aimDir', 'clock', 'env', 'fetch', 'platform', 'spawn', 'webPort']);
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    expect(Object.keys(h.deps).filter((name) => /kill|terminate|force/i.test(name))).toEqual([]);
  });

  it('after the end, a stop or a close does not quit again', async () => {
    const h = await running();
    h.shell.requestStop();
    h.server.exit(0);
    await flush();
    h.shell.requestStop();
    h.shell.windowsClosed();
    expect(h.handlers().mayClose()).toBe(true);
    expect(h.quits()).toBe(1);
  });
});

describe('the server must prove it holds the secret before the window trusts it (design 6.4)', () => {
  const nonce = 'ee'.repeat(32);

  it('asks the web on the chosen port with a fresh nonce after it is ready, and loads the app only when the proof is right', async () => {
    const h = await running({ busy: [8000] });
    expect(h.deps.newNonce).toHaveBeenCalledTimes(1);
    expect(h.deps.askProof).toHaveBeenCalledWith(8002, nonce);
    expect(h.shell.state()).toBe('running');
    expect(h.window.loadApp).toHaveBeenCalledWith('http://127.0.0.1:8002');
  });

  const failedStart = async (options: Options) => {
    const h = harness({ log: ['web: EADDRINUSE'], ...options });
    const started = h.shell.start();
    await flush();
    h.server.up();
    await started;
    await flush();
    return h;
  };

  it('a program that answers the health route but gives the wrong proof gets no request with the header and no page in the window: the failed page, the server stopped, and no second try', async () => {
    const h = await failedStart({ proof: 'impostor' });
    expect(h.window.secure).not.toHaveBeenCalled();
    expect(h.window.prepare).not.toHaveBeenCalled();
    expect(h.window.loadApp).not.toHaveBeenCalled();
    expect(h.events).not.toContain('secure');
    expect(h.deps.askProof).toHaveBeenCalledTimes(1);
    expect(h.shell.state()).toBe('failed');
    expect(h.window.showFailure).toHaveBeenCalledWith({ heading: 'AIM could not start', reason: PROOF_FAILED_TEXT, log: ['web: EADDRINUSE'] });
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    expect(h.shell.mayQuit()).toBe(false);
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(1);
  });

  it('a web that gives no proof at all is asked once more with a fresh nonce, then fails with a text of its own, not "another program"', async () => {
    const h = harness({ proof: 'silent', log: [] });
    (h.deps.newNonce as ReturnType<typeof vi.fn>).mockReturnValueOnce('11'.repeat(32)).mockReturnValueOnce('22'.repeat(32));
    const started = h.shell.start();
    await flush();
    h.server.up();
    await started;
    await flush();
    expect(h.deps.askProof).toHaveBeenCalledTimes(2);
    expect((h.deps.askProof as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[1])).toEqual(['11'.repeat(32), '22'.repeat(32)]);
    expect(h.window.secure).not.toHaveBeenCalled();
    expect(h.window.showFailure).toHaveBeenCalledWith({ heading: 'AIM could not start', reason: PROOF_NO_ANSWER_TEXT, log: [] });
    expect(PROOF_NO_ANSWER_TEXT).not.toBe(PROOF_FAILED_TEXT);
    expect(PROOF_NO_ANSWER_TEXT).not.toContain('Another program is answering');
    expect(h.server.stop).toHaveBeenCalledTimes(1);
  });

  it('a first answer that is missing and a second that is right starts normally (a cold first hit of the route)', async () => {
    const h = harness();
    const real = h.deps.askProof as ReturnType<typeof vi.fn>;
    real.mockImplementationOnce(async () => ({ answered: false }));
    (h.deps.newNonce as ReturnType<typeof vi.fn>).mockReturnValueOnce('11'.repeat(32)).mockReturnValueOnce('22'.repeat(32));
    const started = h.shell.start();
    await flush();
    h.server.up();
    await started;
    await flush();
    expect(real).toHaveBeenCalledTimes(2);
    expect(h.shell.state()).toBe('running');
    expect(h.window.loadApp).toHaveBeenCalledTimes(1);
  });

  it('a first answer that is missing and a second that is wrong fails as another program, with no third try', async () => {
    const h = harness();
    const real = h.deps.askProof as ReturnType<typeof vi.fn>;
    real.mockImplementationOnce(async () => ({ answered: false })).mockImplementationOnce(async () => ({ answered: true, proof: 'f'.repeat(64) }));
    const started = h.shell.start();
    await flush();
    h.server.up();
    await started;
    await flush();
    expect(real).toHaveBeenCalledTimes(2);
    expect(h.window.showFailure).toHaveBeenCalledWith(expect.objectContaining({ reason: PROOF_FAILED_TEXT }));
  });

  it.each([
    ['a proof of another start', 'aa'.repeat(32)],
    ['a proof made without the prefix', 'bb'.repeat(32)],
  ])('%s is no proof', async (_name, other) => {
    const h = harness();
    (h.deps.askProof as ReturnType<typeof vi.fn>).mockImplementation(async () => ({ answered: true, proof: expectedProof(SECRET, other) }));
    const started = h.shell.start();
    await flush();
    h.server.up();
    await started;
    expect(h.window.secure).not.toHaveBeenCalled();
    expect(PROOF_PREFIX).toBe('aim-desktop-proof-v1:');
  });

  it('a supervisor that died while the proof was awaited is shown as that, not as another program', async () => {
    for (const [code, reason] of [
      [7, 'AIM stopped while it was starting (exit code 7).'],
      [3, failureText(new ServerStartError('already-running', 'x', 3))],
    ] as const) {
      const h = harness({ proof: 'silent', log: ['dead'] });
      (h.deps.askProof as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        h.server.exit(code);
        await flush();
        return { answered: false };
      });
      const started = h.shell.start();
      await flush();
      h.server.up();
      await started;
      await flush();
      expect(h.window.showFailure, String(code)).toHaveBeenCalledWith({ heading: 'AIM could not start', reason, log: ['dead'] });
      expect(h.server.stop).not.toHaveBeenCalled();
      expect(h.window.secure).not.toHaveBeenCalled();
    }
  });

  it('clears what an earlier visit left in the window after the proof and BEFORE the secret is attached and the page loaded (design 6.4)', async () => {
    const h = await running();
    const order = h.events.filter((event) => ['askProof', 'prepare', 'secure', 'loadApp'].includes(event));
    expect(order).toEqual(['askProof', 'prepare', 'secure', 'loadApp']);
    expect(h.window.prepare).toHaveBeenCalledTimes(1);
  });

  it('a clearing that fails is a failed start: no header, no page, the failed page with its own text, the server stopped', async () => {
    const h = await failedStart({ prepareFails: true });
    expect(h.window.secure).not.toHaveBeenCalled();
    expect(h.window.loadApp).not.toHaveBeenCalled();
    expect(h.shell.state()).toBe('failed');
    expect(h.window.showFailure).toHaveBeenCalledWith({ heading: 'AIM could not start', reason: CLEAR_FAILED_TEXT, log: ['web: EADDRINUSE'] });
    expect(h.server.stop).toHaveBeenCalledTimes(1);
  });

  it('a stop asked while the clearing runs ends in the stop with nothing loaded', async () => {
    const h = harness();
    const gate = Promise.withResolvers<void>();
    (h.window.prepare as ReturnType<typeof vi.fn>).mockImplementation(() => gate.promise);
    const started = h.shell.start();
    await flush();
    h.server.up();
    await flush();
    h.shell.requestStop();
    gate.resolve();
    await started;
    h.server.exit(0);
    await flush();
    expect(h.window.secure).not.toHaveBeenCalled();
    expect(h.window.loadApp).not.toHaveBeenCalled();
    expect(h.quits()).toBe(1);
  });

  it('a stop asked while the proof is awaited ends in the stop, with no page loaded', async () => {
    const h = harness();
    const gate = Promise.withResolvers<ProofAnswer>();
    (h.deps.askProof as ReturnType<typeof vi.fn>).mockImplementation(() => gate.promise);
    const started = h.shell.start();
    await flush();
    h.server.up();
    await flush();
    h.shell.requestStop();
    gate.resolve({ answered: true, proof: expectedProof(SECRET, nonce) });
    await started;
    h.server.exit(0);
    await flush();
    expect(h.window.secure).not.toHaveBeenCalled();
    expect(h.window.loadApp).not.toHaveBeenCalled();
    expect(h.quits()).toBe(1);
  });
});

describe('no path ends with a process that has no window, holds the lock and cannot quit (design 6.2)', () => {
  it('a window that cannot be made: a message box says so, the app quits, and start() does not reject', async () => {
    const h = harness({ createWindowThrows: true });
    await expect(h.shell.start()).resolves.toBeUndefined();
    expect(h.showError).toHaveBeenCalledWith('AIM could not start: no display');
    expect(h.startServer).not.toHaveBeenCalled();
    expect(h.quits()).toBe(1);
    expect(h.shell.state()).toBe('ended');
    expect(h.shell.mayQuit()).toBe(true);
  });

  it('a starting page that cannot be shown still ends in the failed page', async () => {
    const h = harness();
    (h.window.showStatus as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      throw new Error('the window is gone');
    });
    await h.shell.start();
    expect(h.window.showFailure).toHaveBeenCalledWith(expect.objectContaining({ reason: 'AIM could not start: the window is gone' }));
    expect(h.startServer).not.toHaveBeenCalled();
    expect(h.handlers().mayClose()).toBe(true);
  });

  it('a failed page that cannot be shown either ends in the message box and the quit', async () => {
    const h = harness({ busy: Array.from({ length: 120 }, (_, index) => 8000 + index) });
    (h.window.showFailure as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('the window is gone');
    });
    await h.shell.start();
    expect(h.showError).toHaveBeenCalledWith(expect.stringContaining('No free pair of ports'));
    expect(h.quits()).toBe(1);
  });

  it('a message box that throws, or a quit that throws, leaves start() resolved (it never rejects)', async () => {
    const box = harness({ createWindowThrows: true, showErrorThrows: true });
    await expect(box.shell.start()).resolves.toBeUndefined();
    expect(box.quits()).toBe(1);
    expect(box.shell.state()).toBe('ended');
    const quit = harness({ createWindowThrows: true, quitThrows: true });
    await expect(quit.shell.start()).resolves.toBeUndefined();
    expect(quit.shell.state()).toBe('ended');
  });

  it('a log that cannot be read does not stop the failed page: it shows with no lines', async () => {
    const h = harness({ logRejects: true });
    void h.shell.start();
    await flush();
    h.server.fail(new ServerStartError('exited', 'x', 2));
    await flush();
    expect(h.window.showFailure).toHaveBeenCalledWith({ heading: 'AIM could not start', reason: 'AIM stopped while it was starting (exit code 2).', log: [] });
  });

  it('a log that cannot be read does not stop the page of a server that ended while it ran', async () => {
    const h = await running({ logRejects: true });
    h.server.exit(9);
    await flush();
    expect(h.window.showFailure).toHaveBeenCalledWith({ heading: 'AIM has stopped', reason: 'AIM stopped unexpectedly (exit code 9).', log: [] });
  });
});

describe('a stop before the start has begun (a signal in the first second)', () => {
  it('ends the app, and the start that comes after does nothing', async () => {
    const h = harness();
    h.shell.requestStop();
    expect(h.quits()).toBe(1);
    await h.shell.start();
    expect(h.deps.requestLock).not.toHaveBeenCalled();
    expect(h.deps.createWindow).not.toHaveBeenCalled();
    expect(h.quits()).toBe(1);
  });
});

describe('the origin', () => {
  it('is the one the URL parser makes of the loopback address and the port (port 80 is not written in it, as a hand-built string would)', async () => {
    const h = await running({ saved: { ...DEFAULT_SETTINGS, webPort: 80, workerPort: 81 } });
    expect(h.window.secure).toHaveBeenCalledWith('http://127.0.0.1', SECRET);
    expect(h.window.loadApp).toHaveBeenCalledWith('http://127.0.0.1');
    expect(h.deps.askProof).toHaveBeenCalledWith(80, expect.any(String));
  });
});

describe('a second launch with --quit (the installer: quit the running AIM)', () => {
  const QUIT = ['C:\\AIM\\AIM.exe', '--quit'];

  it('quits the orderly way a running instance: the stopping page, the stop once, the quit when the supervisor has exited', async () => {
    const h = await running();
    h.shell.secondInstance(QUIT);
    expect(h.shell.state()).toBe('stopping');
    expect(h.window.showStatus).toHaveBeenLastCalledWith(STOPPING_HEADING, expect.any(String));
    expect(h.window.reveal).not.toHaveBeenCalled();
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    expect(h.quits()).toBe(0);
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(1);
  });

  it('does the same while the instance is starting, with the argument among others and in another position', async () => {
    const h = harness();
    void h.shell.start();
    await flush();
    h.shell.secondInstance(['aim', '--no-sandbox', '--quit', '--x']);
    expect(h.shell.state()).toBe('stopping');
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    h.server.fail(new ServerStartError('stopped', 'x'));
    await flush();
    expect(h.quits()).toBe(1);
  });

  it('does nothing harmful while the instance is already stopping', async () => {
    const h = await running();
    h.handlers().mayClose();
    h.shell.secondInstance(QUIT);
    h.shell.secondInstance(QUIT);
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    expect(h.quits()).toBe(0);
  });

  it('quits at once when the instance shows the failed page of a server that is gone', async () => {
    const h = await running();
    h.server.exit(1);
    await flush();
    h.shell.secondInstance(QUIT);
    expect(h.quits()).toBe(1);
  });

  it('stops the server first when the failed page is up and the server still lives (a timeout)', async () => {
    const h = harness();
    void h.shell.start();
    await flush();
    h.server.fail(new ServerStartError('timeout', 'x'));
    await flush();
    h.shell.secondInstance(QUIT);
    expect(h.quits()).toBe(0);
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(1);
  });

  it('quits an instance that has not begun its start', async () => {
    const h = harness();
    h.shell.secondInstance(QUIT);
    expect(h.quits()).toBe(1);
  });

  it('a second launch without the argument only shows the window, whatever else it carries', async () => {
    const h = await running();
    h.shell.secondInstance(['C:\\AIM\\AIM.exe']);
    h.shell.secondInstance(['C:\\AIM\\AIM.exe', '--quit=1', 'quit', '--quiet']);
    expect(h.window.reveal).toHaveBeenCalledTimes(2);
    expect(h.server.stop).not.toHaveBeenCalled();
    expect(h.shell.state()).toBe('running');
  });
});

describe('a settings file that cannot be read (a scanner holds it)', () => {
  const unreadable = (): SettingsReadError => new SettingsReadError(String.raw`C:\data\desktop.json`,new Error('EBUSY: resource busy or locked'));

  it('ends the start as a failed start with a plain reason: no server, no write, the failed page, and the app can quit', async () => {
    const h = harness({ readFails: unreadable(), log: ['an old line'] });
    await h.shell.start();
    expect(h.startServer).not.toHaveBeenCalled();
    expect(h.writeSettings).not.toHaveBeenCalled();
    expect(h.deps.newSecret).not.toHaveBeenCalled();
    expect(h.window.showFailure).toHaveBeenCalledWith({ heading: 'AIM could not start', reason: SETTINGS_UNREADABLE_TEXT, log: ['an old line'] });
    expect(h.shell.state()).toBe('failed');
    expect(h.shell.mayQuit()).toBe(true);
  });

  it('says in plain words that the file could not be read and that nothing was changed, without a path or a system message', () => {
    const text = failureText(unreadable());
    expect(text).toBe(SETTINGS_UNREADABLE_TEXT);
    expect(text).toMatch(/could not read its settings file/);
    expect(text).toMatch(/nothing was changed/i);
    expect(text).not.toMatch(/[\\/]|EBUSY|desktop\.json/);
  });
});
