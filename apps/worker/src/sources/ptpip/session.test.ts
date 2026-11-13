import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BusyError } from '@aim/core/plugins';
import { ManualTimers } from '../../../test/helpers/manual-timers.ts';
import { ALL_ONES_32, CODE, T, dataPhase, packet, response, startResponder, u16, u32, u64 } from '../../../test/fixtures/ptpip-responder.ts';
import type { Obj, Responder, ResponderOptions } from '../../../test/fixtures/ptpip-responder.ts';
import { OP, ProtocolError } from './packets.ts';
import {
  CANCEL_GRACE_MS,
  CONNECT_TIMEOUT_MS,
  CancelledError,
  ConnectionClosedError,
  HANDSHAKE_TIMEOUT_MS,
  InitFailError,
  OPERATION_TIMEOUT_MS,
  ObjectSizeError,
  PtpIpSession,
  PtpIpTimeoutError,
  PtpResponseError,
  agrees,
  netConnect,
} from './session.ts';
import type { ByteSink, Connect } from './session.ts';

/**
 * The PTP/IP session against the test responder over real loopback sockets (127.0.0.1, an ephemeral port): the handshake, every operation it
 * may send, and every way a hostile or broken camera can answer. Every timeout is driven through the injected clock (R501).
 */

const GUID = Buffer.alloc(16, 7);

class MemorySink implements ByteSink {
  readonly chunks: Buffer[] = [];
  write(chunk: Buffer): Promise<void> {
    this.chunks.push(Buffer.from(chunk));
    return Promise.resolve();
  }
  get bytes(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

let responder: Responder;
let timers: ManualTimers;
const sessions: PtpIpSession[] = [];

async function start(options: ResponderOptions = {}): Promise<void> {
  responder = await startResponder(options);
}

async function open(extra: { connect?: Connect; signal?: AbortSignal } = {}): Promise<PtpIpSession> {
  const session = await PtpIpSession.open({ host: responder.host, port: responder.port, guid: GUID, friendlyName: 'AIM', timers, ...extra });
  sessions.push(session);
  return session;
}

beforeEach(() => {
  timers = new ManualTimers();
});

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()));
  await responder?.close();
});

const file = (handle: number, name: string, content: string, extra: Partial<Obj> = {}): Obj => ({ handle, storage: 0x10001, parent: 0, name, content: Buffer.from(content), ...extra });

const operationsSeen = (): number[] => responder.seen.filter((s) => s.op !== undefined).map((s) => s.op as number);

