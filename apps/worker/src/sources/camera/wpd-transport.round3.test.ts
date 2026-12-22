import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ManualTimers } from '../../../test/helpers/manual-timers.ts';
import { ScriptedWpd, deviceOf, listOf } from '../../../test/helpers/scripted-wpd.ts';
import type { OpenCopy } from '../../../test/helpers/scripted-wpd.ts';
import { cameraLocalPath } from './transport.ts';
import type { CameraFile } from './transport.ts';
import { NO_ANSWER_MESSAGE, STAGING_SUFFIX, WPD_CANCEL_WAIT_MS, WPD_RESTART_RECHECKS, WPD_RESTART_RECHECK_MS, WPD_STALL_WINDOW_MS, WpdTransport } from './wpd-transport.ts';

/**
 * Helper restarts of the camera transport: the restart of a wedged device helper waits while the card reader may still be inside an eject on it (asking again, bounded), and says
 * why it was asked and whether it is a failure the user should hear of; a restart caused only by a missing FINAL reply after every file succeeded is not.
 * Also two cases of the progress look: a finished file whose event never comes, and a stale `.part`.
 */
const ID = String.raw`\\?\usb#vid_04a9&pid_32b4#0000a1b2c3d4#{6ac27878-a6fa-4155-ba85-f98f491d4f33}`;

let helper: ScriptedWpd;
let timers: ManualTimers;
let work: string;
let transport: WpdTransport;
let said: string[];
let asked: Array<{ reason: string; report: boolean } | undefined>;

beforeEach(async () => {
  helper = new ScriptedWpd();
  timers = new ManualTimers();
  said = [];
  asked = [];
  work = await mkdtemp(path.join(tmpdir(), 'aim-wpd-round3-'));
  helper.list = () => Promise.resolve(listOf([deviceOf(ID)]));
  helper.cancelsAnswerAtOnce = false;
  helper.restart = (why) => {
    asked.push(why);
    return Promise.resolve(true);
  };
  transport = new WpdTransport({ helper: () => helper, timers, newTag: () => 'tag', log: (line) => said.push(line) });
});

afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

const file = (relpath: string): CameraFile => {
  const parts = relpath.split('/');
  const name = parts.pop()!;
  return { relpath, size: 11, mtime: 0, handle: `h-${relpath}`, folder: `/${parts.join('/')}`, name };
};

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

async function land(copy: OpenCopy, f: CameraFile): Promise<void> {
  const target = cameraLocalPath(work, f);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, 'x'.repeat(f.size));
  copy.event({ handle: f.handle, path: target, size: f.size });
}

/** A copy that stalls and never answers its cancel: the batch ends after the cancel wait, and what is asked of the helper follows. */
async function wedged(): Promise<{ done: Promise<unknown> }> {
  const [port] = await transport.detect();
  const done = collect(transport.fetch(port!, [file('DCIM/A.JPG')], work)).catch((e: unknown) => e);
  await helper.whenCopies(1);
  await timers.whenArmed(WPD_STALL_WINDOW_MS);
  timers.fire(WPD_STALL_WINDOW_MS);
  await timers.whenArmed(WPD_CANCEL_WAIT_MS);
  timers.fire(WPD_CANCEL_WAIT_MS);
  return { done };
}

describe('the restart waits for an eject that may still be running on the helper', () => {
  it('does not ask while the card reader may be inside an eject, asks again after the recheck time, and asks once it has passed; the next copy waits for all of it', async () => {
    let busy = true;
    helper.ejectMayBeRunning = () => busy;
    const [port] = await transport.detect();
    const { done } = await wedged();
    const next = collect(transport.fetch(port!, [file('DCIM/N.JPG')], work));
    await timers.whenArmed(WPD_RESTART_RECHECK_MS);
    expect(asked).toEqual([]);
    timers.fire(WPD_RESTART_RECHECK_MS);
    await vi.waitFor(() => expect(timers.delays.filter((d) => d === WPD_RESTART_RECHECK_MS)).toHaveLength(2));
    expect(asked).toEqual([]);
    expect(helper.copies).toHaveLength(1);
    busy = false;
    timers.fire(WPD_RESTART_RECHECK_MS);
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    expect(await done).toMatchObject({ message: NO_ANSWER_MESSAGE });
    await helper.whenCopies(2);
    helper.copies[1]!.done(0);
    expect(await next).toEqual([]);
    expect(asked).toHaveLength(1);
  });

  it('asks at once when no eject may be running, with no recheck timer armed', async () => {
    helper.ejectMayBeRunning = () => false;
    const { done } = await wedged();
    await done;
    expect(asked).toHaveLength(1);
    expect(timers.delays).not.toContain(WPD_RESTART_RECHECK_MS);
  });

  it('gives up after the rechecks when an eject is somehow in flight for ever: no restart, said in the log, the line is freed so the next copy goes on', async () => {
    // An eject is "running" for as many looks as the first restart makes, and no more: the next copy asks again and finds it ended.
    let looks = 0;
    helper.ejectMayBeRunning = () => looks++ <= WPD_RESTART_RECHECKS;
    const [port] = await transport.detect();
    const { done } = await wedged();
    const next = collect(transport.fetch(port!, [file('DCIM/N.JPG')], work));
    for (let look = 1; look <= WPD_RESTART_RECHECKS; look++) {
      await timers.whenArmed(WPD_RESTART_RECHECK_MS); // NOSONAR S9382: one recheck after another
      timers.fire(WPD_RESTART_RECHECK_MS);
    }
    expect(await done).toMatchObject({ message: NO_ANSWER_MESSAGE });
    expect(asked).toEqual([]);
    expect(said.join('\n')).toMatch(/not restarted.*eject/);
    // The next copy asked for the restart again before it was sent, and the helper was restarted then.
    await helper.whenCopies(2);
    expect(asked).toHaveLength(1);
    helper.copies[1]!.done(0);
    expect(await next).toEqual([]);
    // The rechecks together are longer than the helper's worst case for an eject, so one that really is running has ended by then.
    expect(WPD_RESTART_RECHECKS * WPD_RESTART_RECHECK_MS).toBeGreaterThanOrEqual(30_000);
  });
});

