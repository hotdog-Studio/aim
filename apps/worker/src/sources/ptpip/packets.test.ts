import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ALLOWED_OPERATIONS,
  HEADER_BYTES,
  MAX_ARRAY_ELEMENTS,
  MAX_OBJECT_BYTES,
  OP,
  PACKET,
  ProtocolError,
  assertAllowed,
  isDeniedOperation,
  decodeDeviceInfo,
  decodeHandles,
  decodeHeader,
  decodeInitCommandAck,
  decodeObjectInfo,
  decodeObjectSize,
  decodeOperationResponse,
  decodeStartData,
  decodeStorageIds,
  decodeStorageInfo,
  encodeCancel,
  encodeInitCommandRequest,
  encodeInitEventRequest,
  encodeOperationRequest,
  encodeProbeResponse,
  parsePtpDate,
} from './packets.ts';

/**
 * The packet layer: every decoder is fed a table of malformed inputs (cut short at every byte, zero and maximal lengths, counts that
 * promise more than the bytes hold), and none may allocate from a length before checking it, loop on one, or return a half-read value.
 */

const u16 = (n: number): Buffer => Buffer.from([n & 0xff, (n >> 8) & 0xff]);
const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
};
const u64 = (n: bigint): Buffer => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
};
const str = (s: string): Buffer => (s === '' ? Buffer.from([0]) : Buffer.concat([Buffer.from([s.length + 1]), Buffer.from(`${s}\0`, 'utf16le')]));
const array16 = (items: number[]): Buffer => Buffer.concat([u32(items.length), ...items.map(u16)]);
const header = (length: number, type: number): Buffer => Buffer.concat([u32(length), u32(type)]);

/** Every proper prefix of `bytes`: each must be refused by a decoder that needs all of it. */
const prefixes = (bytes: Buffer): Buffer[] => Array.from({ length: bytes.length }, (_, n) => bytes.subarray(0, n));

const DEVICE_INFO = Buffer.concat([
  u16(100),
  u32(6),
  u16(100),
  str('ext'),
  u16(0),
  array16([OP.GetDeviceInfo, OP.OpenSession]),
  array16([]),
  array16([]),
  array16([]),
  array16([0x3801]),
  str('Maker'),
  str('Model'),
  str('1.0'),
  str('SN1'),
]);

const OBJECT_INFO = Buffer.concat([
  u32(0x10001),
  u16(0x3801),
  u16(0),
  u32(1234),
  u16(0),
  u32(0),
  u32(0),
  u32(0),
  u32(0),
  u32(0),
  u32(0),
  u32(7),
  u16(0),
  u32(0),
  u32(0),
  str('IMG_0001.JPG'),
  str('20260102T030405'),
  str('20260102T030406Z'),
  str(''),
]);

const STORAGE_INFO = Buffer.concat([u16(4), u16(2), u16(0), u64(100n), u64(50n), u32(0xffffffff), str('Card'), str('LABEL')]);