describe('the init handshake and the operations it may send', () => {
  it('opens two connections, presents the initiator GUID and name, reads DeviceInfo and opens a session', async () => {
    await start({ manufacturer: 'Sony Corporation', model: 'ZV-E10', serial: '1234567' });
    const session = await open();

    const [init] = responder.seen.filter((s) => s.type === T.InitCmdReq);
    expect(init).toMatchObject({ guid: GUID.toString('hex'), name: 'AIM', channel: 'command' });
    expect(responder.seen.some((s) => s.type === T.InitEventReq && s.channel === 'event')).toBe(true);
    expect(responder.connections).toBe(2);
    expect(session.deviceInfo).toMatchObject({ manufacturer: 'Sony Corporation', model: 'ZV-E10', serialNumber: '1234567' });
    expect(session.deviceInfo.operations.has(OP.GetObjectPropValue)).toBe(true);
    // GetDeviceInfo and OpenSession are sent outside a session, with transaction 0; the first transaction inside it is 1.
    expect(responder.seen.filter((s) => s.op !== undefined).map((s) => [s.op, s.tx])).toEqual([
      [OP.GetDeviceInfo, 0],
      [OP.OpenSession, 0],
    ]);
    await session.storageIds();
    expect(responder.seen.at(-1)).toMatchObject({ op: OP.GetStorageIDs, tx: 1 });
  });

  it('reads a camera that is busy at the handshake (Init_Fail, reason busy) as BusyError and any other refusal as its own error', async () => {
    await start({ initFail: 2 });
    await expect(open()).rejects.toBeInstanceOf(BusyError);
    await responder.close();
    await start({ initFail: 1 });
    await expect(open()).rejects.toThrow(InitFailError);
    await expect(open()).rejects.toThrow('reason 1');
  });

  it.each([CODE.DeviceBusy, CODE.SessionAlreadyOpen])('reads response 0x%s to OpenSession as a busy camera', async (code) => {
    await start({ openSession: code });
    await expect(open()).rejects.toBeInstanceOf(BusyError);
  });

  it('refuses a camera that answers OpenSession with any other error, naming it', async () => {
    await start({ openSession: 0x2002 });
    await expect(open()).rejects.toMatchObject({ name: 'PtpResponseError', code: 0x2002 });
  });

  it('lists stores, handles and object info, and reads the 64-bit ObjectSize where the camera offers it', async () => {
    await start({
      storages: [{ id: 0x10001, label: 'Card' }],
      objects: [
        { handle: 1, storage: 0x10001, parent: 0, name: 'DCIM', folder: true },
        file(2, 'A.JPG', 'abc', { parent: 1, captureDate: '20260101T101010' }),
        { handle: 3, storage: 0x10001, parent: 0, name: 'BIG.MP4', size: 2n ** 33n },
      ],
    });
    const session = await open();

    expect(await session.storageIds()).toEqual([0x10001]);
    expect(await session.storageInfo(0x10001)).toMatchObject({ label: 'Card', description: 'Card' });
    expect(await session.objectHandles(0x10001)).toEqual([1, 2, 3]);
    const info = await session.objectInfo(2);
    expect(info).toMatchObject({ filename: 'A.JPG', parent: 1, size32: 3, captureDate: '20260101T101010', modificationDate: '' });
    expect((await session.objectInfo(3)).size32).toBe(ALL_ONES_32);
    expect(await session.objectSize(3)).toBe(2 ** 33);
    expect(responder.seen.filter((s) => s.op === OP.GetObjectHandles).map((s) => s.params)).toEqual([[0x10001, 0, 0]]);
  });

  it('has no ObjectSize when the camera does not list the operation or does not know the property', async () => {
    await start({ operations: [OP.GetDeviceInfo, OP.OpenSession, OP.CloseSession, OP.GetObjectInfo], objects: [file(1, 'A.JPG', 'abc')] });
    expect(await (await open()).objectSize(1)).toBeUndefined();
    expect(responder.seen.some((s) => s.op === OP.GetObjectPropValue)).toBe(false);
    await responder.close();

    await start({ objectSizeProperty: false, objects: [file(1, 'A.JPG', 'abc')] });
    expect(await (await open()).objectSize(1)).toBeUndefined();
  });

  it('streams a whole object in one GetObject and hands the sink every byte, in order', async () => {
    const content = 'x'.repeat(100_000);
    await start({ objects: [file(1, 'A.JPG', content)], chunk: 4096 });
    const session = await open();
    const sink = new MemorySink();

    expect(await session.getObject(1, sink, { expected: content.length })).toEqual({ received: content.length });
    expect(sink.bytes.toString()).toBe(content);
    expect(sink.chunks.length).toBeGreaterThan(1);
    expect(responder.seen.filter((s) => s.op === OP.GetObject).map((s) => s.params)).toEqual([[1]]);
  });

  it('streams an empty object', async () => {
    await start({ objects: [file(1, 'EMPTY.TXT', '')] });
    const sink = new MemorySink();
    expect(await (await open()).getObject(1, sink, { expected: 0 })).toEqual({ received: 0 });
    expect(sink.bytes).toHaveLength(0);
  });

  it('leaves the session in sync when the camera says no: the call fails with its response code and the next one works', async () => {
    await start({ objects: [file(1, 'A.JPG', 'abc')] });
    const session = await open();

    await expect(session.objectInfo(99)).rejects.toMatchObject({ name: 'PtpResponseError', code: CODE.InvalidObjectHandle });
    expect(session.alive).toBe(true);
    expect((await session.objectInfo(1)).filename).toBe('A.JPG');
  });

  it('fails a file whose size the camera listed differently than it announces, as soon as the announcement shows it: nothing is written and the session is closed', async () => {
    await start({ objects: [file(1, 'A.JPG', 'abcdef')] });
    const session = await open();
    const sink = new MemorySink();

    await expect(session.getObject(1, sink, { expected: 5 })).rejects.toThrow(ObjectSizeError);
    expect(sink.bytes).toHaveLength(0);
    expect(session.alive).toBe(false);
  });

  it('closes the session politely, and is not usable afterwards', async () => {
    await start();
    const session = await open();
    await session.close();

    expect(operationsSeen().at(-1)).toBe(OP.CloseSession);
    expect(session.alive).toBe(false);
    await expect(session.storageIds()).rejects.toThrow();
    await vi.waitFor(() => expect(responder.open).toBe(0));
  });
});

