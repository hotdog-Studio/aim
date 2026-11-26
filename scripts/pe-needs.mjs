#!/usr/bin/env node
// What a Windows program needs to start (Task w3vcrt, Jenkins build 13): `corepack pnpm tools:pe-needs` reads the import tables of the programs the fetched
// tools provide and says which DLLs each of them needs that are NEITHER beside it NOR among Windows' own. Build 13 showed why: Hugin's nine programs did not start
// on a fresh Windows 11 ("exited 3221225781", 0xC0000135, STATUS_DLL_NOT_FOUND) because Microsoft's Visual C++ runtime is not part of Windows; the owner's PC has it
// (some other program installed it), so every local gate was green. The rule here is the one the Windows loader applies to a program started by its own path:
//
//   a load-time import is met when a file of that name is in the program's own folder (and that file's imports are then read in turn, once), or when the
//   name is one of Windows' own DLLs (the api-ms-win-* and ext-ms-* sets, and the explicit list below, read from a Windows 11 that has no Visual C++ product);
//   anything else is unmet. A name of Microsoft's redistributable families (vcruntime*, msvcp*, vcomp*, concrt*, vccorlib*, mfc*, atl*) is NEVER Windows' own,
//   whatever a list says: those travel with a product, and an unmet one is exactly build 13's failure.
//
// A delay-load import is not a load failure (the program starts and fails only when it first calls into that DLL), so it is reported apart. Every read is
// bounded by what the file says about itself and by caps of its own; garbled input (a truncated header, a table that points outside the file, a name with no
// terminator, two DLLs that import each other) is a clear PeError or a finished walk, never a crash or an endless loop.
//
//   corepack pnpm tools:pe-needs                      the fetched tools folder of this machine (AIM_BUNDLED_TOOLS_DIR, else vendor/tools/<platform>-<arch>)
//   corepack pnpm tools:pe-needs --dir=<folder>       the folder named (the `win32-x64` folder of tools)
//   Exit code 0 when every program found meets its imports, 1 when one does not (or cannot be read), 2 for a bad command line.
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { existsSync, lstatSync } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { plain } from './plain-text.mjs';
import { fetchedToolsDir, loadManifest, nodeOf, platformKey, toolsOf } from './tools-manifest.mjs';

const ROOT = path.join(import.meta.dirname, '..');

/** A file that is not a PE image, or one whose headers or tables contradict themselves: said, never thrown past the walk. */
export class PeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PeError';
  }
}

export const MACHINES = new Map([[0x8664, 'x64'], [0x14c, 'x86'], [0xaa64, 'arm64']]);

// The caps: no real program is near any of them, and a file that is has made its own tables lie.
const MAX_SECTIONS = 96;
const MAX_DIRECTORIES = 16;
const MAX_DESCRIPTORS = 1024;
const MAX_NAME = 260;
const MAX_READ = 4 * 1024 * 1024;
const IMPORT_DIRECTORY = 1;
const DELAY_DIRECTORY = 13;
const IMPORT_SIZE = 20;
const DELAY_SIZE = 32;
const SECTION_SIZE = 40;
/**
 * The caps of one program's walk. Distinct DLL names that are unmet: a real program needs a handful, 4,096 is far above any and keeps the lists and the messages small.
 * Files read: Hugin's folder holds about 84 files and the biggest closure of any bundled program is a fraction of that; 1,024 is far above any and stops a folder of
 * thousands of DLLs that import one another (each is read once, but a hostile or broken archive could make the walk read all of them).
 */
const MAX_NAMES = 4096;
const MAX_FILES = 1024;

