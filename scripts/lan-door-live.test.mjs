// The door, running (Task 228a, design 6.7): the real listening part of scripts/lan-door.mjs stood on 127.0.0.1 (the address argument; the policy would never give loopback)
// in front of a real small web (scripts/test-door.mjs). What a person would meet: the answer and its headers, an event stream that stays open and unbuffered, a 16 MiB
// upload that arrives byte for byte, the limits, a web that does not answer, and the address manager (what is reported, an address that goes and returns, a bind that
// fails and later works, the cap of 16). Also `main` with fakes, and the pins that tie the door's names to the supervisor's and the web's. Nothing leaves loopback.
// Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import process from 'node:process';
import { PassThrough } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { DOOR_PORT_ENV, MAX_ADDRESSES, REREAD_MS, main } from './lan-door.mjs';
import { childEnv } from './start.mjs';
import { barrier, freePort, head, raw, startDoor, startWeb, until } from './test-door.mjs';

let web;
let door;
before(async () => {
  web = await startWeb();
  door = await startDoor(web);
});
after(async () => {
  await door.stop();
  await web.close();
});

/** A request through `port` with Node's own client, resolving with `{ status, headers, body }`. */
function request(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, rawHeaders: res.rawHeaders, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe('the answer', () => {
  it('passes the web\'s answer back: its status and body, every set-cookie, the length; the hop-by-hop headers are the door\'s own', async () => {
    const res = await request(door.port, { path: '/cookies' });
    assert.equal(res.status, 200);
    assert.equal(res.body.toString(), 'ok');
    assert.deepEqual(res.headers['set-cookie'], ['a=1; Path=/; HttpOnly', 'b=2; Path=/']);
    assert.equal(res.headers['content-length'], '2');
    assert.equal(res.headers['x-kept'], 'kept');
    assert.equal(res.headers['x-secret-hop'], undefined, 'a header the web\'s Connection names is not passed on');
    assert.equal(res.headers['proxy-authenticate'], undefined);
  });

  it('answers a path itself never: an unknown path is the web\'s answer, and the door has no route of its own', async () => {
    for (const path of ['/.well-known/aim-door', '/api/desktop/proof?nonce=' + 'a'.repeat(64), '/door', '/__door__/status']) {
      web.reset();
      const res = await request(door.port, { path });
      assert.equal(res.status, 200, path);
      assert.equal(web.seen.at(-1).url, path, 'it reached the web');
    }
  });

  it('carries a 3 MiB answer whole', async () => {
    const res = await request(door.port, { path: '/big' });
    assert.equal(res.body.length, 3 * 1024 * 1024);
    assert.ok(res.body.every((byte) => byte === 1));
  });

  it('keeps the connection of a client that asks for it: two requests on one connection, each with its own upstream connection', async () => {
    web.reset();
    const bytes = head('GET /one HTTP/1.1', 'Host: a') + head('GET /two HTTP/1.1', 'Host: a');
    const result = await raw(door.port, bytes, { responses: 2 });
    assert.equal(result.final.length, 2);
    assert.equal(web.connections(), 2, 'one connection to the web for each request');
  });

  it('opens one connection to the web for each request and closes it after the answer: nothing is kept for the next request', async () => {
    web.reset();
    for (let n = 0; n < 5; n += 1) await request(door.port, { path: '/x' }); // NOSONAR S9382: one after the other, on purpose
    assert.equal(web.connections(), 5);
    await until(() => web.openSockets() === 0, 'every connection to the web to be closed');
  });

  it('makes a body-less POST say content-length 0, and a GET say nothing about a body', async () => {
    web.reset();
    await request(door.port, { method: 'POST', path: '/x', headers: { 'content-length': '0' } });
    await request(door.port, { method: 'GET', path: '/y' });
    assert.deepEqual(web.values(web.seen[0], 'content-length'), ['0']);
    assert.deepEqual(web.values(web.seen[1], 'content-length'), []);
    assert.deepEqual(web.values(web.seen[1], 'transfer-encoding'), []);
  });
});

describe('the event stream', () => {
  it('stays open and arrives event by event, and ends when the web ends it', async () => {
    web.reset();
    const events = [];
    let ended = false;
    const req = http.get({ host: '127.0.0.1', port: door.port, path: '/sse', agent: false });
    req.on('response', (res) => {
      res.setEncoding('utf8');
      res.on('data', (text) => events.push(text));
      res.on('end', () => {
        ended = true;
      });
    });
    req.on('error', () => undefined);
    const record = await until(() => web.seen.find((r) => r.url === '/sse' && r.writeEvent), 'the stream on the web');
    await until(() => events.join('').includes('data: hello'), 'the first event');
    assert.equal(ended, false, 'the stream is open');
    record.writeEvent('second');
    await until(() => events.join('').includes('data: second'), 'the second event, with the stream still open');
    assert.equal(ended, false);
    record.res.end();
    await until(() => ended, 'the stream to end with the web');
  });

  it('is cut on the web when the client goes', async () => {
    web.reset();
    const socket = net.connect({ port: door.port, host: '127.0.0.1' });
    socket.on('error', () => undefined);
    socket.write(head('GET /sse HTTP/1.1', 'Host: a'));
    const record = await until(() => web.seen.find((r) => r.url === '/sse' && r.writeEvent), 'the stream');
    socket.destroy();
    await until(() => record.closed, 'the web to see the end');
    assert.equal(record.closed, true);
  });
});

describe('an upload', () => {
  const data = randomBytes(16 * 1024 * 1024);
  const sha256 = createHash('sha256').update(data).digest('hex');

  it('a 16 MiB chunk with a Content-Length arrives byte for byte', { timeout: 60_000 }, async () => {
    const res = await request(door.port, { method: 'PUT', path: '/upload', headers: { 'content-length': String(data.length) }, body: data });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body.toString()), { length: data.length, sha256 });
  });

  it('and the same chunk sent chunked arrives byte for byte too', { timeout: 60_000 }, async () => {
    const res = await request(door.port, { method: 'PUT', path: '/upload', body: data });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body.toString()), { length: data.length, sha256 });
    assert.deepEqual(web.values(web.seen.at(-1), 'transfer-encoding'), ['chunked']);
  });

  it('an answer that comes before the body is whole reaches the client, and the upload is not taken for a second request', async () => {
    web.reset();
    const res = await request(door.port, { method: 'PUT', path: '/early', headers: { 'content-length': '3000000', connection: 'keep-alive' }, body: Buffer.alloc(3_000_000, 1) });
    assert.equal(res.status, 401);
    await barrier(door.port);
    assert.equal(web.seen.filter((r) => r.url !== '/barrier').length, 1);
  });
});

