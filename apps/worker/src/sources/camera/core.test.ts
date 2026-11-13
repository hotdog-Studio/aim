import { tmpdir } from 'node:os';
import path from 'node:path';
import { BusyError, CAMERA_UNREACHABLE_MESSAGE } from '@aim/core/plugins';
import type { DeviceInfo, Materialized, SourceFile } from '@aim/core/plugins';
import { CameraSession, CameraSource } from './core.ts';
import type { CameraSourceDeps } from './core.ts';
import { UnreachableError, cameraLocalPath } from './transport.ts';
import type { CameraFile, CameraIdentity, CameraListing, CameraPort, CameraTransport } from './transport.ts';

/**
 * The camera core against a fake transport: this is how the PTP/IP and WPD transports test their rules (Tasks 202, 205), and the
 * gphoto2 transport's own behaviour is pinned by `../ptp.test.ts`, which drives the same core through the real gphoto2 argument lists.
 */

const WORK = path.join(tmpdir(), 'aim-camera-core-work');

const USB: CameraPort = { key: 'usb:001,004', network: false, model: 'Nikon Z 6_2' };
const NET: CameraPort = { key: 'net:192.168.1.5', network: true, address: '192.168.1.5' };

const file = (folder: string, name: string, size = 1000): CameraFile => ({
  relpath: [folder.replace(/^\/store_\w+\/?/, ''), name].filter((s) => s !== '').join('/'),
  size,
  mtime: 0,
  folder,
  name,
  handle: `${folder}|${name}`,
});

const DCIM = '/store_00010001/DCIM/100NIKON';

/** A transport that answers from tables the test sets, and records what it was asked. */
class FakeTransport implements CameraTransport {
  ports: CameraPort[] = [USB];
  /** By port key: what `identify` does; a function that throws is a failure. */
  identities = new Map<string, () => CameraIdentity>([[USB.key, () => ({ serial: '6012345' })]]);
  listing: () => CameraFile[] | CameraListing = () => [file(DCIM, 'DSC_0001.JPG')];
  /** What `fetch` does with one call's files; the default lands every file where the core asked for it. */
  fetching: (files: CameraFile[], workDir: string) => Materialized[] | Error = (files, workDir) =>
    files.map((f) => ({ file: f, path: cameraLocalPath(workDir, f) }));
  readonly identified: string[] = [];
  readonly timeouts: number[] = [];
  readonly listed: string[] = [];
  readonly fetched: string[][] = [];
  released = 0;
  releasing: () => void = () => undefined;

  detect(): Promise<CameraPort[]> {
    return Promise.resolve(this.ports);
  }

  identify(port: CameraPort, timeoutMs: number): Promise<CameraIdentity> {
    this.identified.push(port.key);
    this.timeouts.push(timeoutMs);
    return Promise.resolve().then(() => (this.identities.get(port.key) ?? (() => ({})))());
  }

  list(port: CameraPort): Promise<CameraFile[] | CameraListing> {
    this.listed.push(port.key);
    return Promise.resolve().then(() => this.listing());
  }

  async *fetch(_port: CameraPort, files: CameraFile[], workDir: string): AsyncIterable<Materialized> {
    this.fetched.push(files.map((f) => f.name));
    await Promise.resolve();
    const answer = this.fetching(files, workDir);
    if (answer instanceof Error) throw answer;
    yield* answer;
  }

  release(): Promise<void> {
    this.released++;
    return Promise.resolve().then(() => this.releasing());
  }
}

interface Clock {
  now: number;
}

function sourceOf(transport: FakeTransport, extra: Partial<CameraSourceDeps> = {}, clock: Clock = { now: 0 }) {
  const lines: string[] = [];
  const source = new CameraSource({ transport, now: () => clock.now, log: (line) => lines.push(line), ...extra });
  return { source, lines, clock };
}

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

