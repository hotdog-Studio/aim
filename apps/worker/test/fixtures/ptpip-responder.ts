import { crc32 } from 'node:zlib';
import net from 'node:net';
import type { AddressInfo } from 'node:net';

/*
 * A PTP/IP responder (a "camera") for the tests of the PTP/IP client (Task 202): a real TCP server on 127.0.0.1 and an ephemeral port,
 * speaking the init handshake on two connections and answering PTP operations. It is written from the PTP/IP packet layouts and the PTP
 * datasets as the public descriptions give them (the gPhoto project's PTP/IP notes, the packet-type table of Wireshark's `ptpip`
 * dissector, the PTP dataset listings of the public MTP/PTP headers) and shares NO code with the client: its own encoders, its own
 * constants. A responder that mirrored the client's bugs would prove nothing.
 *
 * It records every packet and operation it receives (`seen`), so a test can prove that a forbidden operation never reached it. A test
 * that needs a camera to misbehave scripts the answer to an operation (`script`) with raw packets of its own making, or sets one of
 * the behaviour fields. Nothing here listens on anything but the loopback interface.
 *
 * Layouts (little-endian; a packet's length covers its 8-byte header):
 *   header 4+4 (length, type) | 1 InitCmdReq: guid16, name UCS-2 NUL-terminated, u32 version | 2 InitCmdAck: u32 connection, guid16, name, u32 version
 *   3 InitEventReq: u32 connection | 4 InitEventAck | 5 InitFail: u32 reason | 6 OpReq: u32 dataphase, u16 op, u32 tx, params | 7 OpResp: u16 code, u32 tx, params
 *   8 Event: u16 code, u32 tx, params | 9 StartData: u32 tx, u64 total | 10 Data: u32 tx, bytes | 11 Cancel: u32 tx | 12 EndData: u32 tx, bytes | 13/14 Probe
 */

export const T = {
  InitCmdReq: 1,
  InitCmdAck: 2,
  InitEventReq: 3,
  InitEventAck: 4,
  InitFail: 5,
  OpReq: 6,
  OpResp: 7,
  Event: 8,
  StartData: 9,
  Data: 10,
  Cancel: 11,
  EndData: 12,
  ProbeReq: 13,
  ProbeResp: 14,
} as const;

export const CODE = {
  OK: 0x2001,
  OperationNotSupported: 0x2005,
  InvalidObjectHandle: 0x2009,
  StoreNotAvailable: 0x2013,
  DeviceBusy: 0x2019,
  SessionAlreadyOpen: 0x201e,
  TransactionCancelled: 0x201f,
  ObjectPropNotSupported: 0xa80a,
} as const;

export const ALL_ONES_32 = 0xffffffff;
const BLOCK = 1024 * 1024;
const MIB_WINDOW = Buffer.alloc(2 * BLOCK);
for (let i = 0; i < MIB_WINDOW.length; i++) MIB_WINDOW[i] = (i * 131 + 17) & 0xff;

/** The bytes of an object's content at `offset`, at most one MiB: a repeating pattern, a view into one shared block (nothing is allocated). */
export const patternBytes = (offset: number, length: number): Buffer => MIB_WINDOW.subarray(offset % BLOCK, (offset % BLOCK) + Math.min(length, BLOCK));

export const u16 = (n: number): Buffer => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
};
export const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
};
export const u64 = (n: number | bigint): Buffer => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};

/** A whole packet. */
export function packet(type: number, ...payload: Buffer[]): Buffer {
  const body = Buffer.concat(payload);
  return Buffer.concat([u32(8 + body.length), u32(type), body]);
}

/** The 12 bytes that start a data packet whose `length` payload bytes are written separately. */
const dataHeader = (type: number, tx: number, length: number): Buffer => Buffer.concat([u32(12 + length), u32(type), u32(tx)]);

/** A PTP string: u8 count with the NUL, then UCS-2. */
export const ptpString = (s: string): Buffer => (s === '' ? Buffer.from([0]) : Buffer.concat([Buffer.from([s.length + 1]), Buffer.from(`${s}\0`, 'utf16le')]));
const ptpArray16 = (items: readonly number[]): Buffer => Buffer.concat([u32(items.length), ...items.map(u16)]);
const ptpArray32 = (items: readonly number[]): Buffer => Buffer.concat([u32(items.length), ...items.map(u32)]);