describe('the limits', () => {
  it('a web that does not answer is a 502 and the door runs on; when it comes back the next request is answered', async () => {
    const port = await freePort();
    const idle = { port, seen: [] };
    const d = await startDoor(idle);
    try {
      const first = await request(d.port, { path: '/' });
      assert.equal(first.status, 502);
      assert.equal(first.body.toString(), 'Bad gateway\n');
      const server = http.createServer((_req, res) => res.end('back'));
      await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
      try {
        const second = await request(d.port, { path: '/' });
        assert.deepEqual([second.status, second.body.toString()], [200, 'back']);
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    } finally {
      await d.stop();
    }
  });

  it('a web that drops the connection is a 502', async () => {
    const res = await request(door.port, { path: '/die' });
    assert.equal(res.status, 502);
  });

  it('a web that gives no first byte in time is a 504', async () => {
    const quick = await startDoor(web, { limits: { firstByteMs: 200 } });
    try {
      const res = await request(quick.port, { path: '/hold' });
      assert.equal(res.status, 504);
    } finally {
      await quick.stop();
    }
  });

  it('more requests in flight than the peer may have are a 503 with Retry-After 5; the others finish', async () => {
    web.reset();
    const quick = await startDoor(web, { limits: { perPeerInFlight: 2, maxInFlight: 5 } });
    const held = [0, 1].map(() => {
      const socket = net.connect({ port: quick.port, host: '127.0.0.1' });
      socket.on('error', () => undefined);
      socket.write(head('GET /hold HTTP/1.1', 'Host: a'));
      return socket;
    });
    try {
      await until(() => web.seen.filter((r) => r.url === '/hold').length === 2, 'two held requests');
      const third = await request(quick.port, { path: '/' });
      assert.equal(third.status, 503);
      assert.equal(third.headers['retry-after'], '5');
      held[0].destroy();
      await until(() => web.seen.find((r) => r.url === '/hold').closed, 'the first held request to go');
      let again;
      for (let i = 0; i < 40 && again?.status !== 200; i += 1) {
        again = await request(quick.port, { path: '/' }); // NOSONAR S9382: each attempt follows the last
        if (again.status !== 200) await sleep(25); // NOSONAR S9382: a bounded retry
      }
      assert.equal(again.status, 200, 'room again once one is gone');
    } finally {
      for (const socket of held) socket.destroy();
      await quick.stop();
    }
  });

  it('more requests in flight in all than the door may have are a 503, whoever sends them', async () => {
    web.reset();
    const quick = await startDoor(web, { limits: { perPeerInFlight: 10, maxInFlight: 2 } });
    const held = [0, 1].map(() => {
      const socket = net.connect({ port: quick.port, host: '127.0.0.1' });
      socket.on('error', () => undefined);
      socket.write(head('GET /hold HTTP/1.1', 'Host: a'));
      return socket;
    });
    try {
      await until(() => web.seen.filter((r) => r.url === '/hold').length === 2, 'two held requests');
      assert.equal((await request(quick.port, { path: '/' })).status, 503);
    } finally {
      for (const socket of held) socket.destroy();
      await quick.stop();
    }
  });

  it('connections over the total are cut at accept', async () => {
    const quick = await startDoor(web, { limits: { maxConnections: 3, perPeerConnections: 10 } });
    const sockets = Array.from({ length: 6 }, () => {
      const socket = net.connect({ port: quick.port, host: '127.0.0.1' });
      socket.on('error', () => undefined);
      return socket;
    });
    try {
      await until(() => sockets.filter((s) => s.destroyed).length >= 3, 'three to be cut');
      await sleep(50);
      assert.equal(sockets.filter((s) => !s.destroyed).length, 3);
    } finally {
      for (const socket of sockets) socket.destroy();
      await quick.stop();
    }
  });
});

/** A door whose address list a test changes, with its timers in a list a test runs by hand. */
async function managed(initial, options = {}) {
  const state = { list: initial, fail: options.failFirst === true };
  const timers = [];
  const handle = await startDoor(web, {
    addresses: () => {
      if (state.fail) throw new Error('uv_interface_addresses returned an error');
      return { chosen: state.list, overflow: state.overflow ?? [] };
    },
    setTimer: (fn, ms) => {
      const timer = { fn, ms, live: true };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      if (timer) timer.live = false;
    },
    ...options,
  });
  return { ...handle, state, timers };
}
const lo = (address, name = 'lo') => ({ address, family: 4, interface: name });

describe('the address manager', () => {
  it('reports once at the start, even with no address, and says the port', async () => {
    const m = await managed([]);
    try {
      assert.deepEqual(m.reports, [{ held: [], failed: [], port: m.port }]);
      assert.equal(m.timers[0].ms, REREAD_MS, 'it reads the interfaces again every 5 seconds');
      assert.equal(REREAD_MS, 5000);
    } finally {
      await m.stop();
    }
  });

  it('holds each address on its own, answers on it, and reports it with its family and interface; a second read changes nothing and says nothing', async () => {
    const m = await managed([lo('127.0.0.1', 'Loopback')]);
    try {
      assert.deepEqual(m.reports, [{ held: [{ address: '127.0.0.1', family: 4, interface: 'Loopback' }], failed: [], port: m.port }]);
      assert.equal((await request(m.port, { path: '/hi' })).status, 200);
      await m.door.refresh();
      assert.equal(m.reports.length, 1);
    } finally {
      await m.stop();
    }
  });

  it('keeps the socket of an address that went away, answers on it, and does not bind it again when it returns', async () => {
    const m = await managed([lo('127.0.0.1')]);
    try {
      m.state.list = [];
      await m.door.refresh();
      assert.equal(m.reports.length, 1, 'nothing changed: the socket is still held');
      assert.equal((await request(m.port, { path: '/still' })).status, 200, 'it still answers');
      m.state.list = [lo('127.0.0.1')];
      await m.door.refresh();
      assert.equal(m.reports.length, 1, 'and nothing changed when it came back');
      assert.equal((await request(m.port, { path: '/again' })).status, 200);
    } finally {
      await m.stop();
    }
  });

  it('a system that cannot list its interfaces does not stop the door: it reports nothing held, keeps what it holds, and reads again', async () => {
    const m = await managed([], { failFirst: true });
    try {
      assert.deepEqual(m.reports, [{ held: [], failed: [], port: m.port }], 'the first read failed, and the start still reports');
      await m.door.refresh();
      assert.equal(m.reports.length, 1, 'and a second failing read says nothing new');
      m.state.fail = false;
      m.state.list = [lo('127.0.0.1')];
      await m.door.refresh();
      assert.deepEqual(m.reports.at(-1).held.map((h) => h.address), ['127.0.0.1']);
    } finally {
      await m.stop();
    }
  });

  it('binds an address that appears later, and reports it', async () => {
    const m = await managed([lo('127.0.0.1')]);
    try {
      m.state.list = [lo('127.0.0.1'), lo('127.0.0.2')];
      await m.door.refresh();
      assert.deepEqual(m.reports.at(-1).held.map((h) => h.address), ['127.0.0.1', '127.0.0.2']);
      const res = await new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.2', port: m.port, path: '/x', agent: false }, resolve);
        req.on('error', reject);
      });
      assert.equal(res.statusCode, 200);
      res.resume();
    } finally {
      await m.stop();
    }
  });

  it('an address that cannot be bound is reported with the code, tried again at every read, and held once it works', async () => {
    const port = await freePort();
    const blocker = net.createServer();
    await new Promise((resolve) => blocker.listen(port, '127.0.0.1', resolve));
    const m = await managed([lo('127.0.0.1')], { listenPort: port });
    try {
      assert.deepEqual(m.reports, [{ held: [], failed: [{ address: '127.0.0.1', family: 4, interface: 'lo', code: 'EADDRINUSE' }], port }]);
      await m.door.refresh();
      assert.equal(m.reports.length, 1, 'still failing, nothing new to say');
      await new Promise((resolve) => blocker.close(resolve));
      await m.door.refresh();
      assert.deepEqual(m.reports.at(-1), { held: [{ address: '127.0.0.1', family: 4, interface: 'lo' }], failed: [], port });
      assert.equal(m.reports.length, 2);
      assert.equal((await request(port, { path: '/x' })).status, 200);
    } finally {
      blocker.close();
      await m.stop();
    }
  });

  it('an address this machine does not have (a documentation address) fails with EADDRNOTAVAIL and is tried again', async () => {
    const m = await managed([lo('192.0.2.1', 'nowhere')]);
    try {
      assert.deepEqual(m.reports.at(-1).failed, [{ address: '192.0.2.1', family: 4, interface: 'nowhere', code: 'EADDRNOTAVAIL' }]);
      m.state.list = [lo('127.0.0.1')];
      await m.door.refresh();
      assert.deepEqual(m.reports.at(-1), { held: [{ address: '127.0.0.1', family: 4, interface: 'lo' }], failed: [], port: m.port });
    } finally {
      await m.stop();
    }
  });

  it('a failed address that is no longer listed is no longer reported', async () => {
    const m = await managed([lo('192.0.2.1')]);
    try {
      assert.equal(m.reports.at(-1).failed.length, 1);
      m.state.list = [];
      await m.door.refresh();
      assert.deepEqual(m.reports.at(-1), { held: [], failed: [], port: m.port });
    } finally {
      await m.stop();
    }
  });

  it('holds at most the cap and reports the rest as not held with the reason LIMIT, the overflow of the policy too', async () => {
    assert.equal(MAX_ADDRESSES, 16);
    const m = await managed([lo('127.0.0.1'), lo('127.0.0.2'), lo('127.0.0.3')], { maxAddresses: 2 });
    try {
      assert.deepEqual(m.reports.at(-1).held.map((h) => h.address), ['127.0.0.1', '127.0.0.2']);
      assert.deepEqual(m.reports.at(-1).failed, [{ address: '127.0.0.3', family: 4, interface: 'lo', code: 'LIMIT' }]);
      m.state.overflow = [lo('127.0.0.4')];
      await m.door.refresh();
      assert.deepEqual(m.reports.at(-1).failed.map((f) => [f.address, f.code]), [['127.0.0.3', 'LIMIT'], ['127.0.0.4', 'LIMIT']]);
    } finally {
      await m.stop();
    }
  });

  it('the cap counts the sockets kept for vanished addresses: no room is made by an address that went away', async () => {
    const m = await managed([lo('127.0.0.1'), lo('127.0.0.2')], { maxAddresses: 2 });
    try {
      m.state.list = [lo('127.0.0.3')];
      await m.door.refresh();
      assert.deepEqual(m.reports.at(-1).held.map((h) => h.address), ['127.0.0.1', '127.0.0.2']);
      assert.deepEqual(m.reports.at(-1).failed.map((f) => f.code), ['LIMIT']);
    } finally {
      await m.stop();
    }
  });

  it('reports in a stable order whatever order the addresses come in', async () => {
    const m = await managed([lo('127.0.0.2'), lo('127.0.0.1')]);
    try {
      assert.deepEqual(m.reports.at(-1).held.map((h) => h.address), ['127.0.0.1', '127.0.0.2']);
    } finally {
      await m.stop();
    }
  });

  it('reads the interfaces again by itself: the timer it arms runs a refresh and arms the next', async () => {
    const m = await managed([]);
    try {
      m.state.list = [lo('127.0.0.1')];
      m.timers[0].fn();
      await until(() => m.reports.length === 2, 'the timed read to report');
      assert.equal(m.timers.length, 2, 'the next read is armed');
    } finally {
      await m.stop();
    }
  });

  it('stop closes every listener and every connection, and the port is free', async () => {
    const m = await managed([lo('127.0.0.1')]);
    const socket = net.connect({ port: m.port, host: '127.0.0.1' });
    socket.on('error', () => undefined);
    await until(() => socket.connecting === false, 'the connection');
    await m.stop();
    await until(() => socket.destroyed, 'the open connection to be cut');
    const probe = net.createServer();
    await new Promise((resolve, reject) => {
      probe.on('error', reject);
      probe.listen(m.port, '127.0.0.1', resolve);
    });
    assert.equal(probe.listening, true, 'the port can be taken again');
    await new Promise((resolve) => probe.close(resolve));
  });

  it('stop closes a listener that was still being bound when it was called: nothing is left listening on any address', async () => {
    const m = await managed([lo('127.0.0.1')]);
    m.state.list = [lo('127.0.0.1'), lo('127.0.0.2')];
    const reading = m.door.refresh();
    await m.stop();
    await reading;
    for (const host of ['127.0.0.1', '127.0.0.2']) {
      const probe = net.createServer();
      await new Promise((resolve, reject) => {
        probe.on('error', reject);
        probe.listen(m.port, host, resolve);
      });
      assert.equal(probe.listening, true, `${host} is free`);
      await new Promise((resolve) => probe.close(resolve));
    }
  });

  it('a read that starts when the door is closing returns before it binds anything, and reports nothing', async () => {
    const m = await managed([]);
    m.state.list = [lo('127.0.0.1')];
    const stopping = m.stop();
    await m.door.refresh();
    await stopping;
    assert.equal(m.reports.length, 1, 'only the report of the start');
    const probe = net.createServer();
    await new Promise((resolve, reject) => {
      probe.on('error', reject);
      probe.listen(m.port, '127.0.0.1', resolve);
    });
    assert.equal(probe.listening, true, 'nothing was bound after the stop');
    await new Promise((resolve) => probe.close(resolve));
  });

  it('logs the addresses when they change, as counts, and the log holds no header', async () => {
    const m = await managed([lo('127.0.0.1')]);
    try {
      await request(m.port, { path: '/x', headers: { cookie: 'secret=1', authorization: 'Bearer abc' } });
      assert.ok(m.logs.some((line) => line.includes('holding 1 address(es), 0 failed')));
      assert.equal(m.logs.some((line) => line.includes('secret') || line.includes('Bearer')), false);
    } finally {
      await m.stop();
    }
  });
});