const CAMERA: DeviceInfo = { id: 'ptp-6012345', sourceKind: 'ptp', sourceInstance: 'ptp', port: USB.key, model: 'Nikon Z 6_2', label: 'Nikon Z 6_2' };
const NET_ID = 'ptp-net:192.168.1.5';

describe('CameraSource.poll (the rules over any transport)', () => {
  it('lists a camera as ptp-<serial>, named by what the transport listed it as, and asks for its identity once per port', async () => {
    const transport = new FakeTransport();
    const { source } = sourceOf(transport);

    expect(await source.poll()).toEqual([CAMERA]);
    expect(await source.poll()).toEqual([CAMERA]);
    expect(transport.identified).toEqual([USB.key]);
    // A USB camera gets the long probe, a network camera the short one.
    expect(transport.timeouts).toEqual([30_000]);
  });

  it('prefers the name the camera gives of itself, and falls back to ptp-<model>-<port> without a serial number', async () => {
    const transport = new FakeTransport();
    transport.identities.set(USB.key, () => ({ label: 'Nikon Z 6II' }));
    const { source } = sourceOf(transport);

    expect(await source.poll()).toEqual([{ ...CAMERA, id: `ptp-Nikon Z 6_2-${USB.key}`, label: 'Nikon Z 6II' }]);
  });

  it('carries its kind and instance on the cards and says what it declares', async () => {
    const { source } = sourceOf(new FakeTransport(), { kind: 'netcam', instance: 'garage' });

    expect(source.kind).toBe('netcam');
    expect(await source.poll()).toEqual([{ ...CAMERA, sourceKind: 'netcam', sourceInstance: 'garage' }]);
    expect(source.capabilities).toEqual({ mounts: false, camera: true, cameraFolders: true, removable: true });
  });

  it('lists a busy camera as busy by its fallback ID and does not ask a free one twice', async () => {
    const transport = new FakeTransport();
    transport.identities.set(USB.key, () => {
      throw new BusyError();
    });
    const { source } = sourceOf(transport);

    expect(await source.poll()).toEqual([{ ...CAMERA, id: `ptp-Nikon Z 6_2-${USB.key}`, busy: true }]);
    await expect(source.open(CAMERA)).rejects.toBeInstanceOf(BusyError);
  });

  it('leaves out a USB camera that does not answer and asks again only after the retry wait', async () => {
    const transport = new FakeTransport();
    let works = false;
    transport.identities.set(USB.key, () => {
      if (!works) throw new Error('Error: No camera found.');
      return { serial: '6012345' };
    });
    const { source, clock } = sourceOf(transport);

    expect(await source.poll()).toEqual([]);
    clock.now = 29_999;
    expect(await source.poll()).toEqual([]);
    expect(transport.identified).toHaveLength(1);
    works = true;
    clock.now = 30_000;
    expect(await source.poll()).toEqual([CAMERA]);
    expect(transport.identified).toHaveLength(2);
  });

  it('forgets a port that was left, so what is plugged in there next is asked afresh', async () => {
    const transport = new FakeTransport();
    const { source } = sourceOf(transport);
    await source.poll();
    transport.ports = [];
    expect(await source.poll()).toEqual([]);
    transport.ports = [USB];
    await source.poll();

    expect(transport.identified).toHaveLength(2);
  });

  it('polls nothing, and says so once, while the transport’s tool is not installed', async () => {
    const transport = new FakeTransport();
    let installed = false;
    const { source, lines } = sourceOf(transport, { available: () => Promise.resolve(installed), toolName: 'gphoto2' });

    expect(await source.poll()).toEqual([]);
    expect(await source.poll()).toEqual([]);
    expect(lines).toEqual(['ptp: gphoto2 is not installed, cameras are not polled']);
    installed = true;
    expect(await source.poll()).toEqual([CAMERA]);
    expect(lines).toEqual(['ptp: gphoto2 is not installed, cameras are not polled', 'ptp: gphoto2 found, polling cameras']);
  });
});

