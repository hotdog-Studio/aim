// The switch "Let other devices open AIM" and the web that ended, as the shell wires them (design 6.7): the shell's side of Task 228b, on the shell's own harness.
import { describe, expect, it } from 'vitest';
import { flush, harness, running } from '../test/shell-harness.ts';
import { DEFAULT_SETTINGS } from './settings.ts';
import type { StatusLine } from './status-lines.ts';
import {
  OTHER_DEVICES_ASKING,
  OTHER_DEVICES_HIDDEN,
  PROBLEM_LOGIN_OFF,
  PROBLEM_NOT_RUNNING,
  PROBLEM_OFF_NOT_SAVED,
  PROBLEM_REFUSED,
  STOPPING_HEADING,
  TRAY_STATUS_STOPPING,
  declinedSentence,
  STOPPING_UNASKED_DETAIL,
  UNEXPECTED_EXIT_HEADING,
  WEB_ENDED_TEXT,
} from './texts.ts';
import { WEB_ENDED_EXIT } from './server.ts';

const held = (address: string, name = 'Ethernet') => ({ address, family: 4 as const, interface: name });
const doorOn = (...members: ReturnType<typeof held>[]): StatusLine => ({ type: 'door', state: 'on', port: 8000, held: members, failed: [] });
const WEB_ENDED: StatusLine = { type: 'web', state: 'ended' };
const STOPPING: StatusLine = { type: 'stopping' };

type Running = Awaited<ReturnType<typeof running>>;
const devices = (h: Running) => h.handlers().otherDevices;

/** Turns the switch on with the user choosing Allow, and the supervisor answering with the door's report. */
async function allowed(h: Running, ...members: ReturnType<typeof held>[]) {
  const call = devices(h).set(true);
  await flush();
  h.answerDevices(true);
  await flush();
  h.say(doorOn(...members));
  return await call;
}

describe('hearing the supervisor', () => {
  it('starts the supervisor with a listener for its status lines and a log for what it drops', async () => {
    const h = await running();
    const given = h.serverDeps();
    expect(given.onStatus).toBeTypeOf('function');
    expect(given.log).toBeTypeOf('function');
    expect(given.webPort).toBe(8000);
  });

  it('does not give the supervisor a variable that begins with AIM_START_: the test seams of the supervisor', async () => {
    const h = await running({ env: { PATH: 'x', AIM_START_CMDS: '[["node","evil.mjs"]]', AIM_START_DOOR_CMD: '["x"]', TZ: 'UTC' } });
    expect(h.serverDeps().env).toMatchObject({ TZ: 'UTC' });
    expect(Object.keys(h.serverDeps().env).filter((name) => name.toUpperCase().startsWith('AIM_START_'))).toEqual([]);
  });

  it('takes no word about the door while AIM is starting, and the page is told AIM is not running', async () => {
    const h = harness();
    void h.shell.start();
    await flush();
    h.say(doorOn(held('10.0.0.2')));
    await expect(h.handlers().otherDevices.get()).resolves.toMatchObject({ addresses: [], problem: PROBLEM_NOT_RUNNING });
  });
});