// ── Windows' own DLLs ───────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The DLLs of C:\Windows\System32 of a fresh Windows 11 (build 26300, the-windows-agent, no Visual C++ product installed) that the bundled programs import, read on
 * 2026-11-25: 34 names, the ones that were there of the 38 the programs need besides the api-ms-win-* sets (the other four are Microsoft's Visual C++ runtime files).
 * The list holds 35 names: those 34, and `dnsapi.dll`, which joined on 2026-11-26: sharp's libvips needs it, and the same PC has it in System32 ("Windows Operating System"). `DWrite.dll` (which AIM.exe imports) is
 * Windows' too, on the same PC, and is not listed because nothing here reads AIM.exe.
 * A name is added here only after it was seen in System32 of such a PC; the redistributable families below are refused whatever this holds.
 */
export const WINDOWS_OWN = new Set([
  'advapi32.dll', 'avicap32.dll', 'avrt.dll', 'bcrypt.dll', 'bcryptprimitives.dll', 'comctl32.dll', 'comdlg32.dll', 'crypt32.dll', 'dbghelp.dll', 'dnsapi.dll', 'gdi32.dll',
  'gdiplus.dll', 'glu32.dll', 'iphlpapi.dll', 'kernel32.dll', 'msimg32.dll', 'msvcrt.dll', 'ncrypt.dll', 'ntdll.dll', 'ole32.dll', 'oleacc.dll', 'oleaut32.dll',
  'opengl32.dll', 'powrprof.dll', 'psapi.dll', 'rpcrt4.dll', 'shell32.dll', 'shlwapi.dll', 'user32.dll', 'userenv.dll', 'uxtheme.dll', 'version.dll', 'winmm.dll',
  'ws2_32.dll', 'winspool.drv',
]);

/** Microsoft's redistributable families: they travel with a product and are never Windows' own (`msvcrt.dll` is Windows', and is not of these). */
const REDISTRIBUTABLE = /^(?:vcruntime|msvcp|vcomp|concrt|vccorlib|mfc|atl)/;
/** The API-set names Windows resolves itself. */
const API_SET = /^(?:api-ms-win-|ext-ms-)/;

/** Whether `name` is one of Windows' own DLLs. */
export function isWindowsOwn(name) {
  const lower = name.toLowerCase();
  if (REDISTRIBUTABLE.test(lower)) return false;
  return API_SET.test(lower) || WINDOWS_OWN.has(lower);
}

// ── a byte source that cannot read outside the file ─────────────────────────────────────────────────────────────────

/** A source over a Buffer (the tests', and a small file's): `read(offset, length)` resolves with exactly that many bytes or throws a PeError. */
export function bufferSource(buffer) {
  const read = (offset, length) => {
    try {
      return Promise.resolve(sliceOf(buffer, offset, length));
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
  };
  return { size: buffer.length, read };
}

function sliceOf(buffer, offset, length) {
  if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length < 0 || length > MAX_READ || offset + length > buffer.length) {
    throw new PeError(`it points outside the file (${length} bytes at ${offset}, the file has ${buffer.length})`);
  }
  return buffer.subarray(offset, offset + length);
}

/** Runs `use(source)` over the file at `file`, read with positional reads (a 100 MB program is not read whole), and closes it. */
export async function withFileSource(file, use) {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const read = async (offset, length) => {
      if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length < 0 || length > MAX_READ || offset + length > size) {
        throw new PeError(`it points outside the file (${length} bytes at ${offset}, the file has ${size})`);
      }
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      if (bytesRead !== length) throw new PeError(`the file ended while it was read (${bytesRead} of ${length} bytes at ${offset})`);
      return buffer;
    };
    return await use({ size, read });
  } finally {
    await handle.close();
  }
}

// ── the headers ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** The headers of a PE image: `{ machine, bits, imageBase, sizeOfHeaders, sections, directories }`; a PeError when it is not one. */
export async function readHeaders(source) {
  if (source.size < 64) throw new PeError(`it is ${source.size} bytes, too short for a DOS header: not a Windows program`);
  const dos = await source.read(0, 64);
  if (dos.readUInt16LE(0) !== 0x5a4d) throw new PeError('it does not start with MZ: not a Windows program');
  const at = dos.readUInt32LE(0x3c);
  if (at < 64 || at + 24 > source.size) throw new PeError(`its PE header is at ${at}, outside a file of ${source.size} bytes`);
  const coff = await source.read(at, 24);
  if (coff.readUInt32LE(0) !== 0x00004550) throw new PeError('it has no PE signature');
  const sections = coff.readUInt16LE(6);
  const optionalSize = coff.readUInt16LE(20);
  if (sections > MAX_SECTIONS) throw new PeError(`it says it has ${sections} sections`);
  const optional = await source.read(at + 24, Math.min(optionalSize, 240));
  const fields = optionalFields(optional, optionalSize);
  const table = await source.read(at + 24 + optionalSize, sections * SECTION_SIZE);
  return { machine: coff.readUInt16LE(4), ...fields, sections: sectionsOf(table, sections) };
}

