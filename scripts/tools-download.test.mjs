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
import { checkUrl, downloadFile, hashFile, verifyFile } from './tools-download.mjs';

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
    assert.match(seen['user-agent'], /^aim-tools-fetch/);
  });

  it('never turns TLS checking off, and reads no proxy variable itself', () => {
    const source = readFileSync(path.join(import.meta.dirname, 'tools-download.mjs'), 'utf8');
    assert.doesNotMatch(source, /rejectUnauthorized|NODE_TLS_REJECT_UNAUTHORIZED/);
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
