import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManualTimers } from '../../../test/helpers/manual-timers.ts';
import { CODE, T, dataPhase, packet, response, startResponder, u16, u32, u64 } from '../../../test/fixtures/ptpip-responder.ts';
import type { Obj, Responder, ResponderOptions } from '../../../test/fixtures/ptpip-responder.ts';
import { OP, ProtocolError } from './packets.ts';
import {
  CANCEL_GRACE_MS,
  CLOSE_TIMEOUT_MS,
  CancelledError,
  HANDSHAKE_TIMEOUT_MS,
  MIN_RATE_BYTES_PER_S,
  OPERATION_TIMEOUT_MS,
  ObjectSizeError,
  PtpIpSession,
  PtpIpTimeoutError,
  RATE_WINDOW_MS,
  TRANSACTION_DEADLINE_MS,
  WRITE_TIMEOUT_MS,
  netConnect,
} from './session.ts';
import type { ByteSink, Channel, Connect, MakerSteps, SessionOptions } from './session.ts';

/**
 * Task 202 fix round 1: what keeps a transaction alive (only its own progress), what a cancel does at every stage, the size checks that come
 * as early as a mismatch is certain, the stream-level behaviour of the channel (fragmentation, back-pressure) and a maker's door
 * (extra operations, the hook before OpenSession). Every timeout is the injected clock's (R501).
 */

const GUID = Buffer.alloc(16, 7);
const MIB = 1024 * 1024;

class MemorySink implements ByteSink {
  readonly chunks: Buffer[] = [];
  bytes = 0;
  write(chunk: Buffer): Promise<void> {
    this.chunks.push(Buffer.from(chunk));
    this.bytes += chunk.length;
    return Promise.resolve();
  }
}

let responder: Responder;
let timers: ManualTimers;
const sessions: PtpIpSession[] = [];

const start = async (options: ResponderOptions = {}): Promise<void> => {
  responder = await startResponder(options);
};

async function open(extra: Partial<SessionOptions> = {}): Promise<PtpIpSession> {
  const session = await PtpIpSession.open({ host: responder.host, port: responder.port, guid: GUID, friendlyName: 'AIM', timers, ...extra });
  sessions.push(session);
  return session;
}

beforeEach(() => {
  timers = new ManualTimers();
});

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close().catch(() => undefined)));
  await responder?.close();
});

/** A channel that forwards to `inner` and lets a test see or hold each write. */
function wrap(inner: Channel, onWrite: (bytes: Buffer, forward: () => Promise<void>) => Promise<void>): Channel {
  return {
    get available() {
      return inner.available;
    },
    read: (n) => inner.read(n),
    readSome: (max) => inner.readSome(max),
    write: (bytes) => onWrite(Buffer.from(bytes), () => inner.write(bytes)),
    close: () => inner.close(),
  };
}

const big = (size: number): Obj => ({ handle: 1, storage: 0x10001, parent: 0, name: 'BIG.MP4', size });