describe('main: the process around the door', () => {
  /** `main` on fakes. The interfaces hold loopback, link-local and public addresses only: the real policy chooses none of them, so nothing is bound. */
  async function run({ env, interfaces } = {}) {
    const out = [];
    const err = [];
    const exits = [];
    const handlers = new Map();
    const stdin = new PassThrough();
    let inputAsked = 0;
    const port = await freePort();
    const started = await main({
      env: { [DOOR_PORT_ENV]: String(port), ...env },
      input: () => {
        inputAsked += 1;
        return stdin;
      },
      writeOut: (text) => out.push(text),
      writeErr: (text) => err.push(text),
      exit: (code) => exits.push(code),
      on: (name, fn) => handlers.set(name, fn),
      interfaces: interfaces ?? (() => ({ lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }], eth: [{ address: '169.254.9.9', family: 'IPv4', internal: false }, { address: '8.8.8.8', family: 'IPv4', internal: false }, { address: 'fe80::1', family: 'IPv6', internal: false }] })),
    });
    return { out, err, exits, handlers, stdin, port, started, inputAsked: () => inputAsked };
  }

  it('writes its first report to the standard output and nothing else there, and the log to the standard error', async () => {
    const r = await run();
    try {
      assert.deepEqual(r.out.map((line) => JSON.parse(line)), [{ held: [], failed: [], port: r.port }]);
      assert.ok(r.out[0].endsWith('\n') && r.out[0].indexOf('\n') === r.out[0].length - 1, 'one line');
      assert.ok(r.err.every((line) => line.startsWith('lan-door: ')));
    } finally {
      await r.started.stop();
    }
  });

  it('a bad or missing port writes to the standard error, exits 2 and starts nothing', async () => {
    for (const value of [undefined, '', '0', '70000', 'x']) {
      const out = [];
      const err = [];
      const exits = [];
      const result = await main({ env: { [DOOR_PORT_ENV]: value }, writeOut: (t) => out.push(t), writeErr: (t) => err.push(t), exit: (c) => exits.push(c), on: () => undefined });
      assert.equal(result, undefined);
      assert.deepEqual(exits, [2]);
      assert.deepEqual(out, []);
      assert.equal(err.length, 1);
    }
  });

  it('SIGTERM and SIGINT stop it and exit 0', async () => {
    for (const name of ['SIGTERM', 'SIGINT']) {
      const r = await run();
      r.handlers.get(name)();
      await until(() => r.exits.length === 1, 'the exit');
      assert.deepEqual(r.exits, [0]);
    }
  });

  it('with AIM_PARENT_WATCH=1 it ends when its standard input does (the supervisor is gone); without it never touches the input', async () => {
    const watched = await run({ env: { AIM_PARENT_WATCH: '1' } });
    assert.equal(watched.inputAsked(), 1);
    watched.stdin.end();
    await until(() => watched.exits.length === 1, 'the exit');
    assert.deepEqual(watched.exits, [0]);
    const free = await run();
    try {
      assert.equal(free.inputAsked(), 0);
    } finally {
      await free.started.stop();
    }
    const wrong = await run({ env: { AIM_PARENT_WATCH: '0' } });
    try {
      assert.equal(wrong.inputAsked(), 0);
    } finally {
      await wrong.started.stop();
    }
  });
});

