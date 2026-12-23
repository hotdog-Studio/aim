import { describe, expect, it, vi } from 'vitest';
import type { RunTool } from './port-holder.ts';
import { NO_TRAY_HOST_LINE, TRAY_HOST_ANSWERED_LINE, trayHostPresent, waitForTrayHost } from './tray-host-linux.ts';

const DBUS_SEND = '/usr/bin/dbus-send';
const GDBUS = '/usr/bin/gdbus';

/** The finder over the programs the made-up system has. */
const finder = (programs: Record<string, string | undefined>) => async (name: string) => programs[name];

const REPLY_TRUE = 'method return time=1766500000.123456 sender=org.freedesktop.DBus -> destination=:1.42 serial=3 reply_serial=2\n   boolean true\n';
const REPLY_FALSE = 'method return time=1766500000.123456 sender=org.freedesktop.DBus -> destination=:1.42 serial=3 reply_serial=2\n   boolean false\n';

/** A runner that answers by program: a string is its output, an Error is a rejection (a missing program, an error exit or the bound). */
function runner(answers: Record<string, string | Error>) {
  return vi.fn<RunTool>(async (file) => {
    const answer = answers[file];
    if (answer === undefined) throw new Error(`no such program ${file}`);
    if (answer instanceof Error) throw answer;
    return answer;
  });
}

