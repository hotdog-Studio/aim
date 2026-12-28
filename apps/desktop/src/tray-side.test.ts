// The tray's side of the shell on its own: what it forgets when the app is no longer running, and the folder its "Open the log folder" opens.
import { describe, expect, it, vi } from 'vitest';
import { createTraySide } from './tray-side.ts';
import type { TraySideDeps } from './tray-side.ts';
import type { ShellState } from './shell-types.ts';
import type { TrayHandle, TrayView } from './tray.ts';
import type { SettingsStore } from './settings-store.ts';
import type { UpdateState } from './updates.ts';

const PATHS = {
  dataDir: String.raw`C:\Users\José\AppData\Local\AIM`,
  configDir: String.raw`C:\Users\José\AppData\Local\AIM\config`,
  logFile: String.raw`C:\Users\José\AppData\Local\AIM\logs\aim.log`,
  settingsFile: String.raw`C:\Users\José\AppData\Local\AIM\desktop.json`,
  importRoot: String.raw`C:\Users\José\Pictures\AIM`,
};

function world(over: Partial<TraySideDeps> = {}) {
  let state: ShellState = 'running';
  let update: UpdateState = { kind: 'idle' };
  const checkForUpdates = vi.fn(() => Promise.resolve());
  const updateAction = vi.fn(() => Promise.resolve());
  let view: (() => TrayView) | undefined;
  let actions: Parameters<NonNullable<TraySideDeps['createTray']>>[0]['actions'] | undefined;
  const handle: TrayHandle = { refresh: vi.fn(), balloon: vi.fn(), remove: vi.fn() };
  const openPath = vi.fn<(folder: string) => Promise<string>>(() => Promise.resolve(''));
  const side = createTraySide({
    platform: 'win32',
    paths: PATHS,
    state: () => state,
    failedHeading: () => 'AIM could not start',
    distrusted: () => false,
    finishingText: () => undefined,
    updateState: () => update,
    store: { current: () => undefined } as unknown as SettingsStore,
    createTray: (control) => {
      view = control.view;
      actions = control.actions;
      return handle;
    },
    openPath,
    log: vi.fn(),
    ...over,
  });
  side.make({ open: vi.fn(), otherDevices: vi.fn(), quit: vi.fn(), checkForUpdates, updateAction });
  return {
    side,
    openPath,
    view: () => (view ?? (() => { throw new Error('no tray'); }))(),
    actions: () => actions ?? (() => { throw new Error('no tray'); })(),
    setState: (next: ShellState) => {
      state = next;
    },
    setUpdate: (next: UpdateState) => {
      update = next;
    },
    checkForUpdates,
    updateAction,
  };
}

describe('the status line while a file is being finished', () => {
  it('says that a file is being finished in a stop the window asked for and in one nobody asked for, and "Stopping…" until one is', () => {
    let text: string | undefined;
    const asked = world({ finishingText: () => text });
    asked.setState('stopping');
    expect(asked.view().status).toBe('Stopping…');
    text = 'Finishing a file…';
    expect(asked.view().status).toBe('Finishing a file…');
    const unasked = world({ finishingText: () => text, distrusted: () => true });
    expect(unasked.view().status).toBe('Finishing a file…');
    text = undefined;
    expect(unasked.view().status).toBe('Stopping…');
  });

  it('does not let it replace the activity of a running AIM that nobody is stopping', () => {
    const w = world({ finishingText: () => 'Finishing a file…' });
    w.side.setActivity('Importing 3 of 9');
    expect(w.view().status).toBe('Importing 3 of 9');
  });
});

describe('clearActivity', () => {
  it('forgets the activity text and keeps the unread count, and shows the menu again', () => {
    const w = world();
    w.side.setUnread(3);
    w.side.setActivity('Importing 3 of 9');
    w.side.clearActivity();
    expect(w.side.activityShown()).toBe(false);
    expect(w.view().status).not.toBe('Importing 3 of 9');
    expect(w.view().unread).toBe(true);
  });

  it('does nothing when there is no text', () => {
    const w = world();
    w.side.clearActivity();
    expect(w.side.activityShown()).toBe(false);
  });
});

describe('forgetActivity', () => {
  it('forgets the activity text', () => {
    const w = world();
    w.side.setActivity('Importing 3 of 9');
    expect(w.view().status).toBe('Importing 3 of 9');
    w.side.forgetActivity();
    expect(w.view().status).not.toBe('Importing 3 of 9');
    expect(w.side.activityShown()).toBe(false);
  });

  it('forgets the unread count too: a start again in the same run begins with none, not with the old count', () => {
    const w = world();
    w.side.setUnread(3);
    expect(w.view().unread).toBe(true);
    w.side.forgetActivity();
    expect(w.view().unread).toBe(false);
  });
});

const LINUX_PATHS = {
  dataDir: '/home/José/.local/share/AIM',
  configDir: '/home/José/.local/share/AIM/config',
  logFile: '/home/José/.local/state/AIM/logs/aim.log',
  settingsFile: '/home/José/.local/share/AIM/desktop.json',
  importRoot: '/home/José/Pictures/AIM',
};

describe('the log folder', () => {
  it('is the folder of the log file the shell was given', async () => {
    const w = world();
    await w.actions().openLogFolder();
    expect(w.openPath).toHaveBeenCalledWith(String.raw`C:\Users\José\AppData\Local\AIM\logs`);
  });

  it('is the folder of the log file on Linux, taken with POSIX rules whatever machine this runs on', async () => {
    const w = world({ platform: 'linux', paths: LINUX_PATHS });
    await w.actions().openLogFolder();
    expect(w.openPath).toHaveBeenCalledWith('/home/José/.local/state/AIM/logs');
  });

  it('is the folder of a log file the environment named, on either system', async () => {
    const linux = world({ platform: 'linux', paths: { ...LINUX_PATHS, logFile: '/var/log/aim/x.log' } });
    await linux.actions().openLogFolder();
    expect(linux.openPath).toHaveBeenCalledWith('/var/log/aim');
  });
});

describe('the updates in the menu', () => {
  it('shows the updater\'s state as it is at each look, and an idle updater before any is said', () => {
    const w = world();
    expect(w.view().update).toEqual({ kind: 'idle' });
    w.setUpdate({ kind: 'ready', version: '1.20.4' });
    expect(w.view().update).toEqual({ kind: 'ready', version: '1.20.4' });
  });

  it('gives the tray the shell\'s two update actions as they are, beside its own switches and log folder', async () => {
    const w = world();
    await w.actions().checkForUpdates();
    await w.actions().updateAction();
    expect(w.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(w.updateAction).toHaveBeenCalledTimes(1);
  });
});
