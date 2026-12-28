// The shell and start at sign-in: a start the sign-in entry made (`--hidden`) stays in the tray, the system's entry is read once
// at each start so the setting says what is real, and every change of the switch makes the entry follow. The shell, its server, window, tray and
// the start entry's control are the fakes of shell-harness.ts.
import { describe, expect, it, vi } from 'vitest';
import { autostartControl, ENTRY_NAME } from './autostart.ts';
import type { LoginItemChange } from './autostart.ts';
import { APP_USER_MODEL_ID } from './notify.ts';
import { ServerStartError } from './server.ts';
import { SettingsRefusedError } from './ipc.ts';
import { DEFAULT_SETTINGS } from './settings.ts';
import { START_ENTRY_REFUSED, START_ENTRY_REFUSED_LINUX } from './texts.ts';
import { flush, harness, running } from '../test/shell-harness.ts';
import type { Options } from '../test/shell-harness.ts';
import { APPROVED_ON, createLoginRegistry } from '../test/login-registry.ts';

type Harness = ReturnType<typeof harness>;

/** The number of times the window was shown (`reveal`) and hidden (`hide`). */
const shown = (h: Harness): number => h.window.reveal.mock.calls.length;

describe('a start with --hidden', () => {
  it('makes the window without showing it, treats it as hidden from the start and loads the page all the same', async () => {
    const h = await running({ tray: true, startHidden: true });
    expect(h.windowOptions).toEqual([{ hidden: true }]);
    expect(shown(h)).toBe(0);
    expect(h.shell.windowHidden()).toBe(true);
    expect(h.shell.state()).toBe('running');
    expect(h.events).toContain('loadApp');
  });

  it('says nothing: no notification (the first-hide hint is for a close that hides the window)', async () => {
    const h = await running({ tray: true, startHidden: true });
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.file().trayHintShown).toBe(false);
  });

  it('is shown by the tray\'s Open AIM like a window hidden by a close', async () => {
    const h = await running({ tray: true, startHidden: true });
    h.trayActions().open();
    expect(shown(h)).toBe(1);
    expect(h.shell.windowHidden()).toBe(false);
  });

  it('a close of the window after it was shown hides it again, with the hint, as any other', async () => {
    const h = await running({ tray: true, startHidden: true });
    h.trayActions().open();
    expect(h.handlers().mayClose()).toBe(false);
    await flush();
    expect(h.window.hide).toHaveBeenCalledTimes(1);
    expect(h.notify).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the system gives no tray', { trayThrows: true }],
    ['the shell has no tray at all', {}],
  ] as Array<[string, Options]>)('shows the window when there is no way in through a tray (%s)', async (_name, options) => {
    const h = await running({ ...options, startHidden: true });
    expect(h.windowOptions).toEqual([{ hidden: true }]);
    expect(shown(h)).toBe(1);
    expect(h.shell.windowHidden()).toBe(false);
  });

  it('a failed start shows the window with the failed page, hidden start or not', async () => {
    const h = harness({ tray: true, startHidden: true });
    void h.shell.start();
    await flush();
    expect(shown(h)).toBe(0);
    h.server.fail(new ServerStartError('exited', 'x', 2));
    await flush();
    expect(h.window.showFailure).toHaveBeenCalledTimes(1);
    expect(shown(h)).toBe(1);
    expect(h.shell.windowHidden()).toBe(false);
  });

  it('a server that ends by itself while nobody looked shows the window with the failed page', async () => {
    const h = await running({ tray: true, startHidden: true });
    h.server.exit(7);
    await flush();
    expect(h.window.showFailure).toHaveBeenCalledTimes(1);
    expect(shown(h)).toBe(1);
  });

  it('shows the window when "Show the window at sign-in" is on: made hidden, shown once the settings are read, not hidden afterwards', async () => {
    const h = await running({ tray: true, startHidden: true, saved: { ...DEFAULT_SETTINGS, startAtSignIn: true, showWindowAtSignIn: true } });
    expect(h.windowOptions).toEqual([{ hidden: true }]);
    expect(shown(h)).toBe(1);
    expect(h.shell.windowHidden()).toBe(false);
    expect(h.shell.state()).toBe('running');
  });

  it("stays in the tray when \"Show the window at sign-in\" is on but \"Start when I sign in\" is off (a hand-made AIM.exe --hidden is not a sign-in start)", async () => {
    const h = await running({ tray: true, startHidden: true, saved: { ...DEFAULT_SETTINGS, startAtSignIn: false, showWindowAtSignIn: true } });
    expect(shown(h)).toBe(0);
    expect(h.shell.windowHidden()).toBe(true);
  });

  it('stays in the tray when the switch is off, as before', async () => {
    const h = await running({ tray: true, startHidden: true, saved: { ...DEFAULT_SETTINGS, startAtSignIn: true, showWindowAtSignIn: false } });
    expect(shown(h)).toBe(0);
    expect(h.shell.windowHidden()).toBe(true);
  });

  it('shows the window of a hidden start once: a window the user hid again afterwards stays hidden', async () => {
    const h = await running({ tray: true, startHidden: true, saved: { ...DEFAULT_SETTINGS, startAtSignIn: true, showWindowAtSignIn: true } });
    expect(shown(h)).toBe(1);
    expect(h.handlers().mayClose()).toBe(false);
    await flush();
    expect(h.shell.windowHidden()).toBe(true);
    expect(shown(h)).toBe(1);
  });

  it("a start that was not the sign-in entry's ignores the switch: the window is shown by its options, nothing more is asked of it", async () => {
    const h = await running({ tray: true, startHidden: false, saved: { ...DEFAULT_SETTINGS, showWindowAtSignIn: true } });
    expect(h.windowOptions).toEqual([{ hidden: false }]);
    expect(shown(h)).toBe(0);
  });

  it("a second launch with --hidden keeps today's behaviour whatever the switch says: nothing is shown", async () => {
    const h = await running({ tray: true, startHidden: true, saved: { ...DEFAULT_SETTINGS, showWindowAtSignIn: false } });
    h.shell.secondInstance(['AIM.exe', '--hidden']);
    await flush();
    expect(shown(h)).toBe(0);
    const on = await running({ tray: true, startHidden: false, saved: { ...DEFAULT_SETTINGS, showWindowAtSignIn: true } });
    on.shell.secondInstance(['AIM.exe', '--hidden']);
    await flush();
    expect(shown(on)).toBe(0);
  });

  it('a start without --hidden shows the window as before (nothing is asked of it but its options)', async () => {
    const h = await running({ tray: true, startHidden: false });
    expect(h.windowOptions).toEqual([{ hidden: false }]);
    expect(shown(h)).toBe(0);
    expect(h.shell.windowHidden()).toBe(false);
    const plain = await running({ tray: true });
    expect(plain.windowOptions).toEqual([{ hidden: false }]);
  });

  it('Quit from the tray works as it does for a window that a close hid', async () => {
    const h = await running({ tray: true, startHidden: true });
    void h.trayActions().quit();
    await flush();
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(1);
  });
});

