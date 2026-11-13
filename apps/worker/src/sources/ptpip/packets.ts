/*
 * PTP/IP packets and the PTP datasets that travel in them (design §8.2, Task 202). Everything here is written from the public
 * descriptions of the protocol: the PTP/IP framing (CIPA DC-005, as described by the gPhoto project's PTP/IP notes and the packet
 * type table of Wireshark's `ptpip` dissector) and the PTP datasets of ISO 15740 (as the public MTP/PTP header listings give
 * them). No code was copied from libgphoto2 or any other project.
 *
 * EVERYTHING A CAMERA SENDS IS HOSTILE INPUT. Every decoder here bounds each length and count BEFORE it allocates or loops, and
 * throws `ProtocolError` for anything malformed; nothing returns a half-read value. A `ProtocolError` ends the session that met it.
 *
 * Layouts (all integers little-endian; a packet's length covers its own 8-byte header):
 *   header            u32 length, u32 type
 *   Init_Command_Request (1)   16-byte GUID, name as NUL-terminated UCS-2, u32 protocol version
 *   Init_Command_Ack (2)       u32 connection number, 16-byte GUID, name as NUL-terminated UCS-2, [u32 protocol version]
 *   Init_Event_Request (3)     u32 connection number
 *   Init_Event_Ack (4)         no payload
 *   Init_Fail (5)              u32 reason
 *   Operation_Request (6)      u32 data phase info (1 = no data or data from the responder), u16 operation, u32 transaction, up to 5 u32
 *   Operation_Response (7)     u16 response code, u32 transaction, up to 5 u32
 *   Event (8)                  u16 event code, u32 transaction, up to 3 u32
 *   Start_Data_Packet (9)      u32 transaction, u64 total data length (all ones: not known)
 *   Data_Packet (10)           u32 transaction, payload
 *   Cancel_Transaction (11)    u32 transaction
 *   End_Data_Packet (12)       u32 transaction, payload (the last of the data phase)
 *   Probe_Request (13), Probe_Response (14)   no payload
 * A PTP string is a u8 count of UCS-2 characters including the terminating NUL (0: empty, nothing follows); a PTP array is a u32
 * count and that many elements.
 */

/** What every camera sends is checked against these; a camera that exceeds one is not speaking PTP/IP. */
export class ProtocolError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ProtocolError';
  }
}

export const DEFAULT_PORT = 15_740;
/** PTP/IP version 1.0, as the Init packets carry it. */
export const PROTOCOL_VERSION = 0x00010000;

/** The PTP/IP packet types. */
export const PACKET = {
  InitCommandRequest: 1,
  InitCommandAck: 2,
  InitEventRequest: 3,
  InitEventAck: 4,
  InitFail: 5,
  OperationRequest: 6,
  OperationResponse: 7,
  Event: 8,
  StartData: 9,
  Data: 10,
  Cancel: 11,
  EndData: 12,
  ProbeRequest: 13,
  ProbeResponse: 14,
} as const;

/**
 * THE ALLOW-LIST. AIM reads a camera and never writes to it: these nine operations are the only ones this client can send, and
 * `assertAllowed` refuses any other code before a byte leaves (the session's `send` and `encodeOperationRequest` both ask). The
 * session has no code path that sends a data phase, so no operation with data from the initiator exists at all. A maker's own
 * connection steps (Task 203) bring their own list in their own module; nothing else in `ptpip/` may name an operation code.
 */
export const OP = {
  GetDeviceInfo: 0x1001,
  OpenSession: 0x1002,
  CloseSession: 0x1003,
  GetStorageIDs: 0x1004,
  GetStorageInfo: 0x1005,
  GetObjectHandles: 0x1007,
  GetObjectInfo: 0x1008,
  GetObject: 0x1009,
  GetObjectPropValue: 0x9803,
} as const;

export const ALLOWED_OPERATIONS: ReadonlySet<number> = new Set(Object.values(OP));

