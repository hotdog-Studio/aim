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
//   { "devices": [ { "id", "vendor", "model", "serial", "name", "protocol"?: "MTP: 1.00", "busy"?: true, "noStorage"?: true,
//                    "filesHold"?: true, "files"?: [ <file> ] } ],
//     "unreadable"?: [ { "id", "name", "code" } ], "listHold"?: true, "canonicalDir"?: true }
// and is read again for EVERY request, so a test rewrites it between requests. A <file> is
//   { "handle", "relpath", "size", "modified"?: "2024-03-15T14:30:12" | null,
//     "content"?: "<utf8 text written to disk>", "error"?: "<text>", "delay"?: <ms>, "hold"?: true, "unplug"?: true, "busy"?: true,
//     "stale"?: true, "denied"?: true, "store"?: "<the storage's name>" }
// A file is on a storage: "store" names it (default: one storage with no name). The helper gives each storage a TOKEN, listed per file as
// `store` beside the unchanged store-less `relpath`, and writes a file to <dir>/<token>/<relpath>; the event `path` is that place. The token
// is the storage's name when usable (non-empty, at most 64 characters, passes the relpath-segment rule, not the name of another storage in any
// case), else its position in the listing, "store1", "store2", ...: so a script with no `store` has one storage and every file is under
// <dir>/store1/, and two scripted storages that hold the same relpath land in two folders. The token is the same for every file of a storage.
// The shapes, codes and texts follow the real helper field by field (tools/win-helper/Wpd.cs):
//   wpd.list                      { devices: [ { id, vendor, model, serial, name, protocol } ], unreadable }. Only protocols that start MTP or
//                                 PTP are listed (MSC, WIA and the rest are left out, as the real helper does). "listHold": the list never
//                                 answers (a camera hung in Open), so a test can pile up polls.
//   wpd.files { device }          { files: [ { handle, relpath, store, size, modified } ], storages: <number of stores with a DCIM>, storageCount: <number of
//                                 stores>, whole: <no store has a DCIM> }: the files of the stores that have a file under a top-level DCIM/ are
//                                 listed; when NO store has one the device is read whole (D92): every store's files are listed, `storages` is 0 and
//                                 `whole` true, as the real helper answers (Wpd.StoresToRead). A device scripted with no files has one store
//                                 holding nothing. NOT_FOUND for an id that is not a camera of the script; BUSY (or the entry's own code) for an id in
//                                 "unreadable" (a locked phone the helper never identified) and for a "busy" or "noStorage" device;
//                                 "filesHold": waits for a wpd.cancel and then answers CANCELLED.
//   wpd.copy { device, handles, dir, tag? }   for each handle in order, writes <dir>/<relpath>.part and renames it, sends one event
//                                 { id, event: 'file', handle, path, size } or { id, event: 'file', handle, error } and ends with
//                                 { copied, failed }. BAD_REQUEST for a dir that is not absolute and existing, or bad handles (checked
//                                 before the device, as in the real helper); a relpath that is unsafe (the real helper's rule), a target that
//                                 exists and a .part that exists are that file's error event and nothing is written or deleted. The bytes on
//                                 disk are "content", else min(size, 65536) zero bytes, but the event's size is the script's `size` (so
//                                 4294967297 is sendable without writing 4 GiB). A file with "error" is that error event; one with "unplug"
//                                 is its error event (with `gone: true`, the probe's answer) and then the reply DEVICE_GONE; one with "busy" is its error event and then the reply
//                                 BUSY (the device turned busy AS A WHOLE at that file: the copy ends, as in the real helper); one with
//                                 "stale" (an object the camera no longer has, the real helper's ERROR_NOT_FOUND on one object) or "denied"
//                                 (a protected or in-use object, E_ACCESSDENIED) is that file's error event ONLY, the copy goes on and the reply
//                                 is ok with the failure counted: the real helper ends a copy as DEVICE_GONE or BUSY only when a device-level
//                                 probe (the device is no longer listed / a read of the device object fails) says the device itself is; one with "delay" waits
//                                 that many ms (a wpd.cancel ends the wait), which is how a test cancels BETWEEN files; one with "hold" waits
//                                 until a wpd.cancel; a cancelled copy answers CANCELLED (no event for the file it hit, no .part). A second
//                                 copy while one runs is BUSY. When stdin closes a running copy is cancelled and the fake exits.
//   "canonicalDir": true          the `path` of every file event is built on the folder as the file system spells it (`fs.realpathSync.native`: long
//                                 names for an 8.3 spelling, the real folder for a link), as the real helper's path is (Task 204 fix round 1, B2), while
//                                 the file is still written through the folder as it was sent. Off by default: the event path is `dir` as sent.
//   tag                           (any wpd request) a string, or BAD_REQUEST; a tag that a running request already has is BAD_REQUEST.
//   wpd.cancel { request } | { tag }   { cancelled: true } when a running wpd request has that number (or tag), else { cancelled: false };
//                                 BAD_REQUEST otherwise. `request` wins when both are given. The cancelled request answers for itself.
import { Buffer } from 'node:buffer';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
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

