import { describe, expect, it, vi } from 'vitest';
import type { InstallKind } from './install-kind.ts';
import { CHECK_EVERY_MS, RELEASES_PAGE, RETRY_AFTER_MS, createUpdates, updaterLogger } from './updates.ts';
import type { UpdateState, UpdateStop, UpdaterLike, UpdaterLogger } from './updates.ts';
import type { FileFacts, InstallFiles } from './update-install.ts';

const APPIMAGE = '/home/anna/Applications/AIM-1.20.4-x86_64.AppImage';
const FOLDER = '/home/anna/Applications';
/** Where the updater put the downloaded file, and how big the update file says it is. */
const DOWNLOADED = '/home/anna/.cache/aim-updater/pending/AIM-1.20.4-x86_64.AppImage';
const SIZE = 150_000_000;
const COPY = `${FOLDER}/.aim-update-copy`;

type Listener = (...args: unknown[]) => void;

/** What the fake release says, and what the fake download does. */
interface Script {
  /** The answer of a check: no update, an update of that version, or a failure. */
  check: 'none' | { version: string } | Error;
  /** A download that works (with these progress reports first), or fails. */
  download: { progress: number[] } | Error;
  /** A check that waits until the test lets it go. */
  holdCheck?: Promise<void>;
}

/** An updater that records what it is asked and answers from the script, emitting the events electron-updater emits (an error is emitted and thrown). */
function fakeUpdater(script: Script) {
  const listeners = new Map<string, Listener[]>();
  const emit = (event: string, ...args: unknown[]): void => {
    for (const listener of listeners.get(event) ?? []) listener(...args);
  };
  let version = '';
  /** The file the install would move: the one the updater downloaded, unless the shell pointed it at another. */
  const moving = { file: DOWNLOADED };
  const updater = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    allowDowngrade: true,
    logger: null as UpdaterLogger | null,
    checkForUpdates: vi.fn(async () => {
      emit('checking-for-update');
      await script.holdCheck;
      if (script.check instanceof Error) {
        emit('error', script.check);
        throw script.check;
      }
      if (script.check === 'none') {
        emit('update-not-available', { version: '1.20.3' });
      } else {
        version = script.check.version;
        emit('update-available', { version });
      }
      return null;
    }),
    downloadUpdate: vi.fn(async () => {
      if (script.download instanceof Error) {
        emit('error', script.download);
        throw script.download;
      }
      for (const percent of script.download.progress) emit('download-progress', { percent });
      emit('update-downloaded', { version, downloadedFile: DOWNLOADED, files: [{ url: `AIM-${version}-x86_64.AppImage`, sha512: 'x', size: SIZE }] });
    }),
    quitAndInstall: vi.fn<(silent: boolean, restart: boolean) => void>(),
    installFrom: vi.fn((file: string | undefined) => {
      moving.file = file ?? DOWNLOADED;
    }),
    setFeedURL: vi.fn<(options: { provider: 'generic'; url: string; useMultipleRangeRequest: false }) => void>(),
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
  return { updater, emit, moving, listenerCount: () => [...listeners.values()].reduce((sum, list) => sum + list.length, 0) };
}

interface Options {
  kind?: InstallKind;
  autoUpdate?: boolean;
  /** The paths the system says are writable (default: all). */
  writable?: (path: string) => boolean;
  env?: NodeJS.ProcessEnv;
  noUpdater?: boolean;
  script?: Partial<Script>;
  repointThrows?: boolean;
  /** What the fake file system holds. */
  disk?: DiskOptions;
  /** An updater that has no way to move another file than the one it downloaded. */
  noInstallFrom?: boolean;
}

interface DiskOptions {
  /** The downloaded file: its facts, or false when it is gone. */
  download?: Partial<FileFacts> | false;
  /** The rename into the AppImage's folder fails with this code (`EXDEV`: another mount, whatever the device numbers say). */
  renameFails?: string;
  /** Room left on the folder's file system. */
  free?: number;
  /** The copy fails with this error (after writing part of the file). */
  copyFails?: Error;
  /** The copy ends with this many bytes, without an error. */
  copyBytes?: number;
  /** The copy stays pending until the test lets it go (`disk.finishCopy()`) or fails it (`disk.failCopy(error)`). */
  holdCopy?: boolean;
}

/** A file system in memory: the downloaded file, the AppImage's folder, and what AIM adds. */
function memoryDisk(options: DiskOptions = {}) {
  const entries = new Map<string, FileFacts>();
  if (options.download !== false) entries.set(DOWNLOADED, { size: SIZE, regular: true, ...options.download });
  entries.set(FOLDER, { size: 4096, regular: false });
  entries.set(APPIMAGE, { size: 140_000_000, regular: true });
  const calls: string[] = [];
  const gate = Promise.withResolvers<void>();
  const files: InstallFiles = {
    stat: (target) => entries.get(target),
    freeBytes: () => options.free,
    makeFolder: (folder) => {
      calls.push(`makeFolder ${folder}`);
      entries.set(folder, { size: 4096, regular: false });
    },
    move: async (from, to) => {
      calls.push(`rename ${from} ${to}`);
      if (options.renameFails !== undefined) throw Object.assign(new Error(`${options.renameFails}: cross-device link not permitted, rename`), { code: options.renameFails });
      const source = entries.get(from);
      if (source === undefined) throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
      entries.delete(from);
      entries.set(to, source);
    },
    copy: async (from, to) => {
      calls.push(`copy ${from} ${to}`);
      if (options.holdCopy === true) await gate.promise;
      const source = entries.get(from);
      if (options.copyFails !== undefined) {
        entries.set(to, { size: 1000, regular: true });
        throw options.copyFails;
      }
      entries.set(to, { size: options.copyBytes ?? source?.size ?? 0, regular: true });
    },
    remove: (target) => {
      calls.push(`remove ${target}`);
      for (const key of entries.keys()) if (key === target || key.startsWith(`${target}/`)) entries.delete(key);
    },
  };
  return { files, entries, calls, finishCopy: () => gate.resolve(), failCopy: (error: Error) => gate.reject(error) };
}