/**
 * THE DENY-LIST. Operations that write to, delete from, format, move, reset or configure a camera: the standard range 0x100a-0x101f (DeleteObject,
 * SendObjectInfo, SendObject, FormatStore, ResetDevice, SetDevicePropValue, MoveObject, CopyObject and their neighbours), 0x9804-0x9806 (the
 * property-setting operations of the object-property group), 0x9808 (SendObjectPropList) and 0x9811 (SetObjectReferences) of the MTP extension, and
 * 0x95c2-0x95c5 (SendPartialObject, TruncateObject, BeginEditObject, EndEditObject: Android's in-place editing operations). The meanings of the
 * last six are those the public MTP operation tables give (the Android File Transfer operation-code header, Microsoft's MTP documentation, AOSP's
 * MtpServer commit that added the edit operations); a code whose meaning cannot be confirmed is denied, so the list errs towards refusing. It is checked before anything else, so a maker module's own operation list (Task
 * 203) can never name one of these: the session refuses such a list at open, and `assertAllowed` refuses the code whatever list it is given.
 */
export function isDeniedOperation(operation: number): boolean {
  return (operation >= 0x100a && operation <= 0x101f) || (operation >= 0x9804 && operation <= 0x9806) || operation === 0x9808 || operation === 0x9811 || (operation >= 0x95c2 && operation <= 0x95c5);
}

const hexOf = (operation: number): string => `0x${operation.toString(16).padStart(4, '0')}`;

/**
 * Throws before anything is encoded or sent: the code must not be on the deny-list, and must be one of the nine of `ALLOWED_OPERATIONS` or in
 * the `extra` set a maker module declared when the session opened.
 */
export function assertAllowed(operation: number, extra?: ReadonlySet<number>): void {
  if (isDeniedOperation(operation)) {
    throw new Error(`PTP operation ${hexOf(operation)} is never allowed: it is on the deny-list of operations that write to a camera, and not on the read-only allow-list`);
  }
  if (!ALLOWED_OPERATIONS.has(operation) && extra?.has(operation) !== true) {
    throw new Error(`PTP operation ${hexOf(operation)} is not on the read-only allow-list; AIM never writes to a camera`);
  }
}

/** The PTP response codes this client reads. */
export const RC = {
  OK: 0x2001,
  GeneralError: 0x2002,
  SessionNotOpen: 0x2003,
  InvalidObjectHandle: 0x2009,
  StoreNotAvailable: 0x2013,
  DeviceBusy: 0x2019,
  SessionAlreadyOpen: 0x201e,
  TransactionCancelled: 0x201f,
} as const;

/** The ObjectSize property (64-bit), which GetObjectPropValue reads where the camera offers it. */
export const OBJECT_SIZE_PROPERTY = 0xdc04;
/** ObjectFormat of an association (a folder). */
export const FORMAT_ASSOCIATION = 0x3001;

/** Init_Fail reasons as the specification names them; any other value is reported as unspecified. */
export const INIT_FAIL_BUSY = 2;

// ---- bounds ---------------------------------------------------------------------------------------------------------------

export const HEADER_BYTES = 8;
/** A PTP string is at most 255 characters, the NUL included; a name in an Init packet has no length byte, so it is capped the same. */
export const MAX_STRING_CHARS = 255;
const INIT_PACKET_MAX = HEADER_BYTES + 4 + 16 + (MAX_STRING_CHARS + 1) * 2 + 4;
/** The greatest length (header included) of each packet type that is read whole; the data packets are streamed and have none. */
const MAX_PACKET_BYTES: ReadonlyMap<number, number> = new Map([
  [PACKET.InitCommandRequest, INIT_PACKET_MAX],
  [PACKET.InitCommandAck, INIT_PACKET_MAX],
  [PACKET.InitEventRequest, HEADER_BYTES + 4],
  [PACKET.InitEventAck, HEADER_BYTES],
  [PACKET.InitFail, HEADER_BYTES + 4],
  [PACKET.OperationRequest, HEADER_BYTES + 4 + 2 + 4 + 5 * 4],
  [PACKET.OperationResponse, HEADER_BYTES + 2 + 4 + 5 * 4],
  [PACKET.Event, HEADER_BYTES + 2 + 4 + 3 * 4],
  [PACKET.StartData, HEADER_BYTES + 4 + 8],
  [PACKET.Cancel, HEADER_BYTES + 4],
  [PACKET.ProbeRequest, HEADER_BYTES],
  [PACKET.ProbeResponse, HEADER_BYTES],
]);
/** A data packet's header (length, type) and its transaction id. */
export const DATA_HEADER_BYTES = HEADER_BYTES + 4;