describe('turning it on', () => {
  it('asks on the window, in front, then stores the switch, sends `lan on` and answers with the addresses once the door has reported', async () => {
    const h = await running();
    h.events.length = 0;
    const call = devices(h).set(true);
    await flush();
    expect(h.events).toEqual(['reveal', 'askDevices']);
    expect(h.lan).not.toHaveBeenCalled();
    expect(h.file().otherDevices).toBe(false);
    h.answerDevices(true);
    await flush();
    expect(h.file().otherDevices).toBe(true);
    expect(h.lan.mock.calls).toEqual([['on']]);
    h.say(doorOn(held('192.168.0.3'), held('10.1.1.4', 'Wi-Fi')));
    await expect(call).resolves.toEqual({
      on: true,
      port: 8000,
      addresses: [
        { url: 'http://192.168.0.3:8000', interface: 'Ethernet' },
        { url: 'http://10.1.1.4:8000', interface: 'Wi-Fi' },
      ],
      nameUrl: 'http://anna-pc:8000',
      warnings: [],
      problem: null,
    });
    await expect(devices(h).get()).resolves.toMatchObject({ on: true, port: 8000 });
  });

  it('stores it through the settings store, with the other settings as they were', async () => {
    const h = await running({ saved: { ...DEFAULT_SETTINGS, startAtSignIn: true, webPort: 8000 } });
    await allowed(h, held('10.0.0.2'));
    expect(h.file()).toEqual({ ...DEFAULT_SETTINGS, startAtSignIn: true, otherDevices: true });
  });

  it('keeps off on Keep off: nothing is stored or sent, and the window stays as it was', async () => {
    const h = await running({ tray: true });
    h.events.length = 0;
    const call = devices(h).set(true);
    await flush();
    expect(h.events).toEqual(['reveal', 'askDevices']);
    h.answerDevices(false);
    await expect(call).resolves.toMatchObject({ on: false, problem: null });
    expect(h.file().otherDevices).toBe(false);
    expect(h.lan).not.toHaveBeenCalled();
    expect(h.events).not.toContain('hide');
  });

  it('refuses a second call while the question is open, and for a minute after Keep off, by the shell\'s own clock', async () => {
    const h = await running();
    const first = devices(h).set(true);
    await flush();
    await expect(devices(h).set(true)).rejects.toThrow(OTHER_DEVICES_ASKING);
    expect(h.openDeviceQuestions()).toBe(1);
    h.answerDevices(false);
    await first;
    // The wall clock does not end it, and the clock that cannot go backwards does.
    h.advance(10 * 60_000);
    h.advanceMonotonic(59_999);
    await expect(devices(h).set(true)).rejects.toThrow(declinedSentence(1));
    h.advanceMonotonic(1);
    const again = devices(h).set(true);
    await flush();
    expect(h.openDeviceQuestions()).toBe(1);
    h.answerDevices(false);
    await again;
  });

  it('asks only while the window is shown: a call from a hidden window is refused, with no question and without showing the window', async () => {
    const h = await running({ tray: true });
    h.handlers().mayClose();
    await flush();
    expect(h.shell.windowHidden()).toBe(true);
    h.events.length = 0;
    await expect(devices(h).set(true)).rejects.toThrow(OTHER_DEVICES_HIDDEN);
    expect(h.openDeviceQuestions()).toBe(0);
    expect(h.events).toEqual([]);
    expect(h.shell.windowHidden()).toBe(true);
    h.shell.reveal();
    const call = devices(h).set(true);
    await flush();
    expect(h.openDeviceQuestions()).toBe(1);
    h.answerDevices(false);
    await call;
  });

  it('does not ask for five seconds after a reveal that a page call caused, and a reveal by the user does not start that wait', async () => {
    const h = await running({ tray: true });
    h.handlers().mayClose();
    await flush();
    expect(h.shell.windowHidden()).toBe(true);
    // A card is plugged in: the page asks the shell to show the window, which is on by default.
    h.handlers().page.deviceAttached();
    expect(h.shell.windowHidden()).toBe(false);
    await expect(devices(h).set(true)).rejects.toThrow(OTHER_DEVICES_HIDDEN);
    expect(h.openDeviceQuestions()).toBe(0);
    h.advanceMonotonic(4_999);
    await expect(devices(h).set(true)).rejects.toThrow(OTHER_DEVICES_HIDDEN);
    h.advanceMonotonic(1);
    const call = devices(h).set(true);
    await flush();
    expect(h.openDeviceQuestions()).toBe(1);
    h.answerDevices(false);
    await call;

    // The tray's Open AIM is the user's own hand: the question is asked at once.
    const own = await running({ tray: true });
    own.handlers().mayClose();
    await flush();
    own.trayActions().open();
    const asked = devices(own).set(true);
    await flush();
    expect(own.openDeviceQuestions()).toBe(1);
    own.answerDevices(false);
    await asked;
  });

  it('counts a window that is already in front as no page-caused reveal, and measures the five seconds on the clock that cannot go backwards', async () => {
    const front = await running({ tray: true, front: true });
    front.handlers().page.deviceAttached();
    const call = devices(front).set(true);
    await flush();
    expect(front.openDeviceQuestions()).toBe(1);
    front.answerDevices(false);
    await call;

    const behind = await running({ tray: true });
    behind.handlers().mayClose();
    await flush();
    behind.handlers().page.deviceAttached();
    // The wall clock moves, the clock that cannot go backwards does not.
    behind.advance(60 * 60_000);
    await expect(devices(behind).set(true)).rejects.toThrow(OTHER_DEVICES_HIDDEN);
  });

  it('counts a question that cannot be shown as Keep off, logs it, and does not start the minute', async () => {
    const h = await running();
    const call = devices(h).set(true);
    await flush();
    h.failDevices(new Error('no window'));
    await expect(call).resolves.toMatchObject({ on: false });
    expect(h.log).toHaveBeenCalledTimes(1);
    expect(h.lan).not.toHaveBeenCalled();
    const next = devices(h).set(true);
    await flush();
    expect(h.openDeviceQuestions()).toBe(1);
    h.answerDevices(false);
    await next;
  });

  it('refuses at once, with no question, when the login is off by the web\'s own test in the environment the server was given', async () => {
    for (const env of [{ PATH: 'x', AIM_AUTH: 'off' }, { PATH: 'x', AIM_USERNAME: '' }]) {
      const h = await running({ env });
      await expect(devices(h).set(true)).rejects.toThrow(PROBLEM_LOGIN_OFF);
      expect(h.openDeviceQuestions()).toBe(0);
      expect(h.lan).not.toHaveBeenCalled();
    }
  });

  it('answers only while AIM is running: not while it starts, stops or has failed', async () => {
    const starting = harness();
    void starting.shell.start();
    await flush();
    await expect(starting.handlers().otherDevices.set(true)).rejects.toThrow(PROBLEM_NOT_RUNNING);
    expect(starting.openDeviceQuestions()).toBe(0);

    const stopping = await running();
    stopping.shell.requestStop();
    await expect(devices(stopping).set(true)).rejects.toThrow(PROBLEM_NOT_RUNNING);
    await expect(devices(stopping).set(false)).rejects.toThrow(PROBLEM_NOT_RUNNING);
    expect(stopping.openDeviceQuestions()).toBe(0);
    expect(stopping.lan).not.toHaveBeenCalled();
  });

  it('does not open the door for an Allow that comes after AIM ended', async () => {
    const h = await running();
    const call = devices(h).set(true);
    await flush();
    h.say(WEB_ENDED);
    h.answerDevices(true);
    await expect(call).rejects.toThrow(PROBLEM_NOT_RUNNING);
    expect(h.lan).not.toHaveBeenCalled();
    expect(h.file().otherDevices).toBe(false);
  });

  it('says AIM could not start listening when the supervisor says nothing for ten seconds, and keeps the switch on', async () => {
    const h = await running();
    const call = devices(h).set(true);
    await flush();
    h.answerDevices(true);
    await flush();
    const wait = h.sleeps.find((timer) => timer.ms === 10_000);
    expect(wait).toBeDefined();
    wait?.end();
    await expect(call).resolves.toMatchObject({ on: true, problem: 'AIM could not start listening for other devices.' });
    h.say(doorOn(held('10.0.0.2')));
    await expect(devices(h).get()).resolves.toMatchObject({ problem: null, addresses: [{ url: 'http://10.0.0.2:8000', interface: 'Ethernet' }] });
  });

  it('shows a refusal of the supervisor as one fixed sentence, and a reason it does not know as the general one', async () => {
    const h = await running();
    const call = devices(h).set(true);
    await flush();
    h.answerDevices(true);
    await flush();
    h.say({ type: 'door', state: 'refused', reason: 'a reason from a later release' });
    await expect(call).resolves.toMatchObject({ on: true, problem: PROBLEM_REFUSED });
    h.say({ type: 'door', state: 'refused', reason: 'login-off' });
    await expect(devices(h).get()).resolves.toMatchObject({ problem: PROBLEM_LOGIN_OFF });
  });
});

