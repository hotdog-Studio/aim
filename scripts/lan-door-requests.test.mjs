// scripts/lan-door.mjs, the pure decisions about a request (Task 228a, design 6.7): what the door refuses and with which status, how it frames the upstream body, which
// headers it removes and sets, what comes back, the counters, the port and the safety net. The addresses are in scripts/lan-door.test.mjs; the listening part is tested
// in scripts/lan-door-live.test.mjs and scripts/lan-door-hostile.test.mjs. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DESKTOP_HEADER,
  DOOR_HEADER,
  DOOR_PORT_ENV,
  LIMITS,
  REMOVED_REQUEST_HEADERS,
  answerHeaders,
  createCounters,
  doorPortOf,
  framingHeaders,
  framingOf,
  installSafetyNet,
  parseIpv6,
  peerOf,
  refusalOf,
  validHost,
  upstreamHeaders,
} from './lan-door.mjs';

describe('the limits of design 6.7', () => {
  it('are the numbers of the security reader', () => {
    assert.deepEqual(LIMITS, {
      maxHeaderSize: 16_384,
      maxHeaders: 100,
      headersTimeout: 15_000,
      requestTimeout: 600_000,
      keepAliveTimeout: 5000,
      socketIdleMs: 120_000,
      maxBody: 17 * 1024 * 1024,
      firstByteMs: 300_000,
      writeStallMs: 60_000,
      maxConnections: 256,
      perPeerConnections: 32,
      maxInFlight: 64,
      perPeerInFlight: 16,
      checkIntervalMs: 1000,
    });
    assert.ok(Object.isFrozen(LIMITS));
  });
});

describe('parseIpv6', () => {
  it('reads the forms an address has, with and without ::, and the dotted tail', () => {
    assert.deepEqual(parseIpv6('::'), new Array(16).fill(0));
    assert.deepEqual(parseIpv6('::1'), [...new Array(15).fill(0), 1]);
    assert.deepEqual(parseIpv6('fd00:0:0:0:0:0:0:1'), [0xfd, 0, ...new Array(13).fill(0), 1]);
    assert.deepEqual(parseIpv6('::ffff:192.168.0.3'), [...new Array(10).fill(0), 255, 255, 192, 168, 0, 3]);
    assert.equal(parseIpv6('1:2:3:4:5:6:7::')?.length, 16);
  });

  it('refuses what is not an address', () => {
    for (const text of ['', ':', ':::', '1:2:3:4:5:6:7', '1:2:3:4:5:6:7:8:9', '1::2::3', 'g::1', '12345::1', '::1.2.3', '::1.2.3.4.5', '1.2.3.4', 'fd00::1%1', 'fd00::1/8', undefined, null, 7]) {
      assert.equal(parseIpv6(text), undefined, String(text));
    }
  });
});