export const response = (code: number, tx: number, ...params: number[]): Buffer => packet(T.OpResp, u16(code), u32(tx), ...params.map(u32));

/** A data phase: StartData, then the data in packets of `chunk` bytes, the last of them an EndData. */
export function dataPhase(tx: number, data: Buffer, chunk = 4096): Buffer[] {
  const out = [packet(T.StartData, u32(tx), u64(data.length))];
  for (let at = 0; at < data.length || at === 0; at += chunk) {
    const last = at + chunk >= data.length;
    out.push(packet(last ? T.EndData : T.Data, u32(tx), data.subarray(at, at + chunk)));
    if (last) break;
  }
  return out;
}

export interface Obj {
  handle: number;
  storage: number;
  /** 0: the root of the store. */
  parent: number;
  name: string;
  folder?: boolean;
  /** Bytes; a bigint or a number beyond 2^32 makes a large object whose content is the pattern, never held. */
  size?: number | bigint;
  /** The content when it is small and special; otherwise the pattern of `size` bytes. */
  content?: Buffer;
  captureDate?: string;
  modificationDate?: string;
  /** What ObjectInfo says the size is (32 bits), whatever the content: a camera that says all ones, or lies. */
  size32?: number;
}

export interface ResponderOptions {
  manufacturer?: string;
  model?: string;
  serial?: string;
  /** Operations the camera lists as supported; default every operation the client may send. */
  operations?: number[];
  storages?: Array<{ id: number; label: string; available?: boolean }>;
  objects?: Obj[];
  /** Answer the init handshake with Init_Fail and this reason. */
  initFail?: number;
  /** Answer OpenSession with this response code. */
  openSession?: number;
  /** Send object data in packets of this size (at most 1 MiB); default 8192. */
  chunk?: number;
  /** A camera that answers 0 ("every object") with the objects at the root only, as some do: the client must walk the folders. */
  rootOnlyForZero?: boolean;
  /** Never acknowledge the event connection (a camera that stalls half way through the handshake). */
  silentEvents?: boolean;
  /** Offer the ObjectSize property (0xDC04) with the full 64-bit size; default true. */
  objectSizeProperty?: boolean;
  /** For an object of 4 GiB or more, report ObjectInfo's size as its low 32 bits instead of all ones. */
  truncateSize32?: boolean;
  /** Keep streaming after a Cancel packet instead of ending the transaction. */
  ignoreCancel?: boolean;
  /** Compute the CRC-32 and the byte count of what is sent for each GetObject (`digests`). */
  digest?: boolean;
  /** Replace the answer to an operation with raw packets (undefined: answer as usual); an empty array: answer nothing at all. */
  script?: (op: number, tx: number, params: number[], ctx: { socket: net.Socket }) => Buffer[] | undefined;
  /** Called on each chunk of a GetObject before it is sent (a test cancels or counts here). */
  onChunk?: (handle: number, sent: number) => void | Promise<void>;
}

export interface Seen {
  type: number;
  /** For an operation request: its code, transaction and parameters. */
  op?: number;
  tx?: number;
  params?: number[];
  /** For an init request: the initiator's GUID (hex) and name. */
  guid?: string;
  name?: string;
  channel: 'command' | 'event';
}

export interface Responder {
  readonly host: string;
  readonly port: number;
  readonly address: string;
  options: ResponderOptions;
  readonly seen: Seen[];
  readonly digests: Array<{ handle: number; bytes: number; crc: number }>;
  readonly connections: number;
  /** Open sockets right now. */
  readonly open: number;
  /** Send raw packets on the event connection (a camera announcing something, or misbehaving there). */
  emit(...packets: Buffer[]): Promise<void>;
  /** Close the event connections only. */
  closeEvents(): void;
  /** Destroy every connection (the camera is switched off). */
  hangUp(): void;
  close(): Promise<void>;
}

