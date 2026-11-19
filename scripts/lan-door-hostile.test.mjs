// The door against hostile input (Task 228a, design 6.7): every item of the security reader's list "Hostile inputs for its tests" (1 to 20), as a case against the REAL
// door (scripts/lan-door.mjs, its listening part stood on 127.0.0.1 through the address argument) with a real small web behind it that records exactly what it receives
// (scripts/test-door.mjs). Each case asserts that the request reaches the web with no `x-aim-desktop`, one `x-forwarded-for` equal to the peer and `x-aim-door: 1`, or
// that it is refused and never reaches the web. Raw bytes are sent with node:net. Nothing leaves loopback. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { join } from 'node:path';
import process from 'node:process';
import { after, before, beforeEach, describe, it } from 'node:test';
import { setTimeout } from 'node:timers';
import { setTimeout as sleep } from 'node:timers/promises';
import { barrier, freePort, head, raw, startDoor, startWeb, until } from './test-door.mjs';

const SECRET = 'the-real-window-secret';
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
beforeEach(() => {
  web.reset();
});

const normal = (name) => name.toLowerCase().replaceAll('_', '-');
/** The recorded requests of the web that are not the barrier. */
const reached = () => web.seen.filter((r) => r.url !== '/barrier');

/** What every request that reaches the web must be: no window header in any spelling, one `x-forwarded-for` (the peer), `x-aim-door: 1` once. */
function assertClean(record, peer = '127.0.0.1') {
  const names = web.names(record).map(normal);
  assert.equal(names.filter((n) => n === 'x-aim-desktop').length, 0, `x-aim-desktop reached the web: ${JSON.stringify(record.rawHeaders)}`);
  assert.deepEqual(web.values(record, 'x-forwarded-for'), [peer], JSON.stringify(record.rawHeaders));
  assert.deepEqual(web.values(record, 'x-aim-door'), ['1'], JSON.stringify(record.rawHeaders));
  assert.deepEqual(web.values(record, 'x-forwarded-proto'), ['http']);
  for (const hop of ['forwarded', 'x-real-ip', 'x-forwarded-host', 'x-forwarded-port', 'expect', 'upgrade', 'te', 'trailer', 'proxy-authorization', 'proxy-connection', 'keep-alive']) {
    assert.equal(names.includes(hop), false, `${hop} reached the web`);
  }
  assert.equal(record.rawHeaders.some((v) => v.includes(SECRET)), false, 'the secret was passed on');
}

/** A request that must be refused: the answer has this status (or the connection was cut) and nothing of it reached the web. */
async function assertRefused(bytes, statuses, options) {
  const result = await raw(door.port, bytes, options);
  await barrier(door.port);
  assert.deepEqual(reached(), [], `reached the web: ${JSON.stringify(reached().map((r) => [r.method, r.url, r.rawHeaders]))}`);
  if (result.final.length > 0) assert.ok(statuses.includes(result.final[0].status), `${result.final[0].status} for ${JSON.stringify(bytes)}`);
  else assert.equal(result.closed, true, 'no answer and the connection stays open');
  return result;
}