describe('refusalOf: what the door will not forward', () => {
  const ok = (extra = {}) => ({ method: 'GET', url: '/', httpVersion: '1.1', rawHeaders: ['Host', 'aim.local:8000'], ...extra });

  it('lets a plain request through', () => {
    assert.equal(refusalOf(ok()), undefined);
    assert.equal(refusalOf(ok({ httpVersion: '1.0' })), undefined);
    assert.equal(refusalOf(ok({ method: 'PUT', rawHeaders: ['Host', 'a', 'Content-Length', '5'] })), undefined);
    assert.equal(refusalOf(ok({ method: 'POST', rawHeaders: ['host', 'a', 'transfer-encoding', 'Chunked'] })), undefined);
  });

  it('refuses a version other than 1.1 and 1.0', () => {
    for (const httpVersion of ['0.9', '2.0', '1.2', '', undefined]) assert.deepEqual(refusalOf(ok({ httpVersion })), { status: 400, reason: 'version' }, String(httpVersion));
  });

  it('refuses a method other than GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS, in the exact case', () => {
    for (const method of ['get', 'CONNECT', 'TRACE', 'PROPFIND', 'PRI', '', undefined]) assert.deepEqual(refusalOf(ok({ method })), { status: 400, reason: 'method' }, String(method));
    for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) assert.equal(refusalOf(ok({ method })), undefined, method);
  });

  it('refuses a target that is not one slash and printable ASCII', () => {
    for (const url of ['*', 'http://evil.example/x', '//evil.example/x', 'x', '', '/a b', '/café', '/a\u007fb', '/a\u0000b', '/a\tb', undefined]) {
      assert.deepEqual(refusalOf(ok({ url })), { status: 400, reason: 'target' }, JSON.stringify(url));
    }
    assert.equal(refusalOf(ok({ url: '/a/b?c=d%20e&f#g' })), undefined);
  });

  it('refuses a missing, repeated or malformed Host', () => {
    const bad = [[], ['Host', 'a', 'Host', 'b'], ['host', 'a', 'HOST', 'a'], ['Host', ''], ['Host', 'user@evil:1'], ['Host', 'a/b'], ['Host', 'a b'], ['Host', 'a:'], ['Host', 'a:123456'], ['Host', ':80'], ['Host', '[fd00::1'], ['Host', '[]'], ['Host', '[fd00::1]x'], ['Host', '[xyz::1]'], ['Host', 'a'.repeat(256)]];
    for (const rawHeaders of bad) assert.deepEqual(refusalOf(ok({ rawHeaders })), { status: 400, reason: 'host' }, JSON.stringify(rawHeaders));
    for (const host of ['a', 'aim-pc.local', '192.168.0.3:8000', '[fd7a:115c:a1e0::1]:8000', '[::1]', 'A1.b-2']) assert.equal(validHost(host), true, host);
    assert.equal(validHost(undefined), false);
  });

  it('refuses any Upgrade and "upgrade" among the Connection tokens, in any case', () => {
    for (const extra of [['Upgrade', 'websocket'], ['upgrade', 'h2c'], ['Connection', 'Upgrade'], ['Connection', 'keep-alive, upgrade'], ['connection', 'UPGRADE']]) {
      assert.deepEqual(refusalOf(ok({ rawHeaders: ['Host', 'a', ...extra] })), { status: 400, reason: 'upgrade' }, extra.join(': '));
    }
    assert.equal(refusalOf(ok({ rawHeaders: ['Host', 'a', 'Connection', 'keep-alive'] })), undefined);
  });

  it('refuses a framing it does not know', () => {
    const post = (...extra) => ok({ method: 'POST', rawHeaders: ['Host', 'a', ...extra] });
    const bad = [
      ['Transfer-Encoding', 'gzip, chunked'],
      ['Transfer-Encoding', 'chunked, identity'],
      ['Transfer-Encoding', 'xchunked'],
      ['Transfer-Encoding', 'identity'],
      ['Transfer-Encoding', 'chunked', 'Transfer-Encoding', 'chunked'],
      ['Transfer-Encoding', 'chunked', 'Content-Length', '4'],
      ['Content-Length', '4', 'Content-Length', '4'],
      ['Content-Length', '+4'],
      ['Content-Length', '-1'],
      ['Content-Length', '4, 4'],
      ['Content-Length', '0x4'],
      ['Content-Length', ''],
      ['Content-Length', '1'.repeat(18)],
    ];
    for (const extra of bad) assert.deepEqual(refusalOf(post(...extra)), { status: 400, reason: 'framing' }, extra.join(': '));
    assert.deepEqual(refusalOf(ok({ method: 'POST', httpVersion: '1.0', rawHeaders: ['Host', 'a', 'Transfer-Encoding', 'chunked'] })), { status: 400, reason: 'framing' });
  });

  it('refuses a declared body over the limit with 413, and takes the limit itself', () => {
    assert.equal(LIMITS.maxBody, 17 * 1024 * 1024);
    assert.equal(refusalOf(ok({ method: 'PUT', rawHeaders: ['Host', 'a', 'Content-Length', String(LIMITS.maxBody)] })), undefined);
    assert.deepEqual(refusalOf(ok({ method: 'PUT', rawHeaders: ['Host', 'a', 'Content-Length', String(LIMITS.maxBody + 1)] })), { status: 413, reason: 'too-large' });
    assert.deepEqual(refusalOf(ok({ method: 'PUT', rawHeaders: ['Host', 'a', 'Content-Length', '11'] }), { ...LIMITS, maxBody: 10 }), { status: 413, reason: 'too-large' });
  });

  it('refuses more than 100 headers with 431 and takes 100', () => {
    const pairs = (n) => Array.from({ length: n }, (_, i) => [`X-${i}`, 'v']).flat();
    assert.equal(refusalOf(ok({ rawHeaders: ['Host', 'a', ...pairs(99)] })), undefined);
    assert.deepEqual(refusalOf(ok({ rawHeaders: ['Host', 'a', ...pairs(100)] })), { status: 431, reason: 'too-many-headers' });
  });
});

