// Test helpers for scripts/lan-door-live.test.mjs and scripts/lan-door-hostile.test.mjs (Task 228a, design 6.7): a small real web on 127.0.0.1 that records exactly what
// it receives, a door standing on 127.0.0.1 through the listening part's address argument (the address policy would never give loopback; the argument is not reachable
// from the environment or the command line), and raw clients on node:net. Everything listens on loopback only.
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { clearTimeout, setTimeout } from 'node:timers';
import { LIMITS, createCounters, createDoor } from './lan-door.mjs';

/** A port nothing holds right now. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** Resolves with `check()` once it is truthy, polling every 10 ms up to `ms`; rejects with `what` otherwise. */
export async function until(check, what, ms = 8000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10)); // NOSONAR S9382: a poll with a bound, the proof is the condition
  }
}

/**
 * A web stand-in on 127.0.0.1 (a free port). Every request is recorded in `seen`: `{ method, url, httpVersion, rawHeaders, headers, body (a Buffer, when it has ended),
 * ended, closed (set when the request's connection closed before the answer was complete) }`; `raw` holds the bytes of each connection. Routes by path:
 * `/sse` an open event stream, `/hold` never answers, `/die` drops the connection, `/flood` writes without end, `/cookies` two cookies and hop-by-hop headers,
 * `/redirect` a relative Location, `/upload` answers the length and the SHA-256 of the body, `/early` answers 401 before the body, `/big` 3 MiB; anything else answers `ok`.
 */
export async function startWeb() {
  const seen = [];
  const raw = [];
  const sockets = new Set();
  const open = new Set();
  const server = http.createServer((req, res) => {
    const record = { method: req.method, url: req.url, httpVersion: req.httpVersion, rawHeaders: req.rawHeaders, headers: req.headers, chunks: [], ended: false, closed: false, res };
    seen.push(record);
    req.on('data', (chunk) => record.chunks.push(chunk));
    req.on('end', () => {
      record.ended = true;
      record.body = Buffer.concat(record.chunks);
    });
    res.on('close', () => {
      if (!res.writableFinished) record.closed = true;
      open.delete(record);
    });
    req.on('error', () => {
      record.closed = true;
    });
    open.add(record);
    answer(req, res, record);
  });
  function answer(req, res, record) {
    switch (req.url.split('?')[0]) {
      case '/sse':
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        res.flushHeaders();
        record.writeEvent = (text) => res.write(`data: ${text}\n\n`);
        record.writeEvent('hello');
        return;
      case '/hold':
        return;
      case '/die':
        req.socket.destroy();
        return;
      case '/flood': {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        const chunk = Buffer.alloc(256 * 1024, 7);
        const pump = () => {
          while (!res.destroyed && res.write(chunk)) record.flooded = (record.flooded ?? 0) + chunk.length;
          if (!res.destroyed) res.once('drain', pump);
        };
        pump();
        return;
      }
      case '/cookies':
        res.writeHead(200, [
          'Set-Cookie', 'a=1; Path=/; HttpOnly',
          'Set-Cookie', 'b=2; Path=/',
          'Content-Type', 'text/plain',
          'Content-Length', '2',
          'Connection', 'keep-alive, X-Secret-Hop',
          'Keep-Alive', 'timeout=5',
          'X-Secret-Hop', 'yes',
          'Proxy-Authenticate', 'Basic',
          'X-Kept', 'kept',
        ]);
        res.end('ok');
        return;
      case '/redirect':
        res.writeHead(307, { location: '/login', 'content-length': '0' });
        res.end();
        return;
      case '/early':
        res.writeHead(401, { 'content-length': '2' });
        res.end('no');
        return;
      case '/big':
        res.writeHead(200, { 'content-length': String(3 * 1024 * 1024) });
        res.end(Buffer.alloc(3 * 1024 * 1024, 1));
        return;
      case '/upload': {
        const hash = createHash('sha256');
        let length = 0;
        req.on('data', (chunk) => {
          hash.update(chunk);
          length += chunk.length;
        });
        req.on('end', () => {
          const text = JSON.stringify({ length, sha256: hash.digest('hex') });
          res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
          res.end(text);
        });
        return;
      }
      default:
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '2' });
          res.end('ok');
        });
        req.resume();
    }
  }
  server.on('connection', (socket) => {
    const bytes = [];
    raw.push(bytes);
    sockets.add(socket);
    socket.on('data', (chunk) => bytes.push(chunk));
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    seen,
    /** The bytes the web received on each connection. */
    rawBytes: () => raw.map((chunks) => Buffer.concat(chunks)),
    connections: () => raw.length,
    /** Forgets what was recorded so far. */
    reset() {
      seen.length = 0;
      raw.length = 0;
    },
    openSockets: () => sockets.size,
    /** The names of the headers of a recorded request, lower-cased. */
    names: (record) => record.rawHeaders.filter((_, i) => i % 2 === 0).map((name) => name.toLowerCase()),
    /** Every value sent under `name` (any case), in order. */
    values: (record, name) => record.rawHeaders.flatMap((item, i) => (i % 2 === 0 && item.toLowerCase() === name ? [record.rawHeaders[i + 1]] : [])),
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** The addresses the door of a test is given: loopback, which no policy would ever allow. */
export const loopbackEntries = (...addresses) => ({ chosen: addresses.map((address) => ({ address, family: 4, interface: 'lo' })), overflow: [] });

/**
 * A door on 127.0.0.1 in front of `web` (a `startWeb()`); `options` may hold `limits` (a test's smaller ones, over the real ones), `addresses` (a function giving the
 * `{ chosen, overflow }` of a refresh, else loopback), `listenPort` and the timer seams. `reports` holds every report the door made, `logs` its log lines.
 */
export async function startDoor(web, options = {}) {
  const { limits, addresses, listenPort = await freePort(), ...rest } = options;
  const reports = [];
  const logs = [];
  const counters = createCounters({ log: (line) => logs.push(line), setTimer: () => undefined, clearTimer: () => undefined });
  const door = createDoor({
    listenPort,
    webPort: web.port,
    chooseAddresses: addresses ?? (() => loopbackEntries('127.0.0.1')),
    report: (object) => reports.push(object),
    log: (line) => logs.push(line),
    counters,
    limits: { ...LIMITS, ...limits },
    ...rest,
  });
  await door.start();
  return { door, port: listenPort, reports, logs, counters, stop: () => door.stop() };
}

/** The status and the headers (lower-case names, a list of values each) of a response head. */
function parseHead(block) {
  const lines = block.split('\r\n');
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(lines[0])?.[1]);
  const headers = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon > 0) (headers[line.slice(0, colon).toLowerCase()] ??= []).push(line.slice(colon + 1).trim());
  }
  return { status, headers };
}