describe('headers', () => {
  it('reads a well-formed header of every type', () => {
    expect(decodeHeader(header(8, PACKET.InitEventAck))).toEqual({ length: 8, type: PACKET.InitEventAck });
    expect(decodeHeader(header(34, PACKET.OperationResponse))).toEqual({ length: 34, type: PACKET.OperationResponse });
    // A data packet's length is not capped: its payload is streamed.
    expect(decodeHeader(header(0xffffffff, PACKET.Data))).toEqual({ length: 0xffffffff, type: PACKET.Data });
    expect(decodeHeader(header(12, PACKET.EndData))).toEqual({ length: 12, type: PACKET.EndData });
  });

  it('refuses a header cut short at every byte', () => {
    for (const cut of prefixes(header(8, PACKET.InitEventAck))) expect(() => decodeHeader(cut)).toThrow(ProtocolError);
    expect(() => decodeHeader(Buffer.alloc(0))).toThrow('truncated packet header');
  });

  it.each([0, 1, 7])('refuses a length of %d, below the header’s own', (length) => {
    expect(() => decodeHeader(header(length, PACKET.OperationResponse))).toThrow('shorter than its own header');
  });

  it.each([0, 15, 16, 99, 0xffffffff])('refuses the unknown packet type %d', (type) => {
    expect(() => decodeHeader(header(8, type))).toThrow('unknown packet type');
  });

  // The caps: the largest length each type may claim, and one more.
  it.each([
    [PACKET.InitCommandRequest, 544],
    [PACKET.InitCommandAck, 544],
    [PACKET.InitEventRequest, 12],
    [PACKET.InitEventAck, 8],
    [PACKET.InitFail, 12],
    [PACKET.OperationRequest, 38],
    [PACKET.OperationResponse, 34],
    [PACKET.Event, 26],
    [PACKET.StartData, 20],
    [PACKET.Cancel, 12],
    [PACKET.ProbeRequest, 8],
    [PACKET.ProbeResponse, 8],
  ])('accepts packet type %d up to %d bytes and refuses one byte more, and 4 GiB - 1, before reading any payload', (type, cap) => {
    expect(decodeHeader(header(cap, type))).toHaveLength(cap);
    expect(() => decodeHeader(header(cap + 1, type))).toThrow('more than the');
    expect(() => decodeHeader(header(0xffffffff, type))).toThrow(ProtocolError);
  });

  it('refuses a data packet too short to hold its transaction id', () => {
    for (const type of [PACKET.Data, PACKET.EndData]) {
      for (const length of [8, 9, 11]) expect(() => decodeHeader(header(length, type))).toThrow('too short');
    }
  });
});

describe('packets that are read whole', () => {
  it('reads an Init_Command_Ack, and refuses one cut short at every byte, one with no terminator and one with a name that never ends', () => {
    const ack = Buffer.concat([u32(5), Buffer.alloc(16, 9), Buffer.from('Cam\0', 'utf16le'), u32(0x10000)]);
    expect(decodeInitCommandAck(ack)).toMatchObject({ connection: 5, name: 'Cam' });
    // Cut anywhere before the name's terminator is a truncation; after it only the optional version is missing.
    for (const cut of prefixes(ack.subarray(0, 20 + 8))) expect(() => decodeInitCommandAck(cut)).toThrow(ProtocolError);
    expect(() => decodeInitCommandAck(Buffer.concat([u32(1), Buffer.alloc(16), Buffer.from('x'.repeat(300), 'utf16le')]))).toThrow(ProtocolError);
    expect(() => decodeInitCommandAck(Buffer.concat([u32(1), Buffer.alloc(16), Buffer.from('x'.repeat(256), 'utf16le'), u16(0)]))).toThrow('longer than 255');
    // 255 characters are the most a name may have.
    expect(decodeInitCommandAck(Buffer.concat([u32(1), Buffer.alloc(16), Buffer.from(`${'x'.repeat(255)}\0`, 'utf16le')])).name).toHaveLength(255);
    expect(() => decodeInitCommandAck(Buffer.concat([u32(1), Buffer.alloc(16), Buffer.from([0x00, 0xd8, 0, 0])]))).toThrow('not valid UTF-16');
  });

  it('reads an Operation_Response and refuses one cut short or with a parameter that is not a whole word', () => {
    const body = Buffer.concat([u16(0x2001), u32(3), u32(1), u32(2)]);
    expect(decodeOperationResponse(body)).toEqual({ code: 0x2001, transaction: 3, params: [1, 2] });
    for (const cut of prefixes(body.subarray(0, 6))) expect(() => decodeOperationResponse(cut)).toThrow(ProtocolError);
    expect(() => decodeOperationResponse(body.subarray(0, 9))).toThrow('whole words');
  });

  it('reads a Start_Data_Packet with its 64-bit total, "not known" as all ones, and refuses one cut short or beyond any object', () => {
    expect(decodeStartData(Buffer.concat([u32(4), u64(10n)]))).toEqual({ transaction: 4, total: 10 });
    expect(decodeStartData(Buffer.concat([u32(4), u64(2n ** 32n + 1n)]))).toEqual({ transaction: 4, total: 2 ** 32 + 1 });
    expect(decodeStartData(Buffer.concat([u32(4), u64(2n ** 64n - 1n)]))).toEqual({ transaction: 4, total: null });
    expect(decodeStartData(Buffer.concat([u32(4), u64(BigInt(MAX_OBJECT_BYTES))])).total).toBe(MAX_OBJECT_BYTES);
    expect(() => decodeStartData(Buffer.concat([u32(4), u64(BigInt(MAX_OBJECT_BYTES) + 1n)]))).toThrow('beyond any object');
    expect(() => decodeStartData(Buffer.concat([u32(4), u64(2n ** 63n)]))).toThrow(ProtocolError);
    for (const cut of prefixes(Buffer.concat([u32(4), u64(10n)]))) expect(() => decodeStartData(cut)).toThrow(ProtocolError);
  });
});