/** The part of the optional header the walk needs: PE32 or PE32+, the image base, the size of the headers and the data directories. */
function optionalFields(optional, declaredSize) {
  if (optional.length < 96) throw new PeError('its optional header is too short');
  const magic = optional.readUInt16LE(0);
  if (magic !== 0x10b && magic !== 0x20b) throw new PeError(`its optional header has the magic 0x${magic.toString(16)}: neither PE32 nor PE32+`);
  const plus = magic === 0x20b;
  const countAt = plus ? 108 : 92;
  const first = countAt + 4;
  if (optional.length < first) throw new PeError('its optional header is too short for PE32+');
  const count = Math.min(optional.readUInt32LE(countAt), MAX_DIRECTORIES);
  if (declaredSize < first + count * 8 || optional.length < first + count * 8) throw new PeError('its optional header does not hold the data directories it declares');
  const directories = [];
  for (let i = 0; i < count; i += 1) directories.push({ rva: optional.readUInt32LE(first + i * 8), size: optional.readUInt32LE(first + i * 8 + 4) });
  const imageBase = plus ? Number(optional.readBigUInt64LE(24)) : optional.readUInt32LE(28);
  return { bits: plus ? 64 : 32, imageBase, sizeOfHeaders: optional.readUInt32LE(60), directories };
}

function sectionsOf(table, count) {
  const sections = [];
  for (let i = 0; i < count; i += 1) {
    const at = i * SECTION_SIZE;
    sections.push({ virtualSize: table.readUInt32LE(at + 8), virtualAddress: table.readUInt32LE(at + 12), rawSize: table.readUInt32LE(at + 16), rawPointer: table.readUInt32LE(at + 20) });
  }
  return sections;
}

/** The machine of a PE image as a word (`x64`, `x86`, `arm64`, or `0x....`); a PeError when the file is none. */
export async function machineOf(source) {
  const { machine } = await readHeaders(source);
  return MACHINES.get(machine) ?? `0x${machine.toString(16)}`;
}

/** The file offset of `rva`: inside the headers, or inside the raw data of a section; a PeError when it is nowhere in the file. */
export function offsetOf(headers, rva, size) {
  if (rva < headers.sizeOfHeaders) return rva;
  for (const s of headers.sections) {
    const extent = s.virtualSize > 0 ? Math.min(s.virtualSize, s.rawSize) : s.rawSize;
    if (rva >= s.virtualAddress && rva - s.virtualAddress < extent) return s.rawPointer + (rva - s.virtualAddress);
  }
  throw new PeError(`the address 0x${rva.toString(16)} is in no section of a file of ${size} bytes`);
}

// ── the tables ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** The NUL-terminated name at `rva`; a PeError when it has no terminator within MAX_NAME bytes or holds a control character. */
async function nameAt(source, headers, rva) {
  const offset = offsetOf(headers, rva, source.size);
  const length = Math.min(MAX_NAME, source.size - offset);
  const bytes = await source.read(offset, length);
  const end = bytes.indexOf(0);
  if (end === -1) throw new PeError(`a DLL name at 0x${rva.toString(16)} has no terminator within ${MAX_NAME} bytes`);
  if (end === 0) throw new PeError(`a DLL name at 0x${rva.toString(16)} is empty`);
  const name = bytes.toString('latin1', 0, end);
  // eslint-disable-next-line no-control-regex -- a control character (C0, DEL or C1) in a DLL name is exactly what is refused
  if (/[\u0000-\u001f\u007f-\u009f]/.test(name)) throw new PeError(`a DLL name at 0x${rva.toString(16)} holds a control character`);
  return name;
}

/**
 * The DLL names of one descriptor table: `size` bytes each, ended by an all-zero entry; `nameRvaOf(entry)` gives the name's address. A table with no
 * terminator within MAX_DESCRIPTORS entries, or that runs past the file, is a PeError.
 */
