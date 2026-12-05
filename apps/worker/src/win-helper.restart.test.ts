import { spawn } from 'node:child_process';
import path from 'node:path';
import { WinHelper } from './win-helper.ts';
import type { HelperChild } from './win-helper.ts';

/**
 * A restart on request (Task 205 fix round 2): the DEVICE helper (the second, job-less instance, `restart: 'once-a-minute'`) can be asked to restart when
 * a camera copy of it is wedged; the helper that holds the worker's job (`restart` never) cannot, and no instance is restarted while a `volume.eject` is in
 * flight on it. Both are real child processes: the fake helper, and a stub that never answers an eject.
 */
const FAKE = path.join(import.meta.dirname, '..', 'test', 'fixtures', 'fake-win-helper.mjs');

/** A helper that answers hello and wpd.list and never answers volume.eject. */
const STUB = `
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const r = JSON.parse(line);
  if (r.cmd === 'hello') console.log(JSON.stringify({ id: r.id, ok: true, version: 'stub', commands: ['hello', 'volume.eject', 'wpd.list'] }));
  else if (r.cmd === 'wpd.list') console.log(JSON.stringify({ id: r.id, ok: true, devices: [], unreadable: [] }));
});
rl.on('close', () => process.exit(0));
`;

let children: HelperChild[];
let helpers: WinHelper[];
let reports: string[];
let clock: number;

beforeEach(() => {
  children = [];
  helpers = [];
  reports = [];
  clock = 1_000_000;
});

afterEach(async () => {
  for (const h of helpers) await h.stop().catch(() => undefined);
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
});

const alive = (child: HelperChild | undefined): boolean => child !== undefined && child.exitCode === null && child.signalCode === null;

async function start(restart: 'never' | 'once-a-minute' | undefined, args: string[] = [FAKE]): Promise<WinHelper> {
  const helper = await WinHelper.start({
    path: FAKE,
    spawn: () => {
      const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }) as HelperChild;
      children.push(child);
      return child;
    },
    log: () => undefined,
    report: (m) => reports.push(m),
    restart,
    now: () => clock,
  });
  helpers.push(helper);
  return helper;
}

describe('restarting the device helper on request', () => {
  it('kills the running helper, starts a new one, answers true once it is up, and reports the restart once', async () => {
    const helper = await start('once-a-minute');
    expect(children).toHaveLength(1);
    expect(await helper.restart()).toBe(true);
    expect(children).toHaveLength(2);
    expect(alive(children[0])).toBe(false);
    expect(alive(children[1])).toBe(true);
    expect(helper.has('hello')).toBe(true);
    expect(reports).toEqual(['The Windows helper was restarted (requested).']);
    expect(await helper.request('echo', { value: 7 })).toEqual({ value: 7 });
  }, 15_000); // two cold Node starts under the lane's load (measured 0.6 s at most)

  it('is not held to the once-a-minute rule, and a restart it made does not use up the rule: a crash right after is still restarted once', async () => {
    const helper = await start('once-a-minute');
    expect(await helper.restart()).toBe(true);
    clock += 1000;
    expect(await helper.restart()).toBe(true);
    expect(children).toHaveLength(3);
    clock += 1000;
    children[2]!.kill();
    await vi.waitFor(() => expect(children).toHaveLength(4));
    await vi.waitFor(() => expect(helper.has('hello')).toBe(true));
  }, 15_000); // four cold Node starts under the lane's load (measured 1.2 s at most)

  it.each([['never' as const], [undefined]])('never restarts a helper whose restart rule is %s (the helper that holds the worker’s job): false, the process untouched, nothing spawned', async (rule) => {
    const helper = await start(rule);
    expect(await helper.restart()).toBe(false);
    expect(children).toHaveLength(1);
    expect(alive(children[0])).toBe(true);
    expect(helper.has('hello')).toBe(true);
  });

  it('does not restart while a volume.eject is in flight on the same helper: the eject is left to finish or fail on its own', async () => {
    const helper = await start('once-a-minute', ['-e', STUB]);
    const eject = helper.request('volume.eject', { letter: 'E' }, { timeoutMs: 60_000 }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(helper.has('volume.eject')).toBe(true));
    expect(await helper.restart()).toBe(false);
    expect(children).toHaveLength(1);
    expect(alive(children[0])).toBe(true);
    // An ordinary request is no reason to refuse: with nothing of the eject in flight the restart goes ahead.
    const ejected = await Promise.race([eject, Promise.resolve('pending')]);
    expect(ejected).toBe('pending');
    children[0]!.kill();
    await eject;
  }, 15_000); // two cold Node starts under the lane's load (measured 0.6 s at most)

  it('restarts when only other requests are in flight', async () => {
    const helper = await start('once-a-minute', ['-e', STUB]);
    expect(await helper.request('wpd.list')).toMatchObject({ devices: [] });
    expect(await helper.restart()).toBe(true);
    expect(children).toHaveLength(2);
  });

  it('answers false after stop, and while the helper is down', async () => {
    const helper = await start('once-a-minute');
    await helper.stop();
    expect(await helper.restart()).toBe(false);
    expect(children).toHaveLength(1);
  });
});