describe('a second launch', () => {
  it('with --hidden while AIM runs shows nothing and changes nothing: the window stays hidden', async () => {
    const h = await running({ tray: true, startHidden: true });
    h.shell.secondInstance(['AIM.exe', '--hidden']);
    await flush();
    expect(shown(h)).toBe(0);
    expect(h.shell.windowHidden()).toBe(true);
    expect(h.shell.state()).toBe('running');
    expect(h.server.stop).not.toHaveBeenCalled();
  });

  it('with --hidden while the window is shown leaves it shown and does not hide it', async () => {
    const h = await running({ tray: true });
    h.shell.secondInstance(['AIM.exe', '--hidden']);
    expect(shown(h)).toBe(0);
    expect(h.window.hide).not.toHaveBeenCalled();
    expect(h.shell.windowHidden()).toBe(false);
  });

  it('without --hidden shows the window, hidden or not', async () => {
    const h = await running({ tray: true, startHidden: true });
    h.shell.secondInstance(['AIM.exe']);
    expect(shown(h)).toBe(1);
    expect(h.shell.windowHidden()).toBe(false);
    h.shell.secondInstance();
    expect(shown(h)).toBe(2);
  });

  it('with --quit asks AIM to quit, --hidden or not: quitting wins', async () => {
    const h = await running({ tray: true, startHidden: true });
    h.shell.secondInstance(['AIM.exe', '--hidden', '--quit']);
    await flush();
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    expect(shown(h)).toBe(0);
  });

  it('an argument after -- is data: a second launch whose only --hidden is after it shows the window', async () => {
    const h = await running({ tray: true, startHidden: true });
    h.shell.secondInstance(['AIM.exe', '--', '--hidden']);
    expect(shown(h)).toBe(1);
  });
});