/** Elements in one of DeviceInfo's u16 arrays (a camera offers some hundreds). */
export const MAX_ARRAY_ELEMENTS = 2 ** 12;
export const MAX_STORES = 16;
export const MAX_HANDLES_PER_STORE = 100_000;
/** The dataset sizes a data phase may hold, checked against the announced total and against the bytes as they arrive. */
export const MAX_DEVICE_INFO_BYTES = 128 * 1024;
export const MAX_STORE_LIST_BYTES = 4 + MAX_STORES * 4;
export const MAX_STORE_INFO_BYTES = 16 * 1024;
export const MAX_HANDLE_LIST_BYTES = 4 + MAX_HANDLES_PER_STORE * 4;
export const MAX_OBJECT_INFO_BYTES = 16 * 1024;
export const OBJECT_SIZE_BYTES = 8;
/** No object is larger than this (16 TiB); a length above it is no length. */
export const MAX_OBJECT_BYTES = 2 ** 44;
/** ObjectInfo's 32-bit size field says "bigger than I can say" with all ones. */
export const OBJECT_SIZE_UNKNOWN_32 = 0xffffffff;

const UNKNOWN_TOTAL = (1n << 64n) - 1n;
const GUID_BYTES = 16;

// ---- framing --------------------------------------------------------------------------------------------------------------

export interface Header {
  length: number;
  type: number;
}

const KNOWN_TYPES: ReadonlySet<number> = new Set(Object.values(PACKET));

/**
 * The header of a packet, judged against what that type may be: a length under the header's own, an unknown type, a length over the
 * type's cap, and a data packet too short to hold its transaction id are all refused before any payload is read.
 */
export function decodeHeader(bytes: Uint8Array): Header {
  if (bytes.length < HEADER_BYTES) throw new ProtocolError(`truncated packet header (${bytes.length} of ${HEADER_BYTES} bytes)`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const length = view.getUint32(0, true);
  const type = view.getUint32(4, true);
  if (!KNOWN_TYPES.has(type)) throw new ProtocolError(`unknown packet type ${type}`);
  if (length < HEADER_BYTES) throw new ProtocolError(`packet length ${length} is shorter than its own header`);
  const cap = MAX_PACKET_BYTES.get(type);
  if (cap !== undefined && length > cap) throw new ProtocolError(`packet type ${type} claims ${length} bytes, more than the ${cap} it may hold`);
  if ((type === PACKET.Data || type === PACKET.EndData) && length < DATA_HEADER_BYTES) throw new ProtocolError('data packet too short for its transaction id');
  return { length, type };
}

/** The payload length of a packet read whole. */
export const payloadLength = (header: Header): number => header.length - HEADER_BYTES;

function packet(type: number, payload: Uint8Array): Buffer {
  const out = Buffer.alloc(HEADER_BYTES + payload.length);
  out.writeUInt32LE(out.length, 0);
  out.writeUInt32LE(type, 4);
  out.set(payload, HEADER_BYTES);
  return out;
}

const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
};

