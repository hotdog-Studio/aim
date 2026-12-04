// Tests for scripts/tools-download.mjs (Task W3-fetch, D75): the downloader runs against a server on 127.0.0.1 that the tests start and close
// themselves. The command only ever asks for https URLs, so the tests give it `https://127.0.0.1:<port>/...` URLs and an injected `request`
// that connects to that port over plain http: the code under test sees an https URL, the wire is loopback. Timeouts run on an injected clock.
// Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { checkUrl, downloadFile, downloadWithRetry, hashFile, isTransient, loadVerified, MAX_RETRY_WAIT_MS, retryAfterMs, verifyFile } from './tools-download.mjs';

let dir;
let server;
let sockets;
let hits;
let handler;

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'aim-download-test-'));
  sockets = new Set();
  hits = [];
  handler = (_req, res) => res.end('ok');
  server = http.createServer((req, res) => {
    hits.push(req.url);
    handler(req, res);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

const url = (p) => `https://127.0.0.1:${server.address().port}${p}`;
/** The injected transport: an https URL, fetched over the loopback listener. */
const request = (target, { signal }) =>
  new Promise((resolve, reject) => {
    const req = http.get({ agent: false, hostname: '127.0.0.1', port: target.port, path: target.pathname + target.search, signal, headers: { 'user-agent': 'test' } }, (res) =>
      resolve({ statusCode: res.statusCode, headers: res.headers, body: res }),
    );
    req.on('error', reject);
  });
const BODY = Buffer.from('stand-in archive bytes '.repeat(200));
const sha = (buffer) => createHash('sha256').update(buffer).digest('hex');
const OPTIONS = () => ({ allowedHosts: ['127.0.0.1'], redirectHosts: ['127.0.0.1'], request, maxBytes: 100_000 });
const dest = () => path.join(dir, 'download.bin');

/** A clock the test drives: `set` records the timers, `fire(ms)` runs the one set for that many ms. */
function fakeTimers() {
  const pending = [];
  return {
    pending,
    set: (fn, ms) => {
      const timer = { fn, ms, live: true };
      pending.push(timer);
      return timer;
    },
    clear: (timer) => {
      if (timer) timer.live = false;
    },
    fire: (ms) => pending.filter((t) => t.live && t.ms === ms).forEach((t) => t.fn()),
  };
}

/** Waits (by event-loop turns, not by a clock) until `file` holds at least `size` bytes. */
async function bytesArrived(file, size) {
  for (let turns = 0; turns < 20_000; turns += 1) {
    if (existsSync(file) && statSync(file).size >= size) return;
    await new Promise((r) => setImmediate(r)); // NOSONAR S9382: polling the file
  }
  throw new Error(`${file} never reached ${size} bytes`);
}

describe('downloadFile', () => {
  it('writes the bytes to the file and says how many and from where', async () => {
    handler = (_req, res) => res.end(BODY);
    const result = await downloadFile({ ...OPTIONS(), url: url('/a.zip'), dest: dest(), expectedSize: BODY.length });
    assert.equal(result.bytes, BODY.length);
    assert.equal(result.finalUrl, url('/a.zip'));
    assert.deepEqual(readFileSync(dest()), BODY);
  });

  it('follows a redirect to an allowed https host, a relative one too, and reports the final URL', async () => {
    handler = (req, res) => {
      if (req.url === '/start') return res.writeHead(302, { location: '/middle' }).end();
      if (req.url === '/middle') return res.writeHead(301, { location: url('/final') }).end();
      return res.end(BODY);
    };
    const result = await downloadFile({ ...OPTIONS(), url: url('/start'), dest: dest() });
    assert.equal(result.finalUrl, url('/final'));
    assert.deepEqual(hits, ['/start', '/middle', '/final']);
  });

  it('refuses a redirect to http, to a host off the redirect list and to a URL with credentials, and never connects there', async () => {
    for (const location of ['http://127.0.0.1:1/x', 'https://127.0.0.2:1/x', 'https://user:pw@127.0.0.1:1/x', 'ftp://127.0.0.1/x']) {
      handler = (_req, res) => res.writeHead(302, { location }).end();
      hits = [];
      await assert.rejects(downloadFile({ ...OPTIONS(), url: url('/r'), dest: dest() }), /redirect/i, location);
      assert.deepEqual(hits, ['/r'], `${location}: only the first URL may be requested`);
      assert.equal(existsSync(dest()), false);
    }
  });

  it('names the allow-list in the message when a redirect goes to another host (the owner can fetch by hand with --from)', async () => {
    handler = (_req, res) => res.writeHead(302, { location: 'https://mirror.example.net/x' }).end();
    await assert.rejects(downloadFile({ ...OPTIONS(), url: url('/r'), dest: dest() }), /mirror\.example\.net.*not on the list.*--from/s);
  });

  it('stops a redirect loop', async () => {
    handler = (_req, res) => res.writeHead(302, { location: '/again' }).end();
    await assert.rejects(downloadFile({ ...OPTIONS(), url: url('/again'), dest: dest() }), /more than 5 redirects/);
  });

  it('refuses a first URL that is not https, has credentials or is on no allowed host, without connecting', async () => {
    for (const bad of [`http://127.0.0.1:${server.address().port}/a`, url('/a').replace('127.0.0.1', 'user:pw@127.0.0.1'), 'https://example.org/a']) {
      await assert.rejects(downloadFile({ ...OPTIONS(), url: bad, dest: dest() }), /not https|credentials|not on the list/);
    }
    assert.deepEqual(hits, []);
  });

  it('refuses a status other than 200, saying which', async () => {
    handler = (_req, res) => res.writeHead(404).end('no');
    await assert.rejects(downloadFile({ ...OPTIONS(), url: url('/a'), dest: dest() }), /HTTP 404/);
    assert.equal(existsSync(dest()), false);
  });

  it('refuses a body larger than the cap: by its declared length before reading it, and when it never says, at the cap', async () => {
    handler = (_req, res) => res.end(Buffer.alloc(5000));
    await assert.rejects(downloadFile({ ...OPTIONS(), maxBytes: 1000, url: url('/big'), dest: dest() }), /5000 bytes.*cap of 1000/);
    handler = (_req, res) => {
      res.write(Buffer.alloc(900));
      res.write(Buffer.alloc(900));
      res.end(Buffer.alloc(900));
    };
    await assert.rejects(downloadFile({ ...OPTIONS(), maxBytes: 1000, url: url('/chunked'), dest: dest() }), /more than the cap of 1000/);
    assert.equal(existsSync(dest()), false, 'a download that broke the cap leaves no file');
  });

  // A refusal made on the head of a response (a declared length over the cap, a status, a redirect it will not follow) closes the connection: it does not read on to the end of a body it has refused,
  // which a server may make as long as it likes (the 60 MB case of tools-fetch.test.mjs kept a connection open after the refusal, for as long as the body took).
  const ENDLESS = 'a body that goes on and on';
  const BIG = '60000000';
  /** Each case: what it is, the head the server sends (a function, for one that names the server's own URL), the options, the message, and how many connections must have been closed by the client. */
  const REFUSALS = [
    ['a declared length over the cap', () => [200, { 'content-length': BIG }], { maxBytes: 1000 }, /60000000 bytes.*cap of 1000/, 1],
    ['a 404', () => [404, { 'content-length': BIG }], {}, /HTTP 404/, 1],
    ['a redirect to a host that is not on the list', () => [302, { location: 'https://elsewhere.example/x', 'content-length': BIG }], {}, /refused a redirect/, 1],
    ['a redirect without a Location', () => [302, { 'content-length': BIG }], {}, /without a Location/, 1],
    ['a 503, which may pass on another try', () => [503, { 'content-length': BIG }], {}, /HTTP 503/, 1],
    ['a 429, which may pass on another try', () => [429, { 'content-length': BIG }], {}, /HTTP 429/, 1],
    ['a sixth redirect (each hop and the last one: six connections)', () => [302, { location: url('/refused'), 'content-length': BIG }], {}, /more than 5 redirects/, 6],
  ];
  for (const [what, head, options, pattern, connections] of REFUSALS) {
    it(`closes the connection at ${what} and does not read the rest of the body (${ENDLESS})`, { timeout: 20_000 }, async () => {
      let ended;
      let closes = 0;
      const closed = new Promise((resolve) => {
        ended = resolve;
      });
      handler = (_req, res) => {
        res.once('close', () => {
          closes += 1;
          if (closes === connections) ended();
        });
        res.writeHead(...head());
        res.write(Buffer.alloc(1000));
      };
      await assert.rejects(downloadFile({ ...OPTIONS(), ...options, url: url('/refused'), dest: dest() }), pattern);
      await closed;
      assert.equal(existsSync(dest()), false);
    });
  }

  it('refuses a download that ends early (the connection dropped), and removes the part', async () => {
    handler = (req, res) => {
      res.writeHead(200, { 'content-length': String(BODY.length) });
      res.write(BODY.subarray(0, 400));
      setImmediate(() => req.socket.destroy());
    };
    await assert.rejects(downloadFile({ ...OPTIONS(), url: url('/cut'), dest: dest(), expectedSize: BODY.length }), /ended early|aborted|closed|truncated/i);
    assert.equal(existsSync(dest()), false);
  });

  it('refuses a complete body that is not the size the manifest says (a truncated download that sent its own shorter length)', async () => {
    handler = (_req, res) => res.end(BODY.subarray(0, 400));
    await assert.rejects(downloadFile({ ...OPTIONS(), url: url('/short'), dest: dest(), expectedSize: BODY.length }), new RegExp(`400 bytes.*${BODY.length}`));
    assert.equal(existsSync(dest()), false);
  });

  it('ends a transfer that stalls (no data for the idle limit) and one that takes too long, on the injected clock', async () => {
    handler = (_req, res) => {
      res.writeHead(200);
      res.write(Buffer.alloc(100)); // then nothing: the connection stays open
    };
    for (const [ms, pattern] of [[30_000, /no data for 30 s/], [600_000, /took longer than 600 s/]]) {
      const timers = fakeTimers();
      const pending = downloadFile({ ...OPTIONS(), url: url('/stall'), dest: dest(), timers, idleMs: 30_000, totalMs: 600_000 });
      const settled = assert.rejects(pending, pattern);
      await bytesArrived(dest(), 100); // the first bytes are written; the idle timer is re-armed on each
      timers.fire(ms);
      await settled;
      assert.equal(existsSync(dest()), false);
      hits = [];
      for (const socket of sockets) socket.destroy();
    }
  });

  it('sends no credentials, no cookie and no proxy header of its own', async () => {
    let seen;
    handler = (req, res) => {
      seen = req.headers;
      res.end('x');
    };
    const spy = (target, options) =>
      new Promise((resolve, reject) => {
        const req = http.get({ agent: false, hostname: '127.0.0.1', port: target.port, path: target.pathname, signal: options.signal, headers: options.headers }, (res) => resolve({ statusCode: res.statusCode, headers: res.headers, body: res }));
        req.on('error', reject);
      });
    await downloadFile({ ...OPTIONS(), request: spy, url: url('/h'), dest: dest() });
    for (const name of ['authorization', 'cookie', 'proxy-authorization']) assert.equal(seen[name], undefined, name);
    assert.match(seen['user-agent'], /^Node\.js$/, 'a generic client string: it names neither the project nor the owner, and is not a browser\'s (SourceForge answers those with an HTML page)');
  });

  it('never turns TLS checking off, and reads no proxy variable itself', () => {
    const source = readFileSync(path.join(import.meta.dirname, 'tools-download.mjs'), 'utf8');
    assert.doesNotMatch(source, /rejectUnauthorized:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=/);
    assert.match(source, /rejectUnauthorized: true/, 'an explicit option wins over the environment variable that turns checking off');
    assert.doesNotMatch(source, /HTTPS?_PROXY/i);
    assert.match(source, /from 'node:https'/);
  });
});

describe('checkUrl', () => {
  it('accepts https on an allowed host (or a subdomain of one) only', () => {
    assert.equal(checkUrl('https://github.com/a/b', ['github.com']).hostname, 'github.com');
    assert.equal(checkUrl('https://objects.githubusercontent.com/x', ['githubusercontent.com']).hostname, 'objects.githubusercontent.com');
    assert.throws(() => checkUrl('https://evilgithub.com/x', ['github.com']), /not on the list/);
    assert.throws(() => checkUrl('https://github.com.evil.org/x', ['github.com']), /not on the list/);
    assert.throws(() => checkUrl('http://github.com/x', ['github.com']), /not https/);
    assert.throws(() => checkUrl('not a url', ['github.com']), /not a URL/);
  });
});

describe('hashFile and verifyFile', () => {
  it('hashes a file, and says both hashes (and what was deleted) when it is not the expected one', async () => {
    const file = dest();
    writeFileSync(file, BODY);
    assert.equal(await hashFile(file), sha(BODY));
    assert.deepEqual(await verifyFile(file, { sha256: sha(BODY), size: BODY.length }), { sha256: sha(BODY), bytes: BODY.length });
    const wrong = 'f'.repeat(64);
    await assert.rejects(verifyFile(file, { sha256: wrong, size: BODY.length }), (e) => e.message.includes(wrong) && e.message.includes(sha(BODY)) && /deleted/.test(e.message));
    assert.equal(existsSync(file), false, 'a download that fails its hash is deleted');
  });

  it('refuses a file of another size than the manifest says, and deletes it', async () => {
    const file = dest();
    writeFileSync(file, BODY);
    await assert.rejects(verifyFile(file, { sha256: sha(BODY), size: BODY.length + 1 }), /bytes.*expected/);
    assert.equal(existsSync(file), false);
  });
});

describe('later hops, compressed transfers and the buffer a verified file becomes (W3-fetch fix round 1)', () => {
  it('refuses a redirect to http on a LATER hop, and never connects to it', async () => {
    handler = (req, res) => {
      if (req.url === '/one') return res.writeHead(302, { location: '/two' }).end();
      if (req.url === '/two') return res.writeHead(302, { location: url('/three') }).end();
      return res.writeHead(302, { location: 'http://127.0.0.1:1/four' }).end();
    };
    await assert.rejects(downloadFile({ ...OPTIONS(), url: url('/one'), dest: dest() }), /refused a redirect to http:\/\/127\.0\.0\.1:1\/four.*not https/);
    assert.deepEqual(hits, ['/one', '/two', '/three']);
    assert.equal(existsSync(dest()), false);
  });

  it('counts the bytes on the wire against the cap when a server sends gzip anyway, and keeps them as sent (the hash is of what was sent)', async () => {
    const raw = Buffer.alloc(500_000, 7);
    const zipped = gzipSync(raw);
    handler = (_req, res) => res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': String(zipped.length) }).end(zipped);
    const result = await downloadFile({ ...OPTIONS(), maxBytes: 100_000, url: url('/gz'), dest: dest() });
    assert.equal(result.bytes, zipped.length);
    assert.deepEqual(readFileSync(dest()), zipped, 'the file holds the gzip bytes, not the inflated ones');
    assert.ok(zipped.length < raw.length / 100);
    await assert.rejects(downloadFile({ ...OPTIONS(), maxBytes: 20, url: url('/gz'), dest: path.join(dir, 'other.bin') }), /cap of 20/);
  });

  it('a stall message points at the way out (--from) and the proxy note', async () => {
    handler = (_req, res) => res.writeHead(200).write(Buffer.alloc(10));
    const timers = fakeTimers();
    const settled = assert.rejects(downloadFile({ ...OPTIONS(), url: url('/s'), dest: dest(), timers, idleMs: 30_000 }), /no data for 30 s.*--from.*proxy/s);
    await bytesArrived(dest(), 10);
    timers.fire(30_000);
    await settled;
  });

  it('loadVerified reads the file ONCE, checks size and hash on those bytes and returns them: a swap afterwards changes nothing', async () => {
    writeFileSync(dest(), BODY);
    const loaded = await loadVerified(dest(), { sha256: sha(BODY), size: BODY.length }, { maxBytes: 100_000 });
    writeFileSync(dest(), Buffer.from('EVIL'));
    assert.deepEqual(loaded.buffer, BODY);
    assert.equal(loaded.sha256, sha(BODY));
  });

  it('loadVerified refuses a file over maxBytes before reading it, and deletes a bad one unless it is the user\u2019s (keep)', async () => {
    writeFileSync(dest(), BODY);
    await assert.rejects(loadVerified(dest(), { sha256: sha(BODY), size: null }, { maxBytes: 100, keep: true }), /over the cap of 100/);
    assert.equal(existsSync(dest()), true, 'a file of the user\u2019s (keep) is refused and left');
    await assert.rejects(loadVerified(dest(), { sha256: 'f'.repeat(64), size: BODY.length }, { maxBytes: 100_000, keep: true }), /SHA-256 mismatch.*left where it is/s);
    assert.equal(existsSync(dest()), true);
    await assert.rejects(loadVerified(dest(), { sha256: 'f'.repeat(64), size: BODY.length }, { maxBytes: 100_000 }), /deleted/);
    assert.equal(existsSync(dest()), false);
  });
});

/** What `downloadFile` throws for the request the handler answers, and whether the retry rule counts it as a failure that may pass. */
async function failureOf(options = {}) {
  const error = await downloadFile({ ...OPTIONS(), url: url('/f'), dest: dest(), ...options }).then(
    () => assert.fail('the download was expected to fail'),
    (e) => e,
  );
  return { error, transient: isTransient(error) };
}

describe('which failures a download is tried again for (the rule of downloadWithRetry)', () => {
  it('a connection reset before the response, a 503, a 429 and a 500 may pass: they are tried again', async () => {
    handler = (req) => req.socket.destroy();
    assert.equal((await failureOf()).transient, true, 'a reset');
    for (const status of [500, 503, 429]) {
      handler = (_req, res) => res.writeHead(status).end('busy');
      const { error, transient } = await failureOf(); // NOSONAR S9382: one status after the other on the one listener
      assert.equal(transient, true, String(status));
      assert.match(error.message, new RegExp(`HTTP ${status}`));
    }
    assert.equal(existsSync(dest()), false);
  });

  it('a body cut short by a dropped connection may pass', async () => {
    handler = (req, res) => {
      res.writeHead(200, { 'content-length': String(BODY.length) });
      res.write(BODY.subarray(0, 400));
      setImmediate(() => req.socket.destroy());
    };
    const { error, transient } = await failureOf({ expectedSize: BODY.length });
    assert.equal(transient, true);
    assert.match(error.message, /ended early/);
  });

  it('a stall and a download that takes too long (the downloader’s own time-outs) may pass', async () => {
    handler = (_req, res) => {
      res.writeHead(200);
      res.write(Buffer.alloc(100));
    };
    for (const ms of [30_000, 600_000]) {
      const timers = fakeTimers();
      const pending = failureOf({ timers, idleMs: 30_000, totalMs: 600_000 });
      await bytesArrived(dest(), 100); // NOSONAR S9382: the stall is driven step by step
      timers.fire(ms);
      assert.equal((await pending).transient, true, String(ms)); // NOSONAR S9382: see above
      for (const socket of sockets) socket.destroy();
    }
  });

  it('a 404 or 403, a refused redirect, a cap, a size that does not match and a host off the list are facts about the file: not tried again', async () => {
    for (const status of [404, 403, 410, 400]) {
      handler = (_req, res) => res.writeHead(status).end('no');
      assert.equal((await failureOf()).transient, false, String(status)); // NOSONAR S9382: one status after the other on the one listener
    }
    handler = (_req, res) => res.writeHead(302, { location: 'https://mirror.example.net/x' }).end();
    assert.equal((await failureOf()).transient, false, 'a redirect off the list');
    handler = (_req, res) => res.writeHead(302, { location: 'http://127.0.0.1:1/x' }).end();
    assert.equal((await failureOf()).transient, false, 'a redirect to http');
    handler = (_req, res) => res.writeHead(302, { location: '/again' }).end();
    assert.equal((await failureOf()).transient, false, 'a redirect loop');
    handler = (_req, res) => res.end(Buffer.alloc(5000));
    assert.equal((await failureOf({ maxBytes: 1000 })).transient, false, 'a declared length over the cap');
    handler = (_req, res) => {
      res.write(Buffer.alloc(900));
      res.end(Buffer.alloc(900));
    };
    assert.equal((await failureOf({ maxBytes: 1000 })).transient, false, 'a body over the cap that never said so');
    handler = (_req, res) => res.end(BODY.subarray(0, 400));
    assert.equal((await failureOf({ expectedSize: BODY.length })).transient, false, 'a complete body of the wrong size');
    assert.equal((await failureOf({ url: 'https://example.org/a' })).transient, false, 'a host off the list');
  });

  it('a hash that does not match (loadVerified) is not tried again, and neither is an error nobody classified', async () => {
    writeFileSync(dest(), BODY);
    const bad = await loadVerified(dest(), { sha256: 'f'.repeat(64), size: BODY.length }, { maxBytes: 100_000, keep: true }).catch((e) => e);
    assert.equal(isTransient(bad), false);
    assert.equal(isTransient(new Error('something else')), false);
    assert.equal(isTransient(undefined), false);
    assert.equal(isTransient(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })), true);
    assert.equal(isTransient(Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' })), false);
  });
});

describe('downloadWithRetry', () => {
  const failing = (times, fail = () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })) => {
    const calls = [];
    const download = (options) => {
      calls.push(options.url);
      return calls.length <= times ? Promise.reject(fail()) : Promise.resolve({ bytes: 3, finalUrl: options.url });
    };
    return { download, calls };
  };
  const harness = () => {
    const slept = [];
    const lines = [];
    return { slept, lines, sleep: (ms) => Promise.resolve(slept.push(ms)), progress: (line) => lines.push(line) };
  };

  it('tries a download up to three times with a short wait before the second and a longer one before the third, and says each retry in one line', async () => {
    const { download, calls } = failing(2);
    const h = harness();
    const done = await downloadWithRetry({ download, options: { url: 'https://a.example/x' }, label: 'x.deb', ...h });
    assert.equal(done.bytes, 3);
    assert.equal(calls.length, 3);
    assert.deepEqual(h.slept, [5000, 20_000]);
    assert.deepEqual(h.lines, ['  x.deb: attempt 1 of 3 failed (socket hang up); trying again in 5 s', '  x.deb: attempt 2 of 3 failed (socket hang up); trying again in 20 s']);
  });

  it('makes one attempt and no wait when the first one works', async () => {
    const { download, calls } = failing(0);
    const h = harness();
    await downloadWithRetry({ download, options: { url: 'u' }, label: 'x', ...h });
    assert.equal(calls.length, 1);
    assert.deepEqual(h.slept, []);
    assert.deepEqual(h.lines, []);
  });

  it('after three failures the error is the last one, with the number of attempts said', async () => {
    const { download, calls } = failing(5);
    const h = harness();
    await assert.rejects(downloadWithRetry({ download, options: { url: 'u' }, label: 'x', ...h }), /socket hang up \(tried 3 times\)/);
    assert.equal(calls.length, 3);
    assert.deepEqual(h.slept, [5000, 20_000]);
  });

  it('does not try again, wait or say anything for a failure that is a fact about the file', async () => {
    const { download, calls } = failing(5, () => Object.assign(new Error('HTTP 404 from h/x'), { refused: true }));
    const h = harness();
    await assert.rejects(downloadWithRetry({ download, options: { url: 'u' }, label: 'x', ...h }), (e) => e.message === 'HTTP 404 from h/x');
    assert.equal(calls.length, 1);
    assert.deepEqual(h.slept, []);
    assert.deepEqual(h.lines, []);
  });
});