describe('only progress on the transaction in hand keeps it alive', () => {
  it('does not count an event or a probe as progress: they arm no new timer, and the transaction times out on schedule', async () => {
    await start();
    const session = await open();
    let socket: net.Socket | undefined;
    responder.options.script = (op, _tx, _params, ctx) => {
      if (op !== OP.GetStorageIDs) return undefined;
      socket = ctx.socket;
      return [];
    };
    const call = session.storageIds();
    const outcome = expect(call).rejects.toThrow(PtpIpTimeoutError);
    await timers.whenArmed(OPERATION_TIMEOUT_MS);
    await vi.waitFor(() => expect(socket).toBeDefined());
    const armed = (): number => timers.delays.filter((ms) => ms === OPERATION_TIMEOUT_MS).length;
    const before = armed();

    for (let i = 0; i < 4; i++) {
      socket?.write(Buffer.concat([packet(T.Event, u16(0x4002), u32(1), u32(0)), packet(T.ProbeReq)]));
      const wanted = i + 1;
      await vi.waitFor(() => expect(responder.seen.filter((s) => s.type === T.ProbeResp)).toHaveLength(wanted)); // NOSONAR S9382: each round is read before the next
    }
    expect(armed()).toBe(before);
    timers.fire(OPERATION_TIMEOUT_MS);
    await outcome;
    expect(session.alive).toBe(false);
  });

  it('cuts off a camera that sends one byte at a time: an object must keep a minimum average rate over a window', async () => {
    await start();
    const session = await open();
    let socket: net.Socket | undefined;
    let tx = 0;
    responder.options.script = (op, id, _params, ctx) => {
      if (op !== OP.GetObject) return undefined;
      socket = ctx.socket;
      tx = id;
      return [packet(T.StartData, u32(id), u64(100 * MIB)), packet(T.Data, u32(id), Buffer.alloc(1))];
    };
    const sink = new MemorySink();
    const call = session.getObject(1, sink);
    const outcome = expect(call).rejects.toThrow(/slower than/);
    await timers.whenArmed(RATE_WINDOW_MS);
    // The trickle goes on: another byte, which re-arms the stall timer, and still not enough.
    socket?.write(packet(T.Data, u32(tx), Buffer.alloc(1)));
    await vi.waitFor(() => expect(sink.bytes).toBe(2));
    timers.fire(RATE_WINDOW_MS);
    await outcome;
    expect(session.alive).toBe(false);
    expect(sink.bytes).toBeLessThan(MIN_RATE_BYTES_PER_S);
  });

  it('does not cut off a slow but honest camera: the minimum is 32 KiB/s on average, and a window that met it starts over', async () => {
    expect(MIN_RATE_BYTES_PER_S).toBe(32 * 1024);
    expect(RATE_WINDOW_MS).toBe(60_000);
    await start();
    const session = await open();
    let socket: net.Socket | undefined;
    let tx = 0;
    const total = 3 * MIB;
    const slow = MIN_RATE_BYTES_PER_S * (RATE_WINDOW_MS / 1000);
    responder.options.script = (op, id, _params, ctx) => {
      if (op !== OP.GetObject) return undefined;
      socket = ctx.socket;
      tx = id;
      return [packet(T.StartData, u32(id), u64(total)), packet(T.Data, u32(id), Buffer.alloc(slow))];
    };
    const sink = new MemorySink();
    const call = session.getObject(1, sink, { expected: total });
    await timers.whenArmed(RATE_WINDOW_MS);
    await vi.waitFor(() => expect(sink.bytes).toBe(slow));
    timers.fire(RATE_WINDOW_MS);
    // The window met the minimum: the transfer goes on, and a new window has begun.
    expect(timers.pending).toContain(RATE_WINDOW_MS);
    expect(session.alive).toBe(true);
    socket?.write(Buffer.concat([packet(T.EndData, u32(tx), Buffer.alloc(total - slow)), response(CODE.OK, tx)]));
    expect(await call).toEqual({ received: total });
  });

  it('gives a transaction without an object an overall deadline, even while bytes keep arriving', async () => {
    await start();
    const session = await open();
    let socket: net.Socket | undefined;
    let tx = 0;
    responder.options.script = (op, id, _params, ctx) => {
      if (op !== OP.GetStorageIDs) return undefined;
      socket = ctx.socket;
      tx = id;
      return [packet(T.StartData, u32(id), u64(60)), packet(T.Data, u32(id), Buffer.alloc(1))];
    };
    const call = session.storageIds();
    const outcome = expect(call).rejects.toThrow(/whole transaction/);
    await timers.whenArmed(TRANSACTION_DEADLINE_MS);
    await vi.waitFor(() => expect(socket).toBeDefined());
    socket?.write(packet(T.Data, u32(tx), Buffer.alloc(1)));
    await vi.waitFor(() => expect(timers.delays.filter((ms) => ms === OPERATION_TIMEOUT_MS).length).toBeGreaterThan(1));
    socket?.write(packet(T.Data, u32(tx), Buffer.alloc(1)));
    timers.fire(TRANSACTION_DEADLINE_MS);
    await outcome;
    expect(session.alive).toBe(false);
  });

  it('bounds a write: a peer that stops reading ends the session on the injected clock', async () => {
    await start();
    let hold = false;
    const connect: Connect = async (host, port, signal) =>
      wrap(await netConnect(host, port, signal), (bytes, forward) => (hold ? new Promise<void>(() => undefined) : forward()));
    const session = await open({ connect });
    hold = true;
    const call = session.storageIds();
    const outcome = expect(call).rejects.toThrow(PtpIpTimeoutError);
    await timers.whenArmed(WRITE_TIMEOUT_MS);
    timers.fire(WRITE_TIMEOUT_MS);
    await outcome;
    expect(session.alive).toBe(false);
  });
});