describe('CameraSource network cameras', () => {
  const netTransport = (answer: () => CameraIdentity): FakeTransport => {
    const transport = new FakeTransport();
    transport.ports = [NET];
    transport.identities.set(NET.key, answer);
    return transport;
  };

  it('names an unknown network camera by its address, listed unreachable, and logs the streak once', async () => {
    const transport = netTransport(() => {
      throw new UnreachableError('Error: Could not connect');
    });
    const { source, lines, clock } = sourceOf(transport);

    expect(await source.poll()).toEqual([{ id: NET_ID, sourceKind: 'ptp', sourceInstance: 'ptp', port: NET.key, label: NET.address, unreachable: true }]);
    expect(transport.timeouts).toEqual([10_000]);
    // The ladder: 30 s, then 60 s; a second failure says nothing more.
    clock.now = 29_999;
    await source.poll();
    expect(transport.identified).toHaveLength(1);
    clock.now = 30_000;
    await source.poll();
    clock.now = 89_999;
    await source.poll();
    expect(transport.identified).toHaveLength(2);
    expect(lines).toEqual([`ptp: network camera ${NET.address} is not reachable: Error: Could not connect`]);
  });

  it('takes the model a network camera reports, else a placeholder, and says when it answers again', async () => {
    let answers = false;
    const transport = netTransport(() => {
      if (!answers) throw new UnreachableError('off');
      return { serial: 'S1' };
    });
    const { source, lines, clock } = sourceOf(transport);

    await source.poll();
    answers = true;
    clock.now = 30_000;
    expect(await source.poll()).toEqual([{ id: 'ptp-S1', sourceKind: 'ptp', sourceInstance: 'ptp', port: NET.key, model: 'Network camera' }]);
    expect(lines).toEqual([`ptp: network camera ${NET.address} is not reachable: off`, `ptp: network camera ${NET.address} answers again`]);
  });

  it('asks an idle network camera again after reprobe_s, but not one a job holds and never a USB one', async () => {
    const transport = netTransport(() => ({ serial: 'S1' }));
    transport.ports = [NET, USB];
    const { source, clock } = sourceOf(transport, { reprobeMs: 60_000 });

    const [net] = await source.poll();
    clock.now = 59_999;
    await source.poll();
    expect(transport.identified).toEqual([NET.key, USB.key]);
    clock.now = 60_000;
    await source.poll();
    expect(transport.identified).toEqual([NET.key, USB.key, NET.key]);

    // A session holds it: not asked, until the card says it only waits for the user.
    await source.open(net);
    clock.now = 200_000;
    await source.poll();
    expect(transport.identified.filter((k) => k === NET.key)).toHaveLength(3);
    source.sessionIdle(net, true);
    await source.poll();
    expect(transport.identified.filter((k) => k === NET.key)).toHaveLength(4);
    expect(transport.identified.filter((k) => k === USB.key)).toHaveLength(1);
  });

  it('says Camera not reachable when a network camera cannot be opened, and names the failure for a USB one', async () => {
    const down = netTransport(() => {
      throw new UnreachableError('refused');
    });
    const wired = sourceOf(down, { portOf: (key) => ({ key, network: key === NET.key }) });
    await expect(wired.source.open({ ...CAMERA, id: NET_ID, port: NET.key })).rejects.toThrow(CAMERA_UNREACHABLE_MESSAGE);
    // A camera the last poll found keeps the network flag the transport gave it.
    await down.detect();
    const polled = sourceOf(down);
    await polled.source.poll();
    await expect(polled.source.open({ ...CAMERA, id: NET_ID, port: NET.key })).rejects.toThrow(CAMERA_UNREACHABLE_MESSAGE);

    const unplugged = new FakeTransport();
    unplugged.identities.set(USB.key, () => {
      throw new Error('Error: No camera found.');
    });
    await expect(sourceOf(unplugged).source.open(CAMERA)).rejects.toThrow('Cannot open the camera: Error: No camera found.');
  });

  it('knows a network port it has not polled from the wiring, else treats it as a cable', async () => {
    const transport = netTransport(() => {
      throw new UnreachableError('refused');
    });
    const wired = sourceOf(transport, { portOf: (key) => ({ key, network: key === NET.key }) });
    await expect(wired.source.open({ ...CAMERA, id: NET_ID, port: NET.key })).rejects.toThrow(CAMERA_UNREACHABLE_MESSAGE);
    await expect(sourceOf(transport).source.open({ ...CAMERA, id: NET_ID, port: NET.key })).rejects.toThrow('Cannot open the camera: refused');
  });

  it('refuses a camera first seen busy that now reports a serial number, and a device without a port', async () => {
    const transport = new FakeTransport();
    const { source } = sourceOf(transport);

    await expect(source.open({ ...CAMERA, port: undefined })).rejects.toThrow('has no port');
    await expect(source.open({ ...CAMERA, id: `ptp-Nikon Z 6_2-${USB.key}` })).rejects.toThrow('now reports itself as ptp-6012345');
  });
});

