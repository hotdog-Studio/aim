import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { migrateDb, openDb } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { Platform } from '@aim/core/platform';
import { BusyError, CAMERA_UNREACHABLE_MESSAGE } from '@aim/core/plugins';
import type { DeviceInfo, Materialized, SourceFile } from '@aim/core/plugins';
import { defaultSettings, defaultSourceInstances, parseSettings } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import { ManualTimers } from '../../test/helpers/manual-timers.ts';
import { declared } from '../../test/helpers/entries.ts';
import { startResponder } from '../../test/fixtures/ptpip-responder.ts';
import type { Obj, Responder, ResponderOptions } from '../../test/fixtures/ptpip-responder.ts';
import { Bus } from '../bus.ts';
import { DeviceManager } from '../devices.ts';
import { builtinRegistry } from '../plugins/load.ts';
import { CAMERA_CAPABILITIES, CameraSource } from './camera/core.ts';
import type { CameraFile, CameraIdentity, CameraListing, CameraPort, CameraTransport } from './camera/transport.ts';
import { builtinSourceTypes } from './index.ts';
import { PTP_CAPABILITIES, PtpConfigSchema, networkCameraProblems } from './ptp.ts';
import { PTPIP_CAPABILITIES, PtpIpConfigSchema, PtpIpSource, ptpipType } from './ptpip.ts';
import { memoryGuids } from './ptpip/transport.ts';

/** The "Network camera" source: its type, its config, its place in the registry and in the settings, and a camera through it end to end. */

const STORE = 0x10001;
let responder: Responder;
let timers: ManualTimers;
let work: string;
let clock: number;

beforeEach(async () => {
  timers = new ManualTimers();
  work = await mkdtemp(path.join(tmpdir(), 'aim-ptpip-source-'));
  clock = 1_000_000;
});

afterEach(async () => {
  await responder?.close();
  await rm(work, { recursive: true, force: true });
});

const start = async (options: ResponderOptions = {}): Promise<void> => {
  responder = await startResponder(options);
};

const jpg = (handle: number, name: string, content: string, parent = 0): Obj => ({ handle, storage: STORE, parent, name, content: Buffer.from(content) });
const folder = (handle: number, name: string, parent = 0): Obj => ({ handle, storage: STORE, parent, name, folder: true });

const sourceOf = (extra: Partial<ConstructorParameters<typeof PtpIpSource>[0]> = {}): PtpIpSource =>
  new PtpIpSource({ cameras: [responder.address], timers, guids: memoryGuids(), now: () => clock, log: () => undefined, ...extra });

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

describe('the type', () => {
  it('is "Network camera", ptpip, with the camera type’s config and capabilities', () => {
    const type = ptpipType();
    expect(type).toMatchObject({ pluginKind: 'source', typeId: 'ptpip', displayName: 'Network camera' });
    expect(type.capabilities).toEqual(PTP_CAPABILITIES);
    expect(PTPIP_CAPABILITIES).toBe(PTP_CAPABILITIES);
    expect(Object.keys(PtpIpConfigSchema.shape)).toEqual(['cameras', 'reprobe_s']);
    expect(PtpIpConfigSchema.shape.reprobe_s).toBe(PtpConfigSchema.shape.reprobe_s);
  });

  it.each(['linux', 'win32', 'darwin'] as const)('is registered on %s, and is seeded on none: no default instance', (platform: Platform) => {
    expect(builtinSourceTypes({ platform }).map((t) => t.typeId)).toContain('ptpip');
    expect(defaultSourceInstances(platform).map((i) => i.type)).not.toContain('ptpip');
    expect(defaultSettings().sources.map((i) => i.type)).not.toContain('ptpip');
  });

  it('reads a stored settings document as it always did: an old document gains no network camera', () => {
    const doc = parseSettings({ sources: [{ id: 'volumes', type: 'volumes', name: 'Card reader', enabled: true, config: {} }] });
    expect(doc.sources.map((s) => s.type)).toEqual(['volumes']);
  });

  it('builds a PtpIpSource for an instance, with its addresses, its instance id and its re-probe time', () => {
    const registry = builtinRegistry({ ptpip: { guids: memoryGuids() } });
    const type = registry.sources.get('ptpip');
    const config = PtpIpConfigSchema.parse({ cameras: ['192.168.1.5', 'Cam.Local:15741'], reprobe_s: 120 });
    const source = type?.create('garage', config, { run: () => Promise.reject(new Error('no commands')), log: () => undefined });

    expect(source).toBeInstanceOf(PtpIpSource);
    expect(source).toMatchObject({ kind: 'ptpip', instance: 'garage' });
    expect(registry.errors).toEqual([]);
  });
});

