#!/usr/bin/env node
// "The door" (design 6.7, D108): the small forwarding process through which other devices on the home network reach AIM's web UI while the web itself stays on
// 127.0.0.1. The supervisor (scripts/start.mjs) starts it when the desktop app asks (`lan on`), as a child of its own. It listens on the machine's own private
// network addresses, one specific address each (`selectAddresses`), on the web's port, and passes every request to 127.0.0.1 on that port. It sits in front of a web
// that has a password-free sign-in for the app's window, so it is written as a guard first and a forwarder second:
//
//   * It answers no path itself, holds no secret and reads no file. Its one input is `AIM_DOOR_PORT`; its arguments are not read.
//   * It rebuilds every request from parsed values (`refusalOf`, `upstreamHeaders`, `framingOf`): it removes, in any spelling, every header that could make a request
//     look like the window or like another address (`x-aim-desktop`, `x-forwarded-*`, `forwarded`, ...), sets `x-forwarded-for` to the peer and `x-aim-door: 1` on
//     everything, frames the upstream body itself and opens one upstream connection per request, so a body can never be read by the web as a second request.
//   * It refuses what a browser never sends (an absolute-form target, `Upgrade`, two `Host` lines, a framing it does not know, ...) with a 400, and enforces its limits.
//   * It never ends on anything a client sends (every socket, request, response and upstream has an 'error' handler, and a last-resort net logs and carries on).
//
// It reports on its standard output, and nowhere else, one JSON line whenever the set of addresses it holds or failed to bind changes (and once at the start):
//   {"held":[{"address":"192.168.0.3","family":4,"interface":"Ethernet"}],"failed":[{"address":"...","family":4,"interface":"...","code":"EADDRINUSE"}],"port":8000}
// Its log goes to standard error as counts per minute (never a line per request, never the value of a header). Every 5 seconds it reads the interfaces again: it binds an
// address that appeared, tries again where a bind failed, and KEEPS the socket of an address that went away (another program could take the address and the port in the
// gap when it comes back). It listens on loopback or on the wildcard NEVER: the web is on 127.0.0.1 on the same port, and a specific address cannot be undercut.
//
// The listening part (`createDoor`) takes the source of its addresses as an argument so that the tests can stand it on 127.0.0.1; nothing in the environment or the
// command line reaches that argument. This file imports nothing of the repository and nothing from node_modules: it is copied alone (build-app.mjs).
import { Buffer } from 'node:buffer';
import http from 'node:http';
import { networkInterfaces } from 'node:os';
import { clearTimeout, setTimeout } from 'node:timers';

const { process } = globalThis;

/** The variable the supervisor gives the door: the port of the web, which is also the port the door listens on (scripts/start.mjs, `DOOR_PORT_ENV`). */
export const DOOR_PORT_ENV = 'AIM_DOOR_PORT';

/** Set on everything the door forwards: the web never takes such a request for the app's window (apps/web/src/server/desktop.ts, `DOOR_HEADER`). */
export const DOOR_HEADER = 'x-aim-door';

/** The header the app's window signs in with (apps/web/src/server/desktop.ts, `DESKTOP_HEADER`); the door removes it from every request. */
export const DESKTOP_HEADER = 'x-aim-desktop';

/** The most addresses the door holds, kept sockets of vanished addresses included. */
export const MAX_ADDRESSES = 16;

/** How often the interfaces are read again. */
export const REREAD_MS = 5000;

/** How often the counters are written to the log. */
export const LOG_EVERY_MS = 60_000;

/** The limits (design 6.7). A test may pass smaller ones to `createDoor`; the process takes these. */
export const LIMITS = Object.freeze({
  maxHeaderSize: 16_384,
  maxHeaders: 100,
  headersTimeout: 15_000,
  /** Never stricter than the web: a 16 MiB upload chunk at the browser's 32 KiB/s bound takes up to 542 s. */
  requestTimeout: 600_000,
  keepAliveTimeout: 5000,
  /** A socket that moves no byte for this long while its request is not yet whole is cut. */
  socketIdleMs: 120_000,
  /** The largest body (a 16 MiB chunk and a little more). */
  maxBody: 17 * 1024 * 1024,
  /** From the end of the request to the first byte of the answer. */
  firstByteMs: 300_000,
  /** A client that does not take what the door writes to it for this long is cut. */
  writeStallMs: 60_000,
  maxConnections: 256,
  perPeerConnections: 32,
  maxInFlight: 64,
  perPeerInFlight: 16,
  checkIntervalMs: 1000,
});

/** What the door forwards; anything else is a 400. */
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

/** Methods whose upstream request says `content-length: 0` when it has no body (what Node would do by itself, said by the door so that Node never chooses). */
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH']);

// ---- addresses --------------------------------------------------------------------------------------------------------------------------------------------