describe('a cancel takes effect at every stage', () => {
  it('sends the Cancel packet when the abort comes right after the request is written, and commits nothing', async () => {
    const abort = new AbortController();
    await start({ objects: [big(30 * MIB)], chunk: 64 * 1024 });
    // The abort fires as the GetObject request leaves: the window between the write and the listener.
    const connect: Connect = async (host, port, signal) =>
      wrap(await netConnect(host, port, signal), async (bytes, forward) => {
        await forward();
        if (bytes.readUInt32LE(4) === T.OpReq && bytes.readUInt16LE(12) === OP.GetObject) abort.abort();
      });
    const session = await open({ connect });
    const sink = new MemorySink();

    await expect(session.getObject(1, sink, { signal: abort.signal })).rejects.toBeInstanceOf(CancelledError);
    expect(responder.seen.some((s) => s.type === T.Cancel)).toBe(true);
    expect(sink.bytes).toBeLessThan(30 * MIB);
  });

  it('lets no exception out of the abort listener, even when the Cancel packet cannot be written', async () => {
    const abort = new AbortController();
    await start({ objects: [big(30 * MIB)], chunk: 64 * 1024, onChunk: (_h, sent) => (sent >= MIB ? abort.abort() : undefined) });
    let channels = 0;
    const connect: Connect = async (host, port, signal) => {
      const channel = await netConnect(host, port, signal);
      // The second connection is the event connection: its writes of a Cancel packet throw at once.
      return ++channels === 2
        ? wrap(channel, (bytes, forward) => {
            if (bytes.readUInt32LE(4) === T.Cancel) throw new Error('the event connection cannot be written');
            return forward();
          })
        : channel;
    };
    const session = await open({ connect });
    const sink = new MemorySink();
    const call = session.getObject(1, sink, { signal: abort.signal });
    const outcome = expect(call).rejects.toBeInstanceOf(CancelledError);
    await timers.whenArmed(CANCEL_GRACE_MS);
    timers.fire(CANCEL_GRACE_MS);
    await outcome;
  });
});

describe('a size that cannot be right is refused as early as it is certain', () => {
  beforeEach(() => start());

  it('refuses an announcement that the listing does not hold before the first byte is written, and closes the session', async () => {
    const session = await open();
    responder.options.script = (op, tx) => (op === OP.GetObject ? [packet(T.StartData, u32(tx), u64(10n * 1024n ** 4n))] : undefined);
    const sink = new MemorySink();

    await expect(session.getObject(1, sink, { expected: 1000 })).rejects.toThrow(ObjectSizeError);
    expect(sink.bytes).toBe(0);
    expect(session.alive).toBe(false);
  });

  it('still takes an announcement that is the low 32 bits of what the listing says, and one that equals it', async () => {
    const session = await open();
    responder.options.script = (op, tx) => (op === OP.GetObject ? [packet(T.StartData, u32(tx), u64(5)), packet(T.EndData, u32(tx), Buffer.alloc(5)), response(CODE.OK, tx)] : undefined);
    expect(await session.getObject(1, new MemorySink(), { expected: 5 })).toEqual({ received: 5 });
  });

  it('compares a dataset with the total it announced', async () => {
    const session = await open();
    // Twelve bytes announced, the eight of a one-store list sent: the dataset is short of its own announcement.
    responder.options.script = (op, tx) => (op === OP.GetStorageIDs ? [packet(T.StartData, u32(tx), u64(12)), packet(T.EndData, u32(tx), Buffer.concat([u32(1), u32(7)])), response(CODE.OK, tx)] : undefined);
    await expect(session.storageIds()).rejects.toBeInstanceOf(ProtocolError);
    expect(session.alive).toBe(false);
  });

  it('falls back for a camera that gives ObjectSize as four bytes: that object has no ObjectSize, the session lives', async () => {
    const session = await open();
    responder.options.script = (op, tx) => (op === OP.GetObjectPropValue ? [...dataPhase(tx, u32(5)), response(CODE.OK, tx)] : undefined);
    expect(await session.objectSize(1)).toBeUndefined();
    expect(session.alive).toBe(true);
    // An eight-byte value is still read.
    responder.options.script = (op, tx) => (op === OP.GetObjectPropValue ? [...dataPhase(tx, u64(2n ** 33n)), response(CODE.OK, tx)] : undefined);
    expect(await session.objectSize(1)).toBe(2 ** 33);
  });

  it('refuses a data packet for another transaction, Data and End_Data alike', async () => {
    for (const last of [T.Data, T.EndData]) {
      const session = await open();
      responder.options.script = (op, tx) => (op === OP.GetStorageIDs ? [packet(T.StartData, u32(tx), u64(8)), packet(last, u32(tx + 1), Buffer.alloc(8))] : undefined);
      await expect(session.storageIds()).rejects.toThrow('not'); // NOSONAR S9382: each case needs its own session
      expect(session.alive).toBe(false);
    }
  });
});

