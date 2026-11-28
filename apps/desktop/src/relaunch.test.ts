// What a launch that was refused the lock does before it knows what to do: it looks for the running AIM's ack, and when none comes it asks for the lock again. Both waits run on a
// fake clock the test moves; nothing here asserts a number of seconds.
import { describe, expect, it, vi } from 'vitest';
import { LAUNCH_ACK_POLL_MS, LAUNCH_ACK_WAIT_MS, RELAUNCH_POLL_MS, RELAUNCH_WAIT_MS, launchWaitLine, waitForAck, waitForLock } from './relaunch.ts';

/** A clock the test owns: every pause moves it by what was asked, as the real one would, and rejects at once when its signal aborts. */
function clock(controller = new AbortController()) {
  let now = 5_000;
  const pauses: number[] = [];
  const sleep = vi.fn((ms: number, signal: AbortSignal) => {
    pauses.push(ms);
    if (signal.aborted) return Promise.reject(new Error('aborted'));
    now += ms;
    return Promise.resolve();
  });
  return { sleep, monotonic: () => now, pauses, controller, advance: (ms: number) => (now += ms) };
}

describe('waitForAck', () => {
  it('finds an ack that is there at once, without a pause', async () => {
    const c = clock();
    expect(await waitForAck({ found: () => true, sleep: c.sleep, monotonic: c.monotonic, signal: c.controller.signal })).toBe('found');
    expect(c.pauses).toEqual([]);
  });

  it('looks again every poll, and finds one that comes later', async () => {
    const c = clock();
    let looks = 0;
    const found = vi.fn(() => ++looks === 4);
    expect(await waitForAck({ found, sleep: c.sleep, monotonic: c.monotonic, signal: c.controller.signal })).toBe('found');
    expect(c.pauses).toEqual([LAUNCH_ACK_POLL_MS, LAUNCH_ACK_POLL_MS, LAUNCH_ACK_POLL_MS]);
  });

  it('says none when no ack has come once the wait is over (measured on the monotonic clock), and looks once more at the end', async () => {
    const c = clock();
    const found = vi.fn(() => false);
    expect(await waitForAck({ found, sleep: c.sleep, monotonic: c.monotonic, signal: c.controller.signal })).toBe('none');
    expect(c.pauses.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThanOrEqual(LAUNCH_ACK_WAIT_MS);
    expect(c.pauses.every((ms) => ms === LAUNCH_ACK_POLL_MS)).toBe(true);
    expect(found).toHaveBeenCalledTimes(c.pauses.length + 1);
  });

  it('an ack that arrives while the last pause runs still counts: the look after each pause is made before the bound is judged', async () => {
    const c = clock();
    let arrived = false;
    c.sleep.mockImplementation((ms: number) => {
      c.pauses.push(ms);
      c.advance(ms);
      arrived = c.monotonic() - 5_000 >= LAUNCH_ACK_WAIT_MS;
      return Promise.resolve();
    });
    expect(await waitForAck({ found: () => arrived, sleep: c.sleep, monotonic: c.monotonic, signal: c.controller.signal })).toBe('found');
  });

  it('is ended by a stop: before any look, and during a pause', async () => {
    const early = clock();
    early.controller.abort();
    const found = vi.fn(() => false);
    expect(await waitForAck({ found, sleep: early.sleep, monotonic: early.monotonic, signal: early.controller.signal })).toBe('stopped');
    expect(found).not.toHaveBeenCalled();
    const later = clock();
    later.sleep.mockImplementationOnce(() => {
      later.controller.abort();
      return Promise.reject(new Error('aborted'));
    });
    expect(await waitForAck({ found: () => false, sleep: later.sleep, monotonic: later.monotonic, signal: later.controller.signal })).toBe('stopped');
  });
});

describe('waitForLock', () => {
  it('asks again every poll until the lock is taken, and says how long after the refusal', async () => {
    const c = clock();
    let asks = 0;
    const retry = vi.fn(() => ++asks === 3);
    const outcome = await waitForLock({ retry, found: () => false, sleep: c.sleep, monotonic: c.monotonic, since: 5_000 - 3_000, signal: c.controller.signal });
    expect(outcome).toEqual({ kind: 'gained', waitedMs: 3_000 + 3 * RELAUNCH_POLL_MS });
    expect(c.pauses).toEqual([RELAUNCH_POLL_MS, RELAUNCH_POLL_MS, RELAUNCH_POLL_MS]);
  });

  it('gives up when the bound from the refusal has passed, with the lock asked for once more at the end', async () => {
    const c = clock();
    const retry = vi.fn(() => false);
    const outcome = await waitForLock({ retry, found: () => false, sleep: c.sleep, monotonic: c.monotonic, since: 5_000, signal: c.controller.signal });
    expect(outcome.kind).toBe('gave-up');
    expect(outcome).toMatchObject({ waitedMs: expect.any(Number) });
    if (outcome.kind === 'gave-up') expect(outcome.waitedMs).toBeGreaterThanOrEqual(RELAUNCH_WAIT_MS);
    expect(retry).toHaveBeenCalledTimes(c.pauses.length);
  });

  it('counts the bound from the refusal, so the time already spent looking for the ack is not waited again', async () => {
    const c = clock();
    const outcome = await waitForLock({ retry: () => false, found: () => false, sleep: c.sleep, monotonic: c.monotonic, since: 5_000 - (RELAUNCH_WAIT_MS - RELAUNCH_POLL_MS), signal: c.controller.signal });
    expect(outcome.kind).toBe('gave-up');
    expect(c.pauses).toEqual([RELAUNCH_POLL_MS]);
  });

  it('is ended by a stop, during a pause or before it begins, and then asks for nothing', async () => {
    const early = clock();
    early.controller.abort();
    const retry = vi.fn(() => false);
    expect(await waitForLock({ retry, found: () => false, sleep: early.sleep, monotonic: early.monotonic, since: 5_000, signal: early.controller.signal })).toEqual({ kind: 'stopped' });
    expect(retry).not.toHaveBeenCalled();
    const later = clock();
    later.sleep.mockImplementationOnce(() => {
      later.controller.abort();
      return Promise.reject(new Error('aborted'));
    });
    expect(await waitForLock({ retry, found: () => false, sleep: later.sleep, monotonic: later.monotonic, since: 5_000, signal: later.controller.signal })).toEqual({ kind: 'stopped' });
    expect(retry).not.toHaveBeenCalled();
  });

  it('an ack that appears at a look ends the wait as acknowledged, with the lock not asked for at that look, however late it comes', async () => {
    const c = clock();
    let looks = 0;
    const found = vi.fn(() => ++looks === 5);
    const retry = vi.fn(() => false);
    const outcome = await waitForLock({ retry, found, sleep: c.sleep, monotonic: c.monotonic, since: 5_000 - 3_000, signal: c.controller.signal });
    expect(outcome).toEqual({ kind: 'acknowledged', waitedMs: 3_000 + 5 * RELAUNCH_POLL_MS });
    expect(retry).toHaveBeenCalledTimes(4);
  });

  it('looks for the ack before it asks for the lock, so a holder that answered and then ended is an acknowledgement, not a start', async () => {
    const c = clock();
    const retry = vi.fn(() => true);
    const outcome = await waitForLock({ retry, found: () => true, sleep: c.sleep, monotonic: c.monotonic, since: 5_000, signal: c.controller.signal });
    expect(outcome.kind).toBe('acknowledged');
    expect(retry).not.toHaveBeenCalled();
  });

  it('a failure of the call that asks for the lock goes to the caller', async () => {
    const c = clock();
    await expect(
      waitForLock({
        retry: () => {
          throw new Error('electron failed');
        },
        found: () => false,
        sleep: c.sleep,
        monotonic: c.monotonic,
        since: 5_000,
        signal: c.controller.signal,
      }),
    ).rejects.toThrow('electron failed');
  });
});

describe('the smoke-mode lines', () => {
  it('say each outcome on one line, with the milliseconds where there are some', () => {
    expect(launchWaitLine({ kind: 'acknowledged' })).toBe('aim smoke: the single-instance lock was refused and the running AIM acknowledged this launch; this launch ends with exit 0');
    expect(launchWaitLine({ kind: 'waiting' })).toBe(
      `aim smoke: the single-instance lock was refused and no running AIM acknowledged this launch within ${LAUNCH_ACK_WAIT_MS} ms: a previous AIM is still ending; this launch waits for it for up to ${RELAUNCH_WAIT_MS} ms`,
    );
    expect(launchWaitLine({ kind: 'acknowledged-late', waitedMs: 7300 })).toBe(
      'aim smoke: the running AIM acknowledged this launch late, 7300 ms after the single-instance lock was refused; the waiting box is closed and this launch ends with exit 0',
    );
    expect(launchWaitLine({ kind: 'gained', waitedMs: 2500 })).toBe('aim smoke: the single-instance lock was taken 2500 ms after it was refused; this launch starts');
    expect(launchWaitLine({ kind: 'gave-up', waitedMs: 90_100 })).toBe('aim smoke: the single-instance lock was still held 90100 ms after it was refused; this launch gives up and ends with exit 1');
  });
});