describe('the config', () => {
  it('has no cameras and the camera type’s re-probe time by default', () => {
    expect(PtpIpConfigSchema.parse({})).toEqual({ cameras: [], reprobe_s: 300 });
  });

  it('reads the addresses one per line or separated by commas, trimmed and once each, and text saved as one string as the list it was', () => {
    expect(PtpIpConfigSchema.parse({ cameras: ['192.168.1.5, cam.local:15741', ' 192.168.1.5 ', '', '\n10.0.0.2\n'] }).cameras).toEqual(['192.168.1.5', 'cam.local:15741', '10.0.0.2']);
    expect(PtpIpConfigSchema.parse({ cameras: '192.168.1.5\ncam.local' }).cameras).toEqual(['192.168.1.5', 'cam.local']);
  });

  it.each(['not an address', 'host:0', 'host:70000', 'http://cam', 'a b', '[::1'])('refuses %j as an address, naming it', (address) => {
    const result = PtpIpConfigSchema.safeParse({ cameras: ['192.168.1.5', address] });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toContain(address.trim());
  });

  it('draws the addresses as a list of strings, one per line, with its title and its re-probe bounds, in the form the Settings page reads', () => {
    const schema = z.toJSONSchema(PtpIpConfigSchema, { io: 'input' }) as { properties: Record<string, Record<string, unknown>> };
    expect(schema.properties.cameras).toMatchObject({ type: 'array', items: { type: 'string' }, title: 'Cameras' });
    expect(String(schema.properties.cameras?.description)).toContain('host or host:port');
    expect(schema.properties.reprobe_s).toMatchObject({ type: 'integer', minimum: 60, maximum: 3600, default: 300 });
  });

  it.each([59, 3601, 1.5])('refuses a re-probe time of %s', (reprobe_s) => {
    expect(PtpIpConfigSchema.safeParse({ reprobe_s }).success).toBe(false);
  });
});