function setup(options: Options = {}) {
  const kind = options.kind ?? 'installer';
  const script: Script = { check: 'none', download: { progress: [] }, ...options.script };
  const fake = fakeUpdater(script);
  const disk = memoryDisk(options.disk);
  if (options.noInstallFrom === true) delete (fake.updater as { installFrom?: unknown }).installFrom;
  const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  const lines: string[] = [];
  const states: UpdateState[] = [];
  const env: NodeJS.ProcessEnv = options.env ?? (kind === 'appimage' ? { APPIMAGE } : {});
  let autoUpdate = options.autoUpdate ?? true;
  let clock = 1_000;
  const requestStop = vi.fn<(after: UpdateStop) => void>();
  const repoint = vi.fn<(appImage: string) => void>(() => {
    if (options.repointThrows === true) throw new Error('the folder is read-only');
  });
  const openExternal = vi.fn<(url: string) => void>();
  const writable = vi.fn((target: string) => options.writable?.(target) ?? true);
  const updates = createUpdates({
    kind,
    ...(options.noUpdater === true ? {} : { updater: fake.updater }),
    settings: () => ({ autoUpdate }),
    requestStop,
    writable,
    files: disk.files,
    repoint,
    openExternal,
    setTimer: (fn, ms) => {
      const timer = { fn, ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    now: () => clock,
    log: (line) => lines.push(line),
    onState: (state) => states.push(state),
    env,
    pid: 4242,
  });
  /** The timers that are waiting. */
  const pending = () => timers.filter((timer) => !timer.cancelled);
  return {
    ...fake,
    disk,
    updates,
    script,
    timers,
    pending,
    lines,
    states,
    env,
    requestStop,
    repoint,
    openExternal,
    writable,
    setAutoUpdate: (on: boolean) => {
      autoUpdate = on;
    },
    advance: (ms: number) => {
      clock += ms;
    },
    /** The oldest timer that is waiting goes off. */
    fire: async () => {
      const timer = pending()[0];
      if (timer === undefined) throw new Error('no timer is waiting');
      timer.cancelled = true;
      timer.fn();
      await flush();
    },
    /** Starts and lets what it started finish. */
    begin: async () => {
      updates.start();
      await flush();
    },
  };
}

/** Lets every promise that is ready run, and the ones they make. */
const flush = async (): Promise<void> => {
  for (let round = 0; round < 5; round++) await new Promise<void>((resolve) => setImmediate(resolve));
};

describe('what makes the updater off', () => {
  it('an unpacked run is off, checks nothing, and says why', async () => {
    const h = setup({ kind: 'unpacked' });
    await h.begin();
    expect(h.updates.state()).toEqual({ kind: 'off' });
    expect(h.updater.checkForUpdates).not.toHaveBeenCalled();
    expect(h.timers).toEqual([]);
    expect(h.lines).toEqual([expect.stringMatching(/^aim: update: off: /)]);
  });

  it.each(['installer', 'zip', 'appimage'] as const)('the app smoke test being on makes %s off, and nothing is checked', async (kind) => {
    const h = setup({ kind, env: { AIM_DESKTOP_SMOKE: '/tmp/smoke.json', APPIMAGE } });
    await h.begin();
    expect(h.updates.state()).toEqual({ kind: 'off' });
    expect(h.updater.checkForUpdates).not.toHaveBeenCalled();
    expect(h.timers).toEqual([]);
    expect(h.lines.join('\n')).toMatch(/off: .*smoke/);
  });

  it('a blank smoke variable counts as unset', async () => {
    const h = setup({ kind: 'installer', env: { AIM_DESKTOP_SMOKE: '  ' } });
    await h.begin();
    expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('a kind that can update but has no updater is off', async () => {
    const h = setup({ kind: 'installer', noUpdater: true });
    await h.begin();
    expect(h.updates.state()).toEqual({ kind: 'off' });
    expect(h.timers).toEqual([]);
  });

  it('an off updater answers every call without doing anything', async () => {
    const h = setup({ kind: 'unpacked' });
    await h.updates.check();
    await h.updates.act();
    expect(await h.updates.installAfterStop(true)).toBe(false);
    expect(h.updater.checkForUpdates).not.toHaveBeenCalled();
    expect(h.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(h.requestStop).not.toHaveBeenCalled();
    expect(h.openExternal).not.toHaveBeenCalled();
    expect(h.states).toEqual([]);
  });
});

describe('the updater is set up so that only AIM installs', () => {
  it.each(['installer', 'zip', 'appimage'] as const)('%s: nothing downloads, installs at a quit or goes back a version on its own', (kind) => {
    const h = setup({ kind });
    expect(h.updater.autoDownload).toBe(false);
    expect(h.updater.autoInstallOnAppQuit).toBe(false);
    expect(h.updater.allowDowngrade).toBe(false);
  });
});

describe('the checks', () => {
  it('make one check when the app is running, and none before', async () => {
    const h = setup();
    expect(h.updater.checkForUpdates).not.toHaveBeenCalled();
    await h.begin();
    expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(h.updates.state()).toEqual({ kind: 'idle', lastCheck: 1_000 });
  });

  it('starting twice makes one check', async () => {
    const h = setup();
    await h.begin();
    await h.begin();
    expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('show checking, then idle with the time of the check', async () => {
    const h = setup();
    await h.begin();
    expect(h.states).toEqual([{ kind: 'checking' }, { kind: 'idle', lastCheck: 1_000 }]);
  });

  it('make one more every six hours after a check ended, and nothing in between', async () => {
    const h = setup();
    await h.begin();
    expect(h.pending().map((timer) => timer.ms)).toEqual([CHECK_EVERY_MS]);
    expect(CHECK_EVERY_MS).toBe(6 * 60 * 60 * 1000);
    h.advance(CHECK_EVERY_MS);
    await h.fire();
    expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(h.updates.state()).toEqual({ kind: 'idle', lastCheck: 1_000 + CHECK_EVERY_MS });
    expect(h.pending().map((timer) => timer.ms)).toEqual([CHECK_EVERY_MS]);
    await h.fire();
    expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(3);
  });

  it('a check asked while one runs starts nothing new', async () => {
    const gate = Promise.withResolvers<void>();
    const h = setup({ script: { holdCheck: gate.promise } });
    h.updates.start();
    await flush();
    const second = h.updates.check();
    const third = h.updates.check();
    await flush();
    expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    gate.resolve();
    await Promise.all([second, third]);
    await flush();
    expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(h.updates.state().kind).toBe('idle');
  });

  it('a check asked by hand after the first one makes one more', async () => {
    const h = setup();
    await h.begin();
    await h.updates.check();
    expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(h.pending()).toHaveLength(1);
  });

  it('a failed check shows failed in a fixed sentence, keeps the first line of the reason for the log, and is tried once more after fifteen minutes', async () => {
    const h = setup({ script: { check: new Error('net::ERR_INTERNET_DISCONNECTED\nat somewhere\nat elsewhere') } });
    await h.begin();
    expect(h.updates.state()).toEqual({ kind: 'failed', what: 'check', message: 'the release could not be read. AIM tries again later.' });
    expect(h.lines.join('\n')).toContain('check failed: net::ERR_INTERNET_DISCONNECTED');
    expect(RETRY_AFTER_MS).toBe(15 * 60 * 1000);
    expect(h.pending().map((timer) => timer.ms)).toEqual([RETRY_AFTER_MS]);
    await h.fire();
    expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it('a retry that fails too goes back to the six-hour rhythm, with no third try soon', async () => {
    const h = setup({ script: { check: new Error('offline') } });
    await h.begin();
    await h.fire();
    expect(h.pending().map((timer) => timer.ms)).toEqual([CHECK_EVERY_MS]);
  });

  it('a retry that works goes back to the six-hour rhythm, and the next failure is retried again', async () => {
    const h = setup({ script: { check: new Error('offline') } });
    await h.begin();
    h.script.check = 'none';
    await h.fire();
    expect(h.updates.state().kind).toBe('idle');
    expect(h.pending().map((timer) => timer.ms)).toEqual([CHECK_EVERY_MS]);
    h.script.check = new Error('offline again');
    await h.fire();
    expect(h.pending().map((timer) => timer.ms)).toEqual([RETRY_AFTER_MS]);
  });

  it('a failure that is reported twice (an event and the rejection) schedules one retry', async () => {
    const h = setup({ script: { check: new Error('offline') } });
    await h.begin();
    expect(h.timers).toHaveLength(1);
  });

  it('make no more once an update is ready: there is nothing left to look for', async () => {
    const h = setup({ script: { check: { version: '1.20.4' } } });
    await h.begin();
    expect(h.updates.state()).toEqual({ kind: 'ready', version: '1.20.4' });
    await h.updates.check();
    expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(h.pending()).toEqual([]);
  });
});

describe('each kind and switch', () => {
  const found = { check: { version: '1.20.4' } } as const;

  it.each(['installer', 'appimage'] as const)('%s with automatic updates on downloads in the background and is ready', async (kind) => {
    const h = setup({ kind, autoUpdate: true, script: found });
    await h.begin();
    expect(h.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(h.updates.state()).toEqual({ kind: 'ready', version: '1.20.4' });
    expect(h.states.map((state) => state.kind)).toEqual(['checking', 'downloading', 'ready']);
  });

  it.each(['installer', 'appimage'] as const)('%s with automatic updates off only offers the update, and can install it', async (kind) => {
    const h = setup({ kind, autoUpdate: false, script: found });
    await h.begin();
    expect(h.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(h.updates.state()).toEqual({ kind: 'available', version: '1.20.4', canInstall: true });
  });

  it.each([true, false])('the zip only offers the update and cannot install it, with automatic updates %s', async (autoUpdate) => {
    const h = setup({ kind: 'zip', autoUpdate, script: found });
    await h.begin();
    expect(h.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(h.updates.state()).toEqual({ kind: 'available', version: '1.20.4', canInstall: false });
  });

  it.each([
    ['its folder', (target: string) => target !== FOLDER],
    ['the file itself', (target: string) => target !== APPIMAGE],
  ])('an AppImage whose %s cannot be written only offers the update, and cannot install it', async (_name, writable) => {
    const h = setup({ kind: 'appimage', autoUpdate: true, writable, script: found });
    await h.begin();
    expect(h.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(h.updates.state()).toEqual({ kind: 'available', version: '1.20.4', canInstall: false });
  });

  it('asks whether the AppImage file and its folder can be written, and the installer nothing', async () => {
    const appImage = setup({ kind: 'appimage', script: found });
    await appImage.begin();
    expect(appImage.writable.mock.calls.map(([target]) => target).sort()).toEqual([APPIMAGE, FOLDER].sort());
    const installer = setup({ kind: 'installer', script: found });
    await installer.begin();
    expect(installer.writable).not.toHaveBeenCalled();
  });

  it('reads the switch at each decision, so a change counts at the next check', async () => {
    const h = setup({ kind: 'installer', autoUpdate: false, script: found });
    await h.begin();
    expect(h.updates.state().kind).toBe('available');
    h.setAutoUpdate(true);
    await h.updates.check();
    expect(h.updates.state()).toEqual({ kind: 'ready', version: '1.20.4' });
  });

  it('a check with no update is idle, whatever the kind', async () => {
    for (const kind of ['installer', 'zip', 'appimage'] as const) {
      const h = setup({ kind });
      await h.begin();
      expect(h.updates.state(), kind).toEqual({ kind: 'idle', lastCheck: 1_000 });
    }
  });
});

describe('the download', () => {
  it('shows its progress as whole percents and says so in the log at most every ten percent', async () => {
    const h = setup({ script: { check: { version: '1.20.4' }, download: { progress: [3, 3.4, 9.9, 12, 15, 22.2, 58, 99.6, 100] } } });
    await h.begin();
    const percents = h.states.flatMap((state) => (state.kind === 'downloading' ? [state.percent] : []));
    expect(percents).toEqual([0, 3, 10, 12, 15, 22, 58, 100]);
    const progressLines = h.lines.filter((line) => /downloading 1\.20\.4: \d+ %/.test(line));
    expect(progressLines.map((line) => /: (\d+) %/.exec(line)?.[1])).toEqual(['10', '20', '50', '100']);
  });

  it('a download that fails shows failed as a download, and is tried again at the retry time, by a new check', async () => {
    const h = setup({ script: { check: { version: '1.20.4' }, download: new Error('sha512 checksum mismatch') } });
    await h.begin();
    expect(h.updates.state()).toEqual({ kind: 'failed', what: 'download', message: 'the new version did not download. AIM tries again later.' });
    expect(h.lines.join('\n')).toContain('download failed: sha512 checksum mismatch');
    expect(h.pending().map((timer) => timer.ms)).toEqual([RETRY_AFTER_MS]);
    h.script.download = { progress: [] };
    await h.fire();
    expect(h.updates.state()).toEqual({ kind: 'ready', version: '1.20.4' });
  });

  it('a failure with a path in its text tells the page no path, and the log has the whole line', async () => {
    const reason = 'ENOENT: no such file or directory, open /home/anna/.cache/aim-updater/pending/AIM.AppImage';
    for (const script of [{ check: new Error(reason) }, { check: { version: '1.20.4' }, download: new Error(reason) }]) {
      const h = setup({ script });
      await h.begin();
      const state = h.updates.state();
      expect(state.kind === 'failed' ? state.message : '').not.toMatch(/\/home|ENOENT|\.cache/);
      expect(h.lines.join('\n')).toContain('/home/anna/.cache/aim-updater/pending/AIM.AppImage');
    }
  });

  it('an error the updater reports with no rejection of its own is a failed check while checking and a failed update otherwise', async () => {
    const h = setup();
    h.updates.start();
    h.emit('error', new Error('boom'));
    expect(h.updates.state()).toMatchObject({ kind: 'failed', what: 'check' });
    const g = setup({ script: { check: { version: '1.20.4' } } });
    await g.begin();
    g.emit('error', new Error('boom'));
    expect(g.updates.state()).toMatchObject({ kind: 'failed', what: 'update' });
  });

  it('a check that comes while the download runs starts nothing', async () => {
    const h = setup({ script: { check: { version: '1.20.4' } } });
    h.updater.downloadUpdate.mockImplementationOnce(() => new Promise<void>(() => undefined));
    await h.begin();
    expect(h.updates.state().kind).toBe('downloading');
    await h.updates.check();
    expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(h.pending().map((timer) => timer.ms)).toEqual([CHECK_EVERY_MS]);
  });
});

describe('act', () => {
  it('in available (installable) downloads and then is ready, and only then waits for a second act to restart', async () => {
    const h = setup({ autoUpdate: false, script: { check: { version: '1.20.4' } } });
    await h.begin();
    await h.updates.act();
    expect(h.updater.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(h.updates.state()).toEqual({ kind: 'ready', version: '1.20.4' });
    expect(h.requestStop).not.toHaveBeenCalled();
    expect(h.updater.quitAndInstall).not.toHaveBeenCalled();
  });

  it.each([
    ['the zip', { kind: 'zip' as const }],
    ['an AppImage that cannot be replaced', { kind: 'appimage' as const, writable: () => false }],
  ])('in available for %s opens the release page and never downloads', async (_name, options) => {
    const h = setup({ ...options, script: { check: { version: '1.20.4' } } });
    await h.begin();
    await h.updates.act();
    expect(h.openExternal).toHaveBeenCalledExactlyOnceWith(RELEASES_PAGE);
    expect(RELEASES_PAGE).toBe('https://github.com/hotdog-studio/aim/releases/latest');
    expect(h.updater.downloadUpdate).not.toHaveBeenCalled();
    expect(h.updates.state()).toEqual({ kind: 'available', version: '1.20.4', canInstall: false });
  });

  it('in ready asks for the stop with its reason, and installs nothing itself', async () => {
    const h = setup({ script: { check: { version: '1.20.4' } } });
    await h.begin();
    await h.updates.act();
    expect(h.requestStop).toHaveBeenCalledExactlyOnceWith('update-restart');
    expect(h.updater.quitAndInstall).not.toHaveBeenCalled();
  });

  it.each([
    ['idle', {}],
    ['failed', { script: { check: new Error('offline') } }],
  ])('in %s does nothing', async (_name, options: Partial<Options>) => {
    const h = setup(options);
    await h.begin();
    await h.updates.act();
    expect(h.requestStop).not.toHaveBeenCalled();
    expect(h.openExternal).not.toHaveBeenCalled();
    expect(h.updater.downloadUpdate).not.toHaveBeenCalled();
  });

  it('while checking does nothing', async () => {
    const gate = Promise.withResolvers<void>();
    const h = setup({ script: { holdCheck: gate.promise } });
    h.updates.start();
    await flush();
    await h.updates.act();
    expect(h.requestStop).not.toHaveBeenCalled();
    gate.resolve();
    await flush();
  });
});

describe('the install after the stop', () => {
  async function ready(options: Options = {}) {
    const h = setup({ script: { check: { version: '1.20.4' } }, ...options });
    await h.begin();
    expect(h.updates.state().kind).toBe('ready');
    return h;
  }

  it('after a restart asked for runs the installer and starts the new program, once, naming this process in the environment', async () => {
    const h = await ready();
    await h.updates.act();
    expect(h.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(await h.updates.installAfterStop(true)).toBe(true);
    expect(h.updater.quitAndInstall).toHaveBeenCalledExactlyOnceWith(true, true);
    expect(h.env.AIM_UPDATE_RESTART_PID).toBe('4242');
    expect(await h.updates.installAfterStop(true)).toBe(false);
    expect(await h.updates.installAfterStop(false)).toBe(false);
    expect(h.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('sets the variable before the install is called', async () => {
    const h = await ready();
    h.updater.quitAndInstall.mockImplementation(() => {
      expect(h.env.AIM_UPDATE_RESTART_PID).toBe('4242');
    });
    expect(await h.updates.installAfterStop(true)).toBe(true);
    expect.hasAssertions();
  });

  it('after a quit the person asked for installs without starting the new program, when automatic updates are on', async () => {
    const h = await ready();
    expect(await h.updates.installAfterStop(false)).toBe(true);
    expect(h.updater.quitAndInstall).toHaveBeenCalledExactlyOnceWith(true, false);
  });

  it('after a quit installs nothing when automatic updates are off, and the update stays ready', async () => {
    const h = await ready();
    h.setAutoUpdate(false);
    expect(await h.updates.installAfterStop(false)).toBe(false);
    expect(h.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(h.env.AIM_UPDATE_RESTART_PID).toBeUndefined();
    expect(h.updates.state().kind).toBe('ready');
  });

  it('a restart the person asked for installs even when automatic updates are off', async () => {
    const h = await ready();
    h.setAutoUpdate(false);
    expect(await h.updates.installAfterStop(true)).toBe(true);
    expect(h.updater.quitAndInstall).toHaveBeenCalledExactlyOnceWith(true, true);
  });

  it.each([
    ['idle', {}],
    ['available', { autoUpdate: false, script: { check: { version: '1.20.4' } } }],
    ['failed', { script: { check: new Error('offline') } }],
    ['off', { kind: 'unpacked' as const }],
  ])('in %s installs nothing', async (_name, options: Partial<Options>) => {
    const h = setup(options);
    await h.begin();
    expect(await h.updates.installAfterStop(true)).toBe(false);
    expect(await h.updates.installAfterStop(false)).toBe(false);
    expect(h.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(h.env.AIM_UPDATE_RESTART_PID).toBeUndefined();
  });

  it('while the update downloads installs nothing', async () => {
    const h = setup({ script: { check: { version: '1.20.4' } } });
    h.updater.downloadUpdate.mockImplementationOnce(() => new Promise<void>(() => undefined));
    await h.begin();
    expect(h.updates.state().kind).toBe('downloading');
    expect(await h.updates.installAfterStop(true)).toBe(false);
    expect(h.updater.quitAndInstall).not.toHaveBeenCalled();
  });

  describe('an AppImage that can no longer be replaced', () => {
    it.each([
      ['its folder', (target: string) => target !== FOLDER],
      ['the file itself', (target: string) => target !== APPIMAGE],
    ])('when %s has become read-only since the download does not call the install, says so, and the app quits as usual', async (_name, readOnly) => {
      let writes = true;
      const h = await ready({ kind: 'appimage', writable: (target) => writes || readOnly(target) });
      writes = false;
      expect(await h.updates.installAfterStop(true)).toBe(false);
      expect(h.updater.quitAndInstall).not.toHaveBeenCalled();
      expect(h.env.AIM_UPDATE_RESTART_PID).toBeUndefined();
      expect(h.updates.state()).toEqual({ kind: 'available', version: '1.20.4', canInstall: false });
      expect(h.lines.join('\n')).toMatch(/cannot install 1\.20\.4 itself.*not writable|not writable.*cannot install 1\.20\.4/);
      expect(await h.updates.installAfterStop(false)).toBe(false);
    });

    it('is looked at right before the install: a copy that is still replaceable installs', async () => {
      const h = await ready({ kind: 'appimage' });
      h.writable.mockClear();
      expect(await h.updates.installAfterStop(true)).toBe(true);
      // Looked at before the file is put in place and again right before the install, since a copy takes time: only the AppImage and its folder, each time.
      expect([...new Set(h.writable.mock.calls.map(([target]) => target))].sort()).toEqual([APPIMAGE, FOLDER].sort());
      expect(h.updater.quitAndInstall).toHaveBeenCalledTimes(1);
    });

    it('is not asked of the installer, which has no file of its own to replace', async () => {
      const h = await ready({ kind: 'installer' });
      expect(await h.updates.installAfterStop(true)).toBe(true);
      expect(h.writable).not.toHaveBeenCalled();
    });
  });

  it('an install that throws is logged, clears the variable and says it did not install, so the app quits as usual', async () => {
    const h = await ready();
    h.updater.quitAndInstall.mockImplementation(() => {
      throw new Error('spawn EACCES');
    });
    expect(await h.updates.installAfterStop(true)).toBe(false);
    expect(h.env.AIM_UPDATE_RESTART_PID).toBeUndefined();
    expect(h.lines.join('\n')).toMatch(/install.*failed.*spawn EACCES/);
  });

  it('an error the updater reports while it installs is only logged: no retry is planned for an app that is quitting', async () => {
    const h = await ready();
    await h.updates.installAfterStop(true);
    const timers = h.timers.length;
    h.emit('error', new Error('no downloaded file'));
    expect(h.updates.state()).toEqual({ kind: 'ready', version: '1.20.4' });
    expect(h.timers).toHaveLength(timers);
    expect(h.lines.join('\n')).toMatch(/install.*no downloaded file/);
  });

  it('does not call the install again after one that threw', async () => {
    const h = await ready();
    h.updater.quitAndInstall.mockImplementationOnce(() => {
      throw new Error('spawn EACCES');
    });
    await h.updates.installAfterStop(true);
    expect(await h.updates.installAfterStop(true)).toBe(false);
    expect(h.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });
});

describe('an AppImage update that cannot be moved into place safely', () => {
  const STAGED = `${COPY}/AIM-1.20.4-x86_64.AppImage`;
  const ENOSPC = Object.assign(new Error('ENOSPC: no space left on device, copyfile'), { code: 'ENOSPC' });

  /** An update that is downloaded on an AppImage, with the disk as `disk` says. */
  async function readyAppImage(disk: DiskOptions = {}, options: Options = {}) {
    const h = setup({ kind: 'appimage', script: { check: { version: '1.20.4' } }, disk, ...options });
    await h.begin();
    expect(h.updates.state().kind).toBe('ready');
    return h;
  }

  /** What the person is told, and the one thing AIM does about it: the old file is not touched, nothing is installed, the state leaves ready, the staging folder is gone and a new check is planned. */
  function expectRefused(h: Awaited<ReturnType<typeof readyAppImage>>, reason: RegExp): void {
    expect(h.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(h.env.AIM_UPDATE_RESTART_PID).toBeUndefined();
    expect(h.disk.entries.has(APPIMAGE)).toBe(true);
    expect(h.disk.entries.has(COPY)).toBe(false);
    const state = h.updates.state();
    expect(state).toMatchObject({ kind: 'failed', what: 'update' });
    expect(state.kind === 'failed' ? state.message : '').toMatch(reason);
    expect(h.pending().map((timer) => timer.ms)).toEqual([RETRY_AFTER_MS]);
  }

  it('a downloaded file that is gone at the stop: the old file stays, no install starts, the person is told, the next check tries again', async () => {
    const h = await readyAppImage();
    h.disk.entries.delete(DOWNLOADED);
    expect(await h.updates.installAfterStop(true)).toBe(false);
    expectRefused(h, /downloaded file is gone/);
    expect(h.lines.join('\n')).toMatch(/1\.20\.4 is not installed: .*not there any more/);
    h.script.check = { version: '1.20.4' };
    h.disk.entries.set(DOWNLOADED, { size: SIZE, regular: true });
    await h.fire();
    expect(h.updates.state()).toEqual({ kind: 'ready', version: '1.20.4' });
  });

  it('a downloaded file of the wrong size is not installed either, and is not moved', async () => {
    const h = await readyAppImage();
    h.disk.entries.set(DOWNLOADED, { size: SIZE - 1, regular: true });
    expect(await h.updates.installAfterStop(false)).toBe(false);
    expectRefused(h, /not the size it should be/);
    expect(h.disk.calls).toEqual([]);
  });

  it('a download that is not a file is not installed', async () => {
    const h = await readyAppImage();
    h.disk.entries.set(DOWNLOADED, { size: SIZE, regular: false });
    expect(await h.updates.installAfterStop(true)).toBe(false);
    expectRefused(h, /not a file/);
  });

  it('an update whose event named no file is not installed', async () => {
    const h = setup({ kind: 'appimage', script: { check: { version: '1.20.4' } } });
    h.updater.downloadUpdate.mockImplementationOnce(() => {
      h.emit('update-downloaded', { version: '1.20.4' });
      return Promise.resolve();
    });
    await h.begin();
    expect(h.updates.state().kind).toBe('ready');
    expect(await h.updates.installAfterStop(true)).toBe(false);
    expectRefused(h, /lost track/);
  });

  it('a rename that works moves nothing but the one file: nothing is copied, the updater is given the staged file, and the folder is removed after the install', async () => {
    const h = await readyAppImage();
    let seen: { file: string; staged: FileFacts | undefined; cache: boolean; oldFile: boolean } | undefined;
    h.updater.quitAndInstall.mockImplementation(() => {
      seen = { file: h.moving.file, staged: h.disk.entries.get(h.moving.file), cache: h.disk.entries.has(DOWNLOADED), oldFile: h.disk.entries.has(APPIMAGE) };
      h.disk.entries.delete(h.moving.file);
    });
    expect(await h.updates.installAfterStop(true)).toBe(true);
    expect(seen).toEqual({ file: STAGED, staged: { size: SIZE, regular: true }, cache: false, oldFile: true });
    expect(h.disk.calls.filter((call) => call.startsWith('copy'))).toEqual([]);
    expect(h.disk.calls).toContain(`rename ${DOWNLOADED} ${STAGED}`);
    expect(h.updater.quitAndInstall).toHaveBeenCalledExactlyOnceWith(true, true);
    expect(h.env.AIM_UPDATE_RESTART_PID).toBe('4242');
    expect(h.disk.entries.has(COPY)).toBe(false);
    // The rename already took the download out of the cache: there is nothing to remove from it.
    expect(h.disk.calls).not.toContain(`remove ${DOWNLOADED}`);
    expect(h.lines.join('\n')).not.toMatch(/update cache/);
  });

  it('a rename that fails with EXDEV (another mount, even with one device number): the whole file is copied instead, and the updater is given the copy', async () => {
    const h = await readyAppImage({ renameFails: 'EXDEV', free: SIZE * 2 });
    let seen: { file: string; staged: FileFacts | undefined; oldFile: boolean } | undefined;
    h.updater.quitAndInstall.mockImplementation(() => {
      seen = { file: h.moving.file, staged: h.disk.entries.get(h.moving.file), oldFile: h.disk.entries.has(APPIMAGE) };
      // The updater's install moves the staged file into the old AppImage's place.
      h.disk.entries.delete(h.moving.file);
    });
    expect(await h.updates.installAfterStop(true)).toBe(true);
    expect(h.disk.calls).toContain(`copy ${DOWNLOADED} ${STAGED}`);
    expect(seen).toEqual({ file: STAGED, staged: { size: SIZE, regular: true }, oldFile: true });
    expect(h.disk.entries.has(COPY)).toBe(false);
    // The updater's move took the staged copy into place, so the download in its cache is not needed any more.
    expect(h.disk.entries.has(DOWNLOADED)).toBe(false);
    expect(h.lines).toContain('aim: update: removed the downloaded 1.20.4 from the update cache');
  });

  it('an install that leaves the staged copy in place keeps the download: nothing was moved into place', async () => {
    const h = await readyAppImage({ renameFails: 'EXDEV', free: SIZE * 2 });
    expect(await h.updates.installAfterStop(true)).toBe(true);
    expect(h.disk.entries.has(DOWNLOADED)).toBe(true);
    expect(h.disk.calls).not.toContain(`remove ${DOWNLOADED}`);
    expect(h.lines.join('\n')).not.toMatch(/update cache/);
  });

  it('a download that is already gone from the update cache is not removed and nothing is said about it', async () => {
    const h = await readyAppImage({ renameFails: 'EXDEV', free: SIZE * 2 });
    h.updater.quitAndInstall.mockImplementation(() => {
      h.disk.entries.delete(h.moving.file);
      h.disk.entries.delete(DOWNLOADED);
    });
    expect(await h.updates.installAfterStop(true)).toBe(true);
    expect(h.disk.calls).not.toContain(`remove ${DOWNLOADED}`);
    expect(h.lines.join('\n')).not.toMatch(/update cache/);
  });

  // The real updater catches an install error itself, so a throw is a stand-in: what holds in practice is that a failed install leaves the staged file where it was (the case above).
  it('an install that fails after the copy keeps the download, even when the staged copy is gone', async () => {
    const h = await readyAppImage({ renameFails: 'EXDEV', free: SIZE * 2 });
    h.updater.quitAndInstall.mockImplementation(() => {
      h.disk.entries.delete(h.moving.file);
      throw new Error('the updater could not install');
    });
    expect(await h.updates.installAfterStop(true)).toBe(false);
    expect(h.disk.entries.has(DOWNLOADED)).toBe(true);
    expect(h.lines.join('\n')).not.toMatch(/update cache/);
  });

  it('a download that cannot be removed from the update cache is logged and the install goes on', async () => {
    const h = await readyAppImage({ renameFails: 'EXDEV', free: SIZE * 2 });
    const remove = h.disk.files.remove;
    h.disk.files.remove = (target) => {
      if (target === DOWNLOADED) throw new Error('EBUSY: resource busy or locked');
      remove(target);
    };
    h.updater.quitAndInstall.mockImplementation(() => {
      h.disk.entries.delete(h.moving.file);
    });
    expect(await h.updates.installAfterStop(true)).toBe(true);
    expect(h.disk.entries.has(DOWNLOADED)).toBe(true);
    expect(h.lines).toContain('aim: update: could not remove the downloaded 1.20.4 from the update cache: EBUSY: resource busy or locked');
    expect(h.lines.join('\n')).not.toMatch(/install of .* failed/);
  });

  it('a rename that fails with EXDEV and too little room: the copy is not tried, nothing is installed, the person is told', async () => {
    const h = await readyAppImage({ renameFails: 'EXDEV', free: SIZE - 1 });
    expect(await h.updates.installAfterStop(true)).toBe(false);
    expectRefused(h, /no room/);
    expect(h.disk.calls.filter((call) => call.startsWith('copy'))).toEqual([]);
  });

  it('a copy that fails for lack of space: the old file stays, the staging folder is gone, no install starts, the person is told', async () => {
    const h = await readyAppImage({ renameFails: 'EXDEV', copyFails: ENOSPC });
    expect(await h.updates.installAfterStop(true)).toBe(false);
    expectRefused(h, /no room/);
    expect(h.disk.calls).toContain(`remove ${COPY}`);
    expect(h.updater.installFrom).not.toHaveBeenCalled();
    expect(h.lines.join('\n')).toMatch(/ENOSPC/);
  });

  it('a copy that is refused for want of permission: the old file stays and the person is told', async () => {
    const h = await readyAppImage({ renameFails: 'EXDEV', copyFails: Object.assign(new Error('EACCES: permission denied, copyfile'), { code: 'EACCES' }) });
    expect(await h.updates.installAfterStop(false)).toBe(false);
    expectRefused(h, /may not write/);
  });

  it('a rename that is refused for want of permission is not retried as a copy', async () => {
    const h = await readyAppImage({ renameFails: 'EACCES' });
    expect(await h.updates.installAfterStop(false)).toBe(false);
    expectRefused(h, /may not write/);
    expect(h.disk.calls.filter((call) => call.startsWith('copy'))).toEqual([]);
  });

  it('a copy that is cut short without an error: not installed, the staging folder is removed', async () => {
    const h = await readyAppImage({ renameFails: 'EXDEV', free: SIZE * 2, copyBytes: SIZE - 5 });
    expect(await h.updates.installAfterStop(true)).toBe(false);
    expectRefused(h, /could not copy/);
  });

  it('an updater that cannot be pointed at another file: nothing is moved, nothing is installed, the person is told', async () => {
    const h = await readyAppImage({}, { noInstallFrom: true });
    expect(await h.updates.installAfterStop(true)).toBe(false);
    expectRefused(h, /cannot be told which file/);
    expect(h.disk.calls).toEqual([]);
    expect(h.disk.entries.has(DOWNLOADED)).toBe(true);
    expect(h.lines.join('\n')).not.toMatch(/update cache/);
  });

  it('the installer has no file of its own to replace: the file is not asked about', async () => {
    const h = setup({ kind: 'installer', script: { check: { version: '1.20.4' } }, disk: { download: false } });
    await h.begin();
    expect(await h.updates.installAfterStop(true)).toBe(true);
    expect(h.updater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(h.disk.calls).toEqual([]);
  });

  describe('Restart to update', () => {
    it('a downloaded file that is gone: AIM is not stopped, the state says why, the old file stays', async () => {
      const h = await readyAppImage();
      h.disk.entries.delete(DOWNLOADED);
      await h.updates.act();
      expect(h.requestStop).not.toHaveBeenCalled();
      expectRefused(h, /downloaded file is gone/);
    });

    it('a folder that has become read-only: AIM is not stopped and the release page is the way', async () => {
      let writes = true;
      const h = await readyAppImage({}, { writable: () => writes });
      writes = false;
      await h.updates.act();
      expect(h.requestStop).not.toHaveBeenCalled();
      expect(h.updates.state()).toEqual({ kind: 'available', version: '1.20.4', canInstall: false });
      expect(h.disk.calls).toEqual([]);
    });

    it('a copy that fails: AIM is never stopped, says why, and the staging folder is gone', async () => {
      const h = await readyAppImage({ renameFails: 'EXDEV', copyFails: ENOSPC });
      await h.updates.act();
      expect(h.requestStop).not.toHaveBeenCalled();
      expectRefused(h, /no room/);
      expect(h.disk.calls).toContain(`remove ${COPY}`);
    });

    it('too little room for the copy: AIM is not stopped', async () => {
      const h = await readyAppImage({ renameFails: 'EXDEV', free: 10 });
      await h.updates.act();
      expect(h.requestStop).not.toHaveBeenCalled();
      expectRefused(h, /no room/);
    });

    it('a staging that works: AIM is asked to stop, and the install after the stop moves the staged file without staging again', async () => {
      const h = await readyAppImage({ renameFails: 'EXDEV', free: SIZE * 2 });
      await h.updates.act();
      expect(h.requestStop).toHaveBeenCalledExactlyOnceWith('update-restart');
      expect(h.updater.quitAndInstall).not.toHaveBeenCalled();
      const staged = h.disk.calls.length;
      expect(h.disk.entries.get(STAGED)).toEqual({ size: SIZE, regular: true });
      let moved = '';
      h.updater.quitAndInstall.mockImplementation(() => {
        moved = h.moving.file;
      });
      expect(await h.updates.installAfterStop(true)).toBe(true);
      expect(moved).toBe(STAGED);
      expect(h.disk.calls.slice(staged)).toEqual([`remove ${COPY}`]);
      expect(h.updater.quitAndInstall).toHaveBeenCalledExactlyOnceWith(true, true);
    });

    it('a staged file that has gone by the time AIM has stopped: not installed, the person is told', async () => {
      const h = await readyAppImage();
      await h.updates.act();
      h.disk.entries.delete(STAGED);
      expect(await h.updates.installAfterStop(true)).toBe(false);
      expectRefused(h, /downloaded file is gone/);
    });

    it('a stop that was cancelled leaves the staged file for the next try, and the end of the app removes it', async () => {
      const h = await readyAppImage();
      await h.updates.act();
      await h.updates.act();
      expect(h.disk.calls.filter((call) => call.startsWith('rename'))).toHaveLength(1);
      expect(h.disk.entries.has(STAGED)).toBe(true);
      h.updates.dispose();
      expect(h.disk.entries.has(COPY)).toBe(false);
    });
  });

  describe('while the copy runs (the main process goes on answering)', () => {
    const held = () => readyAppImage({ renameFails: 'EXDEV', free: SIZE * 2, holdCopy: true });
    const copies = (h: Awaited<ReturnType<typeof held>>): string[] => h.disk.calls.filter((call) => call.startsWith('copy'));

    it('says the update is being prepared, logs when the copy began and ended with the time it took, and is ready again, with the stop asked for only then', async () => {
      const h = await held();
      const pressed = h.updates.act();
      expect(h.updates.state()).toEqual({ kind: 'preparing', version: '1.20.4' });
      expect(h.requestStop).not.toHaveBeenCalled();
      h.advance(7000);
      h.disk.finishCopy();
      await pressed;
      expect(h.updates.state()).toEqual({ kind: 'ready', version: '1.20.4' });
      expect(h.requestStop).toHaveBeenCalledExactlyOnceWith('update-restart');
      const log = h.lines.join('\n');
      expect(log).toMatch(/getting 1\.20\.4 ready next to the AppImage/);
      expect(log).toMatch(/1\.20\.4 is ready next to the AppImage: copied in 7000 ms/);
    });

    it('a second press while the copy is pending resolves at once and starts nothing', async () => {
      const h = await held();
      const first = h.updates.act();
      await h.updates.act();
      expect(copies(h)).toHaveLength(1);
      expect(h.requestStop).not.toHaveBeenCalled();
      h.disk.finishCopy();
      await first;
      expect(h.requestStop).toHaveBeenCalledExactlyOnceWith('update-restart');
      expect(copies(h)).toHaveLength(1);
    });

    it('a check that comes while the copy is pending starts nothing', async () => {
      const h = await held();
      const pressed = h.updates.act();
      await h.updates.check();
      expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(1);
      h.disk.finishCopy();
      await pressed;
    });

    it('a quit while the copy is pending waits for that copy and installs from the staged file, with no second staging', async () => {
      const h = await held();
      let moved = '';
      h.updater.quitAndInstall.mockImplementation(() => {
        moved = h.moving.file;
      });
      const pressed = h.updates.act();
      const quit = h.updates.installAfterStop(false);
      expect(quit).toBeInstanceOf(Promise);
      expect(h.updater.quitAndInstall).not.toHaveBeenCalled();
      h.disk.finishCopy();
      expect(await quit).toBe(true);
      await pressed;
      expect(moved).toBe(STAGED);
      // The press that began the staging does not ask for a stop of its own once the quit has taken the staged file.
      expect(h.requestStop).not.toHaveBeenCalled();
      expect(copies(h)).toHaveLength(1);
      expect(h.disk.calls.filter((call) => call.startsWith('makeFolder'))).toHaveLength(1);
      expect(h.updater.quitAndInstall).toHaveBeenCalledExactlyOnceWith(true, false);
      expect(h.disk.entries.has(COPY)).toBe(false);
    });

    it('a copy that rejects while a quit waits: the quit goes on with no install, and the old file stays', async () => {
      const h = await held();
      const pressed = h.updates.act();
      const quit = h.updates.installAfterStop(false);
      h.disk.failCopy(ENOSPC);
      expect(await quit).toBe(false);
      await pressed;
      expectRefused(h, /no room/);
      expect(h.requestStop).not.toHaveBeenCalled();
    });

    it('the end of the app while the copy is pending waits for it, then removes the staging folder', async () => {
      const h = await held();
      const pressed = h.updates.act();
      h.updates.dispose();
      expect(h.disk.entries.has(COPY)).toBe(true);
      h.disk.finishCopy();
      await pressed;
      await flush();
      expect(h.disk.entries.has(COPY)).toBe(false);
      expect(h.disk.entries.has(APPIMAGE)).toBe(true);
      expect(h.requestStop).not.toHaveBeenCalled();
    });

    it('the end of the app that comes while a quit waits for the copy does not take the staged file from the install', async () => {
      const h = await held();
      const quit = h.updates.installAfterStop(false);
      h.updates.dispose();
      h.disk.finishCopy();
      expect(await quit).toBe(true);
      await flush();
      expect(h.updater.quitAndInstall).toHaveBeenCalledTimes(1);
      expect(h.disk.entries.has(COPY)).toBe(false);
    });

    // The order of a real quit: the server stops, the install is asked, the shell ends (and tells the updater so) at once, the copy finishes, the updater installs and reports the new
    // name of the AppImage, and only then is the updater let go. The menu entry and the start entry must still follow that name.
    it('a quit that waited for the copy: the new name the updater reports after the end of the app still moves the entries, and the updater is let go after', async () => {
      const h = await held();
      const renamed = `${FOLDER}/AIM-1.20.4-x86_64.AppImage`;
      h.updater.quitAndInstall.mockImplementation(() => h.emit('appimage-filename-updated', renamed));
      const quit = h.updates.installAfterStop(false);
      h.updates.dispose();
      h.disk.finishCopy();
      expect(await quit).toBe(true);
      await flush();
      expect(h.repoint).toHaveBeenCalledExactlyOnceWith(renamed);
      // Let go once the install was asked: nothing is heard any more.
      h.emit('appimage-filename-updated', `${FOLDER}/other.AppImage`);
      h.emit('error', new Error('late'));
      expect(h.repoint).toHaveBeenCalledTimes(1);
      expect(h.updates.state().kind).toBe('ready');
    });

    it('a quit that finds the update staged already (nothing to wait for): the new name still moves the entries, and the updater is let go at once', async () => {
      const h = await held();
      const renamed = `${FOLDER}/AIM-1.20.4-x86_64.AppImage`;
      h.updater.quitAndInstall.mockImplementation(() => h.emit('appimage-filename-updated', renamed));
      const pressed = h.updates.act();
      h.disk.finishCopy();
      await pressed;
      expect(await h.updates.installAfterStop(false)).toBe(true);
      h.updates.dispose();
      expect(h.repoint).toHaveBeenCalledExactlyOnceWith(renamed);
      h.emit('appimage-filename-updated', `${FOLDER}/other.AppImage`);
      expect(h.repoint).toHaveBeenCalledTimes(1);
    });

    it('a quit with automatic updates off while a restart\'s copy runs waits for the copy and removes it: no partial file is left on the card, and nothing is installed', async () => {
      const h = await held();
      h.setAutoUpdate(false);
      const pressed = h.updates.act();
      const quit = h.updates.installAfterStop(false);
      expect(quit).toBeInstanceOf(Promise);
      expect(h.disk.entries.has(COPY)).toBe(true);
      h.disk.finishCopy();
      expect(await quit).toBe(false);
      await pressed;
      expect(h.disk.entries.has(COPY)).toBe(false);
      expect(h.disk.entries.has(APPIMAGE)).toBe(true);
      expect(h.updater.quitAndInstall).not.toHaveBeenCalled();
      expect(h.lines.join('\n')).toMatch(/stays ready: automatic updates are off/);
    });

    it('the same quit when the copy fails: the quit goes on, and nothing is left', async () => {
      const h = await held();
      h.setAutoUpdate(false);
      const pressed = h.updates.act();
      const quit = h.updates.installAfterStop(false);
      h.disk.failCopy(ENOSPC);
      expect(await quit).toBe(false);
      await pressed;
      expect(h.disk.entries.has(COPY)).toBe(false);
    });

    it('an error the updater reports while the copy runs is a failure, and the finished copy is removed', async () => {
      const h = await held();
      const pressed = h.updates.act();
      h.emit('error', new Error('boom'));
      h.disk.finishCopy();
      await pressed;
      expect(h.updates.state()).toMatchObject({ kind: 'failed' });
      expect(h.disk.entries.has(COPY)).toBe(false);
      expect(h.requestStop).not.toHaveBeenCalled();
    });
  });

  describe('a quit that installs', () => {
    it('stages after the stop, and a failure there quits with the old file whole', async () => {
      const h = await readyAppImage({ renameFails: 'EXDEV', copyFails: ENOSPC });
      expect(await h.updates.installAfterStop(false)).toBe(false);
      expectRefused(h, /no room/);
    });
  });
});


describe('the feed override of a test', () => {
  const accepted = ['http://127.0.0.1:8123/feed', 'http://localhost:8123/', 'http://[::1]:8123/feed/', 'http://127.0.0.1/'];
  it.each(accepted)('takes %s, before the first check', async (url) => {
    const h = setup({ env: { AIM_UPDATE_FEED: url } });
    h.updater.checkForUpdates.mockImplementationOnce(() => {
      expect(h.updater.setFeedURL).toHaveBeenCalledTimes(1);
      return Promise.resolve(null);
    });
    await h.begin();
    // Single ranges, as the GitHub provider of a real release asks for them: the test feed proves the same partial download.
    expect(h.updater.setFeedURL).toHaveBeenCalledExactlyOnceWith({ provider: 'generic', url, useMultipleRangeRequest: false });
    expect(h.lines.join('\n')).toContain(`AIM_UPDATE_FEED: the release is looked for at ${new URL(url).origin}`);
    expect.hasAssertions();
  });

  const refused = [
    ['https on loopback', 'https://127.0.0.1:8123/feed'],
    ['a host that is not this computer', 'http://updates.example.com/feed'],
    ['a name that only starts like loopback', 'http://127.0.0.1.example.com/feed'],
    ['the wildcard address', 'http://0.0.0.0:8123/feed'],
    ['a file address', 'file:///tmp/feed'],
    ['text that is no address', 'not an address'],
    ['an address of another machine', 'http://192.168.1.20:8123/feed'],
  ] as const;
  it.each(refused)('ignores %s and says so', async (_name, url) => {
    const h = setup({ env: { AIM_UPDATE_FEED: url } });
    await h.begin();
    expect(h.updater.setFeedURL).not.toHaveBeenCalled();
    expect(h.lines.join('\n')).toMatch(/AIM_UPDATE_FEED.*ignored/);
    // The check still goes on, against the release the app was built with.
    expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('says nothing about a variable that is not set or is blank', async () => {
    for (const env of [{}, { AIM_UPDATE_FEED: '' }, { AIM_UPDATE_FEED: '  ' }]) {
      const h = setup({ env });
      await h.begin();
      expect(h.updater.setFeedURL).not.toHaveBeenCalled();
      expect(h.lines.join('\n')).not.toContain('AIM_UPDATE_FEED');
    }
  });

  it('does not log the address a refused value held', async () => {
    const h = setup({ env: { AIM_UPDATE_FEED: 'http://user:secret-token@example.com/feed' } });
    await h.begin();
    expect(h.lines.join('\n')).not.toContain('secret-token');
  });
});

describe('the test switch that acts once', () => {
  it('restarts to update by itself when the update is ready', async () => {
    const h = setup({ env: { AIM_UPDATE_TEST_ACT: '1' }, script: { check: { version: '1.20.4' } } });
    await h.begin();
    expect(h.requestStop).toHaveBeenCalledExactlyOnceWith('update-restart');
  });

  it('acts once only, even when the update becomes ready again', async () => {
    const h = setup({ env: { AIM_UPDATE_TEST_ACT: '1' }, script: { check: { version: '1.20.4' } } });
    await h.begin();
    h.emit('update-downloaded', { version: '1.20.4' });
    await flush();
    expect(h.requestStop).toHaveBeenCalledTimes(1);
  });

  it('does not act on an update that is only offered', async () => {
    const h = setup({ autoUpdate: false, env: { AIM_UPDATE_TEST_ACT: '1' }, script: { check: { version: '1.20.4' } } });
    await h.begin();
    expect(h.requestStop).not.toHaveBeenCalled();
  });

  it.each([undefined, '', '0', 'true', 'yes', 'QUIT', 'restart'])('does nothing for %j', async (value) => {
    const h = setup({ env: { AIM_UPDATE_TEST_ACT: value }, script: { check: { version: '1.20.4' } } });
    await h.begin();
    expect(h.requestStop).not.toHaveBeenCalled();
  });

  it.each(['0', 'true', 'yes', 'QUIT', 'restart', ' 1 '])('says that %j is refused, without the value, once, when the updater starts', async (value) => {
    const h = setup({ env: { AIM_UPDATE_TEST_ACT: value }, script: { check: { version: '1.20.4' } } });
    await h.begin();
    const said = h.lines.filter((line) => line.includes('AIM_UPDATE_TEST_ACT'));
    expect(said).toEqual(['aim: update: AIM_UPDATE_TEST_ACT ignored: it is not a value the switch takes']);
    expect(said.join('')).not.toContain(value.trim());
  });

  it.each([undefined, '', '1', 'quit'])('says nothing about %j', async (value) => {
    const h = setup({ env: { AIM_UPDATE_TEST_ACT: value }, script: { check: { version: '1.20.4' } } });
    await h.begin();
    expect(h.lines.filter((line) => line.includes('ignored'))).toEqual([]);
  });

  describe('quit', () => {
    it("stops as the person's Quit does when the update is ready, once", async () => {
      const h = setup({ env: { AIM_UPDATE_TEST_ACT: 'quit' }, script: { check: { version: '1.20.4' } } });
      await h.begin();
      expect(h.requestStop).toHaveBeenCalledExactlyOnceWith('quit');
      expect(h.updater.quitAndInstall).not.toHaveBeenCalled();
      h.emit('update-downloaded', { version: '1.20.4' });
      await flush();
      expect(h.requestStop).toHaveBeenCalledTimes(1);
    });

    it('then installs without a restart when automatic updates are on', async () => {
      const h = setup({ env: { AIM_UPDATE_TEST_ACT: 'quit' }, script: { check: { version: '1.20.4' } } });
      await h.begin();
      expect(await h.updates.installAfterStop(false)).toBe(true);
      expect(h.updater.quitAndInstall).toHaveBeenCalledExactlyOnceWith(true, false);
    });

    it('then installs nothing when automatic updates are off: the update was only downloaded by the person', async () => {
      const h = setup({ autoUpdate: false, env: { AIM_UPDATE_TEST_ACT: 'quit' }, script: { check: { version: '1.20.4' } } });
      await h.begin();
      expect(h.requestStop).not.toHaveBeenCalled();
      await h.updates.act();
      expect(h.updates.state().kind).toBe('ready');
      expect(h.requestStop).toHaveBeenCalledExactlyOnceWith('quit');
      expect(await h.updates.installAfterStop(false)).toBe(false);
      expect(h.updater.quitAndInstall).not.toHaveBeenCalled();
    });

    it('does not act on an update that is only offered, or on one this copy cannot install', async () => {
      const offered = setup({ autoUpdate: false, env: { AIM_UPDATE_TEST_ACT: 'quit' }, script: { check: { version: '1.20.4' } } });
      await offered.begin();
      expect(offered.requestStop).not.toHaveBeenCalled();
      const zip = setup({ kind: 'zip', env: { AIM_UPDATE_TEST_ACT: 'quit' }, script: { check: { version: '1.20.4' } } });
      await zip.begin();
      expect(zip.requestStop).not.toHaveBeenCalled();
    });

    it('is not honoured when the updater is off', async () => {
      const h = setup({ kind: 'unpacked', env: { AIM_UPDATE_TEST_ACT: 'quit' }, script: { check: { version: '1.20.4' } } });
      await h.begin();
      expect(h.requestStop).not.toHaveBeenCalled();
    });
  });
});

describe('the AppImage that is renamed', () => {
  it('re-points both entries with the new path, at once, from the updater\'s own event', async () => {
    const h = setup({ kind: 'appimage', script: { check: { version: '1.20.4' } } });
    await h.begin();
    const renamed = '/home/anna/Applications/AIM-1.20.4-x86_64.AppImage';
    h.emit('appimage-filename-updated', renamed);
    expect(h.repoint).toHaveBeenCalledExactlyOnceWith(renamed);
    expect(h.lines.join('\n')).toContain(renamed);
  });

  it('is never held up by a re-point that fails: the failure is logged and the install goes on', async () => {
    const h = setup({ kind: 'appimage', repointThrows: true });
    await h.begin();
    expect(() => h.emit('appimage-filename-updated', '/home/anna/AIM-2.AppImage')).not.toThrow();
    expect(h.lines.join('\n')).toMatch(/re-point.*read-only/);
  });

  it.each([undefined, '', 42, null])('ignores an event that carries %j', async (value) => {
    const h = setup({ kind: 'appimage' });
    await h.begin();
    h.emit('appimage-filename-updated', value);
    expect(h.repoint).not.toHaveBeenCalled();
  });
});

describe('dispose', () => {
  it('cancels the timer and removes the listeners, and later calls do nothing', async () => {
    const h = setup();
    await h.begin();
    expect(h.listenerCount()).toBeGreaterThan(0);
    h.updates.dispose();
    expect(h.pending()).toEqual([]);
    expect(h.listenerCount()).toBe(0);
    await h.updates.check();
    expect(h.updater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('a check that ends after it makes no timer', async () => {
    const gate = Promise.withResolvers<void>();
    const h = setup({ script: { holdCheck: gate.promise } });
    h.updates.start();
    await flush();
    h.updates.dispose();
    gate.resolve();
    await flush();
    expect(h.pending()).toEqual([]);
  });

  it('can be called twice, and before start', () => {
    const h = setup();
    h.updates.dispose();
    expect(() => h.updates.dispose()).not.toThrow();
  });
});

describe('the log', () => {
  it('says each step in a line of its own, in AIM\'s words', async () => {
    const h = setup({ kind: 'appimage', script: { check: { version: '1.20.4' }, download: { progress: [50, 100] } } });
    await h.begin();
    await h.updates.act();
    await h.updates.installAfterStop(true);
    expect(h.lines.every((line) => line.startsWith('aim: update: '))).toBe(true);
    const text = h.lines.join('\n');
    expect(text).toMatch(/appimage/);
    expect(text).toMatch(/checking/);
    expect(text).toMatch(/1\.20\.4 is available/);
    expect(text).toMatch(/downloading 1\.20\.4/);
    expect(text).toMatch(/1\.20\.4 is ready/);
    expect(text).toMatch(/restart/);
    expect(text).toMatch(/installing 1\.20\.4/);
  });

  it('says a check that found nothing, and a failure', async () => {
    const quiet = setup();
    await quiet.begin();
    expect(quiet.lines.join('\n')).toMatch(/no update/);
    const failing = setup({ script: { check: new Error('offline') } });
    await failing.begin();
    expect(failing.lines.join('\n')).toMatch(/failed: offline/);
  });

  it('is not made to fail by a state listener that throws', async () => {
    const h = setup();
    const broken = createUpdates({
      kind: 'installer',
      updater: h.updater,
      settings: () => ({ autoUpdate: true }),
      requestStop: vi.fn(),
      writable: () => true,
      files: h.disk.files,
      repoint: vi.fn(),
      openExternal: vi.fn(),
      setTimer: () => () => undefined,
      now: () => 1,
      log: (line) => h.lines.push(line),
      onState: () => {
        throw new Error('the window is gone');
      },
      env: {},
      pid: 1,
    });
    broken.start();
    await flush();
    expect(broken.state().kind).toBe('idle');
    expect(h.lines.join('\n')).toMatch(/window is gone/);
  });
});

describe('what electron-updater says in its own words', () => {
  it('goes to the log with its level, as one line each', () => {
    const lines: string[] = [];
    const logger = updaterLogger((line) => lines.push(line));
    logger.info('Checking for update');
    logger.warn('a retry');
    logger.error(new Error('sha512 checksum mismatch'));
    expect(lines).toEqual(['aim: update: updater: Checking for update', 'aim: update: updater: warning: a retry', 'aim: update: updater: error: sha512 checksum mismatch']);
  });

  it('puts a message that has several lines on one', () => {
    const lines: string[] = [];
    updaterLogger((line) => lines.push(line)).info('first\nsecond\r\nthird');
    expect(lines).toEqual(['aim: update: updater: first second third']);
  });
});
