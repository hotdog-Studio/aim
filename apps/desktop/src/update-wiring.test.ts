// The updater joined to the shell and the entries (update-wiring.ts), with fakes for all three: the updater is a scripted stand-in for electron-updater's, the shell
// a stand-in whose stop ends by asking the updater to install, as the real shell does once its server has stopped (shell-update.test.ts tests that half on the real shell).
import { describe, expect, it, vi } from 'vitest';
import type { InstallKind } from './install-kind.ts';
import { makeUpdater, wireUpdates } from './update-wiring.ts';
import type { UpdateShell, UpdaterMakers } from './update-wiring.ts';
import type { UpdaterLike, UpdaterLogger } from './updates.ts';

type Listener = (...args: unknown[]) => void;

/** electron-updater's updater as it is made: it downloads and installs on its own, until it is told not to. */
function fakeUpdater() {
  const listeners = new Map<string, Listener[]>();
  const emit = (event: string, ...args: unknown[]): void => {
    for (const listener of listeners.get(event) ?? []) listener(...args);
  };
  const updater = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    allowDowngrade: true,
    logger: null as UpdaterLogger | null,
    checkForUpdates: vi.fn(() => {
      emit('update-available', { version: '1.20.4' });
      return Promise.resolve(null);
    }),
    downloadUpdate: vi.fn(() => {
      emit('update-downloaded', { version: '1.20.4' });
      return Promise.resolve();
    }),
    quitAndInstall: vi.fn<(silent: boolean, restart: boolean) => void>(),
    setFeedURL: vi.fn<(options: { provider: 'generic'; url: string }) => void>(),
    on: vi.fn((event: string, listener: Listener) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    }),
    removeListener: vi.fn((event: string, listener: Listener) => {
      listeners.set(
        event,
        (listeners.get(event) ?? []).filter((one) => one !== listener),
      );
    }),
  } satisfies UpdaterLike;
  return { updater, emit, listenerCount: () => [...listeners.values()].reduce((sum, list) => sum + list.length, 0) };
}

const flush = async (): Promise<void> => {
  for (let round = 0; round < 5; round++) await new Promise<void>((resolve) => setImmediate(resolve));
};

describe('the updater as it is made', () => {
  const makers = (made: UpdaterLike): UpdaterMakers & { appImage: ReturnType<typeof vi.fn>; installer: ReturnType<typeof vi.fn> } => ({
    appImage: vi.fn(() => made),
    installer: vi.fn(() => made),
  });

  it.each(['appimage', 'installer', 'zip'] as const)('%s: nothing downloads, installs at a quit or goes back a version, whatever the library starts with', (kind) => {
    const { updater } = fakeUpdater();
    expect([updater.autoDownload, updater.autoInstallOnAppQuit, updater.allowDowngrade]).toEqual([true, true, true]);
    const made = makeUpdater(kind, makers(updater), () => undefined);
    expect(made).toBe(updater);
    expect([updater.autoDownload, updater.autoInstallOnAppQuit, updater.allowDowngrade]).toEqual([false, false, false]);
  });

  it('the AppImage kind makes the AppImage updater, the others the installer one, and an unpacked run none', () => {
    const { updater } = fakeUpdater();
    const forAppImage = makers(updater);
    makeUpdater('appimage', forAppImage, () => undefined);
    expect([forAppImage.appImage.mock.calls.length, forAppImage.installer.mock.calls.length]).toEqual([1, 0]);
    for (const kind of ['installer', 'zip'] as const) {
      const other = makers(updater);
      makeUpdater(kind, other, () => undefined);
      expect([other.appImage.mock.calls.length, other.installer.mock.calls.length], kind).toEqual([0, 1]);
    }
    const none = makers(updater);
    expect(makeUpdater('unpacked', none, () => undefined)).toBeUndefined();
    expect([none.appImage.mock.calls.length, none.installer.mock.calls.length]).toEqual([0, 0]);
  });

  it("gives the updater a logger that writes its lines in AIM's log, one line each", () => {
    const { updater } = fakeUpdater();
    const lines: string[] = [];
    makeUpdater('installer', makers(updater), (line) => lines.push(line));
    updater.logger?.info('Checking for update');
    updater.logger?.error('bad\nthing');
    expect(lines).toEqual(['aim: update: updater: Checking for update', 'aim: update: updater: error: bad thing']);
  });

  it('a construction that fails is said once, and the app goes on without updates', () => {
    const lines: string[] = [];
    const made = makeUpdater(
      'appimage',
      {
        appImage: () => {
          throw new Error('no app-update.yml');
        },
        installer: () => fakeUpdater().updater,
      },
      (line) => lines.push(line),
    );
    expect(made).toBeUndefined();
    expect(lines).toEqual(['aim: update: the updater could not be made: no app-update.yml']);
  });
});

