#!/usr/bin/env node
// What the Linux programs and libraries of a fetched tools folder ask of the system (Task 230a, design 6.8; finding 6.4 and 9): the libraries each ELF file needs and the versions
// it asks of them, checked against the FLOOR the Linux apps promise: glibc 2.36 (Debian 12's libexpat1 sets it), GLIBCXX_3.4.30 and CXXABI_1.3.13 (GCC 12's libstdc++, which every
// floor system has). It reads the files itself, in JavaScript: `readelf` is missing on a clean system and on the Raspberry Pi agent, and a check that needs a tool
// the machine may lack is no check. It reads the loader's own view of a file (the program headers: PT_LOAD, PT_DYNAMIC, then DT_NEEDED, DT_STRTAB, DT_VERNEED), which
// is what ld.so reads and which a file without section headers still has; only the parts it needs are read, so a 170 MB program costs a few kilobytes.
//
//   node scripts/elf-needs.mjs [--verbose] [<folder or file>]     the folder defaults to this machine's tools folder (AIM_BUNDLED_TOOLS_DIR, else vendor/tools/<platform>-<arch>)
//
// Exit code 0 when every ELF file is within the floor, 1 when one is not (or one cannot be read, or the folder holds no ELF file), 2 for a bad command line or a folder that is not there.
// A symbolic link is not followed (the file it names is read where it is), a file that is no ELF file is skipped in a folder and is a problem when named directly.
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { printable } from './printable.mjs';
import { fetchedToolsDir, platformKey } from './tools-manifest.mjs';

const ROOT = path.join(import.meta.dirname, '..');
/** The most the Linux apps ask of the system: the highest version of each family a file may ask for. */
export const FLOOR = { GLIBC: [2, 36], GLIBCXX: [3, 4, 30], CXXABI: [1, 3, 13] };

const MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const PT_LOAD = 1;
const PT_DYNAMIC = 2;
const DT = { NULL: 0, NEEDED: 1, STRTAB: 5, STRSZ: 10, VERNEED: 0x6ffffffe, VERNEEDNUM: 0x6fffffff };
const MACHINES = new Map([[0x3e, 'x86-64'], [0xb7, 'AArch64']]);
/** Where each class keeps what is read (offsets in the ELF header, in a program header) and how large a dynamic entry is. */
const LAYOUT = {
  64: { phoff: 0x20, phentsize: 0x36, phnum: 0x38, header: 64, type: 0, offset: 8, vaddr: 16, filesz: 32, phMin: 56, dyn: 16 },
  32: { phoff: 0x1c, phentsize: 0x2a, phnum: 0x2c, header: 52, type: 0, offset: 4, vaddr: 8, filesz: 16, phMin: 32, dyn: 8 },
};
const MAX_PROGRAM_HEADERS = 4096;
const MAX_DYNAMIC_BYTES = 1024 * 1024;
const MAX_VERNEED = 65_535;

/** The source of the bytes of a file already in memory. */
export const bufferSource = (bytes) => ({ size: bytes.length, read: (offset, length) => bytes.subarray(offset, offset + length), close: () => undefined });

/** The source of the bytes of a file on disk: read where asked, never whole. `close()` when done. */
export function fileSource(file) {
  const fd = openSync(file, 'r');
  const { size } = fstatSync(fd);
  return {
    size,
    read(offset, length) {
      const buffer = Buffer.alloc(length);
      const got = readSync(fd, buffer, 0, length, offset);
      return buffer.subarray(0, got);
    },
    close: () => closeSync(fd),
  };
}

/** `length` bytes at `offset`, or a refusal that says what was being read when the file ended. */
function need(source, offset, length, what) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > source.size) throw new Error(`the file ends before ${what}`);
  const bytes = source.read(offset, length);
  if (bytes.length < length) throw new Error(`the file ends before ${what}`);
  return bytes;
}

/** The integer readers of one byte order and class. */
function integers(little, bits) {
  const u16 = (b, o) => (little ? b.readUInt16LE(o) : b.readUInt16BE(o));
  const u32 = (b, o) => (little ? b.readUInt32LE(o) : b.readUInt32BE(o));
  const u64 = (b, o) => {
    const value = little ? b.readBigUInt64LE(o) : b.readBigUInt64BE(o);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('a number in the file is too large');
    return Number(value);
  };
  return { u16, u32, word: bits === 64 ? u64 : u32 };
}