describe('CameraSession', () => {
  const sessionOf = (transport: FakeTransport, deps: Partial<ConstructorParameters<typeof CameraSession>[0]> = {}): CameraSession =>
    new CameraSession({ volumeId: CAMERA.id, port: USB, transport, ...deps });

  it('lists the files, finds the camera folders and lets the scan right after the check take its listing once', async () => {
    const transport = new FakeTransport();
    const clock: Clock = { now: 0 };
    const session = sessionOf(transport, { now: () => clock.now });

    expect(await session.hasCameraFolders()).toBe(true);
    expect(await session.cameraRootsPresent()).toBe(true);
    clock.now = 30_000;
    expect((await collect(session.list())).map((f) => f.relpath)).toEqual(['DCIM/100NIKON/DSC_0001.JPG']);
    expect(transport.listed).toHaveLength(1);
    await collect(session.list());
    expect(transport.listed).toHaveLength(2);
  });

  it('decides camera roots from the folders the transport names, an empty one included, else from the files', async () => {
    const transport = new FakeTransport();
    transport.listing = () => ({ files: [], folders: ['DCIM'] });
    expect(await sessionOf(transport).cameraRootsPresent()).toBe(true);
    transport.listing = () => ({ files: [], folders: ['Pictures'] });
    expect(await sessionOf(transport).cameraRootsPresent()).toBe(false);
    // A transport that cannot name folders hands back the files alone.
    transport.listing = () => [file('/store_00010001', 'A001.braw')];
    expect(await sessionOf(transport).cameraRootsPresent()).toBe(true);
    transport.listing = () => [file('/store_00010001/Music', 'a.mp3')];
    expect(await sessionOf(transport).cameraRootsPresent()).toBe(false);
  });

  it('tells the source before a busy listing throws BusyError, and when a listing works', async () => {
    const transport = new FakeTransport();
    const events: string[] = [];
    const session = sessionOf(transport, { onBusyListing: () => events.push('busy'), onListed: () => events.push('listed') });

    transport.listing = () => {
      throw new BusyError();
    };
    await expect(collect(session.list())).rejects.toBeInstanceOf(BusyError);
    transport.listing = () => [];
    await collect(session.list());
    expect(events).toEqual(['busy', 'listed']);
  });

  it('names the transport’s own message when a listing fails', async () => {
    const transport = new FakeTransport();
    transport.listing = () => {
      throw new Error('Error: No camera found.');
    };
    await expect(sessionOf(transport).hasCameraFolders()).rejects.toThrow('Cannot list the camera: Error: No camera found.');
  });

  it('closes once: the transport lets the camera go, then the source is told, whatever the transport did', async () => {
    const transport = new FakeTransport();
    const events: string[] = [];
    const session = sessionOf(transport, { onClose: () => events.push('closed') });
    transport.releasing = () => {
      throw new Error('release failed');
    };

    await expect(session.close()).rejects.toThrow('release failed');
    transport.releasing = () => undefined;
    await session.close();
    expect(events).toEqual(['closed']);
    expect(transport.released).toBe(2);
  });
});

