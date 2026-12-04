// A start right after a killed AIM: the supervisor of the earlier run is still stopping and holds the config folder's lock, so the new server answers "already running". The shell holds
// Electron's single-instance lock (it is the only AIM.exe of this user), so it waits for the lock, saying why, and starts. Every case runs on fakes.
import { describe, expect, it, vi } from 'vitest';
import { PREVIOUS_RUN_POLL_MS, PREVIOUS_RUN_WAITING_LINE, PREVIOUS_RUN_WAIT_MS, previousRunStoppedLine } from './previous-run.ts';
import type { PortHolders } from './port-holder.ts';
import { ServerStartError } from './server.ts';
import { PREVIOUS_RUN_DETAIL, PROOF_NO_ANSWER_TEXT, STARTING_DETAIL, STARTING_HEADING, failureText } from './texts.ts';
import { flush, harness } from '../test/shell-harness.ts';
import type { Options } from '../test/shell-harness.ts';

const alreadyRunning = (): ServerStartError => new ServerStartError('already-running', 'AIM is already running on this config folder', 3);

/** The port holders' reader, of which only the lock matters here: held until the test frees it. */
function lockReader(initiallyHeld = true) {
  const state = { held: initiallyHeld };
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
    lockHeld,
    free: () => {
      state.held = false;
    },
  };
}

/** A start whose supervisor says "already running" (exit code 3) before it was ready. */
async function alreadyRunningStart(options: Options = {}) {
  const lock = lockReader();
  const h = harness({ portHolders: lock.holders, log: ['the last line'], ...options });
  const started = h.shell.start();
  await flush();
  h.server.exit(3);
  h.server.fail(alreadyRunning());
  await flush();
  return { h, lock, started };
}

/** Ends the pauses the shell is in, one after another, `times` times (each ends the pause that is waiting and lets the shell look again). */
async function passPauses(h: ReturnType<typeof harness>, times: number): Promise<void> {
  for (let done = 0; done < times; done += 1) {
    const next = h.sleeps.shift();
    if (next === undefined) return;
    next.end();
    await flush();
  }
}