/** The class, byte order and machine of the header, or a refusal. */
function headerOf(source) {
  const header = need(source, 0, Math.min(52, source.size), 'its header');
  if (header.length < 4 || !header.subarray(0, 4).equals(MAGIC)) return { notElf: true };
  const full = need(source, 0, 64 <= source.size && header[4] === 2 ? 64 : 52, 'its header');
  const bits = { 1: 32, 2: 64 }[full[4]];
  if (bits === undefined) throw new Error(`an ELF file of class ${full[4]} (neither 32 nor 64 bits)`);
  if (full[5] !== 1 && full[5] !== 2) throw new Error(`an ELF file with byte order ${full[5]}`);
  const int = integers(full[5] === 1, bits);
  const machine = int.u16(full, 0x12);
  return { bits, int, header: full, machine: MACHINES.get(machine) ?? `machine ${machine}` };
}

/** The loadable segments and the dynamic one, from the program headers. */
function segmentsOf(source, { bits, int, header }) {
  const layout = LAYOUT[bits];
  const entry = int.u16(header, layout.phentsize);
  const count = int.u16(header, layout.phnum);
  if (count === 0) return { loads: [], dynamic: undefined }; // a relocatable object (a .o file) has none: the loader never sees it
  if (count > MAX_PROGRAM_HEADERS || entry < layout.phMin) throw new Error('its program headers are not a table this reader knows');
  const table = need(source, int.word(header, layout.phoff), count * entry, 'its program headers');
  const loads = [];
  let dynamic;
  for (let i = 0; i < count; i += 1) {
    const at = i * entry;
    const segment = { offset: int.word(table, at + layout.offset), vaddr: int.word(table, at + layout.vaddr), size: int.word(table, at + layout.filesz) };
    const type = int.u32(table, at + layout.type);
    if (type === PT_LOAD) loads.push(segment);
    else if (type === PT_DYNAMIC && dynamic === undefined) dynamic = segment;
  }
  return { loads, dynamic };
}

/** Where in the file the loader finds the virtual address `address`. */
function offsetOfAddress(loads, address, what) {
  const load = loads.find((l) => address >= l.vaddr && address < l.vaddr + l.size);
  if (load === undefined) throw new Error(`${what} is at an address that is in no segment of the file`);
  return load.offset + (address - load.vaddr);
}

/** The entries of the dynamic table that matter: the offsets of the needed names, the string table and the version-needs table. */
function dynamicEntries(source, dynamic, { bits, int }) {
  if (dynamic.size > MAX_DYNAMIC_BYTES) throw new Error('its dynamic table is larger than 1 MiB');
  const bytes = need(source, dynamic.offset, dynamic.size, 'its dynamic table');
  const step = LAYOUT[bits].dyn;
  const found = { needed: [] };
  for (let at = 0; at + step <= bytes.length; at += step) {
    const tag = int.word(bytes, at);
    const value = int.word(bytes, at + step / 2);
    if (tag === DT.NULL) break;
    if (tag === DT.NEEDED) found.needed.push(value);
    else if (tag === DT.STRTAB) found.strtab = value;
    else if (tag === DT.STRSZ) found.strsz = value;
    else if (tag === DT.VERNEED) found.verneed = value;
    else if (tag === DT.VERNEEDNUM) found.verneedNum = value;
  }
  return found;
}

/** The text of the C string at `at` in `table`. */
function stringAt(table, at) {
  if (at >= table.length) throw new Error('a name points outside the string table');
  const end = table.indexOf(0, at);
  if (end === -1) throw new Error('a name in the string table does not end');
  return table.toString('latin1', at, end);
}

/** The version-needs table: `[{ file, name }]` for each version asked of each library. */
function versionsOf(source, found, context, table) {
  const { loads, int } = context;
  if (found.verneed === undefined || found.verneedNum === undefined) return [];
  if (found.verneedNum > MAX_VERNEED) throw new Error('its version-needs table claims more entries than a file can hold');
  const versions = [];
  let position = offsetOfAddress(loads, found.verneed, 'its version-needs table');
  for (let i = 0; i < found.verneedNum; i += 1) {
    const record = need(source, position, 16, 'the end of its version-needs table');
    const count = int.u16(record, 2);
    const file = stringAt(table, int.u32(record, 4));
    let aux = position + int.u32(record, 8);
    for (let j = 0; j < count; j += 1) {
      const entry = need(source, aux, 16, 'the end of its version-needs table');
      versions.push({ file, name: stringAt(table, int.u32(entry, 8)) });
      aux += int.u32(entry, 12);
    }
    const next = int.u32(record, 12);
    if (next === 0 && i < found.verneedNum - 1) throw new Error('its version-needs table ends before the count it declares');
    position += next;
  }
  return versions;
}

