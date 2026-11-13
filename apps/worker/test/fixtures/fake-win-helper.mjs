// A stand-in for aim-helper.exe: a Node script that speaks the helper's protocol (one JSON object per line on stdin and
// stdout, replies `{ id, ok: true, ... }` or `{ id, ok: false, code, message }`) so the client and the worker's tests run on
// every platform. Started with `process.execPath` and this file.
//
// The real commands it answers: `hello`, `job.adopt`, `job.release` (and the volume commands below). The extra commands exist for the tests:
//   echo { value }        replies { value }
//   fail { code }         replies { ok: false, code, message }
//   park { tag }          holds its reply until an `unpark` with the same tag; replies { tag }
//   unpark { tag }        releases the parked request and replies { unparked: tag }
//   events { n }          sends n lines { id, event: 'file', n: <i> } and then the reply { count: n }
//   die                   exits at once without a reply (a crash)
// Arguments: `--exit-on-start` exits before answering `hello`; `--log=<file>` appends every request line it receives to the
// file (so a test sees what reached the helper, in order); `--no-release` leaves `job.release` out of `hello`'s commands; `--fail-release` makes `job.release` fail.
//
// Volume commands (Task 194), answered only when started with `--volumes=<file>` (and then listed in `hello`):
//   volume.info { letter }    the scripted `info` of the letter, or NOT_FOUND
//   volume.eject { letter }   the scripted `eject` of the letter (default: ok), or NOT_FOUND
// The file holds JSON `{ "<LETTER>": { "info": {...}, "eject": { "code", "message" }?, "afterEject": {...}? } }`, read again for
// EVERY request, so a test rewrites it to change what the next request sees (a second card in a slot whose letter never went
// away, a card pulled). `info` is the reply body of the real helper: { driveType, bus, fstype, label, serial, size, hasMedia }
// (+ serialBits: 32). An `eject` without `code` is an ok. After an ok eject the letter answers `afterEject` (typically an
// empty slot, hasMedia false), or is gone (NOT_FOUND, a USB stick) when there is none; the effect lasts until the file changes.
// A letter is one letter A-Z with an optional colon, in either case; anything else is BAD_REQUEST, as in the real helper.
//
// Portable-device commands (Task 204), answered only when started with `--wpd=<file>` (and then listed in `hello`: wpd.cancel, wpd.copy,
// wpd.files, wpd.list). The device id is sent as `device`, because `id` is the request's own number. The file holds JSON
//   { "devices": [ { "id", "vendor", "model", "serial", "name", "protocol"?: "MTP: 1.00", "busy"?: true, "files"?: [ <file> ] } ],
//     "unreadable"?: [ { "id", "name", "code" } ] }
// and is read again for EVERY request, so a test rewrites it between requests. A <file> is
//   { "handle", "relpath", "size", "modified"?: "2024-03-15T14:30:12" | null,
//     "content"?: "<utf8 text written to disk>", "error"?: "<text>", "hold"?: true, "unplug"?: true }
//   wpd.list                      { devices: [ { id, vendor, model, serial, name, protocol } ], unreadable }; MSC devices are left out, as the
//                                 real helper does
//   wpd.files { device }          { files: [ { handle, relpath, size, modified } ], storages: 1 }; NOT_FOUND for an unknown device; BUSY when "busy"
//   wpd.copy { device, handles, dir, tag? }   for each handle in order, writes <dir>/<relpath>.part and renames it, sends one event
//                                 { id, event: 'file', handle, path, size } or { id, event: 'file', handle, error } and ends with
//                                 { copied, failed }. BAD_REQUEST for a dir that is not absolute and existing, or bad handles (checked
//                                 before the device, as in the real helper); a relpath that is unsafe (the real helper's rule) is that file's
//                                 error event and nothing is written. The bytes on disk are "content", else min(size, 65536) zero bytes, but the
//                                 event's size is the script's `size` (so 4294967297 is sendable without writing 4 GiB). A file with "error" is
//                                 that error event; one with "unplug" is its error event and then the reply DEVICE_GONE; one with "hold" waits
//                                 until a wpd.cancel and then the reply is CANCELLED (no event for it, no .part). A second copy while one runs is BUSY.
//   wpd.cancel { request } | { tag }   { cancelled: true } for a running wpd.copy, else { cancelled: false }; BAD_REQUEST otherwise
import { Buffer } from 'node:buffer';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { setTimeout } from 'node:timers';