describe('framingOf and framingHeaders: the door says the framing, Node never chooses it', () => {
  it('reads chunked, a length (zero too) and none', () => {
    assert.deepEqual(framingOf(['Host', 'a', 'Transfer-Encoding', 'chunked']), { kind: 'chunked' });
    assert.deepEqual(framingOf(['Host', 'a', 'Content-Length', ' 12 ']), { kind: 'length', length: 12 });
    assert.deepEqual(framingOf(['Host', 'a', 'content-length', '0']), { kind: 'length', length: 0 });
    assert.deepEqual(framingOf(['Host', 'a']), { kind: 'none' });
  });

  it('sets chunked, the same length, or nothing, and content-length 0 where a method has a body', () => {
    assert.deepEqual(framingHeaders('GET', { kind: 'chunked' }), { 'transfer-encoding': 'chunked' });
    assert.deepEqual(framingHeaders('DELETE', { kind: 'chunked' }), { 'transfer-encoding': 'chunked' });
    assert.deepEqual(framingHeaders('PUT', { kind: 'length', length: 9 }), { 'content-length': '9' });
    assert.deepEqual(framingHeaders('GET', { kind: 'length', length: 0 }), {});
    assert.deepEqual(framingHeaders('POST', { kind: 'length', length: 0 }), { 'content-length': '0' });
    assert.deepEqual(framingHeaders('POST', { kind: 'none' }), { 'content-length': '0' });
    assert.deepEqual(framingHeaders('PATCH', { kind: 'none' }), { 'content-length': '0' });
    assert.deepEqual(framingHeaders('GET', { kind: 'none' }), {});
    assert.deepEqual(framingHeaders('HEAD', { kind: 'none' }), {});
  });
});

describe('upstreamHeaders: the headers of the request that goes to the web', () => {
  it('removes every listed header in any case or with _ for -, and sets the three of the door exactly once', () => {
    assert.equal(DESKTOP_HEADER, 'x-aim-desktop');
    assert.equal(DOOR_HEADER, 'x-aim-door');
    const incoming = {};
    for (const name of REMOVED_REQUEST_HEADERS) {
      incoming[name] = 'x';
      incoming[name.toUpperCase().replaceAll('-', '_')] = 'x';
    }
    const out = upstreamHeaders({ ...incoming, host: 'a', cookie: 'k=v', accept: '*/*' }, '10.0.0.7');
    assert.deepEqual(out, { host: 'a', cookie: 'k=v', accept: '*/*', 'x-forwarded-for': '10.0.0.7', 'x-forwarded-proto': 'http', 'x-aim-door': '1' });
  });

  it('removes every header the Connection names, spelled as it likes', () => {
    const out = upstreamHeaders({ host: 'a', connection: 'close, X-Private, x_other', 'x-private': '1', 'x-other': '2', 'x-kept': '3' }, '10.0.0.7');
    assert.deepEqual(Object.keys(out).toSorted(), ['host', 'x-aim-door', 'x-forwarded-for', 'x-forwarded-proto', 'x-kept']);
  });

  it('never removes Host, however the Connection names it', () => {
    const out = upstreamHeaders({ host: 'aim.local', connection: 'Host, close, x_other', 'x-other': '1' }, '10.0.0.7');
    assert.equal(out.host, 'aim.local');
    assert.equal(out['x-other'], undefined);
  });

  it('keeps a name that only looks like a removed one, and never lets the client set what the door sets', () => {
    const out = upstreamHeaders({ host: 'a', 'x-aim-desktopx': 'a', 'xx-forwarded-for': 'b', 'x-aim-door': '0' }, '10.0.0.7');
    assert.equal(out['x-aim-desktopx'], 'a');
    assert.equal(out['xx-forwarded-for'], 'b');
    assert.equal(out['x-aim-door'], '1');
    assert.equal(out['x-forwarded-for'], '10.0.0.7');
  });
});