describe('turning it off', () => {
  it('asks nothing: `lan off` is sent, the switch stored as off, and the state is off at once', async () => {
    const h = await running();
    await allowed(h, held('10.0.0.2'));
    h.lan.mockClear();
    await expect(devices(h).set(false)).resolves.toEqual({ on: false, port: null, addresses: [], nameUrl: null, warnings: [], problem: null });
    expect(h.lan.mock.calls).toEqual([['off']]);
    expect(h.file().otherDevices).toBe(false);
    expect(h.openDeviceQuestions()).toBe(0);
  });

  it('closes the door even when the settings file cannot be written: the switch reads off and the state says the off is not saved', async () => {
    const h = await running({ saved: { ...DEFAULT_SETTINGS, otherDevices: true } });
    h.breakWrites(true);
    await expect(devices(h).set(false)).resolves.toEqual({ on: false, port: null, addresses: [], nameUrl: null, warnings: [], problem: PROBLEM_OFF_NOT_SAVED });
    expect(h.lan.mock.calls.at(-1)).toEqual(['off']);
    expect(h.file().otherDevices).toBe(true);
  });

  describe('an off that could not be saved (design 6.7)', () => {
    async function pending() {
      const h = await running({ tray: true, saved: { ...DEFAULT_SETTINGS, otherDevices: true } });
      h.breakWrites(true);
      await devices(h).set(false);
      return h;
    }

    it('is written with the next change of the settings file that works, through the same chain, and the sentence goes', async () => {
      const h = await pending();
      expect(h.file().otherDevices).toBe(true);
      h.breakWrites(false);
      await h.pageSettings().update({ trayHintShown: true });
      await flush();
      expect(h.file()).toMatchObject({ otherDevices: false, trayHintShown: true });
      await expect(devices(h).get()).resolves.toMatchObject({ on: false, problem: null });
    });

    it('is tried when a stop is asked, before the stop is sent, and the stop is sent whether it worked or not', async () => {
      const works = await pending();
      works.breakWrites(false);
      works.shell.requestStop();
      expect(works.server.stop).not.toHaveBeenCalled();
      await flush();
      expect(works.file().otherDevices).toBe(false);
      expect(works.server.stop).toHaveBeenCalledOnce();
      const lastWrite = works.writeSettings.mock.invocationCallOrder.at(-1) ?? Number.POSITIVE_INFINITY;
      expect(lastWrite).toBeLessThan(works.server.stop.mock.invocationCallOrder[0] ?? 0);

      const fails = await pending();
      fails.shell.requestStop();
      await flush();
      expect(fails.file().otherDevices).toBe(true);
      expect(fails.server.stop).toHaveBeenCalledOnce();
    });

    it('does not hold back the stop when the write never returns: the stop line is sent after two seconds, the distrust first', async () => {
      const h = await pending();
      h.breakWrites(false);
      h.holdWrites(true);
      h.events.length = 0;
      h.shell.requestStop();
      expect(h.events[0]).toBe('distrust');
      await flush();
      expect(h.server.stop).not.toHaveBeenCalled();
      const wait = h.sleeps.find((timer) => timer.ms === 2_000);
      expect(wait).toBeDefined();
      wait?.end();
      await flush();
      expect(h.server.stop).toHaveBeenCalledOnce();
    });

    it('sends the stop as soon as the write settles, and cancels the two seconds', async () => {
      const h = await pending();
      h.breakWrites(false);
      h.holdWrites(true);
      h.shell.requestStop();
      await flush();
      expect(h.server.stop).not.toHaveBeenCalled();
      h.releaseWrite();
      await flush();
      expect(h.server.stop).toHaveBeenCalledOnce();
      expect(h.file().otherDevices).toBe(false);
    });

    it('does not quit at the exit while the retry is in flight, and quits when it settles or after two more seconds', async () => {
      const settles = await pending();
      settles.breakWrites(false);
      settles.holdWrites(true);
      settles.shell.requestStop();
      await flush();
      settles.sleeps.find((timer) => timer.ms === 2_000)?.end();
      await flush();
      expect(settles.server.stop).toHaveBeenCalledOnce();
      settles.server.exit(0);
      await flush();
      expect(settles.quits()).toBe(0);
      settles.releaseWrite();
      await flush();
      expect(settles.quits()).toBe(1);
      expect(settles.file().otherDevices).toBe(false);

      const hung = await pending();
      hung.breakWrites(false);
      hung.holdWrites(true);
      hung.shell.requestStop();
      await flush();
      hung.sleeps.find((timer) => timer.ms === 2_000)?.end();
      await flush();
      hung.server.exit(0);
      await flush();
      expect(hung.quits()).toBe(0);
      const second = hung.sleeps.filter((timer) => timer.ms === 2_000)[1];
      expect(second).toBeDefined();
      second?.end();
      await flush();
      expect(hung.quits()).toBe(1);
    });

    it('quits at the exit at once when nothing is pending: the exit changes nothing else', async () => {
      const h = await running();
      h.shell.requestStop();
      h.server.exit(0);
      await flush();
      expect(h.quits()).toBe(1);
      expect(h.sleeps.filter((timer) => timer.ms === 2_000)).toEqual([]);
    });

    it('is tried when the supervisor ends, too', async () => {
      const h = await pending();
      h.breakWrites(false);
      h.server.exit(1);
      await flush();
      expect(h.file().otherDevices).toBe(false);
    });

    it('is dropped when the user turns the switch on again: nothing is written for the off after it', async () => {
      const h = await pending();
      h.breakWrites(false);
      h.shell.reveal();
      const call = devices(h).set(true);
      await flush();
      h.answerDevices(true);
      await flush();
      h.say(doorOn(held('10.0.0.2')));
      await call;
      expect(h.file().otherDevices).toBe(true);
      await h.pageSettings().update({ trayHintShown: true });
      h.shell.requestStop();
      await flush();
      expect(h.file().otherDevices).toBe(true);
    });

    it('what the next start does: opens the door again while the file still says on, and nothing once it says off', async () => {
      const failed = await pending();
      expect((await running({ saved: failed.file() })).lan.mock.calls).toEqual([['on']]);
      failed.breakWrites(false);
      await failed.pageSettings().update({ trayHintShown: true });
      await flush();
      expect((await running({ saved: failed.file() })).lan).not.toHaveBeenCalled();
    });
  });
});