/** A name as the Init packets carry it: UCS-2, NUL-terminated, at most 255 characters before the NUL. */
function encodeName(name: string): Buffer {
  const text = name.slice(0, MAX_STRING_CHARS);
  return Buffer.concat([Buffer.from(text, 'utf16le'), Buffer.alloc(2)]);
}

export function encodeInitCommandRequest(guid: Uint8Array, friendlyName: string): Buffer {
  if (guid.length !== GUID_BYTES) throw new Error('an initiator GUID is 16 bytes');
  return packet(PACKET.InitCommandRequest, Buffer.concat([guid, encodeName(friendlyName), u32(PROTOCOL_VERSION)]));
}

export const encodeInitEventRequest = (connection: number): Buffer => packet(PACKET.InitEventRequest, u32(connection));
export const encodeCancel = (transaction: number): Buffer => packet(PACKET.Cancel, u32(transaction));
export const encodeProbeResponse = (): Buffer => packet(PACKET.ProbeResponse, Buffer.alloc(0));

/** An Operation_Request for an operation on the allow-list; the data phase info is always 1 (no data from the initiator). */
export function encodeOperationRequest(operation: number, transaction: number, params: readonly number[], extra?: ReadonlySet<number>): Buffer {
  assertAllowed(operation, extra);
  if (params.length > 5) throw new Error('a PTP operation takes at most five parameters');
  const head = Buffer.alloc(10);
  head.writeUInt32LE(1, 0);
  head.writeUInt16LE(operation, 4);
  head.writeUInt32LE(transaction >>> 0, 6);
  return packet(PACKET.OperationRequest, Buffer.concat([head, ...params.map((p) => u32(p))]));
}

// ---- reading --------------------------------------------------------------------------------------------------------------

/** A bounds-checked reader over one packet's payload or one dataset: reading past its end is a ProtocolError, never a short value. */
export class Cursor {
  private offset = 0;
  private readonly view: DataView;
  private readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get remaining(): number {
    return this.bytes.length - this.offset;
  }

  private take(n: number, what: string): number {
    if (n > this.remaining) throw new ProtocolError(`truncated ${what}`);
    const at = this.offset;
    this.offset += n;
    return at;
  }

  u8(what = 'byte'): number {
    return this.view.getUint8(this.take(1, what));
  }

  u16(what = 'u16'): number {
    return this.view.getUint16(this.take(2, what), true);
  }

  u32(what = 'u32'): number {
    return this.view.getUint32(this.take(4, what), true);
  }

  u64(what = 'u64'): bigint {
    return this.view.getBigUint64(this.take(8, what), true);
  }

  raw(n: number, what: string): Uint8Array {
    const at = this.take(n, what);
    return this.bytes.subarray(at, at + n);
  }

  /** A PTP string: u8 count including the NUL, UCS-2 characters, the last of them NUL and none before it; well-formed UTF-16. */
  string(what = 'string'): string {
    const count = this.u8(what);
    if (count === 0) return '';
    const text = Buffer.from(this.raw(count * 2, what)).toString('utf16le');
    if (!text.endsWith('\0') || text.slice(0, -1).includes('\0')) throw new ProtocolError(`${what} is not NUL-terminated once`);
    const value = text.slice(0, -1);
    if (!value.isWellFormed()) throw new ProtocolError(`${what} is not valid UTF-16`);
    return value;
  }

  /** A NUL-terminated UCS-2 string with no length byte (an Init packet's name), at most 255 characters before the NUL. */
  terminatedString(what: string): string {
    const chars: number[] = [];
    for (;;) {
      const unit = this.u16(what);
      if (unit === 0) break;
      if (chars.length >= MAX_STRING_CHARS) throw new ProtocolError(`${what} is longer than ${MAX_STRING_CHARS} characters`);
      chars.push(unit);
    }
    const value = String.fromCodePoint(...chars);
    if (!value.isWellFormed()) throw new ProtocolError(`${what} is not valid UTF-16`);
    return value;
  }