const isDigits = (text) => text.length > 0 && [...text].every((c) => c >= '0' && c <= '9');
const isAlnum = (c) => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
const isHex = (text) => text.length > 0 && [...text].every((c) => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'));

/** The four numbers of a dotted IPv4 address in its canonical spelling (no leading zeros, no spaces); undefined for anything else. */
export function parseIpv4(text) {
  if (typeof text !== 'string') return undefined;
  const parts = text.split('.');
  if (parts.length !== 4) return undefined;
  const out = [];
  for (const part of parts) {
    if (!isDigits(part) || part.length > 3 || (part.length > 1 && part.startsWith('0'))) return undefined;
    const value = Number(part);
    if (value > 255) return undefined;
    out.push(value);
  }
  return out;
}

/** The words of a run of colon-separated groups; the very last may be a dotted IPv4 address when `last` says so. */
function ipv6Words(groups, last) {
  const words = [];
  for (const [index, group] of groups.entries()) {
    if (last && index === groups.length - 1 && group.includes('.')) {
      const v4 = parseIpv4(group);
      if (v4 === undefined) return undefined;
      words.push(v4[0] * 256 + v4[1], v4[2] * 256 + v4[3]);
    } else {
      if (group.length > 4 || !isHex(group)) return undefined;
      words.push(Number.parseInt(group, 16));
    }
  }
  return words;
}

/** The 16 bytes of an IPv6 address (no zone, no prefix length); undefined for anything else. */
export function parseIpv6(text) {
  if (typeof text !== 'string' || text.length < 2 || text.length > 45) return undefined;
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const groupsOf = (part) => (part === '' ? [] : part.split(':'));
  const compressed = halves.length === 2;
  const head = ipv6Words(groupsOf(halves[0]), !compressed);
  const tail = compressed ? ipv6Words(groupsOf(halves[1]), true) : [];
  if (head === undefined || tail === undefined) return undefined;
  const missing = 8 - head.length - tail.length;
  if (compressed ? missing < 1 : missing !== 0) return undefined;
  const words = [...head, ...new Array(compressed ? missing : 0).fill(0), ...tail];
  return words.flatMap((word) => [word >> 8, word & 0xff]);
}

/** 4 or 6 for the family as a number or as the text `os.networkInterfaces()` gives ('IPv4', 'IPv6'); undefined for anything else. */
function familyOf(family) {
  if (family === 4 || family === 'IPv4') return 4;
  if (family === 6 || family === 'IPv6') return 6;
  return undefined;
}

/** The bytes of `address` read as `family` (4 or 6, or the text), or undefined when it is not one. */
function bytesOf(address, family) {
  const kind = familyOf(family);
  if (kind === 4) return parseIpv4(address);
  if (kind === 6) return parseIpv6(address);
  return undefined;
}

/** The names of the private ranges, as `addressRange` returns them (labels the shell and the tests compare with, not addresses of any host). */
const RANGE_NAMES = Object.freeze({ ula: 'fd00::/8', ten: '10.0.0.0/8', private172: '172.16.0.0/12', private192: '192.168.0.0/16', cgnat: '100.64.0.0/10' }); // NOSONAR S1313: the names of private ranges, not a host's address

/**
 * The name of the range the door may listen in that `address` lies in, or undefined (design 6.7): IPv4 `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` and `100.64.0.0/10`
 * (what a router and Tailscale hand out), IPv6 `fd00::/8` (unique local addresses). Never link-local, loopback, public or global, never an IPv4-mapped form.
 */
export function addressRange(address, family) {
  const bytes = bytesOf(address, family);
  if (bytes === undefined) return undefined;
  if (bytes.length === 16) return bytes[0] === 0xfd ? RANGE_NAMES.ula : undefined;
  const [a, b] = bytes;
  if (a === 10) return RANGE_NAMES.ten;
  if (a === 172 && b >= 16 && b <= 31) return RANGE_NAMES.private172;
  if (a === 192 && b === 168) return RANGE_NAMES.private192;
  if (a === 100 && b >= 64 && b <= 127) return RANGE_NAMES.cgnat;
  return undefined;
}

/** Orders addresses: IPv4 before IPv6, then by number (not by text), then by the interface's name. */
function byAddress(a, b) {
  if (a.family !== b.family) return a.family - b.family;
  for (const [index, byte] of a.bytes.entries()) {
    if (byte !== b.bytes[index]) return byte - b.bytes[index];
  }
  if (a.interface === b.interface) return 0;
  return a.interface < b.interface ? -1 : 1;
}

/** One entry of `os.networkInterfaces()` as a candidate `{ address, family, interface, bytes }`, or undefined when the door may not listen on it. */
function candidateOf(name, entry) {
  if (entry === null || typeof entry !== 'object' || entry.internal === true) return undefined;
  const family = familyOf(entry.family);
  if (family === undefined || addressRange(entry.address, family) === undefined) return undefined;
  return { address: entry.address, family, interface: name, bytes: bytesOf(entry.address, family) };
}

/** Every candidate in what `os.networkInterfaces()` returned, in no order; a list that is not one gives none. */
function candidatesOf(interfaces) {
  if (interfaces === null || typeof interfaces !== 'object') return [];
  const found = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of Array.isArray(entries) ? entries : []) {
      const candidate = candidateOf(name, entry);
      if (candidate !== undefined) found.push(candidate);
    }
  }
  return found;
}

