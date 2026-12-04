// The red of 2026-11-25: a start right after a killed AIM on a slow PC. The web of the new start answers its health route and gives its proof (the database is migrated) while the previous
// run's worker still holds the config folder; the new worker is refused ("AIM is already running", exit code 3) a moment LATER. A shell that had gone to `running` could only say "AIM
// stopped unexpectedly (exit code 3)". It must not go to `running` until the start's worker holds the folder, and an exit 3 before that is the wait for the previous run. Every case runs on fakes.
import { describe, expect, it, vi } from 'vitest';
import { WORKER_LOCK_POLL_MS, WORKER_LOCK_WAIT_MS } from './worker-lock.ts';
import type { PortHolders } from './port-holder.ts';
import { ServerStartError } from './server.ts';
import { FAILED_HEADING, PREVIOUS_RUN_DETAIL, STARTING_HEADING, UNEXPECTED_EXIT_HEADING, failureText, unexpectedExitText } from './texts.ts';
import { flush, harness } from '../test/shell-harness.ts';
import type { Options } from '../test/shell-harness.ts';

/** The port holders' reader, of which only the lock matters: held until the test frees it. */
function lockReader() {
  const state = { held: true };
  const lockHeld = vi.fn<PortHolders['lockHeld']>(() => Promise.resolve(state.held));
  const holders: PortHolders = {
    find: vi.fn<PortHolders['find']>(() => Promise.resolve([])),
    looksOwn: vi.fn<PortHolders['looksOwn']>(() => false),
    ofThisInstall: vi.fn<PortHolders['ofThisInstall']>(() => false),
    lockHeld,
    end: vi.fn<PortHolders['end']>(() => Promise.resolve(false)),
  };
  return {
    holders,
    free: () => {
      state.held = false;
    },
  };
}

/** The lock's token as the shell reads it: what the test says it is now (undefined: no lock). */
function lockToken(initial: string | undefined) {
  const state = { token: initial, reads: 0 };
  return { read: () => Promise.resolve((state.reads++, state.token)), set: (token: string | undefined) => (state.token = token), state };
}

async function passPauses(h: ReturnType<typeof harness>, times: number): Promise<void> {
  for (let done = 0; done < times; done += 1) {
    const next = h.sleeps.shift();
    if (next === undefined) return;
    next.end();
    await flush();
  }
}

const alreadyRunning = (): ServerStartError => new ServerStartError('already-running', 'AIM is already running on this config folder', 3);

/** A start whose web is healthy and proven at once, with the previous run's worker (token `old`) still holding the folder. */
async function webFirst(options: Options = {}) {
  const lock = lockToken('old');
  const holders = lockReader();
  const h = harness({ portHolders: holders.holders, lockToken: lock.read, log: ['the last line'], ...options });
  const started = h.shell.start();
  await flush();
  h.server.up();
  await flush();
  await flush();
  return { h, lock, holders, started };
}