const DEFAULT_OPS = [0x1001, 0x1002, 0x1003, 0x1004, 0x1005, 0x1007, 0x1008, 0x1009, 0x9803];

/** A PTP date in the form cameras give: wall-clock text. */
export const ptpDate = (y: number, mo: number, d: number, h: number, mi: number, s: number, suffix = ''): string =>
  `${String(y).padStart(4, '0')}${String(mo).padStart(2, '0')}${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}${String(mi).padStart(2, '0')}${String(s).padStart(2, '0')}${suffix}`;

export function startResponder(initial: ResponderOptions = {}): Promise<Responder> {
  const options: ResponderOptions = initial;
  const seen: Seen[] = [];
  const digests: Responder['digests'] = [];
  const sockets = new Set<net.Socket>();
  const commandByConnection = new Map<number, net.Socket>();
  const eventSockets = new Set<net.Socket>();
  const cancelled = new Set<number>();
  let nextConnection = 1;
  let connections = 0;
  /** The command connection that holds the session: a camera has one at a time, and it ends with its connection. */
  let sessionHolder: net.Socket | undefined;

  const objects = (): Obj[] => options.objects ?? [];
  const find = (handle: number): Obj | undefined => objects().find((o) => o.handle === handle);
  const sizeOf = (o: Obj): bigint => BigInt(o.content?.length ?? o.size ?? 0);

  const deviceInfo = (): Buffer =>
    Buffer.concat([
      u16(100),
      u32(0),
      u16(0),
      ptpString(''),
      u16(0),
      ptpArray16(options.operations ?? DEFAULT_OPS),
      ptpArray16([]),
      ptpArray16([]),
      ptpArray16([]),
      ptpArray16([0x3801]),
      ptpString(options.manufacturer ?? 'Fixture Corp'),
      ptpString(options.model ?? 'Fixture One'),
      ptpString('1.0'),
      ptpString(options.serial ?? 'SN0001'),
    ]);

  const storageInfo = (label: string): Buffer =>
    Buffer.concat([u16(4), u16(2), u16(0), u64(64n * 1024n ** 3n), u64(32n * 1024n ** 3n), u32(ALL_ONES_32), ptpString(label), ptpString(label)]);

  /** ObjectInfo's 32-bit size: the size itself, or for 4 GiB and more all ones (or the low 32 bits for a camera that truncates). */
  const size32Of = (size: bigint): number => {
    if (size < 2n ** 32n) return Number(size);
    return options.truncateSize32 === true ? Number(size & 0xffffffffn) : ALL_ONES_32;
  };

  const objectInfo = (o: Obj): Buffer => {
    const size = sizeOf(o);
    const size32 = size32Of(size);
    return Buffer.concat([
      u32(o.storage),
      u16(o.folder === true ? 0x3001 : 0x3801),
      u16(0),
      u32(o.folder === true ? (o.size32 ?? 0) : (o.size32 ?? size32)),
      u16(0),
      u32(0),
      u32(0),
      u32(0),
      u32(0),
      u32(0),
      u32(0),
      u32(o.parent),
      u16(o.folder === true ? 1 : 0),
      u32(0),
      u32(0),
      ptpString(o.name),
      ptpString(o.captureDate ?? ''),
      ptpString(o.modificationDate ?? ''),
      ptpString(''),
    ]);
  };

  /** Resolves when the socket can take more, or is gone: one listener each, removed after. */
  const drained = (socket: net.Socket): Promise<void> =>
    new Promise<void>((resolve) => {
      const done = (): void => {
        socket.off('drain', done);
        socket.off('close', done);
        resolve();
      };
      socket.on('drain', done);
      socket.on('close', done);
    });

  const write = async (socket: net.Socket, buffers: Buffer[]): Promise<void> => {
    for (const b of buffers) {
      if (socket.destroyed) return;
      if (!socket.write(b)) await drained(socket); // NOSONAR S9382: backpressure
    }
  };

  async function streamObject(socket: net.Socket, tx: number, o: Obj): Promise<void> {
    const total = sizeOf(o);
    const chunk = Math.min(options.chunk ?? 8192, BLOCK);
    await write(socket, [packet(T.StartData, u32(tx), u64(total))]);
    let sent = 0n;
    let crc = 0;
    let bytes = 0;
    while (sent < total || sent === 0n) {
      if (cancelled.has(tx) && options.ignoreCancel !== true) {
        await write(socket, [response(CODE.TransactionCancelled, tx)]);
        return;
      }
      const n = Number(total - sent < BigInt(chunk) ? total - sent : BigInt(chunk));
      const data = o.content === undefined ? patternBytes(Number(sent % BigInt(BLOCK)), n) : o.content.subarray(Number(sent), Number(sent) + n);
      sent += BigInt(n);
      if (options.digest === true) {
        crc = crc32(data, crc);
        bytes += data.length;
      }
      await options.onChunk?.(o.handle, Number(sent));
      // Header and bytes are written apart: a copy of every megabyte into one buffer would cost more than the transfer.
      await write(socket, [dataHeader(sent >= total ? T.EndData : T.Data, tx, data.length), data]);
      // Let the Cancel packet in between chunks be read.
      await new Promise<void>((resolve) => setImmediate(resolve)); // NOSONAR S9382: yield between chunks
      if (sent >= total) break;
    }
    if (options.digest === true) digests.push({ handle: o.handle, bytes, crc });
    await write(socket, [response(CODE.OK, tx)]);
  }

  async function answer(socket: net.Socket, op: number, tx: number, params: number[]): Promise<void> {
    const scripted = options.script?.(op, tx, params, { socket });
    if (scripted !== undefined) return write(socket, scripted);
    switch (op) {
      case 0x1001:
        return write(socket, [...dataPhase(tx, deviceInfo()), response(CODE.OK, tx)]);
      case 0x1002:
        if (options.openSession !== undefined) return write(socket, [response(options.openSession, tx)]);
        if (sessionHolder !== undefined && !sessionHolder.destroyed) return write(socket, [response(CODE.SessionAlreadyOpen, tx, params[0] ?? 0)]);
        sessionHolder = socket;
        return write(socket, [response(CODE.OK, tx)]);
      case 0x1003:
        if (sessionHolder === socket) sessionHolder = undefined;
        return write(socket, [response(CODE.OK, tx)]);
      case 0x1004:
        return write(socket, [...dataPhase(tx, ptpArray32((options.storages ?? [{ id: 0x10001, label: 'Card' }]).map((s) => s.id))), response(CODE.OK, tx)]);
      case 0x1005: {
        const store = (options.storages ?? [{ id: 0x10001, label: 'Card' }]).find((s) => s.id === params[0]);
        if (store === undefined || store.available === false) return write(socket, [response(CODE.StoreNotAvailable, tx)]);
        return write(socket, [...dataPhase(tx, storageInfo(store.label)), response(CODE.OK, tx)]);
      }
      default:
        return answerObjects(socket, op, tx, params);
    }
  }

  /** The operations about objects. */
  async function answerObjects(socket: net.Socket, op: number, tx: number, params: number[]): Promise<void> {
    switch (op) {
      case 0x1007: {
        // StorageID all-ones: every store; ObjectFormatCode 0: every format; the association: 0 every object whatever its parent,
        // all-ones only the objects at the root, a handle the children of that association (PTP's parameter table for GetObjectHandles).
        const [storage, , assoc] = params;
        const root = assoc === ALL_ONES_32 || (assoc === 0 && options.rootOnlyForZero === true);
        const handles = objects()
          .filter((o) => (storage === ALL_ONES_32 || o.storage === storage) && (root ? o.parent === 0 : assoc === 0 || o.parent === assoc))
          .map((o) => o.handle);
        return write(socket, [...dataPhase(tx, ptpArray32(handles)), response(CODE.OK, tx)]);
      }
      case 0x1008: {
        const o = find(params[0] ?? -1);
        return write(socket, o === undefined ? [response(CODE.InvalidObjectHandle, tx)] : [...dataPhase(tx, objectInfo(o)), response(CODE.OK, tx)]);
      }
      case 0x9803: {
        const o = find(params[0] ?? -1);
        if (o === undefined) return write(socket, [response(CODE.InvalidObjectHandle, tx)]);
        if (params[1] !== 0xdc04 || options.objectSizeProperty === false) return write(socket, [response(CODE.ObjectPropNotSupported, tx)]);
        return write(socket, [...dataPhase(tx, u64(sizeOf(o))), response(CODE.OK, tx)]);
      }
      case 0x1009: {
        const o = find(params[0] ?? -1);
        if (o === undefined || o.folder === true) return write(socket, [response(CODE.InvalidObjectHandle, tx)]);
        return streamObject(socket, tx, o);
      }
      default:
        return write(socket, [response(CODE.OperationNotSupported, tx)]);
    }
  }

  /** Init_Command_Request: record who asked, then fail or acknowledge. */
  function onInit(socket: net.Socket, payload: Buffer, owner: { connection: number }): void {
    let end = 16;
    while (end + 2 <= payload.length && payload.readUInt16LE(end) !== 0) end += 2;
    seen.push({ type: T.InitCmdReq, guid: payload.subarray(0, 16).toString('hex'), name: payload.subarray(16, end).toString('utf16le'), channel: 'command' });
    if (options.initFail !== undefined) {
      void write(socket, [packet(T.InitFail, u32(options.initFail))]).then(() => socket.end());
      return;
    }
    owner.connection = nextConnection++;
    commandByConnection.set(owner.connection, socket);
    void write(socket, [packet(T.InitCmdAck, u32(owner.connection), Buffer.alloc(16, 0xab), Buffer.from('Fixture\0', 'utf16le'), u32(0x10000))]);
  }

  function onPacket(socket: net.Socket, channel: 'command' | 'event', type: number, payload: Buffer, owner: { connection: number }): void {
    if (type === T.InitCmdReq) {
      onInit(socket, payload, owner);
    } else if (type === T.InitEventReq) {
      seen.push({ type, channel });
      eventSockets.add(socket);
      if (options.silentEvents === true) return;
      void write(socket, [packet(T.InitEventAck)]);
    } else if (type === T.OpReq) {
      const op = payload.readUInt16LE(4);
      const tx = payload.readUInt32LE(6);
      const params = Array.from({ length: (payload.length - 10) / 4 }, (_, i) => payload.readUInt32LE(10 + i * 4));
      seen.push({ type, op, tx, params, channel });
      void answer(socket, op, tx, params);
    } else if (type === T.Cancel) {
      seen.push({ type, tx: payload.readUInt32LE(0), channel });
      cancelled.add(payload.readUInt32LE(0));
    } else if (type === T.ProbeReq) {
      seen.push({ type, channel });
      void write(socket, [packet(T.ProbeResp)]);
    } else {
      seen.push({ type, channel });
    }
  }

  function serve(socket: net.Socket): void {
    connections++;
    sockets.add(socket);
    socket.setNoDelay(true);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    let buffered = Buffer.alloc(0);
    let channel: 'command' | 'event' = 'command';
    const owner = { connection: 0 };
    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 8) {
        const length = buffered.readUInt32LE(0);
        if (length < 8 || length > 1024 * 1024) return void socket.destroy();
        if (buffered.length < length) return;
        const type = buffered.readUInt32LE(4);
        const payload = buffered.subarray(8, length);
        buffered = buffered.subarray(length);
        if (type === T.InitEventReq) channel = 'event';
        onPacket(socket, channel, type, payload, owner);
      }
    });
  }

  return new Promise<Responder>((resolve, reject) => {
    const server = net.createServer(serve);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        host: '127.0.0.1',
        port,
        address: `127.0.0.1:${port}`,
        options,
        seen,
        digests,
        get connections() {
          return connections;
        },
        get open() {
          return sockets.size;
        },
        async emit(...packets) {
          for (const s of eventSockets) await write(s, packets); // NOSONAR S9382: in order
        },
        closeEvents() {
          for (const s of eventSockets) s.destroy();
        },
        hangUp() {
          for (const s of sockets) s.destroy();
        },
        close() {
          for (const s of sockets) s.destroy();
          return new Promise<void>((done) => server.close(() => done()));
        },
      });
    });
  });
}