/** Everything read from a dynamic ELF file whose segments are known. */
function dynamicNeeds(source, context, dynamic) {
  const found = dynamicEntries(source, dynamic, context);
  if (found.strtab === undefined || found.strsz === undefined) throw new Error('it has no string table');
  if (found.strsz > source.size) throw new Error(`its string table (${found.strsz} bytes) is larger than the file`);
  const table = need(source, offsetOfAddress(context.loads, found.strtab, 'its string table'), found.strsz, 'its string table');
  return { needed: found.needed.map((at) => stringAt(table, at)), versions: versionsOf(source, found, context, table) };
}

/**
 * What an ELF file needs: `{ ok: true, bits, machine, dynamic, needed: [soname], versions: [{ file, name }] }` (a static program has `dynamic: false` and needs nothing),
 * `{ ok: false, reason: 'not an ELF file' }` for anything without the magic number, or `{ ok: false, reason }` for an ELF file that cannot be read (truncated, a table
 * that lies). `source` is `bufferSource(bytes)` or `fileSource(path)`. Nothing throws.
 */
export function parseElf(source) {
  try {
    const head = headerOf(source);
    if (head.notElf) return { ok: false, reason: 'not an ELF file' };
    const { loads, dynamic } = segmentsOf(source, head);
    const base = { ok: true, bits: head.bits, machine: head.machine };
    if (dynamic === undefined) return { ...base, dynamic: false, needed: [], versions: [] };
    return { ...base, dynamic: true, ...dynamicNeeds(source, { loads, int: head.int, bits: head.bits }, dynamic) };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

/** Orders two version number lists numerically (2.4 below 2.36), a missing number being 0. */
export function compareVersions(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** `GLIBC_2.36` as `{ family: 'GLIBC', numbers: [2, 36] }`; undefined for GLIBC_PRIVATE and any name that is no family and number. */
function versionOf(name) {
  const at = name.indexOf('_');
  const family = name.slice(0, at);
  const numbers = name.slice(at + 1).split('.');
  if (at <= 0 || !/^[A-Z]+$/.test(family) || numbers.some((n) => !/^\d+$/.test(n))) return undefined;
  return { family, numbers: numbers.map(Number) };
}

/** What each version asked is above the floor: one sentence each, in the order of the file. A family the floor has no number for is not checked. */
export function versionProblems(versions, floor = FLOOR) {
  const problems = [];
  for (const { file, name } of versions) {
    const asked = versionOf(name);
    const limit = asked === undefined ? undefined : floor[asked.family];
    if (limit !== undefined && compareVersions(asked.numbers, limit) > 0) problems.push(`asks for ${printable(name)} of ${printable(file)}, above the floor ${asked.family}_${limit.join('.')}`);
  }
  return problems;
}

/** The highest version of each family of the floor among `versions`: `{ GLIBC: [2, 28] }`. */
function highestOf(versions, floor) {
  const highest = {};
  for (const { name } of versions) {
    const asked = versionOf(name);
    if (asked === undefined || floor[asked.family] === undefined) continue;
    if (highest[asked.family] === undefined || compareVersions(asked.numbers, highest[asked.family]) > 0) highest[asked.family] = asked.numbers;
  }
  return highest;
}

/** The regular files under `target` (a file is itself), by relative path with forward slashes, in name order; a link is not followed and not listed. */
function filesUnder(target) {
  const top = lstatSync(target);
  if (top.isFile()) return [{ full: target, relative: path.basename(target), named: true }];
  if (!top.isDirectory()) throw new Error(`${target} is neither a file nor a folder`);
  const found = [];
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).toSorted((a, b) => (a.name < b.name ? -1 : 1))) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), relative);
      else if (entry.isFile()) found.push({ full: path.join(dir, entry.name), relative, named: false });
    }
  };
  walk(target, '');
  return found;
}

/**
 * One file: `{ isElf, problems: [string], elf }`. A file that is no ELF file is not one (and a problem only when it was `named` directly); an ELF file that cannot be read is one with a problem;
 * one that reads is judged against `floor`.
 */
function checkOne({ full, named }, floor) {
  const source = fileSource(full);
  const elf = parseElf(source);
  source.close();
  if (!elf.ok && elf.reason === 'not an ELF file') return { isElf: false, problems: named ? ['is not an ELF file'] : [] };
  if (!elf.ok) return { isElf: true, problems: [`is an ELF file that cannot be read: ${printable(elf.reason)}`] };
  return { isElf: true, problems: versionProblems(elf.versions, floor), elf };
}

/**
 * Checks every file under `target` (a folder, or one file) against `floor`: `{ files, elf, problems: [{ file, problem }], highest }`. A file that is no ELF file is skipped
 * in a folder and is a problem when it is `target` itself; an ELF file that cannot be read, and a folder with no ELF file at all, are problems. `onElf({ file, elf })` is called
 * for each ELF file read (the verbose listing). Throws when `target` is not there.
 */
