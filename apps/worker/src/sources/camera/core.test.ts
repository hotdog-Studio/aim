import { tmpdir } from 'node:os';
import path from 'node:path';
import { sanitizeSegment, windowsCannotHold } from '@aim/core/layout';
import { currentPlatform } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import { BusyError, CAMERA_UNREACHABLE_MESSAGE } from '@aim/core/plugins';
import type { DeviceInfo, Materialized, SourceFile } from '@aim/core/plugins';
import { CameraSession, CameraSource, abortableWait, unsafePath, unsafeSegment } from './core.ts';
import type { CameraSourceDeps } from './core.ts';
import { CameraAccessError, UnreachableError, cameraLocalPath } from './transport.ts';
import type { CameraFile, CameraIdentity, CameraListing, CameraPort, CameraTransport } from './transport.ts';

/**
 * The camera core against a fake transport: this is how the PTP/IP and WPD transports test their rules, and the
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
  /**
   * What `fetch` does with one call's files; the default lands every file where the core asked for it. An `Error` is thrown at once;
   * `{ yielded, then }` yields the results and then throws (a call that landed some files, then failed).
   */
  fetching: (files: CameraFile[], workDir: string) => Materialized[] | Error | { yielded: Materialized[]; then: Error } = (files, workDir) =>
    files.map((f) => ({ file: f, path: cameraLocalPath(workDir, f) }));
  readonly identified: string[] = [];
  readonly timeouts: number[] = [];
  readonly listed: string[] = [];
  readonly signals: Array<AbortSignal | undefined> = [];
  readonly fetched: string[][] = [];
  /** The very file objects each `fetch` call was given. */
  readonly fetchedFiles: CameraFile[][] = [];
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

  list(port: CameraPort, signal?: AbortSignal): Promise<CameraFile[] | CameraListing> {
    this.listed.push(port.key);
    this.signals.push(signal);
    return Promise.resolve().then(() => this.listing());
  }

  async *fetch(_port: CameraPort, files: CameraFile[], workDir: string): AsyncIterable<Materialized> {
    this.fetched.push(files.map((f) => f.name));
    this.fetchedFiles.push(files);
    await Promise.resolve();
    const answer = this.fetching(files, workDir);
    if (answer instanceof Error) throw answer;
    if ('yielded' in answer) {
      yield* answer.yielded;
      throw answer.then;
    }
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

  it('keeps the message of the BusyError a transport gave when it refuses to open a busy camera, and the default one when it gave none', async () => {
    const transport = new FakeTransport();
    const naming = 'AIM cannot open the camera: darktable (pid 4321) is using it. Close that program and try again.';
    transport.identities.set(USB.key, () => {
      throw new BusyError(naming);
    });
    const { source } = sourceOf(transport);
    // The camera is still listed as busy, as before, now with the transport's words for its card.
    expect(await source.poll()).toEqual([{ ...CAMERA, id: `ptp-Nikon Z 6_2-${USB.key}`, busy: true, problem: naming }]);
    const named = await source.open(CAMERA).catch((e: unknown) => e);
    expect(named).toBeInstanceOf(BusyError);
    expect((named as BusyError).message).toBe(naming);

    transport.identities.set(USB.key, () => {
      throw new BusyError();
    });
    const plain = await sourceOf(transport).source.open(CAMERA).catch((e: unknown) => e);
    expect((plain as BusyError).message).toBe('Camera busy or locked');
  });

  describe("a camera's own words reach its card through the poll", () => {
    const FALLBACK = { ...CAMERA, id: `ptp-Nikon Z 6_2-${USB.key}` };
    const ACCESS = 'AIM cannot open the camera: this system does not let your user use it. The one-time fix is in AIM\'s docs: deploy, "Cameras on Linux".';
    const HOLDER = 'AIM cannot open the camera: darktable (pid 4321) is using it. Close that program and try again.';
    const refusing = (): FakeTransport => {
      const transport = new FakeTransport();
      transport.identities.set(USB.key, () => {
        throw new CameraAccessError(ACCESS);
      });
      return transport;
    };

    it('lists a USB camera the user may not use as busy, with the access sentence as its problem, not dropped', async () => {
      const { source } = sourceOf(refusing());
      expect(await source.poll()).toEqual([{ ...FALLBACK, busy: true, problem: ACCESS }]);
    });

    it('asks it again at every poll, like a busy USB camera, and logs it once until it answers or leaves', async () => {
      const transport = refusing();
      const clock: Clock = { now: 0 };
      const { source, lines } = sourceOf(transport, {}, clock);
      await source.poll();
      clock.now = 1000;
      expect(await source.poll()).toEqual([{ ...FALLBACK, busy: true, problem: ACCESS }]);
      expect(transport.identified).toEqual([USB.key, USB.key]);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(ACCESS);
      expect(lines[0]).toContain(USB.key);
      // Answers: free, and a later refusal is a first one again.
      transport.identities.set(USB.key, () => ({ serial: '6012345' }));
      expect(await source.poll()).toEqual([CAMERA]);
      expect(lines).toHaveLength(1);
    });

    it('logs again for the same port after it left and came back', async () => {
      const transport = refusing();
      const { source, lines } = sourceOf(transport);
      await source.poll();
      transport.ports = [];
      await source.poll();
      transport.ports = [USB];
      await source.poll();
      expect(lines).toHaveLength(2);
    });

    it('lists a camera whose busy answer names the holder as busy with the holder as its problem, and a plain busy one with none', async () => {
      const transport = new FakeTransport();
      transport.identities.set(USB.key, () => {
        throw new BusyError(HOLDER);
      });
      expect(await sourceOf(transport).source.poll()).toEqual([{ ...FALLBACK, busy: true, problem: HOLDER }]);
      transport.identities.set(USB.key, () => {
        throw new BusyError();
      });
      const plain = await sourceOf(transport).source.poll();
      expect(plain).toEqual([{ ...FALLBACK, busy: true }]);
      expect(plain[0]).not.toHaveProperty('problem');
    });

    it('leaves a free camera and a network camera as they were: no problem on either', async () => {
      const free = await sourceOf(new FakeTransport()).source.poll();
      expect(free[0]).not.toHaveProperty('problem');
      const net = new FakeTransport();
      net.ports = [NET];
      net.identities.set(NET.key, () => {
        throw new CameraAccessError(ACCESS);
      });
      const listed = await sourceOf(net).source.poll();
      expect(listed.map((d) => d.problem)).toEqual([undefined]);
    });
  });

  it('gives the access refusal of a transport as it is when opening, with no "Cannot open the camera" in front of it', async () => {
    const transport = new FakeTransport();
    const refusal = new CameraAccessError('AIM cannot open the camera: this system does not let your user use it.');
    transport.identities.set(USB.key, () => {
      throw refusal;
    });
    expect(await sourceOf(transport).source.open(CAMERA).catch((e: unknown) => e)).toBe(refusal);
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

  it('keeps the message of the BusyError the transport gave when a listing finds the camera busy, and tells the source first', async () => {
    const transport = new FakeTransport();
    const events: string[] = [];
    const session = sessionOf(transport, { onBusyListing: () => events.push('busy') });
    transport.listing = () => {
      throw new BusyError('AIM cannot open the camera: gimp (pid 9) is using it. Close that program and try again.');
    };
    const failure = await collect(session.list()).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(BusyError);
    expect((failure as BusyError).message).toBe('AIM cannot open the camera: gimp (pid 9) is using it. Close that program and try again.');
    expect(events).toEqual(['busy']);
  });

  it('gives the access refusal of a transport as it is when listing, with no "Cannot list the camera" in front of it', async () => {
    const transport = new FakeTransport();
    const refusal = new CameraAccessError('AIM cannot open the camera: this system does not let your user use it.');
    transport.listing = () => {
      throw refusal;
    };
    expect(await collect(sessionOf(transport).list()).catch((e: unknown) => e)).toBe(refusal);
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

describe('CameraSession path safety: every transport passes through it', () => {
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

describe('CameraSession.materializeMany batching', () => {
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

describe('CameraSession.materializeMany: a camera that answers busy partway through a download', () => {
  const named = (names: string[]): CameraFile[] => names.map((n) => file(DCIM, n));
  const landing = (files: CameraFile[], workDir: string): Materialized[] => files.map((f) => ({ file: f, path: cameraLocalPath(workDir, f) }));
  /** The pauses a session asked for, the log it wrote, and a clock the pauses move; `abortOnWait` aborts at the first pause. */
  function rig(transport: FakeTransport, abortOnWait?: AbortController, batchSize?: number) {
    const clock = { now: 0 };
    const waits: number[] = [];
    const lines: string[] = [];
    const session = new CameraSession({
      volumeId: CAMERA.id,
      port: USB,
      transport,
      ...(batchSize === undefined ? {} : { batchSize }),
      now: () => clock.now,
      log: (line) => lines.push(line),
      wait: (ms) => {
        waits.push(ms);
        clock.now += ms;
        abortOnWait?.abort();
        return Promise.resolve();
      },
    });
    return { session, waits, lines, clock };
  }
  const STAYED_BUSY = 'Download failed: the camera stayed busy for 2 minutes: Camera busy or locked';

  it('a camera busy partway through a batch: the files left are fetched again after 1 s, and all land', async () => {
    const transport = new FakeTransport();
    const files = named(['1', '2', '3', '4', '5']);
    let calls = 0;
    transport.fetching = (asked, workDir) => {
      calls++;
      return calls === 1 ? { yielded: landing(asked.slice(0, 2), workDir), then: new BusyError() } : landing(asked, workDir);
    };
    const { session, waits, lines } = rig(transport);

    const results = await collect(session.materializeMany(files, WORK));

    expect(results).toEqual(files.map((f) => ({ file: f, path: cameraLocalPath(WORK, f) })));
    expect(waits).toEqual([1000]);
    expect(transport.fetched).toEqual([
      ['1', '2', '3', '4', '5'],
      ['3', '4', '5'],
    ]);
    // The files left are the very objects the first call was given.
    expect(transport.fetchedFiles[1].every((f, i) => f === transport.fetchedFiles[0][i + 2])).toBe(true);
    expect(lines).toEqual([`camera ${CAMERA.id}: busy while downloading; trying the 3 files left again in 1 s`]);
  });

  it('a camera that stays busy: the pauses double to 30 s, and the files fail after 2 minutes', async () => {
    const transport = new FakeTransport();
    const files = named(['1', '2', '3', '4', '5']);
    transport.fetching = () => new BusyError();
    const { session, waits, lines, clock } = rig(transport);

    const results = await collect(session.materializeMany(files, WORK));

    expect(waits).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    expect(transport.fetched).toHaveLength(9);
    expect(clock.now).toBe(121_000);
    expect(results).toEqual(files.map((f) => ({ file: f, error: STAYED_BUSY })));
    expect(lines).toEqual([
      ...waits.map((ms) => `camera ${CAMERA.id}: busy while downloading; trying the 5 files left again in ${ms / 1000} s`),
      `camera ${CAMERA.id}: still busy after 2 minutes; 5 files not downloaded`,
    ]);
  });

  it('a file that lands restarts the 2 minutes and the pauses', async () => {
    const transport = new FakeTransport();
    const files = named(['1', '2', '3']);
    let calls = 0;
    transport.fetching = (asked, workDir) => {
      calls++;
      if (calls === 1) return new BusyError();
      if (calls === 2) return { yielded: landing(asked.slice(0, 1), workDir), then: new BusyError() };
      return landing(asked, workDir);
    };
    const { session, waits } = rig(transport);

    const results = await collect(session.materializeMany(files, WORK));

    expect(waits).toEqual([1000, 1000]);
    expect(results.every((r) => 'path' in r)).toBe(true);
  });

  it('a camera that stays busy for 6 files in batches of 2: one 2 minutes for the whole call, the later batches fail at once', async () => {
    const transport = new FakeTransport();
    const files = named(['1', '2', '3', '4', '5', '6']);
    transport.fetching = () => new BusyError();
    const { session, waits, lines, clock } = rig(transport, undefined, 2);

    const results = await collect(session.materializeMany(files, WORK));

    // One ladder, as for one batch; the two batches left are never asked for.
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    expect(transport.fetched).toEqual(Array.from({ length: 9 }, () => ['1', '2']));
    expect(clock.now).toBe(121_000);
    expect(results).toEqual(files.map((f) => ({ file: f, error: STAYED_BUSY })));
    expect(lines.at(-1)).toBe(`camera ${CAMERA.id}: still busy after 2 minutes; 2 files not downloaded`);
  });

  it('a file that lands in a later batch restarts the 2 minutes for the files after it', async () => {
    const transport = new FakeTransport();
    const files = named(['1', '2', '3', '4']);
    let busyAnswers = 0;
    transport.fetching = (asked, workDir) => {
      // Batch one lands; batch two is busy three times, then lands; the clock only moves with the pauses.
      if (asked[0].name === '3' && busyAnswers < 3) {
        busyAnswers++;
        return new BusyError();
      }
      return landing(asked, workDir);
    };
    const { session, waits } = rig(transport, undefined, 2);

    const results = await collect(session.materializeMany(files, WORK));

    expect(waits).toEqual([1000, 2000, 4000]);
    expect(results.every((r) => 'path' in r)).toBe(true);
  });

  it('the busy streak is the call\'s: a second call on the session starts its own 2 minutes', async () => {
    const transport = new FakeTransport();
    const files = named(['1', '2']);
    transport.fetching = () => new BusyError();
    const { session, waits } = rig(transport, undefined, 1);

    await collect(session.materializeMany(files, WORK));
    const again = await collect(session.materializeMany(files, WORK));

    expect(waits).toHaveLength(16);
    expect(again.every((r) => 'error' in r && r.error.includes('stayed busy'))).toBe(true);
  });

  it('a file in flight when the camera goes busy is fetched again, and both files land', async () => {
    const transport = new FakeTransport();
    const files = named(['A', 'B']);
    let calls = 0;
    transport.fetching = (asked, workDir) => {
      calls++;
      // The transport yields A, then answers busy with B in flight (B is not answered for); the second call lands B.
      return calls === 1 ? { yielded: landing(asked.slice(0, 1), workDir), then: new BusyError() } : landing(asked, workDir);
    };
    const { session, waits } = rig(transport);

    const results = await collect(session.materializeMany(files, WORK));

    expect(results).toEqual(landing(files, WORK));
    expect(waits).toEqual([1000]);
    expect(transport.fetched).toEqual([['A', 'B'], ['B']]);
  });

  it('writes one line for the job at the first busy answer of a streak, and none for the answers after it', async () => {
    const transport = new FakeTransport();
    const files = named(['1', '2']);
    let calls = 0;
    transport.fetching = (asked, workDir) => {
      calls++;
      if (calls <= 3) return new BusyError();
      if (calls === 4) return { yielded: landing(asked.slice(0, 1), workDir), then: new BusyError() };
      return landing(asked, workDir);
    };
    const { session } = rig(transport);
    const notes: string[] = [];

    await collect(session.materializeMany(files, WORK, undefined, (line) => notes.push(line)));

    // Three busy answers, one note; the landing at call 4 ends that streak, and its own busy answer begins another.
    expect(notes).toEqual(['The camera is busy; AIM tries again for up to 2 minutes', 'The camera is busy; AIM tries again for up to 2 minutes']);
  });

  it('a landing ends the wait, and the next busy answer begins a new one: the 2 minutes and the pauses start over', async () => {
    const transport = new FakeTransport();
    const files = named(['1', '2']);
    let calls = 0;
    transport.fetching = (asked, workDir) => {
      calls++;
      return calls === 8 ? { yielded: landing(asked.slice(0, 1), workDir), then: new BusyError() } : new BusyError();
    };
    const { session, waits, clock } = rig(transport);

    const results = await collect(session.materializeMany(files, WORK));

    // Seven busy answers took 91 s of waiting; the landing at call 8 starts both counts over.
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    expect(clock.now).toBe(91_000 + 121_000);
    expect(results).toEqual([
      { file: files[0], path: cameraLocalPath(WORK, files[0]) },
      { file: files[1], error: STAYED_BUSY },
    ]);
  });

  it('an abort during a busy wait ends it at once', async () => {
    const transport = new FakeTransport();
    const files = named(['1', '2', '3']);
    transport.fetching = (asked, workDir) => ({ yielded: landing(asked.slice(0, 1), workDir), then: new BusyError() });
    const controller = new AbortController();
    const { session, waits, lines } = rig(transport, controller);

    const results = await collect(session.materializeMany(files, WORK, controller.signal));

    expect(waits).toEqual([1000]);
    expect(transport.fetched).toHaveLength(1);
    expect(results).toEqual([
      { file: files[0], path: cameraLocalPath(WORK, files[0]) },
      { file: files[1], error: 'Download failed: Cancelled' },
      { file: files[2], error: 'Download failed: Cancelled' },
    ]);
    expect(lines).toHaveLength(1);
  });

  it('a job cancelled while the camera answers busy waits for nothing', async () => {
    const transport = new FakeTransport();
    const controller = new AbortController();
    transport.fetching = () => {
      controller.abort();
      return new BusyError();
    };
    const { session, waits } = rig(transport);
    const [one] = named(['1']);

    expect(await collect(session.materializeMany([one], WORK, controller.signal))).toEqual([{ file: one, error: 'Download failed: Cancelled' }]);
    expect(waits).toEqual([]);
  });

  it('says "file" for one file in both log lines', async () => {
    const transport = new FakeTransport();
    const [one] = named(['1']);
    transport.fetching = () => new BusyError();
    const { session, lines } = rig(transport);

    await collect(session.materializeMany([one], WORK));

    expect(lines[0]).toBe(`camera ${CAMERA.id}: busy while downloading; trying the 1 file left again in 1 s`);
    expect(lines.at(-1)).toBe(`camera ${CAMERA.id}: still busy after 2 minutes; 1 file not downloaded`);
  });

  it('another error still fails the files left at once', async () => {
    const transport = new FakeTransport();
    const files = named(['1', '2', '3']);
    transport.fetching = (asked, workDir) => ({ yielded: landing(asked.slice(0, 1), workDir), then: new Error('connection reset') });
    const { session, waits, lines } = rig(transport);

    const results = await collect(session.materializeMany(files, WORK));

    expect(results).toEqual([
      { file: files[0], path: cameraLocalPath(WORK, files[0]) },
      { file: files[1], error: 'Download failed: connection reset' },
      { file: files[2], error: 'Download failed: connection reset' },
    ]);
    expect(waits).toEqual([]);
    expect(transport.fetched).toHaveLength(1);
    expect(lines).toEqual([]);
  });

  it('asks again for nothing when every file was answered before the busy answer', async () => {
    const transport = new FakeTransport();
    const files = named(['1', '2']);
    transport.fetching = (asked, workDir) => ({ yielded: landing(asked, workDir), then: new BusyError() });
    const { session, waits } = rig(transport);

    const results = await collect(session.materializeMany(files, WORK));

    expect(results.every((r) => 'path' in r)).toBe(true);
    expect(waits).toEqual([]);
    expect(transport.fetched).toHaveLength(1);
  });

  it('waits for a lone file too: materialize lands it after the camera was busy once', async () => {
    const transport = new FakeTransport();
    const [one] = named(['1']);
    let calls = 0;
    transport.fetching = (asked, workDir) => (++calls === 1 ? new BusyError() : landing(asked, workDir));
    const { session, waits } = rig(transport);

    expect(await session.materialize(one, WORK)).toBe(cameraLocalPath(WORK, one));
    expect(waits).toEqual([1000]);
  });

  it('is told by its source: a session opened through the source waits, and its log lines carry the source prefix and the camera name', async () => {
    const transport = new FakeTransport();
    const waits: number[] = [];
    const { source, lines } = sourceOf(transport, {
      wait: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    });
    const session = await source.open(CAMERA);
    const [one] = named(['1']);
    let calls = 0;
    transport.fetching = (asked, workDir) => (++calls === 1 ? new BusyError() : landing(asked, workDir));

    expect(await collect(session.materializeMany([one], WORK))).toEqual([{ file: one, path: cameraLocalPath(WORK, one) }]);
    expect(waits).toEqual([1000]);
    expect(lines).toEqual(['ptp: camera Nikon Z 6_2: busy while downloading; trying the 1 file left again in 1 s']);
  });
});

describe('abortableWait', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves after the time given, and leaves no timer behind', async () => {
    vi.useFakeTimers();
    let done = false;
    const waiting = abortableWait(1000).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolves at once when the signal aborts, and clears its timer', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const waiting = abortableWait(30_000, controller.signal);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    await waiting;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolves at once for a signal that has already aborted, without a timer', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    controller.abort();
    await abortableWait(30_000, controller.signal);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('CameraSession path safety on Windows: the names a camera sends are judged by the platform the copy lands on', () => {
  const sessionOf = (transport: FakeTransport, platform: Platform): CameraSession => new CameraSession({ volumeId: CAMERA.id, port: USB, transport, platform });

  /** A name each Windows rule refuses: a stream (`:`), a device (with and without an extension), a trailing dot or space, a forbidden character, a padded step. */
  const WINDOWS_ONLY = ['a:b.jpg', 'C:foo', 'NUL', 'nul.txt', 'CON.jpg', 'Com1', 'LPT9.dat', 'x.', 'x ', 'a<b.jpg', 'a>b.jpg', 'a"b.jpg', 'a|b.jpg', 'a?b.jpg', 'a*b.jpg', '.. ', ' ..', ' . '];

  it.each(['win32', 'linux', 'darwin'] as const)('judges a camera file name by the %s rules at list time and at download time', async (platform) => {
    const transport = new FakeTransport();
    const windows = platform === 'win32';
    transport.listing = () => [...WINDOWS_ONLY.map((n) => file(DCIM, n)), file(DCIM, 'DSC_0001.JPG')];

    // On Linux and macOS a colon, a device's name and a trailing dot are ordinary names, as they always were.
    const listed = await collect(sessionOf(transport, platform).list());
    expect(listed.map((f) => f.readError)).toEqual([...WINDOWS_ONLY.map(() => (windows ? 'unsafe path' : undefined)), undefined]);

    const asked = WINDOWS_ONLY.map((n) => file(DCIM, n));
    const results = await collect(sessionOf(transport, platform).materializeMany(asked, WORK));
    expect(results.filter((r) => 'error' in r && r.error === 'unsafe path')).toHaveLength(windows ? asked.length : 0);
    expect(transport.fetched.flat().toSorted()).toEqual(windows ? [] : WINDOWS_ONLY.toSorted());
  });

  it.each(['win32', 'linux', 'darwin'] as const)('judges a camera folder by the %s rules too: a stream or a device name in a folder is as bad as in a file', async (platform) => {
    const transport = new FakeTransport();
    transport.listing = () => [file('/store_00010001/DCIM/NUL', 'A.JPG'), file('/store_00010001/DCIM/a:b', 'B.JPG'), file('/store_00010001/DCIM/100NIKON', 'C.JPG')];

    const listed = await collect(sessionOf(transport, platform).list());
    expect(listed.map((f) => f.readError)).toEqual(platform === 'win32' ? ['unsafe path', 'unsafe path', undefined] : [undefined, undefined, undefined]);
  });

  it('keeps the existing checks on every platform, and defaults to the platform it runs on', async () => {
    const transport = new FakeTransport();
    transport.listing = () => [file(DCIM, '..'), file(DCIM, 'A\\B.JPG'), file(DCIM, 'BEL\u0007.JPG')];
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      expect((await collect(sessionOf(transport, platform).list())).map((f) => f.readError)).toEqual(['unsafe path', 'unsafe path', 'unsafe path']);
    }
    transport.listing = () => [file(DCIM, 'a:b.jpg')];
    const byDefault = new CameraSession({ volumeId: CAMERA.id, port: USB, transport });
    expect((await collect(byDefault.list())).map((f) => f.readError)).toEqual([currentPlatform() === 'win32' ? 'unsafe path' : undefined]);
  });

  it('exports the segment rule with the platform as a parameter', () => {
    expect(unsafeSegment('a:b.jpg', 'win32')).toBe(true);
    expect(unsafeSegment('a:b.jpg', 'linux')).toBe(false);
    expect(unsafeSegment('CON', 'win32')).toBe(true);
    expect(unsafeSegment('CON', 'darwin')).toBe(false);
    expect(unsafePath({ folder: '/store_1/a:b', name: 'x.jpg' }, 'win32')).toBe(true);
    expect(unsafePath({ folder: '/store_1/a:b', name: 'x.jpg' }, 'linux')).toBe(false);
  });

  // `windowsCannotHold` (what a camera's name is refused for on Windows) and `sanitizeSegment` (what the layout rewrites a name to) are two
  // statements of one rule. Over every short name made of the characters that matter, a name the refusal holds is one the rewrite leaves alone
  // (but for the leading blanks and the length cap, which only the rewrite touches), and a name the refusal cannot hold is one the rewrite changes.
  it('windowsCannotHold and sanitizeSegment agree on every short name made of the characters that matter', () => {
    const alphabet = ['a', '1', ' ', '.', ':', '/', '\\', '*', '"', String.fromCodePoint(7), 'C', 'O', 'N', 'U', 'L', 'M', '¹'];
    const names = new Set<string>(['', 'CON', 'con.jpg', 'NUL', 'COM1', 'COM¹', 'LPT9.x', 'AUX.', 'x.', 'x ']);
    for (const a of alphabet) {
      names.add(a);
      for (const b of alphabet) {
        names.add(a + b);
        for (const c of alphabet) names.add(a + b + c);
      }
    }
    const disagree: string[] = [];
    for (const name of names) {
      const holds = !windowsCannotHold(name);
      const unchanged = sanitizeSegment(name) === name;
      // A leading blank is held by the refusal and trimmed by the rewrite: not the rule these two share.
      if (holds !== unchanged && !name.startsWith(' ')) disagree.push(JSON.stringify(name));
    }
    expect(disagree).toEqual([]);
  });
});

describe('what a transport’s errors mean to the core (pinned for the PTP/IP transport)', () => {
  const NETWORK_ID = 'ptp-net:192.168.1.5';
  const asError = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)));
  const netFailing = (failure: Error): FakeTransport => {
    const transport = new FakeTransport();
    transport.ports = [NET];
    transport.identities.set(NET.key, () => {
      throw failure;
    });
    return transport;
  };

  it('reads a plain Error on a network port as an unreachable camera, as an UnreachableError is', async () => {
    for (const failure of [new Error('connect ECONNREFUSED 192.168.1.5:15740'), new UnreachableError('timed out')]) {
      const { source } = sourceOf(netFailing(failure));
      await source.poll();
      const rejected = await source.open({ ...CAMERA, id: NETWORK_ID, port: NET.key }).then(
        () => new Error('opened'),
        (e: unknown) => asError(e),
      );
      expect(rejected.message).toBe(CAMERA_UNREACHABLE_MESSAGE);
      expect(rejected.cause).toBe(failure);
      // ...and the poll lists it as unreachable, not as busy.
      expect((await source.poll())[0]?.unreachable).toBe(true);
    }
  });

  it('reads a BusyError on a network port as busy, never as unreachable', async () => {
    const { source } = sourceOf(netFailing(new BusyError()));
    const [listed] = await source.poll();
    expect(listed?.busy).toBe(true);
    expect(listed?.unreachable).toBeUndefined();
    await expect(source.open({ ...CAMERA, id: NETWORK_ID, port: NET.key })).rejects.toBeInstanceOf(BusyError);
  });

  it('reads a plain Error, and an UnreachableError, on a cable as a failure to open with the transport’s message, never as unreachable', async () => {
    for (const failure of [new Error('No camera found'), new UnreachableError('No camera found')]) {
      const transport = new FakeTransport();
      transport.identities.set(USB.key, () => {
        throw failure;
      });
      const rejected = await sourceOf(transport).source.open(CAMERA).then(
        () => new Error('opened'),
        (e: unknown) => asError(e),
      );
      expect(rejected.message).toBe('Cannot open the camera: No camera found');
    }
  });

  it('words a listing failure with the transport’s message, and a busy listing as busy, on a network port as on a cable', async () => {
    const transport = new FakeTransport();
    const session = new CameraSession({ volumeId: NETWORK_ID, port: NET, transport });
    transport.listing = () => {
      throw new Error('connection reset');
    };
    await expect(collect(session.list())).rejects.toThrow('Cannot list the camera: connection reset');
    transport.listing = () => {
      throw new BusyError();
    };
    await expect(collect(session.list())).rejects.toBeInstanceOf(BusyError);
  });
});

describe('CameraSession.materializeMany matches results to the files it was given by object identity', () => {
  it('tells a file whose transport answered with a copy that the camera did not hand it over', async () => {
    const transport = new FakeTransport();
    const one = file(DCIM, '1.JPG');
    transport.fetching = (files, workDir) => files.map((f) => ({ file: { ...f }, path: cameraLocalPath(workDir, f) }));

    expect(await collect(new CameraSession({ volumeId: CAMERA.id, port: USB, transport }).materializeMany([one], WORK))).toEqual([
      { file: one, error: 'The camera did not hand over this file' },
    ]);
  });
});

describe('a camera with no usable serial number', () => {
  it.each([
    ['empty', ''],
    ['blank', '   '],
    ['missing', undefined],
  ])('gives a camera whose serial is %s the model-and-port id, never ptp-', async (_name, serial) => {
    const transport = new FakeTransport();
    transport.identities.set(USB.key, () => ({ serial }));
    const [device] = await sourceOf(transport).source.poll();

    expect(device?.id).toBe(`ptp-Nikon Z 6_2-${USB.key}`);
  });

  it('trims a serial it keeps', async () => {
    const transport = new FakeTransport();
    transport.identities.set(USB.key, () => ({ serial: ' 6012345 ' }));
    const [device] = await sourceOf(transport).source.poll();

    expect(device?.id).toBe('ptp-6012345');
  });
});

describe('two camera files that would be one file on disk: refused by the core, whatever transport staged them', () => {
  const sessionOf = (transport: FakeTransport, platform: Platform, stagingSuffix: string | null = '.part'): CameraSession =>
    new CameraSession({ volumeId: CAMERA.id, port: USB, transport, platform, stagingSuffix: stagingSuffix ?? undefined });
  const errors = async (session: CameraSession): Promise<Array<string | undefined>> => (await collect(session.list())).map((f) => f.readError);
  const FOLDED = ['win32', 'darwin'] as const;

  it.each(['win32', 'darwin', 'linux'] as const)('on %s a name that differs only by case is a second file where the file system folds case, and a copy of its own where it does not', async (platform) => {
    const transport = new FakeTransport();
    transport.listing = () => [file(DCIM, 'A.JPG'), file(DCIM, 'a.jpg'), file(DCIM, 'B.JPG')];
    const folds = FOLDED.includes(platform as 'win32' | 'darwin');

    expect(await errors(sessionOf(transport, platform))).toEqual([undefined, folds ? 'duplicate name' : undefined, undefined]);
  });

  it.each(['win32', 'darwin', 'linux'] as const)('on %s the same name twice in one folder is refused the second time, and the first listed wins', async (platform) => {
    const transport = new FakeTransport();
    const first = file(DCIM, 'A.JPG', 1);
    const second = file(DCIM, 'A.JPG', 2);
    transport.listing = () => [first, second];
    const listed = await collect(sessionOf(transport, platform).list());

    expect(listed.map((f) => [f.size, f.readError])).toEqual([
      [1, undefined],
      [2, 'duplicate name'],
    ]);
  });

  it.each(['win32', 'darwin', 'linux'] as const)('on %s the same name in another folder or another store is another file', async (platform) => {
    const transport = new FakeTransport();
    transport.listing = () => [file(DCIM, 'A.JPG'), file('/store_00010001/DCIM/101NIKON', 'A.JPG'), file('/store_00020001/DCIM/100NIKON', 'A.JPG')];
    expect(await errors(sessionOf(transport, platform))).toEqual([undefined, undefined, undefined]);
  });

  it.each(FOLDED)('on %s a folder that differs only by case is the same folder', async (platform) => {
    const transport = new FakeTransport();
    transport.listing = () => [file('/store_00010001/DCIM', 'A.JPG'), file('/store_00010001/dcim', 'a.jpg'), file('/store_00010001/dcim', 'b.jpg')];
    expect(await errors(sessionOf(transport, platform))).toEqual([undefined, 'duplicate name', undefined]);
  });

  it.each(['win32', 'darwin', 'linux'] as const)('on %s a file named like a staging copy (.part) is reserved, since a copy of its neighbour would be written over it', async (platform) => {
    const transport = new FakeTransport();
    transport.listing = () => [file(DCIM, 'A.JPG'), file(DCIM, 'A.JPG.part'), file(DCIM, 'B.JPG')];
    expect(await errors(sessionOf(transport, platform))).toEqual([undefined, 'reserved name', undefined]);
  });

  it.each(FOLDED)('on %s the staging suffix is matched in any case, as the file system does', async (platform) => {
    const transport = new FakeTransport();
    transport.listing = () => [file(DCIM, 'A.JPG.PART'), file(DCIM, 'b.Part')];
    expect(await errors(sessionOf(transport, platform))).toEqual(['reserved name', 'reserved name']);
  });

  it('on linux a suffix in another case is an ordinary name', async () => {
    const transport = new FakeTransport();
    transport.listing = () => [file(DCIM, 'A.JPG.PART')];
    expect(await errors(sessionOf(transport, 'linux'))).toEqual([undefined]);
  });

  it.each(['win32', 'darwin', 'linux'] as const)('on %s a transport that stages nothing (gphoto2) is judged as before: nothing is marked', async (platform) => {
    const transport = new FakeTransport();
    transport.listing = () => [file(DCIM, 'A.JPG'), file(DCIM, 'a.jpg'), file(DCIM, 'A.JPG'), file(DCIM, 'X.part')];
    expect(await errors(sessionOf(transport, platform, null))).toEqual([undefined, undefined, undefined, undefined]);
  });

  it('keeps unsafe path for a name that is unsafe, and an unsafe name takes no place that another could be refused for', async () => {
    const transport = new FakeTransport();
    transport.listing = () => [file(DCIM, 'a:b.jpg'), file(DCIM, 'A:B.jpg'), file(DCIM, 'NUL'), file(DCIM, 'nul')];
    expect(await errors(sessionOf(transport, 'win32'))).toEqual(['unsafe path', 'unsafe path', 'unsafe path', 'unsafe path']);
  });

  it('never hands the transport a file that was marked, even one handed back by its relpath or as a copy of what was listed', async () => {
    const transport = new FakeTransport();
    transport.listing = () => [file(DCIM, 'A.JPG'), file(DCIM, 'a.jpg')];
    const session = sessionOf(transport, 'win32');
    const [one, two] = await collect(session.list());
    const persisted: SourceFile = { relpath: (two as CameraFile).relpath, size: 1000, mtime: 0 };

    const results = await collect(session.materializeMany([one as CameraFile, two as CameraFile, persisted], WORK));
    expect(results.map((r) => ('error' in r ? r.error : 'copied')).toSorted()).toEqual(['copied', 'duplicate name', 'duplicate name']);
    expect(transport.fetched).toEqual([['A.JPG']]);
    await expect(session.materialize(two as CameraFile, WORK)).rejects.toThrow('duplicate name');
  });

  it('refuses a second file of one call that lands where the first does, even when the listing did not mark it', async () => {
    const transport = new FakeTransport();
    const session = sessionOf(transport, 'win32');
    const a = file(DCIM, 'A.JPG');
    const b = file(DCIM, 'a.jpg');

    const results = await collect(session.materializeMany([a, b], WORK));
    expect(results.map((r) => ('error' in r ? r.error : 'copied')).toSorted()).toEqual(['copied', 'duplicate name']);
    expect(transport.fetched).toEqual([['A.JPG']]);
  });
});

describe('the twin key folds names as far as a file system might', () => {
  const sessionOf = (transport: FakeTransport, platform: Platform): CameraSession =>
    new CameraSession({ volumeId: CAMERA.id, port: USB, transport, platform, stagingSuffix: '.part' });
  const errorsOf = async (names: string[], platform: Platform): Promise<Array<string | undefined>> => {
    const transport = new FakeTransport();
    transport.listing = () => names.map((n) => file(DCIM, n));
    return (await collect(sessionOf(transport, platform).list())).map((f) => f.readError);
  };

  // Pairs of names one file system may hold as one: composed and decomposed accents (APFS and HFS+ normalise), case mappings that a plain
  // lower-casing misses (final and medial sigma, long s, dotless i), expansions (sharp s is SS), and plain ASCII.
  const TWINS: Array<[string, string]> = [
    ['é.jpg', 'é.jpg'],
    ['ς.jpg', 'σ.jpg'],
    ['ſ.jpg', 's.jpg'],
    ['ı.jpg', 'I.jpg'],
    ['straße.jpg', 'STRASSE.jpg'],
    ['STRAẞE.jpg', 'strasse.jpg'],
    ['STRAẞE.jpg', 'straße.jpg'],
    ['IMG_1.JPG', 'img_1.jpg'],
    ['Å.jpg', 'Å.jpg'],
  ];

  it.each(TWINS)('treats %j and %j as one file on win32 and darwin, so the second is refused', async (a, b) => {
    for (const platform of ['win32', 'darwin'] as const) {
      expect(await errorsOf([a, b], platform)).toEqual([undefined, 'duplicate name']); // NOSONAR S9382: each platform is its own listing
    }
  });

  it.each(TWINS)('keeps %j and %j as two files on linux, where names are exact', async (a, b) => {
    expect(await errorsOf([a, b], 'linux')).toEqual([undefined, undefined]);
  });

  it('keeps names that no file system holds as one apart', async () => {
    expect(await errorsOf(['a.jpg', 'b.jpg', 'é.jpg', 'e.jpg'], 'darwin')).toEqual([undefined, undefined, undefined, undefined]);
  });

  it('matches the staging suffix after the same fold', async () => {
    expect(await errorsOf(['A.JPG.PART', 'b.jpg.Part'], 'win32')).toEqual(['reserved name', 'reserved name']);
  });
});

describe('a hand-back by relpath resolves to the file that was accepted', () => {
  it('resolves two files of one relpath to the first listed, never to the refused twin, and refuses a hand-back with no accepted file', async () => {
    const transport = new FakeTransport();
    const first = file(DCIM, 'A.JPG', 1);
    const twin = { ...file(DCIM, 'A.JPG', 2), handle: 'twin' };
    transport.listing = () => [first, twin];
    const session = new CameraSession({ volumeId: CAMERA.id, port: USB, transport, platform: 'linux', stagingSuffix: '.part' });
    const listed = await collect(session.list());
    const persisted: SourceFile = { relpath: first.relpath, size: 1, mtime: 0 };

    const results = await collect(session.materializeMany([persisted], WORK));
    expect(results).toEqual([{ file: persisted, path: cameraLocalPath(WORK, listed[0] as CameraFile) }]);
    expect(transport.fetched).toEqual([['A.JPG']]);
    expect(listed.map((f) => f.readError)).toEqual([undefined, 'duplicate name']);

    // Both refused (the name is reserved): the hand-back is refused clearly.
    transport.listing = () => [file(DCIM, 'X.part', 1), file(DCIM, 'X.part', 2)];
    await collect(session.list());
    const stray: SourceFile = { relpath: 'DCIM/100NIKON/X.part', size: 1, mtime: 0 };
    expect(await collect(session.materializeMany([stray], WORK))).toEqual([{ file: stray, error: 'reserved name' }]);
  });
});

describe('a cancel reaches a listing', () => {
  it('hands the job’s signal to the transport’s list, and nothing when there is none', async () => {
    const transport = new FakeTransport();
    const session = new CameraSession({ volumeId: CAMERA.id, port: USB, transport });
    const controller = new AbortController();

    await collect(session.list(controller.signal));
    await collect(session.list());
    expect(transport.signals).toEqual([controller.signal, undefined]);
  });

  it('lists nothing, and keeps nothing as the listing, when the transport ends it for the cancel', async () => {
    const transport = new FakeTransport();
    const session = new CameraSession({ volumeId: CAMERA.id, port: USB, transport });
    transport.listing = () => {
      throw new Error('Cancelled');
    };
    await expect(collect(session.list(new AbortController().signal))).rejects.toThrow('Cannot list the camera: Cancelled');
    transport.listing = () => [file(DCIM, 'A.JPG')];
    expect((await collect(session.list())).map((f) => f.name)).toEqual(['A.JPG']);
  });
});