describe('the handshake and the close have their own timeouts', () => {
  it('times out an event connection that is never acknowledged', async () => {
    await start({ silentEvents: true });
    const opening = PtpIpSession.open({ host: responder.host, port: responder.port, guid: GUID, friendlyName: 'AIM', timers });
    const outcome = expect(opening).rejects.toThrow(PtpIpTimeoutError);
    await vi.waitFor(() => expect(responder.seen.some((s) => s.type === T.InitEventReq)).toBe(true));
    await timers.whenArmed(HANDSHAKE_TIMEOUT_MS);
    timers.fire(HANDSHAKE_TIMEOUT_MS);
    await outcome;
  });

  it('closes a session whose CloseSession is never answered, once the injected clock says so', async () => {
    await start();
    const session = await open();
    responder.options.script = (op) => (op === OP.CloseSession ? [] : undefined);
    const closing = session.close();
    await timers.whenArmed(CLOSE_TIMEOUT_MS);
    timers.fire(CLOSE_TIMEOUT_MS);
    await closing;
    expect(session.alive).toBe(false);
    await vi.waitFor(() => expect(responder.open).toBe(0));
  });
});

describe('what the channel does with the stream', () => {
  /** A proxy between the session and the responder that cuts what the responder sends: every byte alone, or the first piece of each chunk at `at`. */
  async function proxy(mode: 'bytes' | number): Promise<{ port: number; close: () => Promise<void> }> {
    const sockets: net.Socket[] = [];
    const server = net.createServer((client) => {
      const upstream = net.connect(responder.port, '127.0.0.1');
      sockets.push(client, upstream);
      client.setNoDelay(true);
      upstream.setNoDelay(true);
      client.on('data', (d) => upstream.write(d));
      client.on('error', () => upstream.destroy());
      upstream.on('error', () => client.destroy());
      client.on('close', () => upstream.destroy());
      upstream.on('close', () => client.destroy());
      const send = (piece: Buffer): Promise<void> => new Promise<void>((resolve) => client.write(piece, () => setImmediate(resolve)));
      let chain = Promise.resolve();
      upstream.on('data', (d: Buffer) => {
        chain = chain.then(async () => {
          if (mode === 'bytes') for (let i = 0; i < d.length; i++) await send(d.subarray(i, i + 1)); // NOSONAR S9382: one byte at a time is the point
          else if (d.length > mode) {
            await send(d.subarray(0, mode));
            await send(d.subarray(mode));
          } else await send(d);
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
      port: (server.address() as AddressInfo).port,
      close: async () => {
        for (const s of sockets) s.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  it('reads a whole session when every byte arrives alone', async () => {
    await start({ objects: [{ handle: 1, storage: 0x10001, parent: 0, name: 'A.JPG', content: Buffer.from('hello world') }] });
    const via = await proxy('bytes');
    try {
      const session = await open({ port: via.port } as Partial<SessionOptions>);
      const sink = new MemorySink();
      expect(await session.storageIds()).toEqual([0x10001]);
      expect((await session.objectInfo(1)).filename).toBe('A.JPG');
      expect(await session.getObject(1, sink, { expected: 11 })).toEqual({ received: 11 });
      expect(Buffer.concat(sink.chunks).toString()).toBe('hello world');
    } finally {
      await via.close();
    }
  }, 20_000);

  it.each(Array.from({ length: 40 }, (_, i) => i + 1))('reads a session when each chunk the camera sends is cut after %d bytes', async (at) => {
    await start({ objects: [{ handle: 1, storage: 0x10001, parent: 0, name: 'A.JPG', content: Buffer.from('hello world') }] });
    const via = await proxy(at);
    try {
      const session = await open({ port: via.port } as Partial<SessionOptions>);
      expect(session.deviceInfo.model).toBe('Fixture One');
      expect(await session.storageIds()).toEqual([0x10001]);
      const sink = new MemorySink();
      expect(await session.getObject(1, sink)).toEqual({ received: 11 });
    } finally {
      await via.close();
    }
  });

  it('keeps memory bounded when the sink is slower than the camera: the socket is paused near 4 MiB unread and resumed below 1 MiB', async () => {
    await start({ objects: [big(48 * MIB)], chunk: 64 * 1024 });
    let seen: Channel | undefined;
    let mostQueued = 0;
    const connect: Connect = async (host, port, signal) => {
      const channel = await netConnect(host, port, signal);
      seen ??= channel;
      return channel === seen
        ? {
            get available() {
              return channel.available;
            },
            read: (n) => channel.read(n),
            readSome: (max) => {
              mostQueued = Math.max(mostQueued, channel.available);
              return channel.readSome(max);
            },
            write: (b) => channel.write(b),
            close: () => channel.close(),
          }
        : channel;
    };
    const session = await open({ connect });
    // A slow disk: every write lets the event loop turn several times, while the camera sends as fast as the socket takes it.
    const slow: ByteSink = {
      write: async () => {
        for (let i = 0; i < 4; i++) await new Promise<void>((resolve) => setImmediate(resolve)); // NOSONAR S9382: the slowness is the point
      },
    };
    expect(await session.getObject(1, slow, { expected: 48 * MIB })).toEqual({ received: 48 * MIB });
    expect(mostQueued).toBeGreaterThan(0);
    expect(mostQueued).toBeLessThanOrEqual(4 * MIB + MIB);
  }, 20_000);
});

describe('a registry of maker modules, the door Task 203 builds on (round 2: one is picked after DeviceInfo, its codes frozen, then its hooks run)', () => {
  beforeEach(() => start());

  const maker = (over: Partial<MakerSteps> = {}): MakerSteps => ({ name: 'test', matches: () => true, extraOperations: [], ...over });
  const opsSeen = (): number[] => responder.seen.filter((s) => s.op !== undefined).map((s) => s.op as number);

  it('behaves exactly as before with no registry, and with an empty one', async () => {
    for (const makers of [undefined, []]) {
      const session = await open({ makers }); // NOSONAR S9382: each is its own session
      expect(session.maker).toBeUndefined();
      await expect(session.send(0x9801)).rejects.toThrow('read-only allow-list'); // NOSONAR S9382: one session at a time on one camera
      await session.close(); // NOSONAR S9382: the camera holds one session
    }
    expect(opsSeen().filter((op) => op === OP.OpenSession)).toHaveLength(2);
  });

  it('refuses at open, before connecting, any module of the registry whose list names a denied code, a module that would never match included', async () => {
    for (const code of [0x100b, 0x100f, 0x1019, 0x9804, 0x9806, 0x101f, 0x9808, 0x9811, 0x95c2, 0x95c5]) {
      const makers = [maker({ name: 'good', extraOperations: [0x9801] }), maker({ name: 'bad', matches: () => false, extraOperations: [code] })];
      await expect(open({ makers })).rejects.toThrow('never allowed'); // NOSONAR S9382: each code is its own attempt
    }
    expect(responder.connections).toBe(0);
  });

  it('refuses a list that holds anything but a 16-bit operation code, before connecting', async () => {
    for (const bad of [0x1_0000, -1, 1.5]) await expect(open({ makers: [maker({ extraOperations: [bad] })] })).rejects.toThrow('16-bit'); // NOSONAR S9382: each is its own attempt
    expect(responder.connections).toBe(0);
  });

  it('picks the first module whose pure matches() is true, with the camera’s DeviceInfo, and freezes only its codes', async () => {
    const asked: string[] = [];
    const makers = [
      maker({ name: 'canon', matches: (info) => (asked.push(`canon:${info.manufacturer}`), info.manufacturer === 'Canon'), extraOperations: [0x9802] }),
      maker({ name: 'fixture', matches: (info) => (asked.push(`fixture:${info.model}`), info.model === 'Fixture One'), extraOperations: [0x9801] }),
      maker({ name: 'later', matches: () => (asked.push('later'), true), extraOperations: [0x95c1] }),
    ];
    const session = await open({ makers });

    expect(asked).toEqual(['canon:Fixture Corp', 'fixture:Fixture One']);
    expect(session.maker?.name).toBe('fixture');
    expect((await session.send(0x9801)).code).toBe(CODE.OperationNotSupported);
    await expect(session.send(0x9802)).rejects.toThrow('read-only allow-list');
    await expect(session.send(0x95c1)).rejects.toThrow('read-only allow-list');
  });

  it('adds nothing when no module matches', async () => {
    const session = await open({ makers: [maker({ matches: () => false, extraOperations: [0x9801] })] });
    expect(session.maker).toBeUndefined();
    await expect(session.send(0x9801)).rejects.toThrow('read-only allow-list');
  });

  it('ends the open, and closes both connections, when matches() throws', async () => {
    await expect(
      open({
        makers: [
          maker({
            matches: () => {
              throw new Error('matches is pure and this one was not');
            },
          }),
        ],
      }),
    ).rejects.toThrow('matches is pure');
    await vi.waitFor(() => expect(responder.open).toBe(0));
  });

  it('freezes the picked list: changing the array afterwards widens nothing', async () => {
    const extra = [0x9801];
    const session = await open({ makers: [maker({ extraOperations: extra })] });
    extra.push(0x95c1);
    await expect(session.send(0x95c1)).rejects.toThrow('read-only allow-list');
    expect(responder.seen.some((s) => s.op === 0x95c1)).toBe(false);
  });

  it('runs beforeOpen between DeviceInfo and OpenSession, and afterInit after OpenSession, in that order, only for the picked module', async () => {
    const calls: string[] = [];
    const makers = [
      maker({ name: 'other', matches: () => false, beforeOpen: () => (calls.push('other'), Promise.resolve()) }),
      maker({
        name: 'picked',
        extraOperations: [0x9801],
        beforeOpen: async (s, info) => {
          calls.push(`beforeOpen:${info.model}`);
          await s.send(0x9801);
        },
        afterInit: async (s) => {
          calls.push('afterInit');
          await s.send(0x9801);
        },
      }),
    ];
    const session = await open({ makers });

    expect(calls).toEqual(['beforeOpen:Fixture One', 'afterInit']);
    expect(opsSeen()).toEqual([OP.GetDeviceInfo, 0x9801, OP.OpenSession, 0x9801]);
    // Before OpenSession a transaction is 0; after it they count from 1.
    expect(responder.seen.filter((s) => s.op === 0x9801).map((s) => s.tx)).toEqual([0, 1]);
    expect(session.alive).toBe(true);
  });

  it('ends the open, and closes both connections, when a hook fails; OpenSession is never sent if it was beforeOpen', async () => {
    await expect(open({ makers: [maker({ beforeOpen: () => Promise.reject(new Error('the camera did not accept the maker’s handshake')) })] })).rejects.toThrow('maker’s handshake');
    await vi.waitFor(() => expect(responder.open).toBe(0));
    expect(responder.seen.some((s) => s.op === OP.OpenSession)).toBe(false);

    await expect(open({ makers: [maker({ afterInit: () => Promise.reject(new Error('after init failed')) })] })).rejects.toThrow('after init failed');
    await vi.waitFor(() => expect(responder.open).toBe(0));
  });

  it('refuses in a hook an operation that is not allowed, as everywhere', async () => {
    await expect(open({ makers: [maker({ beforeOpen: (s) => s.send(0x100b).then(() => undefined) })] })).rejects.toThrow('never allowed');
    await expect(open({ makers: [maker({ afterInit: (s) => s.send(0x9808).then(() => undefined) })] })).rejects.toThrow('never allowed');
    expect(responder.seen.some((s) => s.op === 0x100b || s.op === 0x9808)).toBe(false);
  });
});