describe('hostile input 1 to 5: what names a request as the window or as another address', () => {
  it('1: three spellings of x-aim-desktop, one of them with the real secret, reach the web as none', async () => {
    const result = await raw(door.port, head('GET / HTTP/1.1', 'Host: a', 'X-Aim-Desktop: s', 'x-aim-desktop: s', `X-AIM-DESKTOP: ${SECRET}`));
    assert.equal(result.final[0].status, 200);
    assert.equal(reached().length, 1);
    assertClean(reached()[0]);
  });

  it('2: x_aim_desktop, a space before the colon, obs-fold, a bare CR and a NUL are refused, or arrive with no window header', async () => {
    const heads = [
      head('GET / HTTP/1.1', 'Host: a', 'x_aim_desktop: s'),
      head('GET / HTTP/1.1', 'Host: a', 'x-aim-desktop : s'),
      head('GET / HTTP/1.1', 'Host: a', 'X-Foo: a', ' x-aim-desktop: s'),
      head('GET / HTTP/1.1', 'Host: a', 'X-Foo: a\rx-aim-desktop: s'),
      head('GET / HTTP/1.1', 'Host: a', 'X-Foo: a\0b'),
    ];
    for (const bytes of heads) {
      web.seen.length = 0;
      const result = await raw(door.port, bytes);
      await barrier(door.port);
      for (const record of reached()) assertClean(record);
      if (reached().length === 0) assert.ok(result.final.length === 0 || result.final[0].status === 400, JSON.stringify(bytes));
    }
  });

  it('3: a Connection that names X-Forwarded-For and X-AIM-Door removes them, and the client\'s own values never arrive', async () => {
    const result = await raw(door.port, head('GET / HTTP/1.1', 'Host: a', 'Connection: close, X-Forwarded-For, X-AIM-Door', 'X-Forwarded-For: 6.6.6.6', 'X-AIM-Door: 0'));
    assert.equal(result.final[0].status, 200);
    assertClean(reached()[0]);
    assert.equal(
      reached()[0].rawHeaders.some((v) => v === '6.6.6.6' || v === '0'),
      false,
    );
  });

  it('3c: a Connection that names Host does not remove it: the web receives the client\'s own single Host, never one the door\'s Node invents', async () => {
    const result = await raw(door.port, head('GET / HTTP/1.1', 'Host: aim.local:8000', 'Connection: host, X-Private-Hop', 'X-Private-Hop: yes'));
    assert.equal(result.final[0].status, 200);
    assert.deepEqual(web.values(reached()[0], 'host'), ['aim.local:8000']);
    assert.equal(web.names(reached()[0]).includes('x-private-hop'), false, 'the other name is still removed');
    for (const spelling of ['HOST', 'Host', ' host ']) {
      web.reset();
      await raw(door.port, head('GET / HTTP/1.1', 'Host: b.example', `Connection: ${spelling}`));
      assert.deepEqual(web.values(reached()[0], 'host'), ['b.example'], spelling);
    }
  });

  it('3b: a header the Connection names is removed whatever it is: it never arrives', async () => {
    await raw(door.port, head('GET / HTTP/1.1', 'Host: a', 'Connection: keep-alive, X-Private-Hop', 'X-Private-Hop: yes', 'X-Other: stays'));
    assert.equal(web.names(reached()[0]).includes('x-private-hop'), false);
    assert.deepEqual(web.values(reached()[0], 'x-other'), ['stays']);
  });

  it('4: X-Forwarded-For twice, Forwarded, X-Real-IP, X-Forwarded-Proto, -Host and -Port are all replaced or removed', async () => {
    const result = await raw(
      door.port,
      head('GET / HTTP/1.1', 'Host: a', 'X-Forwarded-For: 1.2.3.4', 'x-forwarded-for: 5.6.7.8', 'Forwarded: for=1.2.3.4', 'X-Real-IP: 1.2.3.4', 'X-Forwarded-Proto: https', 'X-Forwarded-Host: evil', 'X-Forwarded-Port: 443', 'Proxy-Authorization: Basic eA==', 'Keep-Alive: 5', 'TE: trailers'),
    );
    assert.equal(result.final[0].status, 200);
    assertClean(reached()[0]);
  });

  // The peer is a second loopback address, which Linux and Windows (the machines this runs on) both have: the case cannot be passed by a door that writes 127.0.0.1.
  it('5: a request with no X-Forwarded-For at all reaches the web with the peer in it, never nothing and never 127.0.0.1 for another peer', async () => {
    const result = await raw(door.port, head('GET / HTTP/1.1', 'Host: a'), { from: '127.0.0.2' });
    assert.equal(result.final[0].status, 200);
    assert.equal(reached().length, 1);
    assertClean(reached()[0], '127.0.0.2');
  });

  it('5c: a client that sends its own X-Forwarded-For from another address is the address it connected from, not what it says', async () => {
    const result = await raw(door.port, head('GET / HTTP/1.1', 'Host: a', 'X-Forwarded-For: 127.0.0.1'), { from: '127.0.0.2' });
    assert.equal(result.final[0].status, 200);
    assertClean(reached()[0], '127.0.0.2');
  });

  it('5b: and with the peer 127.0.0.1 it is 127.0.0.1, set by the door', async () => {
    await raw(door.port, head('GET / HTTP/1.1', 'Host: a'));
    assertClean(reached()[0]);
  });
});