async function tableNames(source, headers, directory, { size, nameRvaOf, label }) {
  const names = [];
  if (directory === undefined || directory.rva === 0) return names;
  const start = offsetOf(headers, directory.rva, source.size);
  // One read for the whole table (at most MAX_DESCRIPTORS entries, and never past the end of the file), then the entries are looked at in memory.
  const table = await source.read(start, Math.max(0, Math.min(MAX_DESCRIPTORS * size, source.size - start)));
  for (let i = 0; i < MAX_DESCRIPTORS; i += 1) {
    if ((i + 1) * size > table.length) throw new PeError(`it points outside the file (its ${label} table runs past the end of a file of ${source.size} bytes)`);
    const entry = table.subarray(i * size, (i + 1) * size);
    if (entry.every((byte) => byte === 0)) return names;
    const rva = nameRvaOf(entry);
    if (rva === 0) throw new PeError(`an entry of its ${label} table has no name`);
    names.push(await nameAt(source, headers, rva)); // NOSONAR S9382: the names are read one by one, in the table's order
  }
  throw new PeError(`its ${label} table has no terminator within ${MAX_DESCRIPTORS} entries`);
}

/** Drops a repeated name (any case), keeping the first spelling. */
function distinct(names) {
  const seen = new Set();
  return names.filter((name) => !seen.has(name.toLowerCase()) && seen.add(name.toLowerCase()));
}

/** The load-time and the delay-load imports of the PE image `source`, with its machine and bitness: `{ machine, bits, imports, delayImports }`. */
export async function importsOf(source) {
  const headers = await readHeaders(source);
  const imports = await tableNames(source, headers, headers.directories[IMPORT_DIRECTORY], { size: IMPORT_SIZE, nameRvaOf: (entry) => entry.readUInt32LE(12), label: 'import' });
  const delay = await tableNames(source, headers, headers.directories[DELAY_DIRECTORY], {
    size: DELAY_SIZE,
    // Bit 0 of the attributes says the name is an RVA (every modern linker); without it the field is a virtual address.
    nameRvaOf: (entry) => (entry.readUInt32LE(0) & 1 ? entry.readUInt32LE(4) : Math.max(0, entry.readUInt32LE(4) - headers.imageBase)),
    label: 'delay-import',
  });
  return { machine: MACHINES.get(headers.machine) ?? `0x${headers.machine.toString(16)}`, bits: headers.bits, imports: distinct(imports), delayImports: distinct(delay) };
}

// ── the walk ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The regular files of `folder` by lower-case name (a link or a folder is not a DLL the loader would take as ours). */
async function filesOf(folder) {
  const files = new Map();
  for (const entry of await readdir(folder, { withFileTypes: true })) if (entry.isFile()) files.set(entry.name.toLowerCase(), entry.name);
  return files;
}

/**
 * What the program at `program` needs that is not met: its own folder is searched for each load-time import (a file found there is read in turn, once) and
 * Windows' own DLLs are accepted. Resolves with `{ program, unmet: [{ dll, neededBy: [file names] }], delayed: [names], unreadable: [{ file, reason }], read }`;
 * `unreadable` holds a file of the walk that is not a readable PE (the program itself, or a DLL beside it). Never throws for a bad PE.
 */
export async function programNeeds(program) {
  const folder = path.dirname(program);
  const here = await filesOf(folder);
  const state = { unmet: new Map(), delayed: new Map(), unreadable: [], visited: new Set() };
  const queue = [path.join(folder, here.get(path.basename(program).toLowerCase()) ?? path.basename(program))];
  try {
    while (queue.length > 0) {
      const file = queue.shift();
      if (state.visited.has(file.toLowerCase())) continue;
      if (state.visited.size >= MAX_FILES) throw new PeError(`the walk of what it needs would read more than ${MAX_FILES} files: refused`);
      state.visited.add(file.toLowerCase());
      queue.push(...(await visitFile(file, folder, here, state))); // NOSONAR S9382: breadth first, one file at a time
    }
  } catch (e) {
    if (!(e instanceof PeError)) throw e;
    state.unreadable.push({ file: path.basename(program), reason: e.message });
  }
  return {
    program,
    unmet: [...state.unmet.values()].toSorted((a, b) => a.dll.localeCompare(b.dll)),
    delayed: [...state.delayed.values()].map((entry) => entry.dll).toSorted((a, b) => a.localeCompare(b)),
    unreadable: state.unreadable,
    read: state.visited.size,
  };
}

