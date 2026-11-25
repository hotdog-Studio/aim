// A small ELF WRITER for the tests of scripts/elf-needs.mjs (Task 230a): a dynamic ELF file with the libraries it needs (DT_NEEDED) and the versions it asks of
// them (the version-needs table, DT_VERNEED), written byte by byte, so the reader is tried on files whose every field is known. It writes the two classes (32 and 64
// bits) and both byte orders, as the headers and the loader's view of the file (program headers: one PT_LOAD for the whole file, one PT_DYNAMIC), which is what
// the reader uses; it makes no section headers. `dynamic: false` writes a static program (no PT_DYNAMIC), the way Go's are.
import { Buffer } from 'node:buffer';

const BASE = 0x400000;
const DT = { NULL: 0, NEEDED: 1, STRTAB: 5, STRSZ: 10, VERNEED: 0x6ffffffe, VERNEEDNUM: 0x6fffffff };

/** A writer of integers of the given byte order into one growing Buffer list. */
function integers(bigEndian) {
  const u16 = (n) => {
    const b = Buffer.alloc(2);
    if (bigEndian) b.writeUInt16BE(n);
    else b.writeUInt16LE(n);
    return b;
  };
  const u32 = (n) => {
    const b = Buffer.alloc(4);
    if (bigEndian) b.writeUInt32BE(n >>> 0);
    else b.writeUInt32LE(n >>> 0);
    return b;
  };
  const u64 = (n) => {
    const b = Buffer.alloc(8);
    if (bigEndian) b.writeBigUInt64BE(BigInt(n));
    else b.writeBigUInt64LE(BigInt(n));
    return b;
  };
  return { u16, u32, u64 };
}

const pad = (buffer, to = 8) => Buffer.concat([buffer, Buffer.alloc((to - (buffer.length % to)) % to)]);

/** The string table: `offsetOf(name)` adds a name once and says where it is. */
function stringTable() {
  const parts = [Buffer.from([0])];
  const at = new Map();
  let size = 1;
  return {
    offsetOf(name) {
      if (!at.has(name)) {
        at.set(name, size);
        const bytes = Buffer.from(`${name}\0`);
        parts.push(bytes);
        size += bytes.length;
      }
      return at.get(name);
    },
    bytes: () => Buffer.concat(parts),
  };
}

/** The version-needs table: `verneed` is `[{ file, names: ['GLIBC_2.2.5', ...] }]`. */
function verneedTable(verneed, strings, int) {
  const records = [];
  verneed.forEach((entry, i) => {
    const last = i === verneed.length - 1;
    const size = 16 + 16 * entry.names.length;
    records.push(int.u16(1), int.u16(entry.names.length), int.u32(strings.offsetOf(entry.file)), int.u32(16), int.u32(last ? 0 : size));
    entry.names.forEach((name, j) => records.push(int.u32(0), int.u16(0), int.u16(2 + j), int.u32(strings.offsetOf(name)), int.u32(j === entry.names.length - 1 ? 0 : 16)));
  });
  return Buffer.concat(records);
}

/**
 * One ELF file as a Buffer. Options: `bits` (64 or 32), `bigEndian`, `machine` (0x3e x86-64, 0xb7 AArch64), `needed` (sonames), `verneed`
 * (`[{ file, names }]`), `dynamic` (false: a static program), `verneedNum` and `strsz` (what the dynamic table SAYS, a lie when they differ from the data).
 */
export function makeElf({ bits = 64, bigEndian = false, machine = 0x3e, needed = [], verneed = [], dynamic = true, verneedNum, strsz } = {}) {
  const int = integers(bigEndian);
  const word = bits === 64 ? int.u64 : int.u32;
  const ehdrSize = bits === 64 ? 64 : 52;
  const phentsize = bits === 64 ? 56 : 32;
  const phnum = dynamic ? 2 : 1;
  const strings = stringTable();
  const neededOffsets = needed.map((name) => strings.offsetOf(name));
  const verneedBytes = verneedTable(verneed, strings, int);
  const dyn = (tag, value) => Buffer.concat([word(tag), word(value)]);
  const start = ehdrSize + phentsize * phnum;
  const strtab = pad(strings.bytes());
  const verneedAt = start + strtab.length;
  const dynamicAt = verneedAt + pad(verneedBytes).length;
  const entries = [
    ...neededOffsets.map((offset) => dyn(DT.NEEDED, offset)),
    dyn(DT.STRTAB, BASE + start),
    dyn(DT.STRSZ, strsz ?? strtab.length),
    ...(verneed.length > 0 ? [dyn(DT.VERNEED, BASE + verneedAt), dyn(DT.VERNEEDNUM, verneedNum ?? verneed.length)] : []),
    dyn(DT.NULL, 0),
  ];
  const dynamicBytes = dynamic ? Buffer.concat(entries) : Buffer.alloc(0);
  const body = Buffer.concat([strtab, pad(verneedBytes), dynamicBytes]);
  const total = start + body.length;
  const ident = Buffer.from([0x7f, 0x45, 0x4c, 0x46, bits === 64 ? 2 : 1, bigEndian ? 2 : 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const tail = [int.u16(3), int.u16(machine), int.u32(1), word(0), word(ehdrSize), word(0), int.u32(0), int.u16(ehdrSize), int.u16(phentsize), int.u16(phnum), int.u16(0), int.u16(0), int.u16(0)];
  const phdr = (type, offset, size, flags) => (bits === 64
    ? Buffer.concat([int.u32(type), int.u32(flags), word(offset), word(BASE + offset), word(BASE + offset), word(size), word(size), word(8)])
    : Buffer.concat([int.u32(type), word(offset), word(BASE + offset), word(BASE + offset), word(size), word(size), int.u32(flags), word(8)]));
  const headers = [phdr(1, 0, total, 5), ...(dynamic ? [phdr(2, dynamicAt, dynamicBytes.length, 6)] : [])];
  return Buffer.concat([ident, ...tail, ...headers, body]);
}