describe('hostile input 6 and 7: framing', () => {
  const post = (...lines) => head('POST / HTTP/1.1', 'Host: a', ...lines) + 'abcd';

  it('6: Content-Length with Transfer-Encoding, two different lengths, "4, 4" and "+4" are refused', async () => {
    for (const lines of [['Content-Length: 4', 'Transfer-Encoding: chunked'], ['Content-Length: 4', 'Content-Length: 5'], ['Content-Length: 4', 'Content-Length: 4'], ['Content-Length: 4, 4'], ['Content-Length: +4'], ['Content-Length: 0x4'], ['Content-Length: -4'], ['Content-Length: 4 4']]) {
      web.seen.length = 0;
      await assertRefused(post(...lines), [400]);
    }
  });

  it('7: gzip, chunked; chunked, identity; two Transfer-Encoding lines; xchunked; a space before the colon are refused', async () => {
    const body = '4\r\nabcd\r\n0\r\n\r\n';
    for (const lines of [['Transfer-Encoding: gzip, chunked'], ['Transfer-Encoding: chunked, identity'], ['Transfer-Encoding: chunked', 'Transfer-Encoding: chunked'], ['Transfer-Encoding: xchunked'], ['Transfer-Encoding : chunked'], ['Transfer-Encoding: identity']]) {
      web.seen.length = 0;
      await assertRefused(head('POST / HTTP/1.1', 'Host: a', ...lines) + body, [400]);
    }
  });

  it('a chunked body on HTTP/1.0 is refused: that version has no chunking', async () => {
    await assertRefused(head('POST / HTTP/1.0', 'Host: a', 'Transfer-Encoding: chunked') + '4\r\nabcd\r\n0\r\n\r\n', [400]);
  });
});

describe('hostile input 8: the smuggle', () => {
  const inner = `GET /smuggled HTTP/1.1\r\nHost: a\r\nx-aim-desktop: ${SECRET}\r\nX-Forwarded-For: 6.6.6.6\r\n\r\n`;
  const chunked = `${inner.length.toString(16)}\r\n${inner}\r\n0\r\n\r\n`;
  const withContentLength = inner;

  for (const method of ['GET', 'DELETE', 'OPTIONS', 'HEAD', 'POST', 'PUT']) {
    it(`${method} with a chunked body that holds a whole request reaches the web as ONE request, the body being its body`, async () => {
      const result = await raw(door.port, `${method} /outer HTTP/1.1\r\nHost: a\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n${chunked}`, { noBody: method === 'HEAD' });
      assert.equal(result.final[0].status, 200);
      await barrier(door.port);
      assert.equal(reached().length, 1, `the web saw ${reached().map((r) => r.url).join(', ')}`);
      assert.equal(reached()[0].url, '/outer');
      assert.equal(reached()[0].method, method);
      assert.equal(reached()[0].body.toString('latin1'), inner, 'the inner request is data');
      assertClean(reached()[0]);
      assert.equal(web.rawBytes().filter((b) => b.includes('GET /smuggled')).length, 1, 'the inner text is in one connection, as a body');
    });

    it(`${method} with a Content-Length body that holds a whole request reaches the web as ONE request`, async () => {
      const result = await raw(door.port, `${method} /outer HTTP/1.1\r\nHost: a\r\nConnection: close\r\nContent-Length: ${withContentLength.length}\r\n\r\n${withContentLength}`, { noBody: method === 'HEAD' });
      assert.equal(result.final[0].status, 200);
      await barrier(door.port);
      assert.equal(reached().length, 1);
      assert.equal(reached()[0].body.toString('latin1'), withContentLength);
      assertClean(reached()[0]);
    });
  }

  it('a request with no framing and bytes after it is one request, and the bytes after it are a second request of the CLIENT, checked on their own', async () => {
    const result = await raw(door.port, head('GET /one HTTP/1.1', 'Host: a') + head('GET /two HTTP/1.1', 'Host: a', `X-Aim-Desktop: ${SECRET}`), { responses: 2 });
    assert.equal(result.final.length, 2);
    assert.deepEqual(reached().map((r) => r.url).toSorted(), ['/one', '/two']);
    for (const record of reached()) assertClean(record);
  });
});