describe('at each start', () => {
  it('sends `lan on`, with no question, once the web is proven and the app loaded, for a switch that is remembered', async () => {
    const h = await running({ saved: { ...DEFAULT_SETTINGS, otherDevices: true } });
    expect(h.lan.mock.calls).toEqual([['on']]);
    expect(h.openDeviceQuestions()).toBe(0);
    expect(h.events.indexOf('askProof')).toBeLessThan(h.events.indexOf('loadApp'));
    h.say(doorOn(held('172.16.5.5', 'Ethernet 2')));
    await expect(devices(h).get()).resolves.toMatchObject({ on: true, addresses: [{ url: 'http://172.16.5.5:8000', interface: 'Ethernet 2' }], nameUrl: 'http://anna-pc:8000' });
  });

  it('sends nothing before the proof: not while the web is starting, and not when the proof fails', async () => {
    const h = harness({ saved: { ...DEFAULT_SETTINGS, otherDevices: true }, proof: 'impostor' });
    const started = h.shell.start();
    await flush();
    expect(h.lan).not.toHaveBeenCalled();
    h.server.up();
    await started;
    await flush();
    expect(h.shell.state()).toBe('failed');
    expect(h.lan).not.toHaveBeenCalled();
  });

  it('sends nothing for a switch that is off, and nothing for the retired key `network`', async () => {
    const off = await running();
    expect(off.lan).not.toHaveBeenCalled();
    const old = await running({ saved: { ...DEFAULT_SETTINGS, ...({ network: true } as object) } });
    expect(old.lan).not.toHaveBeenCalled();
  });

  it('sends nothing when the login is off now, and the state says why', async () => {
    const h = await running({ saved: { ...DEFAULT_SETTINGS, otherDevices: true }, env: { PATH: 'x', AIM_AUTH: 'off' } });
    expect(h.lan).not.toHaveBeenCalled();
    await expect(devices(h).get()).resolves.toMatchObject({ on: true, port: null, addresses: [], problem: PROBLEM_LOGIN_OFF });
  });
});

