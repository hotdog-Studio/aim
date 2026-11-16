import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Materialized } from '@aim/core/plugins';
import { ManualTimers } from '../../../test/helpers/manual-timers.ts';
import { CODE, T, dataPhase, response, startResponder, u32 } from '../../../test/fixtures/ptpip-responder.ts';
import type { Obj, Responder, ResponderOptions } from '../../../test/fixtures/ptpip-responder.ts';
import { UnreachableError, cameraLocalPath } from '../camera/transport.ts';
import type { CameraFile, CameraListing, CameraPort } from '../camera/transport.ts';
import { OP } from './packets.ts';
import { netConnect } from './session.ts';
import type { Connect } from './session.ts';
import { MAX_FOLDER_DEPTH, PtpIpTransport, fileStore, memoryGuids } from './transport.ts';
import type { LocalCopy, LocalStore } from './transport.ts';

/**
 * Task 202 fix round 1, the transport's part: the listing asks for objects as PTP's parameter table says and never comes back short without
 * saying so, and a cancel takes effect at every stage of a fetch, committing nothing once it was signalled.
 */

const STORE = 0x10001;
let responder: Responder;
let timers: ManualTimers;
let work: string;

beforeEach(async () => {
  timers = new ManualTimers();
  work = await mkdtemp(path.join(tmpdir(), 'aim-ptpip-r1-'));
});

afterEach(async () => {
  await responder?.close();
  await rm(work, { recursive: true, force: true });
});

const start = async (options: ResponderOptions = {}): Promise<void> => {
  responder = await startResponder(options);
};
const transportOf = (extra: Partial<ConstructorParameters<typeof PtpIpTransport>[0]> = {}): PtpIpTransport =>
  new PtpIpTransport({ cameras: [responder.address], timers, guids: memoryGuids(), ...extra });
const portOf = async (transport: PtpIpTransport): Promise<CameraPort> => (await transport.detect())[0] as CameraPort;
const folder = (handle: number, name: string, parent = 0, extra: Partial<Obj> = {}): Obj => ({ handle, storage: STORE, parent, name, folder: true, ...extra });
const jpg = (handle: number, name: string, content: string, parent = 0): Obj => ({ handle, storage: STORE, parent, name, content: Buffer.from(content) });
const listOf = async (transport: PtpIpTransport): Promise<CameraListing> => (await transport.list(await portOf(transport))) as CameraListing;
const handlesOf = (tx: number, handles: number[]): Buffer[] => [...dataPhase(tx, Buffer.concat([u32(handles.length), ...handles.map((h) => u32(h))])), response(CODE.OK, tx)];
const handleCalls = (): number[][] => responder.seen.filter((s) => s.op === OP.GetObjectHandles).map((s) => s.params as number[]);

async function collect(items: AsyncIterable<Materialized>): Promise<Materialized[]> {
  const out: Materialized[] = [];
  for await (const item of items) out.push(item);
  return out;
}

/** A card the way a camera that answers 0 with the root only shows it: three levels, files at several depths and at the top. */
const CARD: Obj[] = [
  folder(1, 'DCIM'),
  folder(2, '100CANON', 1),
  jpg(3, 'IMG_0001.JPG', 'a', 2),
  jpg(4, 'IMG_0002.JPG', 'b', 2),
  folder(5, '101CANON', 1),
  jpg(6, 'IMG_0003.JPG', 'c', 5),
  jpg(7, 'TOP.MP4', 'd'),
];
const CARD_PATHS = ['DCIM/100CANON/IMG_0001.JPG', 'DCIM/100CANON/IMG_0002.JPG', 'DCIM/101CANON/IMG_0003.JPG', 'TOP.MP4'];