function checkNow(target, { floor = FLOOR, onElf } = {}) {
  const files = filesUnder(target);
  const problems = [];
  const all = [];
  let elfCount = 0;
  for (const entry of files) {
    const one = checkOne(entry, floor);
    if (one.isElf) elfCount += 1;
    for (const problem of one.problems) problems.push({ file: entry.relative, problem });
    if (one.elf === undefined) continue;
    all.push(...one.elf.versions);
    onElf?.({ file: entry.relative, elf: one.elf });
  }
  if (elfCount === 0 && problems.length === 0) problems.push({ file: '.', problem: 'holds no ELF file: nothing was checked' });
  return { files: files.length, elf: elfCount, problems, highest: highestOf(all, floor) };
}

/** `checkNow` as a promise: a target that is not there rejects (the command says so), it does not throw at the caller. */
export const checkPath = (target, options) => Promise.resolve().then(() => checkNow(target, options));

// ── the command ──────────────────────────────────────────────────────────────────────────────────────────────────────

const USAGE = 'usage: elf-needs.mjs [--verbose] [<folder or file>]';
/** The highest of each family, in the floor's order: `GLIBC_2.28, GLIBCXX_3.4.21`. */
const versionText = (highest) => Object.keys(FLOOR).filter((family) => highest[family] !== undefined).map((family) => `${family}_${highest[family].join('.')}`).join(', ');

/** The line of `--verbose` for one ELF file. */
function describe({ file, elf }) {
  const asks = versionText(highestOf(elf.versions, FLOOR));
  const needs = elf.needed.length === 0 ? 'nothing' : elf.needed.map((name) => printable(name)).join(', ');
  const asked = asks === '' ? 'asks no versioned symbol' : 'asks ' + asks;
  return `${printable(file)}: ${elf.machine}, needs ${needs}; ${asked}`;
}

/** The target of a run: the argument, else this machine's tools folder, or undefined and the sentence that says there is none. */
function targetOf(positional, deps) {
  if (positional.length > 0) return { target: path.resolve(positional[0]) };
  const root = deps.root ?? ROOT;
  const key = platformKey(deps.platform ?? process.platform, deps.arch ?? process.arch);
  const folder = fetchedToolsDir(root, key, deps.env ?? process.env);
  return folder === undefined ? { why: 'no tools folder: AIM_BUNDLED_TOOLS_DIR is set to nothing' } : { target: folder };
}

/** The floor as the summary says it: `GLIBC_2.36, GLIBCXX_3.4.30, CXXABI_1.3.13`. */
const floorText = () => Object.entries(FLOOR).map(([family, numbers]) => `${family}_${numbers.join('.')}`).join(', ');

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** The lines a finished check prints, and the exit code: 0 within the floor, 1 otherwise. */
function report(done, log) {
  for (const { file, problem } of done.problems) log(`${printable(file)}: ${problem}`);
  const counts = `${done.files} files, ${done.elf} ELF`;
  if (done.problems.length === 0) {
    const highest = versionText(done.highest);
    const asked = highest === '' ? '' : '; the highest asked: ' + highest;
    log(`elf-needs: ${counts}, within the floor (${floorText()})${asked}`);
    return 0;
  }
  const bad = new Set(done.problems.map((p) => p.file)).size;
  log(`elf-needs: ${plural(done.problems.length, 'problem')} in ${plural(bad, 'file')} (${counts}; the floor is ${floorText()})`);
  return 1;
}

/** The command line: `{ verbose, positional }`, or `{ problem }` with the sentence for a bad one. */
function parseArgs(argv) {
  const unknown = argv.find((arg) => arg.startsWith('--') && arg !== '--verbose');
  const positional = argv.filter((arg) => !arg.startsWith('--'));
  if (unknown !== undefined) return { problem: 'unknown option ' + unknown };
  if (positional.length > 1) return { problem: 'one folder or file at most' };
  return { verbose: argv.includes('--verbose'), positional };
}

/** The command: resolves with the exit code. `deps` are the test seams: `log`, `error`, `root`, `platform`, `arch`, `env`. */
export async function main(argv, deps = {}) {
  const log = deps.log ?? ((line) => console.log(line));
  const error = deps.error ?? ((line) => console.error(line));
  const args = parseArgs(argv);
  if (args.problem !== undefined) {
    error(`elf-needs: ${args.problem}\n${USAGE}`);
    return 2;
  }
  const { target, why } = targetOf(args.positional, deps);
  if (target === undefined) {
    error(`elf-needs: ${why}`);
    return 2;
  }
  try {
    return report(await checkPath(target, { onElf: args.verbose ? (entry) => log(describe(entry)) : undefined }), log);
  } catch (e) {
    error(`elf-needs: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2)).catch((e) => {
    console.error(`elf-needs: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  });
}
