// A zip reader for what `corepack pnpm tools:fetch` downloads (Task W3-fetch, D75): the archive is untrusted data until its SHA-256 has been
// checked, and even then no entry decides where a file lands. Every entry of the directory is checked before anything is written (a
// `..` segment, an absolute or drive-qualified name, an alternate data stream, a symbolic link, a device, a Windows reparse point, a name
// twice, more entries or more unpacked bytes than the caps), the files that are taken are the ones the manifest names and they are
// written to the paths the manifest gives, never to a path the archive spells, and each is unpacked by streaming with the byte count held
// to the size its directory declares and its CRC-32 checked. Stored and deflated entries only; encryption and zip64 entries (4 GiB and
// over) are refused. No dependency: node:zlib does the inflating.
//
// The archive is read into memory ONCE (a download is capped at its manifest's maxBytes) and every step, the SHA-256 the caller checked, the
// directory and each entry's bytes, works on that one buffer: a file that is swapped on disk after the hash cannot be what is unpacked.
// Everything takes a `source`: a Buffer, or a path (read once, here).
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { createWriteStream, readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw, crc32 } from 'node:zlib';
import { safeRelative } from './tools-manifest.mjs';

export const DEFAULT_LIMITS = { maxEntries: 20_000, maxUnpackedBytes: 1024 * 1024 * 1024 };
const MAX_DIRECTORY_BYTES = 64 * 1024 * 1024;
const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_EOCD = 0x06064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const WINDOWS_REPARSE_POINT = 0x400;
const UNIX_TYPES = { regular: 0o100000, directory: 0o040000, symlink: 0o120000 };

const refuse = (message) => new Error(message);

/** `name` with the separators Windows reads as one (a backslash is a slash there), for the checks and the matching. */
const normalized = (name) => name.replaceAll('\\', '/');

/** The archive's bytes: `source` itself when it is a Buffer, else the file at that path, read once. */
const bytesOf = (source) => (Buffer.isBuffer(source) ? source : readFileSync(source));

/** `length` bytes of `bytes` at `position`; fails when the archive ends first (also for a position or length no real archive has). */
function slice(bytes, position, length, what) {
  if (!Number.isSafeInteger(position) || !Number.isSafeInteger(length) || position < 0 || length < 0 || position + length > bytes.length) {
    throw refuse(`the archive ends before ${what} (a truncated file, or a damaged one)`);
  }
  return bytes.subarray(position, position + length);
}

/** The directory's place from the end record (and the zip64 end record when the counts do not fit): `{ count, size, offset }`. */
function locateDirectory(bytes) {
  const tail = bytes.subarray(Math.max(0, bytes.length - (22 + 0xffff)));
  let at = -1;
  for (let i = tail.length - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === EOCD && i + 22 + tail.readUInt16LE(i + 20) === tail.length) {
      at = i;
      break;
    }
  }
  if (at === -1) throw refuse('not a zip archive (no end of central directory record)');
  let count = tail.readUInt16LE(at + 10);
  let size = tail.readUInt32LE(at + 12);
  let offset = tail.readUInt32LE(at + 16);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    const eocdPosition = bytes.length - tail.length + at;
    if (eocdPosition < 20) throw refuse('not a zip archive (a zip64 archive without its locator)');
    const locator = slice(bytes, eocdPosition - 20, 20, 'its zip64 locator');
    if (locator.readUInt32LE(0) !== ZIP64_LOCATOR) throw refuse('not a zip archive (the zip64 locator is missing)');
    const record = slice(bytes, Number(locator.readBigUInt64LE(8)), 56, 'its zip64 end record');
    if (record.readUInt32LE(0) !== ZIP64_EOCD) throw refuse('not a zip archive (the zip64 end record is missing)');
    count = Number(record.readBigUInt64LE(32));
    size = Number(record.readBigUInt64LE(40));
    offset = Number(record.readBigUInt64LE(48));
  }
  return { count, size, offset };
}