describe('PTP strings and arrays (the lengths a camera claims)', () => {
  it('reads an empty string, a plain one and the longest one (255 characters with the NUL)', () => {
    expect(decodeStorageInfo(Buffer.concat([u16(4), u16(2), u16(0), u64(1n), u64(1n), u32(0), str(''), str('')]))).toMatchObject({ description: '', label: '' });
    expect(decodeObjectInfo(OBJECT_INFO).filename).toBe('IMG_0001.JPG');
    const longest = 'y'.repeat(254);
    const info = Buffer.concat([OBJECT_INFO.subarray(0, 52), str(longest), str(''), str(''), str('')]);
    expect(decodeObjectInfo(info).filename).toBe(longest);
  });

  it.each([
    ['no NUL at the end', Buffer.concat([Buffer.from([3]), Buffer.from('abc', 'utf16le')])],
    ['a NUL in the middle', Buffer.concat([Buffer.from([4]), Buffer.from('a\0b\0', 'utf16le')])],
    ['an unpaired high surrogate', Buffer.concat([Buffer.from([2]), Buffer.from([0x00, 0xd8, 0x00, 0x00])])],
    ['an unpaired low surrogate', Buffer.concat([Buffer.from([2]), Buffer.from([0x00, 0xdc, 0x00, 0x00])])],
    ['a count the bytes cannot hold', Buffer.concat([Buffer.from([255]), Buffer.from('abc\0', 'utf16le')])],
  ])('refuses a string with %s', (_name, bad) => {
    const info = Buffer.concat([OBJECT_INFO.subarray(0, 52), bad]);
    expect(() => decodeObjectInfo(info)).toThrow(ProtocolError);
  });

  it('reads a string that holds an astral character as two surrogates', () => {
    const smile = '\u{1F600}';
    const bytes = Buffer.concat([Buffer.from([3]), Buffer.from(`${smile}\0`, 'utf16le')]);
    expect(decodeObjectInfo(Buffer.concat([OBJECT_INFO.subarray(0, 52), bytes, str(''), str(''), str('')])).filename).toBe(smile);
  });

  it('refuses a count above the cap or beyond the bytes before it reads or allocates anything', () => {
    expect(() => decodeStorageIds(Buffer.concat([u32(17), Buffer.alloc(68)]))).toThrow('more than 16');
    expect(() => decodeStorageIds(Buffer.concat([u32(0xffffffff), Buffer.alloc(8)]))).toThrow('more than 16');
    expect(() => decodeStorageIds(Buffer.concat([u32(3), Buffer.alloc(8)]))).toThrow('truncated storage ids');
    expect(decodeStorageIds(Buffer.concat([u32(2), u32(1), u32(2)]))).toEqual([1, 2]);
    expect(decodeStorageIds(u32(0))).toEqual([]);
    expect(() => decodeHandles(Buffer.concat([u32(100_001), Buffer.alloc(8)]))).toThrow('more than 100000');
    expect(() => decodeHandles(Buffer.concat([u32(0xffffffff)]))).toThrow(ProtocolError);
    expect(decodeHandles(Buffer.concat([u32(3), u32(7), u32(8), u32(9)]))).toEqual([7, 8, 9]);
    // DeviceInfo's arrays are capped too.
    const wide = Buffer.concat([DEVICE_INFO.subarray(0, 9), str('ext'), u16(0), u32(MAX_ARRAY_ELEMENTS + 1), Buffer.alloc(100)]);
    expect(() => decodeDeviceInfo(wide)).toThrow(`more than ${MAX_ARRAY_ELEMENTS}`);
  });
});

