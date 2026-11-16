import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BusyError } from '@aim/core/plugins';
import type { DeviceInfo, Materialized, SourceFile } from '@aim/core/plugins';
import type { Platform } from '@aim/core/platform';
import { defaultSourceInstances } from '@aim/core/settings';
import { ScriptedWpd, deviceOf, listOf } from '../../test/helpers/scripted-wpd.ts';
import type { OpenCopy } from '../../test/helpers/scripted-wpd.ts';
import { builtinRegistry } from '../plugins/load.ts';
import { HelperError } from '../win-helper.ts';
import { CAMERA_CAPABILITIES } from './camera/core.ts';
import { cameraLocalPath } from './camera/transport.ts';
import type { CameraFile } from './camera/transport.ts';
import { portKeyOf } from './camera/wpd-transport.ts';
import { builtinSourceTypes } from './index.ts';
import { PTP_CAPABILITIES } from './ptp.ts';
import { OLD_HELPER_MESSAGE, WPD_CAPABILITIES, WpdConfigSchema, WpdSource, wpdType, wpdTypeFor } from './wpd.ts';

/** The "Camera (USB)" source: its type, where it is registered, and a camera through it (the core's rules over the WPD transport). */

const ID = String.raw`\\?\usb#vid_04a9&pid_32b4#0000a1b2c3d4#{6ac27878-a6fa-4155-ba85-f98f491d4f33}`;
const MIB = 1024 * 1024;

let helper: ScriptedWpd;
let work: string;
let lines: string[];

beforeEach(async () => {
  helper = new ScriptedWpd();
  helper.list = () => Promise.resolve(listOf([deviceOf(ID)]));
  work = await mkdtemp(path.join(tmpdir(), 'aim-wpd-source-'));
  lines = [];
});

afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

const sourceOf = (over: Partial<ConstructorParameters<typeof WpdSource>[0]> = {}): WpdSource => new WpdSource({ helper: () => helper, log: (l) => lines.push(l), ...over });

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

const listing = (files: Array<{ relpath: string; size?: number | null; modified?: string | null }>, storages = 1): void => {
  helper.files = () =>
    Promise.resolve({ files: files.map((f, i) => ({ handle: `o${i + 1}`, size: 11, modified: null, ...f })), storages });
};

/** Lands each handle of an open copy where the core asked (the real helper's job) and sends its event. */
async function landAll(copy: OpenCopy, files: readonly CameraFile[]): Promise<void> {
  for (const f of files.filter((x) => copy.args.handles.includes(x.handle))) {
    const target = cameraLocalPath(work, f);
    await mkdir(path.dirname(target), { recursive: true }); // NOSONAR S9382: one file at a time
    await writeFile(target, 'x'.repeat(f.size)); // NOSONAR S9382: one file at a time
    copy.event({ handle: f.handle, path: target, size: f.size });
  }
  copy.done(copy.args.handles.length);
}

describe('the type', () => {
  it('is "Camera (USB)", wpd, with the camera type’s capabilities, no settings, and no eject', () => {
    const type = wpdType({ helper: () => helper, log: () => undefined });
    expect(type).toMatchObject({ pluginKind: 'source', typeId: 'wpd', displayName: 'Camera (USB)' });
    expect(type.capabilities).toEqual(PTP_CAPABILITIES);
    expect(WPD_CAPABILITIES).toBe(CAMERA_CAPABILITIES);
    expect(Object.keys(WpdConfigSchema.shape)).toEqual([]);
    expect(WpdConfigSchema.parse({})).toEqual({});
  });

  it('builds a WpdSource for an instance, with its instance id', () => {
    const type = wpdType({ helper: () => helper, log: () => undefined });
    const source = type.create('garage', {}, { run: () => Promise.reject(new Error('no commands')), log: () => undefined });
    expect(source).toBeInstanceOf(WpdSource);
    expect(source).toMatchObject({ kind: 'wpd', instance: 'garage' });
    expect('eject' in source).toBe(false);
  });
});