describe('the door as a process of its own', () => {
  it('ends itself when its standard input ends, on every platform, with the environment the supervisor gives it', { timeout: 30_000 }, async () => {
    const port = await freePort();
    // `watch: false` is what the supervisor has on Windows for the worker and the web; the door gets the watch whatever it is.
    const env = childEnv({ role: 'door', env: process.env, watch: false, doorPort: port });
    const child = spawn(process.execPath, [join(import.meta.dirname, 'test-door-main.mjs')], { env, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      out += chunk;
    });
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    try {
      await until(() => out.includes('\n'), 'the first report');
      assert.deepEqual(JSON.parse(out), { held: [], failed: [], port });
      assert.equal(child.exitCode, null, 'it runs while its input is open');
      child.stdin.end();
      assert.deepEqual(await exited, { code: 0, signal: null });
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('without the watch variable it does not end when its input does', { timeout: 30_000 }, async () => {
    const port = await freePort();
    const env = { ...childEnv({ role: 'door', env: process.env, doorPort: port }), AIM_PARENT_WATCH: '0' };
    const child = spawn(process.execPath, [join(import.meta.dirname, 'test-door-main.mjs')], { env, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      out += chunk;
    });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    try {
      await until(() => out.includes('\n'), 'the first report');
      child.stdin.end();
      await sleep(300); // NOSONAR S9382: a negative case: nothing ends it, and the bound is only how long this waits to see
      assert.equal(child.exitCode, null);
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
  });
});

describe('what ties the door to the rest (the text of the files)', () => {
  const root = join(import.meta.dirname, '..');
  const text = (...parts) => readFileSync(join(root, ...parts), 'utf8');
  const door = text('scripts', 'lan-door.mjs');

  it('imports nothing but Node\'s own modules', () => {
    const imports = [...door.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    assert.ok(imports.length > 0);
    for (const specifier of imports) assert.match(specifier, /^node:/, specifier);
    assert.doesNotMatch(door, /\bimport\(|\brequire\(/);
  });

  it('reads nothing of the command line, holds no secret and names no file', () => {
    assert.doesNotMatch(door, /process\.argv|argv\b/);
    assert.doesNotMatch(door, /AIM_DESKTOP_SECRET|worker\.token|readFile|createReadStream|existsSync/);
    assert.deepEqual([...door.matchAll(/process\.env/g)].length, 1, 'the environment is read in one place: the entry point');
    assert.ok(door.includes('env: process.env'));
  });

  it('uses the policy for the process and nothing else for its addresses', () => {
    assert.ok(door.includes('chooseAddresses: () => selectAddresses(interfaces())'));
    assert.equal([...door.matchAll(/(?<!function )createDoor\(/g)].length, 1, 'createDoor is called in one place in the file: main');
    assert.doesNotMatch(door, /(?<![\d.])0\.0\.0\.0(?!\d)|localhost|host: '::'/, 'no wildcard and no loopback name to listen on');
    assert.ok(door.includes('server.listen({ host: entry.address, port: listenPort }'), 'every listener is one specific address');
  });

  it('the door\'s names are the web\'s and the supervisor\'s', () => {
    const web = text('apps', 'web', 'src', 'server', 'desktop.ts');
    assert.ok(web.includes("export const DESKTOP_HEADER = 'x-aim-desktop';"));
    assert.ok(web.includes("export const DOOR_HEADER = 'x-aim-door';"));
    assert.ok(door.includes("export const DESKTOP_HEADER = 'x-aim-desktop';"));
    assert.ok(door.includes("export const DOOR_HEADER = 'x-aim-door';"));
    assert.ok(text('scripts', 'start.mjs').includes("export const DOOR_PORT_ENV = 'AIM_DOOR_PORT';"));
    assert.ok(door.includes("export const DOOR_PORT_ENV = 'AIM_DOOR_PORT';"));
  });
});

describe('the policy the process uses', () => {
  it('chooses none of the addresses of a list of loopback, link-local and public ones, whatever the family', async () => {
    const { selectAddresses } = await import('./lan-door.mjs');
    const list = {
      lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }, { address: '::1', family: 'IPv6', internal: true }],
      eth: [{ address: '169.254.1.1', family: 'IPv4', internal: false }, { address: '8.8.8.8', family: 'IPv4', internal: false }, { address: '2001:db8::1', family: 'IPv6', internal: false }, { address: 'fe80::1', family: 'IPv6', internal: false }, { address: '0.0.0.0', family: 'IPv4', internal: false }, { address: '::', family: 'IPv6', internal: false }],
    };
    assert.deepEqual(selectAddresses(list), { chosen: [], overflow: [] });
  });
});