describe('the start reads the system\'s start entry', () => {
  /** A running shell whose file says `stored` for the switch and whose system holds `entry`. */
  const startedWith = (stored: boolean, entry: boolean | null, extra: Options = {}) =>
    running({ tray: true, saved: { webPort: 8000, workerPort: 8001, startAtSignIn: stored, showWindowAtSignIn: false, openOnCard: true, otherDevices: false, trayHintShown: false, menuEntry: true, menuEntryWritten: false, autoUpdate: true, keepAwake: true }, autostart: { entry }, ...extra });

  it('an entry that is there while the switch says off: the switch becomes on, and the entry is not touched', async () => {
    const h = await startedWith(false, true);
    expect(h.file().startAtSignIn).toBe(true);
    expect(h.trayView().startAtSignIn).toBe(true);
    expect(h.autostart.apply).not.toHaveBeenCalled();
  });

  it('no entry while the switch says on (an entry removed by hand): the switch becomes off, and nothing is written to the system', async () => {
    const h = await startedWith(true, false);
    expect(h.file().startAtSignIn).toBe(false);
    expect(h.trayView().startAtSignIn).toBe(false);
    expect(h.autostart.apply).not.toHaveBeenCalled();
  });

  it('an entry and a switch that agree change nothing', async () => {
    for (const both of [true, false]) {
      const h = await startedWith(both, both);
      expect(h.file().startAtSignIn).toBe(both);
      expect(h.writeSettings).not.toHaveBeenCalled();
      expect(h.autostart.apply).not.toHaveBeenCalled();
    }
  });

  it('is read once per start, after the settings and before the server', async () => {
    const h = await startedWith(false, false);
    expect(h.autostart.sync).toHaveBeenCalledTimes(1);
    expect(h.events.indexOf('autostart:sync')).toBeLessThan(h.events.indexOf('startServer'));
  });

  it('a state that cannot be read changes nothing, is logged, and the start goes on', async () => {
    const failure = new Error('the registry cannot be read');
    const h = await startedWith(true, true, { autostart: { entry: false, syncFails: failure } });
    expect(h.log).toHaveBeenCalledWith(failure);
    expect(h.file().startAtSignIn).toBe(true);
    expect(h.writeSettings).not.toHaveBeenCalled();
    expect(h.shell.state()).toBe('running');
  });

  it('an unpackaged run (nothing read) only stores the switch: the file is as it was', async () => {
    const h = await startedWith(true, null);
    expect(h.file().startAtSignIn).toBe(true);
    expect(h.writeSettings).not.toHaveBeenCalled();
    expect(h.shell.state()).toBe('running');
  });

  it('a shell with no start entry at all stores the switch and nothing else', async () => {
    const h = await running({ tray: true });
    await h.trayActions().setSwitch('startAtSignIn', true);
    await flush();
    expect(h.file().startAtSignIn).toBe(true);
    expect(h.log).not.toHaveBeenCalled();
  });

  it('a switch changed in the first moments is the user\'s later word: the start\'s read does not undo it, and the entry follows it', async () => {
    const h = harness({ tray: true, autostart: { entry: false } });
    const read = Promise.withResolvers<boolean>();
    h.autostart.sync.mockImplementationOnce(() => read.promise);
    const started = h.shell.start();
    await flush();
    await h.trayActions().setSwitch('startAtSignIn', true);
    await flush();
    expect(h.file().startAtSignIn).toBe(true);
    read.resolve(false);
    h.server.up();
    await started;
    await flush();
    expect(h.file().startAtSignIn).toBe(true);
    expect(h.autostart.apply).toHaveBeenCalledExactlyOnceWith(true);
    expect(h.entry.is).toBe(true);
  });
});