/** @returns {{ devices: any[], unreadable?: any[], listHold?: boolean }} */
function readWpd() {
  return JSON.parse(readFileSync(wpdFile, 'utf8'));
}

/** What the real helper counts as a camera: a protocol that starts MTP or PTP (MSC, WIA and the rest are not). */
const isCamera = (device) => /^(?:MTP|PTP)/i.test(device.protocol ?? 'MTP');

/** The running wpd requests by request number, so a wpd.cancel can find them: { tag, kind, cancelled }. */
/** @type {Map<number, { tag: string | undefined, kind: string, cancelled: boolean }>} */
const running = new Map();

/**
 * The scripted device the request names, or undefined after the reply was sent: NOT_FOUND for an id that is not a camera of the
 * script, BUSY (or the entry's own code) for an id the script lists as `unreadable` and for a device scripted `busy` or `noStorage`,
 * BAD_REQUEST without a device. A device that is `unreadable` is not a device the helper could identify, as in the real helper.
 */
function wpdDeviceOf(id, request) {
  const wanted = request.device;
  if (typeof wanted !== 'string' || wanted === '') {
    fail(id, 'BAD_REQUEST', 'device must be the id of a device from wpd.list');
    return undefined;
  }
  const script = readWpd();
  const same = (candidate) => candidate.id.toLowerCase() === wanted.toLowerCase();
  const locked = (script.unreadable ?? []).find(same);
  if (locked !== undefined) {
    fail(id, locked.code ?? 'BUSY', 'The device is locked or in use by another program, so Windows would not let AIM read it (the fake helper was scripted unreadable)');
    return undefined;
  }
  const device = script.devices.find((d) => same(d) && isCamera(d));
  if (device === undefined) {
    fail(id, 'NOT_FOUND', 'no portable device has that id');
    return undefined;
  }
  if (device.busy === true || device.noStorage === true) {
    fail(id, 'BUSY', device.noStorage === true ? 'The device shows no storage: it is locked, has no card, or is in use by another program' : 'The device is locked or in use by another program (the fake helper was scripted busy)');
    return undefined;
  }
  return device;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits for a wpd.cancel of this request (or, with `ms`, that long); true when it was cancelled. */
async function waitCancelled(state, ms = Number.POSITIVE_INFINITY) {
  const until = Date.now() + ms;
  while (!state.cancelled && Date.now() < until) await sleep(5); // NOSONAR the fake waits for a wpd.cancel
  return state.cancelled;
}

/** Registers a request the script may hold and cancel; BAD_REQUEST when its tag is not a string or a running request has it already. */
function startRunning(id, request, kind) {
  const { tag } = request;
  if (tag !== undefined && tag !== null && typeof tag !== 'string') {
    fail(id, 'BAD_REQUEST', 'tag must be a string');
    return undefined;
  }
  if (typeof tag === 'string' && [...running.values()].some((other) => other.tag === tag)) {
    fail(id, 'BAD_REQUEST', 'a running request already has this tag, so a cancel by tag could not name one request');
    return undefined;
  }
  const state = { tag: typeof tag === 'string' ? tag : undefined, kind, cancelled: false };
  running.set(id, state);
  return state;
}

async function wpdList(id) {
  const script = readWpd();
  if (script.listHold === true) {
    // a camera that hangs in Open: the real helper's list cannot be cancelled mid-device and answers only when the device does (never, here)
    await new Promise(() => {}); // NOSONAR a list that never answers
    return;
  }
  const devices = script.devices
    .filter(isCamera)
    .map((d) => ({ id: d.id, vendor: d.vendor ?? null, model: d.model ?? null, serial: d.serial ?? null, name: d.name ?? null, protocol: d.protocol ?? 'MTP: 1.00' }));
  send({ id, ok: true, devices, unreadable: script.unreadable ?? [] });
}

/** The storage a scripted file is on, as the script names it ('' when it names none: the default, one storage). */
const rawStoreOf = (file) => (typeof file.store === 'string' ? file.store : '');

/**
 * The token of each storage of a device, in the order the script first names them: the real helper's rule (StoreTokens in WpdCopy.cs). A name is
 * the token when it is usable (non-empty, at most 64 characters, passes the same name rule as a relpath segment) and no other storage has it
 * (case does not count); else the position, 'store1', 'store2', ... A name that clashes with another storage's token becomes its position too, so
 * two storages never share a token. A device with one storage and no name has the token 'store1'.
 * @returns {Map<string, string>} raw store name -> token
 */
function storeTokens(device) {
  const raws = [];
  for (const file of device.files ?? []) if (!raws.includes(rawStoreOf(file))) raws.push(rawStoreOf(file));
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  const usable = (name) => name !== '' && name.length <= 64 && unsafeName(name) === undefined;
  const positional = (index) => `store${index + 1}`;
  const tokens = raws.map((name, i) => (usable(name) && raws.filter((other) => same(other, name)).length === 1 ? name : positional(i)));
  for (let pass = 0; pass <= raws.length; pass += 1) {
    const clash = tokens.findIndex((token, i) => token !== positional(i) && tokens.filter((other) => same(other, token)).length > 1);
    if (clash < 0) break;
    tokens[clash] = positional(clash);
  }
  return new Map(raws.map((name, i) => [name, tokens[i]]));
}

/** The storages the real helper walks are the ones with a top-level DCIM: the raw names of the stores that have a file directly under DCIM/. */
const dcimStores = (device) => new Set((device.files ?? []).filter((f) => String(f.relpath).split('/')[0]?.toUpperCase() === 'DCIM').map(rawStoreOf));

async function wpdFiles(id, request, state) {
  const device = wpdDeviceOf(id, request);
  if (device === undefined) return;
  if (device.filesHold === true && (await waitCancelled(state))) {
    fail(id, 'CANCELLED', 'cancelled');
    return;
  }
  const withDcim = dcimStores(device);
  const whole = withDcim.size === 0;
  const tokens = storeTokens(device);
  const files = (device.files ?? [])
    .filter((f) => whole || withDcim.has(rawStoreOf(f)))
    .map((f) => ({ handle: f.handle, relpath: f.relpath, store: tokens.get(rawStoreOf(f)), size: f.size ?? null, modified: f.modified ?? null }));
  send({ id, ok: true, files, storages: withDcim.size, storageCount: Math.max(tokens.size, 1), whole });
}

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

/** The folder and the device of a wpd.copy, in the real helper's order of checks, or undefined after the reply (BAD_REQUEST, NOT_FOUND, BUSY). */
function wpdCopyStart(id, request) {
  const dir = wpdCopyArguments(id, request);
  const device = dir === undefined ? undefined : wpdDeviceOf(id, request);
  if (device !== undefined && [...running.entries()].some(([otherId, other]) => otherId !== id && other.kind === 'copy')) {
    fail(id, 'BUSY', 'another wpd.copy is still running');
    return undefined;
  }
  return device === undefined ? undefined : { dir, device };
}

/** The outcomes that end a copy with the device's own code (the real helper maps DEVICE_GONE and BUSY the same way). */
const DEVICE_LEVEL = {
  gone: { code: 'DEVICE_GONE', text: 'the device was disconnected' },
  busy: { code: 'BUSY', text: 'the device became locked or in use by another program' },
};

async function wpdCopy(id, request, state) {
  const start = wpdCopyStart(id, request);
  if (start === undefined) return;
  const { dir, device } = start;
  const total = request.handles.length;
  // The folder the events name: as sent, or (canonicalDir) as the file system spells it.
  const shown = readWpd().canonicalDir === true ? realpathSync.native(dir) : dir;
  const tokens = storeTokens(device);
  const counts = { copied: 0, failed: 0 };
  const progress = () => `${counts.copied} copied and ${counts.failed} failed of ${total} files`;
  for (const handle of request.handles) {
    if (state.cancelled) break;
    const outcome = await wpdCopyFile(id, { dir, shown, tokens }, device.files?.find((f) => f.handle === handle), handle, state);
    if (DEVICE_LEVEL[outcome] !== undefined) {
      counts.failed += 1;
      fail(id, DEVICE_LEVEL[outcome].code, `${DEVICE_LEVEL[outcome].text}: ${progress()}`);
      return;
    }
    if (outcome !== 'hold') counts[outcome] += 1;
  }
  if (state.cancelled) fail(id, 'CANCELLED', `cancelled: ${progress()}`);
  else send({ id, ok: true, ...counts });
}

/** Why a file cannot be written, as the file's error event text, or undefined. */
function wpdRefusal(file, target) {
  if (file === undefined) return 'no such object on the device';
  const reason = String(file.relpath).split('/').map(unsafeName).find((r) => r !== undefined);
  if (reason !== undefined) return `unsafe name: ${reason}`;
  if (existsSync(target)) return 'a file of that name is already in the folder; it was not replaced';
  if (existsSync(`${target}.part`)) return 'a partial file of that name is already in the folder; it was left as it is';
  return undefined;
}

/** The plain words the real helper gives a file that a BUSY answer failed (Windows's own text is the event's `detail`). */
const LOCKED = 'the camera is locked or in use by another program';
const STILL_THERE = ' (the device itself is still connected and answering, so only this file failed)';
/** What the real helper says of ONE file the camera refuses while the camera still answers (a protected file, or one another program holds): one sentence, not the device-wide one. */
const FILE_REFUSED = 'the camera would not give this file: it may be protected, or in use by another program';

/** The failure the script gives a file, as its error event text, or undefined. */
function wpdScriptedFailure(file) {
  if (file.stale === true) return `the camera could not read this file${STILL_THERE}`;
  if (file.denied === true) return FILE_REFUSED;
  if (file.unplug === true) return 'the device was disconnected';
  if (file.busy === true) return file.error ?? LOCKED;
  return file.error;
}

/** What Windows said about a file the script made fail, as the event's `detail` (the real helper's text, for the worker's log), or undefined. */
function wpdScriptedDetail(file) {
  if (file?.stale === true) return "The device is no longer connected (reading an object's properties, 0x80070490)";
  if (file?.busy === true) return 'The device is locked or in use by another program, so Windows would not let AIM read it (opening the file, 0x80070005)';
  if (file?.denied === true) return 'The device is locked or in use by another program (opening the file, 0x80070005)';
  return undefined;
}

/**
 * One file of a wpd.copy, with its event sent: 'copied', 'failed', 'gone' (the device was unplugged: the file's error event is sent),
 * 'busy' (the device refused the file's stream: its error event is sent) or 'hold' (nothing is sent: the script held this file until a
 * wpd.cancel). A file with `delay` waits that many ms, ending early when a wpd.cancel arrives, so a cancel can be sent between files.
 */
async function wpdCopyFile(id, { dir, shown, tokens }, file, handle, state) {
  const store = file === undefined ? '' : tokens.get(rawStoreOf(file));
  const target = file === undefined ? '' : path.join(dir, store, ...String(file.relpath).split('/'));
  let error = wpdRefusal(file, target);
  if (error === undefined && (file.hold === true ? await waitCancelled(state) : await waitCancelled(state, file.delay ?? 0))) return 'hold';
  error ??= wpdScriptedFailure(file);
  if (typeof error === 'string') {
    // As the real helper: `detail` is what Windows said, for the worker's log; `gone` is the device probe's answer that the device is not there.
    const detail = wpdScriptedDetail(file);
    send({ id, event: 'file', handle, error, ...(detail === undefined ? {} : { detail }), ...(file?.unplug === true ? { gone: true } : {}) });
    if (file?.unplug === true) return 'gone';
    return file?.busy === true ? 'busy' : 'failed';
  }
  mkdirSync(path.dirname(target), { recursive: true });
  const bytes = typeof file.content === 'string' ? Buffer.from(file.content) : Buffer.alloc(Math.min(file.size ?? 0, 65_536));
  writeFileSync(`${target}.part`, bytes);
  renameSync(`${target}.part`, target);
  send({ id, event: 'file', handle, path: path.join(shown, store, ...String(file.relpath).split('/')), size: file.size ?? bytes.length });
  return 'copied';
}

/** wpd.cancel: { cancelled: true } when a running wpd request has that number (or tag); it answers for itself. */
function wpdCancel(id, request) {
  const byId = Number.isInteger(request.request);
  const byTag = typeof request.tag === 'string' && request.request === undefined;
  if (!byId && !byTag) {
    fail(id, 'BAD_REQUEST', 'request must be a whole number, or tag a string');
    return;
  }
  const target = [...running.entries()].find(([runningId, state]) => (byId ? runningId === request.request : state.tag === request.tag));
  if (target !== undefined) target[1].cancelled = true;
  send({ id, ok: true, cancelled: target !== undefined });
}

/**
 * The wpd commands, in the real helper's order: a request that talks to a device is registered first (its tag is checked: a string, and
 * not another running request's), then it runs beside the reader and is taken out of the table when it has answered.
 */
function wpdCommand(id, request) {
  if (wpdFile === undefined) {
    fail(id, 'UNKNOWN_COMMAND', `unknown command: ${request.cmd}`);
    return;
  }
  if (request.cmd === 'wpd.cancel') {
    wpdCancel(id, request);
    return;
  }
  const state = startRunning(id, request, request.cmd.slice(4));
  if (state === undefined) return;
  const handlers = { 'wpd.list': wpdList, 'wpd.files': wpdFiles, 'wpd.copy': wpdCopy };
  void handlers[request.cmd](id, request, state)
    .catch((e) => fail(id, 'FAILED', String(e)))
    .finally(() => running.delete(id));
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
lines.on('close', () => {
  for (const state of running.values()) state.cancelled = true; // a running copy is cancelled, as the real helper's shutdown does
  process.exit(0);
});