describe('GetObjectHandles asks as the PTP parameter table says (a camera must not list short without saying so)', () => {
  it('asks for every object of a store: StorageID of the store, ObjectFormatCode 0, association 0, never the all-ones root-only form', async () => {
    await start({ objects: CARD });
    await listOf(transportOf());
    expect(handleCalls()).toEqual([[STORE, 0, 0]]);
  });

  it('lists a whole card from a camera that answers 0 as specified, with one question per store and no walk', async () => {
    await start({ objects: CARD });
    const { files, folders } = await listOf(transportOf());

    expect(files.map((f) => f.relpath).toSorted()).toEqual(CARD_PATHS);
    expect([...folders].toSorted()).toEqual(['DCIM', 'DCIM/100CANON', 'DCIM/101CANON']);
    expect(handleCalls()).toHaveLength(1);
  });

  it('walks the folders of a camera that answers 0 with the objects at the root only, and lists the same card', async () => {
    await start({ objects: CARD, rootOnlyForZero: true });
    const { files, folders } = await listOf(transportOf());

    expect(files.map((f) => f.relpath).toSorted()).toEqual(CARD_PATHS);
    expect(files.every((f) => f.readError === undefined)).toBe(true);
    expect([...folders].toSorted()).toEqual(['DCIM', 'DCIM/100CANON', 'DCIM/101CANON']);
    // The question for every object, then each folder by its handle (the walk found 100CANON and 101CANON through DCIM).
    expect(handleCalls().map(([, , assoc]) => assoc).toSorted((a, b) => (a as number) - (b as number))).toEqual([0, 1, 2, 5]);
  });

  it('walks a folder the camera reports as not empty and nobody lists children for, and leaves a folder it reports empty', async () => {
    await start({
      objects: [folder(1, 'FULL', 0, { size32: 2 }), jpg(2, 'A.JPG', 'a', 1), jpg(3, 'B.JPG', 'b', 1), folder(4, 'EMPTY'), jpg(5, 'TOP.JPG', 'c'), folder(7, 'OTHER'), jpg(8, 'C.JPG', 'c', 7)],
      // The answer for 0 holds every object but the children of FULL (the first folder of an otherwise complete listing).
      script: (op, tx, params) => {
        if (op !== OP.GetObjectHandles) return undefined;
        const children: Record<number, number[]> = { 0: [1, 4, 5, 7, 8], 1: [2, 3] };
        return handlesOf(tx, children[params[2] as number] ?? []);
      },
    });
    const { files } = await listOf(transportOf());

    expect(files.map((f) => f.relpath).toSorted()).toEqual(['FULL/A.JPG', 'FULL/B.JPG', 'OTHER/C.JPG', 'TOP.JPG']);
    expect(handleCalls().map(([, , assoc]) => assoc)).toEqual([0, 1]);
  });

  it('does not walk when every folder has its children listed, or is plainly empty', async () => {
    await start({ objects: [folder(1, 'DCIM'), jpg(2, 'A.JPG', 'a', 1), folder(3, 'EMPTY')] });
    await listOf(transportOf());
    expect(handleCalls()).toHaveLength(1);
  });

  it('fails the listing, never a short one, when a folder cannot be walked', async () => {
    await start({
      objects: CARD,
      rootOnlyForZero: true,
      script: (op, tx, params) => (op === OP.GetObjectHandles && params[2] === 2 ? [response(CODE.InvalidObjectHandle, tx)] : undefined),
    });
    await expect(listOf(transportOf())).rejects.toThrow('The camera refused GetObjectHandles');
  });

  it('does not take a store that vanishes in the middle of a walk for a store that was never there', async () => {
    await start({
      objects: CARD,
      rootOnlyForZero: true,
      script: (op, tx, params) => (op === OP.GetObjectHandles && params[2] === 1 ? [response(CODE.StoreNotAvailable, tx)] : undefined),
    });
    await expect(listOf(transportOf())).rejects.toThrow('The camera refused GetObjectHandles');
  });

  it('bounds the walk by the folder depth limit', async () => {
    const chain: Obj[] = Array.from({ length: MAX_FOLDER_DEPTH + 2 }, (_, i) => folder(i + 1, `D${i}`, i));
    await start({ objects: [...chain, jpg(1000, 'X.JPG', 'x', chain.length)], rootOnlyForZero: true });
    await expect(listOf(transportOf())).rejects.toThrow(`more than ${MAX_FOLDER_DEPTH} deep`);
  });

  it('walks exactly MAX_FOLDER_DEPTH levels: a chain of 64 folders lists its file and a chain of 65 ends the listing', async () => {
    const chainOf = (levels: number): Obj[] => [...Array.from({ length: levels }, (_, i) => folder(i + 1, `D${i}`, i)), jpg(1000, 'X.JPG', 'x', levels)];
    await start({ objects: chainOf(MAX_FOLDER_DEPTH), rootOnlyForZero: true });
    const { files } = await listOf(transportOf());
    expect(files.map((f) => f.name)).toEqual(['X.JPG']);
    expect(files[0]?.relpath.split('/')).toHaveLength(MAX_FOLDER_DEPTH + 1);
    await responder.close();

    await start({ objects: chainOf(MAX_FOLDER_DEPTH + 1), rootOnlyForZero: true });
    await expect(listOf(transportOf())).rejects.toThrow(`more than ${MAX_FOLDER_DEPTH} deep`);
  });

  it('ends a walk on a camera that answers a folder with its ancestors too: each handle is read once', async () => {
    await start({
      objects: [folder(1, 'A'), folder(2, 'B', 1), jpg(3, 'X.JPG', 'x', 2)],
      rootOnlyForZero: true,
      script: (op, tx, params) => (op === OP.GetObjectHandles && params[2] === 2 ? handlesOf(tx, [1, 2, 3]) : undefined),
    });
    const { files } = await listOf(transportOf());

    expect(files.map((f) => f.relpath)).toEqual(['A/B/X.JPG']);
    expect(handleCalls().map(([, , assoc]) => assoc)).toEqual([0, 1, 2]);
    expect(responder.seen.filter((s) => s.op === OP.GetObjectInfo)).toHaveLength(3);
  });

  it('still lists a file whose ObjectSize came as four bytes, from ObjectInfo’s size', async () => {
    await start({
      objects: [jpg(1, 'A.JPG', 'abc'), jpg(2, 'B.JPG', 'abcdef')],
      script: (op, tx) => (op === OP.GetObjectPropValue ? [...dataPhase(tx, u32(99)), response(CODE.OK, tx)] : undefined),
    });
    const { files } = await listOf(transportOf());
    expect(files.map((f) => [f.name, f.size]).toSorted()).toEqual([
      ['A.JPG', 3],
      ['B.JPG', 6],
    ]);
  });

  it('does not read a numeric PTP response code as a system error: a refusal is a plain error, not an unreachable camera', async () => {
    await start({ script: (op, tx) => (op === OP.GetStorageIDs ? [response(0x2002, tx)] : undefined) });
    const transport = transportOf();
    const failure = await listOf(transport).then(
      () => new Error('listed'),
      (e: unknown) => e as Error,
    );
    expect(failure.message).toContain('refused GetStorageIDs');
    expect(failure).not.toBeInstanceOf(UnreachableError);
    // A camera that is not there still is.
    await responder.close();
    await expect(listOf(transport)).rejects.toBeInstanceOf(UnreachableError);
  });
});