describe('asking D-Bus whether a tray host is there', () => {
  it('asks dbus-send for the owner of the status notifier watcher, bounded at 2 seconds, and is true on "boolean true"', async () => {
    const run = runner({ [DBUS_SEND]: REPLY_TRUE });
    expect(await trayHostPresent(run, finder({ 'dbus-send': DBUS_SEND, gdbus: GDBUS }))).toBe(true);
    expect(run).toHaveBeenCalledExactlyOnceWith(
      DBUS_SEND,
      ['--session', '--print-reply', '--dest=org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus.NameHasOwner', 'string:org.kde.StatusNotifierWatcher'],
      2000,
    );
  });

  it('asks gdbus when dbus-send did not say true, bounded at 2 seconds, and is true on "(true,)"', async () => {
    const run = runner({ [DBUS_SEND]: REPLY_FALSE, [GDBUS]: '(true,)\n' });
    expect(await trayHostPresent(run, finder({ 'dbus-send': DBUS_SEND, gdbus: GDBUS }))).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenLastCalledWith(
      GDBUS,
      ['call', '--session', '--dest', 'org.freedesktop.DBus', '--object-path', '/org/freedesktop/DBus', '--method', 'org.freedesktop.DBus.NameHasOwner', 'org.kde.StatusNotifierWatcher'],
      2000,
    );
  });

  it('is false when both programs answer that nobody owns the name', async () => {
    const run = runner({ [DBUS_SEND]: REPLY_FALSE, [GDBUS]: '(false,)\n' });
    expect(await trayHostPresent(run, finder({ 'dbus-send': DBUS_SEND, gdbus: GDBUS }))).toBe(false);
  });

  it('is false when the answers are something else (an empty output, an unknown text)', async () => {
    const run = runner({ [DBUS_SEND]: '', [GDBUS]: 'Error: no session bus' });
    expect(await trayHostPresent(run, finder({ 'dbus-send': DBUS_SEND, gdbus: GDBUS }))).toBe(false);
  });

  it('asks gdbus when dbus-send is not installed: it is never run', async () => {
    const run = runner({ [GDBUS]: '(true,)' });
    expect(await trayHostPresent(run, finder({ 'dbus-send': undefined, gdbus: GDBUS }))).toBe(true);
    expect(run).toHaveBeenCalledExactlyOnceWith(GDBUS, expect.any(Array), 2000);
  });

  it('asks gdbus when dbus-send fails (no session bus, or it was cut at its bound)', async () => {
    const run = runner({ [DBUS_SEND]: new Error('Command failed: the bound ran out'), [GDBUS]: '(true,)' });
    expect(await trayHostPresent(run, finder({ 'dbus-send': DBUS_SEND, gdbus: GDBUS }))).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('is false when gdbus is the one that is cut at its bound', async () => {
    const run = runner({ [DBUS_SEND]: new Error('no session bus'), [GDBUS]: new Error('the bound ran out') });
    expect(await trayHostPresent(run, finder({ 'dbus-send': DBUS_SEND, gdbus: GDBUS }))).toBe(false);
  });

  it('is false, and runs nothing, when neither program is installed', async () => {
    const run = runner({});
    expect(await trayHostPresent(run, finder({}))).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('is false when the finder itself fails', async () => {
    const run = runner({ [DBUS_SEND]: REPLY_TRUE });
    const find = async (): Promise<string | undefined> => {
      throw new Error('PATH cannot be read');
    };
    expect(await trayHostPresent(run, find)).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
});

/** A clock the waiting moves: `sleep` adds to it, and `present` is asked at the time it shows. */
function waiting(appearsAt: number | undefined) {
  let clock = 0;
  const asked: number[] = [];
  const present = vi.fn(async () => {
    asked.push(clock);
    return appearsAt !== undefined && clock >= appearsAt;
  });
  const sleep = vi.fn(async (ms: number) => {
    clock += ms;
  });
  return { present, sleep, now: () => clock, asked };
}

describe('waiting for the tray host', () => {
  it('a normal start asks once, and no longer when the answer is no', async () => {
    const w = waiting(undefined);
    expect(await waitForTrayHost(w.present, { hidden: false, sleep: w.sleep, now: w.now })).toBe(false);
    expect(w.present).toHaveBeenCalledTimes(1);
    expect(w.sleep).not.toHaveBeenCalled();
  });

  it('a normal start asks once and is true when the host is there', async () => {
    const w = waiting(0);
    expect(await waitForTrayHost(w.present, { hidden: false, sleep: w.sleep, now: w.now })).toBe(true);
    expect(w.present).toHaveBeenCalledTimes(1);
  });

  it('a hidden start whose host is already there asks once and waits for nothing', async () => {
    const w = waiting(0);
    expect(await waitForTrayHost(w.present, { hidden: true, sleep: w.sleep, now: w.now })).toBe(true);
    expect(w.present).toHaveBeenCalledTimes(1);
    expect(w.sleep).not.toHaveBeenCalled();
  });

  it('a hidden start asks every second, and is true at the sixth ask when the host appears at 5 seconds', async () => {
    const w = waiting(5000);
    expect(await waitForTrayHost(w.present, { hidden: true, sleep: w.sleep, now: w.now })).toBe(true);
    expect(w.asked).toEqual([0, 1000, 2000, 3000, 4000, 5000]);
    expect(w.sleep.mock.calls).toEqual([[1000], [1000], [1000], [1000], [1000]]);
  });

  it('a hidden start whose host never appears gives up at 20 seconds, after asking every second', async () => {
    const w = waiting(undefined);
    expect(await waitForTrayHost(w.present, { hidden: true, sleep: w.sleep, now: w.now })).toBe(false);
    expect(w.now()).toBe(20_000);
    expect(w.asked).toHaveLength(21);
    expect(w.asked.at(-1)).toBe(20_000);
  });

  it('a hidden start whose host appears at 19 seconds is true, and one that appears after 20 seconds is too late', async () => {
    const early = waiting(19_000);
    expect(await waitForTrayHost(early.present, { hidden: true, sleep: early.sleep, now: early.now })).toBe(true);
    const late = waiting(20_500);
    expect(await waitForTrayHost(late.present, { hidden: true, sleep: late.sleep, now: late.now })).toBe(false);
  });

  it('counts the time a slow answer takes: asks that take 4 seconds each use up the 20 seconds in fewer asks', async () => {
    let clock = 0;
    const present = vi.fn(async () => {
      clock += 4000;
      return false;
    });
    const sleep = vi.fn(async (ms: number) => {
      clock += ms;
    });
    expect(await waitForTrayHost(present, { hidden: true, sleep, now: () => clock })).toBe(false);
    expect(present).toHaveBeenCalledTimes(5);
  });
});

describe('the two log lines', () => {
  it('say in plain words whether a tray host answered', () => {
    expect(TRAY_HOST_ANSWERED_LINE).toBe('tray: a tray host answered');
    expect(NO_TRAY_HOST_LINE).toBe('tray: no tray host on this desktop; closing the window quits AIM');
  });
});