const args = process.argv.slice(2);
if (args.includes('--exit-on-start')) process.exit(3);
const logFile = args.find((a) => a.startsWith('--log='))?.slice('--log='.length);
const volumesFile = args.find((a) => a.startsWith('--volumes='))?.slice('--volumes='.length);
const wpdFile = args.find((a) => a.startsWith('--wpd='))?.slice('--wpd='.length);
const commands = [
  'echo',
  'events',
  'fail',
  'hello',
  'job.adopt',
  'park',
  'unpark',
  ...(args.includes('--no-release') ? [] : ['job.release']),
  ...(volumesFile === undefined ? [] : ['volume.eject', 'volume.info']),
  ...(wpdFile === undefined ? [] : ['wpd.cancel', 'wpd.copy', 'wpd.files', 'wpd.list']),
].toSorted((a, b) => a.localeCompare(b));

/** The letters ejected under the current content of the volumes file (reset when the file changes). */
let ejected = { text: '', letters: new Set() };

/** The scripted volumes, read from the file; the effect of earlier ejects is forgotten when the script's text changed. */
function readVolumes() {
  const text = readFileSync(volumesFile, 'utf8');
  if (text !== ejected.text) ejected = { text, letters: new Set() };
  return JSON.parse(text);
}

/** The drive letter of a request, upper-case, or undefined when it is not one letter A-Z with an optional colon. */
function letterOf(request) {
  const match = typeof request.letter === 'string' ? /^([A-Za-z]):?$/.exec(request.letter) : null;
  return match ? match[1].toUpperCase() : undefined;
}

function volumeCommand(id, request) {
  const letter = letterOf(request);
  if (letter === undefined) {
    fail(id, 'BAD_REQUEST', 'letter must be a drive letter such as "E" or "E:"');
    return;
  }
  const entry = readVolumes()[letter];
  const gone = entry === undefined || (ejected.letters.has(letter) && entry.afterEject === undefined);
  if (gone) {
    fail(id, 'NOT_FOUND', `no volume has the letter ${letter}`);
    return;
  }
  if (request.cmd === 'volume.info') {
    send({ id, ok: true, ...(ejected.letters.has(letter) ? entry.afterEject : entry.info) });
    return;
  }
  if (entry.eject?.code !== undefined) {
    fail(id, entry.eject.code, entry.eject.message ?? 'the fake helper was scripted to refuse the eject');
    return;
  }
  ejected.letters.add(letter);
  send({ id, ok: true });
}

// ---- portable devices (--wpd) ----

const RESERVED = new Set(['CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$']);

/** The real helper's rule for a name that comes from a device, in short: why this name is refused, or undefined. */
function unsafeName(name) {
  if (typeof name !== 'string' || name === '' || name === '.' || name === '..') return 'a name is empty, "." or ".."';
  if ([...name].some((ch) => '\\/:*?"<>|'.includes(ch) || ch.codePointAt(0) < 0x20 || ch.codePointAt(0) === 0x7f)) return 'a name holds a separator, a colon, a forbidden or a control character';
  if (name.endsWith('.') || name.endsWith(' ')) return 'a name ends in a dot or a space';
  if (Buffer.byteLength(name) > 240) return 'a name is over 240 bytes';
  const stem = (name.split('.')[0] ?? '').trimEnd().toUpperCase();
  if (RESERVED.has(stem) || /^(?:COM|LPT)[1-9¹²³]$/.test(stem)) return 'a name is a reserved device name';
  return undefined;
}

/** @returns {{ devices: any[], unreadable?: any[] }} */
function readWpd() {
  return JSON.parse(readFileSync(wpdFile, 'utf8'));
}

/** @type {Map<number, { tag: string | undefined, cancelled: boolean }>} */
const copies = new Map();