/** Whether two entries are one address (an address on two interfaces is one). */
const sameAddress = (a, b) => a.family === b.family && a.bytes.length === b.bytes.length && a.bytes.every((byte, index) => byte === b.bytes[index]);

/**
 * Which addresses the door listens on: the pure decision over what `os.networkInterfaces()` returns (design 6.7). Each address that lies in an allowed range
 * (`addressRange`) and is not flagged internal, once (an address on two interfaces counts for the first by name), in a stable order (`byAddress`). `chosen` is the first
 * `max` of them (16), `overflow` the rest: those are reported as not held, with a reason. A list that is missing or not what it should be chooses nothing.
 */
export function selectAddresses(interfaces, { max = MAX_ADDRESSES } = {}) {
  const found = candidatesOf(interfaces);
  found.sort(byAddress);
  const unique = found.filter((item, index) => index === 0 || !sameAddress(item, found[index - 1]));
  const plain = unique.map(({ address, family, interface: name }) => ({ address, family, interface: name }));
  return { chosen: plain.slice(0, max), overflow: plain.slice(max) };
}

// ---- requests ---------------------------------------------------------------------------------------------------------------------------------------------

/** The lower-cased names and the values of a raw header list, in order. */
function pairsOf(rawHeaders) {
  const out = [];
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) out.push([rawHeaders[index].toLowerCase(), rawHeaders[index + 1]]);
  return out;
}

/** The comma-separated tokens of a header value, lower-cased, trimmed, without the empty ones. */
const tokensOf = (value) =>
  String(value)
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token !== '');

/** Whether a request target holds only printable ASCII (a browser percent-encodes the rest). */
const printable = (target) => [...target].every((c) => c > ' ' && c <= '~');

/** Whether `value` is a `Host` the door passes on: a name or an IPv4 address, or an IPv6 address in brackets, and an optional port of up to five digits. */
export function validHost(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 255) return false;
  let name = value;
  let port;
  if (value.startsWith('[')) {
    const close = value.indexOf(']');
    if (close < 0) return false;
    name = value.slice(1, close);
    const rest = value.slice(close + 1);
    if (rest !== '') {
      if (!rest.startsWith(':')) return false;
      port = rest.slice(1);
    }
    return name.length > 0 && [...name].every((c) => isHex(c) || c === ':' || c === '.') && (port === undefined || (isDigits(port) && port.length <= 5));
  }
  const colon = value.lastIndexOf(':');
  if (colon >= 0) {
    name = value.slice(0, colon);
    port = value.slice(colon + 1);
    if (!isDigits(port) || port.length > 5) return false;
  }
  return name.length > 0 && [...name].every((c) => isAlnum(c) || c === '.' || c === '-');
}

/**
 * Whether the door refuses a request, and with what: `{ status, reason }`, or undefined when it forwards it (design 6.7). Looks at the method, the target, the version
 * and the raw header list as the parser read them. Refused with 400: a version other than 1.1 or 1.0, a method the web has no use for, a target that does not start
 * with one `/` or holds anything but printable ASCII, a missing or repeated or malformed `Host`, a `Transfer-Encoding` other than exactly `chunked` (or two of them, or
 * one beside a `Content-Length`, or on HTTP/1.0), a `Content-Length` that is not plain digits (or is repeated), any `Upgrade` and `upgrade` in `Connection`. 413 for a
 * declared body larger than `limits.maxBody`, 431 for more headers than `limits.maxHeaders`.
 */
export function refusalOf({ method, url, httpVersion, rawHeaders }, limits = LIMITS) {
  const refuse = (status, reason) => ({ status, reason });
  const headers = pairsOf(rawHeaders ?? []);
  if (headers.length > limits.maxHeaders) return refuse(431, 'too-many-headers');
  if (httpVersion !== '1.1' && httpVersion !== '1.0') return refuse(400, 'version');
  if (!METHODS.has(method)) return refuse(400, 'method');
  if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//') || !printable(url)) return refuse(400, 'target');
  const named = (name) => headers.filter(([key]) => key === name).map(([, value]) => value);
  const hosts = named('host');
  if (hosts.length !== 1 || !validHost(hosts[0])) return refuse(400, 'host');
  if (named('upgrade').length > 0 || named('connection').some((value) => tokensOf(value).includes('upgrade'))) return refuse(400, 'upgrade');
  const encodings = named('transfer-encoding');
  const lengths = named('content-length');
  if (encodings.length > 1 || lengths.length > 1) return refuse(400, 'framing');
  if (encodings.length === 1 && (encodings[0].trim().toLowerCase() !== 'chunked' || lengths.length > 0 || httpVersion !== '1.1')) return refuse(400, 'framing');
  if (lengths.length === 1) {
    const text = lengths[0].trim();
    if (!isDigits(text) || text.length > 17) return refuse(400, 'framing');
    if (Number(text) > limits.maxBody) return refuse(413, 'too-large');
  }
  return undefined;
}

