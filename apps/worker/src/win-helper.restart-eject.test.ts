import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { ManualTimers } from '../test/helpers/manual-timers.ts';
import { EJECT_WORST_CASE_MS, RESTART_KILL_WAIT_MS, WinHelper } from './win-helper.ts';
import type { HelperChild } from './win-helper.ts';

/**
 * Fix round 3 of Task 205: `restart()` judges "an eject is in flight" by what the HELPER may still be doing, not by what the client still waits for (a
 * client-side timeout removes the pending request while the helper may be inside the eject), and its wait for the old process to go is bounded.
 * Everything runs on stand-in processes and an injected clock and timer: nothing real is started or ended.
 */
const EJECT_CLIENT_TIMEOUT_MS = 9000;

/** A helper process in memory: answers hello and wpd.list, holds an eject (letter other than F) until told, and may refuse to die. */
class StubChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 4242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = 0;
  ignoreKill = false;
  readonly held: number[] = [];
  readonly stdin = new Writable({
    write: (chunk: Buffer, _encoding, done) => {
      for (const line of chunk.toString().split('\n')) if (line.trim() !== '') this.onRequest(JSON.parse(line) as { id: number; cmd: string; letter?: string });
      done();
    },
  });

  private onRequest(request: { id: number; cmd: string; letter?: string }): void {
    if (request.cmd === 'hello') this.reply(request.id, { version: 'stub', commands: ['hello', 'volume.eject', 'wpd.list'] });
    else if (request.cmd === 'wpd.list') this.reply(request.id, { devices: [], unreadable: [] });
    else if (request.cmd === 'volume.eject' && request.letter === 'F') this.reply(request.id, {});
    else if (request.cmd === 'volume.eject') this.held.push(request.id);
  }

  reply(id: number, body: object): void {
    this.stdout.write(`${JSON.stringify({ id, ok: true, ...body })}\n`);
  }

  kill(): boolean {
    this.killed += 1;
    if (!this.ignoreKill) this.exit();
    return true;
  }

  exit(): void {
    if (this.exitCode !== null) return;
    this.exitCode = 0;
    this.emit('close', 0, null);
  }
}

let children: StubChild[];
let timers: ManualTimers;
let clock: number;
let reports: string[];
let logs: string[];

beforeEach(() => {
  children = [];
  timers = new ManualTimers();
  clock = 1_000_000;
  reports = [];
  logs = [];
});

async function start(): Promise<WinHelper> {
  return WinHelper.start({
    path: 'stub',
    spawn: () => {
      const child = new StubChild();
      children.push(child);
      return child as unknown as HelperChild;
    },
    log: (line) => logs.push(line),
    report: (message) => reports.push(message),
    restart: 'once-a-minute',
    now: () => clock,
    timer: (fn, ms) => timers.after(ms, fn),
  });
}

/** Sends an eject the stub holds, and has the client's own timeout fire for it: the request is rejected, the helper is still "working". */
async function timedOutEject(helper: WinHelper): Promise<void> {
  const eject = helper.request('volume.eject', { letter: 'E' }, { timeoutMs: EJECT_CLIENT_TIMEOUT_MS }).catch((e: unknown) => e);
  await vi.waitFor(() => expect(children[0]!.held).toHaveLength(1));
  timers.fire(EJECT_CLIENT_TIMEOUT_MS);
  expect(await eject).toMatchObject({ code: 'TIMEOUT' });
}