describe('a start that finds the earlier run still stopping (D1)', () => {
  it('says AIM is waiting for its previous run, not that it could not start, while the config lock is held', async () => {
    const { h, lock } = await alreadyRunningStart();
    expect(h.window.showStatus).toHaveBeenLastCalledWith(STARTING_HEADING, PREVIOUS_RUN_DETAIL);
    expect(PREVIOUS_RUN_DETAIL).toContain('Another run of AIM is still using this settings folder, most likely the previous run, still stopping');
    expect(PREVIOUS_RUN_DETAIL).toContain('waits up to a minute');
    expect(h.window.showFailure).not.toHaveBeenCalled();
    expect(h.shell.state()).toBe('starting');
    expect(lock.lockHeld).toHaveBeenCalled();
    expect(h.startServer).toHaveBeenCalledTimes(1);
    expect(h.note).toHaveBeenCalledWith(PREVIOUS_RUN_WAITING_LINE);
  });

  it('starts again in the same window once the lock is free, and the second start is an ordinary one', async () => {
    const { h, lock } = await alreadyRunningStart();
    await passPauses(h, 3);
    expect(h.startServer).toHaveBeenCalledTimes(1);
    lock.free();
    await passPauses(h, 1);
    expect(h.startServer).toHaveBeenCalledTimes(2);
    expect(h.window.showStatus).toHaveBeenLastCalledWith(STARTING_HEADING, STARTING_DETAIL);
    expect(h.window.rearm).toHaveBeenCalledTimes(1);
    h.servers[1]?.up();
    await flush();
    expect(h.shell.state()).toBe('running');
    expect(h.window.loadApp).toHaveBeenCalledWith('http://127.0.0.1:8000');
    expect(h.window.showFailure).not.toHaveBeenCalled();
    expect(h.note).toHaveBeenCalledWith(previousRunStoppedLine(0));
  });

  it('waits for the saved web port to be free too (the old web may still be ending) before it starts', async () => {
    const lock = lockReader(false);
    const h = harness({ portHolders: lock.holders });
    let taken = 0;
    let looks = 0;
    // The web port is free at the first start's checks, and the old web holds it for the first two looks after "already running".
    (h.deps.isPortFree as ReturnType<typeof vi.fn>).mockImplementation((port: number) => {
      if (port !== 8000 || taken === 0) return Promise.resolve(true);
      looks += 1;
      return Promise.resolve(looks > taken);
    });
    void h.shell.start();
    await flush();
    taken = 2;
    h.server.exit(3);
    h.server.fail(alreadyRunning());
    await flush();
    expect(h.startServer).toHaveBeenCalledTimes(1);
    await passPauses(h, 10);
    expect(h.startServer).toHaveBeenCalledTimes(2);
    expect(looks).toBeGreaterThanOrEqual(3);
  });

  it('saves the pair the first start stepped around again (the old web held it), so the start that follows takes it and the saved ports do not drift', async () => {
    const lock = lockReader(true);
    const h = harness({ portHolders: lock.holders });
    let oldWeb = true;
    (h.deps.isPortFree as ReturnType<typeof vi.fn>).mockImplementation((port: number) => Promise.resolve(!(port === 8000 && oldWeb)));
    void h.shell.start();
    await flush();
    // The old web held 8000: the first start took the next pair and remembered it.
    expect(h.file()).toMatchObject({ webPort: 8002, workerPort: 8003 });
    h.server.exit(3);
    h.server.fail(alreadyRunning());
    await flush();
    lock.free();
    oldWeb = false;
    await passPauses(h, 1);
    expect(h.file()).toMatchObject({ webPort: 8000, workerPort: 8001 });
    expect(h.startServer).toHaveBeenCalledTimes(2);
    expect(h.startServer.mock.calls[1]?.[0].webPort).toBe(8000);
  });

  it('ends the wait at the bound with the page that was always shown: the lock still held after the whole wait', async () => {
    const { h } = await alreadyRunningStart();
    const rounds = Math.ceil(PREVIOUS_RUN_WAIT_MS / PREVIOUS_RUN_POLL_MS);
    await passPauses(h, rounds - 1);
    expect(h.window.showFailure).not.toHaveBeenCalled();
    await passPauses(h, 3);
    expect(h.window.showFailure).toHaveBeenCalledTimes(1);
    expect(h.window.showFailure).toHaveBeenCalledWith({ heading: 'AIM could not start', reason: failureText(alreadyRunning(), 'win32'), log: ['the last line'] });
    expect(h.shell.state()).toBe('failed');
    expect(h.startServer).toHaveBeenCalledTimes(1);
  });

  it('a stop asked meanwhile ends the wait at once: the app quits, nothing is started', async () => {
    const { h, lock } = await alreadyRunningStart();
    const looks = lock.lockHeld.mock.calls.length;
    h.shell.requestStop();
    await flush();
    expect(h.shell.state()).toBe('ended');
    expect(h.quits()).toBe(1);
    lock.free();
    await passPauses(h, 5);
    expect(lock.lockHeld.mock.calls).toHaveLength(looks);
    expect(h.startServer).toHaveBeenCalledTimes(1);
    expect(h.window.showFailure).not.toHaveBeenCalled();
  });

  it('a window closed meanwhile is the same stop', async () => {
    const { h } = await alreadyRunningStart();
    h.shell.windowsClosed();
    await flush();
    expect(h.shell.state()).toBe('ended');
    expect(h.startServer).toHaveBeenCalledTimes(1);
  });

  it('a second "already running" after the start again is waited for too (the folder was taken again), and a run does not wait for ever: after MAX_PREVIOUS_RUN_WAITS the failed page', async () => {
    const { h, lock } = await alreadyRunningStart();
    lock.free();
    await passPauses(h, 1);
    expect(h.startServer).toHaveBeenCalledTimes(2);
    // The second start's supervisor says so too: the wait again (the lock is free now, so the third start follows), not the failed page.
    h.servers[1]?.exit(3);
    h.servers[1]?.fail(alreadyRunning());
    await flush();
    expect(h.window.showFailure).not.toHaveBeenCalled();
    expect(h.startServer).toHaveBeenCalledTimes(3);
    h.servers[2]?.exit(3);
    h.servers[2]?.fail(alreadyRunning());
    await flush();
    expect(h.startServer).toHaveBeenCalledTimes(4);
    // The fourth refusal is past the third wait: the page.
    h.servers[3]?.exit(3);
    h.servers[3]?.fail(alreadyRunning());
    await flush();
    expect(h.window.showFailure).toHaveBeenCalledTimes(1);
    expect(h.startServer).toHaveBeenCalledTimes(4);
    expect(h.shell.state()).toBe('failed');
  });

  it('a window that cannot begin again gets the failed page, after the lock is free', async () => {
    const { h, lock } = await alreadyRunningStart({ rearmRefused: true });
    lock.free();
    await passPauses(h, 1);
    expect(h.startServer).toHaveBeenCalledTimes(1);
    expect(h.window.showFailure).toHaveBeenCalledTimes(1);
  });

  it('with no reader of the lock the page is the failed one at once, as before', async () => {
    const h = harness({ log: ['x'] });
    void h.shell.start();
    await flush();
    h.server.exit(3);
    h.server.fail(alreadyRunning());
    await flush();
    expect(h.window.showFailure).toHaveBeenCalledTimes(1);
    expect(h.shell.state()).toBe('failed');
  });

  it('a start that failed for another reason is not waited for', async () => {
    const lock = lockReader();
    const h = harness({ portHolders: lock.holders });
    void h.shell.start();
    await flush();
    h.server.exit(1);
    h.server.fail(new ServerStartError('exited', 'x', 1));
    await flush();
    expect(lock.lockHeld).not.toHaveBeenCalled();
    expect(h.shell.state()).toBe('failed');
  });

  describe('a supervisor whose "already running" exit comes AFTER the start failed on its proof (the web was ending with it; the real smoke saw it)', () => {
    /** A start whose proof gets no answer twice (the web is already going), so the failed page of the proof is shown before the supervisor has exited. */
    async function proofLostFirst() {
      const lock = lockReader();
      const h = harness({ portHolders: lock.holders, proof: 'silent', log: ['the last line'] });
      void h.shell.start();
      await flush();
      h.server.up();
      await flush();
      await flush();
      expect(h.window.showFailure).toHaveBeenLastCalledWith({ heading: 'AIM could not start', reason: PROOF_NO_ANSWER_TEXT, log: ['the last line'] });
      return { h, lock };
    }

    it('is the same wait: the starting page says AIM waits for the previous run, and the start goes on when it is gone', async () => {
      const { h, lock } = await proofLostFirst();
      h.server.exit(3);
      await flush();
      expect(h.shell.state()).toBe('starting');
      expect(h.window.showStatus).toHaveBeenLastCalledWith(STARTING_HEADING, PREVIOUS_RUN_DETAIL);
      lock.free();
      await passPauses(h, 1);
      expect(h.startServer).toHaveBeenCalledTimes(2);
    });

    it('a stop meanwhile ends the wait at once', async () => {
      const { h } = await proofLostFirst();
      h.server.exit(3);
      await flush();
      h.shell.requestStop();
      await flush();
      expect(h.shell.state()).toBe('ended');
      expect(h.startServer).toHaveBeenCalledTimes(1);
    });

    it('at the bound the already-running page is shown, which is what the exit code says', async () => {
      const { h } = await proofLostFirst();
      h.server.exit(3);
      await flush();
      await passPauses(h, Math.ceil(PREVIOUS_RUN_WAIT_MS / PREVIOUS_RUN_POLL_MS) + 2);
      expect(h.shell.state()).toBe('failed');
      expect(h.window.showFailure).toHaveBeenLastCalledWith({ heading: 'AIM could not start', reason: failureText(alreadyRunning(), 'win32'), log: ['the last line'] });
    });

    it('any other exit code leaves the page of the proof as it was', async () => {
      const { h, lock } = await proofLostFirst();
      const looks = lock.lockHeld.mock.calls.length;
      h.server.exit(1);
      await flush();
      expect(h.shell.state()).toBe('failed');
      expect(lock.lockHeld.mock.calls).toHaveLength(looks);
      expect(h.window.showFailure).toHaveBeenCalledTimes(1);
    });

    it('with no reader of the lock the page of the proof stays', async () => {
      const h = harness({ proof: 'silent', log: [] });
      void h.shell.start();
      await flush();
      h.server.up();
      await flush();
      await flush();
      h.server.exit(3);
      await flush();
      expect(h.window.showFailure).toHaveBeenCalledTimes(1);
      expect(h.shell.state()).toBe('failed');
    });
  });

  it('a supervisor that ended during the proof with exit code 3 is the same: the wait, then the start', async () => {
    const lock = lockReader();
    const h = harness({ portHolders: lock.holders });
    (h.deps.askProof as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      h.server.exit(3);
      await flush();
      return { answered: false };
    });
    void h.shell.start();
    await flush();
    h.server.up();
    await flush();
    await flush();
    expect(h.window.showStatus).toHaveBeenLastCalledWith(STARTING_HEADING, PREVIOUS_RUN_DETAIL);
    expect(h.window.showFailure).not.toHaveBeenCalled();
    lock.free();
    await passPauses(h, 1);
    expect(h.startServer).toHaveBeenCalledTimes(2);
  });
});