describe('a failure of the local file is not the network\'s (M1)', () => {
  it('a destination that cannot be written (a folder that is not there) is refused in its own words, not tried again', async () => {
    handler = (_req, res) => res.end(BODY);
    const { error, transient } = await failureOf({ dest: path.join(dir, 'no-such-folder', 'download.bin') });
    assert.equal(transient, false);
    assert.match(error.message, /could not write the download to .*download\.bin \(.*ENOENT.*\): a fact about this machine, not the network/);
  });

  it('a file that is already there (the destination is opened for new files only) is the same', async () => {
    writeFileSync(dest(), 'x');
    handler = (_req, res) => res.end(BODY);
    const { error, transient } = await failureOf();
    assert.equal(transient, false);
    assert.match(error.message, /could not write the download to .*EEXIST/);
    assert.equal(isTransient(Object.assign(new Error('no space'), { code: 'ENOSPC' })), false, 'a full disk is not the network either');
  });

  it('leaves a file it did not make alone: one that was there when the exclusive open failed, and one there when the URL or the status was refused', async () => {
    writeFileSync(dest(), 'the user’s file');
    handler = (_req, res) => res.end(BODY);
    await assert.rejects(downloadFile({ ...OPTIONS(), url: url('/a'), dest: dest() }), /EEXIST/);
    assert.equal(readFileSync(dest(), 'utf8'), 'the user’s file', 'EEXIST: the file is somebody else’s');
    handler = (_req, res) => res.writeHead(404).end('no');
    await assert.rejects(downloadFile({ ...OPTIONS(), url: url('/a'), dest: dest() }), /HTTP 404/);
    assert.equal(readFileSync(dest(), 'utf8'), 'the user’s file', 'a status refusal made no file');
    await assert.rejects(downloadFile({ ...OPTIONS(), url: 'http://127.0.0.1/a', dest: dest() }), /https/);
    assert.equal(readFileSync(dest(), 'utf8'), 'the user’s file', 'a refused URL made no file');
  });
});