describe('an eject in flight is what the helper may still be doing', () => {
  it('is about thirty seconds: the helper’s own bounds are a 2 s lock window and a 3 s verification, and its dismount, allow-removal and eject calls carry none of their own', () => {
    expect(EJECT_WORST_CASE_MS).toBe(30_000);
    expect(EJECT_WORST_CASE_MS).toBeGreaterThan(2000 + 3000);
  });

  it('an eject whose client timeout has fired while the helper is still working refuses the restart, and allows it once the helper’s worst case has passed since it was sent', async () => {
    const helper = await start();
    await timedOutEject(helper);
    expect(await helper.restart()).toBe(false);
    expect(children).toHaveLength(1);
    expect(children[0]!.killed).toBe(0);
    clock += EJECT_WORST_CASE_MS - 1;
    expect(await helper.restart()).toBe(false);
    expect(children[0]!.killed).toBe(0);
    clock += 1;
    expect(await helper.restart()).toBe(true);
    expect(children).toHaveLength(2);
  });

  it('says so: the helper reports an eject may be running, from the moment it was sent until its reply or the worst case', async () => {
    const helper = await start();
    expect(helper.ejectMayBeRunning()).toBe(false);
    await timedOutEject(helper);
    expect(helper.ejectMayBeRunning()).toBe(true);
    clock += EJECT_WORST_CASE_MS;
    expect(helper.ejectMayBeRunning()).toBe(false);
  });

  it('an eject that replied allows the restart at once', async () => {
    const helper = await start();
    await helper.request('volume.eject', { letter: 'F' });
    expect(helper.ejectMayBeRunning()).toBe(false);
    expect(await helper.restart()).toBe(true);
    expect(children).toHaveLength(2);
  });

  it('a late reply to an eject whose client timeout fired ends it at once', async () => {
    const helper = await start();
    await timedOutEject(helper);
    expect(await helper.restart()).toBe(false);
    children[0]!.reply(children[0]!.held[0]!, {});
    await vi.waitFor(() => expect(helper.ejectMayBeRunning()).toBe(false));
    expect(await helper.restart()).toBe(true);
  });

  it('an eject that is still pending, with no timeout at all, also stops counting after the worst case: nothing is "in flight" for ever', async () => {
    const helper = await start();
    const eject = helper.request('volume.eject', { letter: 'E' }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(children[0]!.held).toHaveLength(1));
    expect(await helper.restart()).toBe(false);
    clock += EJECT_WORST_CASE_MS;
    expect(await helper.restart()).toBe(true);
    expect(await eject).toMatchObject({ code: 'HELPER_DIED' });
  });
});

describe('the wait for the old process to go is bounded', () => {
  it('a process that ignores the kill: after the wait the restart answers false, is reported once as failed, starts no second helper beside the live one, and reads as an outage', async () => {
    const helper = await start();
    children[0]!.ignoreKill = true;
    const restarting = helper.restart();
    await timers.whenArmed(RESTART_KILL_WAIT_MS);
    expect(children[0]!.killed).toBe(1);
    timers.fire(RESTART_KILL_WAIT_MS);
    expect(await restarting).toBe(false);
    expect(children).toHaveLength(1);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatch(/^The Windows helper stopped and could not be restarted \(.*did not end.*\): what it provides is not available\.$/);
    // An outage: nothing is sent to the helper that would not go, and a request says so.
    expect(helper.has('hello')).toBe(false);
    await expect(helper.request('wpd.list')).rejects.toMatchObject({ code: 'HELPER_UNAVAILABLE' });
    expect(await helper.restart()).toBe(false);
    // When it does go at last, it is started again as after a crash.
    children[0]!.exit();
    await vi.waitFor(() => expect(children).toHaveLength(2));
    await vi.waitFor(() => expect(helper.has('hello')).toBe(true));
  });

  it('a process that ends in time leaves no timer armed, and the restart goes on as before', async () => {
    const helper = await start();
    expect(await helper.restart()).toBe(true);
    expect(timers.pending).toEqual([]);
  });
});

describe('a restart that was asked for says why, and is reported only when it matters', () => {
  it('is logged with its reason and reported to the user when the caller says so', async () => {
    const helper = await start();
    expect(await helper.restart({ reason: 'a copy did not answer its cancel', report: true })).toBe(true);
    expect(logs.some((l) => l.includes('a copy did not answer its cancel'))).toBe(true);
    expect(reports).toHaveLength(1);
  });

  it('is logged with its reason and NOT reported when the caller says it is no failure of anything the user asked for', async () => {
    const helper = await start();
    expect(await helper.restart({ reason: 'the final reply of a copy did not come after every file was done', report: false })).toBe(true);
    expect(reports).toEqual([]);
    expect(logs.some((l) => l.includes('the final reply of a copy did not come after every file was done'))).toBe(true);
    expect(helper.has('hello')).toBe(true);
  });
});