describe('what the shell forgets', () => {
  it('forgets the door when the state leaves running: a stop, an end of the supervisor, a failure', async () => {
    const stopped = await running({ saved: { ...DEFAULT_SETTINGS, otherDevices: true } });
    stopped.say(doorOn(held('10.0.0.2')));
    expect((await devices(stopped).get()).addresses).toHaveLength(1);
    stopped.shell.requestStop();
    await expect(devices(stopped).get()).resolves.toMatchObject({ addresses: [], port: null, nameUrl: null, problem: PROBLEM_NOT_RUNNING });
    stopped.say(doorOn(held('10.0.0.3')));
    await expect(devices(stopped).get()).resolves.toMatchObject({ addresses: [] });

    const ended = await running({ saved: { ...DEFAULT_SETTINGS, otherDevices: true } });
    ended.say(doorOn(held('10.0.0.2')));
    ended.server.exit(1);
    await flush();
    await expect(devices(ended).get()).resolves.toMatchObject({ addresses: [], problem: PROBLEM_NOT_RUNNING });
  });
});

describe('a web that has ended (design 6.7)', () => {
  it('on the line, while running: the window is distrusted first, the failed page says why, and the tray follows', async () => {
    const h = await running({ tray: true });
    h.events.length = 0;
    h.say(WEB_ENDED);
    expect(h.shell.state()).toBe('failed');
    // Synchronously, before anything is awaited: the distrust, then the page.
    expect(h.events[0]).toBe('distrust');
    expect(h.events).toContain('failure');
    expect(h.window.showFailure).toHaveBeenCalledWith({ heading: UNEXPECTED_EXIT_HEADING, reason: WEB_ENDED_TEXT, log: [] });
    await flush();
    expect(h.window.showFailure).toHaveBeenLastCalledWith({ heading: UNEXPECTED_EXIT_HEADING, reason: WEB_ENDED_TEXT, log: ['the last line'] });
    expect(h.trayView().status).toBe(UNEXPECTED_EXIT_HEADING);
    expect(h.quits()).toBe(0);
  });

  it('the supervisor\'s exit (code 70) then neither replaces the page nor the sentence, and quits nothing', async () => {
    const h = await running();
    h.say(WEB_ENDED);
    await flush();
    const pages = h.window.showFailure.mock.calls.length;
    h.server.exit(WEB_ENDED_EXIT);
    await flush();
    expect(h.window.showFailure).toHaveBeenCalledTimes(pages);
    expect(h.window.showStatus).toHaveBeenCalledTimes(1);
    expect(h.shell.state()).toBe('failed');
    expect(h.quits()).toBe(0);
  });

  it('is code 70, as the supervisor exports it (scripts/start.mjs)', async () => {
    const { pathToFileURL } = await import('node:url');
    const { resolve } = await import('node:path');
    const supervisor = (await import(/* @vite-ignore */ pathToFileURL(resolve(import.meta.dirname, '../../../scripts/start.mjs')).href)) as { WEB_ENDED_EXIT: number };
    expect(WEB_ENDED_EXIT).toBe(supervisor.WEB_ENDED_EXIT);
  });

  it('an exit with code 70 whose line was not heard is the same: the sentence, not "stopped unexpectedly (exit code 70)"', async () => {
    const h = await running();
    h.server.exit(WEB_ENDED_EXIT);
    await flush();
    expect(h.window.showFailure).toHaveBeenLastCalledWith(expect.objectContaining({ reason: WEB_ENDED_TEXT }));
    expect(h.events.indexOf('distrust')).toBeGreaterThan(-1);
  });

  it('another exit while running is still "stopped unexpectedly", and the window is distrusted then too', async () => {
    const h = await running();
    h.server.exit(1);
    await flush();
    expect(h.window.showFailure).toHaveBeenLastCalledWith(expect.objectContaining({ reason: 'AIM stopped unexpectedly (exit code 1).' }));
    expect(h.window.distrust).toHaveBeenCalled();
  });

  it('shows the window when it was hidden, at once', async () => {
    const h = await running({ tray: true });
    h.handlers().mayClose();
    await flush();
    expect(h.shell.windowHidden()).toBe(true);
    h.events.length = 0;
    h.say(WEB_ENDED);
    expect(h.shell.windowHidden()).toBe(false);
    expect(h.events).toContain('reveal');
    expect(h.events.indexOf('distrust')).toBeLessThan(h.events.indexOf('reveal'));
  });

  it('a second line changes nothing: one distrust-driven page, no second one', async () => {
    const h = await running();
    h.say(WEB_ENDED);
    await flush();
    const failures = h.window.showFailure.mock.calls.length;
    h.say(WEB_ENDED);
    h.say(STOPPING);
    await flush();
    expect(h.window.showFailure).toHaveBeenCalledTimes(failures);
    expect(h.window.showStatus).toHaveBeenCalledTimes(1);
    expect(h.shell.state()).toBe('failed');
  });

  it('while the Quit question is open: the page is replaced, and the answer is still the user\'s', async () => {
    const asking = await running({ tray: true });
    asking.setFront(false);
    asking.server.stop.mockClear();
    // An import is running, so Quit asks.
    asking.shell.setActivity('Importing 1 of 3');
    void asking.trayActions().quit();
    await flush();
    expect(asking.openQuestions()).toBe(1);
    asking.say(WEB_ENDED);
    expect(asking.shell.state()).toBe('failed');
    expect(asking.window.showFailure).toHaveBeenCalled();
    asking.answer(false);
    await flush();
    expect(asking.shell.state()).toBe('failed');
    expect(asking.server.stop).not.toHaveBeenCalled();

    const quitting = await running({ tray: true });
    quitting.shell.setActivity('Importing 1 of 3');
    void quitting.trayActions().quit();
    await flush();
    quitting.say(WEB_ENDED);
    quitting.answer(true);
    await flush();
    expect(quitting.server.stop).toHaveBeenCalledOnce();
    quitting.server.exit(WEB_ENDED_EXIT);
    await flush();
    expect(quitting.quits()).toBe(1);
  });

  it('after a stop was asked: distrusted, but the stopping page stays, and the exit quits the app', async () => {
    const h = await running();
    h.shell.requestStop();
    h.events.length = 0;
    const statuses = h.window.showStatus.mock.calls.length;
    h.say(WEB_ENDED);
    await flush();
    expect(h.shell.state()).toBe('stopping');
    expect(h.window.showFailure).not.toHaveBeenCalled();
    expect(h.window.showStatus).toHaveBeenCalledTimes(statuses);
    h.server.exit(WEB_ENDED_EXIT);
    await flush();
    expect(h.quits()).toBe(1);
  });

  it('while AIM starts: the window is distrusted, the failed page says why at once, and the start goes no further', async () => {
    const h = harness();
    const started = h.shell.start();
    await flush();
    h.say(WEB_ENDED);
    expect(h.window.distrust).toHaveBeenCalledOnce();
    expect(h.shell.state()).toBe('failed');
    expect(h.window.showFailure).toHaveBeenCalledWith({ heading: UNEXPECTED_EXIT_HEADING, reason: WEB_ENDED_TEXT, log: [] });
    h.server.up();
    await started;
    await flush();
    expect(h.window.secure).not.toHaveBeenCalled();
    expect(h.window.loadApp).not.toHaveBeenCalled();
    expect(h.lan).not.toHaveBeenCalled();
  });

  it('never loads the app again: a click on a notice, the tray\'s Other devices… and a card plugged in only show the window', async () => {
    const h = await running({ tray: true });
    h.say(WEB_ENDED);
    await flush();
    h.window.loadApp.mockClear();
    h.shell.openApp('/jobs/3');
    h.trayActions().otherDevices();
    expect(h.window.loadApp).not.toHaveBeenCalled();
  });

  it('takes no word about the door after it, and every bridge call of the shell says AIM is not running', async () => {
    const h = await running({ saved: { ...DEFAULT_SETTINGS, otherDevices: true } });
    h.say(doorOn(held('10.0.0.2')));
    h.say(WEB_ENDED);
    h.say(doorOn(held('10.0.0.9')));
    await expect(devices(h).get()).resolves.toMatchObject({ addresses: [], problem: PROBLEM_NOT_RUNNING });
    await expect(devices(h).set(true)).rejects.toThrow(PROBLEM_NOT_RUNNING);
  });
});