/** One directory record at `at` in `directory`: `{ entry, next }`. */
function parseRecord(directory, at) {
  if (at + 46 > directory.length || directory.readUInt32LE(at) !== CENTRAL) throw refuse('not a zip archive (a damaged central directory)');
  const nameLength = directory.readUInt16LE(at + 28);
  const next = at + 46 + nameLength + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32);
  if (next > directory.length) throw refuse('not a zip archive (a damaged central directory)');
  const flags = directory.readUInt16LE(at + 8);
  const raw = directory.subarray(at + 46, at + 46 + nameLength);
  const name = raw.toString((flags & 0x800) === 0 ? 'latin1' : 'utf8');
  const compressedSize = directory.readUInt32LE(at + 20);
  const size = directory.readUInt32LE(at + 24);
  const headerOffset = directory.readUInt32LE(at + 42);
  if (compressedSize === 0xffffffff || size === 0xffffffff || headerOffset === 0xffffffff) throw refuse(`entry "${name}" needs zip64 (4 GiB or more): not accepted`);
  const external = directory.readUInt32LE(at + 38);
  const entry = {
    name,
    flags,
    method: directory.readUInt16LE(at + 10),
    crc: directory.readUInt32LE(at + 16),
    compressedSize,
    size,
    headerOffset,
    host: directory.readUInt16LE(at + 4) >> 8,
    external,
    directory: normalized(name).endsWith('/'),
  };
  return { entry, next };
}

/**
 * The entries of the zip `source`, in directory order: `{ name, flags, method, crc, compressedSize, size, headerOffset, host, external,
 * directory }`. Refuses what is no zip, a directory over the entry cap (before it is read), a zip64 entry.
 */
export function listZip(source, limits = DEFAULT_LIMITS) {
  const bytes = bytesOf(source);
  const { count, size, offset } = locateDirectory(bytes);
  if (count > limits.maxEntries) throw refuse(`the archive holds ${count} entries, over the cap of ${limits.maxEntries}`);
  if (size > MAX_DIRECTORY_BYTES || offset + size > bytes.length || count * 46 > size) throw refuse('not a zip archive (the central directory does not fit the file)');
  const directory = slice(bytes, offset, size, 'its central directory');
  const entries = [];
  for (let at = 0, i = 0; i < count; i += 1) {
    const parsed = parseRecord(directory, at);
    entries.push(parsed.entry);
    at = parsed.next;
  }
  return { entries, fileSize: bytes.length };
}

/** What is wrong with the name of one entry, or undefined. */
function nameProblem(name) {
  // eslint-disable-next-line no-control-regex -- a control character in a name is exactly what is refused
  if (/[\u0000-\u001f\u007f]/.test(name)) return 'has a control character in its name';
  const flat = normalized(name);
  if (flat.startsWith('/')) return 'is an absolute path';
  const segments = flat.split('/');
  if (segments.some((s) => s.includes(':'))) return 'has a colon in a path segment (a drive, or an alternate data stream)';
  if (segments.includes('..')) return 'would land outside the target (a .. segment)';
  return undefined;
}

/** What is wrong with the type of one entry (its attributes), or undefined. */
function typeProblem(entry) {
  if ((entry.external & WINDOWS_REPARSE_POINT) !== 0) return 'is a reparse point (a junction or link)';
  if (entry.host !== 3) return undefined;
  const type = (entry.external >>> 16) & 0o170000;
  if (type === UNIX_TYPES.symlink) return 'is a symbolic link';
  return type === 0 || type === UNIX_TYPES.regular || type === UNIX_TYPES.directory ? undefined : 'is a special file (a device, pipe or socket)';
}

/**
 * Refuses the whole archive when ANY entry is unsafe: a name that is absolute, drive-qualified, holds `..`, a colon or a control
 * character; a symbolic link, a device or a reparse point; a name that appears twice (compared without case); declared sizes that add up
 * above `limits.maxUnpackedBytes`. Throws with the entry and the reason.
 */
export function checkEntries(entries, limits = DEFAULT_LIMITS) {
  if (entries.length > limits.maxEntries) throw refuse(`the archive holds ${entries.length} entries, over the cap of ${limits.maxEntries}`);
  const seen = new Set();
  let total = 0;
  for (const entry of entries) {
    const problem = nameProblem(entry.name) ?? typeProblem(entry);
    if (problem !== undefined) throw refuse(`entry ${JSON.stringify(entry.name)} ${problem}: the archive is refused and nothing was unpacked`);
    const key = normalized(entry.name).toLowerCase();
    if (seen.has(key)) throw refuse(`entry ${JSON.stringify(entry.name)} appears twice (names compared without case): the archive is refused`);
    seen.add(key);
    total += entry.size;
    if (total > limits.maxUnpackedBytes) throw refuse(`the entries unpack to ${total} bytes or more, over the cap of ${limits.maxUnpackedBytes}`);
  }
  if (total > limits.maxUnpackedBytes) throw refuse(`the entries unpack to ${total} bytes, over the cap of ${limits.maxUnpackedBytes}`);
}