describe('registration (design 6.6, 8.3)', () => {
  const wired = (platform: Platform, sink: string[] = []) => wpdTypeFor(platform, { helper: () => helper, log: (l) => sink.push(l) });

  it.each(['linux', 'darwin'] as const)('registers nothing on %s and never asks the helper', (platform) => {
    helper.commands.clear();
    expect(wired(platform)).toBeUndefined();
    expect(helper.sent).toEqual([]);
    expect(builtinSourceTypes({ platform, wpd: (p) => wired(p) }).map((t) => t.typeId)).not.toContain('wpd');
  });

  it('registers the type on every win32 worker, beside the network camera, as the card reader is', () => {
    expect(wired('win32')?.typeId).toBe('wpd');
    expect(builtinSourceTypes({ platform: 'win32', wpd: (p) => wired(p) }).map((t) => t.typeId)).toEqual(['wpd', 'ptpip', 'drop', 'rclone']);
    const registry = builtinRegistry({ platform: 'win32', wpd: (p) => wired(p) });
    expect(registry.sources.get('wpd')?.displayName).toBe('Camera (USB)');
  });

  it('registers the type with no device helper too: the source then lists nothing, says so once in the log, and no instance is refused', async () => {
    const said: string[] = [];
    const none = wpdTypeFor('win32', { helper: () => undefined, log: (l) => said.push(l) });
    expect(none?.typeId).toBe('wpd');
    expect(said).toEqual([expect.stringContaining('lists no camera')]);
    const source = none?.create('wpd', {}, { run: () => Promise.reject(new Error('no commands')), log: (l) => said.push(l) });
    expect(await source?.poll()).toEqual([]);
  });

  it('registers the type for an older helper that has no wpd.list, but refuses to build an instance, with one clear message that says what to do', () => {
    helper.commands.delete('wpd.list');
    const said: string[] = [];
    const type = wpdTypeFor('win32', { helper: () => helper, log: (l) => said.push(l) });
    expect(type?.typeId).toBe('wpd');
    expect(said).toEqual([expect.stringMatching(/older.*aim-helper.exe/)]);
    const build = (): unknown => type?.create('wpd', {}, { run: () => Promise.reject(new Error('no commands')), log: () => undefined });
    expect(build).toThrow(OLD_HELPER_MESSAGE);
    expect(OLD_HELPER_MESSAGE).toMatch(/older than this AIM.*USB cameras.*build AIM again/);
  });

  it('does not refuse an instance because the helper is restarting at the moment: only an older exe, seen when the type was registered, does', () => {
    const type = wired('win32');
    helper.up = false;
    expect(type?.create('wpd', {}, { run: () => Promise.reject(new Error('no commands')), log: () => undefined })).toBeDefined();
  });

  it('is seeded only on a new Windows install: Linux and macOS seed no wpd instance', () => {
    expect(defaultSourceInstances('win32').map((i) => [i.id, i.type, i.name])).toContainEqual(['wpd', 'wpd', 'Camera']);
    for (const platform of ['linux', 'darwin'] as const) expect(defaultSourceInstances(platform).map((i) => i.type)).not.toContain('wpd');
  });
});