  /** A PTP array of u16, its count checked against `max` and against the bytes left BEFORE anything is read. */
  u16Array(max: number, what: string): number[] {
    const count = this.u32(`${what} count`);
    if (count > max) throw new ProtocolError(`${what} claims ${count} elements, more than ${max}`);
    if (count * 2 > this.remaining) throw new ProtocolError(`truncated ${what}`);
    return Array.from({ length: count }, () => this.u16(what));
  }

  u32Array(max: number, what: string): number[] {
    const count = this.u32(`${what} count`);
    if (count > max) throw new ProtocolError(`${what} claims ${count} elements, more than ${max}`);
    if (count * 4 > this.remaining) throw new ProtocolError(`truncated ${what}`);
    return Array.from({ length: count }, () => this.u32(what));
  }
}

/** A 64-bit length as a number, refusing what no object can be (above `MAX_OBJECT_BYTES`). */
export function lengthOf(value: bigint, what: string): number {
  if (value > BigInt(MAX_OBJECT_BYTES)) throw new ProtocolError(`${what} ${value} is beyond any object`);
  return Number(value);
}

export interface InitAck {
  connection: number;
  guid: Uint8Array;
  name: string;
}

export function decodeInitCommandAck(payload: Uint8Array): InitAck {
  const c = new Cursor(payload);
  const connection = c.u32('connection number');
  const guid = c.raw(GUID_BYTES, 'responder GUID');
  const name = c.terminatedString('camera name');
  // A protocol version may follow; it is not needed.
  return { connection, guid, name };
}

export const decodeInitFail = (payload: Uint8Array): number => new Cursor(payload).u32('Init_Fail reason');

export interface OperationResponse {
  code: number;
  transaction: number;
  params: number[];
}

export function decodeOperationResponse(payload: Uint8Array): OperationResponse {
  const c = new Cursor(payload);
  const code = c.u16('response code');
  const transaction = c.u32('response transaction');
  if (c.remaining % 4 !== 0) throw new ProtocolError('response parameters are not whole words');
  return { code, transaction, params: Array.from({ length: c.remaining / 4 }, () => c.u32('response parameter')) };
}

export interface StartData {
  transaction: number;
  /** null: the camera does not say how long the data is. */
  total: number | null;
}

export function decodeStartData(payload: Uint8Array): StartData {
  const c = new Cursor(payload);
  const transaction = c.u32('start-data transaction');
  const total = c.u64('total data length');
  return { transaction, total: total === UNKNOWN_TOTAL ? null : lengthOf(total, 'total data length') };
}

/** The u32 transaction id a data packet starts with, and the whole payload of a Cancel_Transaction. */
export const decodeTransactionId = (payload: Uint8Array): number => new Cursor(payload).u32('transaction id');

// ---- datasets -------------------------------------------------------------------------------------------------------------

export interface DeviceInfo {
  standardVersion: number;
  vendorExtensionId: number;
  vendorExtensionVersion: number;
  vendorExtensionDesc: string;
  functionalMode: number;
  operations: ReadonlySet<number>;
  manufacturer: string;
  model: string;
  deviceVersion: string;
  serialNumber: string;
}

export function decodeDeviceInfo(data: Uint8Array): DeviceInfo {
  const c = new Cursor(data);
  const standardVersion = c.u16('standard version');
  const vendorExtensionId = c.u32('vendor extension id');
  const vendorExtensionVersion = c.u16('vendor extension version');
  const vendorExtensionDesc = c.string('vendor extension description');
  const functionalMode = c.u16('functional mode');
  const operations = new Set(c.u16Array(MAX_ARRAY_ELEMENTS, 'operations supported'));
  c.u16Array(MAX_ARRAY_ELEMENTS, 'events supported');
  c.u16Array(MAX_ARRAY_ELEMENTS, 'device properties supported');
  c.u16Array(MAX_ARRAY_ELEMENTS, 'capture formats');
  c.u16Array(MAX_ARRAY_ELEMENTS, 'playback formats');
  const manufacturer = c.string('manufacturer');
  const model = c.string('model');
  const deviceVersion = c.string('device version');
  const serialNumber = c.string('serial number');
  return { standardVersion, vendorExtensionId, vendorExtensionVersion, vendorExtensionDesc, functionalMode, operations, manufacturer, model, deviceVersion, serialNumber };
}