const baseName = (name) => normalized(name).split('/').at(-1);
const dirName = (name) => normalized(name).split('/').slice(0, -1).join('/');

/** A few names of the archive, for a message that says what it does hold. */
const sample = (entries) => entries.slice(0, 12).map((e) => e.name).join(', ') + (entries.length > 12 ? `, … (${entries.length} entries)` : '');

/** The one entry a manifest `files` item names: `from` exactly (slashes normalized), or the single file called `find` at any depth. */
function chooseEntry(entries, regular, spec) {
  if (spec.from !== undefined) {
    const entry = regular.find((e) => normalized(e.name) === spec.from);
    if (entry === undefined) throw refuse(`the archive has no entry ${JSON.stringify(spec.from)}; it holds: ${sample(entries)}`);
    return entry;
  }
  const hits = regular.filter((e) => baseName(e.name).toLowerCase() === spec.find.toLowerCase());
  if (hits.length === 0) throw refuse(`the archive has no file named ${spec.find}; it holds: ${sample(entries)}`);
  if (hits.length > 1) throw refuse(`the archive has ${hits.length} files named ${spec.find} (${hits.map((h) => h.name).join(', ')}): which one to take is not known`);
  return hits[0];
}

/** The other files of the folder `entry` is in, each landing beside `to`. */
function besideEntries(regular, entry, to) {
  const folder = dirName(entry.name);
  const targetFolder = to.split('/').slice(0, -1).join('/');
  const landing = (name) => (targetFolder === '' ? name : `${targetFolder}/${name}`);
  return regular.filter((other) => other !== entry && dirName(other.name) === folder).map((other) => ({ entry: other, to: landing(baseName(other.name)) }));
}

/**
 * The files to take, `[{ entry, to }]`: for each manifest `files` item the entry `from` names (exactly, slashes normalized), or the one
 * file called `find` at any depth (names compared without case), plus with `beside` every other file of that entry's folder, landing next
 * to it. A name that matches nothing, or `find` several files, or a `to` that is not a safe relative path, or two files for one `to`, is an error.
 */
export function selectFiles(entries, files) {
  const regular = entries.filter((e) => !e.directory);
  const picked = [];
  for (const spec of files) {
    if (!safeRelative(spec.to)) throw refuse(`the manifest's target ${JSON.stringify(spec.to)} is not a safe relative path`);
    const entry = chooseEntry(entries, regular, spec);
    picked.push({ entry, to: spec.to });
    if (spec.beside === true) picked.push(...besideEntries(regular, entry, spec.to));
  }
  const targets = picked.map((p) => p.to);
  for (const to of targets) {
    if (!safeRelative(to)) throw refuse(`the target ${JSON.stringify(to)} is not a safe relative path`);
    if (targets.indexOf(to) !== targets.lastIndexOf(to)) throw refuse(`two files at ${to} (the manifest and the archive disagree)`);
  }
  return picked;
}

/** A pass-through that fails when more than `limit` bytes go through, and keeps the byte count, the CRC-32 and the SHA-256. */
function counting(limit, name) {
  const state = { bytes: 0, crc: 0, hash: createHash('sha256') };
  const stream = new Transform({
    transform(chunk, _encoding, done) {
      state.bytes += chunk.length;
      if (state.bytes > limit) return done(refuse(`entry ${JSON.stringify(name)} unpacks to more than the ${limit} bytes its directory declares: refused`));
      state.crc = crc32(chunk, state.crc);
      state.hash.update(chunk);
      return done(null, chunk);
    },
  });
  return { stream, state };
}

/** The bytes of an entry's data, from its local header (which must name the same file as the directory does). */
function dataOf(bytes, entry) {
  const header = slice(bytes, entry.headerOffset, 30, `the local header of ${JSON.stringify(entry.name)}`);
  if (header.readUInt32LE(0) !== LOCAL) throw refuse(`the local header of ${JSON.stringify(entry.name)} is damaged`);
  const nameLength = header.readUInt16LE(26);
  const local = slice(bytes, entry.headerOffset + 30, nameLength, 'a local header name').toString((entry.flags & 0x800) === 0 ? 'latin1' : 'utf8');
  if (local !== entry.name) throw refuse(`the local header names ${JSON.stringify(local)} where the directory names ${JSON.stringify(entry.name)}: refused`);
  const start = entry.headerOffset + 30 + nameLength + header.readUInt16LE(28);
  return slice(bytes, start, entry.compressedSize, `the data of ${JSON.stringify(entry.name)}`);
}