describe('CameraSession path safety (R164): every transport passes through it', () => {
  const sessionOf = (transport: FakeTransport, batchSize?: number): CameraSession => new CameraSession({ volumeId: CAMERA.id, port: USB, transport, batchSize });

  it('lists a file whose folder or name could leave its folder as unreadable, whatever transport listed it', async () => {
    const transport = new FakeTransport();
    const names = ['..', '.', 'A\\B.JPG', 'A/B.JPG', 'BEL\u0007.JPG', 'NUL\u0000.JPG', ''];
    transport.listing = () => [...names.map((n) => file(DCIM, n)), file('/store_00010001/DCIM/../../..', 'ESCAPE.JPG'), file(DCIM, 'DSC_0001.JPG')];

    const listed = await collect(sessionOf(transport).list());
    expect(listed.map((f) => f.readError)).toEqual([...names.map(() => 'unsafe path'), 'unsafe path', undefined]);
  });

  it('never asks the transport for a file that would land outside the work dir, and says so', async () => {
    const transport = new FakeTransport();
    const outside = file('/store_00010001/../../outside', 'x.JPG');
    const parent = file(DCIM, '..');
    const fine = file(DCIM, 'DSC_0001.JPG');
    const session = sessionOf(transport);

    expect(await collect(session.materializeMany([outside, parent, fine], WORK))).toEqual([
      { file: outside, error: 'unsafe path' },
      { file: parent, error: 'unsafe path' },
      { file: fine, path: cameraLocalPath(WORK, fine) },
    ]);
    await expect(session.materialize(outside, WORK)).rejects.toThrow('unsafe path');
    expect(transport.fetched).toEqual([['DSC_0001.JPG']]);
  });

  it('does not trust a transport that wrote somewhere else: the copy is an error, never a path', async () => {
    const transport = new FakeTransport();
    transport.fetching = (files) => files.map((f) => ({ file: f, path: path.join(WORK, '..', 'elsewhere', f.name) }));
    const fine = file(DCIM, 'DSC_0001.JPG');

    expect(await collect(sessionOf(transport).materializeMany([fine], WORK))).toEqual([{ file: fine, error: 'unsafe path' }]);
  });

  it('answers a file it never listed that it is not in the camera’s file list', async () => {
    const transport = new FakeTransport();
    const stranger: SourceFile = { relpath: 'DCIM/100NIKON/GONE.JPG', size: 1, mtime: 0 };

    expect(await collect(sessionOf(transport).materializeMany([stranger], WORK))).toEqual([{ file: stranger, error: "Not in the camera's file list" }]);
    expect(transport.fetched).toEqual([]);
  });

  it('resolves a file handed back without its folder and name from the last listing, and hands the caller’s own object back', async () => {
    const transport = new FakeTransport();
    const session = sessionOf(transport);
    const [listed] = await collect(session.list());
    const persisted: SourceFile = { relpath: listed.relpath, size: listed.size, mtime: listed.mtime };

    expect(await collect(session.materializeMany([persisted], WORK))).toEqual([{ file: persisted, path: cameraLocalPath(WORK, listed) }]);
    expect(await session.materialize(persisted, WORK)).toBe(cameraLocalPath(WORK, listed));
  });
});

