// A launch that was refused the single-instance lock: told apart by the running AIM's ack. A running AIM that was told ends it with exit 0; a holder that does not answer is an AIM still ending,
// and the launch waits for it, says so in a box, takes the lock when it is free and starts as a first launch does. All on the fake clock the harness owns: no case measures seconds.
import { describe, expect, it, vi } from 'vitest';
import { RELAUNCH_POLL_MS, RELAUNCH_WAIT_MS, LAUNCH_ACK_POLL_MS, LAUNCH_ACK_WAIT_MS } from './relaunch.ts';
import { SEEN_LAUNCH_MS } from './seen-launches.ts';
import { ACK_WRITE_BOUND_MS } from './shell.ts';
import { RELAUNCH_FAILED_TEXT, RELAUNCH_UNRESPONSIVE_LINUX, RELAUNCH_UNRESPONSIVE_WINDOWS, STARTING_HEADING, STILL_CLOSING_CANCEL, STILL_CLOSING_DETAIL, STILL_CLOSING_MESSAGE, STILL_CLOSING_TITLE, relaunchFailedText } from './texts.ts';
import { flush, harness, running } from '../test/shell-harness.ts';
import type { Options } from '../test/shell-harness.ts';

/** The looks of the second wait that bring the bound (counted from the refusal, so the wait for the ack is part of it). */
const BOUND_LOOKS = Math.ceil((RELAUNCH_WAIT_MS - LAUNCH_ACK_WAIT_MS) / RELAUNCH_POLL_MS);
/** What the error box says. */
const FAILED_WIN = relaunchFailedText('win32');
const ID = '123e4567-e89b-42d3-a456-426614174000';

/** A launch refused the lock, whose holder never answers: `ticks` looks of the ack wait have passed (all of them by default), so the shell is waiting for the lock. */
async function waiting(options: Options = {}, ackLooks = Math.ceil(LAUNCH_ACK_WAIT_MS / LAUNCH_ACK_POLL_MS)) {
  const h = harness({ lock: false, ack: false, ...options });
  const started = h.shell.start();
  await flush();
  for (let look = 0; look < ackLooks; look++) await h.tick(LAUNCH_ACK_POLL_MS);
  return { h, started };
}

/** The lock is asked for again `looks` times, without being given. */
async function waitLooks(h: Awaited<ReturnType<typeof waiting>>['h'], looks: number): Promise<void> {
  for (let look = 0; look < looks; look++) await h.tick(RELAUNCH_POLL_MS);
}

describe('a launch whose lock was refused to a running AIM that was told', () => {
  it('ends with exit 0 at once, with no box, no start and no file left, and smoke mode is told it was acknowledged', async () => {
    const h = harness({ lock: false, ack: true, launchWait: true });
    await h.shell.start();
    expect(h.quits()).toBe(1);
    expect(h.deps.exit).not.toHaveBeenCalled();
    expect(h.deps.stillClosingBox).not.toHaveBeenCalled();
    expect(h.startServer).not.toHaveBeenCalled();
    expect(h.deps.createWindow).not.toHaveBeenCalled();
    expect(h.deps.removeAck).toHaveBeenCalled();
    expect(h.waits).toEqual([{ kind: 'acknowledged' }]);
    expect(h.shell.state()).toBe('ended');
  });

  it('leaves the finishing mark alone: it is the mark of the AIM that holds the lock, which this launch never was', async () => {
    const h = harness({ lock: false, ack: true, launchWait: true });
    await h.shell.start();
    expect(h.shell.state()).toBe('ended');
    expect(h.deps.clearFinishing).not.toHaveBeenCalled();
  });

  it('leaves the finishing mark alone when it gives up too, and clears it when an AIM that took the lock ends', async () => {
    const gaveUp = await waiting({ launchWait: true });
    await waitLooks(gaveUp.h, BOUND_LOOKS);
    await gaveUp.started;
    expect(gaveUp.h.deps.exit).toHaveBeenCalledWith(1);
    expect(gaveUp.h.deps.clearFinishing).not.toHaveBeenCalled();
    const ran = await running();
    vi.mocked(ran.deps.clearFinishing).mockClear();
    ran.shell.requestStop();
    ran.server.exit(0);
    await flush();
    expect(ran.deps.clearFinishing).toHaveBeenCalledTimes(1);
  });

  it('is acknowledged by an ack that comes within the wait, not only by one that is there at the first look', async () => {
    const h = harness({ lock: false, ack: false, launchWait: true });
    const started = h.shell.start();
    await flush();
    await h.tick(LAUNCH_ACK_POLL_MS);
    await h.tick(LAUNCH_ACK_POLL_MS);
    h.setAck(true);
    await h.tick(LAUNCH_ACK_POLL_MS);
    await started;
    expect(h.waits).toEqual([{ kind: 'acknowledged' }]);
    expect(h.quits()).toBe(1);
    expect(h.deps.stillClosingBox).not.toHaveBeenCalled();
  });

  it('asks the lock once, and says in smoke mode that it was refused before it does anything else', async () => {
    const h = harness({ lock: false, lockRefused: true, launchWait: true });
    await h.shell.start();
    expect(h.deps.requestLock).toHaveBeenCalledTimes(1);
    expect(h.events).toEqual(['lock refused', 'quit']);
  });
});