describe('a change of the switch makes the entry follow', () => {
  it('the tray\'s item acts at once, on and off', async () => {
    const h = await running({ tray: true, autostart: { entry: false } });
    await h.trayActions().setSwitch('startAtSignIn', true);
    await flush();
    expect(h.autostart.apply).toHaveBeenLastCalledWith(true);
    expect(h.entry.is).toBe(true);
    await h.trayActions().setSwitch('startAtSignIn', false);
    await flush();
    expect(h.autostart.apply).toHaveBeenLastCalledWith(false);
    expect(h.entry.is).toBe(false);
  });

  it('the page\'s setSettings acts the same', async () => {
    const h = await running({ tray: true, autostart: { entry: false } });
    await h.pageSettings().update({ startAtSignIn: true });
    await flush();
    expect(h.autostart.apply).toHaveBeenCalledExactlyOnceWith(true);
    expect(h.trayView().startAtSignIn).toBe(true);
  });

  it('another setting, or the same value again, asks nothing of the entry', async () => {
    const h = await running({ tray: true, autostart: { entry: false } });
    await h.pageSettings().update({ openOnCard: false });
    await h.pageSettings().update({ startAtSignIn: false });
    await h.trayActions().setSwitch('startAtSignIn', false);
    h.handlers().mayClose();
    await flush();
    expect(h.autostart.apply).not.toHaveBeenCalled();
  });

  it('is still told to the settings hook', async () => {
    const h = await running({ tray: true, autostart: { entry: false } });
    await h.pageSettings().update({ startAtSignIn: true });
    await flush();
    expect(h.settingsSaved).toHaveBeenLastCalledWith(expect.objectContaining({ startAtSignIn: true }), expect.objectContaining({ startAtSignIn: false }));
  });

  it('two changes in a row reach the system one after the other, in order, never together', async () => {
    const h = await running({ tray: true, autostart: { entry: false } });
    const first = Promise.withResolvers<void>();
    let open = 0;
    let most = 0;
    h.autostart.apply.mockImplementation(async (on: boolean) => {
      h.events.push(`autostart:apply:${on}`);
      open++;
      most = Math.max(most, open);
      if (on) await first.promise;
      open--;
      h.entry.is = on;
    });
    await h.trayActions().setSwitch('startAtSignIn', true);
    await h.trayActions().setSwitch('startAtSignIn', false);
    await flush();
    expect(h.autostart.apply).toHaveBeenCalledTimes(1);
    first.resolve();
    await flush();
    expect(h.autostart.apply.mock.calls.map(([on]) => on)).toEqual([true, false]);
    expect(most).toBe(1);
    expect(h.entry.is).toBe(false);
  });
});