describe('hostile input 9 to 13: pipelining, targets, Host, versions, upgrades', () => {
  it('9: a pipelined pair: both are answered and both are stripped', async () => {
    const bytes = head('POST /a HTTP/1.1', 'Host: a', 'Content-Length: 0') + head('GET /b HTTP/1.1', 'Host: a', `x-aim-desktop: ${SECRET}`);
    const result = await raw(door.port, bytes, { responses: 2 });
    assert.equal(result.final.length, 2);
    assert.deepEqual(reached().map((r) => r.url).toSorted(), ['/a', '/b']);
    for (const record of reached()) assertClean(record);
  });

  it('10: an absolute-form target, //host, OPTIONS *, a space in the target and a raw 0xE9 in it are refused', async () => {
    for (const line of ['GET http://evil.example/x HTTP/1.1', 'GET //evil.example/x HTTP/1.1', 'OPTIONS * HTTP/1.1', 'GET /a b HTTP/1.1', 'GET /caf\xe9 HTTP/1.1', 'GET /a\x7fb HTTP/1.1', 'GET x HTTP/1.1']) {
      web.seen.length = 0;
      await assertRefused(head(line, 'Host: a'), [400]);
    }
  });

  it('10b: a method the web has no use for is refused (TRACE, PROPFIND)', async () => {
    for (const method of ['TRACE', 'PROPFIND', 'PURGE']) await assertRefused(head(`${method} / HTTP/1.1`, 'Host: a'), [400]);
  });

  it('11: two Host lines, none on 1.1, none on 1.0, user@evil:1, a/b and a host with a space are refused', async () => {
    for (const bytes of [head('GET / HTTP/1.1', 'Host: a', 'Host: b'), head('GET / HTTP/1.1'), head('GET / HTTP/1.0'), head('GET / HTTP/1.1', 'Host: user@evil:1'), head('GET / HTTP/1.1', 'Host: a/b'), head('GET / HTTP/1.1', 'Host: a b'), head('GET / HTTP/1.1', 'Host: a:70000x'), head('GET / HTTP/1.1', 'Host: ')]) {
      web.seen.length = 0;
      await assertRefused(bytes, [400]);
    }
  });

  it('11b: a name, an IPv4 address, a bracketed IPv6 address, each with or without a port, and HTTP/1.0 with a Host are forwarded, the Host unchanged', async () => {
    for (const host of ['aim.local', 'AIM-PC:8000', '192.168.0.3:8000', '[fd7a:115c:a1e0::1]:8000', '[fd00::1]']) {
      web.seen.length = 0;
      const result = await raw(door.port, head('GET / HTTP/1.1', `Host: ${host}`, 'Connection: close'));
      assert.equal(result.final[0].status, 200, host);
      assert.deepEqual(web.values(reached()[0], 'host'), [host]);
    }
    web.seen.length = 0;
    const old = await raw(door.port, head('GET / HTTP/1.0', 'Host: a'));
    assert.equal(old.final[0].status, 200);
    assert.deepEqual(web.values(reached()[0], 'host'), ['a']);
    assertClean(reached()[0]);
  });

  it('12: HTTP/0.9 and the HTTP/2 preface are refused or cut, and never reach the web', async () => {
    await assertRefused('GET /\r\n\r\n', [400]);
    await assertRefused('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n', [400]);
    await assertRefused(head('GET / HTTP/2.0', 'Host: a'), [400]);
    await assertRefused(head('GET / HTTP/1.2', 'Host: a'), [400]);
  });

  it('13: an Upgrade request and a CONNECT never reach the web', async () => {
    await assertRefused(head('GET / HTTP/1.1', 'Host: a', 'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Key: x', 'Sec-WebSocket-Version: 13'), [400]);
    await assertRefused(head('GET / HTTP/1.1', 'Host: a', 'Connection: keep-alive, upgrade'), [400]);
    await assertRefused(head('GET / HTTP/1.1', 'Host: a', 'Upgrade: h2c'), [400]);
    const result = await raw(door.port, head('CONNECT 127.0.0.1:1 HTTP/1.1', 'Host: 127.0.0.1:1'));
    await barrier(door.port);
    assert.equal(result.closed, true, 'a CONNECT is cut');
    assert.deepEqual(reached(), []);
  });
});