describe('the same camera under both camera types is refused (Task 202)', () => {
  const settingsWith = (sources: Array<{ id: string; type: 'ptp' | 'ptpip'; enabled?: boolean; config: Record<string, unknown> }>): AppSettings =>
    ({ ...defaultSettings(), sources: sources.map((s) => ({ name: s.id, enabled: true, ...s })) }) as unknown as AppSettings;

  const ptp = (addresses: string[], enabled = true): { id: string; type: 'ptp'; enabled: boolean; config: Record<string, unknown> } => ({ id: `ptp-${addresses.join('')}`, type: 'ptp', enabled, config: { network_cameras: addresses } });
  const ptpip = (addresses: string[], enabled = true): { id: string; type: 'ptpip'; enabled: boolean; config: Record<string, unknown> } => ({ id: `ptpip-${addresses.join('')}`, type: 'ptpip', enabled, config: { cameras: addresses } });

  const ptpipProblems = (settings: AppSettings, cameras: string[]): unknown => ptpipType().validate?.({ cameras, reprobe_s: 300 }, settings);

  it('tells the user at save when an address is on a ptp instance and on a ptpip one, from either side', async () => {
    const settings = settingsWith([ptp(['192.168.1.5']), ptpip(['192.168.1.5'])]);

    expect(await ptpipProblems(settings, ['192.168.1.5'])).toEqual([{ path: 'cameras', message: '192.168.1.5 is also configured on another camera instance' }]);
    expect(networkCameraProblems({ network_cameras: ['192.168.1.5'] }, settings)).toEqual([{ path: 'network_cameras', message: '192.168.1.5 is also configured on another camera instance' }]);
  });

  it('knows the default port: host and host:15740 are one camera across the two types, case folded', async () => {
    const settings = settingsWith([ptp(['Cam.Local']), ptpip(['cam.local:15740'])]);
    expect(await ptpipProblems(settings, ['cam.local:15740'])).toHaveLength(1);
    expect(networkCameraProblems({ network_cameras: ['Cam.Local'] }, settings)).toHaveLength(1);
  });

  it('refuses the same address on two ptpip instances, and keeps the gphoto2 rule between two ptp instances as it was (same text, any case)', async () => {
    expect(await ptpipProblems(settingsWith([ptpip(['10.0.0.2']), ptpip(['10.0.0.2'])]), ['10.0.0.2'])).toHaveLength(1);
    expect(networkCameraProblems({ network_cameras: ['Cam'] }, settingsWith([ptp(['Cam']), ptp(['cam'])]))).toHaveLength(1);
    // Two gphoto2 entries are the same camera only when they are the same text: host and host:15740 were never compared.
    expect(networkCameraProblems({ network_cameras: ['cam'] }, settingsWith([ptp(['cam']), ptp(['cam:15740'])]))).toEqual([]);
  });

  it('says nothing for different cameras, for one instance of each address, and for a disabled instance', async () => {
    expect(await ptpipProblems(settingsWith([ptp(['10.0.0.1']), ptpip(['10.0.0.2'])]), ['10.0.0.2'])).toEqual([]);
    expect(await ptpipProblems(settingsWith([ptpip(['10.0.0.2'])]), ['10.0.0.2'])).toEqual([]);
    expect(await ptpipProblems(settingsWith([ptp(['10.0.0.2'], false), ptpip(['10.0.0.2'])]), ['10.0.0.2'])).toEqual([]);
    expect(networkCameraProblems({ network_cameras: ['10.0.0.2'] }, settingsWith([ptp(['10.0.0.2']), ptpip(['10.0.0.2'], false)]))).toEqual([]);
  });

  it('reads an instance whose config holds the list as text, as it was saved before the list field', async () => {
    const stored = settingsWith([{ id: 'old', type: 'ptp', config: { network_cameras: '10.0.0.2, 10.0.0.3' } }, ptpip(['10.0.0.3'])]);
    expect(await ptpipProblems(stored, ['10.0.0.3'])).toHaveLength(1);
  });
});