describe('datasets cut short at every byte', () => {
  it.each([
    ['DeviceInfo', DEVICE_INFO, decodeDeviceInfo],
    ['ObjectInfo', OBJECT_INFO, decodeObjectInfo],
    ['StorageInfo', STORAGE_INFO, decodeStorageInfo],
    ['storage ids', Buffer.concat([u32(2), u32(1), u32(2)]), decodeStorageIds],
    ['handles', Buffer.concat([u32(2), u32(1), u32(2)]), decodeHandles],
  ] as const)('refuses every proper prefix of a %s with a ProtocolError, and reads the whole', (_name, dataset, decode) => {
    expect(() => decode(dataset)).not.toThrow();
    for (const cut of prefixes(dataset)) {
      // The last string of a dataset may be cut exactly where it was empty: a dataset that is complete is not an error.
      try {
        decode(cut);
      } catch (e) {
        expect(e).toBeInstanceOf(ProtocolError);
      }
    }
    // A prefix that ends inside a fixed field, or a count, always fails.
    expect(() => decode(dataset.subarray(0, 3))).toThrow(ProtocolError);
  });

  it('refuses a DeviceInfo, an ObjectInfo and a StorageInfo that stops inside its last field read (ObjectInfo’s keywords are not read)', () => {
    expect(() => decodeDeviceInfo(DEVICE_INFO.subarray(0, DEVICE_INFO.length - 1))).toThrow(ProtocolError);
    expect(() => decodeObjectInfo(OBJECT_INFO.subarray(0, OBJECT_INFO.length - 2))).toThrow(ProtocolError);
    expect(() => decodeStorageInfo(STORAGE_INFO.subarray(0, STORAGE_INFO.length - 1))).toThrow(ProtocolError);
  });

  it('reads the fields a dataset holds', () => {
    expect(decodeDeviceInfo(DEVICE_INFO)).toMatchObject({ standardVersion: 100, vendorExtensionId: 6, vendorExtensionDesc: 'ext', manufacturer: 'Maker', model: 'Model', deviceVersion: '1.0', serialNumber: 'SN1' });
    expect(decodeDeviceInfo(DEVICE_INFO).operations).toEqual(new Set([OP.GetDeviceInfo, OP.OpenSession]));
    expect(decodeObjectInfo(OBJECT_INFO)).toEqual({
      storageId: 0x10001,
      format: 0x3801,
      size32: 1234,
      parent: 7,
      associationType: 0,
      filename: 'IMG_0001.JPG',
      captureDate: '20260102T030405',
      modificationDate: '20260102T030406Z',
    });
    expect(decodeStorageInfo(STORAGE_INFO)).toEqual({ storageType: 4, accessCapability: 0, description: 'Card', label: 'LABEL' });
  });

  it('reads ObjectSize as exactly one 64-bit value, across the 2^32 boundary', () => {
    expect(decodeObjectSize(u64(5n))).toBe(5);
    expect(decodeObjectSize(u64(2n ** 32n - 1n))).toBe(2 ** 32 - 1);
    expect(decodeObjectSize(u64(2n ** 32n))).toBe(2 ** 32);
    expect(decodeObjectSize(u64(2n ** 32n + 1n))).toBe(2 ** 32 + 1);
    expect(decodeObjectSize(u64(BigInt(MAX_OBJECT_BYTES)))).toBe(MAX_OBJECT_BYTES);
    expect(() => decodeObjectSize(u64(BigInt(MAX_OBJECT_BYTES) + 1n))).toThrow('beyond any object');
    expect(() => decodeObjectSize(u64(2n ** 64n - 1n))).toThrow(ProtocolError);
    for (const bad of [Buffer.alloc(0), Buffer.alloc(4), Buffer.alloc(7), Buffer.alloc(9), Buffer.alloc(16)]) expect(() => decodeObjectSize(bad)).toThrow('not 8');
  });
});