/**
 * The framing of the request body, for a request `refusalOf` let through: `{ kind: 'chunked' }`, `{ kind: 'length', length }` (zero included) or `{ kind: 'none' }`.
 * The door sets the upstream framing from this and never lets Node choose it.
 */
export function framingOf(rawHeaders) {
  const headers = pairsOf(rawHeaders);
  if (headers.some(([name]) => name === 'transfer-encoding')) return { kind: 'chunked' };
  const length = headers.find(([name]) => name === 'content-length');
  return length === undefined ? { kind: 'none' } : { kind: 'length', length: Number(length[1].trim()) };
}

/** The request headers the door removes whatever their case and whether they are repeated; compared with `_` read as `-`. */
export const REMOVED_REQUEST_HEADERS = Object.freeze([
  DESKTOP_HEADER,
  DOOR_HEADER,
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-port',
  'x-forwarded-proto',
  'x-real-ip',
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authorization',
  'te',
  'trailer',
  'upgrade',
  'expect',
  'transfer-encoding',
  'content-length',
]);
const REMOVED = new Set(REMOVED_REQUEST_HEADERS);

/** A header's name in the spelling the removal compares: lower case, `_` as `-`. */
const normalName = (name) => name.toLowerCase().replaceAll('_', '-');

/** The address of the peer as the web is to read it: an IPv4-mapped IPv6 address is the IPv4 address. */
export function peerOf(remoteAddress) {
  if (typeof remoteAddress !== 'string' || remoteAddress === '') return undefined;
  if (remoteAddress.toLowerCase().startsWith('::ffff:') && parseIpv4(remoteAddress.slice(7)) !== undefined) return remoteAddress.slice(7);
  return remoteAddress;
}

/**
 * The headers of the upstream request, from the PARSED request headers (`req.headers`: lower-case names, repeats joined), never from the raw list: every header of
 * `REMOVED_REQUEST_HEADERS` is dropped in any spelling, and so is every header the request's `Connection` names; then `x-forwarded-for` (the peer),
 * `x-forwarded-proto` (`http`) and `x-aim-door` (`1`) are set exactly once, and `host` is the client's single value. The framing is the caller's (`framingHeaders`).
 */
export function upstreamHeaders(headers, peer) {
  const named = new Set(tokensOf(headers.connection ?? '').map((token) => normalName(token)));
  // `Host` is never removed because a Connection names it: Node would invent one (127.0.0.1 and the web's port) in its place.
  named.delete('host');
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = normalName(name);
    if (REMOVED.has(key) || named.has(key)) continue;
    out[name.toLowerCase()] = value;
  }
  out['x-forwarded-for'] = peer;
  out['x-forwarded-proto'] = 'http';
  out[DOOR_HEADER] = '1';
  return out;
}

/** The framing headers of the upstream request: the same length the client declared, chunked said out loud, or nothing (`content-length: 0` for a method that has a body). */
export function framingHeaders(method, framing) {
  if (framing.kind === 'chunked') return { 'transfer-encoding': 'chunked' };
  if (framing.kind === 'length' && framing.length > 0) return { 'content-length': String(framing.length) };
  return BODY_METHODS.has(method) ? { 'content-length': '0' } : {};
}

/** What the door never passes on from the web's answer (hop by hop); its own framing and connection handling stand in. */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'trailer', 'te']);

/**
 * The headers of the web's answer as a flat list, in order and with repeats (every `set-cookie`, `content-length`): without the hop-by-hop headers, every `proxy-*`
 * header and every header the answer's own `Connection` names.
 */
export function answerHeaders(rawHeaders) {
  const pairs = pairsOf(rawHeaders);
  const named = new Set(pairs.filter(([name]) => name === 'connection').flatMap(([, value]) => tokensOf(value)));
  const out = [];
  for (const [index, [name]] of pairs.entries()) {
    if (HOP_BY_HOP.has(name) || name.startsWith('proxy-') || named.has(name)) continue;
    out.push(rawHeaders[index * 2], rawHeaders[index * 2 + 1]);
  }
  return out;
}

// ---- counters and the log ---------------------------------------------------------------------------------------------------------------------------------