describe('the chain from the updater to the shell and back', () => {
  function chain(options: { kind?: InstallKind; env?: NodeJS.ProcessEnv; entries?: Array<{ repoint?: (appImage: string) => void } | undefined>; autoUpdate?: boolean } = {}) {
    const fake = fakeUpdater();
    const kind = options.kind ?? 'installer';
    const env = options.env ?? {};
    const lines: string[] = [];
    const errors: unknown[] = [];
    const holder: { shell?: UpdateShell } = {};
    const wiring = wireUpdates({
      kind,
      updater: makeUpdater(kind, { appImage: () => fake.updater, installer: () => fake.updater }, (line) => lines.push(line)),
      settings: () => ({ autoUpdate: options.autoUpdate ?? true }),
      writable: () => true,
      entries: options.entries ?? [],
      shell: () => {
        if (holder.shell === undefined) throw new Error('the shell is not made yet');
        return holder.shell;
      },
      openExternal: vi.fn(),
      setTimer: () => () => undefined,
      now: () => 1_000,
      note: (line) => lines.push(line),
      logError: (error) => errors.push(error),
      env,
      pid: 4242,
    });
    // The shell: a stop asked for ends, once its server has stopped, in the shell's call of `installUpdate` for that reason.
    const restartToUpdate = vi.fn(() => {
      wiring.shellDeps.installUpdate(true);
      return Promise.resolve();
    });
    const quit = vi.fn(() => {
      wiring.shellDeps.installUpdate(false);
      return Promise.resolve();
    });
    holder.shell = { restartToUpdate, quit };
    return { ...fake, wiring, env, lines, errors, restartToUpdate, quit };
  }

  it('the shell running starts the updater: it listens and makes its first check', async () => {
    const c = chain();
    expect(c.listenerCount()).toBe(0);
    c.wiring.shellDeps.onRunning();
    await flush();
    expect(c.listenerCount()).toBeGreaterThan(0);
    expect(c.updater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it("the restart to update, then AIM's stop, then the install with a restart, once", async () => {
    const c = chain();
    c.wiring.shellDeps.onRunning();
    await flush();
    expect(c.wiring.updates.state()).toEqual({ kind: 'ready', version: '1.20.4' });
    await c.wiring.updates.act();
    expect(c.restartToUpdate).toHaveBeenCalledTimes(1);
    expect(c.quit).not.toHaveBeenCalled();
    expect(c.updater.quitAndInstall).toHaveBeenCalledExactlyOnceWith(true, true);
    expect(c.env.AIM_UPDATE_RESTART_PID).toBe('4242');
  });

  it("the person's quit (the test switch) goes to the shell's Quit, and installs without a restart", async () => {
    const c = chain({ env: { AIM_UPDATE_TEST_ACT: 'quit' } });
    c.wiring.shellDeps.onRunning();
    await flush();
    expect(c.quit).toHaveBeenCalledTimes(1);
    expect(c.restartToUpdate).not.toHaveBeenCalled();
    expect(c.updater.quitAndInstall).toHaveBeenCalledExactlyOnceWith(true, false);
  });

  it("the test switch's restart goes to the shell's restart to update", async () => {
    const c = chain({ env: { AIM_UPDATE_TEST_ACT: '1' } });
    c.wiring.shellDeps.onRunning();
    await flush();
    expect(c.restartToUpdate).toHaveBeenCalledTimes(1);
    expect(c.quit).not.toHaveBeenCalled();
    expect(c.updater.quitAndInstall).toHaveBeenCalledExactlyOnceWith(true, true);
  });

  it('the shell asking to install with nothing ready installs nothing', () => {
    const c = chain();
    expect(c.wiring.shellDeps.installUpdate(true)).toBe(false);
    expect(c.wiring.shellDeps.installUpdate(false)).toBe(false);
    expect(c.updater.quitAndInstall).not.toHaveBeenCalled();
  });

  it('the end of the app takes the updater down: no listener is left', async () => {
    const c = chain();
    c.wiring.shellDeps.onRunning();
    await flush();
    c.wiring.shellDeps.onEnded();
    expect(c.listenerCount()).toBe(0);
  });

  it('the shell is asked for when it is needed, not when the updater is wired', async () => {
    const c = chain();
    c.wiring.shellDeps.onRunning();
    await flush();
    await expect(c.wiring.updates.act()).resolves.toBeUndefined();
    expect(c.restartToUpdate).toHaveBeenCalledTimes(1);
  });

  describe('an AppImage renamed by the update', () => {
    const NEW = '/home/anna/Apps/AIM-1.20.4-x86_64.AppImage';

    it('is followed by both entries, with the new path', () => {
      const menu = vi.fn<(appImage: string) => void>();
      const start = vi.fn<(appImage: string) => void>();
      const c = chain({ kind: 'appimage', env: { APPIMAGE: '/home/anna/Apps/AIM.AppImage' }, entries: [{ repoint: menu }, { repoint: start }] });
      c.wiring.shellDeps.onRunning();
      c.emit('appimage-filename-updated', NEW);
      expect(menu).toHaveBeenCalledExactlyOnceWith(NEW);
      expect(start).toHaveBeenCalledExactlyOnceWith(NEW);
      expect(c.errors).toEqual([]);
    });

    it('is followed by the second entry when the first fails, and the failure is logged', () => {
      const failure = new Error('EROFS: read-only file system');
      const start = vi.fn<(appImage: string) => void>();
      const c = chain({
        kind: 'appimage',
        env: { APPIMAGE: '/home/anna/Apps/AIM.AppImage' },
        entries: [
          {
            repoint: () => {
              throw failure;
            },
          },
          { repoint: start },
        ],
      });
      c.wiring.shellDeps.onRunning();
      c.emit('appimage-filename-updated', NEW);
      expect(start).toHaveBeenCalledExactlyOnceWith(NEW);
      expect(c.errors).toEqual([failure]);
    });

    it('is no trouble for an entry that is not there, or one with nothing to re-point', () => {
      const start = vi.fn<(appImage: string) => void>();
      const c = chain({ kind: 'appimage', env: { APPIMAGE: '/home/anna/Apps/AIM.AppImage' }, entries: [undefined, {}, { repoint: start }] });
      c.wiring.shellDeps.onRunning();
      c.emit('appimage-filename-updated', NEW);
      expect(start).toHaveBeenCalledExactlyOnceWith(NEW);
      expect(c.errors).toEqual([]);
    });
  });
});