describe('a cancel takes effect at every stage of a fetch, and nothing is committed once it was signalled', () => {
  const CANCELLED = 'Download failed: Cancelled';
  const filesOf = async (transport: PtpIpTransport, names?: string[]): Promise<CameraFile[]> => {
    const { files } = await listOf(transport);
    return names === undefined ? files : files.filter((f) => names.includes(f.name));
  };

  /** A store that writes nothing and records what was committed. */
  class RecordingStore implements LocalStore {
    committed: string[] = [];
    aborted = 0;
    kept: boolean[] = [];
    private readonly onCommit: ((keep: () => boolean) => void) | undefined;
    constructor(onCommit?: (keep: () => boolean) => void) {
      this.onCommit = onCommit;
    }
    begin(target: string): Promise<LocalCopy> {
      return Promise.resolve({
        write: () => Promise.resolve(),
        commit: (_mtime, keep) => {
          this.onCommit?.(keep);
          this.kept.push(keep());
          if (!keep()) return Promise.resolve(false);
          this.committed.push(target);
          return Promise.resolve(true);
        },
        abort: () => {
          this.aborted++;
          return Promise.resolve();
        },
      });
    }
  }

  it('while connecting', async () => {
    await start({ objects: [jpg(1, 'A.JPG', 'abc'), jpg(2, 'B.JPG', 'abc')] });
    const listing = transportOf();
    const files = await filesOf(listing);
    let connecting!: () => void;
    const isConnecting = new Promise<void>((resolve) => {
      connecting = resolve;
    });
    const hanging: Connect = (_host, _port, signal) =>
      new Promise((_resolve, reject) => {
        connecting();
        signal.addEventListener('abort', () => reject(signal.reason as Error));
      });
    const abort = new AbortController();
    const done = collect(transportOf({ connect: hanging }).fetch(await portOf(listing), files, work, abort.signal));
    await isConnecting;
    abort.abort();

    expect(await done).toEqual(files.map((file) => ({ file, error: CANCELLED })));
    // Nothing was waited out: no timer is left, and none was fired.
    expect(timers.pending).toEqual([]);
  });

  it('during the init handshake of a camera that accepts the connection and goes quiet', async () => {
    await start({ objects: [jpg(1, 'A.JPG', 'abc')] });
    const listing = transportOf();
    const files = await filesOf(listing);
    const quiet = net.createServer();
    await new Promise<void>((resolve) => quiet.listen(0, '127.0.0.1', resolve));
    const accepted = new Promise<net.Socket>((resolve) => quiet.once('connection', resolve));
    const abort = new AbortController();
    try {
      const silent = new PtpIpTransport({ cameras: [`127.0.0.1:${(quiet.address() as AddressInfo).port}`], timers, guids: memoryGuids() });
      const done = collect(silent.fetch(await portOf(silent), files, work, abort.signal));
      const socket = await accepted;
      await vi.waitFor(() => expect(socket.bytesRead).toBeGreaterThan(0));
      abort.abort();
      expect(await done).toEqual(files.map((file) => ({ file, error: CANCELLED })));
      socket.destroy();
    } finally {
      await new Promise<void>((resolve) => quiet.close(() => resolve()));
    }
  });

  it('while the session is opening: GetDeviceInfo never answered', async () => {
    await start({ objects: [jpg(1, 'A.JPG', 'abc')] });
    const transport = transportOf();
    const files = await filesOf(transport);
    responder.options.script = (op) => (op === OP.GetDeviceInfo ? [] : undefined);
    const abort = new AbortController();
    const done = collect(transport.fetch(await portOf(transport), files, work, abort.signal));
    await vi.waitFor(() => expect(responder.seen.filter((s) => s.op === OP.GetDeviceInfo)).toHaveLength(2));
    abort.abort();

    expect(await done).toEqual(files.map((file) => ({ file, error: CANCELLED })));
    expect(responder.seen.some((s) => s.op === OP.GetObject)).toBe(false);
  });

  it('between two files: the second is not asked for', async () => {
    await start({ objects: [jpg(1, 'A.JPG', 'abc'), jpg(2, 'B.JPG', 'abc')] });
    const store = new RecordingStore();
    const transport = transportOf({ store });
    const files = await filesOf(transport);
    const abort = new AbortController();
    const results: Materialized[] = [];

    for await (const result of transport.fetch(await portOf(transport), files, work, abort.signal)) {
      results.push(result);
      abort.abort();
    }
    expect(results.map((r) => ('path' in r ? 'copied' : r.error))).toEqual(['copied', CANCELLED]);
    expect(responder.seen.filter((s) => s.op === OP.GetObject)).toHaveLength(1);
  });

  it('right after the GetObject request is written: the Cancel packet goes, and nothing is committed', async () => {
    await start({ objects: [{ handle: 1, storage: STORE, parent: 0, name: 'BIG.MP4', size: 30 * 1024 * 1024 }], chunk: 64 * 1024 });
    const abort = new AbortController();
    const connect: Connect = async (host, port, signal) => {
      const channel = await netConnect(host, port, signal);
      return {
        get available() {
          return channel.available;
        },
        read: (n) => channel.read(n),
        readSome: (max) => channel.readSome(max),
        write: async (bytes) => {
          await channel.write(bytes);
          if (bytes.readUInt32LE(4) === T.OpReq && bytes.readUInt16LE(12) === OP.GetObject) abort.abort();
        },
        close: () => channel.close(),
      };
    };
    const store = new RecordingStore();
    const transport = transportOf({ store, connect });
    const files = await filesOf(transport);

    expect(await collect(transport.fetch(await portOf(transport), files, work, abort.signal))).toEqual(files.map((file) => ({ file, error: CANCELLED })));
    expect(store.committed).toEqual([]);
    expect(store.aborted).toBe(1);
    expect(responder.seen.some((s) => s.type === T.Cancel)).toBe(true);
  });

  it('as the last byte is written: the transfer ends as cancelled and is not committed', async () => {
    await start({ objects: [jpg(1, 'A.JPG', 'abcdef')] });
    const abort = new AbortController();
    const store: LocalStore = {
      begin: () =>
        Promise.resolve({
          write: (chunk) => {
            if (chunk.length > 0) abort.abort();
            return Promise.resolve();
          },
          commit: () => Promise.reject(new Error('committed after a cancel')),
          abort: () => Promise.resolve(),
        }),
    };
    const transport = transportOf({ store });
    const files = await filesOf(transport);

    expect(await collect(transport.fetch(await portOf(transport), files, work, abort.signal))).toEqual(files.map((file) => ({ file, error: CANCELLED })));
  });

  it('at the rename: a store told to commit is told to keep nothing once the abort has come, and the file is cancelled', async () => {
    await start({ objects: [jpg(1, 'A.JPG', 'abc'), jpg(2, 'B.JPG', 'abc')] });
    const abort = new AbortController();
    const store = new RecordingStore(() => abort.abort());
    const transport = transportOf({ store });
    const files = await filesOf(transport);

    const results = await collect(transport.fetch(await portOf(transport), files, work, abort.signal));
    expect(store.kept).toEqual([false]);
    expect(store.committed).toEqual([]);
    expect(results.map((r) => ('path' in r ? 'copied' : r.error))).toEqual([CANCELLED, CANCELLED]);
    expect(responder.seen.filter((s) => s.op === OP.GetObject)).toHaveLength(1);
  });

  it('the real store renames nothing when it is told to keep nothing: no file, no .part', async () => {
    const target = path.join(work, 'store_00010001', 'A.JPG');
    const copy = await fileStore.begin(target);
    await copy.write(Buffer.from('abc'));

    expect(await copy.commit(0, () => false)).toBe(false);
    expect(await readdir(path.join(work, 'store_00010001'))).toEqual([]);
  });

  it('the real store renames when it is told to keep, and says so', async () => {
    const target = path.join(work, 'A.JPG');
    const copy = await fileStore.begin(target);
    await copy.write(Buffer.from('abc'));

    expect(await copy.commit(0, () => true)).toBe(true);
    expect(await readdir(work)).toEqual(['A.JPG']);
  });

  it('opens its session without the job signal, so a cancel after the open still sends the Cancel packet instead of dropping the connection', async () => {
    const abort = new AbortController();
    await start({
      objects: [{ handle: 1, storage: STORE, parent: 0, name: 'BIG.MP4', size: 30 * 1024 * 1024 }],
      chunk: 64 * 1024,
      onChunk: (_h, sent) => (sent >= 1024 * 1024 ? abort.abort() : undefined),
    });
    const transport = transportOf({ store: new RecordingStore() });
    const files = await filesOf(transport);

    expect(await collect(transport.fetch(await portOf(transport), files, work, abort.signal))).toEqual(files.map((file) => ({ file, error: CANCELLED })));
    expect(responder.seen.some((s) => s.type === T.Cancel)).toBe(true);
  });
});

describe('a file the camera lists twice, or by a staging name, is the core’s to refuse; the transport no longer marks it', () => {
  it('lists such names as the camera gives them', async () => {
    await writeFile(path.join(work, 'unused'), 'x');
    await start({ objects: [jpg(1, 'A.JPG', 'x'), jpg(2, 'a.jpg', 'y'), jpg(3, 'B.JPG.part', 'z')] });
    const { files } = await listOf(transportOf());
    expect(files.map((f) => [f.name, f.readError]).toSorted()).toEqual([
      ['A.JPG', undefined],
      ['B.JPG.part', undefined],
      ['a.jpg', undefined],
    ]);
    expect(cameraLocalPath(work, files[0] as CameraFile)).toContain('store_00010001');
  });
});