/**
 * Counts events and writes them to the log once a minute as one line (never a line per request, never a header's value). `bump(name)` counts; `flush()` writes the line
 * for the counts since the last one, and nothing when there are none; `start()` flushes every `LOG_EVERY_MS`, `stop()` ends that.
 */
export function createCounters({ log, setTimer = setTimeout, clearTimer = clearTimeout, everyMs = LOG_EVERY_MS }) {
  let counts = new Map();
  let timer;
  const flush = () => {
    if (counts.size === 0) return;
    const text = [...counts.entries()]
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, count]) => `${name} ${count}`)
      .join(', ');
    counts = new Map();
    log(`lan-door: last minute: ${text}`);
  };
  const arm = () => {
    timer = setTimer(() => {
      flush();
      arm();
    }, everyMs);
  };
  return {
    bump(name, by = 1) {
      counts.set(name, (counts.get(name) ?? 0) + by);
    },
    flush,
    start: arm,
    stop() {
      clearTimer(timer);
      flush();
    },
  };
}

// ---- the forwarder ----------------------------------------------------------------------------------------------------------------------------------------

const noop = () => undefined;

const STATUS_TEXT = { 400: 'Bad request', 408: 'Request timeout', 413: 'Payload too large', 431: 'Request header fields too large', 502: 'Bad gateway', 503: 'Service unavailable', 504: 'Gateway timeout' };

/**
 * The forwarder the listeners share (so the limits count over all of them): `onConnection`, `onRequest`, `onClientError` and `onTimeout` are handed to each http
 * server (`createDoorServer`). `webPort` is where the web is, always on 127.0.0.1. `limits` and `counters` are the process's own, or a test's.
 */
