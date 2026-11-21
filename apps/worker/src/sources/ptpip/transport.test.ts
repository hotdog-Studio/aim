import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BusyError } from '@aim/core/plugins';
import type { Materialized } from '@aim/core/plugins';
import { ManualTimers } from '../../../test/helpers/manual-timers.ts';
import { CODE, T, dataPhase, packet, patternBytes, ptpDate, response, startResponder, u32, u64 } from '../../../test/fixtures/ptpip-responder.ts';
import type { Obj, Responder, ResponderOptions } from '../../../test/fixtures/ptpip-responder.ts';
import { UnreachableError, cameraLocalPath } from '../camera/transport.ts';
import type { CameraFile, CameraListing, CameraPort } from '../camera/transport.ts';
import { OP } from './packets.ts';
import { LISTING_TIMEOUT_MS, MAX_FOLDER_DEPTH, MAX_RECONNECTS, PtpIpTransport, SIZE_UNKNOWN, memoryGuids, parseAddress, portKeyOf, serialOf } from './transport.ts';
import type { GuidStore, LocalCopy, LocalStore } from './transport.ts';

/**
 * The PTP/IP transport against the test responder over real loopback sockets: a listing, a batch copied to real files, a cancel in the middle
 * of an object, a busy camera, one that is not there, a camera that lies, and (through the real session and transport, with a store that
 * counts instead of writing) an object of 4 GiB and more. Every timeout is driven by the injected clock (R501).
 */

const STORE = 0x10001;
let responder: Responder;
let timers: ManualTimers;
let work: string;

beforeEach(async () => {
  timers = new ManualTimers();
  work = await mkdtemp(path.join(tmpdir(), 'aim-ptpip-'));
});

afterEach(async () => {
  await responder?.close();
  await rm(work, { recursive: true, force: true });
});

const start = async (options: ResponderOptions = {}): Promise<void> => {
  responder = await startResponder(options);
};

const transportOf = (extra: Partial<ConstructorParameters<typeof PtpIpTransport>[0]> = {}): PtpIpTransport =>
  new PtpIpTransport({ cameras: [responder.address], timers, guids: memoryGuids(), tz: 'UTC', ...extra });

const portOf = async (transport: PtpIpTransport): Promise<CameraPort> => {
  const [port] = await transport.detect();
  return port as CameraPort;
};

const folder = (handle: number, name: string, parent = 0): Obj => ({ handle, storage: STORE, parent, name, folder: true });
const jpg = (handle: number, name: string, content: string, parent = 0, extra: Partial<Obj> = {}): Obj => ({ handle, storage: STORE, parent, name, content: Buffer.from(content), ...extra });

const listOf = async (transport: PtpIpTransport): Promise<CameraListing> => (await transport.list(await portOf(transport))) as CameraListing;

async function collect(items: AsyncIterable<Materialized>): Promise<Materialized[]> {
  const out: Materialized[] = [];
  for await (const item of items) out.push(item);
  return out;
}

describe('addresses and ports', () => {
  it.each([
    ['192.168.1.5', '192.168.1.5', 15_740],
    ['192.168.1.5:15741', '192.168.1.5', 15_741],
    ['Cam.Local', 'Cam.Local', 15_740],
    ['cam.local:80', 'cam.local', 80],
    ['[::1]', '::1', 15_740],
    ['[fe80::1]:15742', 'fe80::1', 15_742],
    ['  10.0.0.2 ', '10.0.0.2', 15_740],
  ])('reads %s as host %s and TCP port %d', (address, host, port) => {
    expect(parseAddress(address)).toEqual({ host, port });
  });

  it('keys a camera by host and port, the host in lower case and the default port spelled out', async () => {
    expect(portKeyOf('Cam.Local')).toBe('ptpip:cam.local:15740');
    expect(portKeyOf('[FE80::1]:15742')).toBe('ptpip:[fe80::1]:15742');
    const transport = new PtpIpTransport({ cameras: ['Cam.Local', 'cam.local:15740', '10.0.0.2'] });
    expect(await transport.detect()).toEqual([
      { key: 'ptpip:cam.local:15740', network: true, address: 'cam.local:15740' },
      { key: 'ptpip:10.0.0.2:15740', network: true, address: '10.0.0.2:15740' },
    ]);
  });

  it('makes a serial number safe to use in an id: trimmed, separators and forbidden characters replaced, cut at 64, nothing left is none', () => {
    expect(serialOf(' 6012345 ')).toBe('6012345');
    expect(serialOf('a/b\\c:d')).toBe('a_b_c_d');
    expect(serialOf('x\u0000y\u001fz')).toBe('x_y_z');
    expect(serialOf('9'.repeat(100))).toHaveLength(64);
    expect(serialOf('   ')).toBeUndefined();
    expect(serialOf('')).toBeUndefined();
  });
});