export const decodeStorageIds = (data: Uint8Array): number[] => new Cursor(data).u32Array(MAX_STORES, 'storage ids');

export interface StorageInfo {
  storageType: number;
  accessCapability: number;
  description: string;
  label: string;
}

export function decodeStorageInfo(data: Uint8Array): StorageInfo {
  const c = new Cursor(data);
  const storageType = c.u16('storage type');
  c.u16('filesystem type');
  const accessCapability = c.u16('access capability');
  c.u64('max capacity');
  c.u64('free space in bytes');
  c.u32('free space in images');
  return { storageType, accessCapability, description: c.string('storage description'), label: c.string('volume label') };
}

export const decodeHandles = (data: Uint8Array): number[] => new Cursor(data).u32Array(MAX_HANDLES_PER_STORE, 'object handles');

export interface ObjectInfo {
  storageId: number;
  format: number;
  /** ObjectCompressedSize: 32 bits, all ones when the object is bigger. */
  size32: number;
  parent: number;
  associationType: number;
  filename: string;
  captureDate: string;
  modificationDate: string;
}

export function decodeObjectInfo(data: Uint8Array): ObjectInfo {
  const c = new Cursor(data);
  const storageId = c.u32('storage id');
  const format = c.u16('object format');
  c.u16('protection status');
  const size32 = c.u32('object compressed size');
  c.u16('thumb format');
  c.u32('thumb size');
  c.u32('thumb width');
  c.u32('thumb height');
  c.u32('image width');
  c.u32('image height');
  c.u32('image bit depth');
  const parent = c.u32('parent object');
  const associationType = c.u16('association type');
  c.u32('association description');
  c.u32('sequence number');
  const filename = c.string('file name');
  const captureDate = c.string('capture date');
  const modificationDate = c.string('modification date');
  return { storageId, format, size32, parent, associationType, filename, captureDate, modificationDate };
}

/** The ObjectSize property: exactly one 64-bit value. */
export function decodeObjectSize(data: Uint8Array): number {
  if (data.length !== OBJECT_SIZE_BYTES) throw new ProtocolError(`ObjectSize is ${data.length} bytes, not ${OBJECT_SIZE_BYTES}`);
  return lengthOf(new Cursor(data).u64('object size'), 'ObjectSize');
}

// ---- dates ----------------------------------------------------------------------------------------------------------------

const PTP_DATE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(?:\.\d+)?(?:Z|[+-]\d{4})?$/;

/**
 * A PTP date (`YYYYMMDDThhmmss[.s][Z|+hhmm]`) as epoch milliseconds, read AS IF UTC whatever zone suffix it carries and whatever zone
 * this PC is in: a camera gives a wall-clock time, and the same file must get the same time on every machine and after every clock
 * change, or a card's history would not match across transports. Undefined for text that is not a date, for a day or time that does
 * not exist, and for a year before 1970 (a camera whose clock was never set); the caller then has no `mtime` to give the file.
 */
export function parsePtpDate(text: string): number | undefined {
  const m = PTP_DATE.exec(text.trim());
  if (m === null) return undefined;
  const [year, month, day, hour, minute, second] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  if (year < 1970 || month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return undefined;
  const at = new Date(0);
  at.setUTCFullYear(year, month - 1, day);
  at.setUTCHours(hour, minute, second, 0);
  // A day the month does not have (31 February) rolls over: that is no date.
  return at.getUTCMonth() === month - 1 && at.getUTCDate() === day ? at.getTime() : undefined;
}