describe('a change the system refuses', () => {
  const refusal = new Error('the registry refused');

  it('is logged, and the switch is stored back as what is real, in the file, in the menu and for the page', async () => {
    const h = await running({ tray: true, autostart: { entry: false, applyFails: refusal } });
    await h.trayActions().setSwitch('startAtSignIn', true);
    await flush();
    expect(h.log).toHaveBeenCalledWith(refusal);
    expect(h.file().startAtSignIn).toBe(false);
    expect(h.trayView().startAtSignIn).toBe(false);
    await expect(h.pageSettings().read()).resolves.toMatchObject({ startAtSignIn: false });
  });

  it('cannot loop: the system is asked once and the write-back asks nothing of it', async () => {
    const h = await running({ tray: true, autostart: { entry: false, applyFails: refusal } });
    await expect(h.pageSettings().update({ startAtSignIn: true })).rejects.toThrow(START_ENTRY_REFUSED);
    await flush();
    await flush();
    expect(h.autostart.apply).toHaveBeenCalledTimes(1);
    // The start's replacing read; what is real after the refusal is found out by the read that changes nothing.
    expect(h.autostart.sync).toHaveBeenCalledTimes(1);
    expect(h.autostart.read).toHaveBeenCalledTimes(1);
    expect(h.file().startAtSignIn).toBe(false);
  });

  it('a switch that could not be turned off stays on, as the system still has the entry', async () => {
    const h = await running({ tray: true, autostart: { entry: true, applyFails: refusal } });
    expect(h.file().startAtSignIn).toBe(true);
    await h.trayActions().setSwitch('startAtSignIn', false);
    await flush();
    expect(h.file().startAtSignIn).toBe(true);
    expect(h.trayView().startAtSignIn).toBe(true);
    expect(h.autostart.apply).toHaveBeenCalledTimes(1);
  });

  it('when what is real cannot be read either, the switch goes back to what it was', async () => {
    const h = await running({ tray: true, autostart: { entry: false, applyFails: refusal } });
    h.autostart.read.mockRejectedValueOnce(new Error('cannot read it either'));
    await h.trayActions().setSwitch('startAtSignIn', true);
    await flush();
    expect(h.file().startAtSignIn).toBe(false);
    expect(h.autostart.apply).toHaveBeenCalledTimes(1);
  });

  it('a refused off whose read-back throws too stores back what the entry was last known to be: still on, as the start found it', async () => {
    const h = await running({ tray: true, autostart: { entry: true, applyFails: refusal, readFails: new Error('cannot read it either') } });
    expect(h.file().startAtSignIn).toBe(true);
    await h.trayActions().setSwitch('startAtSignIn', false);
    await flush();
    expect(h.autostart.apply).toHaveBeenCalledTimes(1);
    expect(h.autostart.read).toHaveBeenCalledTimes(1);
    expect(h.log).toHaveBeenCalledWith(refusal);
    expect(h.file().startAtSignIn).toBe(true);
    expect(h.trayView().startAtSignIn).toBe(true);
  });

  it('a write-back that fails is logged and ends there', async () => {
    const h = await running({ tray: true, autostart: { entry: false, applyFails: refusal } });
    h.holdWrites(false);
    await h.trayActions().setSwitch('startAtSignIn', true);
    h.breakWrites(true);
    await flush();
    expect(h.log).toHaveBeenCalledWith(expect.objectContaining({ message: 'disk full' }));
    expect(h.autostart.apply).toHaveBeenCalledTimes(1);
  });

  it('finds out what is real by a read that changes nothing: it never writes a new entry that would bring a refused off back as on', async () => {
    const h = await running({ tray: true, autostart: { entry: true, applyFails: refusal } });
    await h.trayActions().setSwitch('startAtSignIn', false);
    await flush();
    expect(h.autostart.read).toHaveBeenCalledTimes(1);
    // Only the start's read may replace an entry; the one after the refusal did not.
    expect(h.autostart.sync).toHaveBeenCalledTimes(1);
    expect(h.file().startAtSignIn).toBe(true);
  });

  it('does not undo the later word of the user: on, off, on with the first refused ends on, in the file and in the system', async () => {
    const h = await running({ tray: true, autostart: { entry: false } });
    const first = Promise.withResolvers<void>();
    h.autostart.apply.mockImplementationOnce((on: boolean) => {
      h.events.push(`autostart:apply:${on}`);
      return first.promise;
    });
    await h.trayActions().setSwitch('startAtSignIn', true);
    await h.trayActions().setSwitch('startAtSignIn', false);
    await h.trayActions().setSwitch('startAtSignIn', true);
    first.reject(refusal);
    await flush();
    await flush();
    expect(h.log).toHaveBeenCalledWith(refusal);
    expect(h.file().startAtSignIn).toBe(true);
    expect(h.entry.is).toBe(true);
    expect(h.trayView().startAtSignIn).toBe(true);
    // The refused one, then the retry of the last click; the click in between asked for what the system already had.
    expect(h.autostart.apply.mock.calls.map(([on]) => on)).toEqual([true, true]);
  });

  it('a refusal that is the last word is still stored back, whatever came before it', async () => {
    const h = await running({ tray: true, autostart: { entry: false, applyFails: refusal } });
    await h.trayActions().setSwitch('startAtSignIn', true);
    await h.trayActions().setSwitch('startAtSignIn', false);
    await h.trayActions().setSwitch('startAtSignIn', true);
    await flush();
    await flush();
    expect(h.file().startAtSignIn).toBe(false);
    expect(h.entry.is).toBe(false);
  });

  it('the next change after a refusal is tried again', async () => {
    const h = await running({ tray: true, autostart: { entry: false, applyFails: refusal } });
    await h.trayActions().setSwitch('startAtSignIn', true);
    await flush();
    h.entry.applyFails = undefined;
    await h.trayActions().setSwitch('startAtSignIn', true);
    await flush();
    expect(h.autostart.apply).toHaveBeenCalledTimes(2);
    expect(h.entry.is).toBe(true);
    expect(h.file().startAtSignIn).toBe(true);
  });
});

