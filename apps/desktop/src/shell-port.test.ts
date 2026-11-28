// When AIM's web port is taken at the start: the web ends before AIM was ever ready, and the shell finds out who holds the port WITHOUT talking to it. A leftover
// AIM of the user's own is ended and the start goes on once; anything else is never ended, and the page names the port and the program. Every case runs on fakes.
import { describe, expect, it, vi } from 'vitest';
import { expectedProof } from './proof.ts';
import { ServerStartError } from './server.ts';
import type { PortHolder, PortHolders } from './port-holder.ts';
import { FAILED_HEADING, PROOF_FAILED_TEXT, PROOF_NO_ANSWER_TEXT, WEB_ENDED_TEXT, portTakenText } from './texts.ts';
import { SECRET, flush, harness, running } from '../test/shell-harness.ts';
import type { Options } from '../test/shell-harness.ts';

const NODE = String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\aim\node\node.exe`;
const LEFTOVER: PortHolder = { pid: 4321, name: 'node.exe', path: NODE, owner: String.raw`ANNA-PC\José`, started: '20261121031500.123456+000' };
const PYTHON: PortHolder = { pid: 777, name: 'python.exe', path: String.raw`C:\Python\python.exe`, owner: String.raw`ANNA-PC\José`, started: '20261121031500.123456+000' };
const WEB_ENDED = { type: 'web', state: 'ended' } as const;
const exited70 = (): ServerStartError => new ServerStartError('exited', 'AIM stopped while it started (exit code 70)', 70);

/** The port holders' reader as a fake: what it finds, whether it calls the holders AIM's own, whether a lock is held and whether the end works. */
function fakeHolders(over: { found?: PortHolder[]; later?: Array<PortHolder[] | undefined>; unnamed?: boolean; findFails?: Error; own?: boolean; thisInstall?: boolean; lock?: boolean; ended?: boolean } = {}) {
  const found = over.unnamed === true ? undefined : (over.found ?? [LEFTOVER]);
  const later = [...(over.later ?? [])];
  let looks = 0;
  const find = vi.fn<PortHolders['find']>(() => {
    looks += 1;
    if (over.findFails !== undefined) return Promise.reject(over.findFails);
    // `later`: what the looks after the first answer, in order (an `undefined` is "the system cannot name the holder").
    return Promise.resolve(looks > 1 && later.length > 0 ? later.shift() : found);
  });
  const looksOwn = vi.fn<PortHolders['looksOwn']>((holders) => holders.length > 0 && (over.own ?? true));
  const ofThisInstall = vi.fn<PortHolders['ofThisInstall']>(() => over.thisInstall ?? over.own ?? true);
  const lockHeld = vi.fn<PortHolders['lockHeld']>(() => Promise.resolve(over.lock ?? false));
  const end = vi.fn<PortHolders['end']>(() => Promise.resolve(over.ended ?? true));
  const holders: PortHolders = { find, looksOwn, ofThisInstall, lockHeld, end };
  return { holders, find, looksOwn, ofThisInstall, lockHeld, end };
}

/**
 * A start whose web ends before it was ready: the supervisor says so first, and then ends (exit 70), which fails the start. `beforeEnd` runs after the shell has chosen
 * its port and before the supervisor says anything.
 */
async function webEndsDuringStart(options: Options, beforeEnd: (h: ReturnType<typeof harness>) => void = () => undefined) {
  const h = harness({ log: ['⨯ Failed to start server', 'Error: listen EADDRINUSE: address already in use 127.0.0.1:8000'], ...options });
  const started = h.shell.start();
  await flush();
  beforeEnd(h);
  h.say(WEB_ENDED);
  await flush();
  const finishFirst = async (): Promise<void> => {
    h.server.fail(exited70());
    await started;
    await flush();
  };
  return { h, started, finishFirst };
}

/** The reasons of the failed pages shown, in order. */
const reasons = (h: Awaited<ReturnType<typeof webEndsDuringStart>>['h']): string[] => h.window.showFailure.mock.calls.map(([failure]) => failure.reason);

describe('a holder that is not AIM\'s own leftover is never ended', () => {
  it('the page names the port and the program; nothing is sent to it, nothing is ended, and the start does not go on', async () => {
    const holders = fakeHolders({ found: [PYTHON], own: false });
    const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders });
    await finishFirst();
    expect(holders.find).toHaveBeenCalledWith(8000);
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, [PYTHON]));
    expect(reasons(h).at(-1)).toBe('Another program is using port 8000, which AIM needs (the program "python.exe", process 777). Close that program and start AIM again; if it is still running then, AIM moves to the next free ports.');
    expect(h.window.showFailure).toHaveBeenLastCalledWith({ heading: FAILED_HEADING, reason: portTakenText(8000, [PYTHON]), log: expect.arrayContaining(['Error: listen EADDRINUSE: address already in use 127.0.0.1:8000']) });
    expect(holders.end).not.toHaveBeenCalled();
    expect(holders.lockHeld).not.toHaveBeenCalled();
    expect(h.deps.askProof).not.toHaveBeenCalled();
    expect(h.events).not.toContain('askProof');
    expect(h.startServer).toHaveBeenCalledTimes(1);
    expect(h.shell.state()).toBe('failed');
  });

  it('is named at once, while the supervisor is still ending: the person is not made to wait for the stop', async () => {
    const holders = fakeHolders({ found: [PYTHON], own: false });
    const { h } = await webEndsDuringStart({ portHolders: holders.holders });
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, [PYTHON]));
  });

  it('one foreign holder among two keeps both: nothing is ended, and both are named', async () => {
    const holders = fakeHolders({ found: [LEFTOVER, PYTHON], own: false });
    const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders });
    await finishFirst();
    expect(reasons(h).at(-1)).toContain('(the program "node.exe", process 4321; the program "python.exe", process 777)');
    expect(holders.end).not.toHaveBeenCalled();
  });

  it('a holder the system would not describe is named by the port only', async () => {
    const holders = fakeHolders({ found: [{ pid: 12 }], own: false });
    const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders });
    await finishFirst();
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, []));
    expect(reasons(h).at(-1)).not.toContain('process');
  });

  it('a leftover while a live AIM holds the config lock is foreign: nothing is ended', async () => {
    const holders = fakeHolders({ own: true, lock: true });
    const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders });
    await finishFirst();
    expect(holders.lockHeld).toHaveBeenCalledTimes(1);
    expect(holders.end).not.toHaveBeenCalled();
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, [LEFTOVER]));
    expect(h.startServer).toHaveBeenCalledTimes(1);
  });

  it('a leftover whose end fails (it is no longer the process that was judged, or taskkill refused) is named, and the start does not go on', async () => {
    const holders = fakeHolders({ own: true, ended: false });
    const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders });
    await finishFirst();
    expect(holders.end).toHaveBeenCalledTimes(1);
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, [LEFTOVER]));
    expect(h.startServer).toHaveBeenCalledTimes(1);
    expect(h.note).not.toHaveBeenCalled();
  });

  it('the check runs for a start that failed with the exit code 70 and no status line (the line was lost)', async () => {
    const holders = fakeHolders({ found: [PYTHON], own: false });
    const h = harness({ portHolders: holders.holders });
    const started = h.shell.start();
    await flush();
    h.server.fail(exited70());
    await started;
    await flush();
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, [PYTHON]));
  });
});

describe('a second look that cannot name the holder ends nothing, on either system', () => {
  it.each(['win32', 'linux'] as const)('on %s: the first look found a leftover of this install, the look after the supervisor ended answers "cannot name it": the page names the port only and nothing is ended', async (platform) => {
    const holders = fakeHolders({ own: true, later: [undefined] });
    const { h, finishFirst } = await webEndsDuringStart({ platform, portHolders: holders.holders });
    await finishFirst();
    expect(holders.find).toHaveBeenCalledTimes(2);
    expect(holders.end).not.toHaveBeenCalled();
    expect(h.startServer).toHaveBeenCalledTimes(1);
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, undefined));
  });

  it.each(['win32', 'linux'] as const)('on %s: a second look that FAILS still keeps the first list (as before)', async (platform) => {
    const holders = fakeHolders({ own: true });
    holders.find.mockResolvedValueOnce([LEFTOVER]).mockRejectedValueOnce(new Error('table unreadable'));
    const { h, finishFirst } = await webEndsDuringStart({ platform, portHolders: holders.holders });
    await finishFirst();
    expect(holders.end).toHaveBeenCalledTimes(1);
    expect(h.startServer).toHaveBeenCalledTimes(2);
  });
});

describe('the generic page stays when the port is not the reason', () => {
  it('nobody listens on the port: the web ended for another reason', async () => {
    const holders = fakeHolders({ found: [] });
    const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders });
    await finishFirst();
    expect(reasons(h)).not.toContain(portTakenText(8000, []));
    expect(reasons(h).every((reason) => reason === WEB_ENDED_TEXT)).toBe(true);
    expect(holders.end).not.toHaveBeenCalled();
  });

  it('the table could not be read: the reason is the web\'s end, the failure is logged, nothing is ended', async () => {
    const holders = fakeHolders({ findFails: new Error('netstat failed') });
    const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders });
    await finishFirst();
    expect(reasons(h).every((reason) => reason === WEB_ENDED_TEXT)).toBe(true);
    expect(h.log).toHaveBeenCalledWith(expect.objectContaining({ message: 'netstat failed' }));
    expect(holders.end).not.toHaveBeenCalled();
  });

  it('no reader at all (a shell that was not given one) is what the shell always did', async () => {
    const { h, finishFirst } = await webEndsDuringStart({});
    await finishFirst();
    expect(reasons(h).every((reason) => reason === WEB_ENDED_TEXT)).toBe(true);
  });

  it('only a start that was never ready asks: a web that ends while AIM runs does not look at the port', async () => {
    const holders = fakeHolders({ found: [PYTHON], own: false });
    const h = await running({ portHolders: holders.holders });
    h.say(WEB_ENDED);
    await flush();
    expect(holders.find).not.toHaveBeenCalled();
    expect(h.shell.state()).toBe('failed');
  });
});

describe('a leftover AIM of the user\'s own is ended, and the start goes on once', () => {
  it('waits for the shell\'s own supervisor to be gone, asks for the lock, ends the leftover, says so in the log and starts again with a new window state, secret and proof', async () => {
    const holders = fakeHolders({ own: true });
    const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders });
    expect(holders.find).toHaveBeenCalledTimes(1);
    expect(holders.end).not.toHaveBeenCalled();
    expect(holders.lockHeld).not.toHaveBeenCalled();
    expect(h.startServer).toHaveBeenCalledTimes(1);
    await finishFirst();
    expect(holders.find).toHaveBeenCalledTimes(2);
    expect(holders.lockHeld).toHaveBeenCalledTimes(1);
    expect(holders.end).toHaveBeenCalledWith([LEFTOVER]);
    expect(h.note).toHaveBeenCalledTimes(1);
    expect(h.note.mock.calls[0]?.[0]).toContain('process 4321');
    expect(h.note.mock.calls[0]?.[0]).toContain(NODE);
    expect(h.note.mock.calls[0]?.[0]).toContain('8000');
    expect(h.startServer).toHaveBeenCalledTimes(2);
    expect(h.window.rearm).toHaveBeenCalledTimes(1);
    expect(h.shell.state()).toBe('starting');
    expect(h.events.lastIndexOf('rearm')).toBeLessThan(h.events.lastIndexOf('startServer'));
    expect(h.window.showStatus).toHaveBeenCalledTimes(2);
    h.servers[1]?.up();
    await flush();
    expect(h.window.secure).toHaveBeenCalledTimes(1);
    expect(h.window.loadApp).toHaveBeenCalledWith('http://127.0.0.1:8000');
    expect(h.shell.state()).toBe('running');
    expect(h.deps.newSecret).toHaveBeenCalledTimes(2);
    expect(h.deps.askProof).toHaveBeenCalledTimes(1);
  });

  it('the first start\'s end does nothing to the second one, in whatever order the supervisor\'s exit and the failure of the start come', async () => {
    const holders = fakeHolders({ own: true });
    const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders });
    await finishFirst();
    expect(h.shell.state()).toBe('starting');
    expect(h.showError).not.toHaveBeenCalled();
    expect(h.quits()).toBe(0);
    h.servers[1]?.up();
    await flush();
    expect(h.shell.state()).toBe('running');
    expect(h.servers[1]?.stop).not.toHaveBeenCalled();
  });

  it('starts again ONCE: a second web that ends the same way names the holder and ends nothing more', async () => {
    const holders = fakeHolders({ own: true });
    const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders });
    await finishFirst();
    h.sayTo(1, WEB_ENDED);
    await flush();
    h.servers[1]?.fail(exited70());
    await flush();
    expect(holders.end).toHaveBeenCalledTimes(1);
    expect(h.startServer).toHaveBeenCalledTimes(2);
    expect(h.shell.state()).toBe('failed');
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, [LEFTOVER]));
  });

  it('a port that is still taken after the end is named, with no second start (the wait is bounded)', async () => {
    const holders = fakeHolders({ own: true });
    const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders });
    vi.mocked(h.deps.isPortFree).mockResolvedValue(false);
    await finishFirst();
    for (let round = 0; round < 80 && h.shell.state() === 'failed' && reasons(h).at(-1) !== portTakenText(8000, [LEFTOVER]); round++) {
      for (const pause of h.sleeps.splice(0)) pause.end();
      await flush(); // NOSONAR S9382: one pause of the fake clock at a time
    }
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, [LEFTOVER]));
    expect(h.startServer).toHaveBeenCalledTimes(1);
  });

  it('a window that cannot begin again (it was secured) is named, and no second start is made', async () => {
    const holders = fakeHolders({ own: true });
    const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders, rearmRefused: true });
    await finishFirst();
    expect(h.startServer).toHaveBeenCalledTimes(1);
    expect(h.window.canRearm).toHaveBeenCalled();
    expect(h.window.rearm).not.toHaveBeenCalled();
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, [LEFTOVER]));
  });

  it('a stop that comes while it waits (the window is closed) ends nothing and starts nothing', async () => {
    const holders = fakeHolders({ own: true });
    const { h, started } = await webEndsDuringStart({ portHolders: holders.holders });
    h.shell.requestStop();
    h.server.fail(exited70());
    await started;
    await flush();
    expect(holders.end).not.toHaveBeenCalled();
    expect(h.startServer).toHaveBeenCalledTimes(1);
  });
});

describe('off Windows the port is named and nothing is ended', () => {
  it('a holder that cannot be named: the page names the port only when the port is taken', async () => {
    const holders = fakeHolders({ unnamed: true });
    const { h, finishFirst } = await webEndsDuringStart({ platform: 'linux', portHolders: holders.holders }, (started) => vi.mocked(started.deps.isPortFree).mockResolvedValue(false));
    await finishFirst();
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, undefined));
    expect(holders.end).not.toHaveBeenCalled();
  });

  it('and the generic page stays when the port is free', async () => {
    const holders = fakeHolders({ unnamed: true });
    const { h, finishFirst } = await webEndsDuringStart({ platform: 'linux', portHolders: holders.holders });
    await finishFirst();
    expect(reasons(h).every((reason) => reason === WEB_ENDED_TEXT)).toBe(true);
  });
});

/** A start whose web answers the health route but gives the wrong proof (a program on the port that wants the window's secret): the supervisor is stopped, and the look runs. */
async function proofFails(options: Options) {
  const h = harness({ proof: 'impostor', log: ['⨯ Failed to start server', 'Error: listen EADDRINUSE: address already in use 127.0.0.1:8000'], ...options });
  const started = h.shell.start();
  await flush();
  h.server.up();
  await started;
  await flush();
  return h;
}

describe('a start that fails on the proof is looked into the same way (a holder that answered the health route)', () => {
  it('a foreign holder gets the same named page, not the old text; the proof was asked once, nothing is ended and the start does not go on', async () => {
    const holders = fakeHolders({ found: [PYTHON], own: false });
    const h = await proofFails({ portHolders: holders.holders });
    expect(h.deps.askProof).toHaveBeenCalledTimes(1);
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, [PYTHON]));
    expect(reasons(h)).not.toContain(WEB_ENDED_TEXT);
    expect(holders.end).not.toHaveBeenCalled();
    expect(h.startServer).toHaveBeenCalledTimes(1);
    expect(h.shell.state()).toBe('failed');
    expect(h.window.secure).not.toHaveBeenCalled();
  });

  it('a leftover is ended once the supervisor has gone, the shell says so, and AIM starts again with a new secret and a right proof', async () => {
    const holders = fakeHolders({ own: true });
    const h = await proofFails({ portHolders: holders.holders });
    expect(holders.end).not.toHaveBeenCalled();
    h.server.exit(0);
    await flush();
    expect(holders.find).toHaveBeenCalledTimes(2);
    expect(holders.end).toHaveBeenCalledWith([LEFTOVER]);
    expect(h.note).toHaveBeenCalledTimes(1);
    expect(h.startServer).toHaveBeenCalledTimes(2);
    vi.mocked(h.deps.askProof).mockImplementation((_port, nonce) => Promise.resolve({ answered: true, proof: expectedProof(SECRET, nonce) }));
    h.servers[1]?.up();
    await flush();
    expect(h.shell.state()).toBe('running');
    expect(h.window.loadApp).toHaveBeenCalledWith('http://127.0.0.1:8000');
  });

  it('never ends twice in one run across both paths: a leftover ended after the web ended, then a proof that fails again, only names the holder', async () => {
    const holders = fakeHolders({ own: true });
    const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders, proof: 'impostor' });
    await finishFirst();
    expect(holders.end).toHaveBeenCalledTimes(1);
    h.servers[1]?.up();
    await flush();
    expect(h.shell.state()).toBe('failed');
    h.servers[1]?.exit(0);
    await flush();
    expect(holders.end).toHaveBeenCalledTimes(1);
    expect(h.startServer).toHaveBeenCalledTimes(2);
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, [LEFTOVER]));
  });

  it('the supervisor\'s own web, which the first look may have seen while it was ending, is not a leftover: when nothing holds the port after the stop, nothing is ended', async () => {
    const holders = fakeHolders({ own: true });
    const h = await proofFails({ portHolders: holders.holders });
    holders.find.mockImplementation(() => Promise.resolve([]));
    h.server.exit(0);
    await flush();
    expect(holders.end).not.toHaveBeenCalled();
    expect(h.startServer).toHaveBeenCalledTimes(1);
  });

  it('the old text stays where no holder can be found: nobody listens, the table cannot be read, or the shell has no reader', async () => {
    const none = await proofFails({ portHolders: fakeHolders({ found: [] }).holders });
    expect(reasons(none).at(-1)).toBe(PROOF_FAILED_TEXT);
    const broken = fakeHolders({ findFails: new Error('netstat failed') });
    const unreadable = await proofFails({ portHolders: broken.holders });
    expect(reasons(unreadable).at(-1)).toBe(PROOF_FAILED_TEXT);
    expect(unreadable.log).toHaveBeenCalledWith(expect.objectContaining({ message: 'netstat failed' }));
    const bare = await proofFails({});
    expect(reasons(bare).at(-1)).toBe(PROOF_FAILED_TEXT);
  });

  it('off Windows only the port is named', async () => {
    const holders = fakeHolders({ unnamed: true });
    const h = harness({ platform: 'linux', proof: 'impostor', portHolders: holders.holders });
    const started = h.shell.start();
    await flush();
    vi.mocked(h.deps.isPortFree).mockResolvedValue(false);
    h.server.up();
    await started;
    await flush();
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, undefined));
    expect(holders.end).not.toHaveBeenCalled();
  });

  it('a web that gave no proof at all (slow or hung) is not a stranger: the port is not looked at', async () => {
    const holders = fakeHolders({ found: [PYTHON], own: false });
    const h = harness({ proof: 'silent', portHolders: holders.holders });
    const started = h.shell.start();
    await flush();
    h.server.up();
    await started;
    await flush();
    expect(holders.find).not.toHaveBeenCalled();
    expect(reasons(h).at(-1)).toBe(PROOF_NO_ANSWER_TEXT);
  });
});

describe('what holds the port is named as it is NOW, and a later page never takes the place of the port page', () => {
  it('a look after the supervisor\'s exit that FAILS is logged and keeps the first list: that list is judged and named', async () => {
    const holders = fakeHolders({ own: false, thisInstall: true });
    holders.find.mockImplementationOnce(() => Promise.resolve([LEFTOVER]));
    holders.find.mockImplementation(() => Promise.reject(new Error('netstat failed')));
    const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders });
    await finishFirst();
    expect(h.log).toHaveBeenCalledWith(expect.objectContaining({ message: 'netstat failed' }));
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, [LEFTOVER]));
  });

  it('when the end answers false (the holder changed, was adopted, or the end was denied) the page names what holds the port NOW, not the holder that was judged', async () => {
    const holders = fakeHolders({ own: true, ended: false });
    holders.find.mockImplementationOnce(() => Promise.resolve([LEFTOVER]));
    holders.find.mockImplementationOnce(() => Promise.resolve([LEFTOVER]));
    holders.find.mockImplementation(() => Promise.resolve([PYTHON]));
    const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders });
    await finishFirst();
    expect(holders.end).toHaveBeenCalledWith([LEFTOVER]);
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, [PYTHON]));
    expect(reasons(h).at(-1)).not.toContain('4321');
  });

  it('and when that look fails, the judged holder is what is named', async () => {
    const holders = fakeHolders({ own: true, ended: false });
    holders.find.mockImplementationOnce(() => Promise.resolve([LEFTOVER]));
    holders.find.mockImplementationOnce(() => Promise.resolve([LEFTOVER]));
    holders.find.mockImplementation(() => Promise.reject(new Error('netstat failed')));
    const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders });
    await finishFirst();
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, [LEFTOVER]));
  });

  it('after the wait, a port that is still taken names what holds it then, not the holder that was ended', async () => {
    const holders = fakeHolders({ own: true });
    holders.find.mockImplementationOnce(() => Promise.resolve([LEFTOVER]));
    holders.find.mockImplementationOnce(() => Promise.resolve([LEFTOVER]));
    holders.find.mockImplementation(() => Promise.resolve([PYTHON]));
    const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders });
    vi.mocked(h.deps.isPortFree).mockResolvedValue(false);
    await finishFirst();
    for (let round = 0; round < 80 && reasons(h).at(-1) !== portTakenText(8000, [PYTHON]); round++) {
      for (const pause of h.sleeps.splice(0)) pause.end();
      await flush(); // NOSONAR S9382: one pause of the fake clock at a time
    }
    expect(holders.end).toHaveBeenCalledWith([LEFTOVER]);
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, [PYTHON]));
    expect(reasons(h).at(-1)).not.toContain('4321');
  });

  it('a window that cannot begin again names what holds the port then, too', async () => {
    const holders = fakeHolders({ own: true });
    holders.find.mockImplementationOnce(() => Promise.resolve([LEFTOVER]));
    holders.find.mockImplementationOnce(() => Promise.resolve([LEFTOVER]));
    holders.find.mockImplementation(() => Promise.resolve([PYTHON]));
    const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders, rearmRefused: true });
    await finishFirst();
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, [PYTHON]));
  });

  describe('a fresh look that finds nobody (the holder vanished while the end was refused) checks the port', () => {
    /** The first two looks name the leftover (and the end of it is refused), every later one finds nobody. */
    const vanishing = (over: Parameters<typeof fakeHolders>[0] = {}) => {
      const holders = fakeHolders({ own: true, ended: false, ...over });
      holders.find.mockImplementationOnce(() => Promise.resolve([LEFTOVER]));
      holders.find.mockImplementationOnce(() => Promise.resolve([LEFTOVER]));
      holders.find.mockImplementation(() => Promise.resolve([]));
      return holders;
    };

    it('a port that is free now: the shell starts again, once, and says so (nobody ended it and nobody holds the port: nothing stands in the way of a start)', async () => {
      const holders = vanishing();
      const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders });
      await finishFirst();
      expect(holders.end).toHaveBeenCalledWith([LEFTOVER]);
      expect(h.startServer).toHaveBeenCalledTimes(2);
      expect(h.window.rearm).toHaveBeenCalledTimes(1);
      expect(h.shell.state()).toBe('starting');
      expect(reasons(h)).not.toContain(portTakenText(8000, []));
      expect(h.note).toHaveBeenCalledTimes(1);
      expect(h.note.mock.calls[0]?.[0]).toContain('nobody holds port 8000 any more');
    });

    it('a port that is still taken: the sentence without a name, as before', async () => {
      const holders = vanishing();
      const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders });
      vi.mocked(h.deps.isPortFree).mockResolvedValue(false);
      await finishFirst();
      expect(reasons(h).at(-1)).toBe(portTakenText(8000, []));
      expect(h.startServer).toHaveBeenCalledTimes(1);
    });

    it('a start was made already in this run (or the window cannot begin again): the generic page stays, with no second start and no port page', async () => {
      const holders = vanishing({ ended: true });
      const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders, rearmRefused: true });
      await finishFirst();
      expect(holders.end).toHaveBeenCalledWith([LEFTOVER]);
      expect(h.startServer).toHaveBeenCalledTimes(1);
      expect(reasons(h)).not.toContain(portTakenText(8000, []));
      expect(reasons(h).every((reason) => reason === WEB_ENDED_TEXT)).toBe(true);
      expect(h.shell.state()).toBe('failed');
    });

    it('a stop that came meanwhile starts nothing', async () => {
      const holders = vanishing();
      const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders });
      h.shell.requestStop();
      await finishFirst();
      expect(h.startServer).toHaveBeenCalledTimes(1);
    });

    it('the start again for a free port does not use up the one for a leftover: a genuine leftover on the second start is still ended and the shell starts a third time (M5)', async () => {
      const holders = vanishing();
      holders.end.mockImplementationOnce(() => Promise.resolve(false));
      holders.end.mockImplementation(() => Promise.resolve(true));
      holders.find.mockReset();
      holders.find.mockImplementationOnce(() => Promise.resolve([LEFTOVER]));
      holders.find.mockImplementationOnce(() => Promise.resolve([LEFTOVER]));
      holders.find.mockImplementationOnce(() => Promise.resolve([]));
      holders.find.mockImplementationOnce(() => Promise.resolve([LEFTOVER]));
      holders.find.mockImplementationOnce(() => Promise.resolve([LEFTOVER]));
      holders.find.mockImplementation(() => Promise.resolve([]));
      const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders });
      await finishFirst();
      expect(h.startServer).toHaveBeenCalledTimes(2);
      h.sayTo(1, WEB_ENDED);
      await flush();
      h.servers[1]?.fail(exited70());
      await flush();
      await flush();
      expect(holders.end).toHaveBeenCalledTimes(2);
      expect(h.startServer).toHaveBeenCalledTimes(3);
      expect(h.note.mock.calls.map(([text]) => text)).toEqual([expect.stringContaining('nobody holds port 8000 any more'), expect.stringContaining('ended a leftover AIM')]);
    });
  });

  it('a pair the FIRST start stepped around is not saved again by a wait that follows a LATER start that did not step around (M4)', async () => {
    const holders = fakeHolders({ own: true });
    // The holder of 8000 at the start is not provably the user's own (the start steps around it); the leftover judged after the web's end is.
    holders.looksOwn.mockImplementationOnce(() => false);
    const h = harness({ portHolders: holders.holders, log: ['x'] });
    // 8000 is held while the first start chooses its ports, and free afterwards: the first start steps to 8002, the second takes the saved 8002 as it is.
    vi.mocked(h.deps.isPortFree).mockImplementation((port: number) => Promise.resolve(!(port === 8000 && h.startServer.mock.calls.length === 0)));
    const started = h.shell.start();
    await flush();
    expect(h.file()).toMatchObject({ webPort: 8002, workerPort: 8003 });
    h.say(WEB_ENDED);
    await flush();
    h.server.fail(exited70());
    await started;
    await flush();
    expect(h.startServer).toHaveBeenCalledTimes(2);
    expect(h.startServer.mock.calls[1]?.[0].webPort).toBe(8002);
    // The second start's supervisor then says "already running": the wait is over at once (the lock is free) and what it saves is nothing from the first start.
    h.servers[1]?.exit(3);
    h.servers[1]?.fail(new ServerStartError('already-running', 'AIM is already running on this config folder', 3));
    await flush();
    await flush();
    expect(h.file()).toMatchObject({ webPort: 8002, workerPort: 8003 });
    expect(h.startServer).toHaveBeenCalledTimes(3);
    expect(h.startServer.mock.calls[2]?.[0].webPort).toBe(8002);
  });

  it('a holder that is of this install is named only after the shell\'s own supervisor has gone: what the first look saw may have been that supervisor\'s own web, still ending', async () => {
    const holders = fakeHolders({ own: false, thisInstall: true });
    holders.find.mockImplementationOnce(() => Promise.resolve([LEFTOVER, PYTHON]));
    holders.find.mockImplementation(() => Promise.resolve([PYTHON]));
    const { h, finishFirst } = await webEndsDuringStart({ portHolders: holders.holders });
    expect(reasons(h).every((reason) => reason === WEB_ENDED_TEXT)).toBe(true);
    await finishFirst();
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, [PYTHON]));
    expect(reasons(h).at(-1)).not.toContain('4321');
  });

  it('a holder that cannot be of this install is named at once, without waiting for the supervisor', async () => {
    const holders = fakeHolders({ own: false, thisInstall: false, found: [PYTHON] });
    const { h } = await webEndsDuringStart({ portHolders: holders.holders });
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, [PYTHON]));
  });

  it('a generic page whose log is still being read when the port page is written never replaces it: the port page is the later, more specific failure, and is written last', async () => {
    const holders = fakeHolders({ found: [PYTHON], own: false, thisInstall: false });
    const gate = Promise.withResolvers<string[]>();
    const h = harness({ portHolders: holders.holders, log: ['the last line'] });
    const started = h.shell.start();
    await flush();
    vi.mocked(h.deps.readLog).mockImplementationOnce(() => gate.promise);
    h.say(WEB_ENDED);
    await flush();
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, [PYTHON]));
    const written = h.window.showFailure.mock.calls.length;
    gate.resolve(['late']);
    await flush();
    expect(h.window.showFailure.mock.calls).toHaveLength(written);
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, [PYTHON]));
    h.server.fail(exited70());
    await started;
    await flush();
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, [PYTHON]));
  });
});

/** A start whose saved web port is held when the shell begins: `taken` says whether it still is (the fake holders' end frees it). */
function startWithHeldPort(options: Options, holders: ReturnType<typeof fakeHolders>, state: { taken: boolean }) {
  const h = harness({ portHolders: holders.holders, ...options });
  vi.mocked(h.deps.isPortFree).mockImplementation((port: number) => Promise.resolve(!(state.taken && port === 8000)));
  return h;
}

describe('at the start, before the shell steps around a taken saved port (the web port): an own leftover is ended and the saved port kept', () => {
  it('ends it, says so, waits for the port, and keeps the SAVED port: desktop.json is not rewritten and the server is started on it', async () => {
    const holders = fakeHolders({ own: true });
    const state = { taken: true };
    holders.end.mockImplementation(() => {
      state.taken = false;
      return Promise.resolve(true);
    });
    const h = startWithHeldPort({}, holders, state);
    const started = h.shell.start();
    await flush();
    expect(holders.find).toHaveBeenCalledWith(8000);
    expect(holders.lockHeld).toHaveBeenCalledTimes(1);
    expect(holders.end).toHaveBeenCalledWith([LEFTOVER]);
    expect(h.note).toHaveBeenCalledTimes(1);
    expect(h.note.mock.calls[0]?.[0]).toContain('process 4321');
    expect(h.note.mock.calls[0]?.[0]).toContain('8000');
    expect(h.serverDeps().webPort).toBe(8000);
    expect(h.writeSettings).not.toHaveBeenCalled();
    expect(h.file().webPort).toBe(8000);
    h.server.up();
    await started;
    await flush();
    expect(h.shell.state()).toBe('running');
    expect(h.window.loadApp).toHaveBeenCalledWith('http://127.0.0.1:8000');
  });

  it('asks about the port only when it is taken: a free port starts no look at all', async () => {
    const holders = fakeHolders({ own: true });
    const h = startWithHeldPort({}, holders, { taken: false });
    const started = h.shell.start();
    await flush();
    h.server.up();
    await started;
    expect(holders.find).not.toHaveBeenCalled();
  });

  it('any other holder is stepped around EXACTLY as before: the next pair, written to desktop.json, nothing ended, nothing said', async () => {
    const holders = fakeHolders({ found: [PYTHON], own: false });
    const h = startWithHeldPort({}, holders, { taken: true });
    const started = h.shell.start();
    await flush();
    expect(holders.end).not.toHaveBeenCalled();
    expect(h.note).not.toHaveBeenCalled();
    expect(h.serverDeps().webPort).toBe(8002);
    expect(h.file().webPort).toBe(8002);
    h.server.up();
    await started;
  });

  it('a leftover while a live AIM holds the config lock, one whose end fails, an unreadable table and a platform that cannot name the holder are all stepped around', async () => {
    const cases: Array<[string, ReturnType<typeof fakeHolders>, Options]> = [
      ['the lock is held', fakeHolders({ own: true, lock: true }), {}],
      ['the end fails', fakeHolders({ own: true, ended: false }), {}],
      ['the table cannot be read', fakeHolders({ findFails: new Error('netstat failed') }), {}],
      ['nobody is found', fakeHolders({ found: [] }), {}],
      ['the platform cannot name a holder', fakeHolders({ unnamed: true }), { platform: 'linux' }],
    ];
    for (const [what, holders, options] of cases) {
      const h = startWithHeldPort(options, holders, { taken: true });
      const started = h.shell.start();
      await flush(); // NOSONAR S9382: one shell at a time
      expect(h.startServer, what).toHaveBeenCalled();
      expect(h.serverDeps().webPort, what).toBe(8002);
      expect(h.note, what).not.toHaveBeenCalled();
      h.server.up();
      await started; // NOSONAR S9382: as above
    }
  });

  it('a port that is still taken after the bounded wait is stepped around, and the end is not tried twice', async () => {
    const holders = fakeHolders({ own: true });
    const h = startWithHeldPort({}, holders, { taken: true });
    const started = h.shell.start();
    for (let round = 0; round < 80 && h.startServer.mock.calls.length === 0; round++) {
      await flush(); // NOSONAR S9382: one pause of the fake clock at a time
      for (const pause of h.sleeps.splice(0)) pause.end();
    }
    expect(holders.end).toHaveBeenCalledTimes(1);
    expect(h.serverDeps().webPort).toBe(8002);
    h.server.up();
    await started;
  });

  it('ends one leftover in a run, whichever place finds it: after one ended at the start, a web that ends later only names the holder', async () => {
    const holders = fakeHolders({ own: true });
    const state = { taken: true };
    holders.end.mockImplementation(() => {
      state.taken = false;
      return Promise.resolve(true);
    });
    const h = startWithHeldPort({}, holders, state);
    const started = h.shell.start();
    await flush();
    expect(holders.end).toHaveBeenCalledTimes(1);
    h.say(WEB_ENDED);
    await flush();
    h.server.fail(exited70());
    await started;
    await flush();
    expect(holders.end).toHaveBeenCalledTimes(1);
    expect(reasons(h).at(-1)).toBe(portTakenText(8000, [LEFTOVER]));
  });
});