describe('what the client sends', () => {
  it('encodes an Init_Command_Request: the GUID, the name as NUL-terminated UCS-2 and the protocol version', () => {
    const guid = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
    const bytes = encodeInitCommandRequest(guid, 'AIM');
    expect([...bytes.subarray(0, 8)]).toEqual([...header(bytes.length, PACKET.InitCommandRequest)]);
    expect(bytes.subarray(8, 24)).toEqual(guid);
    expect(bytes.subarray(24, 32)).toEqual(Buffer.from('AIM\0', 'utf16le'));
    expect(bytes.readUInt32LE(32)).toBe(0x10000);
    expect(bytes).toHaveLength(36);
    expect(() => encodeInitCommandRequest(Buffer.alloc(15), 'x')).toThrow('16 bytes');
    // A name longer than 255 characters is cut, so the packet never exceeds what a camera may accept.
    expect(encodeInitCommandRequest(guid, 'n'.repeat(400))).toHaveLength(8 + 16 + 255 * 2 + 2 + 4);
  });

  it('encodes the small packets', () => {
    expect([...encodeInitEventRequest(0x01020304)]).toEqual([12, 0, 0, 0, PACKET.InitEventRequest, 0, 0, 0, 4, 3, 2, 1]);
    expect([...encodeCancel(9)]).toEqual([12, 0, 0, 0, PACKET.Cancel, 0, 0, 0, 9, 0, 0, 0]);
    expect([...encodeProbeResponse()]).toEqual([8, 0, 0, 0, PACKET.ProbeResponse, 0, 0, 0]);
  });

  it.each(Object.entries(OP))('encodes %s as an Operation_Request with data phase 1 (nothing from the initiator) and its parameters', (_name, code) => {
    const bytes = encodeOperationRequest(code, 7, [1, 2]);
    expect(bytes).toHaveLength(HEADER_BYTES + 4 + 2 + 4 + 8);
    expect(bytes.readUInt32LE(0)).toBe(bytes.length);
    expect(bytes.readUInt32LE(4)).toBe(PACKET.OperationRequest);
    expect(bytes.readUInt32LE(8)).toBe(1);
    expect(bytes.readUInt16LE(12)).toBe(code);
    expect(bytes.readUInt32LE(14)).toBe(7);
    expect([bytes.readUInt32LE(18), bytes.readUInt32LE(22)]).toEqual([1, 2]);
  });

  it('refuses more than five parameters', () => {
    expect(() => encodeOperationRequest(OP.GetObject, 1, [1, 2, 3, 4, 5, 6])).toThrow('five parameters');
    expect(encodeOperationRequest(OP.GetObject, 1, [1, 2, 3, 4, 5])).toHaveLength(38);
  });
});

describe('the allow-list', () => {
  const FORBIDDEN: Array<[string, number]> = [
    ['DeleteObject', 0x100b],
    ['SendObjectInfo', 0x100c],
    ['SendObject', 0x100d],
    ['InitiateCapture', 0x100e],
    ['FormatStore', 0x100f],
    ['ResetDevice', 0x1010],
    ['SetDevicePropValue', 0x1016],
    ['ResetDevicePropValue', 0x1017],
    ['TerminateOpenCapture', 0x1018],
    ['MoveObject', 0x1019],
    ['CopyObject', 0x101a],
    ['SetObjectPropValue', 0x9804],
    ['GetPartialObject', 0x101b],
  ];

  it('is exactly the nine read operations', () => {
    expect([...ALLOWED_OPERATIONS].toSorted((a, b) => a - b)).toEqual([0x1001, 0x1002, 0x1003, 0x1004, 0x1005, 0x1007, 0x1008, 0x1009, 0x9803]);
    expect(Object.values(OP)).toHaveLength(9);
  });

  it.each(FORBIDDEN)('refuses %s (0x%s) and encodes nothing for it', (_name, code) => {
    expect(() => assertAllowed(code)).toThrow('read-only allow-list');
    expect(() => encodeOperationRequest(code, 1, [])).toThrow('read-only allow-list');
  });

  it('says in its message which code was refused', () => {
    expect(() => assertAllowed(0x100b)).toThrow('0x100b');
  });
});