describe('hostile input 14 and 15: Expect and sizes', () => {
  it('14: Expect: 100-continue with a 4-byte body works, and Expect does not reach the web', async () => {
    const result = await raw(door.port, head('POST /expect HTTP/1.1', 'Host: a', 'Expect: 100-continue', 'Content-Length: 4'), {
      after: (socket) => socket.write('abcd'),
    });
    assert.deepEqual(
      result.responses.map((r) => r.status),
      [100, 200],
    );
    assert.equal(reached()[0].body.toString(), 'abcd');
    assertClean(reached()[0]);
  });

  it('14b: a request that is refused from its head is refused BEFORE any 100 Continue: no invitation to send the body', async () => {
    const refused = [
      ['an oversize Content-Length', head('POST /upload HTTP/1.1', 'Host: a', 'Expect: 100-continue', 'Content-Length: 18000000'), 413],
      ['two Host lines', head('POST /x HTTP/1.1', 'Host: a', 'Host: b', 'Expect: 100-continue', 'Content-Length: 4'), 400],
      ['an absolute-form target', head('POST http://evil.example/x HTTP/1.1', 'Host: a', 'Expect: 100-continue', 'Content-Length: 4'), 400],
      ['an unknown framing', head('POST /x HTTP/1.1', 'Host: a', 'Expect: 100-continue', 'Transfer-Encoding: gzip, chunked'), 400],
    ];
    for (const [name, bytes, status] of refused) {
      web.reset();
      const result = await raw(door.port, bytes);
      assert.deepEqual(result.responses.map((r) => r.status), [status], `${name}: the only answer is the refusal, no 100 first`);
      assert.deepEqual(reached(), [], name);
      assert.equal(web.connections(), 0, `${name}: the door did not even connect to the web`);
    }
  });

  it('14c: a request over its limits of requests in flight gets the 503 before any 100 Continue', async () => {
    const full = await startDoor(web, { limits: { perPeerInFlight: 0 } });
    try {
      const result = await raw(full.port, head('POST /x HTTP/1.1', 'Host: a', 'Expect: 100-continue', 'Content-Length: 4'));
      assert.deepEqual(result.responses.map((r) => r.status), [503]);
      assert.deepEqual(result.responses[0].headers['retry-after'], ['5']);
    } finally {
      await full.stop();
    }
  });

  it('14d: a request that is accepted still gets its 100 Continue, and then the web gets its body once, framed by the door', async () => {
    const result = await raw(door.port, head('POST /expect HTTP/1.1', 'Host: a', 'Expect: 100-continue', 'Content-Length: 4'), { after: (socket) => socket.write('abcd') });
    assert.deepEqual(result.responses.map((r) => r.status), [100, 200]);
    assert.equal(reached().length, 1);
    assert.equal(reached()[0].body.toString(), 'abcd');
    assert.deepEqual(web.values(reached()[0], 'content-length'), ['4']);
    assertClean(reached()[0]);
  });

  it('15: a header of 17000 bytes and 101 headers are refused with 431 and never reach the web', async () => {
    await assertRefused(head('GET / HTTP/1.1', 'Host: a', `X-Big: ${'x'.repeat(17_000)}`), [431, 400]);
    const many = Array.from({ length: 101 }, (_, i) => `X-H${i}: v`);
    await assertRefused(head('GET / HTTP/1.1', 'Host: a', ...many), [431]);
  });

  it('15: 100 headers (with the Host that is 100 of them) are forwarded', async () => {
    const some = Array.from({ length: 98 }, (_, i) => `X-H${i}: v`);
    const result = await raw(door.port, head('GET / HTTP/1.1', 'Host: a', ...some, 'Connection: close'));
    assert.equal(result.final[0].status, 200);
    assert.equal(reached().length, 1);
  });

  it('15: Content-Length 18000000 is a 413 BEFORE the door connects to the web', async () => {
    const before = web.connections();
    const result = await raw(door.port, head('POST /upload HTTP/1.1', 'Host: a', 'Content-Length: 18000000'));
    assert.equal(result.final[0].status, 413);
    assert.equal(web.connections(), before, 'no connection to the web was made');
    assert.deepEqual(reached(), []);
  });

  it('15: a chunked body that passes the limit is cut at the limit: the client is told 413 or cut, and the web sees its request abort', async () => {
    const small = await startDoor(web, { limits: { maxBody: 64 * 1024 } });
    try {
      const chunk = `${(16 * 1024).toString(16)}\r\n${'z'.repeat(16 * 1024)}\r\n`;
      const result = await raw(small.port, `POST /upload HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n${chunk.repeat(8)}`, { ms: 10_000 });
      assert.ok(result.final.length === 0 || result.final[0].status === 413, result.text);
      const record = await until(() => reached().find((r) => r.url === '/upload'), 'the web to see the upload');
      await until(() => record.closed, 'the web to see the request close');
      assert.equal(record.closed, true);
      assert.equal(record.ended, false, 'it never ended as a whole request');
      assert.ok(Buffer.concat(record.chunks).length <= 64 * 1024, `the web received ${Buffer.concat(record.chunks).length} bytes, more than the limit`);
    } finally {
      await small.stop();
    }
  });

  it('15: the real limit: 17 MiB and a byte in chunks is cut, and the answer is a 413 or a closed connection', async () => {
    const chunk = Buffer.alloc(1024 * 1024, 65);
    const result = await raw(door.port, Buffer.from('POST /upload HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n', 'latin1'), {
      ms: 30_000,
      after: async (socket) => {
        for (let sent = 0; sent <= 17 && !socket.destroyed; sent += 1) {
          socket.write(Buffer.concat([Buffer.from(`${chunk.length.toString(16)}\r\n`), chunk, Buffer.from('\r\n')]));
          await sleep(5); // NOSONAR S9382: a pause between writes so the socket takes them
        }
      },
    });
    assert.ok(result.final.length === 0 || result.final[0].status === 413, result.text.slice(0, 200));
    const record = await until(() => reached().find((r) => r.url === '/upload'), 'the web to see the upload');
    await until(() => record.closed, 'the web to see the request close');
    assert.equal(record.closed, true);
    assert.equal(record.ended, false, 'it never ended as a whole request');
    assert.ok(Buffer.concat(record.chunks).length <= 17 * 1024 * 1024, 'the web received no more than the limit');
  });
});

