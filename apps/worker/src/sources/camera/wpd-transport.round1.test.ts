import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Materialized } from '@aim/core/plugins';
import { ManualTimers } from '../../../test/helpers/manual-timers.ts';
import { ScriptedWpd, deviceOf, listOf } from '../../../test/helpers/scripted-wpd.ts';
import type { OpenCopy } from '../../../test/helpers/scripted-wpd.ts';
import { cameraLocalPath } from './transport.ts';
import type { CameraFile, CameraListing, CameraPort } from './transport.ts';
import {
  NO_ANSWER_MESSAGE,
  SIZE_UNKNOWN,
  WPD_CANCEL_WAIT_MS,
  WPD_LIST_GIVE_UP_MS,
  WPD_LIST_TIMEOUT_MS,
  WPD_SLOWEST_BYTES_PER_S,
  WPD_STALL_FLOOR_MS,
  WpdTransport,
  portKeyOf,
  stallWindowMs,
} from './wpd-transport.ts';
import type { WpdHelper } from './wpd-transport.ts';

/**
 * Fix round 1 of Task 205: the store token of a card slot, the bound on a copy that never answers, a list that never answers, two instances
 * over one helper, and an event after the final reply. The first round's cases are in `wpd-transport.test.ts`.
 */

const ID = String.raw`\\?\usb#vid_04a9&pid_32b4#0000a1b2c3d4#{6ac27878-a6fa-4155-ba85-f98f491d4f33}`;
const OTHER = String.raw`\\?\usb#vid_054c&pid_0c03#cafe#{6ac27878-a6fa-4155-ba85-f98f491d4f33}`;
const CAMERA = deviceOf(ID);
const GIB4 = 4_294_967_297;
const HALF = 2 * 1024 * 1024;

let helper: ScriptedWpd;
let timers: ManualTimers;
let work: string;
let transport: WpdTransport;
let tags: number;
let said: string[];

beforeEach(async () => {
  helper = new ScriptedWpd();
  timers = new ManualTimers();
  tags = 0;
  said = [];
  work = await mkdtemp(path.join(tmpdir(), 'aim-wpd-round1-'));
  helper.list = () => Promise.resolve(listOf([CAMERA]));
  transport = new WpdTransport({ helper: () => helper, timers, newTag: () => `tag-${++tags}`, log: (line) => said.push(line) });
});

afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

const camera = async (): Promise<CameraPort> => {
  const [port] = await transport.detect();
  return port!;
};

const file = (relpath: string, over: Partial<CameraFile> = {}): CameraFile => {
  const parts = relpath.split('/');
  const name = parts.pop()!;
  return { relpath, size: 11, mtime: 0, handle: `h-${relpath}`, folder: `/${parts.join('/')}`, name, ...over };
};

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

/** Writes the file where the core asked for it (what the real helper does) and sends its event. */
async function land(copy: OpenCopy, f: CameraFile, size = f.size, content = 'x'.repeat(size)): Promise<void> {
  const target = cameraLocalPath(work, f);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
  copy.event({ handle: f.handle, path: target, size });
}

describe('two card slots (the store token)', () => {
  const dual = (): void => {
    helper.files = () =>
      Promise.resolve({
        files: [
          { handle: 'a1', relpath: 'DCIM/100X/IMG_0001.JPG', store: 'store1', size: 11, modified: null },
          { handle: 'a2', relpath: 'DCIM/100X/IMG_0001.JPG', store: 'store2', size: 11, modified: null },
        ],
        storages: 2,
      });
  };

  it('puts the store in folder, as the PTP/IP transport does, and keeps relpath store-less so a card’s history keys match across transports', async () => {
    const port = await camera();
    dual();
    const listing = (await transport.list(port)) as CameraListing;
    expect(listing.files.map((f) => [f.relpath, f.folder, f.name])).toEqual([
      ['DCIM/100X/IMG_0001.JPG', '/store1/DCIM/100X', 'IMG_0001.JPG'],
      ['DCIM/100X/IMG_0001.JPG', '/store2/DCIM/100X', 'IMG_0001.JPG'],
    ]);
    // The folders the core reads the camera roots from have no store, as with the other transports.
    expect([...listing.folders].toSorted()).toEqual(['DCIM', 'DCIM/100X']);
  });

  it('copies each slot’s file to its own place with its own bytes: the path the core asked for includes the store segment', async () => {
    const port = await camera();
    dual();
    const [a, b] = ((await transport.list(port)) as CameraListing).files;
    const first = collect(transport.fetch(port, [a!], work));
    await helper.whenCopies(1);
    await land(helper.copies[0]!, a!, 11, 'slot one...');
    helper.copies[0]!.done(1);
    const second = collect(transport.fetch(port, [b!], work));
    await helper.whenCopies(2);
    await land(helper.copies[1]!, b!, 11, 'slot two...');
    helper.copies[1]!.done(1);
    const results = [...(await first), ...(await second)];
    expect(results.map((r) => ('path' in r ? path.relative(work, r.path).split(path.sep).join('/') : r.error))).toEqual([
      'store1/DCIM/100X/IMG_0001.JPG',
      'store2/DCIM/100X/IMG_0001.JPG',
    ]);
    expect(await readFile(cameraLocalPath(work, a!), 'utf8')).toBe('slot one...');
    expect(await readFile(cameraLocalPath(work, b!), 'utf8')).toBe('slot two...');
  });

  it('a token that changed between wpd.files and wpd.copy (a card swapped in between) is that file’s failure: the file is not at the place computed, and no other path is yielded', async () => {
    const port = await camera();
    dual();
    const [a] = ((await transport.list(port)) as CameraListing).files;
    const run = collect(transport.fetch(port, [a!], work));
    await helper.whenCopies(1);
    // The helper resolved the store again at the copy and wrote it under another token.
    await land(helper.copies[0]!, { ...a!, folder: '/store9/DCIM/100X' }, 11, 'other card.');
    helper.copies[0]!.done(1);
    const [result] = await run;
    expect(result).toMatchObject({ file: a, error: expect.stringContaining('not in the work folder') });
    expect('path' in result!).toBe(false);
  });

  it('a file whose entry has no store (an older helper) keeps the folder it always had', async () => {
    const port = await camera();
    helper.files = () => Promise.resolve({ files: [{ handle: 'o', relpath: 'DCIM/A.JPG', size: 1, modified: null }], storages: 1 });
    expect(((await transport.list(port)) as CameraListing).files[0]?.folder).toBe('/DCIM');
  });
});

