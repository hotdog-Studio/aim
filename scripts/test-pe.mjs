// A hand-made PE image for the tests of scripts/pe-needs.mjs and of the fetch (Task w3vcrt): the bytes of a small, valid Windows program or DLL that
// imports the names it is given, built here, so no program is downloaded or read from the machine. `buildPe` returns the bytes and the `layout` (where the
// tables are), which a test uses to damage one field and watch the reader refuse it.
import { Buffer } from 'node:buffer';

export const MACHINE = { x64: 0x8664, x86: 0x14c, arm64: 0xaa64 };

const HEADERS = 0x200; // SizeOfHeaders, also where the one section's raw data starts
const SECTION_RVA = 0x1000;
const PE_AT = 0x40;

/**
 * `{ machine = 'x64', plus = machine !== 'x86', imports = [], delayImports = [] }` -> `{ bytes, layout }`. One section (`.idata`, RVA 0x1000, file offset 0x200)
 * holds, in this order: the import descriptors and their all-zero terminator, the delay-import descriptors and theirs, then the NUL-terminated names.
 * `layout`: `importDirectoryAt` and `delayDirectoryAt` (file offsets of the two data-directory entries), `importsAt` and `delaysAt` (file offsets of the
 * first descriptor), `nameAt(name)` (the file offset of a name), `sectionHeaderAt`, `optionalAt`, `peAt`.
 */
export function buildPe({ machine = 'x64', plus = machine !== 'x86', imports = [], delayImports = [] } = {}) {
  const optionalSize = plus ? 112 + 16 * 8 : 96 + 16 * 8;
  const optionalAt = PE_AT + 24;
  const sectionHeaderAt = optionalAt + optionalSize;
  const importsAt = HEADERS;
  const delaysAt = importsAt + (imports.length + 1) * 20;
  const namesAt = delaysAt + (delayImports.length + 1) * 32;
  const nameOffsets = new Map();
  let end = namesAt;
  for (const name of [...imports, ...delayImports]) {
    if (nameOffsets.has(name)) continue;
    nameOffsets.set(name, end);
    end += name.length + 1;
  }
  const rawSize = Math.ceil((end - HEADERS) / 0x200) * 0x200 || 0x200;
  const bytes = Buffer.alloc(HEADERS + rawSize);
  bytes.write('MZ', 0, 'latin1');
  bytes.writeUInt32LE(PE_AT, 0x3c);
  bytes.write('PE\0\0', PE_AT, 'latin1');
  bytes.writeUInt16LE(MACHINE[machine], PE_AT + 4);
  bytes.writeUInt16LE(1, PE_AT + 6);
  bytes.writeUInt16LE(optionalSize, PE_AT + 20);
  bytes.writeUInt16LE(0x2022, PE_AT + 22);
  bytes.writeUInt16LE(plus ? 0x20b : 0x10b, optionalAt);
  if (plus) bytes.writeBigUInt64LE(0x140000000n, optionalAt + 24);
  else bytes.writeUInt32LE(0x400000, optionalAt + 28);
  bytes.writeUInt32LE(HEADERS, optionalAt + 60);
  bytes.writeUInt32LE(16, optionalAt + (plus ? 108 : 92));
  const directories = optionalAt + (plus ? 112 : 96);
  const importDirectoryAt = directories + 8;
  const delayDirectoryAt = directories + 8 * 13;
  if (imports.length > 0) {
    bytes.writeUInt32LE(SECTION_RVA + (importsAt - HEADERS), importDirectoryAt);
    bytes.writeUInt32LE((imports.length + 1) * 20, importDirectoryAt + 4);
  }
  if (delayImports.length > 0) {
    bytes.writeUInt32LE(SECTION_RVA + (delaysAt - HEADERS), delayDirectoryAt);
    bytes.writeUInt32LE((delayImports.length + 1) * 32, delayDirectoryAt + 4);
  }
  bytes.write('.idata', sectionHeaderAt, 'latin1');
  bytes.writeUInt32LE(rawSize, sectionHeaderAt + 8);
  bytes.writeUInt32LE(SECTION_RVA, sectionHeaderAt + 12);
  bytes.writeUInt32LE(rawSize, sectionHeaderAt + 16);
  bytes.writeUInt32LE(HEADERS, sectionHeaderAt + 20);
  for (const [name, at] of nameOffsets) bytes.write(name, at, 'latin1');
  const rva = (at) => SECTION_RVA + (at - HEADERS);
  imports.forEach((name, i) => bytes.writeUInt32LE(rva(nameOffsets.get(name)), importsAt + i * 20 + 12));
  delayImports.forEach((name, i) => {
    bytes.writeUInt32LE(1, delaysAt + i * 32); // attributes: the name field is an RVA
    bytes.writeUInt32LE(rva(nameOffsets.get(name)), delaysAt + i * 32 + 4);
  });
  return {
    bytes,
    layout: { peAt: PE_AT, optionalAt, sectionHeaderAt, importDirectoryAt, delayDirectoryAt, importsAt, delaysAt, namesAt, nameAt: (name) => nameOffsets.get(name), rva },
  };
}

/** Just the bytes of `buildPe`. */
export const peBytes = (options) => buildPe(options).bytes;