describe('hostile input 16 and 17: slow and vanishing clients', () => {
  it('16: headers that stop half way are cut at the headers timeout', async () => {
    const quick = await startDoor(web, { limits: { headersTimeout: 300, checkIntervalMs: 50 } });
    try {
      const result = await raw(quick.port, 'GET / HTTP/1.1\r\nHo', { ms: 8000 });
      assert.ok(result.closed || [408, 400].includes(result.final[0]?.status), result.text);
      assert.deepEqual(reached(), []);
    } finally {
      await quick.stop();
    }
  });

  it('16: a body that stops half way is cut at the idle time, and the web sees the request go', async () => {
    const quick = await startDoor(web, { limits: { socketIdleMs: 300, checkIntervalMs: 50 } });
    try {
      const result = await raw(quick.port, head('POST /upload HTTP/1.1', 'Host: a', 'Content-Length: 10') + 'abcde', { ms: 8000 });
      assert.equal(result.closed, true);
      const record = await until(() => reached().find((r) => r.url === '/upload'), 'the web to see the upload');
      await until(() => record.closed, 'the web to see the request close');
      assert.equal(record.ended, false);
    } finally {
      await quick.stop();
    }
  });

  it('16: 300 sockets from one address: 32 stay, the rest are cut at accept, and the door answers on', async () => {
    const sockets = [];
    for (let i = 0; i < 300; i += 1) {
      const socket = net.connect({ port: door.port, host: '127.0.0.1' });
      socket.on('error', () => undefined);
      sockets.push(socket);
    }
    try {
      await until(() => sockets.filter((s) => s.destroyed).length >= 300 - 32, 'the excess sockets to be cut');
      await sleep(100);
      const alive = sockets.filter((s) => !s.destroyed).length;
      assert.equal(alive, 32);
    } finally {
      for (const socket of sockets) socket.destroy();
    }
    // The door counts a connection out when its socket's close has run: ask until it answers.
    let answered;
    for (let attempt = 0; attempt < 40 && answered?.final[0] === undefined; attempt += 1) {
      answered = await raw(door.port, head('GET / HTTP/1.1', 'Host: a', 'Connection: close')); // NOSONAR S9382: each attempt follows the last
      if (answered.final[0] === undefined) await sleep(50); // NOSONAR S9382: a bounded retry
    }
    assert.equal(answered.final[0]?.status, 200, 'after the flood the door answers a new one');
  });

  it('16: a client that never reads an endless answer is cut at the write stall, and the web sees its request close', async () => {
    const quick = await startDoor(web, { limits: { writeStallMs: 300 } });
    const socket = net.connect({ port: quick.port, host: '127.0.0.1' });
    socket.on('error', () => undefined);
    socket.pause();
    socket.write(head('GET /flood HTTP/1.1', 'Host: a'));
    try {
      const record = await until(() => reached().find((r) => r.url === '/flood'), 'the web to see the flood request');
      await until(() => record.closed, 'the web to see the flood request close', 15_000);
      assert.equal(record.closed, true);
    } finally {
      socket.destroy();
      await quick.stop();
    }
  });

  it("17: a client that goes away in the middle of an event stream ends the web's request", async () => {
    const socket = net.connect({ port: door.port, host: '127.0.0.1' });
    socket.on('error', () => undefined);
    let text = '';
    socket.on('data', (chunk) => {
      text += chunk.toString('latin1');
    });
    socket.write(head('GET /sse HTTP/1.1', 'Host: a'));
    await until(() => text.includes('data: hello'), 'the first event through the door');
    const record = reached().find((r) => r.url === '/sse');
    assert.equal(record.closed, false, 'the stream is still open on the web');
    socket.destroy();
    await until(() => record.closed, 'the web to see the stream end');
  });

  it('17: a client that goes away in the middle of an upload ends the web\'s request', async () => {
    const result = await raw(door.port, head('POST /upload HTTP/1.1', 'Host: a', 'Content-Length: 1000000') + 'x'.repeat(1000), {
      after: (socket) => setTimeout(() => socket.destroy(), 100),
    });
    assert.equal(result.closed, true);
    const record = await until(() => reached().find((r) => r.url === '/upload'), 'the upload');
    await until(() => record.closed, 'the web to see the upload end');
    assert.equal(record.ended, false);
  });
});