describe('the allow-list: a camera is read-only to AIM, by construction', () => {
  /** Every code that writes, deletes, formats, moves, configures or resets (and one that is merely not on the list). */
  const FORBIDDEN = [0x100b, 0x100c, 0x100d, 0x100f, 0x1010, 0x1011, 0x1014, 0x1016, 0x1017, 0x1018, 0x1019, 0x101a, 0x101b, 0x9804, 0x9805, 0x9810, 0x0000, 0x1006, 0xffff];

  it.each(FORBIDDEN)('refuses operation 0x%s before a byte leaves the socket', async (code) => {
    await start();
    const written: Buffer[] = [];
    const recording: Connect = async (host, port, signal) => {
      const channel = await netConnect(host, port, signal);
      return {
        get available() {
          return channel.available;
        },
        read: (n) => channel.read(n),
        readSome: (max) => channel.readSome(max),
        write: (bytes) => {
          written.push(Buffer.from(bytes));
          return channel.write(bytes);
        },
        close: () => channel.close(),
      };
    };
    const session = await open({ connect: recording });
    const before = written.length;

    await expect(session.send(code, [1])).rejects.toThrow('not on the read-only allow-list');
    expect(written).toHaveLength(before);
    expect(operationsSeen()).not.toContain(code);
    expect(session.alive).toBe(true);
  });

  it('sends only the nine operations in a whole session of every kind of call, and never a data phase', async () => {
    await start({ objects: [file(1, 'A.JPG', 'abc')] });
    const session = await open();
    await session.storageIds();
    await session.storageInfo(0x10001);
    await session.objectHandles(0x10001);
    await session.objectInfo(1);
    await session.objectSize(1);
    await session.getObject(1, new MemorySink());
    await session.close();

    const allowed = new Set<number>(Object.values(OP));
    expect(operationsSeen().every((op) => allowed.has(op))).toBe(true);
    // The responder saw no Start_Data or Data packet from the initiator.
    expect(responder.seen.filter((s) => [T.StartData, T.Data, T.EndData].includes(s.type as never))).toEqual([]);
  });
});