/** Reads one file of the walk into `state` and returns the files beside it that it imports (to be read in turn). */
async function visitFile(file, folder, here, state) {
  const found = await readOne(file);
  if (found.reason !== undefined) {
    state.unreadable.push({ file: path.basename(file), reason: found.reason });
    return [];
  }
  const next = [];
  for (const dll of found.imports) {
    const beside = here.get(dll.toLowerCase());
    if (beside !== undefined) next.push(path.join(folder, beside));
    else if (!isWindowsOwn(dll)) note(state.unmet, dll, path.basename(file));
  }
  for (const dll of found.delayImports) if (!here.has(dll.toLowerCase()) && !isWindowsOwn(dll)) note(state.delayed, dll, path.basename(file));
  return next;
}

/** Records that `file` needs `dll`, keyed by the lower-case name (so a lookup is one step, not a scan of every name), under the first spelling seen; a PeError past MAX_NAMES distinct names. */
function note(into, dll, file) {
  const key = dll.toLowerCase();
  const known = into.get(key);
  if (known !== undefined) {
    if (!known.neededBy.includes(file)) known.neededBy.push(file);
    return;
  }
  if (into.size >= MAX_NAMES) throw new PeError(`it needs more than ${MAX_NAMES} distinct DLL names that are neither beside it nor Windows' own: refused`);
  into.set(key, { dll, neededBy: [file] });
}

/** One file's imports, or the reason it cannot be read. */
async function readOne(file) {
  try {
    return await withFileSource(file, importsOf);
  } catch (e) {
    if (e instanceof PeError) return { reason: e.message };
    if (e?.code === 'ENOENT' || e?.code === 'EISDIR' || e?.code === 'EPERM' || e?.code === 'EACCES') return { reason: `it cannot be read (${e.code})` };
    throw e;
  }
}

/** The host program a native addon is loaded into: an addon built with node-addon-api imports it `delay`-loaded, to find the functions of the process that loaded it. */
const ADDON_HOST = 'node.exe';

/**
 * `programNeeds` for a native addon (a `.node` file, which is a DLL that Node loads). One thing differs from a program: the addon's DELAYED import of `node.exe` is the
 * host that loads it, not a file it lacks, so it is not said. That holds for a `.node` file only: any other file keeps every delayed name it has, and a load-time
 * import of `node.exe` stays unmet for every file. What the loader searches is the ADDON's folder: Node opens an addon with libuv's `uv_dlopen`, which asks Windows
 * for `LoadLibraryExW` with `LOAD_WITH_ALTERED_SEARCH_PATH`, and with an absolute path that flag makes the loader look in the directory of the file it loads, not in the
 * directory of the program (Microsoft's documentation of `LoadLibraryEx`; libuv's `src/win/dl.c`, not on this PC and not read, so that call is from the documentation of
 * `uv_dlopen` and of the flag). So an import is met "beside" the `.node` file, never beside `node.exe`, which is what `programNeeds` reads.
 */
export async function addonNeeds(file) {
  const result = await programNeeds(file);
  if (!file.toLowerCase().endsWith('.node')) return result;
  return { ...result, delayed: result.delayed.filter((name) => name.toLowerCase() !== ADDON_HOST) };
}

/** Whether a result of `programNeeds` is clean. */
export const meets = (result) => result.unmet.length === 0 && result.unreadable.length === 0;

/** The sentence that says what a program lacks (empty when nothing); `label` names the program as the reader knows it. */
export function describeNeeds(result, label = path.basename(result.program)) {
  const parts = [];
  if (result.unmet.length > 0) {
    const names = result.unmet.map((u) => u.dll).join(', ');
    parts.push(`${label} needs ${names}, which ${result.unmet.length === 1 ? 'is' : 'are'} neither beside it nor among Windows' own DLLs: it would start only on a PC that happens to have ${result.unmet.length === 1 ? 'it' : 'them'}`);
  }
  if (result.unreadable.length > 0) {
    const files = result.unreadable.map((u) => plain(u.file) + ' cannot be read as a Windows program (' + u.reason + ')');
    parts.push(label + ': ' + files.join('; '));
  }
  return parts.join('; ');
}

