// The real aim-helper.exe's portable-device commands (Task 204; Windows only, skipped with a reason elsewhere or without the in-box
// C# compiler). NO DEVICE IS NEEDED and none is written to: `wpd.copy` is only ever run here against ids that do not exist, or with
// arguments refused before a device is looked up, and its folders are this file's own temp folders. If a real portable device happens
// to be plugged in, `wpd.list` reads it (opening it with read access only, which the helper's trace proves) and nothing else is
// asked of it. What needs a camera is in the owner's hardware check (the task report); the copy loop, the path rule and the
// reader that hears a cancel while a copy runs are proven in the helper's self-test (win-helper-volumes.windows.test.ts runs it).
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildHelperExe, buildSelfTestExe, realHelperSkipReason } from '../test/helpers/win-helper-exe.ts';
import { WinHelper } from './win-helper.ts';
import type { HelperChild } from './win-helper.ts';

const skip = realHelperSkipReason();
const TRACE_PREFIX = 'win-helper: aim-helper: trace: ';
const GENERIC_READ_ONLY = 'access=0x80000000';

interface Device {
  id: string;
  vendor: string | null;
  model: string | null;
  serial: string | null;
  name: string | null;
  protocol: string;
}

let built: Awaited<ReturnType<typeof buildHelperExe>> | undefined;
let exe = '';

beforeAll(async () => {
  if (skip !== undefined) return;
  built = await buildHelperExe();
  exe = built.exe;
}, 90_000);

afterAll(async () => {
  await built?.remove();
});