describe('a stop the shell did not ask for', () => {
  it('on the `stopping` line the tray says AIM is stopping, not idle or an import that no longer runs', async () => {
    const h = await running({ tray: true });
    h.shell.setActivity('Importing 3 of 9');
    expect(h.trayView().status).toBe('Importing 3 of 9');
    const refreshes = h.trayHandle.refresh.mock.calls.length;
    h.say(STOPPING);
    expect(h.trayView().status).toBe(TRAY_STATUS_STOPPING);
    expect(h.trayHandle.refresh.mock.calls.length).toBeGreaterThan(refreshes);
  });

  it('on the `stopping` line, while running: the window is distrusted first and shows the stopping page; the exit then says how it ended', async () => {
    const h = await running();
    h.events.length = 0;
    h.say(STOPPING);
    expect(h.events[0]).toBe('distrust');
    expect(h.events.indexOf(`status:${STOPPING_HEADING}`)).toBeGreaterThan(0);
    expect(h.window.showStatus).toHaveBeenLastCalledWith(STOPPING_HEADING, STOPPING_UNASKED_DETAIL);
    expect(h.shell.state()).toBe('running');
    h.server.exit(0);
    await flush();
    expect(h.shell.state()).toBe('failed');
    expect(h.window.showFailure).toHaveBeenLastCalledWith(expect.objectContaining({ heading: UNEXPECTED_EXIT_HEADING }));
  });

  it('twice, and with the window hidden, changes nothing more and does not show it', async () => {
    const h = await running({ tray: true });
    h.handlers().mayClose();
    await flush();
    h.events.length = 0;
    h.say(STOPPING);
    h.say(STOPPING);
    expect(h.events.filter((event) => event === 'reveal')).toEqual([]);
    expect(h.window.distrust).toHaveBeenCalled();
  });

  it('never loads the app again after it', async () => {
    const h = await running();
    h.say(STOPPING);
    h.window.loadApp.mockClear();
    h.shell.openApp('/settings');
    expect(h.window.loadApp).not.toHaveBeenCalled();
  });
});