describe('the bound on a copy that never answers (R1124: a timeout is a case for wpd.cancel)', () => {
  /** A copy of these files, what was yielded before it ended, and the error it ended in. */
  async function started(files: CameraFile[], signal?: AbortSignal): Promise<{ done: Promise<{ got: Materialized[]; error?: Error }> }> {
    const port = await camera();
    const got: Materialized[] = [];
    const done = (async (): Promise<{ got: Materialized[]; error?: Error }> => {
      try {
        for await (const r of transport.fetch(port, files, work, signal)) got.push(r);
      } catch (e) {
        return { got, error: e as Error };
      }
      return { got };
    })();
    await helper.whenCopies(helper.copies.length + 1);
    return { done };
  }

  it('is at least the floor, and more for a file too big to move in that time at the slowest rate; a file of unknown size takes the floor', () => {
    expect(WPD_STALL_FLOOR_MS).toBe(10 * 60_000);
    expect(WPD_SLOWEST_BYTES_PER_S).toBe(HALF);
    expect(stallWindowMs(0)).toBe(WPD_STALL_FLOOR_MS);
    expect(stallWindowMs(100 * 1024 * 1024)).toBe(WPD_STALL_FLOOR_MS);
    expect(stallWindowMs(GIB4)).toBe(Math.ceil((GIB4 / HALF) * 1000));
    expect(stallWindowMs(GIB4)).toBeGreaterThan(WPD_STALL_FLOOR_MS);
    expect(stallWindowMs(SIZE_UNKNOWN)).toBe(WPD_STALL_FLOOR_MS);
  });

  it('cancels the copy in the helper when its file does not arrive in time, waits for the copy’s own reply, and fails what did not land with the no-answer message', async () => {
    const { done } = await started([file('DCIM/A.JPG'), file('DCIM/B.JPG')]);
    await timers.whenArmed(WPD_STALL_FLOOR_MS);
    timers.fire(WPD_STALL_FLOOR_MS);
    const { got, error } = await done;
    expect(helper.sent.at(-1)).toEqual({ cmd: 'wpd.cancel', args: { tag: 'tag-1' } });
    expect(error?.message).toBe(NO_ANSWER_MESSAGE);
    expect(got).toEqual([]);
  });

  it('is re-armed by each file that arrives: the next file gets its own window, and the files done before the stall stay valid', async () => {
    const [a, b] = [file('DCIM/A.JPG'), file('DCIM/B.JPG')];
    const { done } = await started([a, b]);
    await timers.whenArmed(WPD_STALL_FLOOR_MS);
    await land(helper.copies[0]!, a);
    await vi.waitFor(() => expect(timers.delays.filter((d) => d === WPD_STALL_FLOOR_MS)).toHaveLength(2));
    timers.fire(WPD_STALL_FLOOR_MS);
    const { got, error } = await done;
    expect(got).toEqual([{ file: a, path: cameraLocalPath(work, a) }]);
    expect(error?.message).toBe(NO_ANSWER_MESSAGE);
  });

  it('gives a file of 4 GiB the window its size needs at the slowest rate, and one of unknown size the floor', async () => {
    const { done } = await started([file('DCIM/BIG.MP4', { size: GIB4 })]);
    expect(timers.pending).toEqual([Math.ceil((GIB4 / HALF) * 1000)]);
    helper.copies[0]!.done(0);
    await done;
    const second = await started([file('DCIM/U.MP4', { size: SIZE_UNKNOWN })]);
    expect(timers.pending).toEqual([WPD_STALL_FLOOR_MS]);
    helper.copies[1]!.done(0);
    await second.done;
  });

  it('leaves no timer armed when the copy ends by itself', async () => {
    const a = file('DCIM/A.JPG');
    const { done } = await started([a]);
    await land(helper.copies[0]!, a);
    helper.copies[0]!.done(1);
    await done;
    expect(timers.pending).toEqual([]);
  });

  it('frees the line for the next camera’s copy even when the helper never replies to the cancel: after the cancel wait the batch ends and the next copy starts', async () => {
    helper.cancelsAnswerAtOnce = false;
    const { done } = await started([file('DCIM/A.JPG')]);
    const port = await camera();
    const waiting = collect(transport.fetch(port, [file('DCIM/N.JPG')], work));
    await timers.whenArmed(WPD_STALL_FLOOR_MS);
    timers.fire(WPD_STALL_FLOOR_MS);
    await timers.whenArmed(WPD_CANCEL_WAIT_MS);
    expect(helper.copies).toHaveLength(1);
    timers.fire(WPD_CANCEL_WAIT_MS);
    expect((await done).error?.message).toBe(NO_ANSWER_MESSAGE);
    await helper.whenCopies(2);
    helper.copies[1]!.done(0);
    expect(await waiting).toEqual([]);
  });

  it('a stall is not a cancel by the job: the job’s own cancel still marks the files cancelled', async () => {
    const abort = new AbortController();
    const a = file('DCIM/A.JPG');
    const { done } = await started([a], abort.signal);
    abort.abort();
    const { got, error } = await done;
    expect(error).toBeUndefined();
    expect(got).toEqual([{ file: a, error: 'Download failed: Cancelled' }]);
  });
});

