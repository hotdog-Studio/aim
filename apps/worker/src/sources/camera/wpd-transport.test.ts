import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BusyError } from '@aim/core/plugins';
import type { Materialized } from '@aim/core/plugins';
import { ManualTimers } from '../../../test/helpers/manual-timers.ts';
import { ScriptedWpd, deviceOf, listOf } from '../../../test/helpers/scripted-wpd.ts';
import type { OpenCopy } from '../../../test/helpers/scripted-wpd.ts';
import { HelperError } from '../../win-helper.ts';
import { cameraLocalPath } from './transport.ts';
import type { CameraFile, CameraListing, CameraPort } from './transport.ts';
import {
  CAMERA_GONE_MESSAGE,
  HELPER_DOWN_MESSAGE,
  NOT_LISTED_MESSAGE,
  SIZE_UNKNOWN,
  WPD_CANCEL_WAIT_MS,
  WPD_FILES_TIMEOUT_MS,
  WPD_LIST_TIMEOUT_MS,
  WpdTransport,
  portKeyOf,
} from './wpd-transport.ts';

/**
 * The WPD transport against a scripted helper: what each helper reply and event means to the camera core, with the helper's
 * `wpd.cancel` and outage rules. The real helper over the wire (and the fake exe) is `wpd.journey.test.ts`.
 */

const ID = String.raw`\\?\usb#vid_04a9&pid_32b4#0000a1b2c3d4#{6ac27878-a6fa-4155-ba85-f98f491d4f33}`;
const OTHER = String.raw`\\?\usb#vid_054c&pid_0c03#cafe#{6ac27878-a6fa-4155-ba85-f98f491d4f33}`;
const CAMERA = deviceOf(ID);
const GIB4 = 4_294_967_297;

let helper: ScriptedWpd;
let timers: ManualTimers;
let work: string;
let transport: WpdTransport;
let tags: number;
/** What the transport said in its log: nothing reaches the console in these tests. */
let said: string[];