describe('a hostile or broken camera ends the session, never the process', () => {
  /** Sets the answer to one operation; every other operation is answered as usual. */
  const answerWith = (op: number, make: (tx: number) => Buffer[]): void => {
    responder.options.script = (code, tx) => (code === op ? make(tx) : undefined);
  };
  const dead = async (session: PtpIpSession, run: () => Promise<unknown>, error: new (...args: never[]) => Error = ProtocolError): Promise<Error> => {
    const caught = await run().then(
      () => new Error('the call did not fail'),
      (e: unknown) => (e instanceof Error ? e : new Error(String(e))),
    );
    expect(caught).toBeInstanceOf(error);
    expect(session.alive).toBe(false);
    await vi.waitFor(() => expect(responder.open).toBe(0));
    return caught;
  };

  beforeEach(() => start());

  it('refuses a response for another transaction, one that carries no data as well as one that should have', async () => {
    let session = await open();
    answerWith(OP.GetStorageIDs, (tx) => [response(CODE.OK, tx + 5)]);
    expect(await dead(session, () => session.storageIds())).toBeInstanceOf(ProtocolError);

    // A transaction with no data phase: only the transaction id tells the answer is not for it.
    session = await open();
    answerWith(OP.CloseSession, (tx) => [response(CODE.OK, tx + 5)]);
    expect(await dead(session, () => session.send(OP.CloseSession))).toBeInstanceOf(ProtocolError);
  });

  it('refuses data for another transaction', async () => {
    const session = await open();
    answerWith(OP.GetStorageIDs, (tx) => [packet(T.StartData, u32(tx + 1), u64(8)), response(CODE.OK, tx)]);
    expect(await dead(session, () => session.storageIds())).toBeInstanceOf(ProtocolError);
  });

  it('refuses data before its start, data after its end, and two starts', async () => {
    for (const make of [
      (tx: number) => [packet(T.EndData, u32(tx), Buffer.alloc(4)), response(CODE.OK, tx)],
      (tx: number) => [packet(T.StartData, u32(tx), u64(8)), packet(T.EndData, u32(tx), Buffer.alloc(4)), packet(T.Data, u32(tx), Buffer.alloc(4))],
      (tx: number) => [packet(T.StartData, u32(tx), u64(8)), packet(T.StartData, u32(tx), u64(8))],
    ]) {
      const session = await open();
      answerWith(OP.GetStorageIDs, make);
      expect(await dead(session, () => session.storageIds())).toBeInstanceOf(ProtocolError); // NOSONAR S9382: each case needs its own session
    }
  });

  it('refuses a response that comes before the end of its data', async () => {
    const session = await open();
    answerWith(OP.GetStorageIDs, (tx) => [packet(T.StartData, u32(tx), u64(8)), packet(T.Data, u32(tx), Buffer.alloc(4)), response(CODE.OK, tx)]);
    expect(await dead(session, () => session.storageIds())).toBeInstanceOf(ProtocolError);
  });

  it('refuses more data than it announced, at the packet that exceeds it', async () => {
    const session = await open();
    answerWith(OP.GetStorageIDs, (tx) => [packet(T.StartData, u32(tx), u64(4)), packet(T.EndData, u32(tx), Buffer.alloc(8))]);
    expect(await dead(session, () => session.storageIds())).toBeInstanceOf(ProtocolError);
  });

  it('refuses a data packet whose own length claims more than was announced, before reading its payload', async () => {
    const session = await open();
    // A header that claims 4 GiB - 1 of data after an announcement of 16 bytes: nothing is read, let alone allocated.
    answerWith(OP.GetStorageIDs, (tx) => [packet(T.StartData, u32(tx), u64(16)), Buffer.concat([u32(ALL_ONES_32), u32(T.Data), u32(tx)])]);
    expect(await dead(session, () => session.storageIds())).toBeInstanceOf(ProtocolError);
  });

  it('refuses an unknown packet type, a length below the header and a length above the type’s cap', async () => {
    for (const bad of [
      Buffer.concat([u32(8), u32(99)]),
      Buffer.concat([u32(4), u32(T.OpResp)]),
      Buffer.concat([u32(0), u32(T.OpResp)]),
      Buffer.concat([u32(ALL_ONES_32), u32(T.OpResp)]),
      Buffer.concat([u32(1000), u32(T.OpResp)]),
      Buffer.concat([u32(ALL_ONES_32), u32(T.StartData)]),
    ]) {
      const session = await open();
      answerWith(OP.GetStorageIDs, () => [bad]);
      expect(await dead(session, () => session.storageIds())).toBeInstanceOf(ProtocolError); // NOSONAR S9382: each case needs its own session
    }
  });

  it('refuses a dataset over its cap, announced or not', async () => {
    let session = await open();
    answerWith(OP.GetStorageIDs, (tx) => [packet(T.StartData, u32(tx), u64(2n ** 40n))]);
    expect(await dead(session, () => session.storageIds())).toBeInstanceOf(ProtocolError);

    session = await open();
    // Not announced (all ones), then more data than the dataset may hold.
    answerWith(OP.GetStorageIDs, (tx) => [packet(T.StartData, u32(tx), u64(2n ** 64n - 1n)), packet(T.Data, u32(tx), Buffer.alloc(200))]);
    expect(await dead(session, () => session.storageIds())).toBeInstanceOf(ProtocolError);
  });

  it('refuses datasets that are malformed: a count above the cap, a count the bytes cannot hold, a dataset cut short, a response that carries no data', async () => {
    let session = await open();
    const run = (op: number, data: Buffer, call: (s: PtpIpSession) => Promise<unknown>): Promise<Error> => {
      answerWith(op, (tx) => [...dataPhase(tx, data), response(CODE.OK, tx)]);
      return dead(session, () => call(session));
    };
    expect(await run(OP.GetStorageIDs, Buffer.concat([u32(17), Buffer.alloc(68)]), (s) => s.storageIds())).toBeInstanceOf(ProtocolError);
    session = await open();
    expect(await run(OP.GetStorageIDs, Buffer.concat([u32(ALL_ONES_32), Buffer.alloc(8)]), (s) => s.storageIds())).toBeInstanceOf(ProtocolError);
    session = await open();
    expect(await run(OP.GetObjectInfo, Buffer.alloc(30), (s) => s.objectInfo(1))).toBeInstanceOf(ProtocolError);
    session = await open();
    answerWith(OP.GetStorageIDs, (tx) => [response(CODE.OK, tx)]);
    expect(await dead(session, () => session.storageIds())).toBeInstanceOf(ProtocolError);
  });

  it('times out a camera that stops answering, on the injected clock, and says what it waited for', async () => {
    const session = await open();
    answerWith(OP.GetStorageIDs, () => []);
    const call = session.storageIds();
    const outcome = expect(call).rejects.toThrow(PtpIpTimeoutError);
    await timers.whenArmed(OPERATION_TIMEOUT_MS);
    timers.fire(OPERATION_TIMEOUT_MS);
    await outcome;
    expect(session.alive).toBe(false);
    await vi.waitFor(() => expect(responder.open).toBe(0));
  });

  it('times out a camera that stalls in the middle of a data phase', async () => {
    const session = await open();
    answerWith(OP.GetStorageIDs, (tx) => [packet(T.StartData, u32(tx), u64(8)), packet(T.Data, u32(tx), Buffer.alloc(4))]);
    const call = session.storageIds();
    const outcome = expect(call).rejects.toThrow(PtpIpTimeoutError);
    await timers.whenArmed(OPERATION_TIMEOUT_MS);
    timers.fire(OPERATION_TIMEOUT_MS);
    await outcome;
  });

  it('reads a connection that ends in the middle of a packet as a closed connection, not as a protocol violation', async () => {
    const session = await open();
    answerWith(OP.GetStorageIDs, () => {
      // Half a header, then the camera is switched off.
      queueMicrotask(() => responder.hangUp());
      return [Buffer.from([1, 2, 3])];
    });
    expect(await dead(session, () => session.storageIds(), ConnectionClosedError)).toBeInstanceOf(ConnectionClosedError);
  });

  it('answers a probe on the way and ignores an event, then carries on with the transaction', async () => {
    const session = await open();
    answerWith(OP.GetStorageIDs, (tx) => [packet(T.ProbeReq), packet(T.Event, u16(0x4002), u32(tx), u32(1)), ...dataPhase(tx, Buffer.concat([u32(1), u32(7)])), response(CODE.OK, tx)]);
    expect(await session.storageIds()).toEqual([7]);
    await vi.waitFor(() => expect(responder.seen.some((s) => s.type === T.ProbeResp)).toBe(true));
  });

  it('refuses a second transaction while one is running', async () => {
    const session = await open();
    answerWith(OP.GetStorageIDs, () => []);
    const first = session.storageIds();
    const settled = first.catch(() => undefined);
    await timers.whenArmed(OPERATION_TIMEOUT_MS);
    await expect(session.storageInfo(1)).rejects.toThrow('already running');
    timers.fire(OPERATION_TIMEOUT_MS);
    await settled;
  });
});