describe('a camera through the source, end to end', () => {
  it('lists the camera as ptp-<serial> named as the gphoto2 type names it, on its ptpip: port, and asks once per plug-in', async () => {
    await start({ manufacturer: 'Sony Corporation', model: 'ZV-E10', serial: '1234567' });
    const source = sourceOf();

    const [device] = await source.poll();
    expect(device).toEqual({ id: 'ptp-1234567', sourceKind: 'ptpip', sourceInstance: 'ptpip', port: `ptpip:127.0.0.1:${responder.port}`, model: 'Sony ZV-E10', label: 'Sony ZV-E10' });
    await source.poll();
    expect(responder.seen.filter((s) => s.op === 0x1001)).toHaveLength(1);
  });

  it('I1: the worker’s zone given to the type reaches the copy’s time: 05:00 on the camera is 05:00 in that zone', async () => {
    await start({ objects: [folder(1, 'DCIM'), { ...jpg(2, 'A.JPG', 'abc', 1), modificationDate: '20260315T050000' }], serial: 'SN77' });
    const type = ptpipType({ guids: memoryGuids(), timers, tz: 'America/Los_Angeles' });
    const source = type.create('wifi', PtpIpConfigSchema.parse({ cameras: [responder.address] }), { run: () => Promise.reject(new Error('no commands')), log: () => undefined }) as unknown as PtpIpSource;
    const [device] = await source.poll();
    const session = await source.open(device as DeviceInfo);
    const listed: SourceFile[] = await collect(session.list());
    expect(listed[0]?.mtime).toBe(Date.UTC(2026, 2, 15, 5, 0, 0));
    const [result] = await collect(session.materializeMany(listed, work));
    expect((await stat((result as { path: string }).path)).mtimeMs).toBe(Date.UTC(2026, 2, 15, 12, 0, 0));
    await session.close();
  });

  it('opens the camera, lists its camera folders and files, and copies them whole into the work folder', async () => {
    await start({ objects: [folder(1, 'DCIM'), folder(2, '100CANON', 1), jpg(3, 'IMG_0001.JPG', 'first'), jpg(4, 'IMG_0002.JPG', 'second', 2), jpg(5, 'IMG_0003.JPG', 'third', 2)], serial: 'SN77' });
    const source = sourceOf();
    const [device] = await source.poll();
    const session = await source.open(device as DeviceInfo);

    expect(await session.hasCameraFolders()).toBe(true);
    expect(await session.cameraRootsPresent()).toBe(true);
    const listed: SourceFile[] = await collect(session.list());
    expect(listed.map((f) => f.relpath).toSorted()).toEqual(['DCIM/100CANON/IMG_0002.JPG', 'DCIM/100CANON/IMG_0003.JPG', 'IMG_0001.JPG']);
    const results: Materialized[] = await collect(session.materializeMany(listed, work));
    expect(results.every((r) => 'path' in r)).toBe(true);
    const copied = await Promise.all(results.map(async (r) => [r.file.relpath, await readFile((r as { path: string }).path, 'utf8')]));
    expect(copied.toSorted()).toEqual([
      ['DCIM/100CANON/IMG_0002.JPG', 'second'],
      ['DCIM/100CANON/IMG_0003.JPG', 'third'],
      ['IMG_0001.JPG', 'first'],
    ]);
    await session.close();
  });

  it('lists a camera that is off as unreachable by its address, and says Camera not reachable when opened', async () => {
    await start();
    const source = sourceOf();
    const [known] = await source.poll();
    await responder.close();
    // The idle camera is asked again once reprobe_s has passed, and does not answer.
    clock += 301_000;
    const [silent] = await source.poll();
    expect(silent).toMatchObject({ id: known?.id, unreachable: true, label: `127.0.0.1:${responder.port}` });
    await expect(source.open(known as DeviceInfo)).rejects.toThrow(CAMERA_UNREACHABLE_MESSAGE);
  });

  it('lists a camera another initiator holds as busy and opens it as BusyError', async () => {
    await start({ initFail: 2 });
    const source = sourceOf();
    const [device] = await source.poll();
    expect(device).toMatchObject({ busy: true });
    await expect(source.open({ ...(device as DeviceInfo) })).rejects.toBeInstanceOf(BusyError);
  });

  it('judges a name the camera sends by the platform the copy lands on: a colon and a device name are refused on win32 and never fetched', async () => {
    await start({ objects: [jpg(1, 'a:b.jpg', 'x'), jpg(2, 'CON.jpg', 'x'), jpg(3, 'FINE.jpg', 'ok')] });
    for (const platform of ['win32', 'linux'] as const) {
      const source = sourceOf({ platform });
      const [device] = await source.poll();
      const session = await source.open(device as DeviceInfo);
      const listed = await collect(session.list());
      expect(listed.map((f) => [f.relpath, f.readError]).toSorted()).toEqual(
        platform === 'win32'
          ? [
              ['CON.jpg', 'unsafe path'],
              ['FINE.jpg', undefined],
              ['a:b.jpg', 'unsafe path'],
            ]
          : [
              ['CON.jpg', undefined],
              ['FINE.jpg', undefined],
              ['a:b.jpg', undefined],
            ],
      );
      await session.close();
    }
    // Nothing was copied, so the camera was never asked for them.
    expect(responder.seen.filter((s) => s.op === 0x1009)).toEqual([]);
  });
});