describe('a stop that began while AIM was starting', () => {
  it('on the `stopping` line fails the start: the window is distrusted, never secured or loaded, and nothing is sent for the door', async () => {
    const h = harness({ saved: { ...DEFAULT_SETTINGS, otherDevices: true } });
    const started = h.shell.start();
    await flush();
    h.say(STOPPING);
    expect(h.window.distrust).toHaveBeenCalledOnce();
    h.server.up();
    await started;
    await flush();
    expect(h.shell.state()).toBe('failed');
    expect(h.window.secure).not.toHaveBeenCalled();
    expect(h.window.loadApp).not.toHaveBeenCalled();
    expect(h.lan).not.toHaveBeenCalled();
  });
});

describe('the shell\'s own stop (design 6.7)', () => {
  it('distrusts the window before the stop is written and before the stopping page is shown', async () => {
    const h = await running();
    h.events.length = 0;
    h.shell.requestStop();
    expect(h.events[0]).toBe('distrust');
    expect(h.events.indexOf(`status:${STOPPING_HEADING}`)).toBeGreaterThan(0);
    const distrusted = h.window.distrust.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY;
    const written = h.server.stop.mock.invocationCallOrder[0] ?? 0;
    expect(distrusted).toBeLessThan(written);
  });

  it('distrusts the window too when the stop comes from a failed start', async () => {
    const h = harness({ proof: 'impostor' });
    const started = h.shell.start();
    await flush();
    h.server.up();
    await started;
    await flush();
    expect(h.window.distrust).toHaveBeenCalled();
    expect(h.server.stop).toHaveBeenCalledOnce();
  });
});