describe('identify', () => {
  it('names the camera as the gphoto2 transport would, and lets the connection go', async () => {
    await start({ manufacturer: 'Sony Corporation', model: 'ZV-E10', serial: ' 1234567 ' });
    const transport = transportOf();

    expect(await transport.identify(await portOf(transport), 10_000)).toEqual({ serial: '1234567', model: 'Sony ZV-E10', label: 'Sony ZV-E10', vendor: 'Sony Corporation' });
    expect(responder.seen.filter((s) => s.op !== undefined).map((s) => s.op)).toEqual([OP.GetDeviceInfo, OP.OpenSession, OP.CloseSession]);
    await vi.waitFor(() => expect(responder.open).toBe(0));
  });

  it('gives a camera with no serial number none', async () => {
    await start({ serial: '' });
    const transport = transportOf();
    expect((await transport.identify(await portOf(transport), 10_000)).serial).toBeUndefined();
  });

  it('reads a camera another initiator holds as busy', async () => {
    await start({ initFail: 2 });
    const transport = transportOf();
    await expect(transport.identify(await portOf(transport), 10_000)).rejects.toBeInstanceOf(BusyError);
  });

  it('reads a camera that is not there as unreachable, with the system’s own words', async () => {
    await start();
    const transport = transportOf();
    const port = await portOf(transport);
    await responder.close();

    await expect(transport.identify(port, 10_000)).rejects.toBeInstanceOf(UnreachableError);
    await expect(transport.identify(port, 10_000)).rejects.toThrow(/ECONNREFUSED/);
  });

  it('gives up on a camera that does not answer at the deadline the core gave, on the injected clock', async () => {
    await start({ script: (op) => (op === OP.GetDeviceInfo ? [] : undefined) });
    const transport = transportOf();
    const outcome = expect(transport.identify(await portOf(transport), 10_000)).rejects.toBeInstanceOf(UnreachableError);
    await timers.whenArmed(10_000);
    timers.fire(10_000);
    await outcome;
    expect(timers.pending).not.toContain(10_000);
  });
});