beforeEach(async () => {
  helper = new ScriptedWpd();
  timers = new ManualTimers();
  tags = 0;
  said = [];
  work = await mkdtemp(path.join(tmpdir(), 'aim-wpd-transport-'));
  helper.list = () => Promise.resolve(listOf([CAMERA]));
  transport = new WpdTransport({ helper: () => helper, timers, newTag: () => `tag-${++tags}`, log: (line) => said.push(line), tz: 'UTC' });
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

describe('detect and identify', () => {
  it('lists a camera as a port that is not a network one, named as the gphoto2 type names it, and asks the helper once', async () => {
    const ports = await transport.detect();
    expect(ports).toEqual([{ key: portKeyOf(ID), network: false, model: 'Canon EOS R5' }]);
    expect(helper.commandsSent()).toEqual(['wpd.list']);
  });

  it('keys a camera by a short, file-name-safe digest of the device id, the same whatever the case of the id', () => {
    const key = portKeyOf(ID);
    expect(key).toMatch(/^wpd:[\da-f]{16}$/);
    expect(portKeyOf(ID.toUpperCase())).toBe(key);
    expect(portKeyOf(OTHER)).not.toBe(key);
    expect(key).not.toMatch(/[\\#?{}]/);
  });

  it('identifies from the last list, with no request: the serial made safe, the model and the name the card shows', async () => {
    helper.list = () => Promise.resolve(listOf([deviceOf(ID, { vendor: 'Sony Corporation', model: 'ZV-E10', serial: ' 12/34\\56 ' })]));
    const port = await camera();
    const before = helper.sent.length;
    expect(await transport.identify(port)).toEqual({ serial: '12_34_56', model: 'Sony ZV-E10', label: 'Sony ZV-E10', vendor: 'Sony Corporation' });
    expect(helper.sent).toHaveLength(before);
  });

  it('leaves the serial out when the camera says none, so the core falls back to the model and the port', async () => {
    helper.list = () => Promise.resolve(listOf([deviceOf(ID, { serial: null }), deviceOf(OTHER, { serial: '   ', model: null, name: 'Pixel 7', vendor: null })]));
    const ports = await transport.detect();
    expect(ports.map((p) => p.model)).toEqual(['Canon EOS R5', 'Pixel 7']);
    expect((await transport.identify(ports[0]!)).serial).toBeUndefined();
    expect((await transport.identify(ports[1]!)).serial).toBeUndefined();
  });

  it('lists a device Windows would not let AIM open as a port the core finds busy, by the name Windows gives it', async () => {
    helper.list = () => Promise.resolve(listOf([], [{ id: OTHER, name: 'Pixel 7', code: 'BUSY' }, { id: ID, name: 'Camera', code: 'FAILED' }]));
    const ports = await transport.detect();
    expect(ports.map((p) => [p.model, p.network])).toEqual([['Pixel 7', false], ['Camera', false]]);
    await expect(transport.identify(ports[0]!)).rejects.toBeInstanceOf(BusyError);
    const other = await transport.identify(ports[1]!).catch((e: unknown) => e);
    expect(other).toBeInstanceOf(Error);
    expect(other).not.toBeInstanceOf(BusyError);
  });

  it('never lists a mass-storage device as a camera, even if the helper let one through', async () => {
    helper.list = () => Promise.resolve(listOf([deviceOf(OTHER, { protocol: 'MSC: 1.00' }), CAMERA, deviceOf('mtp-phone', { protocol: 'mtp: 1.00' })]));
    expect((await transport.detect()).map((p) => p.key)).toEqual([portKeyOf(ID), portKeyOf('mtp-phone')]);
  });

  it('ignores a list entry that is not a device and a reply that is not a list, and keeps what it knew', async () => {
    await transport.detect();
    helper.list = () => Promise.resolve({ devices: 'no' });
    expect((await transport.detect()).map((p) => p.key)).toEqual([portKeyOf(ID)]);
    helper.list = () => Promise.resolve(listOf([null, 4, { id: '' }, { vendor: 'x' }, CAMERA]));
    expect((await transport.detect()).map((p) => p.key)).toEqual([portKeyOf(ID)]);
  });

  it('takes a camera away only when a list that worked no longer holds it', async () => {
    await transport.detect();
    helper.list = () => Promise.resolve(listOf([]));
    expect(await transport.detect()).toEqual([]);
    await expect(transport.identify({ key: portKeyOf(ID), network: false })).rejects.toThrow(NOT_LISTED_MESSAGE);
  });

  it('keeps a listed camera listed while the helper is down or restarting, adds no new one, and reads the list again when it is back', async () => {
    await transport.detect();
    helper.up = false;
    helper.list = () => Promise.resolve(listOf([CAMERA, deviceOf(OTHER)]));
    const before = helper.sent.length;
    expect((await transport.detect()).map((p) => p.key)).toEqual([portKeyOf(ID)]);
    expect(helper.sent).toHaveLength(before);
    // The camera that was listed can still be identified from what the helper last said.
    expect((await transport.identify({ key: portKeyOf(ID), network: false })).serial).toBe('000A1B2C3D4E');
    helper.up = true;
    expect((await transport.detect()).map((p) => p.key)).toEqual([portKeyOf(ID), portKeyOf(OTHER)]);
  });

  it('keeps a listed camera when the helper dies in the middle of the list', async () => {
    await transport.detect();
    helper.list = () => Promise.reject(new HelperError('HELPER_DIED', 'The Windows helper stopped (exit code 1)'));
    expect((await transport.detect()).map((p) => p.key)).toEqual([portKeyOf(ID)]);
  });

  it('keeps no more than one wpd.list outstanding: a list that hangs is waited for, not asked again', async () => {
    let answer: (reply: unknown) => void = () => undefined;
    helper.list = () => new Promise((resolve) => (answer = resolve));
    const first = transport.detect();
    await timers.whenArmed(WPD_LIST_TIMEOUT_MS);
    const second = transport.detect();
    // The poll that found the list outstanding does not wait for it: it has the last list at once, with no timer of its own.
    expect(await second).toEqual([]);
    expect(timers.pending.filter((ms) => ms === WPD_LIST_TIMEOUT_MS)).toHaveLength(1);
    timers.fire(WPD_LIST_TIMEOUT_MS);
    // Neither poll got an answer, so nothing is listed yet; neither asked twice.
    expect(await first).toEqual([]);
    expect(helper.commandsSent()).toEqual(['wpd.list']);
    answer(listOf([CAMERA]));
    await Promise.resolve();
    helper.list = () => Promise.resolve(listOf([CAMERA]));
    expect((await transport.detect()).map((p) => p.key)).toEqual([portKeyOf(ID)]);
  });
});

describe('list', () => {
  const answer = (files: unknown[], storages = 1): void => {
    helper.files = () => Promise.resolve({ files, storages });
  };

  it('maps each file to its folder, name, relpath, handle, size and time, with the device clock read as if UTC', async () => {
    const port = await camera();
    answer([
      { handle: 'o1', relpath: 'DCIM/100CANON/IMG_0001.JPG', size: 11, modified: '2024-03-15T14:30:12' },
      { handle: 'o2', relpath: 'DCIM/100CANON/IMG_0002.JPG', size: 12, modified: '2024-03-15T14:30:13.4' },
      { handle: 'o3', relpath: 'TOP.JPG', size: 1, modified: null },
    ]);
    const listing = (await transport.list(port)) as CameraListing;
    expect(listing.files).toEqual([
      { relpath: 'DCIM/100CANON/IMG_0001.JPG', size: 11, mtime: Date.UTC(2024, 2, 15, 14, 30, 12), handle: 'o1', folder: '/DCIM/100CANON', name: 'IMG_0001.JPG' },
      { relpath: 'DCIM/100CANON/IMG_0002.JPG', size: 12, mtime: Date.UTC(2024, 2, 15, 14, 30, 13), handle: 'o2', folder: '/DCIM/100CANON', name: 'IMG_0002.JPG' },
      { relpath: 'TOP.JPG', size: 1, mtime: 0, handle: 'o3', folder: '/', name: 'TOP.JPG' },
    ]);
    expect(helper.sent.at(-1)).toMatchObject({ cmd: 'wpd.files', args: { device: ID } });
  });

  it.each([['garbage'], [''], ['2024-13-45T99:99:99'], ['2024-02-31T10:00:00'], ['1969-12-31T23:59:59'], [42], [undefined]])(
    'gives a file whose date is %j no time (0), as a PTP/IP camera does',
    async (modified) => {
      const port = await camera();
      answer([{ handle: 'o', relpath: 'DCIM/A.JPG', size: 1, modified }]);
      expect(((await transport.list(port)) as CameraListing).files[0]?.mtime).toBe(0);
    },
  );

  it('keeps the exact size of a file of 4 GiB and one byte, and gives a file of unknown size the same stand-in a PTP/IP camera gets', async () => {
    const port = await camera();
    answer([
      { handle: 'a', relpath: 'DCIM/BIG.MP4', size: GIB4, modified: null },
      { handle: 'b', relpath: 'DCIM/UNKNOWN.MP4', size: null, modified: null },
      { handle: 'c', relpath: 'DCIM/ODD.MP4', size: -1, modified: null },
      { handle: 'd', relpath: 'DCIM/FRAC.MP4', size: 1.5, modified: null },
    ]);
    const sizes = ((await transport.list(port)) as CameraListing).files.map((f) => f.size);
    expect(sizes).toEqual([4_294_967_297, SIZE_UNKNOWN, SIZE_UNKNOWN, SIZE_UNKNOWN]);
    expect(SIZE_UNKNOWN).toBe(0xffffffff);
  });

  it('names every folder of the files, and DCIM for a store that holds one with nothing in it', async () => {
    const port = await camera();
    answer([{ handle: 'o1', relpath: 'DCIM/100CANON/A.JPG', size: 1, modified: null }, { handle: 'o2', relpath: 'Pictures/B.JPG', size: 1, modified: null }]);
    expect([...((await transport.list(port)) as CameraListing).folders].toSorted()).toEqual(['DCIM', 'DCIM/100CANON', 'Pictures']);
    answer([], 1);
    expect(await transport.list(port)).toEqual({ files: [], folders: ['DCIM'] });
    answer([], 0);
    expect(await transport.list(port)).toEqual({ files: [], folders: [] });
  });

  it('splits a relpath on / only: a name that holds anything else is the core’s to judge, and the helper’s own rule judges it again at the copy', async () => {
    const port = await camera();
    answer([{ handle: 'o', relpath: String.raw`DCIM/a\b:c.jpg`, size: 1, modified: null }]);
    expect(((await transport.list(port)) as CameraListing).files[0]).toMatchObject({ folder: '/DCIM', name: String.raw`a\b:c.jpg` });
  });

  it('skips an entry with no handle or relpath and says so in the log', async () => {
    const port = await camera();
    answer([null, { relpath: 'DCIM/A.JPG' }, { handle: 'h' }, { handle: 'ok', relpath: 'DCIM/B.JPG', size: 1 }]);
    expect(((await transport.list(port)) as CameraListing).files.map((f) => f.handle)).toEqual(['ok']);
    expect(said.join('\n')).toContain('3 entries');
  });

  it('a device read whole (no storage has a DCIM) lists its files and folders, with no DCIM folder invented, for the importer’s camera-folder rule to judge', async () => {
    const port = await camera();
    helper.files = () =>
      Promise.resolve({
        files: [{ handle: 'm1', relpath: 'DCIM_OLD/A.JPG', size: 1, modified: null }, { handle: 'm2', relpath: 'PRIVATE/M4ROOT/CLIP/C0001.MP4', size: 2, modified: null }],
        storages: 0,
        storageCount: 1,
        whole: true,
      });
    const listing = (await transport.list(port)) as CameraListing;
    expect(listing.files.map((f) => f.relpath)).toEqual(['DCIM_OLD/A.JPG', 'PRIVATE/M4ROOT/CLIP/C0001.MP4']);
    expect([...listing.folders].toSorted()).toEqual(['DCIM_OLD', 'PRIVATE', 'PRIVATE/M4ROOT', 'PRIVATE/M4ROOT/CLIP']);
    expect(said).toEqual([]);
  });

  it('tells a device with storages and nothing on them from one with no storage at all, in the log', async () => {
    const port = await camera();
    helper.files = () => Promise.resolve({ files: [], storages: 0, storageCount: 2, whole: true });
    expect(await transport.list(port)).toEqual({ files: [], folders: [] });
    expect(said.at(-1)).toBe('wpd: Canon EOS R5 shows 2 storages, none with a DCIM folder, and no file on any of them: nothing to import from it');
    helper.files = () => Promise.resolve({ files: [], storages: 1, storageCount: 1, whole: false });
    await transport.list(port);
    expect(said.at(-1)).toBe('wpd: Canon EOS R5 shows 1 storage and no file on them: nothing to import from it');
    helper.files = () => Promise.reject(new HelperError('BUSY', 'The device shows no storage: it is locked, has no card, or is in use by another program'));
    await expect(transport.list(port)).rejects.toBeInstanceOf(BusyError);
    expect(said.at(-1)).toBe('wpd: Canon EOS R5: The device shows no storage: it is locked, has no card, or is in use by another program');
    // An older helper that does not count its storages says nothing.
    said.length = 0;
    helper.files = () => Promise.resolve({ files: [], storages: 0 });
    await transport.list(port);
    expect(said).toEqual([]);
  });

  it('is BusyError when the helper says the device is locked or in use, and a plain message for a camera that went away', async () => {
    const port = await camera();
    helper.files = () => Promise.reject(new HelperError('BUSY', 'locked'));
    await expect(transport.list(port)).rejects.toBeInstanceOf(BusyError);
    helper.files = () => Promise.reject(new HelperError('DEVICE_GONE', 'gone'));
    await expect(transport.list(port)).rejects.toThrow(CAMERA_GONE_MESSAGE);
    helper.files = () => Promise.reject(new HelperError('NOT_FOUND', 'no such device'));
    await expect(transport.list(port)).rejects.toThrow(NOT_LISTED_MESSAGE);
    helper.files = () => Promise.reject(new HelperError('FAILED', 'COM failed 0x80004005'));
    await expect(transport.list(port)).rejects.toThrow('COM failed 0x80004005');
  });

  it('says the helper is not running, and sends nothing, while it is down', async () => {
    const port = await camera();
    helper.up = false;
    const before = helper.sent.length;
    await expect(transport.list(port)).rejects.toThrow(HELPER_DOWN_MESSAGE);
    expect(helper.sent).toHaveLength(before);
  });

  it('says a camera it never listed is no longer connected', async () => {
    await expect(transport.list({ key: 'wpd:0000000000000000', network: false })).rejects.toThrow(NOT_LISTED_MESSAGE);
  });

  it('ends at once on the job’s cancel: it sends wpd.cancel with the tag of its own request and throws', async () => {
    const port = await camera();
    helper.files = () => new Promise(() => undefined);
    const abort = new AbortController();
    const pending = transport.list(port, abort.signal).catch((e: unknown) => e);
    await vi.waitFor(() => expect(helper.sent.at(-1)?.cmd).toBe('wpd.files'));
    const tag = helper.sent.at(-1)!.args.tag;
    abort.abort();
    expect((await pending) as Error).toMatchObject({ message: 'Cancelled' });
    expect(helper.sent.at(-1)).toEqual({ cmd: 'wpd.cancel', args: { tag } });
  });

  it('does not ask at all when the job was cancelled before the listing', async () => {
    const port = await camera();
    const before = helper.sent.length;
    const abort = new AbortController();
    abort.abort();
    await expect(transport.list(port, abort.signal)).rejects.toThrow('Cancelled');
    expect(helper.sent).toHaveLength(before);
  });

  it('gives up on a listing that never ends, after the listing’s own time, and cancels it in the helper', async () => {
    const port = await camera();
    helper.files = () => new Promise(() => undefined);
    const pending = transport.list(port).catch((e: unknown) => e);
    await timers.whenArmed(WPD_FILES_TIMEOUT_MS);
    timers.fire(WPD_FILES_TIMEOUT_MS);
    expect(((await pending) as Error).message).toMatch(/did not answer in time/);
    expect(helper.sent.at(-1)).toMatchObject({ cmd: 'wpd.cancel' });
  });
});

describe('fetch', () => {
  const NAMES = ['DCIM/100CANON/IMG_0001.JPG', 'DCIM/100CANON/IMG_0002.JPG'];
  const two = (): CameraFile[] => NAMES.map((n) => file(n));

  it('asks for the handles of the batch, in the work folder, with a tag of its own, and yields each file as its event arrives', async () => {
    const port = await camera();
    const [a, b] = two();
    const results: Materialized[] = [];
    const run = (async () => {
      for await (const r of transport.fetch(port, [a!, b!], work)) results.push(r);
    })();
    await helper.whenCopies(1);
    const copy = helper.copies[0]!;
    expect(copy.args).toEqual({ device: ID, handles: [a!.handle, b!.handle], dir: work, tag: 'tag-1' });
    await land(copy, a!);
    await vi.waitFor(() => expect(results).toHaveLength(1));
    // The first result is out before the helper has replied: results are yielded as the events arrive.
    expect(copy.settled).toBe(false);
    await land(copy, b!);
    copy.done(2);
    await run;
    expect(results).toEqual([
      { file: a, path: cameraLocalPath(work, a!) },
      { file: b, path: cameraLocalPath(work, b!) },
    ]);
    // The very objects the core gave, not copies of them.
    expect(results[0]!.file).toBe(a);
    expect(results[1]!.file).toBe(b);
  });

  it('sets the time of each copy to the camera’s time, so a file with no date of its own is dated by the camera, not by the copy', async () => {
    const port = await camera();
    const f = file('DCIM/A.JPG', { mtime: Date.UTC(2024, 2, 15, 14, 30, 12) });
    const run = collect(transport.fetch(port, [f], work));
    await helper.whenCopies(1);
    await land(helper.copies[0]!, f);
    helper.copies[0]!.done(1);
    const [result] = await run;
    expect((await stat((result as { path: string }).path)).mtimeMs).toBe(f.mtime);
  });

  it.each([
    ['America/Los_Angeles', Date.UTC(2026, 2, 15, 12, 0, 0)],
    ['Europe/Berlin', Date.UTC(2026, 2, 15, 4, 0, 0)],
    ['Asia/Kolkata', Date.UTC(2026, 2, 14, 23, 30, 0)],
  ])('in %s the copy shows the camera’s wall clock there (05:00 on 15 March), while the listing’s time, the dedupe key, stays as it was', async (tz, instant) => {
    const zoned = new WpdTransport({ helper: () => helper, timers, newTag: () => `tag-${++tags}`, log: (line) => said.push(line), tz });
    const [port] = await zoned.detect();
    // The camera's own text goes through the real listing, so the time asserted below is the one that reaches the dedupe key.
    helper.files = () => Promise.resolve({ files: [{ handle: 'h1', relpath: 'DCIM/A.JPG', size: 11, modified: '2026-03-15T05:00:00' }], storages: 1 });
    const [f] = ((await zoned.list(port!)) as CameraListing).files;
    expect(f?.mtime).toBe(Date.UTC(2026, 2, 15, 5, 0, 0));
    const run = collect(zoned.fetch(port!, [f!], work));
    await helper.whenCopies(1);
    await land(helper.copies[0]!, f!);
    helper.copies[0]!.done(1);
    const [result] = await run;
    expect((await stat((result as { path: string }).path)).mtimeMs).toBe(instant);
    // The key the index gets is the listing's, before and after the copy, and the same listed again.
    expect(f?.mtime).toBe(Date.UTC(2026, 2, 15, 5, 0, 0));
    expect(((await zoned.list(port!)) as CameraListing).files[0]?.mtime).toBe(Date.UTC(2026, 2, 15, 5, 0, 0));
  });

  it('is ok with failed files: each failed file’s own error is its failure, the others land, and the reply’s count is not read as all', async () => {
    const port = await camera();
    const [a, b] = two();
    const run = collect(transport.fetch(port, [a!, b!], work));
    await helper.whenCopies(1);
    const copy = helper.copies[0]!;
    copy.event({ handle: a!.handle, error: 'unsafe name: a name is a reserved device name' });
    await land(copy, b!);
    copy.done(1, 1);
    expect(await run).toEqual([
      { file: a, error: 'Download failed: unsafe name: a name is a reserved device name' },
      { file: b, path: cameraLocalPath(work, b!) },
    ]);
  });

  it('yields nothing for a file the helper sent no event for, even when the reply is ok with none copied: the core says it was not handed over', async () => {
    const port = await camera();
    const [a, b] = two();
    const run = collect(transport.fetch(port, [a!, b!], work));
    await helper.whenCopies(1);
    helper.copies[0]!.done(0);
    expect(await run).toEqual([]);
  });

  it('ignores an event for a handle it did not ask for and a second event for one it has answered', async () => {
    const port = await camera();
    const [a] = two();
    const run = collect(transport.fetch(port, [a!], work));
    await helper.whenCopies(1);
    const copy = helper.copies[0]!;
    copy.event({ handle: 'nobody', path: path.join(work, 'x'), size: 1 });
    await land(copy, a!);
    copy.event({ handle: a!.handle, error: 'again' });
    copy.done(1);
    expect(await run).toEqual([{ file: a, path: cameraLocalPath(work, a!) }]);
  });

  it('yields the path it computed, whatever spelling the helper reports, and checks that the file is there', async () => {
    const port = await camera();
    const [a, b] = two();
    const run = collect(transport.fetch(port, [a!, b!], work));
    await helper.whenCopies(1);
    const copy = helper.copies[0]!;
    // The helper reports the long-name spelling of the folder; the file is where the core asked for it.
    const target = cameraLocalPath(work, a!);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, 'x'.repeat(a!.size));
    copy.event({ handle: a!.handle, path: path.join('Z:', 'elsewhere', 'IMG_0001.JPG'), size: a!.size });
    // An event for a file that is not at the computed path is that file's failure, and nothing outside is trusted.
    copy.event({ handle: b!.handle, path: path.join(work, 'DCIM', '100CANON', 'IMG_0002.JPG'), size: b!.size });
    copy.done(2);
    const [first, second] = await run;
    expect(first).toEqual({ file: a, path: target });
    expect(second).toMatchObject({ file: b, error: expect.stringContaining('not in the work folder') });
  });

  it('fails a file the helper wrote at another size than its listing gave (the object id names another file now), and keeps one whose size the listing did not know', async () => {
    const port = await camera();
    const swapped = file('DCIM/100CANON/IMG_0001.JPG', { size: 11 });
    const unknown = file('DCIM/100CANON/IMG_0002.MP4', { size: SIZE_UNKNOWN });
    const run = collect(transport.fetch(port, [swapped, unknown], work));
    await helper.whenCopies(1);
    const copy = helper.copies[0]!;
    // The card behind the cable changed: the helper read the object again and wrote a file of 14 bytes where 11 were listed.
    await land(copy, swapped, 14);
    await land(copy, unknown, 5);
    copy.done(2);
    const [first, second] = await run;
    expect(first).toMatchObject({ file: swapped, error: expect.stringContaining('no longer the one that was listed') });
    expect('path' in first!).toBe(false);
    expect(second).toEqual({ file: unknown, path: cameraLocalPath(work, unknown) });
  });

  it('fails a file whose bytes on disk are not the size the helper wrote, and one that is not a plain file', async () => {
    const port = await camera();
    const [a, b] = two();
    const run = collect(transport.fetch(port, [a!, b!], work));
    await helper.whenCopies(1);
    const copy = helper.copies[0]!;
    await land(copy, a!, a!.size, 'short');
    copy.event({ handle: a!.handle, path: 'ignored', size: a!.size });
    await mkdir(cameraLocalPath(work, b!), { recursive: true });
    copy.event({ handle: b!.handle, path: 'ignored', size: b!.size });
    copy.done(2);
    const results = await run;
    expect(results.map((r) => ('error' in r ? r.error : 'path'))).toEqual([expect.stringContaining('size'), expect.stringContaining('not a file')]);
  });

  it('fails the batch with the camera’s words when the device goes away: the files already done are valid, the rest are the core’s to mark', async () => {
    const port = await camera();
    const [a, b] = two();
    const got: Materialized[] = [];
    const error = (async () => {
      try {
        for await (const r of transport.fetch(port, [a!, b!], work)) got.push(r);
      } catch (e) {
        return e as Error;
      }
      return undefined;
    })();
    await helper.whenCopies(1);
    await land(helper.copies[0]!, a!);
    helper.copies[0]!.event({ handle: b!.handle, error: 'the device was disconnected' });
    helper.copies[0]!.fail('DEVICE_GONE', 'the device was disconnected: 1 copied and 1 failed of 2 files');
    expect((await error)?.message).toBe(CAMERA_GONE_MESSAGE);
    expect(got.map((r) => ('path' in r ? 'path' : r.error))).toEqual(['path', 'Download failed: the device was disconnected']);
  });

  it('says the camera was disconnected for the file the cable was pulled under, and keeps the Windows text for the log only', async () => {
    const port = await camera();
    const [a] = two();
    const got: Materialized[] = [];
    const error = (async () => {
      try {
        for await (const r of transport.fetch(port, [a!], work)) got.push(r);
      } catch (e) {
        return e as Error;
      }
      return undefined;
    })();
    await helper.whenCopies(1);
    helper.copies[0]!.event({
      handle: a!.handle,
      error: 'the camera stopped giving this file\'s data after 695205888 bytes',
      detail: 'the device stopped giving bytes after 695205888 (A device attached to the system is not functioning. (Exception from HRESULT: 0x8007001F))',
      gone: true,
    });
    helper.copies[0]!.fail('DEVICE_GONE', 'the device was disconnected: 0 copied and 1 failed of 1 files');
    expect((await error)?.message).toBe(CAMERA_GONE_MESSAGE);
    expect(got.map((r) => ('error' in r ? r.error : 'path'))).toEqual(['Download failed: The camera was disconnected']);
    expect(said.filter((line) => line.includes('0x8007001F'))).toHaveLength(1);
  });

  it('gives a file that fails while the camera is still connected plain words, with the Windows text in the log and not on the page', async () => {
    const port = await camera();
    const [a, b] = two();
    const run = collect(transport.fetch(port, [a!, b!], work));
    await helper.whenCopies(1);
    const copy = helper.copies[0]!;
    copy.event({
      handle: a!.handle,
      error: 'the camera stopped giving this file\'s data after 695205888 bytes (the device itself is still connected and answering, so only this file failed)',
      detail: 'the device stopped giving bytes after 695205888 (A device attached to the system is not functioning. (Exception from HRESULT: 0x8007001F))',
    });
    await land(copy, b!);
    copy.done(2);
    const shown = (await run).map((r) => ('error' in r ? r.error : 'path'));
    expect(shown).toEqual(['Download failed: the camera stopped giving this file\'s data after 695205888 bytes (the device itself is still connected and answering, so only this file failed)', 'path']);
    expect([shown.join().includes('HRESULT'), said.filter((line) => line.includes('Exception from HRESULT: 0x8007001F')).length]).toEqual([false, 1]);
  });

  it('keeps the helper\'s own words for a file when the helper (an older build) sends no flag that the device is gone', async () => {
    const port = await camera();
    const [a] = two();
    const run = collect(transport.fetch(port, [a!], work));
    await helper.whenCopies(1);
    helper.copies[0]!.event({ handle: a!.handle, error: 'the device was disconnected' });
    helper.copies[0]!.done(1);
    expect((await run).map((r) => ('error' in r ? r.error : 'path'))).toEqual(['Download failed: the device was disconnected']);
  });

  it('says the camera was disconnected when the helper finds no such device for the copy, as it does for a copy that fails with the device gone', async () => {
    const port = await camera();
    const [a] = two();
    const run = collect(transport.fetch(port, [a!], work));
    await helper.whenCopies(1);
    helper.copies[0]!.fail('NOT_FOUND', 'no portable device has that id');
    await expect(run).rejects.toThrow(CAMERA_GONE_MESSAGE);
    expect(said.filter((line) => line.includes('no portable device has that id'))).toHaveLength(1);
  });

  it('is BusyError when the device turns busy at a file, after the files done have been yielded', async () => {
    const port = await camera();
    const [a, b] = two();
    const got: Materialized[] = [];
    const error = (async () => {
      try {
        for await (const r of transport.fetch(port, [a!, b!], work)) got.push(r);
      } catch (e) {
        return e;
      }
      return undefined;
    })();
    await helper.whenCopies(1);
    await land(helper.copies[0]!, a!);
    helper.copies[0]!.fail('BUSY', 'locked');
    expect(await error).toBeInstanceOf(BusyError);
    expect(got).toHaveLength(1);
  });

  it('does not answer for the file in flight when the device turns busy: the file fails in its own event, but the core must fetch it again', async () => {
    const port = await camera();
    const [a, b] = two();
    const got: Materialized[] = [];
    const error = (async () => {
      try {
        for await (const r of transport.fetch(port, [a!, b!], work)) got.push(r);
      } catch (e) {
        return e;
      }
      return undefined;
    })();
    await helper.whenCopies(1);
    await land(helper.copies[0]!, a!);
    // The helper's event for the file the camera went busy under, then the batch's BUSY reply.
    helper.copies[0]!.event({ handle: b!.handle, error: 'the camera is busy' });
    helper.copies[0]!.fail('BUSY', 'locked');

    expect(await error).toBeInstanceOf(BusyError);
    expect(got).toEqual([{ file: a, path: cameraLocalPath(work, a!) }]);
  });

  it('still yields a failed file the helper reported before the one the device went busy under', async () => {
    const port = await camera();
    const [a, b] = two();
    const got: Materialized[] = [];
    const error = (async () => {
      try {
        for await (const r of transport.fetch(port, [a!, b!], work)) got.push(r);
      } catch (e) {
        return e;
      }
      return undefined;
    })();
    await helper.whenCopies(1);
    helper.copies[0]!.event({ handle: a!.handle, error: 'unsafe name: a name is a reserved device name' });
    helper.copies[0]!.event({ handle: b!.handle, error: 'the camera is busy' });
    helper.copies[0]!.fail('BUSY', 'locked');

    expect(await error).toBeInstanceOf(BusyError);
    expect(got).toEqual([{ file: a, error: 'Download failed: unsafe name: a name is a reserved device name' }]);
  });

  it('fails the batch as a helper failure when the helper dies mid-copy, and the next copy after it restarts is not refused', async () => {
    const port = await camera();
    const [a, b] = two();
    const got: Materialized[] = [];
    const error = (async () => {
      try {
        for await (const r of transport.fetch(port, [a!, b!], work)) got.push(r);
      } catch (e) {
        return e as Error;
      }
      return undefined;
    })();
    await helper.whenCopies(1);
    await land(helper.copies[0]!, a!);
    helper.copies[0]!.fail('HELPER_DIED', 'The Windows helper stopped (exit code 3)');
    expect((await error)?.message).toBe('The Windows helper stopped (exit code 3)');
    expect(got).toHaveLength(1);
    // The helper came back: the retry of the rest goes through.
    const retry = collect(transport.fetch(port, [b!], work));
    await helper.whenCopies(2);
    await land(helper.copies[1]!, b!);
    helper.copies[1]!.done(1);
    expect(await retry).toEqual([{ file: b, path: cameraLocalPath(work, b!) }]);
  });

  it('says the camera is not connected without asking when it is not listed, and the helper is not running when it is down', async () => {
    const port = await camera();
    const [a] = two();
    await expect(collect(transport.fetch({ key: 'wpd:ffffffffffffffff', network: false }, [a!], work))).rejects.toThrow(CAMERA_GONE_MESSAGE);
    helper.up = false;
    const before = helper.sent.length;
    await expect(collect(transport.fetch(port, [a!], work))).rejects.toThrow(HELPER_DOWN_MESSAGE);
    expect(helper.sent).toHaveLength(before);
  });

  it('on the job’s cancel sends wpd.cancel with the copy’s tag, waits for the copy’s own reply, then marks what did not land cancelled', async () => {
    const port = await camera();
    const [a, b] = two();
    helper.cancelsAnswerAtOnce = false;
    const abort = new AbortController();
    const results: Materialized[] = [];
    let ended = false;
    const run = (async () => {
      for await (const r of transport.fetch(port, [a!, b!], work, abort.signal)) results.push(r);
      ended = true;
    })();
    await helper.whenCopies(1);
    const copy = helper.copies[0]!;
    await land(copy, a!);
    await vi.waitFor(() => expect(results).toHaveLength(1));
    abort.abort();
    await vi.waitFor(() => expect(helper.sent.at(-1)).toEqual({ cmd: 'wpd.cancel', args: { tag: 'tag-1' } }));
    // The cancel has been sent, but the generator waits for the helper’s reply to the copy before it lets the next copy start.
    await Promise.resolve();
    expect(ended).toBe(false);
    copy.fail('CANCELLED', 'cancelled: 1 copied and 0 failed of 2 files');
    await run;
    expect(results).toEqual([{ file: a, path: cameraLocalPath(work, a!) }, { file: b, error: 'Download failed: Cancelled' }]);
  });

  it('gives up waiting for a copy that does not answer its cancel, after the wait it is allowed, and lets the next one start', async () => {
    const port = await camera();
    const [a, b] = two();
    helper.cancelsAnswerAtOnce = false;
    const abort = new AbortController();
    const run = collect(transport.fetch(port, [a!, b!], work, abort.signal));
    await helper.whenCopies(1);
    abort.abort();
    await timers.whenArmed(WPD_CANCEL_WAIT_MS);
    timers.fire(WPD_CANCEL_WAIT_MS);
    expect(await run).toEqual([
      { file: a, error: 'Download failed: Cancelled' },
      { file: b, error: 'Download failed: Cancelled' },
    ]);
    const next = collect(transport.fetch(port, [a!], work));
    await helper.whenCopies(2);
    helper.copies[1]!.done(0);
    expect(await next).toEqual([]);
  });

  it('does not start a copy when the job was cancelled before it: every file is cancelled and nothing is sent', async () => {
    const port = await camera();
    const [a, b] = two();
    const before = helper.sent.length;
    const abort = new AbortController();
    abort.abort();
    expect(await collect(transport.fetch(port, [a!, b!], work, abort.signal))).toEqual([
      { file: a, error: 'Download failed: Cancelled' },
      { file: b, error: 'Download failed: Cancelled' },
    ]);
    expect(helper.sent).toHaveLength(before);
  });

  it('when the consumer stops early cancels the copy and waits for its reply before the next copy starts', async () => {
    const port = await camera();
    const [a, b] = two();
    const iterator = transport.fetch(port, [a!, b!], work)[Symbol.asyncIterator]();
    const first = iterator.next();
    await helper.whenCopies(1);
    await land(helper.copies[0]!, a!);
    expect((await first).done).toBe(false);
    // A second copy (another camera, or the next batch) queues behind the first.
    const second = collect(transport.fetch(port, [b!], work));
    await Promise.resolve();
    expect(helper.copies).toHaveLength(1);
    helper.cancelsAnswerAtOnce = false;
    const returned = iterator.return?.();
    await vi.waitFor(() => expect(helper.sent.at(-1)).toEqual({ cmd: 'wpd.cancel', args: { tag: 'tag-1' } }));
    expect(helper.copies).toHaveLength(1);
    helper.copies[0]!.fail('CANCELLED');
    await returned;
    await helper.whenCopies(2);
    helper.copies[1]!.done(0);
    expect(await second).toEqual([]);
  });

  it('runs one copy at a time through the helper: a second batch waits for the first to be answered, and each copy has a tag of its own', async () => {
    const port = await camera();
    const [a, b] = two();
    const first = collect(transport.fetch(port, [a!], work));
    const second = collect(transport.fetch(port, [b!], work));
    await helper.whenCopies(1);
    await Promise.resolve();
    expect(helper.copies).toHaveLength(1);
    await land(helper.copies[0]!, a!);
    helper.copies[0]!.done(1);
    await first;
    await helper.whenCopies(2);
    await land(helper.copies[1]!, b!);
    helper.copies[1]!.done(1);
    await second;
    expect(helper.copies.map((c) => c.args.tag)).toEqual(['tag-1', 'tag-2']);
  });

  it('stops waiting for its turn when the job is cancelled', async () => {
    const port = await camera();
    const [a, b] = two();
    const first = collect(transport.fetch(port, [a!], work));
    await helper.whenCopies(1);
    const abort = new AbortController();
    const second = collect(transport.fetch(port, [b!], work, abort.signal));
    abort.abort();
    expect(await second).toEqual([{ file: b, error: 'Download failed: Cancelled' }]);
    helper.copies[0]!.done(0);
    await first;
    expect(helper.copies).toHaveLength(1);
  });

  it('refuses a helper that has no wpd.copy', async () => {
    const port = await camera();
    helper.commands.delete('wpd.copy');
    await expect(collect(transport.fetch(port, [file('DCIM/A.JPG')], work))).rejects.toThrow(HELPER_DOWN_MESSAGE);
  });

  it('does nothing for no files, and release has nothing to let go', async () => {
    const port = await camera();
    const before = helper.sent.length;
    expect(await collect(transport.fetch(port, [], work))).toEqual([]);
    await transport.release();
    expect(helper.sent).toHaveLength(before);
  });
});