describe('hostile input 18 to 20: redirects, the proof route and a door that is killed', () => {
  it('18: a redirect to /login comes back as it is: a relative Location, not the web\'s own address', async () => {
    const result = await raw(door.port, head('GET /redirect HTTP/1.1', 'Host: aim.local:8000'));
    assert.equal(result.final[0].status, 307);
    assert.deepEqual(result.final[0].headers.location, ['/login']);
  });

  it('19: the proof route is forwarded as every other path, marked as the door\'s, and the door answers nothing itself', async () => {
    const nonce = 'ab'.repeat(32);
    const result = await raw(door.port, head(`GET /api/desktop/proof?nonce=${nonce} HTTP/1.1`, 'Host: a', `x-aim-desktop: ${SECRET}`));
    assert.equal(result.final[0].status, 200, 'the stand-in answers; the web\'s own guard answers 404 (apps/web/src/app/api/desktop/proof/route.test.ts)');
    assert.equal(reached()[0].url, `/api/desktop/proof?nonce=${nonce}`);
    assertClean(reached()[0]);
    assert.deepEqual(web.values(reached()[0], 'x-aim-door'), ['1'], 'the mark the web\'s guard reads');
  });

  it('20: a door that is killed with requests open takes nothing down with it: the web answers on, and its open request sees the end', async () => {
    const port = await freePort();
    const child = spawn(process.execPath, [join(import.meta.dirname, 'test-door-child.mjs'), String(port), String(web.port)], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      out += chunk;
    });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    try {
      await until(() => out.includes('\n'), 'the door in its own process to be up');
      const client = await new Promise((resolve) => {
        const socket = net.connect({ port, host: '127.0.0.1' }, () => resolve(socket));
        socket.on('error', () => undefined);
      });
      client.write(head('GET /sse HTTP/1.1', 'Host: a'));
      const record = await until(() => reached().find((r) => r.url === '/sse' && r.writeEvent), 'the stream through the door');
      child.kill('SIGKILL');
      await exited;
      await until(() => record.closed, 'the web to see the request of the dead door close');
      client.destroy();
      const direct = await new Promise((resolve, reject) => {
        const socket = net.connect({ port: web.port, host: '127.0.0.1' });
        let text = '';
        socket.on('data', (chunk) => {
          text += chunk.toString();
          if (text.includes('\r\n\r\nok')) {
            socket.destroy();
            resolve(text);
          }
        });
        socket.on('error', reject);
        socket.write(head('GET /after HTTP/1.1', 'Host: a', 'Connection: close'));
      });
      assert.match(direct, /^HTTP\/1\.1 200/);
    } finally {
      child.kill('SIGKILL');
    }
  });
});