describe('list', () => {
  it('lists files with their folders from the parent handles, the store dropped from the path and kept in the folder', async () => {
    await start({
      objects: [folder(1, 'DCIM'), folder(2, '100CANON', 1), jpg(3, 'IMG_0001.JPG', 'abc', 2), jpg(4, 'IMG_0002.JPG', 'abcd', 2), folder(5, 'MISC'), jpg(6, 'NOTE.TXT', 'x', 5), jpg(7, 'TOP.MP4', 'xyz')],
    });
    const listing = await listOf(transportOf());

    expect(listing.files.map((f) => ({ relpath: f.relpath, folder: f.folder, name: f.name, size: f.size, handle: f.handle })).toSorted((a, b) => a.relpath.localeCompare(b.relpath))).toEqual([
      { relpath: 'DCIM/100CANON/IMG_0001.JPG', folder: '/store_00010001/DCIM/100CANON', name: 'IMG_0001.JPG', size: 3, handle: '3' },
      { relpath: 'DCIM/100CANON/IMG_0002.JPG', folder: '/store_00010001/DCIM/100CANON', name: 'IMG_0002.JPG', size: 4, handle: '4' },
      { relpath: 'MISC/NOTE.TXT', folder: '/store_00010001/MISC', name: 'NOTE.TXT', size: 1, handle: '6' },
      { relpath: 'TOP.MP4', folder: '/store_00010001', name: 'TOP.MP4', size: 3, handle: '7' },
    ]);
    expect([...listing.folders].toSorted()).toEqual(['DCIM', 'DCIM/100CANON', 'MISC']);
  });

  it('lists each store, keeps the store in the folder so two stores never share a copy, and skips one that is not there', async () => {
    await start({
      storages: [
        { id: 0x10001, label: 'Card 1' },
        { id: 0x20001, label: 'Card 2' },
        { id: 0x30001, label: 'Gone', available: false },
      ],
      objects: [jpg(1, 'A.JPG', 'one'), { ...jpg(2, 'A.JPG', 'two'), storage: 0x20001 }],
    });
    const { files } = await listOf(transportOf());

    expect(files.map((f) => [f.relpath, f.folder]).toSorted()).toEqual([
      ['A.JPG', '/store_00010001'],
      ['A.JPG', '/store_00020001'],
    ]);
    expect(files.every((f) => f.readError === undefined)).toBe(true);
  });

  it('takes a file’s size from ObjectSize when offered, else ObjectInfo’s 32 bits, else all ones as "not known"', async () => {
    await start({ objects: [jpg(1, 'SMALL.JPG', 'abc'), { handle: 2, storage: STORE, parent: 0, name: 'BIG.MP4', size: 2n ** 32n + 7n }] });
    const withProperty = await listOf(transportOf());
    expect(withProperty.files.map((f) => f.size).toSorted((a, b) => a - b)).toEqual([3, 2 ** 32 + 7]);
    await responder.close();

    await start({ objectSizeProperty: false, objects: [jpg(1, 'SMALL.JPG', 'abc'), { handle: 2, storage: STORE, parent: 0, name: 'BIG.MP4', size: 2n ** 32n + 7n }] });
    const without = await listOf(transportOf());
    expect(without.files.map((f) => f.size).toSorted((a, b) => a - b)).toEqual([3, SIZE_UNKNOWN]);
  });

  it('a camera that lists no folders at the top still lists a DCIM that is empty', async () => {
    await start({ objects: [folder(1, 'DCIM')] });
    const listing = await listOf(transportOf());
    expect(listing).toEqual({ files: [], folders: ['DCIM'] });
  });

  it('marks a file whose folder the camera does not list as unreadable instead of losing it', async () => {
    await start({ objects: [jpg(1, 'A.JPG', 'abc', 99)] });
    const { files } = await listOf(transportOf());
    expect(files).toHaveLength(1);
    expect(files[0]?.readError).toMatch(/not in the camera/);
  });

  it('ends the listing with an error for a folder that is its own ancestor, and for folders nested absurdly deep', async () => {
    await start({ objects: [{ ...folder(1, 'A', 2) }, folder(2, 'B', 1), jpg(3, 'X.JPG', 'x', 2)] });
    await expect(listOf(transportOf())).rejects.toThrow('inside itself');
    await responder.close();

    await start({ objects: [{ ...folder(1, 'SELF', 1) }, jpg(2, 'X.JPG', 'x', 1)] });
    await expect(listOf(transportOf())).rejects.toThrow('inside itself');
    await responder.close();

    const chain: Obj[] = Array.from({ length: MAX_FOLDER_DEPTH + 1 }, (_, i) => folder(i + 1, `D${i}`, i));
    await start({ objects: [...chain, jpg(1000, 'X.JPG', 'x', chain.length)] });
    await expect(listOf(transportOf())).rejects.toThrow(`more than ${MAX_FOLDER_DEPTH} deep`);
  });

  it('lists folders exactly as deep as the cap allows', async () => {
    const chain: Obj[] = Array.from({ length: MAX_FOLDER_DEPTH }, (_, i) => folder(i + 1, `D${i}`, i));
    await start({ objects: [...chain, jpg(1000, 'X.JPG', 'x', chain.length)] });
    const { files } = await listOf(transportOf());
    expect(files[0]?.relpath.split('/')).toHaveLength(MAX_FOLDER_DEPTH + 1);
  });

  it('refuses a handle list longer than a store may hold, before reading it all', async () => {
    await start({ script: (op, tx) => (op === OP.GetObjectHandles ? [...dataPhase(tx, Buffer.concat([u32(100_001), Buffer.alloc(4)])), response(CODE.OK, tx)] : undefined) });
    await expect(listOf(transportOf())).rejects.toThrow(/more than 100000 objects in one answer/);
  });

  it('reads a camera another initiator holds as busy at the handshake and when a store answers busy', async () => {
    await start({ initFail: 2 });
    await expect(listOf(transportOf())).rejects.toBeInstanceOf(BusyError);
    await responder.close();

    await start({ script: (op, tx) => (op === OP.GetStorageIDs ? [response(CODE.DeviceBusy, tx)] : undefined) });
    await expect(listOf(transportOf())).rejects.toBeInstanceOf(BusyError);
  });

  it('names a refusal and a camera that is not there, as plain errors the core can word', async () => {
    await start({ script: (op, tx) => (op === OP.GetStorageIDs ? [response(0x2002, tx)] : undefined) });
    await expect(listOf(transportOf())).rejects.toThrow('The camera refused GetStorageIDs (response 0x2002)');
  });

  it('gives up on a listing that never ends, on the injected clock', async () => {
    await start({ script: (op) => (op === OP.GetStorageIDs ? [] : undefined) });
    const transport = transportOf();
    const outcome = expect(listOf(transport)).rejects.toThrow(/did not answer in time/);
    await timers.whenArmed(LISTING_TIMEOUT_MS);
    timers.fire(LISTING_TIMEOUT_MS);
    await outcome;
  });
});