/** The scripted device the request names, or undefined after the reply (NOT_FOUND, BUSY or BAD_REQUEST) was sent. */
function wpdDeviceOf(id, request) {
  const wanted = request.device;
  if (typeof wanted !== 'string' || wanted === '') {
    fail(id, 'BAD_REQUEST', 'device must be the id of a device from wpd.list');
    return undefined;
  }
  const device = readWpd().devices.find((d) => d.id.toLowerCase() === wanted.toLowerCase() && !/^msc/i.test(d.protocol ?? 'MTP'));
  if (device === undefined) {
    fail(id, 'NOT_FOUND', 'no portable device has that id');
    return undefined;
  }
  if (device.busy === true) {
    fail(id, 'BUSY', 'The device is locked or in use by another program (the fake helper was scripted busy)');
    return undefined;
  }
  return device;
}

function wpdList(id) {
  const script = readWpd();
  const devices = script.devices
    .filter((d) => !/^msc/i.test(d.protocol ?? 'MTP'))
    .map((d) => ({ id: d.id, vendor: d.vendor ?? null, model: d.model ?? null, serial: d.serial ?? null, name: d.name ?? null, protocol: d.protocol ?? 'MTP: 1.00' }));
  send({ id, ok: true, devices, unreadable: script.unreadable ?? [] });
}

function wpdFiles(id, request) {
  const device = wpdDeviceOf(id, request);
  if (device === undefined) return;
  const files = (device.files ?? []).map((f) => ({ handle: f.handle, relpath: f.relpath, size: f.size ?? null, modified: f.modified ?? null }));
  send({ id, ok: true, files, storages: 1 });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Validates a wpd.copy request before any device is looked up; returns the folder or undefined after a BAD_REQUEST reply. */
function wpdCopyArguments(id, request) {
  const { handles, dir } = request;
  if (!Array.isArray(handles) || handles.length === 0 || handles.some((h) => typeof h !== 'string' || h === '')) {
    fail(id, 'BAD_REQUEST', 'handles must be a list of object handles from wpd.files');
    return undefined;
  }
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || !existsSync(dir) || !statSync(dir).isDirectory()) {
    fail(id, 'BAD_REQUEST', 'dir must be an absolute, existing folder');
    return undefined;
  }
  return dir;
}

async function wpdCopy(id, request) {
  const dir = wpdCopyArguments(id, request);
  if (dir === undefined) return;
  const device = wpdDeviceOf(id, request);
  if (device === undefined) return;
  if (copies.size > 0) {
    fail(id, 'BUSY', 'another wpd.copy is still running');
    return;
  }
  const state = { tag: typeof request.tag === 'string' ? request.tag : undefined, cancelled: false };
  copies.set(id, state);
  const total = request.handles.length;
  const counts = { copied: 0, failed: 0 };
  const progress = () => `${counts.copied} copied and ${counts.failed} failed of ${total} files`;
  try {
    for (const handle of request.handles) {
      if (state.cancelled) break;
      const outcome = await wpdCopyFile(id, dir, device.files?.find((f) => f.handle === handle), handle, state);
      if (outcome === 'gone') {
        counts.failed += 1;
        fail(id, 'DEVICE_GONE', `the device was disconnected: ${progress()}`);
        return;
      }
      if (outcome !== 'hold') counts[outcome] += 1;
    }
    if (state.cancelled) fail(id, 'CANCELLED', `cancelled: ${progress()}`);
    else send({ id, ok: true, ...counts });
  } finally {
    copies.delete(id);
  }
}

/**
 * One file of a wpd.copy, with its event sent: 'copied', 'failed', 'gone' (the device was unplugged: the file's error event is sent) or
 * 'hold' (nothing is sent: the script holds this file until a wpd.cancel).
 */
async function wpdCopyFile(id, dir, file, handle, state) {
  const reason = file === undefined ? 'no such object on the device' : String(file.relpath).split('/').map(unsafeName).find((r) => r !== undefined);
  const target = file === undefined ? '' : path.join(dir, ...String(file.relpath).split('/'));
  let error = file !== undefined && reason !== undefined ? `unsafe name: ${reason}` : reason;
  if (error === undefined && existsSync(target)) error = 'a file of that name is already in the folder; it was not replaced';
  if (error === undefined && file.hold === true) {
    while (!state.cancelled) await sleep(5); // NOSONAR the fake waits for a wpd.cancel
    return 'hold';
  }
  error ??= file.unplug === true ? 'the device was disconnected' : file.error;
  if (typeof error === 'string') {
    send({ id, event: 'file', handle, error });
    return file?.unplug === true ? 'gone' : 'failed';
  }
  mkdirSync(path.dirname(target), { recursive: true });
  const bytes = typeof file.content === 'string' ? Buffer.from(file.content) : Buffer.alloc(Math.min(file.size ?? 0, 65_536));
  writeFileSync(`${target}.part`, bytes);
  renameSync(`${target}.part`, target);
  send({ id, event: 'file', handle, path: target, size: file.size ?? bytes.length });
  return 'copied';
}