describe('names that would be one file on the disk are refused by the core for this source (it stages <name>.part)', () => {
  it.each([
    ['win32', ['', 'duplicate name', 'reserved name']],
    ['darwin', ['', 'duplicate name', 'reserved name']],
    ['linux', ['', undefined, 'reserved name']],
  ] as const)('on %s: the second of A.JPG and a.jpg, and a name ending in .part', async (platform, expected) => {
    await start({ objects: [jpg(1, 'A.JPG', 'one'), jpg(2, 'a.jpg', 'two'), jpg(3, 'B.JPG.part', 'x')] });
    const source = sourceOf({ platform });
    const [device] = await source.poll();
    const session = await source.open(device as DeviceInfo);
    const listed = await collect(session.list());

    const byName = new Map(listed.map((f) => [(f as CameraFile).name, f.readError]));
    expect([byName.get('A.JPG'), byName.get('a.jpg'), byName.get('B.JPG.part')]).toEqual([undefined, expected[1], expected[2]]);
    await session.close();
  });
});

describe('the duplicate-id hold is the second net: one camera, two sources, one card', () => {
  /** A gphoto2-style camera source (a stand-in transport) that reports the same serial number the responder does. */
  class SameCameraTransport implements CameraTransport {
    detect(): Promise<CameraPort[]> {
      return Promise.resolve([{ key: 'ptpip:127.0.0.1:15740', network: true, address: '127.0.0.1:15740' }]);
    }
    identify(): Promise<CameraIdentity> {
      return Promise.resolve({ serial: 'SN0001', model: 'Fixture One' });
    }
    list(): Promise<CameraFile[] | CameraListing> {
      return Promise.resolve([]);
    }
    // eslint-disable-next-line require-yield
    async *fetch(): AsyncIterable<Materialized> {
      await Promise.resolve();
    }
    release(): Promise<void> {
      return Promise.resolve();
    }
  }

  let db: Db;
  beforeEach(() => {
    db = openDb(':memory:');
    migrateDb(db);
  });
  afterEach(() => {
    db.sqlite.close();
  });

  it('presents one card, holds the other as a duplicate, and opens one session', async () => {
    await start({ serial: 'SN0001' });
    const gphoto = new CameraSource({ transport: new SameCameraTransport(), kind: 'ptp', instance: 'ptp', log: () => undefined });
    const network = sourceOf({ instance: 'ptpip' });
    const settings = defaultSettings();
    settings.exporters = [{ id: 'f1', type: 'folder', name: 'Folder', enabled: true, order: 0, config: {} }];
    const enqueued: string[] = [];
    const manager = new DeviceManager({
      sources: [declared(gphoto, { capabilities: CAMERA_CAPABILITIES }), declared(network, { capabilities: CAMERA_CAPABILITIES })],
      db,
      bus: new Bus(),
      settings: () => settings,
      enqueue: async (id) => {
        enqueued.push(id);
        return enqueued.length;
      },
      onDeviceRemoved: () => undefined,
      notify: () => undefined,
      now: () => clock,
      log: () => undefined,
      droppedDestinations: () => [],
    });

    await manager.tick();
    await manager.tick();
    const views = manager.list().filter((v) => v.id === 'ptp-SN0001');
    expect(views).toHaveLength(2);
    expect(views.map((v) => v.warning)).toEqual(Array(2).fill(expect.stringContaining('Another connected card has the same ID')));
    expect(enqueued).toEqual(['ptp-SN0001']);
    expect(views.filter((v) => v.state === 'waiting')).toHaveLength(1);
  });
});