/** The body at the start of `after` and the text after it, or undefined while it has not all come. */
function takeBody(after, { status, headers }, noBody) {
  if (status === 100) return { body: '', rest: after };
  if (headers['transfer-encoding']?.[0] === 'chunked') {
    const done = after.indexOf('0\r\n\r\n');
    return done < 0 ? undefined : { body: after.slice(0, done), rest: after.slice(done + 5) };
  }
  const length = noBody ? 0 : Number(headers['content-length']?.[0] ?? 0);
  return after.length < length ? undefined : { body: after.slice(0, length), rest: after.slice(length) };
}

/** The responses that have come whole in `text`; a HEAD answer (`noBody`) has a length and no body. */
function parseResponses(text, noBody = false) {
  const out = [];
  let rest = text;
  for (;;) {
    const end = rest.indexOf('\r\n\r\n');
    if (end < 0) break;
    const head = parseHead(rest.slice(0, end));
    const taken = takeBody(rest.slice(end + 4), head, noBody);
    if (taken === undefined) break;
    out.push({ ...head, body: taken.body });
    rest = taken.rest;
  }
  return out;
}

/**
 * Sends `bytes` (a string in latin1, or a Buffer) to `port` from `from` (a loopback source address) and collects what comes back. Resolves when `responses` final answers
 * (not 100s) have arrived or the connection has closed, whichever is first, with `{ text, responses, closed }`; rejects after `ms`. `after(socket)` runs once the bytes are
 * written (to send a body late, or to stay silent).
 */
export function raw(port, bytes, { responses = 1, from, ms = 8000, after, noBody = false } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ port, host: '127.0.0.1', ...(from === undefined ? {} : { localAddress: from }) });
    let text = '';
    let closed = false;
    const finish = () => {
      clearTimeout(timer);
      const parsed = parseResponses(text, noBody);
      resolve({ text, responses: parsed, final: parsed.filter((r) => r.status !== 100), closed, socket });
    };
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`no answer in ${ms} ms; got ${JSON.stringify(text)}`));
    }, ms);
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => {
      text += chunk.toString('latin1');
      if (parseResponses(text, noBody).filter((r) => r.status !== 100).length >= responses) {
        socket.destroy();
        finish();
      }
    });
    socket.on('close', () => {
      closed = true;
      finish();
    });
    socket.on('connect', () => {
      socket.write(typeof bytes === 'string' ? Buffer.from(bytes, 'latin1') : bytes);
      after?.(socket);
    });
  });
}

/** A request head as text: `request('GET', '/', ['Host: a'])`. */
export const head = (line, ...headers) => `${line}\r\n${headers.join('\r\n')}${headers.length > 0 ? '\r\n' : ''}\r\n`;

/** Sends one plain GET through the door and resolves when it is answered: a barrier, so everything sent before it has reached the web. */
export const barrier = (port) => raw(port, head('GET /barrier HTTP/1.1', 'Host: a', 'Connection: close'));