describe('the event connection', () => {
  beforeEach(() => start());

  it('answers a probe, takes events and carries on', async () => {
    const session = await open();
    await responder.emit(packet(T.Event, u16(0x4002), u32(0), u32(1)), packet(T.ProbeReq), packet(T.ProbeResp));
    await vi.waitFor(() => expect(responder.seen.some((s) => s.type === T.ProbeResp && s.channel === 'event')).toBe(true));
    expect(session.alive).toBe(true);
    expect(await session.storageIds()).toEqual([0x10001]);
  });

  it.each([
    ['a packet of an unknown type', Buffer.concat([u32(8), u32(99)])],
    ['a packet that is not an event or a probe', packet(T.OpResp, u16(0x2001), u32(0))],
    ['an event that claims 4 GiB - 1', Buffer.concat([u32(0xffffffff), u32(T.Event)])],
    ['a data packet', packet(T.Data, u32(0))],
  ])('ends the session for %s', async (_name, bad) => {
    const session = await open();
    await responder.emit(bad);
    await vi.waitFor(() => expect(session.alive).toBe(false));
    await expect(session.storageIds()).rejects.toThrow();
  });

  it('is not the end of the session when the camera closes only the event connection: the command connection tells its own story', async () => {
    const session = await open();
    responder.closeEvents();
    await vi.waitFor(() => expect(responder.open).toBe(1));
    expect(await session.storageIds()).toEqual([0x10001]);
    expect(session.alive).toBe(true);
  });
});