describe('a wpd.list that never answers', () => {
  it('is given up on after its own time, a new list is asked, and the old one’s late reply is not believed', async () => {
    let late: (reply: unknown) => void = () => undefined;
    helper.list = () => new Promise((resolve) => (late = resolve));
    const first = transport.detect();
    await timers.whenArmed(WPD_LIST_TIMEOUT_MS);
    timers.fire(WPD_LIST_TIMEOUT_MS);
    expect(await first).toEqual([]);
    await timers.whenArmed(WPD_LIST_GIVE_UP_MS);
    timers.fire(WPD_LIST_GIVE_UP_MS);
    helper.list = () => Promise.resolve(listOf([deviceOf(OTHER)]));
    expect((await transport.detect()).map((p) => p.key)).toEqual([portKeyOf(OTHER)]);
    expect(helper.commandsSent()).toEqual(['wpd.list', 'wpd.list']);
    late(listOf([CAMERA]));
    await Promise.resolve();
    expect((await transport.detect()).map((p) => p.key)).toEqual([portKeyOf(OTHER)]);
  });
});

describe('two transports over one helper (two Camera (USB) instances)', () => {
  it('share the helper’s one copy: the second instance’s batch waits for the first’s reply instead of racing it into BUSY', async () => {
    const other = new WpdTransport({ helper: () => helper, timers, newTag: () => `other-${++tags}`, log: (line) => said.push(line) });
    const port = await camera();
    const [otherPort] = await other.detect();
    const first = collect(transport.fetch(port, [file('DCIM/A.JPG')], work));
    const second = collect(other.fetch(otherPort!, [file('DCIM/B.JPG')], work));
    await helper.whenCopies(1);
    await Promise.resolve();
    expect(helper.copies).toHaveLength(1);
    helper.copies[0]!.done(0);
    await first;
    await helper.whenCopies(2);
    helper.copies[1]!.done(0);
    await second;
  });
});

describe('an event after the final reply', () => {
  it('is ignored: it names no result and changes nothing', async () => {
    let send: (event: Record<string, unknown>) => void = () => undefined;
    const raw: WpdHelper = {
      has: () => true,
      request: <T,>(cmd: string, _args?: object, opts?: { onEvent?: (e: Record<string, unknown>) => void }): Promise<T> => {
        if (cmd === 'wpd.list') return Promise.resolve(listOf([CAMERA]) as T);
        send = (event) => opts?.onEvent?.({ id: 1, event: 'file', ...event });
        return Promise.resolve({ copied: 0, failed: 0 } as T);
      },
    };
    const mine = new WpdTransport({ helper: () => raw, timers, newTag: () => 'x', log: (l) => said.push(l) });
    const [port] = await mine.detect();
    const a = file('DCIM/A.JPG');
    expect(await collect(mine.fetch(port!, [a], work))).toEqual([]);
    send({ handle: a.handle, error: 'too late' });
    await Promise.resolve();
    expect(timers.pending).toEqual([]);
  });
});