export function createForwarder({ webPort, limits = LIMITS, counters = { bump: noop } }) {
  /** Connections and requests in flight, in total and per peer. */
  const connections = new Map();
  const flights = new Map();
  let connectionTotal = 0;
  let flightTotal = 0;
  /** Where a socket is: 'wait' (between requests, or reading the headers), 'reading' (the body is coming), 'busy' (the request is whole; the web or the answer has the turn). */
  const phases = new WeakMap();

  const count = (map, key, by) => {
    const next = (map.get(key) ?? 0) + by;
    if (next <= 0) map.delete(key);
    else map.set(key, next);
  };

  /** Answers with a status and closes; a response that has begun is cut instead. */
  function refuse(res, status, extra = {}) {
    if (res.destroyed || res.writableEnded) return;
    counters.bump(`answered ${status}`);
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const text = `${STATUS_TEXT[status] ?? 'Error'}\n`;
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'content-length': Buffer.byteLength(text), connection: 'close', ...extra });
    res.end(text);
  }

  function onConnection(socket) {
    socket.on('error', noop);
    const peer = peerOf(socket.remoteAddress);
    if (peer === undefined || connectionTotal >= limits.maxConnections || (connections.get(peer) ?? 0) >= limits.perPeerConnections) {
      counters.bump('connections dropped');
      socket.destroy();
      return;
    }
    count(connections, peer, 1);
    connectionTotal += 1;
    phases.set(socket, 'wait');
    socket.setNoDelay(true);
    socket.once('close', () => {
      count(connections, peer, -1);
      connectionTotal -= 1;
    });
  }

  /** The socket moved nothing for `limits.socketIdleMs`: cut it unless the web has the turn (it has its own limits, `forward`). */
  function onTimeout(socket) {
    if (phases.get(socket) === 'busy') {
      socket.setTimeout(limits.socketIdleMs);
      return;
    }
    counters.bump('idle sockets cut');
    socket.destroy();
  }

  /** The status of a request the parser gave up on: too long, too slow, or not HTTP. */
  const clientErrorStatus = (error) => {
    if (error?.code === 'HPE_HEADER_OVERFLOW') return 431;
    if (error?.code === 'ERR_HTTP_REQUEST_TIMEOUT') return 408;
    return 400;
  };

  function onClientError(error, socket) {
    counters.bump(`client errors ${error?.code ?? 'unknown'}`);
    if (socket.destroyed || !socket.writable) {
      socket.destroy();
      return;
    }
    const status = clientErrorStatus(error);
    socket.end(`HTTP/1.1 ${status} ${STATUS_TEXT[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }

  /**
   * What can be decided from a request's head: `{ status, extra }` to refuse it (a refusal of the head, or the 503 of the limits of requests in flight), `{ destroy: true }` when
   * there is no peer to answer, undefined to let it through.
   */
  function preflight(req) {
    const peer = peerOf(req.socket.remoteAddress);
    if (peer === undefined) return { destroy: true };
    const refusal = refusalOf(req, limits);
    if (refusal !== undefined) return { status: refusal.status };
    if (flightTotal >= limits.maxInFlight || (flights.get(peer) ?? 0) >= limits.perPeerInFlight) return { status: 503, extra: { 'retry-after': '5' } };
    return undefined;
  }

  function onRequest(req, res) {
    req.on('error', noop);
    res.on('error', noop);
    try {
      handle(req, res);
    } catch {
      counters.bump('handler errors');
      refuse(res, 400);
    }
  }

  /**
   * A request that says `Expect: 100-continue`: Node would invite the body before the door looked at the head. The head is judged first: a refusal (413 for a body that is too
   * large, a bad Host, a framing the door does not know, the limits of requests in flight) is sent with no `100 Continue` before it, and only a request that will be forwarded
   * is invited to send its body.
   */
  function onCheckContinue(req, res) {
    req.on('error', noop);
    res.on('error', noop);
    try {
      const decision = preflight(req);
      if (decision === undefined) {
        res.writeContinue();
        handle(req, res);
      } else if (decision.destroy) res.destroy();
      else refuse(res, decision.status, decision.extra);
    } catch {
      counters.bump('handler errors');
      refuse(res, 400);
    }
  }

  function handle(req, res) {
    const peer = peerOf(req.socket.remoteAddress);
    const decision = preflight(req);
    if (decision !== undefined) {
      if (decision.destroy) res.destroy();
      else refuse(res, decision.status, decision.extra);
      return;
    }
    counters.bump('requests');
    const framing = framingOf(req.rawHeaders);
    // `connection: keep-alive` is said on purpose although the connection is used once and thrown away (`agent: false`): a web told `close` shuts its socket on a body it has not
    // read (an early 401 to a large upload), which resets the connection and loses the answer; told `keep-alive` it reads the rest and drops it, as it does for a browser.
    const headers = { ...upstreamHeaders(req.headers, peer), ...framingHeaders(req.method, framing), connection: 'keep-alive' };
    const upstream = http.request({ host: '127.0.0.1', port: webPort, agent: false, path: req.url, method: req.method, headers, maxHeaderSize: 65_536 });
    forward({ req, res, upstream, peer, framing });
  }

  /** Carries one request to the web and its answer back; `upstream` is the web's side, already created. */
  function forward({ req, res, upstream, peer, framing }) {
    const socket = req.socket;
    count(flights, peer, 1);
    flightTotal += 1;
    let answer;
    let settled = false;
    let tooLarge = false;
    let firstByte;
    let stall;
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(firstByte);
      clearTimeout(stall);
      count(flights, peer, -1);
      flightTotal -= 1;
    };
    const abort = () => {
      upstream.destroy();
      answer?.destroy();
    };
    const fail = (status) => {
      abort();
      if (res.headersSent) res.destroy();
      else refuse(res, status);
    };

    phases.set(socket, req.complete ? 'busy' : 'reading');
    req.once('end', () => phases.set(socket, 'busy'));
    req.once('close', () => {
      if (!req.complete) {
        abort();
        settle();
      }
    });
    res.once('finish', () => phases.set(socket, 'wait'));
    res.once('close', () => {
      if (!res.writableFinished) abort();
      settle();
    });

    upstream.on('error', (error) => {
      counters.bump(`upstream ${error?.code ?? 'error'}`);
      if (res.destroyed) return;
      if (answer?.complete) {
        // The web has answered in full and closed before it read the whole body (an early 401, say): the answer is the client's, and what it still sends is read and dropped.
        req.unpipe(upstream);
        req.resume();
        return;
      }
      fail(tooLarge ? 413 : 502);
    });
    upstream.on('upgrade', (_answer, upgraded) => upgraded.destroy());
    upstream.once('finish', () => {
      firstByte = setTimeout(() => {
        counters.bump('upstream timeouts');
        fail(504);
      }, limits.firstByteMs);
    });
    upstream.once('response', (received) => {
      answer = received;
      clearTimeout(firstByte);
      received.on('error', () => res.destroy());
      received.once('close', () => {
        if (!received.complete) res.destroy();
      });
      try {
        res.writeHead(received.statusCode, answerHeaders(received.rawHeaders));
        res.flushHeaders();
      } catch {
        counters.bump('answers refused');
        fail(502);
        return;
      }
      received.on('data', (chunk) => {
        if (res.write(chunk)) return;
        received.pause();
        stall = setTimeout(() => {
          counters.bump('stalled clients cut');
          abort();
          res.destroy();
        }, limits.writeStallMs);
      });
      res.on('drain', () => {
        clearTimeout(stall);
        received.resume();
      });
      received.once('end', () => res.end());
    });

    if (framing.kind === 'none' || (framing.kind === 'length' && framing.length === 0)) {
      req.resume();
      upstream.end();
      return;
    }
    let bodyBytes = 0;
    req.on('data', (chunk) => {
      bodyBytes += chunk.length;
      if (bodyBytes <= limits.maxBody || tooLarge) return;
      tooLarge = true;
      req.unpipe(upstream);
      counters.bump('bodies too large');
      fail(413);
    });
    req.pipe(upstream);
  }

  return { onConnection, onRequest, onCheckContinue, onClientError, onTimeout };
}

/** One http server on the forwarder, not yet listening: the limits of design 6.7, and no listener for 'upgrade' (an Upgrade request is a 400 by `refusalOf`) and one for 'connect' that cuts. */
export function createDoorServer(forwarder, limits = LIMITS) {
  const server = http.createServer(
    {
      maxHeaderSize: limits.maxHeaderSize,
      headersTimeout: limits.headersTimeout,
      requestTimeout: limits.requestTimeout,
      keepAliveTimeout: limits.keepAliveTimeout,
      connectionsCheckingInterval: limits.checkIntervalMs,
    },
    forwarder.onRequest,
  );
  // One more than the limit: the parser drops the headers past the count, so a request that reaches it is one that `refusalOf` can see to be over the limit.
  server.maxHeadersCount = limits.maxHeaders + 1;
  server.timeout = limits.socketIdleMs;
  server.on('connection', forwarder.onConnection);
  server.on('clientError', forwarder.onClientError);
  server.on('timeout', forwarder.onTimeout);
  server.on('checkContinue', forwarder.onCheckContinue);
  server.on('connect', (_req, socket) => socket.destroy());
  return server;
}

// ---- the listening part -----------------------------------------------------------------------------------------------------------------------------------

/** A sortable key of an address entry. */
const keyOf = (entry) => `${entry.family}:${bytesOf(entry.address, entry.family)?.join('.') ?? entry.address}`;

/** The members of a report: the same fields for a held and a failed address. */
const member = (entry, extra = {}) => ({ address: entry.address, family: entry.family, interface: entry.interface, ...extra });

/**
 * The listening part: one http server per address, each on `{ host: address, port: listenPort }` (a specific address, never the wildcard), all on the one forwarder.
 * `chooseAddresses()` returns `{ chosen, overflow }` (`selectAddresses` over the interfaces, in the process; a test hands it a list on 127.0.0.1, which the policy would never
 * give: nothing in the environment or the command line reaches this argument). `report(object)` gets the JSON object of a change. `start()` reads the addresses and binds,
 * `refresh()` does it again (every `REREAD_MS` once started), `stop()` closes everything.
 * A bind that fails is retried at every refresh; an address that goes away keeps its socket; at most `maxAddresses` are held.
 */
export function createDoor({ listenPort, webPort = listenPort, chooseAddresses, report, log = noop, limits = LIMITS, counters = { bump: noop }, maxAddresses = MAX_ADDRESSES, setTimer = setTimeout, clearTimer = clearTimeout, rereadMs = REREAD_MS }) {
  const forwarder = createForwarder({ webPort, limits, counters });
  /** The listening servers by address, those of vanished addresses included. */
  const held = new Map();
  /** The failures by address: `{ entry, code }`. */
  const failed = new Map();
  let timer;
  let running = false;
  let closing = false;
  let refreshing;
  let last;

  /** Closes every held listener and the connections on it; resolves when they are closed. */
  function closeAll() {
    return Promise.all(
      [...held.values()].map(
        ({ server }) =>
          new Promise((resolve) => {
            server.close(resolve);
            server.closeAllConnections();
          }),
      ),
    );
  }

  function bind(entry) {
    return new Promise((resolve) => {
      const server = createDoorServer(forwarder, limits);
      server.once('error', (error) => {
        failed.set(entry.address, { entry, code: typeof error?.code === 'string' ? error.code : 'ERROR' });
        resolve();
      });
      server.listen({ host: entry.address, port: listenPort }, () => {
        server.removeAllListeners('error');
        server.on('error', () => counters.bump('listener errors'));
        held.set(entry.address, { entry, server });
        failed.delete(entry.address);
        // A stop that came while this bind was in flight: it is closed with the rest (`stop`).
        if (closing) server.close();
        resolve();
      });
    });
  }

  function announce() {
    const heldList = [...held.values()].map(({ entry }) => entry).toSorted((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1));
    const failedList = [...failed.values()].toSorted((a, b) => (keyOf(a.entry) < keyOf(b.entry) ? -1 : 1));
    const object = { held: heldList.map((entry) => member(entry)), failed: failedList.map(({ entry, code }) => member(entry, { code })), port: listenPort };
    const text = JSON.stringify(object);
    if (text === last) return;
    last = text;
    report(object);
    const codes = [...new Set(object.failed.map((f) => f.code))].join(', ');
    const why = codes === '' ? '' : ` (${codes})`;
    log(`lan-door: holding ${object.held.length} address(es), ${object.failed.length} failed${why}`);
  }

  async function read() {
    // A read that starts when the door is closing binds nothing and says nothing.
    if (closing) return;
    let choice;
    try {
      choice = chooseAddresses();
    } catch {
      // The system could not list its interfaces (it happens in some sandboxes): what is held stays, nothing is bound, and the next read tries again.
      counters.bump('address read errors');
      announce();
      return;
    }
    const { chosen, overflow } = choice;
    const seen = new Set([...chosen, ...overflow].map((entry) => entry.address));
    for (const address of failed.keys()) if (!seen.has(address)) failed.delete(address);
    const binds = [];
    let places = held.size;
    for (const entry of chosen) {
      if (held.has(entry.address)) continue;
      if (places >= maxAddresses) {
        failed.set(entry.address, { entry, code: 'LIMIT' });
        continue;
      }
      places += 1;
      binds.push(bind(entry));
    }
    for (const entry of overflow) {
      if (!held.has(entry.address)) failed.set(entry.address, { entry, code: 'LIMIT' });
    }
    await Promise.all(binds);
    announce();
  }

  function refresh() {
    refreshing ??= read().finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  }

  const again = () => {
    if (!running) return;
    timer = setTimer(() => {
      refresh().then(again, again);
    }, rereadMs);
  };

  return {
    async start() {
      running = true;
      counters.start?.();
      await refresh();
      again();
    },
    refresh,
    /** The addresses held and failed now, as a report would give them. */
    state: () => JSON.parse(last ?? '{"held":[],"failed":[]}'),
    /** Closes every listener FIRST, before it waits for a read of the interfaces that is in progress (a door that is being ended must forward nothing more), then closes what that read bound. */
    async stop() {
      running = false;
      closing = true;
      clearTimer(timer);
      const closed = closeAll();
      await refreshing;
      await Promise.all([closed, closeAll()]);
      counters.stop?.();
      held.clear();
    },
  };
}

// ---- the process ------------------------------------------------------------------------------------------------------------------------------------------

/** The web's port from the environment: `AIM_DOOR_PORT` as plain digits from 1 to 65535; undefined otherwise. */
export function doorPortOf(env) {
  const text = env[DOOR_PORT_ENV];
  if (typeof text !== 'string' || !isDigits(text) || text.length > 5) return undefined;
  const port = Number(text);
  return port >= 1 && port <= 65_535 ? port : undefined;
}

/**
 * The last-resort net: an exception or a rejection nobody handled is counted and the door carries on (a door that ends on something a stranger sent would leave the
 * address and the port free to take for as long as the supervisor takes to start it again). `target` is `process`, or a stand-in.
 */
export function installSafetyNet(target, counters) {
  target.on('uncaughtException', () => counters.bump('uncaught exceptions'));
  target.on('unhandledRejection', () => counters.bump('unhandled rejections'));
}

/** Calls `onEnd()` once when `input` ends, closes or fails (the supervisor that holds its other end is gone: `AIM_PARENT_WATCH`). The data is thrown away. */
export function watchInputEnd(input, onEnd) {
  let done = false;
  const end = () => {
    if (done) return;
    done = true;
    onEnd();
  };
  input.on('end', end);
  input.on('close', end);
  input.on('error', end);
  input.resume();
}

/** What this file does as a process; `io` holds everything it touches, so a test can stand in for it. Resolves with the door, or undefined when the port is wrong. */
export async function main({ env, input, writeOut, writeErr, exit, on, interfaces = networkInterfaces }) {
  const port = doorPortOf(env);
  if (port === undefined) {
    writeErr(`lan-door: ${DOOR_PORT_ENV} is not a port number\n`);
    exit(2);
    return undefined;
  }
  const counters = createCounters({ log: (line) => writeErr(`${line}\n`) });
  installSafetyNet({ on }, counters);
  const door = createDoor({
    listenPort: port,
    chooseAddresses: () => selectAddresses(interfaces()),
    report: (object) => writeOut(`${JSON.stringify(object)}\n`),
    log: (line) => writeErr(`${line}\n`),
    counters,
  });
  const end = () => {
    door.stop().then(
      () => exit(0),
      () => exit(0),
    );
  };
  on('SIGTERM', end);
  on('SIGINT', end);
  if (env.AIM_PARENT_WATCH === '1' && input !== undefined) watchInputEnd(input(), end);
  await door.start();
  return door;
}

if (import.meta.main) {
  // The report must never be able to end the process: a closed output (the supervisor is gone) is the watch's business.
  process.stdout.on('error', noop);
  process.stderr.on('error', noop);
  await main({
    env: process.env,
    input: () => process.stdin,
    writeOut: (text) => process.stdout.write(text),
    writeErr: (text) => process.stderr.write(text),
    exit: (code) => process.exit(code),
    on: (name, fn) => process.on(name, fn),
  });
}