describe('the handshake against a camera that is silent or not there', () => {
  it('times out the handshake of a camera that accepts the connection and never answers', async () => {
    const quiet = net.createServer();
    await new Promise<void>((resolve) => quiet.listen(0, '127.0.0.1', resolve));
    const sockets: net.Socket[] = [];
    quiet.on('connection', (s) => sockets.push(s));
    try {
      const opening = PtpIpSession.open({ host: '127.0.0.1', port: (quiet.address() as AddressInfo).port, guid: GUID, friendlyName: 'AIM', timers });
      const outcome = expect(opening).rejects.toThrow(PtpIpTimeoutError);
      await timers.whenArmed(HANDSHAKE_TIMEOUT_MS);
      timers.fire(HANDSHAKE_TIMEOUT_MS);
      await outcome;
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => quiet.close(() => resolve()));
    }
  });

  it('times out a connection that never completes, and ends it', async () => {
    let aborted = false;
    const hanging: Connect = (_host, _port, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          aborted = true;
          reject(signal.reason as Error);
        });
      });
    const opening = PtpIpSession.open({ host: '127.0.0.1', port: 1, guid: GUID, friendlyName: 'AIM', timers, connect: hanging });
    const outcome = expect(opening).rejects.toThrow(PtpIpTimeoutError);
    await timers.whenArmed(CONNECT_TIMEOUT_MS);
    timers.fire(CONNECT_TIMEOUT_MS);
    await outcome;
    expect(aborted).toBe(true);
  });

  it('fails at once with the system’s own error for an address nothing listens on', async () => {
    const closed = await startResponder();
    const { port } = closed;
    await closed.close();
    await expect(PtpIpSession.open({ host: '127.0.0.1', port, guid: GUID, friendlyName: 'AIM', timers })).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });

  it('is ended by the caller’s deadline signal', async () => {
    await start();
    const deadline = new AbortController();
    deadline.abort(new PtpIpTimeoutError('the test'));
    await expect(open({ signal: deadline.signal })).rejects.toThrow(PtpIpTimeoutError);
  });
});

describe('cancelling an object in flight', () => {
  const BIG = 40 * 1024 * 1024;

  it('sends the Cancel packet, stops writing, and leaves the session usable when the camera ends the transaction', async () => {
    const abort = new AbortController();
    await start({
      objects: [{ handle: 1, storage: 0x10001, parent: 0, name: 'BIG.MP4', size: BIG }, file(2, 'A.JPG', 'abc')],
      chunk: 64 * 1024,
      onChunk: (_handle, sent) => {
        if (sent >= 1024 * 1024) abort.abort();
      },
    });
    const session = await open();
    const sink = new MemorySink();

    await expect(session.getObject(1, sink, { signal: abort.signal })).rejects.toBeInstanceOf(CancelledError);
    expect(sink.bytes.length).toBeLessThan(BIG);
    expect(responder.seen.some((s) => s.type === T.Cancel && s.channel === 'event' && s.tx === 1)).toBe(true);
    expect(session.alive).toBe(true);
    expect((await session.objectInfo(2)).filename).toBe('A.JPG');
  });

  it('closes the connection on a camera that keeps sending after the Cancel packet, once the grace has passed', async () => {
    const abort = new AbortController();
    await start({
      objects: [{ handle: 1, storage: 0x10001, parent: 0, name: 'BIG.MP4', size: BIG }],
      chunk: 64 * 1024,
      ignoreCancel: true,
      onChunk: (_handle, sent) => {
        if (sent >= 1024 * 1024) abort.abort();
      },
    });
    const session = await open();

    const call = session.getObject(1, new MemorySink(), { signal: abort.signal });
    const outcome = expect(call).rejects.toBeInstanceOf(CancelledError);
    await timers.whenArmed(CANCEL_GRACE_MS);
    timers.fire(CANCEL_GRACE_MS);
    await outcome;
    expect(session.alive).toBe(false);
    await vi.waitFor(() => expect(responder.open).toBe(0));
  });

  it('does not even ask for an object when the job was already cancelled', async () => {
    await start({ objects: [file(1, 'A.JPG', 'abc')] });
    const session = await open();
    const abort = new AbortController();
    abort.abort();

    await expect(session.getObject(1, new MemorySink(), { signal: abort.signal })).rejects.toBeInstanceOf(CancelledError);
    expect(operationsSeen()).not.toContain(OP.GetObject);
    expect(session.alive).toBe(true);
  });
});