describe('a camera through the source', () => {
  it('lists the camera as ptp-<serial> on its wpd: port, named as the gphoto2 type names it, and asks the helper once per poll', async () => {
    const source = sourceOf();
    const [device] = await source.poll();
    expect(device).toEqual({ id: 'ptp-000A1B2C3D4E', sourceKind: 'wpd', sourceInstance: 'wpd', port: portKeyOf(ID), model: 'Canon EOS R5', label: 'Canon EOS R5' });
    await source.poll();
    expect(helper.commandsSent()).toEqual(['wpd.list', 'wpd.list']);
  });

  it('knows a camera that reports no serial by its model and its port, as every camera type does', async () => {
    helper.list = () => Promise.resolve(listOf([deviceOf(ID, { serial: null })]));
    const [device] = await sourceOf().poll();
    expect(device?.id).toBe(`ptp-Canon EOS R5-${portKeyOf(ID)}`);
  });

  it('lists a device Windows would not let AIM open as busy, and opens it as BusyError', async () => {
    helper.list = () => Promise.resolve(listOf([], [{ id: ID, name: 'Pixel 7', code: 'BUSY' }]));
    const source = sourceOf();
    const [device] = await source.poll();
    expect(device).toMatchObject({ busy: true, model: 'Pixel 7' });
    await expect(source.open(device as DeviceInfo)).rejects.toBeInstanceOf(BusyError);
  });

  it('keeps the camera listed, as it was, while the helper is down; a camera plugged in meanwhile waits; nothing says the camera went', async () => {
    const source = sourceOf();
    const [first] = await source.poll();
    helper.up = false;
    helper.list = () => Promise.resolve(listOf([deviceOf(ID), deviceOf('other-id', { serial: 'SN2', model: 'Sony ZV-E10', vendor: 'Sony Corporation' })]));
    expect(await source.poll()).toEqual([first]);
    helper.up = true;
    expect((await source.poll()).map((d) => d.id)).toEqual(['ptp-000A1B2C3D4E', 'ptp-SN2']);
  });

  it('opens the camera, lists its camera folders and files, and copies them whole into the work folder through one wpd.copy', async () => {
    listing([{ relpath: 'DCIM/100CANON/IMG_0001.JPG' }, { relpath: 'DCIM/100CANON/IMG_0002.JPG' }, { relpath: 'DCIM/101CANON/IMG_0003.JPG' }]);
    const source = sourceOf();
    const [device] = await source.poll();
    const session = await source.open(device as DeviceInfo);
    expect(await session.hasCameraFolders()).toBe(true);
    expect(await session.cameraRootsPresent()).toBe(true);
    const listed: SourceFile[] = await collect(session.list());
    expect(listed.map((f) => f.relpath)).toEqual(['DCIM/100CANON/IMG_0001.JPG', 'DCIM/100CANON/IMG_0002.JPG', 'DCIM/101CANON/IMG_0003.JPG']);

    const running = collect(session.materializeMany(listed, work));
    for (const n of [1, 2]) {
      await helper.whenCopies(n);
      await landAll(helper.copies[n - 1]!, listed as CameraFile[]);
    }
    const results = await running;
    // One call per folder: the core hands the transport one folder's files.
    expect(helper.copies.map((c) => c.args.handles)).toEqual([['o1', 'o2'], ['o3']]);
    expect(helper.copies.every((c) => c.args.dir === work)).toBe(true);
    expect(results.map((r) => ('path' in r ? path.relative(work, r.path).split(path.sep).join('/') : r.error))).toEqual([
      'DCIM/100CANON/IMG_0001.JPG',
      'DCIM/100CANON/IMG_0002.JPG',
      'DCIM/101CANON/IMG_0003.JPG',
    ]);
    await session.close();
  });

  it('I1: the worker’s zone given to the type reaches the copy’s time: 05:00 on the camera is 05:00 in that zone', async () => {
    listing([{ relpath: 'DCIM/A.JPG', modified: '2026-03-15T05:00:00' }]);
    const type = wpdType({ helper: () => helper, log: (l) => lines.push(l), tz: 'Europe/Berlin' });
    const source = type.create('usb', {}, { run: () => Promise.reject(new Error('no commands')), log: (l) => lines.push(l) }) as unknown as WpdSource;
    const [device] = await source.poll();
    const session = await source.open(device as DeviceInfo);
    const listed: SourceFile[] = await collect(session.list());
    expect(listed[0]?.mtime).toBe(Date.UTC(2026, 2, 15, 5, 0, 0));
    const running = collect(session.materializeMany(listed, work));
    await helper.whenCopies(1);
    await landAll(helper.copies[0]!, listed as CameraFile[]);
    const [result] = await running;
    expect((await stat((result as { path: string }).path)).mtimeMs).toBe(Date.UTC(2026, 2, 15, 4, 0, 0));
    await session.close();
  });

  it('is busy when the helper says the device is locked at the listing: BusyError, and the camera is then listed busy', async () => {
    const source = sourceOf();
    const [device] = await source.poll();
    const session = await source.open(device as DeviceInfo);
    helper.files = () => Promise.reject(new HelperError('BUSY', 'locked'));
    await expect(collect(session.list())).rejects.toBeInstanceOf(BusyError);
    expect((await source.poll())[0]).toMatchObject({ id: 'ptp-000A1B2C3D4E', busy: true });
  });

  it('judges a name the camera sends by the Windows rule: a colon and a device name are refused and never sent to the helper', async () => {
    listing([{ relpath: 'DCIM/a:b.jpg' }, { relpath: 'DCIM/CON.jpg' }, { relpath: 'DCIM/FINE.jpg' }, { relpath: 'DCIM/dot.' }]);
    const source = sourceOf();
    const [device] = await source.poll();
    const session = await source.open(device as DeviceInfo);
    const files = await collect(session.list());
    expect(files.map((f) => [f.relpath, f.readError])).toEqual([
      ['DCIM/a:b.jpg', 'unsafe path'],
      ['DCIM/CON.jpg', 'unsafe path'],
      ['DCIM/FINE.jpg', undefined],
      ['DCIM/dot.', 'unsafe path'],
    ]);
    const running = collect(session.materializeMany(files, work));
    await helper.whenCopies(1);
    expect(helper.copies[0]!.args.handles).toEqual(['o3']);
    helper.copies[0]!.done(0);
    const results = await running;
    // The three the core refused are never asked for; the one it asked for had no event, so the core says it was not handed over.
    expect(results.map((r) => ('error' in r ? r.error : 'path')).toSorted()).toEqual(['The camera did not hand over this file', 'unsafe path', 'unsafe path', 'unsafe path']);
  });

  it('refuses the second of two names that are one file on Windows, and a name that is a staging copy’s, before the helper is asked', async () => {
    listing([{ relpath: 'DCIM/A.JPG' }, { relpath: 'DCIM/a.jpg' }, { relpath: 'DCIM/B.JPG.part' }]);
    const source = sourceOf();
    const [device] = await source.poll();
    const session = await source.open(device as DeviceInfo);
    const files = await collect(session.list());
    expect(files.map((f) => f.readError)).toEqual([undefined, 'duplicate name', 'reserved name']);
  });

  it('judges names by the platform it is given, so the same listing is read as Linux reads it', async () => {
    listing([{ relpath: 'DCIM/a:b.jpg' }, { relpath: 'DCIM/A.JPG' }, { relpath: 'DCIM/a.jpg' }]);
    const source = sourceOf({ platform: 'linux' });
    const [device] = await source.poll();
    const session = await source.open(device as DeviceInfo);
    expect((await collect(session.list())).map((f) => f.readError)).toEqual([undefined, undefined, undefined]);
  });

  it('puts a file of unknown size, and one of 4 GiB, in a batch of its own; small files share one (256 MiB)', async () => {
    listing([
      { relpath: 'DCIM/A.MP4', size: 100 * MIB },
      { relpath: 'DCIM/B.MP4', size: 100 * MIB },
      { relpath: 'DCIM/C.MP4', size: 100 * MIB },
      { relpath: 'DCIM/D.MP4', size: null },
      { relpath: 'DCIM/E.MP4', size: 4_294_967_297 },
    ]);
    const source = sourceOf();
    const [device] = await source.poll();
    const session = await source.open(device as DeviceInfo);
    const files = await collect(session.list());
    const running = collect(session.materializeMany(files, work));
    // The copies are asked one after another: each is settled with an empty ok before the next appears.
    for (const n of [1, 2, 3, 4]) {
      await helper.whenCopies(n);
      helper.copies[n - 1]!.done(0);
    }
    await running;
    expect(helper.copies.map((c) => c.args.handles)).toEqual([['o1', 'o2'], ['o3'], ['o4'], ['o5']]);
  });

  it('turns a helper that dies mid-copy into the failure of the rest of that batch, which the job may retry', async () => {
    listing([{ relpath: 'DCIM/A.JPG' }, { relpath: 'DCIM/B.JPG' }]);
    const source = sourceOf();
    const [device] = await source.poll();
    const session = await source.open(device as DeviceInfo);
    const files = (await collect(session.list())) as CameraFile[];
    const running = collect(session.materializeMany(files, work));
    await helper.whenCopies(1);
    const copy = helper.copies[0]!;
    const target = cameraLocalPath(work, files[0]!);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, 'x'.repeat(files[0]!.size));
    copy.event({ handle: 'o1', path: target, size: files[0]!.size });
    copy.fail('HELPER_DIED', 'The Windows helper stopped (exit code 3)');
    const results = await running;
    expect(results.map((r) => ('path' in r ? 'landed' : r.error))).toEqual(['landed', 'Download failed: The Windows helper stopped (exit code 3)']);
  });

  it('close lets go of nothing and sends nothing', async () => {
    const source = sourceOf();
    const [device] = await source.poll();
    const session = await source.open(device as DeviceInfo);
    const before = helper.sent.length;
    await session.close();
    expect(helper.sent).toHaveLength(before);
  });
});

describe('results as the core reads them', () => {
  it('hands back the core’s own file objects, so the core matches each result to its file', async () => {
    listing([{ relpath: 'DCIM/A.JPG' }]);
    const source = sourceOf();
    const [device] = await source.poll();
    const session = await source.open(device as DeviceInfo);
    const files = await collect(session.list());
    const running: Promise<Materialized[]> = collect(session.materializeMany(files, work));
    await helper.whenCopies(1);
    await landAll(helper.copies[0]!, files as CameraFile[]);
    const [result] = await running;
    expect(result?.file).toBe(files[0]);
  });
});
