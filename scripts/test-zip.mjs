// A small zip WRITER for the tests of scripts/tools-zip.mjs and scripts/tools-fetch.mjs (Task W3-fetch): stand-in archives, including the
// hostile ones a real publisher never sends (a `..` name, an absolute name, a symlink entry, a size that lies, 100 000 entries). It writes
// stored and deflated entries, a zip64 end record on request, and lets a test set the fields a reader must not trust.
import { Buffer } from 'node:buffer';
import { crc32, deflateRawSync } from 'node:zlib';

const u16 = (n) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
};
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
};
const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};

/** What one entry's headers say, from the entry description (see `makeZip`) and its data. */
function describeEntry(entry) {
  const data = entry.dir ? Buffer.alloc(0) : Buffer.from(entry.data ?? '');
  const stored = entry.method === 'store' || entry.dir === true;
  const body = stored ? data : deflateRawSync(data);
  const size = entry.declaredSize ?? data.length;
  const host = entry.host ?? (entry.unixMode === undefined ? 0 : 3);
  return {
    body,
    name: Buffer.from(entry.name),
    localName: Buffer.from(entry.localName ?? entry.name),
    crc: entry.crc ?? crc32(data),
    flags: entry.flags ?? 0,
    method: entry.methodCode ?? (stored ? 0 : 8),
    host,
    external: ((entry.unixMode ?? 0) << 16) | (entry.dosAttrs ?? (entry.dir ? 0x10 : 0)),
    sizes: entry.zip64Entry ? [0xffffffff, 0xffffffff] : [body.length, size],
    extra: entry.zip64Entry ? Buffer.concat([u16(1), u16(16), u64(size), u64(body.length)]) : Buffer.alloc(0),
  };
}

const localRecord = (d) =>
  Buffer.concat([u32(0x04034b50), u16(20), u16(d.flags), u16(d.method), u16(0), u16(0x21), u32(d.crc), u32(d.sizes[0]), u32(d.sizes[1]), u16(d.localName.length), u16(0), d.localName, d.body]);

const centralRecord = (d, offset) =>
  Buffer.concat([
    u32(0x02014b50), u16((d.host << 8) | 20), u16(20), u16(d.flags), u16(d.method), u16(0), u16(0x21), u32(d.crc), u32(d.sizes[0]), u32(d.sizes[1]),
    u16(d.name.length), u16(d.extra.length), u16(0), u16(0), u16(0), u32(d.external), u32(offset), d.name, d.extra,
  ]);

/** The end records: a plain one, or (more than 65 535 entries) the zip64 end record, its locator and an end record whose fields say "see zip64". */
function endRecords({ count, directory, offset, zip64 }) {
  if (!zip64) return [Buffer.concat([u32(0x06054b50), u16(0), u16(0), u16(count), u16(count), u32(directory.length), u32(offset), u16(0)])];
  const record = Buffer.concat([u32(0x06064b50), u64(44), u16(45), u16(45), u32(0), u32(0), u64(count), u64(count), u64(directory.length), u64(offset)]);
  const locator = Buffer.concat([u32(0x07064b50), u32(0), u64(offset + directory.length), u32(1)]);
  return [record, locator, Buffer.concat([u32(0x06054b50), u16(0), u16(0), u16(0xffff), u16(0xffff), u32(0xffffffff), u32(0xffffffff), u16(0)])];
}

/**
 * One zip, as a Buffer. `entries`: `{ name, data?, method? ('store' | 'deflate', default deflate), dir?, unixMode?, dosAttrs?, host?,
 * declaredSize?, crc?, flags?, localName?, zip64Entry?, methodCode? }`. `methodCode` writes that compression method number whatever the data is. `declaredSize` and `crc` are what the headers SAY (a lie when they differ from
 * the data), `localName` is the name in the local header when it differs from the central one, `unixMode` sets the high 16 bits of the
 * external attributes with host 3 (Unix), `dosAttrs` the low 16 bits. `options.zip64Eocd` writes a zip64 end record (more than 65 535 entries).
 */
export function makeZip(entries, options = {}) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const d = describeEntry(entry);
    parts.push(localRecord(d));
    central.push(centralRecord(d, offset));
    offset += parts.at(-1).length;
  }
  const directory = Buffer.concat(central);
  return Buffer.concat([...parts, directory, ...endRecords({ count: entries.length, directory, offset, zip64: options.zip64Eocd === true })]);
}