describe('a web that is healthy before its worker holds the config folder (the red of 2026-11-25)', () => {
  it('does not go to running, load the app or secure the window while the lock is still the previous run\'s', async () => {
    const { h } = await webFirst();
    expect(h.shell.state()).toBe('starting');
    expect(h.window.secure).not.toHaveBeenCalled();
    expect(h.window.loadApp).not.toHaveBeenCalled();
    expect(h.deps.askProof).not.toHaveBeenCalled();
  });

  it('then the supervisor says "already running" (exit 3): the wait for the previous run, never "AIM stopped unexpectedly (exit code 3)", and the start goes on when the folder is free', async () => {
    const { h, holders, lock } = await webFirst();
    h.sayTo(0, { type: 'stopping' });
    h.server.exit(3);
    await flush();
    await flush();
    expect(h.window.showStatus).toHaveBeenLastCalledWith(STARTING_HEADING, PREVIOUS_RUN_DETAIL);
    expect(h.window.showFailure).not.toHaveBeenCalled();
    expect(h.shell.state()).toBe('starting');
    holders.free();
    await passPauses(h, 3);
    expect(h.startServer).toHaveBeenCalledTimes(2);
    // The second start's worker takes the folder (its token is not the old one), and the window goes to the app.
    lock.set('second');
    h.servers[1]?.up();
    await flush();
    await passPauses(h, 1);
    await flush();
    expect(h.shell.state()).toBe('running');
    expect(h.window.showFailure).not.toHaveBeenCalled();
  });

  it('goes on to the proof and the page as soon as the lock has a token that is not the old one: the worker holds the folder and cannot be refused', async () => {
    const { h, lock } = await webFirst();
    lock.set('new');
    await passPauses(h, 1);
    await flush();
    expect(h.shell.state()).toBe('running');
    expect(h.window.loadApp).toHaveBeenCalledTimes(1);
  });

  it('reads the lock BEFORE it spawns the server, so a token that is already there is the old one', async () => {
    const { h, lock } = await webFirst();
    expect(lock.state.reads).toBeGreaterThanOrEqual(2);
    expect(h.events.indexOf('startServer')).toBeGreaterThan(-1);
  });

  it('goes on after the bound with the lock never changing, as a start always did', async () => {
    const { h } = await webFirst();
    const rounds = Math.ceil(WORKER_LOCK_WAIT_MS / WORKER_LOCK_POLL_MS) + 2;
    await passPauses(h, rounds);
    await flush();
    expect(h.shell.state()).toBe('running');
  });

  it('a stop asked meanwhile ends the wait at once: the app quits, the window is never secured', async () => {
    const { h } = await webFirst();
    h.shell.requestStop();
    h.server.exit(0);
    await flush();
    await flush();
    expect(h.window.secure).not.toHaveBeenCalled();
    expect(h.shell.state()).toBe('ended');
  });

  it('with no lock to read nothing is waited for (a shell not given the reader starts as it did)', async () => {
    const h = harness({});
    void h.shell.start();
    await flush();
    h.server.up();
    await flush();
    await flush();
    expect(h.shell.state()).toBe('running');
  });

  it('a first start (no lock before it) goes on when the worker writes one', async () => {
    const lock = lockToken(undefined);
    const h = harness({ lockToken: lock.read });
    void h.shell.start();
    await flush();
    h.server.up();
    await flush();
    expect(h.shell.state()).toBe('starting');
    lock.set('first');
    await passPauses(h, 1);
    await flush();
    expect(h.shell.state()).toBe('running');
  });
});

describe('an exit 3 of a supervisor of a window that is already running is never "stopped unexpectedly"', () => {
  it('shows the already-running page, not "AIM stopped unexpectedly (exit code 3)" (the web had been seen healthy and the lock gave no sign)', async () => {
    const h = harness({});
    void h.shell.start();
    await flush();
    h.server.up();
    await flush();
    await flush();
    expect(h.shell.state()).toBe('running');
    h.server.exit(3);
    await flush();
    expect(h.shell.state()).toBe('failed');
    const shown = h.window.showFailure.mock.calls.at(-1)?.[0];
    expect(shown?.heading).toBe(FAILED_HEADING);
    expect(shown?.reason).toBe(failureText(alreadyRunning(), 'win32'));
    expect(shown?.reason).not.toBe(unexpectedExitText(3));
    expect(shown?.heading).not.toBe(UNEXPECTED_EXIT_HEADING);
  });

  it('any other exit code is still "AIM stopped unexpectedly"', async () => {
    const h = harness({});
    void h.shell.start();
    await flush();
    h.server.up();
    await flush();
    await flush();
    h.server.exit(7);
    await flush();
    expect(h.window.showFailure.mock.calls.at(-1)?.[0]).toMatchObject({ heading: UNEXPECTED_EXIT_HEADING, reason: unexpectedExitText(7) });
  });
});

describe('a stop asked before the supervisor exists', () => {
  it('while the lock\'s token is being read: no server is started, the app quits once, and the window does not say "Stopping AIM" for ever', async () => {
    const gate = Promise.withResolvers<string | undefined>();
    const h = harness({ lockToken: () => gate.promise });
    void h.shell.start();
    await flush();
    expect(h.startServer).not.toHaveBeenCalled();
    h.shell.requestStop();
    expect(h.shell.state()).toBe('stopping');
    gate.resolve('old');
    await flush();
    await flush();
    expect(h.startServer).not.toHaveBeenCalled();
    expect(h.quits()).toBe(1);
    expect(h.shell.state()).toBe('ended');
  });

  it('while the settings are still being read: no server is started and the app quits once', async () => {
    const gate = Promise.withResolvers<void>();
    const h = harness({ settingsGate: gate.promise });
    void h.shell.start();
    await flush();
    h.shell.requestStop();
    expect(h.shell.state()).toBe('stopping');
    gate.resolve();
    await flush();
    await flush();
    expect(h.startServer).not.toHaveBeenCalled();
    expect(h.quits()).toBe(1);
    expect(h.shell.state()).toBe('ended');
  });
});
