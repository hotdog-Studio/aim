// A test helper (not a test): builds minimal PE files for the tests of the import walks (scripts/ci-images-probe.test.mjs, scripts/pe-imports.test.mjs, scripts/ci-images-base.test.mjs).
import { Buffer } from 'node:buffer';

/**
 * A minimal PE32+ file: one section holding an import table (and a delay-load table) that names the given DLLs. It is not runnable, it is only what the import walk reads;
 * the layout is the documented one (DOS header with e_lfanew at 60, "PE\0\0", the COFF header, a 240-byte optional header whose data directories start at +112, one section header).
 */
export function fakePe({ imports = [], delay = [] } = {}) {
  const RVA = 0x1000;
  const RAW = 0x200;
  const section = Buffer.alloc(0x400);
  let at = 0;
  const table = (names, size, nameAt) => {
    const start = at;
    at += size * (names.length + 1);
    names.forEach((name, i) => {
      section.write(name, at, 'latin1');
      section.writeUInt32LE(RVA + at, start + i * size + nameAt);
      at += name.length + 1;
    });
    return names.length === 0 ? 0 : RVA + start;
  };
  const importRva = table(imports, 20, 12);
  const delayRva = table(delay, 32, 4);
  const head = Buffer.alloc(RAW);
  head.writeUInt32LE(64, 60);
  head.writeUInt32LE(0x4550, 64);
  head.writeUInt16LE(0x8664, 68);
  head.writeUInt16LE(1, 70);
  head.writeUInt16LE(240, 84);
  head.writeUInt16LE(0x20b, 88);
  head.writeUInt32LE(importRva, 88 + 112 + 8);
  head.writeUInt32LE(delayRva, 88 + 112 + 13 * 8);
  const sh = 88 + 240;
  head.write('.idata', sh, 'latin1');
  head.writeUInt32LE(0x400, sh + 8);
  head.writeUInt32LE(RVA, sh + 12);
  head.writeUInt32LE(0x400, sh + 16);
  head.writeUInt32LE(RAW, sh + 20);
  return Buffer.concat([head, section]);
}