function wpdCancel(id, request) {
  const byId = Number.isInteger(request.request);
  const byTag = typeof request.tag === 'string' && request.request === undefined;
  if (!byId && !byTag) {
    fail(id, 'BAD_REQUEST', 'request must be a whole number, or tag a string');
    return;
  }
  const target = [...copies.entries()].find(([copyId, state]) => (byId ? copyId === request.request : state.tag === request.tag));
  if (target !== undefined) target[1].cancelled = true;
  send({ id, ok: true, cancelled: target !== undefined });
}

function wpdCommand(id, request) {
  const handlers = {
    'wpd.list': () => wpdList(id),
    'wpd.files': () => wpdFiles(id, request),
    'wpd.cancel': () => wpdCancel(id, request),
    'wpd.copy': () => void wpdCopy(id, request).catch((e) => fail(id, 'FAILED', String(e))),
  };
  if (wpdFile === undefined) fail(id, 'UNKNOWN_COMMAND', `unknown command: ${request.cmd}`);
  else handlers[request.cmd]();
}

/** @type {Map<string, { id: number }>} */
const parked = new Map();

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function fail(id, code, message) {
  send({ id, ok: false, code, message });
}

function handle(request) {
  const { id, cmd } = request;
  switch (cmd) {
    case 'hello':
      send({ id, ok: true, version: 'fake-1', commands });
      return;
    case 'job.adopt':
      if (!Number.isInteger(request.pid) || request.pid <= 0) fail(id, 'BAD_REQUEST', 'pid must be a positive integer');
      else send({ id, ok: true, pid: request.pid });
      return;
    case 'job.release':
      if (args.includes('--fail-release')) fail(id, 'FAILED', 'SetInformationJobObject failed (Win32 error 5)');
      else if (commands.includes('job.release')) send({ id, ok: true });
      else fail(id, 'UNKNOWN_COMMAND', 'unknown command: job.release');
      return;
    case 'echo':
      send({ id, ok: true, value: request.value });
      return;
    case 'fail':
      fail(id, request.code ?? 'FAILED', 'the fake helper was asked to fail');
      return;
    case 'park':
      parked.set(request.tag, { id });
      return;
    case 'unpark': {
      const held = parked.get(request.tag);
      parked.delete(request.tag);
      if (held) send({ id: held.id, ok: true, tag: request.tag });
      send({ id, ok: true, unparked: request.tag });
      return;
    }
    case 'events':
      for (let i = 1; i <= request.n; i += 1) send({ id, event: 'file', n: i });
      send({ id, ok: true, count: request.n });
      return;
    case 'die':
      process.exit(4);
      return;
    case 'volume.info':
    case 'volume.eject':
      if (volumesFile === undefined) fail(id, 'UNKNOWN_COMMAND', `unknown command: ${cmd}`);
      else volumeCommand(id, request);
      return;
    case 'wpd.list':
    case 'wpd.files':
    case 'wpd.copy':
    case 'wpd.cancel':
      wpdCommand(id, request);
      return;
    default:
      fail(id, 'UNKNOWN_COMMAND', `unknown command: ${String(cmd)}`);
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  if (line.trim() === '') return;
  if (logFile) appendFileSync(logFile, `${line}\n`);
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    fail(null, 'BAD_REQUEST', 'the line is not JSON');
    return;
  }
  if (typeof request !== 'object' || request === null || !Number.isInteger(request.id) || typeof request.cmd !== 'string') {
    fail(null, 'BAD_REQUEST', 'a request has a numeric id and a cmd');
    return;
  }
  handle(request);
});
// stdin closed: the worker is gone or has stopped us.
lines.on('close', () => process.exit(0));