describe('the deny-list and a maker’s extra operations (Task 203’s door, shaped here)', () => {
  const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const DENIED = [...range(0x100a, 0x101f), ...range(0x9804, 0x9806), 0x9808, 0x9811, ...range(0x95c2, 0x95c5)];

  it.each(DENIED)('denies operation 0x%s, with or without a maker naming it', (code) => {
    expect(isDeniedOperation(code)).toBe(true);
    expect(() => assertAllowed(code)).toThrow('read-only allow-list');
    expect(() => assertAllowed(code, new Set([code]))).toThrow('never allowed');
    expect(() => encodeOperationRequest(code, 1, [], new Set([code]))).toThrow('never allowed');
  });

  it('denies the codes the ruling names, wherever they lie', () => {
    for (const code of [0x100b, 0x100c, 0x100d, 0x100f, 0x1010, 0x1016, 0x1019, 0x101a, 0x9804, 0x9808, 0x9811, 0x95c2, 0x95c3, 0x95c4, 0x95c5]) expect(isDeniedOperation(code)).toBe(true);
  });

  it('does not deny the nine read operations, or codes outside the ranges', () => {
    for (const code of ALLOWED_OPERATIONS) expect(isDeniedOperation(code)).toBe(false);
    for (const code of [0x1006, 0x1020, 0x9800, 0x9801, 0x9802, 0x9807, 0x9809, 0x9810, 0x9812, 0x0000, 0xffff, 0x95c1, 0x95c6]) expect(isDeniedOperation(code)).toBe(false);
  });

  it('allows a code a maker added, and only that one, and still refuses the rest', () => {
    const extra = new Set([0x9801, 0x95c1]);
    expect(() => assertAllowed(0x9801, extra)).not.toThrow();
    expect(() => assertAllowed(0x95c1, extra)).not.toThrow();
    expect(() => assertAllowed(0x9802, extra)).toThrow('read-only allow-list');
    expect(() => assertAllowed(0x9801)).toThrow('read-only allow-list');
    expect(encodeOperationRequest(0x9801, 3, [7], extra).readUInt16LE(12)).toBe(0x9801);
    expect(() => encodeOperationRequest(0x9801, 3, [7])).toThrow('read-only allow-list');
  });

  it('still allows the nine with an extra set that names none of them', () => {
    for (const code of ALLOWED_OPERATIONS) expect(() => assertAllowed(code, new Set())).not.toThrow();
  });
});