describe('CameraSession.materializeMany batching (R147, R151)', () => {
  const MIB = 1024 * 1024;
  const sessionOf = (transport: FakeTransport, batchSize?: number): CameraSession => new CameraSession({ volumeId: CAMERA.id, port: USB, transport, batchSize });
  const named = (folder: string, names: string[], size = 1000): CameraFile[] => names.map((n) => file(folder, n, size));

  it('hands each folder’s files to the transport in calls of at most batchSize, folders never mixed, in order', async () => {
    const transport = new FakeTransport();
    const a = named('/store_00010001/DCIM/100A', ['1', '2', '3', '4', '5']);
    const b = named('/store_00010001/DCIM/100B', ['6', '7']);

    const results = await collect(sessionOf(transport, 2).materializeMany([a[0], b[0], a[1], a[2], b[1], a[3], a[4]], WORK));
    expect(transport.fetched).toEqual([['1', '2'], ['3', '4'], ['5'], ['6', '7']]);
    expect(results.map((r) => r.file.relpath.split('/').pop())).toEqual(['1', '2', '3', '4', '5', '6', '7']);
  });

  it('cuts a call at 20 files by default and at 256 MiB, and sends one bigger file alone', async () => {
    const transport = new FakeTransport();
    const many = named(DCIM, Array.from({ length: 21 }, (_v, i) => `F${i}`));
    await collect(sessionOf(transport).materializeMany(many, WORK));
    expect(transport.fetched.map((call) => call.length)).toEqual([20, 1]);

    transport.fetched.length = 0;
    const big = [...named(DCIM, ['b1', 'b2'], 200 * MIB), ...named(DCIM, ['huge'], 5 * 1024 * MIB), ...named(DCIM, ['s1'], MIB)];
    await collect(sessionOf(transport).materializeMany(big, WORK));
    expect(transport.fetched).toEqual([['b1'], ['b2'], ['huge'], ['s1']]);
  });

  it('starts a call only when the consumer asks for more, and not at all once the job is cancelled', async () => {
    const transport = new FakeTransport();
    const controller = new AbortController();
    const files = [...named('/store_00010001/DCIM/100A', ['1', '2']), ...named('/store_00010001/DCIM/100B', ['3'])];
    const iterator = sessionOf(transport).materializeMany(files, WORK, controller.signal)[Symbol.asyncIterator]();

    await iterator.next();
    expect(transport.fetched).toEqual([['1', '2']]);
    await iterator.next();
    controller.abort();
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
    expect(transport.fetched).toEqual([['1', '2']]);
  });

  it('fails the files of a call whose transport throws, and those it did not answer for, with the reason', async () => {
    const transport = new FakeTransport();
    const [one, two, three] = named(DCIM, ['1', '2', '3']);
    transport.fetching = () => new Error('connection reset');
    expect(await collect(sessionOf(transport).materializeMany([one, two], WORK))).toEqual([
      { file: one, error: 'Download failed: connection reset' },
      { file: two, error: 'Download failed: connection reset' },
    ]);

    transport.fetching = (files, workDir) => [{ file: files[0], path: cameraLocalPath(workDir, files[0]) }];
    expect(await collect(sessionOf(transport).materializeMany([one, three], WORK))).toEqual([
      { file: one, path: cameraLocalPath(WORK, one) },
      { file: three, error: 'The camera did not hand over this file' },
    ]);
  });

  it('reads an abort that ended a call as Cancelled, and ignores a result for a file it never asked for', async () => {
    const transport = new FakeTransport();
    const controller = new AbortController();
    const [one] = named(DCIM, ['1']);
    const stray = file(DCIM, 'stray.JPG');
    transport.fetching = () => {
      controller.abort();
      return new Error('aborted');
    };
    expect(await collect(sessionOf(transport).materializeMany([one], WORK, controller.signal))).toEqual([{ file: one, error: 'Download failed: Cancelled' }]);

    transport.fetching = (files, workDir) => [
      { file: stray, path: cameraLocalPath(workDir, stray) },
      { file: files[0], path: cameraLocalPath(workDir, files[0]) },
      { file: files[0], error: 'twice' },
    ];
    expect(await collect(sessionOf(transport).materializeMany([one], WORK))).toEqual([{ file: one, path: cameraLocalPath(WORK, one) }]);
  });

  it('throws the reason of a file that did not land from materialize', async () => {
    const transport = new FakeTransport();
    const [one] = named(DCIM, ['1']);
    transport.fetching = (files) => [{ file: files[0], error: 'Download failed: card removed' }];

    await expect(sessionOf(transport).materialize(one, WORK)).rejects.toThrow('Download failed: card removed');
  });
});