// ── a tool, and a tools folder ───────────────────────────────────────────────────────────────────────────────────────

/** The program file of `name` in a tool's folder: `<folder>/<name>.exe` or `<folder>/bin/<name>.exe`, or undefined. */
export function programFile(folder, name, stat = lstatSync) {
  return [folder, path.join(folder, 'bin')].map((place) => path.join(place, `${name}.exe`)).find((file) => isPlainFile(file, stat));
}

/** Whether `file` is a regular file itself: judged with lstat, so a link (which a program of the folder is never) is not one and is never opened. */
function isPlainFile(file, stat) {
  try {
    return stat(file).isFile();
  } catch {
    return false;
  }
}

/** The programs a manifest entry has the fetch check: what it provides and what it only has to hold. */
export const programsOf = (tool) => [...tool.provides, ...(tool.alsoChecks ?? [])];

/**
 * `programNeeds` for every program of `tool` found in `folder`: `{ failing, waived, delayed }`. `failing`: the programs that do not meet their imports (strictly:
 * an unmet need is an unmet need). `waived`: what the CALLER chose not to count, `options.waive` (lower-case names): the fetch's own step for a tool that borrows a
 * runtime file from another tool in its last pass, which has not been placed yet; no manifest field and no other place waives anything. `delayed`: per program, the
 * delay-loaded DLLs that are nowhere (not a failure). A program that is not found is not this check's to report.
 */
export async function toolNeeds(folder, tool, check = programNeeds, { waive = [] } = {}) {
  const waiver = new Set(waive);
  const failing = [];
  const waived = [];
  const delayed = [];
  for (const name of programsOf(tool)) {
    const file = programFile(folder, name);
    if (file === undefined) continue;
    const result = await check(file); // NOSONAR S9382: one program after the other, so the lines come in the manifest's order
    const skipped = result.unmet.filter((u) => waiver.has(u.dll.toLowerCase()));
    if (skipped.length > 0) waived.push({ name, dlls: skipped.map((u) => u.dll) });
    const rest = { ...result, unmet: result.unmet.filter((u) => !waiver.has(u.dll.toLowerCase())) };
    if (!meets(rest)) failing.push({ name, result: rest });
    if (result.delayed.length > 0) delayed.push({ name, dlls: result.delayed });
  }
  return { failing, waived, delayed };
}

/** The sentence for a tool that has programs which do not meet their imports, naming each program. */
export const toolNeedsMessage = (name, failing) => failing.map(({ name: program, result }) => describeNeeds(result, `${name}/${program}`)).join('; ');

/** The line for a program's delay-loaded DLLs that are nowhere: said, because a person may want to know, and plainly not a failure. */
export function delayedLine(label, dlls) {
  const pronoun = dlls.length === 1 ? 'it' : 'them';
  return `${label} delay-loads ${dlls.join(', ')}, which ${dlls.length === 1 ? 'is' : 'are'} neither beside it nor among Windows' own DLLs (not a failure: it starts without ${pronoun} and fails only when it calls into ${pronoun})`;
}

/**
 * The one thing to run for a tool whose programs need DLLs they will not find. A tool of its own (Hugin, an archive tool): its folder predates what the fetch keeps
 * now, and `tools:fetch` leaves a folder that is not current alone, so the folder goes first. A tool that borrows a runtime file from another (`runtime.fromTool`) is
 * completed by the fetch's last pass without a download, so a plain fetch is the command.
 */
export function fixOf(name, tool) {
  return `${name}: ${fixSentence(name, tool)}`;
}

/** What `fixOf` says without the tool's name in front: the sentence itself, for a line that already names the tool. */
export function fixSentence(name, tool) {
  const lender = tool.runtime?.fromTool;
  if (lender !== undefined) return `run corepack pnpm tools:fetch (its last pass copies the runtime file from ${lender} once ${lender} is in place)`;
  return `delete the folder of ${name} under the tools folder, then run corepack pnpm tools:fetch --only=${name}`;
}

/** The entries of the manifest the check covers for `key`: its archive and installer tools, and Node (a zip of its own). */
function coveredEntries(manifest, key) {
  const entries = Object.entries(toolsOf(manifest, key)).filter(([, tool]) => tool.kind === 'zip' || tool.kind === 'msi-admin');
  const node = nodeOf(manifest, key);
  return node === undefined ? entries : [...entries, ['node', node]];
}