describe('a launch whose lock is held by an AIM that does not answer (one that is still ending)', () => {
  it('shows the box "AIM is still closing" once the wait for the ack is over, with one button, Cancel, and starts nothing yet', async () => {
    const { h } = await waiting({ launchWait: true });
    expect(h.deps.stillClosingBox).toHaveBeenCalledTimes(1);
    expect(h.waits).toEqual([{ kind: 'waiting' }]);
    expect(h.events).toEqual(['box']);
    expect(h.startServer).not.toHaveBeenCalled();
    expect(h.deps.createWindow).not.toHaveBeenCalled();
    expect(h.quits()).toBe(0);
    expect(h.shell.state()).toBe('idle');
  });

  it('shows no box before the wait for the ack is over', async () => {
    const h = harness({ lock: false, ack: false });
    void h.shell.start();
    await flush();
    await h.tick(LAUNCH_ACK_POLL_MS);
    expect(h.deps.stillClosingBox).not.toHaveBeenCalled();
  });

  it('asks the lock again at each look, and when it is taken closes the box and starts exactly as a first launch does', async () => {
    const { h, started } = await waiting({ launchWait: true });
    const asked = vi.mocked(h.deps.requestLock).mock.calls.length;
    await waitLooks(h, 2);
    expect(vi.mocked(h.deps.requestLock).mock.calls).toHaveLength(asked + 2);
    h.setLock(true);
    await h.tick(RELAUNCH_POLL_MS);
    await flush();
    expect(h.waits).toEqual([{ kind: 'waiting' }, { kind: 'gained', waitedMs: expect.any(Number) }]);
    expect(h.events.slice(0, 4)).toEqual(['box', 'boxClosed', 'createWindow', `status:${STARTING_HEADING}`]);
    expect(h.shell.state()).toBe('starting');
    h.server.up();
    await started;
    await flush();
    expect(h.shell.state()).toBe('running');
    expect(h.window.loadApp).toHaveBeenCalled();
    expect(h.quits()).toBe(0);
    expect(h.deps.removeAck).toHaveBeenCalled();
  });

  it('says in the smoke-mode line how long after the refusal the lock was taken', async () => {
    const { h } = await waiting({ launchWait: true });
    h.setLock(true);
    await h.tick(RELAUNCH_POLL_MS);
    const gained = h.waits.find((event) => event.kind === 'gained');
    expect(gained).toMatchObject({ kind: 'gained' });
    expect(gained?.kind === 'gained' ? gained.waitedMs : 0).toBeGreaterThanOrEqual(LAUNCH_ACK_WAIT_MS);
  });

  // A holder that wrote no ack is what a killed or crashed AIM looks like from here, and an AIM that is stopping with no file in flight or has ended (an AIM that is finishing a file acknowledges the launch: the cases 'writes the ack while it is stopping in order' and 'writes no ack once it has ended either' below).
  it('waits for a holder that wrote no ack, as a stopping AIM does, and starts as a first launch when that holder has exited, long after the box was shown', async () => {
    const { h, started } = await waiting({ launchWait: true });
    await waitLooks(h, 40);
    expect(h.deps.stillClosingBox).toHaveBeenCalledTimes(1);
    expect(h.startServer).not.toHaveBeenCalled();
    h.setLock(true);
    await h.tick(RELAUNCH_POLL_MS);
    await flush();
    h.server.up();
    await started;
    expect(h.shell.state()).toBe('running');
    expect(h.events.slice(0, 3)).toEqual(['box', 'boxClosed', 'createWindow']);
  });

  it('ends quietly when the running AIM acknowledges late, after the box was shown: the box closes, the ack file goes, nothing starts, and smoke mode says so', async () => {
    const { h, started } = await waiting({ launchWait: true });
    await waitLooks(h, 3);
    const asked = vi.mocked(h.deps.requestLock).mock.calls.length;
    h.setAck(true);
    await h.tick(RELAUNCH_POLL_MS);
    await started;
    expect(h.events).toEqual(['box', 'boxClosed', 'quit']);
    expect(h.deps.exit).not.toHaveBeenCalled();
    expect(h.startServer).not.toHaveBeenCalled();
    expect(h.showError).not.toHaveBeenCalled();
    expect(h.deps.removeAck).toHaveBeenCalled();
    expect(h.deps.requestLock).toHaveBeenCalledTimes(asked);
    expect(h.waits).toEqual([{ kind: 'waiting' }, { kind: 'acknowledged-late', waitedMs: expect.any(Number) }]);
    expect(h.shell.state()).toBe('ended');
  });

  it('is an acknowledgement even when the lock is free by then: the running AIM answered, so this launch does not start a second one', async () => {
    const { h, started } = await waiting();
    h.setAck(true);
    h.setLock(true);
    await h.tick(RELAUNCH_POLL_MS);
    await started;
    expect(h.startServer).not.toHaveBeenCalled();
    expect(h.quits()).toBe(1);
  });

  it('a hidden start that is acknowledged late ends quietly too, with no box to close', async () => {
    const { h, started } = await waiting({ startHidden: true });
    h.setAck(true);
    await h.tick(RELAUNCH_POLL_MS);
    await started;
    expect(h.events).toEqual(['quit']);
  });

  it('ends with exit 0 and starts nothing when the user clicks Cancel, and asks the lock no more', async () => {
    const { h, started } = await waiting();
    const asked = vi.mocked(h.deps.requestLock).mock.calls.length;
    h.clickCancel();
    await started;
    expect(h.quits()).toBe(1);
    expect(h.deps.exit).not.toHaveBeenCalled();
    expect(h.startServer).not.toHaveBeenCalled();
    expect(h.deps.createWindow).not.toHaveBeenCalled();
    expect(h.shell.state()).toBe('ended');
    expect(h.deps.requestLock).toHaveBeenCalledTimes(asked);
    expect(h.deps.removeAck).toHaveBeenCalled();
  });

  it('after the bound shows the error box and ends with exit 1, the waiting box closed first, and never quits with exit 0', async () => {
    const { h, started } = await waiting({ launchWait: true });
    h.setLock(false);
    await waitLooks(h, BOUND_LOOKS);
    await started;
    expect(h.showError).toHaveBeenCalledWith(FAILED_WIN);
    expect(h.events).toEqual(['box', 'boxClosed', `error:${FAILED_WIN}`, 'exit:1']);
    expect(h.quits()).toBe(0);
    expect(h.startServer).not.toHaveBeenCalled();
    expect(h.shell.state()).toBe('ended');
    expect(h.waits.at(-1)).toEqual({ kind: 'gave-up', waitedMs: expect.any(Number) });
    expect(h.deps.removeAck).toHaveBeenCalled();
  });

  it('still asks for exit 1 when the error box cannot be shown', async () => {
    const { h, started } = await waiting({ showErrorThrows: true });
    await waitLooks(h, BOUND_LOOKS);
    await started;
    expect(h.deps.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(h.shell.state()).toBe('ended');
  });

  it('does not fail when the exit itself throws: it was asked for once, with 1, and the shell has ended', async () => {
    const { h, started } = await waiting({ exitThrows: true });
    await waitLooks(h, BOUND_LOOKS);
    await expect(started).resolves.toBeUndefined();
    expect(h.deps.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(h.quits()).toBe(0);
    expect(h.shell.state()).toBe('ended');
  });

  it('shows no error box when Cancel landed in the same turn as the bound (the click is the answer), and exits with nothing', async () => {
    const { h, started } = await waiting();
    await waitLooks(h, BOUND_LOOKS - 1);
    h.advanceMonotonic(RELAUNCH_POLL_MS);
    h.sleeps.shift()?.end();
    h.clickCancel();
    await started;
    await flush();
    expect(h.showError).not.toHaveBeenCalled();
    expect(h.deps.exit).not.toHaveBeenCalled();
    expect(h.quits()).toBe(1);
    expect(h.shell.state()).toBe('ended');
  });

  it('does not start when Cancel landed in the same turn as a lock that was taken: the click wins, and nothing is left running', async () => {
    const { h, started } = await waiting({ launchWait: true });
    h.setLock(true);
    h.advanceMonotonic(RELAUNCH_POLL_MS);
    h.sleeps.shift()?.end();
    h.clickCancel();
    await started;
    await flush();
    expect(h.startServer).not.toHaveBeenCalled();
    expect(h.deps.createWindow).not.toHaveBeenCalled();
    expect(h.quits()).toBe(1);
    expect(h.shell.state()).toBe('ended');
  });

  it('says on Windows the sentence for a program that does not respond (Task Manager)', async () => {
    const { h, started } = await waiting();
    await waitLooks(h, BOUND_LOOKS);
    await started;
    expect(h.showError.mock.calls[0]?.[0]).toContain(RELAUNCH_UNRESPONSIVE_WINDOWS);
  });

  it('says on Linux the sentence for a program that does not respond (the system monitor), and none about Task Manager', async () => {
    const { h, started } = await waiting({ platform: 'linux' });
    await waitLooks(h, BOUND_LOOKS);
    await started;
    const shown = h.showError.mock.calls[0]?.[0];
    expect(shown).toBe(relaunchFailedText('linux'));
    expect(shown).toContain(RELAUNCH_UNRESPONSIVE_LINUX);
    expect(shown).not.toContain('Task Manager');
  });

  it('is ended by a stop (a signal, the system) during the wait: the box closes, the app quits, the lock is asked no more', async () => {
    const { h, started } = await waiting();
    const asked = vi.mocked(h.deps.requestLock).mock.calls.length;
    h.shell.requestStop();
    await started;
    expect(h.events).toEqual(['box', 'boxClosed', 'quit']);
    expect(h.deps.requestLock).toHaveBeenCalledTimes(asked);
    expect(h.shell.state()).toBe('ended');
  });

  it('is ended by a stop during the wait for the ack, with no box', async () => {
    const h = harness({ lock: false, ack: false });
    const started = h.shell.start();
    await flush();
    h.shell.requestStop();
    await started;
    expect(h.events).toEqual(['quit']);
    expect(h.deps.stillClosingBox).not.toHaveBeenCalled();
  });

  it('ends with exit 0 and logs it when the lock cannot be asked for again', async () => {
    const { h, started } = await waiting();
    vi.mocked(h.deps.requestLock).mockImplementation(() => {
      throw new Error('electron failed');
    });
    await h.tick(RELAUNCH_POLL_MS);
    await started;
    expect(h.log).toHaveBeenCalled();
    expect(h.quits()).toBe(1);
    expect(h.events).toContain('boxClosed');
    expect(h.shell.state()).toBe('ended');
  });

  it('does not start twice when start is called again while it waits', async () => {
    const { h } = await waiting();
    await h.shell.start();
    expect(h.deps.stillClosingBox).toHaveBeenCalledTimes(1);
    expect(h.startServer).not.toHaveBeenCalled();
  });

  it('goes on waiting when the box cannot be shown, and says so in the log', async () => {
    const { h, started } = await waiting({ boxFails: true });
    expect(h.log).toHaveBeenCalled();
    h.setLock(true);
    await h.tick(RELAUNCH_POLL_MS);
    await flush();
    h.server.up();
    await started;
    expect(h.shell.state()).toBe('running');
  });

  it('goes on waiting when the ack folder cannot be asked about (the lock is still what decides)', async () => {
    const h = harness({ lock: false, ack: false });
    vi.mocked(h.deps.ackFound).mockImplementation(() => {
      throw new Error('access denied');
    });
    const started = h.shell.start();
    await flush();
    for (let look = 0; look < Math.ceil(LAUNCH_ACK_WAIT_MS / LAUNCH_ACK_POLL_MS); look++) await h.tick(LAUNCH_ACK_POLL_MS);
    expect(h.deps.stillClosingBox).toHaveBeenCalledTimes(1);
    h.setLock(true);
    await h.tick(RELAUNCH_POLL_MS);
    await flush();
    h.server.up();
    await started;
    expect(h.shell.state()).toBe('running');
  });
});

describe('a hidden start (the sign-in entry) that finds the lock held by an AIM that does not answer', () => {
  it('waits the same way with no box, and starts hidden when the lock is taken', async () => {
    const { h, started } = await waiting({ startHidden: true, launchWait: true });
    expect(h.deps.stillClosingBox).not.toHaveBeenCalled();
    expect(h.waits).toEqual([{ kind: 'waiting' }]);
    h.setLock(true);
    await h.tick(RELAUNCH_POLL_MS);
    await flush();
    expect(h.windowOptions).toEqual([{ hidden: true }]);
    h.server.up();
    await started;
    expect(h.shell.state()).toBe('running');
  });

  it('gives up at the bound as any launch does: the error box and exit 1', async () => {
    const { h, started } = await waiting({ startHidden: true });
    await waitLooks(h, BOUND_LOOKS);
    await started;
    // A start that fails says so, hidden or not: only the waiting box is left out.
    expect(h.showError).toHaveBeenCalledWith(FAILED_WIN);
    expect(h.deps.stillClosingBox).not.toHaveBeenCalled();
    expect(h.events).toEqual([`error:${FAILED_WIN}`, 'exit:1']);
  });
});

describe('the running AIM, told of a launch', () => {
  it('writes the ack for a launch that carries a UUID BEFORE it shows its window', async () => {
    const h = await running();
    h.events.length = 0;
    h.shell.secondInstance([], { aimLaunch: ID });
    await flush();
    expect(h.events).toEqual([`ack:${ID}`, 'reveal']);
    expect(h.deps.writeAck).toHaveBeenCalledWith(ID);
  });

  it('treats arguments Electron did not give as none: the ack and the window as for a launch with an empty list', async () => {
    const h = await running();
    h.events.length = 0;
    h.shell.secondInstance(undefined, { aimLaunch: ID });
    await flush();
    expect(h.events).toEqual([`ack:${ID}`, 'reveal']);
  });

  it('does not show its window until the ack is written, and goes on without it once the write has had its bound, saying so in the log', async () => {
    const h = await running();
    h.events.length = 0;
    const gate = Promise.withResolvers<void>();
    vi.mocked(h.deps.writeAck).mockImplementationOnce(() => gate.promise);
    h.shell.secondInstance([], { aimLaunch: ID });
    await flush();
    expect(h.window.reveal).not.toHaveBeenCalled();
    expect(h.sleeps.map((pause) => pause.ms)).toContain(ACK_WRITE_BOUND_MS);
    h.sleeps.find((pause) => pause.ms === ACK_WRITE_BOUND_MS)?.end();
    await flush();
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
    expect(h.log).toHaveBeenCalledTimes(1);
    gate.resolve();
    await flush();
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
  });

  it('shows its window as soon as the write has settled, without waiting for the bound', async () => {
    const h = await running();
    h.shell.secondInstance([], { aimLaunch: ID });
    await flush();
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
    expect(h.log).not.toHaveBeenCalled();
  });

  /** A supervisor line that says a file is being finished. */
  const finishingLine = { type: 'finishing', file: 'BIG_0001.MOV', bytesDone: 3_200_000_000, bytesTotal: 8_000_000_000, files: 1 } as const;

  it('writes the ack while it is stopping in order and finishing a file, before it raises its window once for the launch: the launch ends by itself (one AIM)', async () => {
    const h = await running();
    h.shell.requestStop();
    h.say(finishingLine);
    expect(h.shell.state()).toBe('stopping');
    h.events.length = 0;
    h.shell.secondInstance([], { aimLaunch: ID });
    h.shell.secondInstance([], { aimLaunch: ID });
    await flush();
    expect(h.deps.writeAck).toHaveBeenCalledWith(ID);
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
    expect(h.events).toEqual([`ack:${ID}`, 'reveal']);
  });

  it('writes no ack while it is stopping in order with no file in flight, and raises nothing: the launch waits for the old AIM and starts, as before', async () => {
    const h = await running();
    h.shell.requestStop();
    h.events.length = 0;
    h.shell.secondInstance([], { aimLaunch: ID });
    h.shell.secondInstance([], { aimLaunch: ID });
    await flush();
    expect(h.deps.writeAck).not.toHaveBeenCalled();
    expect(h.window.reveal).not.toHaveBeenCalled();
  });

  it('acknowledges, at a later ask of the same launch, once a file is first reported, and raises the window then, once for the launch', async () => {
    const h = await running();
    h.shell.requestStop();
    h.shell.secondInstance([], { aimLaunch: ID });
    await flush();
    expect(h.deps.writeAck).not.toHaveBeenCalled();
    h.say(finishingLine);
    h.events.length = 0;
    h.shell.secondInstance([], { aimLaunch: ID });
    await flush();
    expect(h.events).toEqual([`ack:${ID}`, 'reveal']);
    h.shell.secondInstance([], { aimLaunch: ID });
    await flush();
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
    expect(h.events).toEqual([`ack:${ID}`, 'reveal', `ack:${ID}`]);
  });

  it('raises the window again for a second launch that is acknowledged', async () => {
    const h = await running();
    h.shell.requestStop();
    h.say(finishingLine);
    h.shell.secondInstance([], { aimLaunch: ID });
    h.shell.secondInstance([], { aimLaunch: '223e4567-e89b-42d3-a456-426614174000' });
    await flush();
    expect(h.window.reveal).toHaveBeenCalledTimes(2);
  });

  it('acknowledges a hidden launch while it is stopping in order and finishing a file, and raises nothing; before a file is reported it writes none', async () => {
    const h = await running();
    h.shell.requestStop();
    h.shell.secondInstance(['AIM.exe', '--hidden'], { aimLaunch: ID });
    await flush();
    expect(h.deps.writeAck).not.toHaveBeenCalled();
    h.say(finishingLine);
    h.shell.secondInstance(['AIM.exe', '--hidden'], { aimLaunch: ID });
    await flush();
    expect(h.deps.writeAck).toHaveBeenCalledWith(ID);
    expect(h.window.reveal).not.toHaveBeenCalled();
  });

  it('writes no ack once it has ended either', async () => {
    const h = await running();
    h.shell.requestStop();
    h.server.exit(0);
    await flush();
    expect(h.shell.state()).toBe('ended');
    h.shell.secondInstance([], { aimLaunch: ID });
    await flush();
    expect(h.deps.writeAck).not.toHaveBeenCalled();
  });

  it('raises its window only the first time it is told of a launch: the same id again rewrites the ack and does nothing else', async () => {
    const h = await running();
    h.events.length = 0;
    h.shell.secondInstance([], { aimLaunch: ID });
    await flush();
    h.shell.secondInstance([], { aimLaunch: ID });
    h.shell.secondInstance([], { aimLaunch: ID });
    await flush();
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
    expect(h.deps.writeAck).toHaveBeenCalledTimes(2);
    expect(h.events).toEqual([`ack:${ID}`, 'reveal', `ack:${ID}`]);
  });

  it('raises it for each different launch', async () => {
    const h = await running();
    h.shell.secondInstance([], { aimLaunch: ID });
    h.shell.secondInstance([], { aimLaunch: '9b2f0c1e-5d7a-4c11-8f3e-0a1b2c3d4e5f' });
    await flush();
    expect(h.window.reveal).toHaveBeenCalledTimes(2);
  });

  it('coalesces the writes of one launch: a repeat that arrives while its ack is still being written starts no second write, and the window is raised once', async () => {
    const h = await running();
    const gate = Promise.withResolvers<void>();
    vi.mocked(h.deps.writeAck).mockImplementationOnce(() => gate.promise);
    h.shell.secondInstance([], { aimLaunch: ID });
    h.shell.secondInstance([], { aimLaunch: ID });
    await flush();
    expect(h.deps.writeAck).toHaveBeenCalledTimes(1);
    gate.resolve();
    await flush();
    expect(h.deps.writeAck).toHaveBeenCalledTimes(1);
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
    h.shell.secondInstance([], { aimLaunch: ID });
    await flush();
    expect(h.deps.writeAck).toHaveBeenCalledTimes(2);
  });

  it('a log that throws cannot stall the writes or the windows of the launches after it', async () => {
    const h = await running({ writeAckFails: true });
    h.log.mockImplementation(() => {
      throw new Error('the log is gone');
    });
    h.shell.secondInstance([], { aimLaunch: ID });
    await flush();
    h.shell.secondInstance([], { aimLaunch: '9b2f0c1e-5d7a-4c11-8f3e-0a1b2c3d4e5f' });
    await flush();
    expect(h.window.reveal).toHaveBeenCalledTimes(2);
  });

  it('forgets a launch id after a minute (the clock that cannot go back), so the same id raises the window again', async () => {
    const h = await running();
    h.shell.secondInstance([], { aimLaunch: ID });
    await flush();
    h.advanceMonotonic(SEEN_LAUNCH_MS - 1);
    h.shell.secondInstance([], { aimLaunch: ID });
    await flush();
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
    h.advanceMonotonic(2);
    h.shell.secondInstance([], { aimLaunch: ID });
    await flush();
    expect(h.window.reveal).toHaveBeenCalledTimes(2);
  });

  it('acknowledges a quit request while it is running, and a repeat of it (now stopping, no file in flight) writes no second ack and does not stop a second time', async () => {
    const h = await running();
    h.shell.secondInstance(['AIM.exe', '--quit'], { aimLaunch: ID });
    await flush();
    expect(h.shell.state()).toBe('stopping');
    h.shell.secondInstance(['AIM.exe', '--quit'], { aimLaunch: ID });
    await flush();
    expect(h.deps.writeAck).toHaveBeenCalledTimes(1);
    expect(h.server.stop).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no data', undefined],
    ['a name that is no UUID', { aimLaunch: 'launch-1' }],
    ['a path', { aimLaunch: '../../x' }],
    ['a number', { aimLaunch: 4 }],
    ['other fields only', { other: ID }],
    ['a string', ID],
  ])('writes no ack for %s, and shows its window all the same', async (_what, data) => {
    const h = await running();
    h.shell.secondInstance([], data);
    await flush();
    expect(h.deps.writeAck).not.toHaveBeenCalled();
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
  });

  it('shows its window all the same when the ack cannot be written, and logs it', async () => {
    const h = await running({ writeAckFails: true });
    h.shell.secondInstance([], { aimLaunch: ID });
    await flush();
    expect(h.window.reveal).toHaveBeenCalledTimes(1);
    expect(h.log).toHaveBeenCalled();
  });

  it('acknowledges a hidden launch (the sign-in entry) without showing the window, and a quit request by stopping', async () => {
    const hidden = await running();
    hidden.shell.secondInstance(['AIM.exe', '--hidden'], { aimLaunch: ID });
    await flush();
    expect(hidden.deps.writeAck).toHaveBeenCalledWith(ID);
    expect(hidden.window.reveal).not.toHaveBeenCalled();
    const quit = await running();
    quit.shell.secondInstance(['AIM.exe', '--quit'], { aimLaunch: ID });
    await flush();
    expect(quit.deps.writeAck).toHaveBeenCalledWith(ID);
    expect(quit.shell.state()).toBe('stopping');
  });

  it('acknowledges while it is still starting, and before it has a window', async () => {
    const h = harness();
    h.shell.secondInstance([], { aimLaunch: ID });
    await flush();
    expect(h.deps.writeAck).toHaveBeenCalledWith(ID);
  });
});

describe('the words the box and the error box say', () => {
  it('are the words of the boxes', () => {
    expect(STILL_CLOSING_TITLE).toBe('AIM');
    expect(STILL_CLOSING_MESSAGE).toBe('AIM is still closing');
    expect(STILL_CLOSING_DETAIL).toBe('A previous AIM is still ending. This one starts as soon as it has.');
    expect(STILL_CLOSING_CANCEL).toBe('Cancel');
    expect(RELAUNCH_FAILED_TEXT).toBe('AIM could not start: a previous AIM did not finish closing within 90 seconds. Wait a moment, then start AIM again.');
    expect(RELAUNCH_UNRESPONSIVE_WINDOWS).toBe("If AIM's window does not respond, end AIM in Task Manager.");
    expect(relaunchFailedText('win32')).toBe(`${RELAUNCH_FAILED_TEXT} ${RELAUNCH_UNRESPONSIVE_WINDOWS}`);
  });

  it('say the bound the wait keeps', () => {
    expect(RELAUNCH_WAIT_MS).toBe(90_000);
    expect(RELAUNCH_FAILED_TEXT).toContain(`${RELAUNCH_WAIT_MS / 1000} seconds`);
  });
});