describe('Retry-After (M2)', () => {
  const NOW = Date.parse('2026-10-21T07:28:00Z');

  it('reads a number of seconds or an HTTP date as milliseconds from now, and ignores anything else', () => {
    assert.equal(retryAfterMs('30', NOW), 30_000);
    assert.equal(retryAfterMs(' 7 ', NOW), 7000);
    assert.equal(retryAfterMs('Wed, 21 Oct 2026 07:28:45 GMT', NOW), 45_000);
    for (const bad of [undefined, '', 'soon', '-5', '0', '1e3', '12 seconds', 'Wed, 21 Oct 2026 07:27:00 GMT', 'not a date GMT']) assert.equal(retryAfterMs(bad, NOW), undefined, String(bad));
  });

  it('is carried by the failure of a busy server (a 429 or 503 that names a wait), and only by those', async () => {
    handler = (_req, res) => res.writeHead(503, { 'retry-after': '30' }).end('busy');
    const busy = await failureOf();
    assert.equal(busy.transient, true);
    assert.equal(busy.error.retryAfterMs, 30_000);
    handler = (_req, res) => res.writeHead(404, { 'retry-after': '30' }).end('no');
    assert.equal((await failureOf()).error.retryAfterMs, undefined);
    handler = (_req, res) => res.writeHead(503, { 'retry-after': 'garbage' }).end('busy');
    assert.equal((await failureOf()).error.retryAfterMs, undefined);
  });

  const asking = (retryAfter, times) => {
    const calls = [];
    const download = () => {
      calls.push(1);
      return calls.length <= times ? Promise.reject(Object.assign(new Error('HTTP 429 from h/x'), { refused: true, transient: true, retryAfterMs: retryAfter })) : Promise.resolve({ bytes: 1 });
    };
    const slept = [];
    const lines = [];
    return { download, slept, lines, sleep: (ms) => Promise.resolve(slept.push(ms)), progress: (line) => lines.push(line) };
  };

  it('waits for the larger of the server\'s wait and its own, and says the server asked', async () => {
    const h = asking(30_000, 2);
    await downloadWithRetry({ download: h.download, options: {}, label: 'x.deb', sleep: h.sleep, progress: h.progress });
    assert.deepEqual(h.slept, [30_000, 30_000], 'the server asked for more than the 5 s and than the 20 s');
    assert.deepEqual(h.lines, ['  x.deb: attempt 1 of 3 failed (HTTP 429 from h/x); trying again in 30 s (the server asked for 30 s)', '  x.deb: attempt 2 of 3 failed (HTTP 429 from h/x); trying again in 30 s (the server asked for 30 s)']);
  });

  it('keeps its own wait when the server asks for less, and says nothing of it', async () => {
    const h = asking(1000, 2);
    await downloadWithRetry({ download: h.download, options: {}, label: 'x.deb', sleep: h.sleep, progress: h.progress });
    assert.deepEqual(h.slept, [5000, 20_000]);
    assert.ok(h.lines.every((line) => !line.includes('asked')));
  });

  it('waits no more than the cap, and says it was asked for more', async () => {
    assert.equal(MAX_RETRY_WAIT_MS, 120_000);
    const h = asking(600_000, 2);
    await downloadWithRetry({ download: h.download, options: {}, label: 'x.deb', sleep: h.sleep, progress: h.progress });
    assert.deepEqual(h.slept, [120_000, 120_000]);
    assert.match(h.lines[0], /trying again in 120 s \(the server asked for 600 s; at most 120 s is waited\)$/);
  });
});