/**
 * Checks a tools folder already in place: each covered entry whose folder exists is read (`options.only`: just the entries of those names, which is how
 * `build:app` checks the tools it placed). Resolves with `{ lines, failed, failedTools: [{ name, tool }], checked }`
 * (`lines`: what to print; a tool whose folder is not there is said and is not a failure here: the tool check that follows asks for it).
 */
export async function checkToolsFolder(dir, manifest, key, check = programNeeds, { only } = {}) {
  const lines = [];
  const failedTools = [];
  let checked = 0;
  for (const [name, tool] of coveredEntries(manifest, key).filter(([name]) => only === undefined || only.includes(name))) {
    const folder = path.join(dir, name);
    // A folder that is there is checked, marker or not: it may be the very one that does not start. Only a folder that is not there is "not in place".
    if (!existsSync(folder)) {
      lines.push(`not in place  ${name}: there is no folder ${folder}; nothing to check`);
      continue;
    }
    const { failing, delayed } = await toolNeeds(folder, tool, check); // NOSONAR S9382: one tool after the other
    checked += 1;
    for (const { name: program, dlls } of delayed) lines.push('note          ' + delayedLine(name + '/' + program, dlls));
    if (failing.length === 0) lines.push(`ok            ${name}: ${programsOf(tool).join(', ')} meet their imports`);
    else failedTools.push({ name, tool });
    for (const { name: program, result } of failing) lines.push('NEEDS         ' + describeNeeds(result, name + '/' + program));
  }
  return { lines, failed: failedTools.length, failedTools, checked };
}

// ── the command ──────────────────────────────────────────────────────────────────────────────────────────────────────

const USAGE = 'usage: pe-needs.mjs [--dir=<tools folder>]';

/** The folder the command reads: `--dir=`'s, or where the product finds the fetched tools; undefined when `AIM_BUNDLED_TOOLS_DIR` is set to nothing. */
function folderOf(argv, io, key) {
  const named = argv.find((a) => a.startsWith('--dir='));
  return named === undefined ? fetchedToolsDir(ROOT, key, io.env ?? process.env) : path.resolve(named.slice('--dir='.length));
}

/** The command's options that are not understood (the only one is `--dir=<folder>`, with a folder). */
const unknownOptions = (argv) => argv.filter((a) => !a.startsWith('--dir=') || a.length === '--dir='.length);

/** The command; `io` carries `log`, `err`, `platform`, `arch`, `env`, `manifest` for the tests. Resolves with the exit code. */
export async function main(argv, io = {}) {
  const { log, err, platform, arch, manifest } = { log: (line) => console.log(line), err: (line) => console.error(line), platform: process.platform, arch: process.arch, manifest: undefined, ...io };
  const unknown = unknownOptions(argv);
  if (unknown.length > 0) {
    err(`tools:pe-needs: unknown or incomplete option ${unknown[0]}\n${USAGE}`);
    return 2;
  }
  if (platform !== 'win32') {
    log('tools:pe-needs: not Windows, nothing to do (it reads Windows programs)');
    return 0;
  }
  const key = platformKey(platform, arch);
  const dir = folderOf(argv, io, key);
  if (dir === undefined || !existsSync(dir)) {
    log(`tools:pe-needs: no tools folder (${dir ?? 'AIM_BUNDLED_TOOLS_DIR is set to nothing'}); nothing to check (corepack pnpm tools:fetch puts the tools there)`);
    return 0;
  }
  const { lines, failed, failedTools, checked } = await checkToolsFolder(dir, manifest ?? loadManifest(), key);
  for (const line of lines) log(line);
  if (failed > 0) {
    err([`tools:pe-needs: ${failed} of ${checked} tools hold a program that would start only on a PC that happens to have the DLLs named above.`, ...failedTools.map((f) => fixOf(f.name, f.tool))].join('\n'));
    return 1;
  }
  log(`tools:pe-needs: ${checked} tools in ${dir} meet their imports`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2)).catch((e) => {
    console.error(`tools:pe-needs: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  });
}