/**
 * Unpacks the chosen entries into `destDir` (made when missing), each to its own `to`, and returns `{ bytes, files }` where `files` is
 * `[{ to, size, sha256 }]`. The files are created exclusively (an existing file is an error) and a file that fails is removed again.
 * The caller has run `checkEntries` (use `unzipFiles` to have it all).
 */
export async function extractSelected(source, picked, destDir, limits = DEFAULT_LIMITS) {
  const bytes = bytesOf(source);
  const files = [];
  let total = 0;
  for (const { entry, to } of picked) {
    const done = await extractOne({ bytes, entry, to, destDir }); // NOSONAR S9382: one entry after the other, the cap on the total is checked in order
    total += done.size;
    if (total > limits.maxUnpackedBytes) throw refuse(`the files unpack to more than the cap of ${limits.maxUnpackedBytes} bytes`);
    files.push(done);
  }
  return { bytes: total, files };
}

/** Why `entry` cannot be unpacked at all (encrypted, a method other than stored and deflate, stored with two sizes), or undefined. */
function unpackProblem(entry) {
  if (entry.flags & 1) return 'is encrypted: not accepted';
  if (entry.method !== 0 && entry.method !== 8) return `uses compression method ${entry.method}: only stored and deflated are accepted`;
  return entry.method === 0 && entry.compressedSize !== entry.size ? 'is stored with two different sizes: refused' : undefined;
}

/** The path `to` below `destDir`, which must stay below it. */
function destinationOf(destDir, to) {
  const dest = path.join(destDir, ...to.split('/'));
  const inside = path.relative(destDir, dest);
  if (inside === '' || inside.startsWith('..') || path.isAbsolute(inside)) throw refuse(`${to} would land outside the target: refused`);
  return dest;
}

/**
 * The mode a file gets when its entry is a Unix one (host 3) with an execute bit: 0755 (a program: the resolver needs X_OK on it; rclone's zip holds its program so).
 * Every other entry gets the default mode: a zip from another system says nothing about a mode, and a bit that is not execute is never carried (no setuid, no write for others).
 */
const modeOf = (entry) => (entry.host === 3 && ((entry.external >>> 16) & 0o111) !== 0 ? 0o755 : undefined);

/** One entry into its own file: `{ to, size, sha256 }`. A file that fails is removed again. */
async function extractOne({ bytes, entry, to, destDir }) {
  const problem = unpackProblem(entry);
  if (problem !== undefined) throw refuse(`entry ${JSON.stringify(entry.name)} ${problem}`);
  const data = dataOf(bytes, entry);
  const dest = destinationOf(destDir, to);
  await mkdir(path.dirname(dest), { recursive: true });
  const { stream, state } = counting(entry.size, entry.name);
  try {
    if (entry.compressedSize === 0) {
      await writeFile(dest, '', { flag: 'wx', mode: modeOf(entry) });
    } else {
      const source = Readable.from([data], { objectMode: false });
      const sink = createWriteStream(dest, { flags: 'wx', mode: modeOf(entry) });
      await (entry.method === 8 ? pipeline(source, createInflateRaw(), stream, sink) : pipeline(source, stream, sink));
    }
    if (state.bytes !== entry.size) throw refuse(`entry ${JSON.stringify(entry.name)} unpacked to ${state.bytes} bytes where its directory says ${entry.size}: refused`);
    if (state.crc !== entry.crc) throw refuse(`entry ${JSON.stringify(entry.name)} fails its CRC-32 check: refused`);
  } catch (e) {
    await rm(dest, { force: true });
    if (e instanceof Error && !e.code) throw e;
    const why = e instanceof Error ? e.message : String(e);
    throw refuse(`entry ${JSON.stringify(entry.name)} could not be unpacked: ${why}`);
  }
  return { to, size: state.bytes, sha256: state.hash.digest('hex') };
}

/**
 * The whole job: list the archive, check EVERY entry, choose the files the manifest names, unpack them into `destDir`. Nothing is
 * written until every entry has passed. Returns `{ entries, bytes, files }`.
 */
export async function unzipFiles(source, files, destDir, limits = DEFAULT_LIMITS) {
  const bytes = bytesOf(source); // read once: the listing and every entry come from this one buffer
  const { entries } = listZip(bytes, limits);
  checkEntries(entries, limits);
  const picked = selectFiles(entries, files);
  const done = await extractSelected(bytes, picked, destDir, limits);
  return { entries: entries.length, ...done };
}