describe('peerOf', () => {
  it('is the address, with ::ffff: taken off an IPv4-mapped one only', () => {
    assert.equal(peerOf('192.168.0.9'), '192.168.0.9');
    assert.equal(peerOf('::ffff:192.168.0.9'), '192.168.0.9');
    assert.equal(peerOf('::FFFF:10.0.0.1'), '10.0.0.1');
    assert.equal(peerOf('fd00::1'), 'fd00::1');
    assert.equal(peerOf('::ffff:fd00::1'), '::ffff:fd00::1');
    assert.equal(peerOf(''), undefined);
    assert.equal(peerOf(undefined), undefined);
  });
});

describe("answerHeaders: the web's answer on its way back", () => {
  it("drops the hop-by-hop headers and what the answer's Connection names, keeps every set-cookie and the length, in order", () => {
    const raw = ['Set-Cookie', 'a=1', 'Connection', 'keep-alive, X-Hop', 'Keep-Alive', 'timeout=5', 'Transfer-Encoding', 'chunked', 'Upgrade', 'h2c', 'Trailer', 'X', 'Proxy-Authenticate', 'x', 'Proxy-Foo', 'y', 'X-Hop', '1', 'Set-Cookie', 'b=2', 'Content-Length', '4', 'Vary', 'Accept', 'Vary', 'Cookie'];
    assert.deepEqual(answerHeaders(raw), ['Set-Cookie', 'a=1', 'Set-Cookie', 'b=2', 'Content-Length', '4', 'Vary', 'Accept', 'Vary', 'Cookie']);
  });
});

describe('createCounters: counts per minute, never a line per request', () => {
  it('writes one line for what was counted, in name order, and nothing when nothing was', () => {
    const lines = [];
    const timers = [];
    const setTimer = (fn, ms) => {
      const timer = { fn, ms };
      timers.push(timer);
      return timer;
    };
    const counters = createCounters({ log: (line) => lines.push(line), setTimer, clearTimer: () => undefined });
    counters.flush();
    assert.deepEqual(lines, []);
    counters.start();
    counters.bump('requests');
    counters.bump('requests');
    counters.bump('answered 400', 3);
    assert.equal(timers[0].ms, 60_000);
    timers[0].fn();
    assert.deepEqual(lines, ['lan-door: last minute: answered 400 3, requests 2']);
    timers[1].fn();
    assert.equal(lines.length, 1, 'the next minute had nothing');
    assert.equal(timers.length, 3, 'and it arms itself again');
  });
});

describe('doorPortOf and installSafetyNet', () => {
  it('takes plain digits from 1 to 65535 and nothing else', () => {
    assert.equal(DOOR_PORT_ENV, 'AIM_DOOR_PORT');
    assert.equal(doorPortOf({ AIM_DOOR_PORT: '8000' }), 8000);
    assert.equal(doorPortOf({ AIM_DOOR_PORT: '65535' }), 65_535);
    for (const value of ['', '0', '65536', '-1', '80.5', '8e3', ' 8000', '0x50', '00080000', 'abc', undefined]) assert.equal(doorPortOf({ AIM_DOOR_PORT: value }), undefined, String(value));
    assert.equal(doorPortOf({}), undefined);
  });

  it('counts an exception and a rejection nobody handled, and carries on', () => {
    const handlers = new Map();
    const counted = [];
    installSafetyNet({ on: (name, fn) => handlers.set(name, fn) }, { bump: (name) => counted.push(name) });
    handlers.get('uncaughtException')(new Error('x'));
    handlers.get('unhandledRejection')(new Error('y'));
    assert.deepEqual(counted, ['uncaught exceptions', 'unhandled rejections']);
  });
});
