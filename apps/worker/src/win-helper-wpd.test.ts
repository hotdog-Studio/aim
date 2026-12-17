// The fake helper's portable-device commands (Task 204): Task 205's tests script `wpd.list`, `wpd.files`, `wpd.copy` (with its per-file
// events, a busy device, an unplug in the middle of a copy) and `wpd.cancel` through it, on every platform. The real commands are in
// win-helper-wpd.windows.test.ts and the helper's self-test. The script format is documented at the top of fake-win-helper.mjs.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { WpdTransport } from './sources/camera/wpd-transport.ts';
import { WinHelper } from './win-helper.ts';
import type { HelperChild } from './win-helper.ts';

const FAKE = path.join(import.meta.dirname, '..', 'test', 'fixtures', 'fake-win-helper.mjs');

const CAMERA_ID = String.raw`\\?\usb#vid_04a9&pid_32b4#0000a1b2c3d4#{6ac27878-a6fa-4155-ba85-f98f491d4f33}`;
const READER_ID = String.raw`\\?\usb#vid_058f&pid_6366#5&1a2b3c#{53f56307-b6bf-11d0-94f2-00a0c91efb8b}`;
const FOUR_GIB_PLUS_ONE = 4_294_967_297;

const FILES = [
  { handle: 'o1', relpath: 'DCIM/100CANON/IMG_0001.JPG', size: 11, modified: '2024-03-15T14:30:12', content: 'first image' },
  { handle: 'o2', relpath: 'DCIM/100CANON/IMG_0002.JPG', size: 12, modified: '2024-03-15T14:30:13.4', content: 'second image' },
  { handle: 'o3', relpath: 'DCIM/100CANON/MVI_0003.MP4', size: FOUR_GIB_PLUS_ONE, modified: null },
];

const CAMERA = { id: CAMERA_ID, vendor: 'Canon Inc.', model: 'Canon EOS R5', serial: '000A1B2C3D4E', name: 'Canon EOS R5', protocol: 'PTP: 1.00', files: FILES };
const READER = { id: READER_ID, vendor: 'Generic', model: 'Mass storage', serial: null, name: 'USB stick', protocol: 'MSC: 1.00', files: [] };

let dir: string;
let script: string;
let work: string;
let helpers: WinHelper[] = [];

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-fake-wpd-'));
  script = path.join(dir, 'wpd.json');
  work = path.join(dir, 'work');
  await writeFile(script, '{}');
  await mkdir(work);
  helpers = [];
});

afterEach(async () => {
  for (const h of helpers) await h.stop().catch(() => {});
  await rm(dir, { recursive: true, force: true });
});

async function startFake(wpd: unknown, ...extra: string[]): Promise<WinHelper> {
  if (wpd !== undefined) await writeFile(script, JSON.stringify(wpd));
  const args = wpd === undefined ? extra : [`--wpd=${script}`, ...extra];
  const helper = await WinHelper.start({
    path: FAKE,
    spawn: () => spawn(process.execPath, [FAKE, ...args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }) as HelperChild,
    log: () => {},
  });
  helpers.push(helper);
  return helper;
}

interface FileEvent {
  event: string;
  handle: string;
  path?: string;
  size?: number;
  error?: string;
  detail?: string;
  gone?: boolean;
}

/** A copy request that collects the per-file events. */
async function copy(helper: WinHelper, args: object): Promise<{ events: FileEvent[]; reply: Promise<Record<string, unknown>> }> {
  const events: FileEvent[] = [];
  const reply = helper.request<Record<string, unknown>>('wpd.copy', args, { onEvent: (e) => events.push(e as unknown as FileEvent) });
  return { events, reply };
}