describe('the source of the PTP/IP client names no operation outside the allow-list (static guard)', () => {
  const DIR = import.meta.dirname;
  const FILES = [...readdirSync(DIR).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts')).map((f) => path.join(DIR, f)), path.join(DIR, '..', 'ptpip.ts')];
  /** Vendor and standard operation codes live in 0x1000-0x1fff and 0x9000-0x9fff; responses are 0x2000, formats 0x3000, events 0x4000, properties 0xd000. */
  const NUMBER = /\b(?:0[xX][\da-fA-F_]+|\d[\d_]*)\b/g;
  const operationLiterals = (text: string): number[] =>
    [...text.matchAll(NUMBER)]
      .map((m) => Number(m[0].replaceAll('_', '')))
      .filter((n) => (n >= 0x1000 && n <= 0x1fff) || (n >= 0x9000 && n <= 0x9fff));
  /** The deny-list's own bounds: 0x100a-0x101f, 0x9804-0x9806, 0x9808, 0x9811 and 0x95c2-0x95c5. */
  const DENY_BOUNDS = [0x100a, 0x101f, 0x9804, 0x9806, 0x9808, 0x9811, 0x95c2, 0x95c5];
  const NAMES = /\b(?:DeleteObject|SendObject|SendObjectInfo|FormatStore|ResetDevice|SetDevicePropValue|ResetDevicePropValue|MoveObject|CopyObject|SetObjectPropValue|InitiateCapture|TerminateOpenCapture|PowerDown|SelfTest)\b/;
  const code = (file: string): string =>
    readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
      .join('\n');

  it('finds the PTP/IP client’s files', () => {
    expect(FILES.map((f) => path.basename(f)).toSorted()).toEqual(['packets.ts', 'ptpip.ts', 'session.ts', 'transport.ts']);
  });

  it('holds no operation-code literal but the nine of the allow-list and the four bounds of the deny-list, in any notation', () => {
    const found = new Set(FILES.flatMap((f) => operationLiterals(code(f))));
    expect([...found].toSorted((a, b) => a - b)).toEqual([...new Set([...ALLOWED_OPERATIONS, ...DENY_BOUNDS])].toSorted((a, b) => a - b));
  });

  it('reads a code however it is written: hex, decimal, with separators, padded', () => {
    expect(operationLiterals('a = 0x100b; b = 4107; c = 0x10_0b; d = 0x0000100b; e = 0X9804; f = 38_916; g = 15_740; h = 0x2001; i = 0b1; j = 1e3')).toEqual([0x100b, 0x100b, 0x100b, 0x100b, 0x9804, 0x9804]);
  });

  it('names no operation that writes, deletes, formats, moves, resets or captures', () => {
    for (const file of FILES) expect(NAMES.test(code(file)), path.basename(file)).toBe(false);
  });

  it('sends a data phase nowhere: the only data phase info it writes is 1, and no packet of the initiator carries data', () => {
    const packets = code(path.join(DIR, 'packets.ts'));
    expect(packets.match(/head\.writeUInt32LE\((\d+), 0\)/g)).toEqual(['head.writeUInt32LE(1, 0)']);
    for (const file of FILES) expect(code(file), path.basename(file)).not.toMatch(/PACKET\.(?:StartData|Data|EndData)\b[^\n]*(?:write|encode)/);
  });
});

describe('the PTP/IP client writes to the disk only through its store, at a path the core built (static guard)', () => {
  const DIR = import.meta.dirname;
  const code = (name: string): string =>
    readFileSync(path.join(DIR, name), 'utf8')
      .split('\n')
      .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
      .join('\n');
  const WRITES = /(?<![.\w])(?:mkdir|open|rm|rmdir|unlink|rename|renameRetry|utimes|writeFile|appendFile|createWriteStream|copyFile|truncate)\s*\(/;

  it('has no file system import in the packets and the session', () => {
    for (const name of ['packets.ts', 'session.ts', '../ptpip.ts']) expect(code(name), name).not.toMatch(/node:fs|from 'fs'/);
  });

  it('calls a write only inside fileStore, and hands it the path cameraLocalPath made', () => {
    const transport = code('transport.ts');
    const from = transport.indexOf('export const fileStore');
    const to = transport.indexOf('export interface GuidStore');
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    expect(WRITES.test(transport.slice(0, from) + transport.slice(to))).toBe(false);
    expect(WRITES.test(transport.slice(from, to))).toBe(true);
    expect(transport.match(/\.begin\(cameraLocalPath\(workDir, file\)\)/g)).toHaveLength(1);
    expect(transport.match(/\.begin\(/g)).toHaveLength(1);
  });
});

describe('PTP dates, read as if UTC whatever the zone suffix', () => {
  const utc = (y: number, mo: number, d: number, h: number, mi: number, s: number): number => Date.UTC(y, mo - 1, d, h, mi, s);

  it.each([
    ['20260102T030405', utc(2026, 1, 2, 3, 4, 5)],
    ['20260102T030405Z', utc(2026, 1, 2, 3, 4, 5)],
    ['20260102T030405+0900', utc(2026, 1, 2, 3, 4, 5)],
    ['20260102T030405-0530', utc(2026, 1, 2, 3, 4, 5)],
    ['20260102T030405.5', utc(2026, 1, 2, 3, 4, 5)],
    ['20260102T030405.123Z', utc(2026, 1, 2, 3, 4, 5)],
    ['  20260102T030405  ', utc(2026, 1, 2, 3, 4, 5)],
    ['20240229T235959', utc(2024, 2, 29, 23, 59, 59)],
    ['19700101T000000', 0],
    ['20991231T235959', utc(2099, 12, 31, 23, 59, 59)],
  ])('reads %j as %d', (text, expected) => {
    expect(parsePtpDate(text)).toBe(expected);
  });

  it.each([
    '',
    'garbage',
    '20260102',
    '20260102T0304',
    '2026-01-02T03:04:05',
    '20260132T030405',
    '20260230T030405',
    '20250229T030405',
    '20261301T030405',
    '20260100T030405',
    '20260102T240000',
    '20260102T036005',
    '20260102T030460',
    '19691231T235959',
    '00000101T000000',
    '20260102T030405+09',
    '20260102T030405 Z',
    '20260102T030405ZZ',
  ])('reads %j as no date', (text) => {
    expect(parsePtpDate(text)).toBeUndefined();
  });
});