describe('dates (design 8.4): a card’s history must match across transports and machines', () => {
  const expected = Date.UTC(2026, 0, 2, 3, 4, 5);

  it.each(['UTC', 'America/New_York', 'Asia/Tokyo'])('reads a camera’s wall-clock date as if UTC, the same under TZ=%s, whatever the suffix', async (tz) => {
    vi.stubEnv('TZ', tz);
    try {
      // The zone really changed on this machine: the same wall clock is a different instant in it.
      expect(new Date(2026, 0, 2, 3, 4, 5).getTime() === expected).toBe(tz === 'UTC');
      await start({
        objects: [
          jpg(1, 'PLAIN.JPG', 'x', 0, { modificationDate: '20260102T030405' }),
          jpg(2, 'ZULU.JPG', 'x', 0, { modificationDate: '20260102T030405Z' }),
          jpg(3, 'EAST.JPG', 'x', 0, { modificationDate: '20260102T030405+0900' }),
          jpg(4, 'WEST.JPG', 'x', 0, { modificationDate: '20260102T030405-0500' }),
          jpg(5, 'FRACTION.JPG', 'x', 0, { modificationDate: '20260102T030405.7' }),
          jpg(6, 'CAPTURE.JPG', 'x', 0, { captureDate: '20260102T030405' }),
          jpg(7, 'BOTH.JPG', 'x', 0, { captureDate: '20250101T000000', modificationDate: '20260102T030405' }),
        ],
      });
      const { files } = await listOf(transportOf());
      expect(files.map((f) => f.mtime)).toEqual(files.map(() => expected));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('falls back to the capture date when the modification date is not a date, and gives a file no time when neither is', async () => {
    await start({
      objects: [
        jpg(1, 'FALLBACK.JPG', 'x', 0, { modificationDate: 'garbage', captureDate: '20260102T030405' }),
        jpg(2, 'NONE.JPG', 'x', 0, { modificationDate: '20261340T250000', captureDate: '' }),
        jpg(3, 'UNSET.JPG', 'x', 0, { modificationDate: ptpDate(1970, 1, 1, 0, 0, 0), captureDate: ptpDate(1900, 1, 1, 0, 0, 0) }),
      ],
    });
    const { files } = await listOf(transportOf());
    expect(files.map((f) => [f.name, f.mtime]).toSorted()).toEqual([
      ['FALLBACK.JPG', expected],
      ['NONE.JPG', 0],
      ['UNSET.JPG', 0],
    ]);
  });
});

describe('fetch: files into the work folder', () => {
  const content = (n: number): string => `file-${n}-`.repeat(500 + n);

  async function copied(transport: PtpIpTransport, only?: string[]): Promise<{ files: CameraFile[]; results: Materialized[] }> {
    const { files: listed } = await listOf(transport);
    const files = only === undefined ? listed : listed.filter((f) => only.includes(f.name));
    return { files, results: await collect(transport.fetch(await portOf(transport), files, work)) };
  }

  it('copies a batch to <work>/<folder>/<name>, whole, with the camera’s time, each result carrying the caller’s own object', async () => {
    await start({
      objects: [folder(1, 'DCIM'), jpg(2, 'A.JPG', content(1), 1, { modificationDate: '20260102T030405' }), jpg(3, 'B.JPG', content(2), 1), jpg(4, 'C.JPG', content(3), 1)],
      chunk: 1000,
    });
    const { files, results } = await copied(transportOf());

    expect(results).toHaveLength(3);
    for (const [i, result] of results.entries()) {
      expect(result.file).toBe(files[i]);
      expect('path' in result && result.path).toBe(cameraLocalPath(work, files[i] as CameraFile));
      expect(await readFile((result as { path: string }).path, 'utf8')).toBe(content(i + 1));
    }
    // Nothing is left half written.
    expect((await readdir(path.join(work, 'store_00010001', 'DCIM'))).toSorted()).toEqual(['A.JPG', 'B.JPG', 'C.JPG']);
    const first = await stat(cameraLocalPath(work, files[0] as CameraFile));
    expect(Math.abs(first.mtimeMs - Date.UTC(2026, 0, 2, 3, 4, 5))).toBeLessThan(5);
    // One session for the listing and one for the whole batch (not one per file), each closed after its call.
    expect(responder.seen.filter((s) => s.op === OP.OpenSession)).toHaveLength(2);
    expect(responder.seen.filter((s) => s.op === OP.CloseSession)).toHaveLength(2);
    expect(responder.seen.at(-1)?.op).toBe(OP.CloseSession);
  });

  it('I1: a copy shows the camera’s wall clock in the worker’s zone, not that wall clock shifted by the zone’s offset', async () => {
    await start({ objects: [folder(1, 'DCIM'), jpg(2, 'A.JPG', content(1), 1, { modificationDate: '20260315T050000' })] });
    const transport = transportOf({ tz: 'America/Los_Angeles' });
    const { files, results } = await copied(transport);
    // 05:00 on 15 March in Los Angeles (PDT, UTC-7) is 12:00 UTC; the listing's own time stays 05:00 read as UTC.
    expect(files[0]?.mtime).toBe(Date.UTC(2026, 2, 15, 5, 0, 0));
    expect((await stat((results[0] as { path: string }).path)).mtimeMs).toBe(Date.UTC(2026, 2, 15, 12, 0, 0));
  });

  it('copies an empty file and a file whose size the camera did not list (all ones), taking the bytes received', async () => {
    await start({ objects: [jpg(1, 'EMPTY.TXT', ''), jpg(2, 'UNKNOWN.JPG', content(5), 0, { size32: SIZE_UNKNOWN })], objectSizeProperty: false });
    const { files, results } = await copied(transportOf());

    expect(files.find((f) => f.name === 'UNKNOWN.JPG')?.size).toBe(SIZE_UNKNOWN);
    expect(results.every((r) => 'path' in r)).toBe(true);
    expect(await readFile(cameraLocalPath(work, files.find((f) => f.name === 'UNKNOWN.JPG') as CameraFile), 'utf8')).toBe(content(5));
    expect((await stat(cameraLocalPath(work, files.find((f) => f.name === 'EMPTY.TXT') as CameraFile))).size).toBe(0);
  });

  it('fails one file and goes on with the next: no file for the one that failed, no .part', async () => {
    await start({ objects: [jpg(1, 'A.JPG', content(1)), jpg(2, 'B.JPG', content(2)), jpg(3, 'C.JPG', content(3))] });
    const transport = transportOf();
    const { files } = await listOf(transport);
    const [a, b, c] = files as [CameraFile, CameraFile, CameraFile];
    // The camera loses B between the listing and the copy.
    const ghost: CameraFile = { ...b, handle: '999' };

    const results = await collect(transport.fetch(await portOf(transport), [a, ghost, c], work));
    expect(results.map((r) => ('path' in r ? 'ok' : r.error))).toEqual(['ok', expect.stringContaining('Download failed: The camera refused GetObject'), 'ok']);
    expect(results[1]?.file).toBe(ghost);
    expect((await readdir(path.join(work, 'store_00010001'))).toSorted()).toEqual(['A.JPG', 'C.JPG']);
  });

  it.each([
    ['a file longer than announced', (tx: number) => [packet(T.StartData, u32(tx), u64(10)), packet(T.EndData, u32(tx), Buffer.alloc(30))]],
    ['a file shorter than announced', (tx: number) => [packet(T.StartData, u32(tx), u64(10)), packet(T.EndData, u32(tx), Buffer.alloc(4)), response(CODE.OK, tx)]],
    ['an end of data that never comes', (tx: number) => [packet(T.StartData, u32(tx), u64(10)), packet(T.Data, u32(tx), Buffer.alloc(10)), response(CODE.OK, tx)]],
    ['a response for another transaction', (tx: number) => [response(CODE.OK, tx + 9)]],
  ])('never renames %s into place: that file’s error, its .part removed, the next file still copied', async (_name, bad) => {
    await start({
      objects: [jpg(1, 'BAD.JPG', 'abc'), jpg(2, 'GOOD.JPG', content(2))],
      script: (op, tx, params) => (op === OP.GetObject && params[0] === 1 ? bad(tx) : undefined),
    });
    const { files, results } = await copied(transportOf());
    const bad1 = results.find((r) => r.file.relpath === 'BAD.JPG');
    const good = results.find((r) => r.file.relpath === 'GOOD.JPG');

    expect(bad1).toMatchObject({ error: expect.stringContaining('Download failed') });
    expect(good).toMatchObject({ path: cameraLocalPath(work, files.find((f) => f.name === 'GOOD.JPG') as CameraFile) });
    expect(await readdir(path.join(work, 'store_00010001'))).toEqual(['GOOD.JPG']);
  });

  it('fails a file whose size the camera listed differently than it sent', async () => {
    await start({ objects: [jpg(1, 'A.JPG', content(1))] });
    const transport = transportOf();
    const { files } = await listOf(transport);
    const lie: CameraFile = { ...(files[0] as CameraFile), size: 7 };

    expect(await collect(transport.fetch(await portOf(transport), [lie], work))).toEqual([{ file: lie, error: expect.stringContaining('listed as 7') }]);
    expect(await readdir(path.join(work, 'store_00010001'))).toEqual([]);
  });

  it('cancels in the middle of an object: Cancelled for it and the files after it, no .part, the files before it kept', async () => {
    const abort = new AbortController();
    await start({
      objects: [jpg(1, 'A.JPG', content(1)), { handle: 2, storage: STORE, parent: 0, name: 'BIG.MP4', size: 30 * 1024 * 1024 }, jpg(3, 'C.JPG', content(3))],
      chunk: 64 * 1024,
      onChunk: (handle, sent) => {
        if (handle === 2 && sent >= 1024 * 1024) abort.abort();
      },
    });
    const transport = transportOf();
    const { files } = await listOf(transport);
    const ordered = ['A.JPG', 'BIG.MP4', 'C.JPG'].map((n) => files.find((f) => f.name === n) as CameraFile);

    const results = await collect(transport.fetch(await portOf(transport), ordered, work, abort.signal));
    expect(results.map((r) => ('path' in r ? 'ok' : r.error))).toEqual(['ok', 'Download failed: Cancelled', 'Download failed: Cancelled']);
    expect(results.map((r) => r.file)).toEqual(ordered);
    expect(await readdir(path.join(work, 'store_00010001'))).toEqual(['A.JPG']);
    expect(responder.seen.some((s) => s.type === T.Cancel)).toBe(true);
  });

  it('copies nothing for a job that was cancelled before it started', async () => {
    await start({ objects: [jpg(1, 'A.JPG', content(1))] });
    const transport = transportOf();
    const { files } = await listOf(transport);
    const abort = new AbortController();
    abort.abort();

    expect(await collect(transport.fetch(await portOf(transport), files, work, abort.signal))).toEqual([{ file: files[0], error: 'Download failed: Cancelled' }]);
    expect(responder.seen.filter((s) => s.op === OP.GetObject)).toHaveLength(0);
  });

  it('reads a busy camera as BusyError and one that is gone as an error the core can word', async () => {
    await start({ objects: [jpg(1, 'A.JPG', content(1))] });
    const transport = transportOf();
    const { files } = await listOf(transport);
    const port = await portOf(transport);

    responder.options.initFail = 2;
    await expect(collect(transport.fetch(port, files, work))).rejects.toBeInstanceOf(BusyError);
    await responder.close();
    await expect(collect(transport.fetch(port, files, work))).rejects.toThrow(/ECONNREFUSED/);
  });

  it('opens a new session when a connection dies in the middle of a file, a few times, then says the camera keeps dropping', async () => {
    const names = Array.from({ length: MAX_RECONNECTS + 3 }, (_, i) => `F${i}.JPG`);
    await start({
      objects: names.map((n, i) => jpg(i + 1, n, content(i))),
      script: (op, tx, _params, { socket }) => {
        if (op !== OP.GetObject) return undefined;
        queueMicrotask(() => socket.destroy());
        return [packet(T.StartData, u32(tx), u64(100)), packet(T.Data, u32(tx), Buffer.alloc(10))];
      },
    });
    const transport = transportOf();
    const { files } = await listOf(transport);
    const seen: Materialized[] = [];

    await expect(
      (async () => {
        for await (const r of transport.fetch(await portOf(transport), files, work)) seen.push(r);
      })(),
    ).rejects.toThrow('keeps dropping');
    expect(seen).toHaveLength(MAX_RECONNECTS + 1);
    expect(seen.every((r) => 'error' in r)).toBe(true);
    expect(await readdir(path.join(work, 'store_00010001'))).toEqual([]);
  });

  it('fails every file with the reason when the work folder cannot be written', async () => {
    await start({ objects: [jpg(1, 'A.JPG', content(1))] });
    const transport = transportOf({
      store: {
        begin: () => {
          throw new Error('ENOSPC: no space left on device');
        },
      },
    });
    const { files, results } = await copied(transport);
    expect(results).toEqual([{ file: files[0], error: 'Download failed: ENOSPC: no space left on device' }]);
  });

  it('refuses a file with no usable handle without asking the camera', async () => {
    await start({ objects: [jpg(1, 'A.JPG', content(1))] });
    const transport = transportOf();
    const { files } = await listOf(transport);
    const odd = [{ ...(files[0] as CameraFile), handle: 'abc' }, { ...(files[0] as CameraFile), handle: '99999999999' }];

    const results = await collect(transport.fetch(await portOf(transport), odd, work));
    expect(results.map((r) => ('error' in r ? r.error : ''))).toEqual(['Download failed: the file has no handle on the camera', 'Download failed: the file has no handle on the camera']);
    expect(responder.seen.some((s) => s.op === OP.GetObject)).toBe(false);
  });

  it('holds nothing between calls: release does nothing and no connection is left open', async () => {
    await start({ objects: [jpg(1, 'A.JPG', content(1))] });
    const transport = transportOf();
    await copied(transport);
    await transport.release();
    await vi.waitFor(() => expect(responder.open).toBe(0));
  });
});

describe('the initiator GUID', () => {
  it('presents the same GUID on every connection, from the first to the last, and keeps it with the camera’s card', async () => {
    await start({ serial: 'SN9', objects: [jpg(1, 'A.JPG', 'abc')] });
    const saved: Array<[string, string, string]> = [];
    const kept = new Map<string, string>();
    const guids: GuidStore = {
      lookup: (key) => kept.get(key),
      save: (volumeId, key, guid) => {
        saved.push([volumeId, key, guid]);
        kept.set(key, guid);
        return true;
      },
    };
    const transport = transportOf({ guids });
    const port = await portOf(transport);
    await transport.identify(port, 10_000);
    const { files } = await listOf(transport);
    await collect(transport.fetch(port, files, work));

    const used = new Set(responder.seen.filter((s) => s.type === T.InitCmdReq).map((s) => s.guid));
    expect(used.size).toBe(1);
    const [guid] = [...used] as string[];
    expect(guid).toMatch(/^[\da-f]{32}$/);
    // Saved under the id the core will give the card, as soon as the camera had said who it is, and offered again at each later connection (the
    // store answers at once when the row already holds it): every offer is the same one.
    expect(saved).toHaveLength(3);
    expect(saved.every((s) => s.join('|') === [`ptp-SN9`, port.key, guid].join('|'))).toBe(true);
  });

  it('presents the remembered GUID after a restart, ignores one that is not 32 hex digits, and tries again to save while the card has no row', async () => {
    await start({ serial: 'SN9' });
    const first = transportOf();
    await first.identify(await portOf(first), 10_000);
    const [remembered] = responder.seen.filter((s) => s.type === T.InitCmdReq).map((s) => s.guid) as string[];

    const restarted = transportOf({ guids: { lookup: () => remembered, save: () => true } });
    await restarted.identify(await portOf(restarted), 10_000);
    const bad = transportOf({ guids: { lookup: () => 'not-a-guid', save: () => true } });
    await bad.identify(await portOf(bad), 10_000);
    const used = responder.seen.filter((s) => s.type === T.InitCmdReq).map((s) => s.guid);
    expect(used[1]).toBe(remembered);
    expect(used[2]).toMatch(/^[\da-f]{32}$/);
    expect(used[2]).not.toBe('not-a-guid');

    let rows = false;
    const saves: string[] = [];
    const rowOf = new Map<string, string>();
    const late = transportOf({
      guids: {
        lookup: (key) => rowOf.get(key),
        save: (_id, key, guid) => {
          saves.push(guid);
          if (rows) rowOf.set(key, guid);
          return rows;
        },
      },
    });
    const port = await portOf(late);
    await late.identify(port, 10_000);
    rows = true;
    await late.identify(port, 10_000);
    await late.identify(port, 10_000);
    expect(saves).toHaveLength(3);
    expect(new Set(saves).size).toBe(1);
  });

  it('M1: a card that is deleted after its GUID was saved makes the camera a stranger again, and the new row of the same camera gets the new GUID', async () => {
    await start({ serial: 'SN9' });
    let row = true;
    const stored = new Map<string, string>();
    const guids: GuidStore = {
      lookup: (key) => (row ? stored.get(key) : undefined),
      save: (_id, key, guid) => {
        if (!row) return false;
        stored.set(key, guid);
        return true;
      },
    };
    const transport = transportOf({ guids });
    const port = await portOf(transport);
    await transport.identify(port, 10_000);
    await transport.identify(port, 10_000);
    row = false; // Delete card: the very next connection presents a new GUID, not the old one once more
    await transport.identify(port, 10_000);
    await transport.identify(port, 10_000);
    row = true; // the camera is listed again: a new row gets the new GUID
    await transport.identify(port, 10_000);
    await transport.identify(port, 10_000);
    const used = responder.seen.filter((s) => s.type === T.InitCmdReq).map((s) => s.guid) as string[];
    expect(used).toHaveLength(6);
    expect(new Set(used.slice(0, 2)).size).toBe(1);
    expect(used[2]).not.toBe(used[0]);
    expect(new Set(used.slice(2)).size).toBe(1);
    expect(stored.get(port.key)).toBe(used[2]);
  });

  it('a store that throws after it has worked once does not fail a connection that works: it is said in the log and the next connection offers the GUID again', async () => {
    await start({ serial: 'SN9', objects: [jpg(1, 'A.JPG', 'abc')] });
    let busy = false;
    const kept = new Map<string, string>();
    const lines: string[] = [];
    const transport = transportOf({
      log: (line) => lines.push(line),
      guids: {
        lookup: (key) => kept.get(key),
        save: (_id, key, guid) => {
          if (busy) throw new Error('database is locked');
          kept.set(key, guid);
          return true;
        },
      },
    });
    const port = await portOf(transport);
    await transport.identify(port, 10_000);
    busy = true;
    const { files } = await listOf(transport);
    const results = await collect(transport.fetch(port, files, work));
    expect(results.every((r) => 'path' in r)).toBe(true);
    expect(lines.filter((l) => l.includes('database is locked'))).toHaveLength(2); // the listing's connection and the copy's
    busy = false;
    await transport.identify(port, 10_000);
    const used = new Set(responder.seen.filter((s) => s.type === T.InitCmdReq).map((s) => s.guid));
    expect(used.size).toBe(1);
  });

  it('a store whose lookup throws once the GUID was saved does not fail the connection: it is said in the log and the GUID in use is offered again', async () => {
    await start({ serial: 'SN9', objects: [jpg(1, 'A.JPG', 'abc')] });
    let busy = false;
    const kept = new Map<string, string>();
    const lines: string[] = [];
    const transport = transportOf({
      log: (line) => lines.push(line),
      guids: {
        lookup: (key) => {
          if (busy) throw new Error('database is locked');
          return kept.get(key);
        },
        save: (_id, key, guid) => {
          kept.set(key, guid);
          return true;
        },
      },
    });
    const port = await portOf(transport);
    await transport.identify(port, 10_000);
    busy = true;
    await transport.identify(port, 10_000);
    expect(lines.filter((l) => l.includes('database is locked'))).toHaveLength(1);
    busy = false;
    await transport.identify(port, 10_000);
    const used = new Set(responder.seen.filter((s) => s.type === T.InitCmdReq).map((s) => s.guid));
    expect(used.size).toBe(1);
  });

  it('M2: a store that throws while saving does not leave the camera held by an open session', async () => {
    await start({ serial: 'SN9' });
    const transport = transportOf({
      guids: {
        lookup: () => undefined,
        save: () => {
          throw new Error('database is locked');
        },
      },
    });
    await expect(transport.identify(await portOf(transport), 10_000)).rejects.toThrow('database is locked');
    await vi.waitFor(() => expect(responder.open).toBe(0));
  });
});

describe('what the transport says and asks while it lists', () => {
  it('logs one line per identify with the camera’s own maker, model and vendor extension, and never its serial number', async () => {
    await start({ serial: 'SN-SECRET-9', objects: [jpg(1, 'A.JPG', 'abc')] });
    const lines: string[] = [];
    const transport = transportOf({ log: (line) => lines.push(line) });
    const port = await portOf(transport);
    await transport.identify(port, 10_000);
    await listOf(transport);
    // Said again for an idle re-probe? No: once per camera, until what it says changes.
    await transport.identify(port, 10_000);
    await transport.identify(port, 10_000);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^ptpip: .+ says its maker is ".*" and its model ".*", with vendor extension 0x[\da-f]{8} ".*"$/);
    expect(lines[0]).not.toContain('SN-SECRET-9');
  });

  it('M7: asks for the 64-bit size only of a file whose ObjectInfo size is all ones', async () => {
    await start({ objects: [jpg(1, 'SMALL.JPG', 'abc'), { handle: 2, storage: STORE, parent: 0, name: 'BIG.MP4', size: 2n ** 32n + 7n }] });
    const { files } = await listOf(transportOf());
    expect(files.map((f) => f.size).toSorted((a, b) => a - b)).toEqual([3, 2 ** 32 + 7]);
    expect(responder.seen.filter((s) => s.op === OP.GetObjectPropValue)).toHaveLength(1);
  });
});

describe('an object of 4 GiB and more arrives whole, over the real session and transport (review focus 5)', () => {
  /**
   * A store that counts and checks instead of writing: nothing of this size is ever put on a disk. `crc` hashes every byte; `wrong` counts the
   * chunks that differ from the pattern the responder generates at that offset (a byte-exact check of the whole object, cheaper than a hash).
   */
  class CountingStore implements LocalStore {
    bytes = 0;
    crc = 0;
    wrong = 0;
    hashed = true;
    committed: string[] = [];
    begin(target: string): Promise<LocalCopy> {
      this.bytes = 0;
      this.crc = 0;
      this.wrong = 0;
      const sink: LocalCopy = {
        write: (chunk) => {
          if (Buffer.compare(chunk, patternBytes(this.bytes, chunk.length)) !== 0) this.wrong++;
          this.bytes += chunk.length;
          if (this.hashed) this.crc = crc32(chunk, this.crc);
          return Promise.resolve();
        },
        commit: () => {
          this.committed.push(target);
          return Promise.resolve(true);
        },
        abort: () => Promise.resolve(),
      };
      return Promise.resolve(sink);
    }
  }

  const OVER = 2n ** 32n + 1n;

  it('lists it by its 64-bit ObjectSize and copies every byte, each as the camera generated it', async () => {
    await start({ objects: [{ handle: 1, storage: STORE, parent: 0, name: 'BIG.MP4', size: OVER }], chunk: 1024 * 1024 });
    const store = new CountingStore();
    store.hashed = false;
    const transport = transportOf({ store });
    const { files } = await listOf(transport);
    expect(files[0]?.size).toBe(Number(OVER));

    const began = Date.now();
    const results = await collect(transport.fetch(await portOf(transport), files, work));
    const elapsed = Date.now() - began;
    console.info(`4 GiB + 1 through the real session and transport: ${elapsed} ms`);

    expect(results).toEqual([{ file: files[0], path: cameraLocalPath(work, files[0] as CameraFile) }]);
    expect(store.bytes).toBe(Number(OVER));
    expect(store.wrong).toBe(0);
    expect(store.committed).toHaveLength(1);
    // The bound is for a hang, not for speed: 4 GiB of generated bytes is CPU work. It took 3.9 s on the Jenkins controller, 7.4 s on the
    // development PC under a gate's load, and more than 20 s on the two-core Windows agent with two test workers (Jenkins build 9).
  }, 120_000);

  it('takes the size the camera announced when the listing could only say "not known" (ObjectInfo all ones, no ObjectSize)', async () => {
    const size = 5_000_000;
    await start({ objectSizeProperty: false, objects: [{ handle: 1, storage: STORE, parent: 0, name: 'BIG.MP4', size, size32: SIZE_UNKNOWN }], chunk: 1024 * 1024, digest: true });
    const store = new CountingStore();
    const transport = transportOf({ store });
    const { files } = await listOf(transport);
    expect(files[0]?.size).toBe(SIZE_UNKNOWN);

    expect(await collect(transport.fetch(await portOf(transport), files, work))).toEqual([{ file: files[0], path: cameraLocalPath(work, files[0] as CameraFile) }]);
    expect(store.bytes).toBe(size);
    expect(store.wrong).toBe(0);
    // The hash of what arrived is the hash of what the camera sent.
    expect(responder.digests[0]).toMatchObject({ bytes: size, crc: store.crc });
  });
});