describe('the fake helper scripted with --wpd', { timeout: 20_000 }, () => {
  it('lists the four wpd commands in hello only when it is scripted with --wpd', async () => {
    const plain = await startFake(undefined);
    for (const cmd of ['wpd.list', 'wpd.files', 'wpd.copy', 'wpd.cancel']) expect(plain.has(cmd), cmd).toBe(false);
    await expect(plain.request('wpd.list')).rejects.toMatchObject({ code: 'UNKNOWN_COMMAND' });
    const scripted = await startFake({ devices: [] });
    for (const cmd of ['wpd.list', 'wpd.files', 'wpd.copy', 'wpd.cancel', 'job.adopt']) expect(scripted.has(cmd), cmd).toBe(true);
  });

  it('lists the cameras of the script and leaves a mass-storage device out, as the real helper does', async () => {
    const helper = await startFake({ devices: [CAMERA, READER], unreadable: [{ id: 'locked-phone', name: 'Pixel', code: 'BUSY' }] });
    const reply = await helper.request<{ devices: Record<string, unknown>[]; unreadable: unknown[] }>('wpd.list');
    expect(reply.devices).toEqual([{ id: CAMERA_ID, vendor: 'Canon Inc.', model: 'Canon EOS R5', serial: '000A1B2C3D4E', name: 'Canon EOS R5', protocol: 'PTP: 1.00' }]);
    expect(reply.unreadable).toEqual([{ id: 'locked-phone', name: 'Pixel', code: 'BUSY' }]);
  });

  it('reads the script again for every request, so a test can plug and unplug a camera', async () => {
    const helper = await startFake({ devices: [] });
    expect((await helper.request<{ devices: unknown[] }>('wpd.list')).devices).toEqual([]);
    await writeFile(script, JSON.stringify({ devices: [CAMERA] }));
    expect((await helper.request<{ devices: unknown[] }>('wpd.list')).devices).toHaveLength(1);
  });

  it('lists the files of a device with 64-bit sizes, exactly, and the device clock text unchanged', async () => {
    const helper = await startFake({ devices: [CAMERA] });
    const reply = await helper.request<{ files: { handle: string; relpath: string; size: number | null; modified: string | null }[] }>('wpd.files', { device: CAMERA_ID });
    expect(reply.files.map((f) => f.size)).toEqual([11, 12, FOUR_GIB_PLUS_ONE]);
    expect(reply.files[2]?.size).toBe(4_294_967_297);
    expect(reply.files.map((f) => f.modified)).toEqual(['2024-03-15T14:30:12', '2024-03-15T14:30:13.4', null]);
    expect(reply.files.map((f) => f.relpath)[0]).toBe('DCIM/100CANON/IMG_0001.JPG');
  });

  it('answers NOT_FOUND for a device that is not scripted or is mass storage, BUSY for a busy one, BAD_REQUEST without a device', async () => {
    const helper = await startFake({ devices: [CAMERA, READER, { ...CAMERA, id: 'busy-phone', busy: true }] });
    await expect(helper.request('wpd.files', { device: 'nope' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(helper.request('wpd.files', { device: READER_ID })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(helper.request('wpd.files', { device: 'busy-phone' })).rejects.toMatchObject({ code: 'BUSY' });
    await expect(helper.request('wpd.files', {})).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  describe('wpd.copy', () => {
    it('writes each file through .part, sends one event per file before the reply, and the event size is the script size', async () => {
      const helper = await startFake({ devices: [CAMERA] });
      const { events, reply } = await copy(helper, { device: CAMERA_ID, handles: ['o1', 'o2', 'o3'], dir: work });
      expect(await reply).toEqual({ copied: 3, failed: 0 });
      expect(events.map((e) => e.handle)).toEqual(['o1', 'o2', 'o3']);
      expect(events.every((e) => e.event === 'file')).toBe(true);
      expect(events[0]).toMatchObject({ path: path.join(work, 'store1', 'DCIM', '100CANON', 'IMG_0001.JPG'), size: 11 });
      expect(events[2]?.size).toBe(4_294_967_297);
      expect(await readFile(path.join(work, 'store1', 'DCIM', '100CANON', 'IMG_0001.JPG'), 'utf8')).toBe('first image');
      expect(await readdir(path.join(work, 'store1', 'DCIM', '100CANON'))).toEqual(['IMG_0001.JPG', 'IMG_0002.JPG', 'MVI_0003.MP4']);
    });

    it('refuses a folder that is not absolute and existing, and handles that are not a list, before it looks at the device', async () => {
      const helper = await startFake({ devices: [CAMERA] });
      for (const bad of [undefined, '', 'relative', path.join(work, 'missing')]) {
        await expect(helper.request('wpd.copy', { device: 'does-not-exist', handles: ['o1'], dir: bad })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      }
      for (const handles of [undefined, [], [''], [1]]) await expect(helper.request('wpd.copy', { device: CAMERA_ID, handles, dir: work })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(helper.request('wpd.copy', { device: 'does-not-exist', handles: ['o1'], dir: work })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(await readdir(work)).toEqual([]);
    });

    it('answers a hostile relpath with that file\'s error event and writes nothing outside the folder', async () => {
      const hostile = ['../escape.jpg', 'DCIM/../../escape.jpg', 'C:/escape.jpg', 'DCIM/CON.jpg', 'DCIM/a.jpg:stream', 'DCIM/trailing.', 'DCIM/back\\slash.jpg'];
      const files = hostile.map((relpath, i) => ({ handle: `h${i}`, relpath, size: 1, content: 'x' }));
      const helper = await startFake({ devices: [{ ...CAMERA, files: [...files, FILES[0]] }] });
      const { events, reply } = await copy(helper, { device: CAMERA_ID, handles: [...files.map((f) => f.handle), 'o1'], dir: work });
      expect(await reply).toEqual({ copied: 1, failed: hostile.length });
      for (const event of events.slice(0, hostile.length)) expect(event.error, event.handle).toMatch(/^unsafe name/);
      expect(events.at(-1)?.path).toBe(path.join(work, 'store1', 'DCIM', '100CANON', 'IMG_0001.JPG'));
      expect(existsSync(path.join(dir, 'escape.jpg'))).toBe(false);
      expect(existsSync(path.join(work, 'escape.jpg'))).toBe(false);
    });

    it('never replaces a file that is already in the folder, and answers a handle the device does not have with an error event', async () => {
      const helper = await startFake({ devices: [CAMERA] });
      await (await copy(helper, { device: CAMERA_ID, handles: ['o1'], dir: work })).reply;
      const { events, reply } = await copy(helper, { device: CAMERA_ID, handles: ['o1', 'ghost'], dir: work });
      expect(await reply).toEqual({ copied: 0, failed: 2 });
      expect(events.map((e) => e.error !== undefined)).toEqual([true, true]);
      expect(await readFile(path.join(work, 'store1', 'DCIM', '100CANON', 'IMG_0001.JPG'), 'utf8')).toBe('first image');
    });

    it('sends a scripted error as that file\'s event and goes on with the next file', async () => {
      const files = [{ ...FILES[0], error: 'the device gave only 5 of 11 bytes' }, FILES[1]];
      const helper = await startFake({ devices: [{ ...CAMERA, files }] });
      const { events, reply } = await copy(helper, { device: CAMERA_ID, handles: ['o1', 'o2'], dir: work });
      expect(await reply).toEqual({ copied: 1, failed: 1 });
      expect(events[0]).toEqual({ id: expect.any(Number), event: 'file', handle: 'o1', error: 'the device gave only 5 of 11 bytes' });
      expect(events[1]?.path).toBeDefined();
    });

    it('ends with DEVICE_GONE after the events of the files so far when the device is unplugged in the middle of a copy', async () => {
      const files = [FILES[0], { ...FILES[1], unplug: true }, { handle: 'o9', relpath: 'DCIM/100CANON/IMG_0009.JPG', size: 3 }];
      const helper = await startFake({ devices: [{ ...CAMERA, files }] });
      const { events, reply } = await copy(helper, { device: CAMERA_ID, handles: ['o1', 'o2', 'o9'], dir: work });
      await expect(reply).rejects.toMatchObject({ code: 'DEVICE_GONE', message: expect.stringContaining('1 copied') });
      expect(events.map((e) => e.handle)).toEqual(['o1', 'o2']);
      expect(events[1]?.error).toBeDefined();
      expect(events[1]?.gone).toBe(true);
      expect(events[0]?.gone).toBeUndefined();
      expect(await readdir(path.join(work, 'store1', 'DCIM', '100CANON'))).toEqual(['IMG_0001.JPG']);
    });

    it('is BUSY for a busy device, and for a second copy while one runs', async () => {
      const files = [{ ...FILES[0], hold: true }, FILES[1]];
      const helper = await startFake({ devices: [{ ...CAMERA, files }, { ...CAMERA, id: 'busy', busy: true }] });
      await expect(helper.request('wpd.copy', { device: 'busy', handles: ['o1'], dir: work })).rejects.toMatchObject({ code: 'BUSY' });
      const first = await copy(helper, { device: CAMERA_ID, handles: ['o1'], dir: work, tag: 'first' });
      const settled = first.reply.catch((e: unknown) => e);
      await expect(helper.request('wpd.copy', { device: CAMERA_ID, handles: ['o2'], dir: work })).rejects.toMatchObject({ code: 'BUSY' });
      expect(await helper.request('wpd.cancel', { tag: 'first' })).toEqual({ cancelled: true });
      expect(await settled).toMatchObject({ code: 'CANCELLED' });
    });
  });

  describe('wpd.cancel', () => {
    it('cancels a held copy by its tag: the files done so far have their events, and the reply is CANCELLED', async () => {
      const files = [FILES[0], { ...FILES[1], hold: true }, FILES[2]];
      const helper = await startFake({ devices: [{ ...CAMERA, files }] });
      const { events, reply } = await copy(helper, { device: CAMERA_ID, handles: ['o1', 'o2', 'o3'], dir: work, tag: 'batch-1' });
      const settled = reply.catch((e: unknown) => e);
      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(await helper.request('wpd.cancel', { tag: 'batch-1' })).toEqual({ cancelled: true });
      expect(await settled).toMatchObject({ code: 'CANCELLED', message: expect.stringContaining('1 copied') });
      expect(events.map((e) => e.handle)).toEqual(['o1']);
      expect(await readdir(path.join(work, 'store1', 'DCIM', '100CANON'))).toEqual(['IMG_0001.JPG']);
    });

    it('cancels by the request id, read while the copy runs (the line is written by hand: the client does not tell its ids)', async () => {
      await writeFile(script, JSON.stringify({ devices: [{ ...CAMERA, files: [{ ...FILES[0], hold: true }] }] }));
      const child = spawn(process.execPath, [FAKE, `--wpd=${script}`], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
      try {
        const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
        child.stdin.write(`${JSON.stringify({ id: 7, cmd: 'wpd.copy', device: CAMERA_ID, handles: ['o1'], dir: work })}\n`);
        child.stdin.write(`${JSON.stringify({ id: 8, cmd: 'wpd.cancel', request: 7 })}\n`);
        const first = JSON.parse((await lines.next()).value as string) as Record<string, unknown>;
        const second = JSON.parse((await lines.next()).value as string) as Record<string, unknown>;
        expect([first, second]).toContainEqual({ id: 8, ok: true, cancelled: true });
        expect([first, second]).toContainEqual(expect.objectContaining({ id: 7, ok: false, code: 'CANCELLED' }));
      } finally {
        child.kill();
      }
    });

    it('says it cancelled nothing for a copy that is not running, and BAD_REQUEST for a cancel that names nothing', async () => {
      const helper = await startFake({ devices: [CAMERA] });
      expect(await helper.request('wpd.cancel', { request: 99 })).toEqual({ cancelled: false });
      expect(await helper.request('wpd.cancel', { tag: 'nobody' })).toEqual({ cancelled: false });
      for (const args of [{}, { request: 'x' }, { tag: 5 }]) await expect(helper.request('wpd.cancel', args)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });
  });

  describe('as the real helper answers (fix round 1: Task 205 trusts the fake field by field)', () => {
    it('answers BUSY, with the entry\'s own code, for an id the script lists as unreadable (a locked phone the helper never identified), not NOT_FOUND', async () => {
      const helper = await startFake({ devices: [CAMERA], unreadable: [{ id: 'locked-phone', name: 'Pixel', code: 'BUSY' }, { id: 'sleeping', name: 'Old camera', code: 'FAILED' }] });
      await expect(helper.request('wpd.files', { device: 'locked-phone' })).rejects.toMatchObject({ code: 'BUSY' });
      await expect(helper.request('wpd.copy', { device: 'locked-phone', handles: ['o1'], dir: work })).rejects.toMatchObject({ code: 'BUSY' });
      await expect(helper.request('wpd.files', { device: 'sleeping' })).rejects.toMatchObject({ code: 'FAILED' });
    });

    it('lists only MTP and PTP devices: a WIA or MSC device is neither listed nor found', async () => {
      const wia = { ...CAMERA, id: 'wia-scanner', protocol: 'WIA: 1.0' };
      const helper = await startFake({ devices: [CAMERA, wia, READER, { ...CAMERA, id: 'mtp-phone', protocol: 'MTP: 1.00' }] });
      expect((await helper.request<{ devices: { id: string }[] }>('wpd.list')).devices.map((d) => d.id)).toEqual([CAMERA_ID, 'mtp-phone']);
      await expect(helper.request('wpd.files', { device: 'wia-scanner' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('D92: counts the storages that have a DCIM; a device with none on any storage is read whole (every file listed, storages 0, whole true); one with no storage is BUSY', async () => {
      const elsewhere = { ...CAMERA, id: 'phone', files: [{ handle: 'p1', relpath: 'Music/song.mp3', size: 3 }] };
      const nothing = { ...CAMERA, id: 'blank', files: [] };
      const helper = await startFake({ devices: [CAMERA, elsewhere, nothing, { ...CAMERA, id: 'empty', noStorage: true }] });
      expect(await helper.request('wpd.files', { device: CAMERA_ID })).toMatchObject({ storages: 1, storageCount: 1, whole: false });
      expect(await helper.request('wpd.files', { device: 'phone' })).toEqual({
        files: [{ handle: 'p1', relpath: 'Music/song.mp3', store: 'store1', size: 3, modified: null }],
        storages: 0,
        storageCount: 1,
        whole: true,
      });
      expect(await helper.request('wpd.files', { device: 'blank' })).toEqual({ files: [], storages: 0, storageCount: 1, whole: true });
      await expect(helper.request('wpd.files', { device: 'empty' })).rejects.toMatchObject({ code: 'BUSY' });
    });

    describe('the keys of the wpd.files reply: the real helper, the fake and the reader of the worker name the same ones', () => {
      const KEYS = ['files', 'storageCount', 'storages', 'whole'];
      const realKeys = (): string[] => {
        const cs = readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'tools', 'win-helper', 'Wpd.cs'), 'utf8');
        const start = cs.indexOf('public static Dictionary<string, object> Files(Request request)');
        const end = cs.indexOf('public static bool[] StoresToRead', start);
        const body = start < 0 || end < 0 ? '' : cs.slice(start, end);
        return [...body.matchAll(/result\["(\w+)"\]\s*=/g)].map((m) => m[1] as string).toSorted();
      };

      it('the C# Files() writes exactly files, storages, storageCount and whole', () => {
        expect(realKeys()).toEqual(KEYS);
      });

      it('the fake answers with those keys, and the transport reads each of them from the reply', async () => {
        const helper = await startFake({ devices: [{ ...CAMERA, files: [] }] });
        const reply = await helper.request<Record<string, unknown>>('wpd.files', { device: CAMERA_ID });
        expect(Object.keys(reply).toSorted()).toEqual(realKeys());
        const reader = readFileSync(path.join(import.meta.dirname, 'sources', 'camera', 'wpd-transport.ts'), 'utf8');
        for (const key of KEYS) expect(reader, key).toMatch(new RegExp(String.raw`reply\.${key}\b`));
        // And through the reader itself: a renamed key would make the transport say nothing, or the wrong thing.
        const lines: string[] = [];
        const transport = new WpdTransport({ helper: () => helper, log: (line) => lines.push(line), tz: 'UTC' });
        const [port] = await transport.detect();
        await transport.list(port!);
        expect(lines).toEqual(['wpd: Canon EOS R5 shows 1 storage, none with a DCIM folder, and no file on any of them: nothing to import from it']);
      });
    });

    it('refuses a target whose .part already exists, and leaves that .part as it is', async () => {
      const helper = await startFake({ devices: [CAMERA] });
      const target = path.join(work, 'store1', 'DCIM', '100CANON', 'IMG_0001.JPG');
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(`${target}.part`, 'somebody else');
      const { events, reply } = await copy(helper, { device: CAMERA_ID, handles: ['o1'], dir: work });
      expect(await reply).toEqual({ copied: 0, failed: 1 });
      expect(events[0]?.error).toMatch(/partial file/);
      expect(await readFile(`${target}.part`, 'utf8')).toBe('somebody else');
      expect(existsSync(target)).toBe(false);
    });

    it('ends with BUSY, after the file\'s error event, when the device turns busy at a file; the files before it stay', async () => {
      const files = [FILES[0], { ...FILES[1], busy: true }, FILES[2]];
      const helper = await startFake({ devices: [{ ...CAMERA, files }] });
      const { events, reply } = await copy(helper, { device: CAMERA_ID, handles: ['o1', 'o2', 'o3'], dir: work });
      await expect(reply).rejects.toMatchObject({ code: 'BUSY', message: expect.stringContaining('1 copied') });
      expect(events.map((e) => e.handle)).toEqual(['o1', 'o2']);
      expect(events[1]?.error).toBe('the camera is locked or in use by another program');
      expect(events[1]?.detail).toContain('0x80070005');
      expect(await readdir(path.join(work, 'store1', 'DCIM', '100CANON'))).toEqual(['IMG_0001.JPG']);
    });

    it('keeps a failure of ONE object that the device answers for (a file deleted on the camera, a protected file) as that file only: the copy goes on and ends ok', async () => {
      const files = [FILES[0], { ...FILES[1], stale: true }, { handle: 'o4', relpath: 'DCIM/100CANON/IMG_0004.JPG', size: 4, content: 'four', denied: true }, { handle: 'o5', relpath: 'DCIM/100CANON/IMG_0005.JPG', size: 4, content: 'five' }];
      const helper = await startFake({ devices: [{ ...CAMERA, files }] });
      const { events, reply } = await copy(helper, { device: CAMERA_ID, handles: ['o1', 'o2', 'o4', 'o5'], dir: work });
      expect(await reply).toEqual({ copied: 2, failed: 2 });
      expect(events.map((e) => e.handle)).toEqual(['o1', 'o2', 'o4', 'o5']);
      expect(events[1]?.error).toMatch(/only this file failed/);
      expect(events[2]?.error).toBe('the camera would not give this file: it may be protected, or in use by another program');
      // Plain words on the page, and what Windows said (the HRESULT) as detail for the log; the device is there, so no gone flag.
      expect([events[1]?.error, events[2]?.error].join()).not.toMatch(/0x8007/);
      expect([events[1]?.detail, events[2]?.detail]).toEqual([expect.stringContaining('0x80070490'), expect.stringContaining('0x80070005')]);
      // A protected file (the helper's BUSY answer) while the camera answers is one sentence that does not call the whole camera busy: the file may be protected, or in use by another program.
      expect(events[2]?.error).not.toMatch(/locked|still connected/);
      expect(events[1]?.error).toMatch(/^the camera could not read this file/);
      expect([events[1]?.gone, events[2]?.gone]).toEqual([undefined, undefined]);
      expect(await readdir(path.join(work, 'store1', 'DCIM', '100CANON'))).toEqual(['IMG_0001.JPG', 'IMG_0005.JPG']);
    });

    describe('storages: a store token per file (two card slots with the same relpath)', () => {
      const two = [
        { handle: 'a1', relpath: 'DCIM/100X/IMG_0001.JPG', store: 'Card 1', size: 5, modified: '2024-03-15T14:30:12', content: 'one-1' },
        { handle: 'b1', relpath: 'DCIM/100X/IMG_0001.JPG', store: 'Card 2', size: 9, modified: '2024-03-16T08:00:00', content: 'two-two-2' },
      ];

      it('lists both with different tokens and the identical store-less relpath, and counts both storages', async () => {
        const helper = await startFake({ devices: [{ ...CAMERA, files: two }] });
        const reply = await helper.request<{ files: { handle: string; relpath: string; store: string }[]; storages: number }>('wpd.files', { device: CAMERA_ID });
        expect(reply.files.map((f) => [f.handle, f.relpath, f.store])).toEqual([
          ['a1', 'DCIM/100X/IMG_0001.JPG', 'Card 1'],
          ['b1', 'DCIM/100X/IMG_0001.JPG', 'Card 2'],
        ]);
        expect(reply.storages).toBe(2);
      });

      it('copies both: two files at two paths, <dir>/<store>/<relpath>, each with its own bytes, and the event path is that place', async () => {
        const helper = await startFake({ devices: [{ ...CAMERA, files: two }] });
        const { events, reply } = await copy(helper, { device: CAMERA_ID, handles: ['a1', 'b1'], dir: work });
        expect(await reply).toEqual({ copied: 2, failed: 0 });
        const first = path.join(work, 'Card 1', 'DCIM', '100X', 'IMG_0001.JPG');
        const second = path.join(work, 'Card 2', 'DCIM', '100X', 'IMG_0001.JPG');
        expect(events.map((e) => e.path)).toEqual([first, second]);
        expect(await readFile(first, 'utf8')).toBe('one-1');
        expect(await readFile(second, 'utf8')).toBe('two-two-2');
      });

      it('gives a device with ONE storage a token too: store1 when the script names none, its name when it does', async () => {
        const helper = await startFake({ devices: [CAMERA, { ...CAMERA, id: 'named', files: [{ ...FILES[0], store: 'Internal storage' }] }] });
        const plain = await helper.request<{ files: { store: string }[] }>('wpd.files', { device: CAMERA_ID });
        expect(new Set(plain.files.map((f) => f.store))).toEqual(new Set(['store1']));
        const named = await helper.request<{ files: { store: string }[] }>('wpd.files', { device: 'named' });
        expect(named.files.map((f) => f.store)).toEqual(['Internal storage']);
      });

      it('replaces an empty, hostile, over-long or duplicated storage name by its position, so no two storages share a token', async () => {
        const stores = ['', '..', 'a/b', 'CON', 'x:y', 'trailing.', 'a'.repeat(65), 'Same', 'same', 'store3'];
        const files = stores.map((store, i) => ({ handle: `h${i}`, relpath: `DCIM/f${i}.JPG`, store, size: 1, content: 'x' }));
        const helper = await startFake({ devices: [{ ...CAMERA, files }] });
        const tokens = (await helper.request<{ files: { store: string }[] }>('wpd.files', { device: CAMERA_ID })).files.map((f) => f.store);
        expect(tokens).toEqual(['store1', 'store2', 'store3', 'store4', 'store5', 'store6', 'store7', 'store8', 'store9', 'store10']);
        expect(new Set(tokens.map((t) => t.toLowerCase())).size).toBe(stores.length);
        const { reply } = await copy(helper, { device: CAMERA_ID, handles: files.map((f) => f.handle), dir: work });
        expect(await reply).toEqual({ copied: stores.length, failed: 0 });
        expect((await readdir(work)).toSorted((a, b) => a.localeCompare(b))).toEqual(tokens.toSorted((a, b) => a.localeCompare(b)));
      });

      it('keeps the token of a usable name that looks like another storage\'s position from clashing with it', async () => {
        const files = [{ ...FILES[0], store: 'store2' }, { handle: 'z', relpath: 'DCIM/z.JPG', store: '', size: 1, content: 'z' }];
        const helper = await startFake({ devices: [{ ...CAMERA, files }] });
        const tokens = (await helper.request<{ files: { store: string }[] }>('wpd.files', { device: CAMERA_ID })).files.map((f) => f.store);
        expect(tokens).toEqual(['store1', 'store2']);
      });

      it('lists only the storages that have a DCIM, each with its own token', async () => {
        const files = [{ ...two[0] }, { handle: 'm1', relpath: 'Music/song.mp3', store: 'Card 2', size: 3 }, { ...two[1], store: 'Card 3' }];
        const helper = await startFake({ devices: [{ ...CAMERA, files }] });
        const reply = await helper.request<{ files: { handle: string; store: string }[]; storages: number }>('wpd.files', { device: CAMERA_ID });
        expect(reply.files.map((f) => [f.handle, f.store])).toEqual([['a1', 'Card 1'], ['b1', 'Card 3']]);
        expect(reply.storages).toBe(2);
      });
    });

    it('can be cancelled BETWEEN files: a file with a delay waits, a cancel ends the wait, and the files before it keep their events', async () => {
      const files = [FILES[0], { ...FILES[1], delay: 10_000 }, FILES[2]];
      const helper = await startFake({ devices: [{ ...CAMERA, files }] });
      const { events, reply } = await copy(helper, { device: CAMERA_ID, handles: ['o1', 'o2', 'o3'], dir: work, tag: 'between' });
      const settled = reply.catch((e: unknown) => e);
      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(await helper.request('wpd.cancel', { tag: 'between' })).toEqual({ cancelled: true });
      expect(await settled).toMatchObject({ code: 'CANCELLED', message: expect.stringContaining('1 copied') });
      expect(events.map((e) => e.handle)).toEqual(['o1']);
    });

    it('refuses a tag that a running request already has, and a tag that is not a string, with BAD_REQUEST (so a cancel by tag names one request)', async () => {
      const files = [{ ...FILES[0], hold: true }];
      const helper = await startFake({ devices: [{ ...CAMERA, files, filesHold: true }, { ...CAMERA, id: 'second', files: [FILES[1]] }] });
      const first = await copy(helper, { device: CAMERA_ID, handles: ['o1'], dir: work, tag: 'one' });
      const settled = first.reply.catch((e: unknown) => e);
      await expect(helper.request('wpd.files', { device: 'second', tag: 'one' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      for (const tag of [5, true, {}, []]) {
        await expect(helper.request('wpd.files', { device: 'second', tag })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
        await expect(helper.request('wpd.copy', { device: 'second', handles: ['o2'], dir: work, tag })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      }
      expect(await helper.request('wpd.cancel', { tag: 'one' })).toEqual({ cancelled: true });
      expect(await settled).toMatchObject({ code: 'CANCELLED' });
      await expect(helper.request('wpd.files', { device: 'second', tag: 'one' })).resolves.toMatchObject({ storages: 1 });
    });

    it('can hold a wpd.files that a wpd.cancel then ends with CANCELLED, and a wpd.list that never answers while hello still does', async () => {
      const helper = await startFake({ devices: [{ ...CAMERA, filesHold: true }] });
      const held = helper.request('wpd.files', { device: CAMERA_ID, tag: 'listing' }).catch((e: unknown) => e);
      await vi.waitFor(async () => expect(await helper.request('wpd.cancel', { tag: 'listing' })).toEqual({ cancelled: true }));
      expect(await held).toMatchObject({ code: 'CANCELLED' });
      await writeFile(script, JSON.stringify({ devices: [CAMERA], listHold: true }));
      void helper.request('wpd.list').catch(() => {});
      void helper.request('wpd.list').catch(() => {});
      expect(await helper.request('echo', { value: 1 })).toEqual({ value: 1 });
    });

    it('cancels a held copy and exits when its stdin closes, as the real helper does', async () => {
      await writeFile(script, JSON.stringify({ devices: [{ ...CAMERA, files: [{ ...FILES[0], hold: true }] }] }));
      const child = spawn(process.execPath, [FAKE, `--wpd=${script}`], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
      try {
        const exited = new Promise<number | null>((resolve) => child.once('close', (code) => resolve(code)));
        const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
        child.stdin.write(`${JSON.stringify({ id: 1, cmd: 'wpd.copy', device: CAMERA_ID, handles: ['o1'], dir: work })}\n`);
        child.stdin.write(`${JSON.stringify({ id: 2, cmd: 'wpd.cancel', request: 99 })}\n`);
        expect(JSON.parse((await lines.next()).value as string)).toEqual({ id: 2, ok: true, cancelled: false });
        child.stdin.end();
        expect(await exited).toBe(0);
      } finally {
        child.kill();
      }
    });
  });
});