describe('what a received object must be to count (sizes are 64-bit end to end)', () => {
  it('fails a file that ends short of what the camera announced, and one that sends none, with the session in sync', async () => {
    await start({ objects: [file(1, 'A.JPG', 'abc')] });
    const session = await open();
    // Announces 10 bytes and ends the data phase after 4.
    responder.options.script = (op, tx) => (op === OP.GetObject ? [packet(T.StartData, u32(tx), u64(10)), packet(T.EndData, u32(tx), Buffer.alloc(4)), response(CODE.OK, tx)] : undefined);
    await expect(session.getObject(1, new MemorySink())).rejects.toThrow('4 bytes of the 10 it announced');
    expect(session.alive).toBe(true);

    responder.options.script = (op, tx) => (op === OP.GetObject ? [response(CODE.OK, tx)] : undefined);
    await expect(session.getObject(1, new MemorySink())).rejects.toThrow('sent no data');
    expect(session.alive).toBe(true);
  });

  it('takes the bytes received as the size when the camera does not announce one, and stops at the listing’s size', async () => {
    await start({ objects: [file(1, 'A.JPG', 'abc')] });
    const session = await open();
    responder.options.script = (op, tx) =>
      op === OP.GetObject ? [packet(T.StartData, u32(tx), u64(2n ** 64n - 1n)), packet(T.Data, u32(tx), Buffer.alloc(6)), packet(T.EndData, u32(tx), Buffer.alloc(4)), response(CODE.OK, tx)] : undefined;

    expect(await session.getObject(1, new MemorySink())).toEqual({ received: 10 });
    expect(await session.getObject(1, new MemorySink(), { expected: 10 })).toEqual({ received: 10 });
    await expect(session.getObject(1, new MemorySink(), { expected: 9 })).rejects.toBeInstanceOf(ProtocolError);
    expect(session.alive).toBe(false);
  });

  it('compares sizes across the 2^32 boundary: equal, or a listing that kept only the low 32 bits of what the camera announced', () => {
    expect(agrees(5, 5)).toBe(true);
    expect(agrees(5, 6)).toBe(false);
    expect(agrees(2 ** 32 + 5, 2 ** 32 + 5)).toBe(true);
    expect(agrees(2 ** 32 + 5, 5)).toBe(true);
    expect(agrees(2 ** 32 + 5, 6)).toBe(false);
    expect(agrees(2 ** 32 - 1, 2 ** 32 - 1)).toBe(true);
    expect(agrees(2 ** 32, 0)).toBe(true);
    expect(agrees(2 ** 32 - 2, 2 ** 32 - 1)).toBe(false);
    expect(agrees(3 * 2 ** 32 + 7, 7)).toBe(true);
    expect(agrees(2 ** 40 + 1, 2 ** 40 + 1)).toBe(true);
  });

  it('refuses a refusal of GetObject as a file’s error, not a dead session', async () => {
    await start({ objects: [file(1, 'A.JPG', 'abc')] });
    const session = await open();
    await expect(session.getObject(77, new MemorySink())).rejects.toBeInstanceOf(PtpResponseError);
    expect(session.alive).toBe(true);
  });
});