describe("the page's settings calls and the start entry", () => {
  const stored = (startAtSignIn: boolean) => ({ ...DEFAULT_SETTINGS, startAtSignIn });

  it('read the real entry, changing nothing: a switch turned off in Task Manager reads as off, and the file and the tray say so', async () => {
    const h = await running({ tray: true, saved: stored(true), autostart: { entry: true } });
    h.entry.is = false;
    await expect(h.pageSettings().read()).resolves.toMatchObject({ startAtSignIn: false });
    expect(h.file().startAtSignIn).toBe(false);
    expect(h.trayView().startAtSignIn).toBe(false);
    expect(h.autostart.apply).not.toHaveBeenCalled();
  });

  it('read an entry that was made outside the app as on', async () => {
    const h = await running({ tray: true, saved: stored(false), autostart: { entry: false } });
    h.entry.is = true;
    await expect(h.pageSettings().read()).resolves.toMatchObject({ startAtSignIn: true });
    expect(h.file().startAtSignIn).toBe(true);
    expect(h.autostart.apply).not.toHaveBeenCalled();
  });

  it('read the file as it is when the entry cannot be read (an unpackaged run, or a registry that fails), and log the failure', async () => {
    const unread = await running({ tray: true, saved: stored(true), autostart: { entry: null } });
    await expect(unread.pageSettings().read()).resolves.toMatchObject({ startAtSignIn: true });
    expect(unread.writeSettings).not.toHaveBeenCalled();
    const failure = new Error('the registry cannot be read');
    const failing = await running({ tray: true, saved: stored(true), autostart: { entry: true, readFails: failure } });
    await expect(failing.pageSettings().read()).resolves.toMatchObject({ startAtSignIn: true });
    expect(failing.log).toHaveBeenCalledWith(failure);
    const none = await running({ tray: true, saved: stored(true) });
    await expect(none.pageSettings().read()).resolves.toMatchObject({ startAtSignIn: true });
  });

  it('answer a change of the switch only after the entry has followed it', async () => {
    const gate = Promise.withResolvers<void>();
    const h = await running({ tray: true, autostart: { entry: false, applyGate: gate.promise } });
    let answered = false;
    const change = h.pageSettings().update({ startAtSignIn: true }).then((settings) => {
      answered = true;
      return settings;
    });
    await flush();
    expect(h.autostart.apply).toHaveBeenCalledExactlyOnceWith(true);
    expect(answered).toBe(false);
    gate.resolve();
    await expect(change).resolves.toMatchObject({ startAtSignIn: true });
    expect(h.entry.is).toBe(true);
  });

  it('refuse a change the system refused, with a sentence, and leave the switch as the system has it, in the file and in the tray', async () => {
    const h = await running({ tray: true, autostart: { entry: false, applyFails: new Error('access denied') } });
    const failed = await h.pageSettings().update({ startAtSignIn: true }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failed).toBeInstanceOf(SettingsRefusedError);
    expect((failed as Error).message).toBe(START_ENTRY_REFUSED);
    expect(h.file().startAtSignIn).toBe(false);
    expect(h.trayView().startAtSignIn).toBe(false);
    await expect(h.pageSettings().read()).resolves.toMatchObject({ startAtSignIn: false });
  });

  it('refuse a change the system refused on Linux with a sentence that names no Windows thing', async () => {
    const h = await running({ platform: 'linux', tray: true, autostart: { entry: false, applyFails: new Error('access denied') } });
    const failed = await h.pageSettings().update({ startAtSignIn: true }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failed).toBeInstanceOf(SettingsRefusedError);
    expect((failed as Error).message).toBe(START_ENTRY_REFUSED_LINUX);
    expect((failed as Error).message).not.toMatch(/windows|task manager/i);
    expect(h.file().startAtSignIn).toBe(false);
  });

  it('refuse a switch-off the system refused, and the switch stays on', async () => {
    const h = await running({ tray: true, saved: stored(true), autostart: { entry: true, applyFails: new Error('access denied') } });
    await expect(h.pageSettings().update({ startAtSignIn: false })).rejects.toThrow(START_ENTRY_REFUSED);
    expect(h.file().startAtSignIn).toBe(true);
  });

  it('do not ask the entry about a change of another switch, and answer it at once', async () => {
    const h = await running({ tray: true, autostart: { entry: false } });
    await expect(h.pageSettings().update({ openOnCard: false })).resolves.toMatchObject({ openOnCard: false });
    await expect(h.pageSettings().update({ showWindowAtSignIn: true })).resolves.toMatchObject({ showWindowAtSignIn: true });
    expect(h.autostart.apply).not.toHaveBeenCalled();
  });

  it("do not undo a change that is still being followed: a read made meanwhile waits for the entry's step and then says the new state", async () => {
    const gate = Promise.withResolvers<void>();
    const h = await running({ tray: true, autostart: { entry: false, applyGate: gate.promise } });
    const change = h.pageSettings().update({ startAtSignIn: true });
    await flush();
    const read = h.pageSettings().read();
    await flush();
    gate.resolve();
    await expect(change).resolves.toMatchObject({ startAtSignIn: true });
    await expect(read).resolves.toMatchObject({ startAtSignIn: true });
    expect(h.file().startAtSignIn).toBe(true);
    expect(h.autostart.apply).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('do not call it a refusal when the call failed but the read-back says the entry is as asked', async () => {
    const failure = new Error('the system said no and kept it');
    const h = await running({ tray: true, autostart: { entry: false, applyFails: failure, applyKeepsOnFail: true } });
    await expect(h.pageSettings().update({ startAtSignIn: true })).resolves.toMatchObject({ startAtSignIn: true });
    expect(h.file().startAtSignIn).toBe(true);
    expect(h.log).toHaveBeenCalledWith(failure);
  });

  it('do not count a refused step that a later change of the switch superseded: the later change is the answer', async () => {
    const gate = Promise.withResolvers<void>();
    const h = await running({ tray: true, autostart: { entry: false, applyFails: new Error('access denied'), applyGate: gate.promise } });
    const first = h.pageSettings().update({ startAtSignIn: true });
    await flush();
    const second = h.pageSettings().update({ startAtSignIn: false });
    await flush();
    gate.resolve();
    await expect(first).resolves.toBeDefined();
    await expect(second).resolves.toMatchObject({ startAtSignIn: false });
    expect(h.file().startAtSignIn).toBe(false);
  });
});

describe('the start reads the entry the installer wrote, through the real control over a registry that does what Electron does', () => {
  const PROGRAM = String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\AIM.exe`;

  it('a first start stores startAtSignIn: true through the shell\'s own store and its follow hook, and never calls set', async () => {
    const registry = createLoginRegistry({ appId: APP_USER_MODEL_ID });
    registry.seedInstaller(PROGRAM);
    const set = vi.fn((change: LoginItemChange) => registry.set(change));
    const control = autostartControl({ login: { set, get: (options) => registry.get(options) }, program: PROGRAM });
    const h = await running({
      tray: true,
      startHidden: true,
      saved: { webPort: 8000, workerPort: 8001, startAtSignIn: false, showWindowAtSignIn: false, openOnCard: true, otherDevices: false, trayHintShown: false, menuEntry: true, menuEntryWritten: false, autoUpdate: true, keepAwake: true },
      autostartControl: control,
    });
    await flush();
    expect(h.file().startAtSignIn).toBe(true);
    expect(h.trayView().startAtSignIn).toBe(true);
    expect(set).not.toHaveBeenCalled();
    expect(h.log).not.toHaveBeenCalled();
    expect(registry.user.runValue(ENTRY_NAME)).toBe(`"${PROGRAM}" --hidden`);
    expect(registry.user.approval(ENTRY_NAME)).toEqual(APPROVED_ON);
  });
});