describe.skipIf(skip !== undefined)('the real aim-helper.exe portable-device commands (Windows only, with the in-box C# compiler; no device needed)', { timeout: 30_000 }, () => {
  const helpers: WinHelper[] = [];
  const folders: string[] = [];
  let trace: string[] = [];

  beforeEach(() => {
    trace = [];
  });

  afterEach(async () => {
    for (const h of helpers.splice(0)) await h.stop().catch(() => {});
    for (const f of folders.splice(0)) await rm(f, { recursive: true, force: true });
  });

  async function startHelper(): Promise<WinHelper> {
    const h = await WinHelper.start({
      path: exe,
      spawn: () => spawn(exe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, AIM_HELPER_TRACE: '1' } }) as HelperChild,
      log: (line) => {
        if (line.startsWith(TRACE_PREFIX)) trace.push(line.slice(TRACE_PREFIX.length));
      },
      restart: 'once-a-minute',
    });
    helpers.push(h);
    return h;
  }

  async function tempFolder(): Promise<string> {
    const folder = await mkdtemp(path.join(tmpdir(), 'aim-wpd-test-'));
    folders.push(folder);
    return folder;
  }

  const rejects = (promise: Promise<unknown>, code: string) => expect(promise).rejects.toMatchObject({ code });

  it('lists the four portable-device commands in hello, beside the job and volume commands', async () => {
    const h = await startHelper();
    for (const cmd of ['wpd.list', 'wpd.files', 'wpd.copy', 'wpd.cancel', 'volume.info', 'volume.eject', 'job.adopt', 'job.release']) expect(h.has(cmd), cmd).toBe(true);
  });

  describe('wpd.list', () => {
    it('answers a list, which is empty or holds only devices that speak MTP or PTP (never MSC)', async () => {
      const h = await startHelper();
      const reply = await h.request<{ devices: Device[]; unreadable: { id: string; name: string | null; code: string }[] }>('wpd.list');
      expect(Array.isArray(reply.devices)).toBe(true);
      expect(Array.isArray(reply.unreadable)).toBe(true);
      for (const d of reply.devices) {
        expect(d.protocol, d.id).toMatch(/^(MTP|PTP)/i);
        expect(typeof d.id).toBe('string');
        expect(d.id.length).toBeGreaterThan(0);
        for (const field of [d.vendor, d.model, d.serial, d.name]) expect(field === null || typeof field === 'string').toBe(true);
      }
    });

    it('opens a device it has to look at with read access only, and sends it no command that changes anything', async () => {
      const h = await startHelper();
      await h.request('wpd.list');
      const opens = trace.filter((l) => l.startsWith('wpd open '));
      for (const line of opens) expect(line, line).toContain(GENERIC_READ_ONLY);
      // Everything else the helper says it did to a device is a read: opening, listing, reading a value, closing.
      const verbs = new Set(trace.filter((l) => l.startsWith('wpd ')).map((l) => l.split(' ')[1]));
      for (const verb of verbs) expect(['open', 'close', 'values', 'enum', 'stream'].includes(verb), verb).toBe(true);
    });

    it('answers again, the same way, and the helper stays up', async () => {
      const h = await startHelper();
      const first = await h.request<{ devices: Device[] }>('wpd.list');
      const second = await h.request<{ devices: Device[] }>('wpd.list');
      expect(second.devices.map((d) => d.id).toSorted((a, b) => a.localeCompare(b))).toEqual(first.devices.map((d) => d.id).toSorted((a, b) => a.localeCompare(b)));
      expect(h.has('wpd.list')).toBe(true);
    });
  });

  describe('an id that is not a device', () => {
    it('is NOT_FOUND for wpd.files', async () => {
      const h = await startHelper();
      await rejects(h.request('wpd.files', { device: String.raw`\\?\usb#vid_0000&pid_0000#nothing#{6ac27878-a6fa-4155-ba85-f98f491d4f33}` }), 'NOT_FOUND');
    });

    it('is NOT_FOUND for wpd.copy, and nothing is written into the folder', async () => {
      const h = await startHelper();
      const dir = await tempFolder();
      await rejects(h.request('wpd.copy', { device: 'no-such-device', handles: ['o1'], dir }), 'NOT_FOUND');
      expect(await readdir(dir)).toEqual([]);
    });

    it('is BAD_REQUEST when there is no id at all', async () => {
      const h = await startHelper();
      const dir = await tempFolder();
      for (const device of [undefined, '', 5, null]) {
        await rejects(h.request('wpd.files', { device }), 'BAD_REQUEST');
        await rejects(h.request('wpd.copy', { device, handles: ['o1'], dir }), 'BAD_REQUEST');
      }
    });
  });

  describe('wpd.copy refuses before it looks for a device (card safety on this PC: nothing can be written outside a folder it was given)', () => {
    it('refuses a folder that is not an absolute, existing folder', async () => {
      const h = await startHelper();
      const dir = await tempFolder();
      const missing = path.join(dir, 'does-not-exist');
      const bad: unknown[] = [undefined, null, 5, '', 'relative', String.raw`.\relative`, String.raw`..\up`, missing, `${dir}${path.sep}..${path.sep}x`, String.raw`\\?\C:\x`, String.raw`C:\a:b`];
      for (const value of bad) await rejects(h.request('wpd.copy', { device: 'x', handles: ['o1'], dir: value }), 'BAD_REQUEST');
      expect(await readdir(dir)).toEqual([]);
    });

    it('refuses handles that are not a list of names', async () => {
      const h = await startHelper();
      const dir = await tempFolder();
      for (const handles of [undefined, null, 'o1', [], [1], [''], ['o1', null], { 0: 'o1' }]) await rejects(h.request('wpd.copy', { device: 'x', handles, dir }), 'BAD_REQUEST');
    });

    it('takes a good folder and goes on to look for the device', async () => {
      const h = await startHelper();
      const dir = await tempFolder();
      await rejects(h.request('wpd.copy', { device: 'x', handles: ['o1'], dir: `${dir}${path.sep}` }), 'NOT_FOUND');
    });
  });

  describe('wpd.cancel', () => {
    it('says it cancelled nothing for a request that is not running', async () => {
      const h = await startHelper();
      expect(await h.request('wpd.cancel', { request: 4242 })).toEqual({ cancelled: false });
      expect(await h.request('wpd.cancel', { tag: 'never-started' })).toEqual({ cancelled: false });
    });

    it('is BAD_REQUEST without a request or a tag', async () => {
      const h = await startHelper();
      for (const args of [{}, { request: 'x' }, { tag: 5 }, { request: 1.5 }]) await rejects(h.request('wpd.cancel', args), 'BAD_REQUEST');
    });
  });

  describe('the copy loop, the path rule, the reader and the COM declarations, against fakes and Windows\'s own type library (the helper self-test)', () => {
    it('passes every portable-device case, and runs the ones the issue names', async () => {
      const selfTest = await buildSelfTestExe();
      try {
        const result = await promisify(execFile)(selfTest.exe, [], { windowsHide: true });
        expect(result.stdout).not.toMatch(/^FAIL /m);
        expect(result.stdout).toContain('self-test: all');
        for (const name of [
          'a whole file is written to .part, closed, then renamed',
          'a short read is an error for that file',
          'a cancel in the middle of a file removes its .part',
          '4 GiB + 1 byte arrive whole',
          'a hostile name is that file\'s error event',
          'a cancel is read while the request runs',
          'Json.cs writes a size over 4 GiB as a plain integer',
          'the client information asks for read access only',
          'IPortableDeviceContent has Windows\'s IID',
          'wpd.copy is registered as a background command',
          'wpd.list: hello is answered while it is in flight, through the exe\'s own registration',
          'a wpd.cancel whose abort call blocks is still read and answered at once',
          'a device that is gone between two files ends the copy as gone',
          'the file the device vanished under is flagged gone',
          'that file\'s error is in plain words, without Windows\'s text or a gone flag',
          'a device that turns BUSY at the open of a file ends the copy as busy',
          'the file a BUSY device refused says the camera is locked or in use by another program',
          'that protected file\'s error is one sentence that says the camera would not give this file, with no Windows text and no claim that the whole camera is locked; the text is in detail',
          'a not-found on ONE object with the device present is that file\'s error',
          'the same not-found with the device absent ends the copy as gone',
          'an access-denied on ONE object with the device usable is that file\'s error',
          'the same access-denied when the device-level read is busy too ends the copy as busy',
          'two storages that hold the same relpath both land',
          'a device with ONE storage gets a token too',
          'for every mix of usable, hostile, empty and look-alike names, two storages never share a token',
          'a store folder under the REAL folder spelled',
          'a REAL folder spelled',
          'a name that is the 8.3 short name of an existing file in the folder',
          'a tag that a running request already has is refused with BAD_REQUEST',
          'an exception while a background reply is written is answered with that request\'s FAILED reply',
        ]) {
          expect(result.stdout, name).toContain(`ok ${name}`);
        }
      } finally {
        await selfTest.remove();
      }
    }, 90_000);
  });

  // A smoke test only: with no device `wpd.list` answers in milliseconds, so it proves the commands can be sent together and answer,
  // NOT that the reader hears a request while another is in flight. That is proven in the helper self-test, which registers the exe's own
  // commands with a handler that stays in flight ("through the exe's own registration") and asserts which commands are background ones.
  it('answers hello and wpd.cancel sent together with a wpd.list (a smoke test: with no device the list is instant)', async () => {
    const h = await startHelper();
    const list = h.request('wpd.list');
    const [hello, cancel] = await Promise.all([h.request('hello'), h.request('wpd.cancel', { request: 4242 })]);
    await list;
    expect(hello).toMatchObject({ version: expect.any(String) });
    expect(cancel).toEqual({ cancelled: false });
  });

  it('refuses a tag that is not a string on a device request, with BAD_REQUEST, before it looks at a device', async () => {
    const h = await startHelper();
    for (const tag of [5, true, {}]) await rejects(h.request('wpd.list', { tag }), 'BAD_REQUEST');
    await rejects(h.request('wpd.files', { device: 'x', tag: 5 }), 'BAD_REQUEST');
  });
});