describe('a restart says why it was asked and whether the user hears of it', () => {
  it('a stall is a failure the user hears of: the reason names the copy that did not answer its cancel', async () => {
    const { done } = await wedged();
    await done;
    expect(asked).toEqual([{ reason: expect.stringMatching(/did not answer its cancel/), report: true }]);
  });

  it('a final reply that never came after every file succeeded is logged with its reason and not reported as a failure of the import', async () => {
    const a = file('DCIM/A.JPG');
    const [port] = await transport.detect();
    const run = collect(transport.fetch(port!, [a], work));
    await helper.whenCopies(1);
    await land(helper.copies[0]!, a);
    await timers.whenArmed(WPD_CANCEL_WAIT_MS);
    timers.fire(WPD_CANCEL_WAIT_MS);
    expect(await run).toEqual([{ file: a, path: cameraLocalPath(work, a) }]);
    expect(asked).toEqual([{ reason: expect.stringMatching(/final reply/), report: false }]);
  });
});

describe('the progress look: the finished file whose event never comes, and a stale .part', () => {
  it('a finished file with no event counts once and then not again: the window is armed again once, and the next look cancels', async () => {
    const a = file('DCIM/A.JPG');
    const [port] = await transport.detect();
    const run = collect(transport.fetch(port!, [a], work)).catch((e: unknown) => e);
    await helper.whenCopies(1);
    const target = cameraLocalPath(work, a);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, 'x'.repeat(11));
    const windows = (): number => timers.delays.filter((d) => d === WPD_STALL_WINDOW_MS).length;
    timers.fire(WPD_STALL_WINDOW_MS);
    await vi.waitFor(() => expect(windows()).toBe(2));
    expect(helper.sent.some((s) => s.cmd === 'wpd.cancel')).toBe(false);
    timers.fire(WPD_STALL_WINDOW_MS);
    await vi.waitFor(() => expect(helper.sent.at(-1)).toMatchObject({ cmd: 'wpd.cancel' }));
    await timers.whenArmed(WPD_CANCEL_WAIT_MS);
    timers.fire(WPD_CANCEL_WAIT_MS);
    expect(await run).toMatchObject({ message: NO_ANSWER_MESSAGE });
  });

  it('a .part left in the work folder by an earlier copy is the helper’s refusal of that file, and that refusal is that file’s failure', async () => {
    const [a, b] = [file('DCIM/A.JPG'), file('DCIM/B.JPG')];
    const stale = `${cameraLocalPath(work, a)}${STAGING_SUFFIX}`;
    await mkdir(path.dirname(stale), { recursive: true });
    await writeFile(stale, 'left by an earlier copy');
    const [port] = await transport.detect();
    const run = collect(transport.fetch(port!, [a, b], work));
    await helper.whenCopies(1);
    // The helper refuses the file at once (its error event), and copies the next.
    helper.copies[0]!.event({ handle: a.handle, error: 'a partial file of that name is already in the folder; it was left as it is' });
    await land(helper.copies[0]!, b);
    helper.copies[0]!.done(1, 1);
    expect(await run).toEqual([
      { file: a, error: 'Download failed: a partial file of that name is already in the folder; it was left as it is' },
      { file: b, path: cameraLocalPath(work, b) },
    ]);
  });
});
