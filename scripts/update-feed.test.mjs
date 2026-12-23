// The loopback update feed (scripts/update-feed.mjs), over a real server on 127.0.0.1: what it answers for the update file and for the installer, the next patch it advertises
// until the file has once been sent whole, the hash it states, the paths it answers to, and its end.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { createReadStream, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { URL } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { isReleaseVersion, nextPatch, serveUpdateFeed } from './update-feed.mjs';

/** SHA-512 of the three bytes `abc`, from FIPS 180-4's own examples (hex), so the hash under test is not computed by the code that is tested. */
const ABC_SHA512_HEX =
  'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f';
const ABC_SHA512_BASE64 = Buffer.from(ABC_SHA512_HEX, 'hex').toString('base64');

const FILE_NAME = 'AIM-1.20.4-win-x64-setup.exe';
const RELEASED = new Date('2026-12-23T10:11:12.000Z');

const { fetch } = globalThis;

let dir;
let feeds;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'aim-update-feed-'));
  feeds = [];
});

afterEach(async () => {
  await Promise.all(feeds.map((feed) => feed.close()));
  rmSync(dir, { recursive: true, force: true });
});

/** A file named FILE_NAME holding `bytes`, dated RELEASED. */
function installerWith(bytes) {
  const file = path.join(dir, FILE_NAME);
  writeFileSync(file, bytes);
  utimesSync(file, RELEASED, RELEASED);
  return file;
}

/** A feed for `version`, over the installer holding `abc`, closed after the test. */
async function feedFor(version = '1.20.4', { updateFileName = 'latest.yml', bytes = 'abc', streamOf } = {}) {
  const feed = await serveUpdateFeed({ file: installerWith(bytes), version, updateFileName }, streamOf);
  feeds.push(feed);
  return feed;
}

const get = (feed, pathAndQuery, init) => fetch(`${feed.url}${pathAndQuery}`, init);

describe('the update file the feed answers', () => {
  it('is the packager\'s own form for the file: the next patch, one file with its name, hash and size, the path, the hash again, and the date of the file', async () => {
    const feed = await feedFor();
    const answer = await get(feed, '/latest.yml');
    assert.equal(answer.status, 200);
    assert.match(answer.headers.get('content-type'), /^text\/yaml/);
    assert.equal(
      await answer.text(),
      [
        'version: 1.20.5',
        'files:',
        `  - url: ${FILE_NAME}`,
        `    sha512: ${ABC_SHA512_BASE64}`,
        '    size: 3',
        `path: ${FILE_NAME}`,
        `sha512: ${ABC_SHA512_BASE64}`,
        "releaseDate: '2026-12-23T10:11:12.000Z'",
        '',
      ].join('\n'),
    );
  });

  it('states the SHA-512 of the file in base64, and its size in bytes', async () => {
    const feed = await feedFor('1.20.4', { bytes: 'abc' });
    const text = await (await get(feed, '/latest.yml')).text();
    assert.ok(text.includes(`sha512: ${ABC_SHA512_BASE64}`));
    assert.equal(ABC_SHA512_BASE64, createHash('sha512').update('abc').digest('base64'));
    const bigger = await feedFor('1.20.4', { bytes: Buffer.alloc(300_000, 7) });
    const text2 = await (await get(bigger, '/latest.yml')).text();
    assert.ok(text2.includes('    size: 300000'));
    assert.ok(text2.includes(`sha512: ${createHash('sha512').update(Buffer.alloc(300_000, 7)).digest('base64')}`));
  });

  it('is asked for under the name it was given: the Linux update files of the two architectures answer too, and the Windows name then answers nothing', async () => {
    const x64 = await feedFor('1.20.4', { updateFileName: 'latest-linux.yml' });
    assert.equal((await get(x64, '/latest-linux.yml')).status, 200);
    assert.equal((await get(x64, '/latest.yml')).status, 404);
    const arm = await feedFor('1.20.4', { updateFileName: 'latest-linux-arm64.yml' });
    assert.equal((await get(arm, '/latest-linux-arm64.yml')).status, 200);
  });

  it('is found with a query string after it: the updater adds ?noCache=... to this address', async () => {
    const feed = await feedFor();
    const answer = await get(feed, '/latest.yml?noCache=1abc2de');
    assert.equal(answer.status, 200);
    assert.ok((await answer.text()).startsWith('version: 1.20.5\n'));
  });
});

describe('the next patch', () => {
  it('adds one to the last number, and carries no digit over', () => {
    assert.equal(nextPatch('1.20.4'), '1.20.5');
    assert.equal(nextPatch('1.9.9'), '1.9.10');
    assert.equal(nextPatch('2.0.0'), '2.0.1');
    assert.equal(nextPatch('1.20.99'), '1.20.100');
  });

  it('refuses a version that is not three whole numbers: a pre-release or a build tag has no next patch the updater would take', () => {
    for (const version of ['1.20', '1.20.4-beta.1', 'v1.20.4', '1.20.4+build', '', '1.2.x']) {
      assert.throws(() => nextPatch(version), /not a release version/, version);
      assert.equal(isReleaseVersion(version), false, `${version}: the check refuses it at its start by the same rule`);
    }
    assert.equal(isReleaseVersion('1.20.4'), true);
  });

  it('is what the feed advertises, so a build of 1.19.30 is offered 1.19.31', async () => {
    const feed = await feedFor('1.19.30');
    assert.ok((await (await get(feed, '/latest.yml')).text()).startsWith('version: 1.19.31\n'));
  });

  it('is refused when the feed is made, before any server starts', async () => {
    await assert.rejects(serveUpdateFeed({ file: installerWith('abc'), version: '1.20.4-rc.1', updateFileName: 'latest.yml' }), /not a release version/);
  });
});

describe('the file the feed answers', () => {
  it('is the installer itself, under its own name, with its length', async () => {
    const feed = await feedFor('1.20.4', { bytes: 'abc' });
    const answer = await get(feed, `/${FILE_NAME}`);
    assert.equal(answer.status, 200);
    assert.equal(answer.headers.get('content-length'), '3');
    assert.equal(Buffer.from(await answer.arrayBuffer()).toString(), 'abc');
  });

  it('is found with a query string after it too, and is the same bytes however large', async () => {
    const bytes = Buffer.alloc(2_500_000, 3);
    const feed = await feedFor('1.20.4', { bytes });
    const answer = await get(feed, `/${FILE_NAME}?x=1`);
    assert.equal(createHash('sha512').update(Buffer.from(await answer.arrayBuffer())).digest('base64'), createHash('sha512').update(bytes).digest('base64'));
  });
});

describe('served once', () => {
  it('advertises the next patch until the file has been sent whole, then the running version, so the AIM the update starts finds nothing newer', async () => {
    const feed = await feedFor('1.20.4');
    assert.ok((await (await get(feed, '/latest.yml')).text()).startsWith('version: 1.20.5\n'));
    assert.ok((await (await get(feed, '/latest.yml')).text()).startsWith('version: 1.20.5\n'), 'asking again changes nothing');
    await (await get(feed, `/${FILE_NAME}`)).arrayBuffer();
    const after = await (await get(feed, '/latest.yml')).text();
    assert.ok(after.startsWith('version: 1.20.4\n'), after);
    // Only the version moves: the file the update file names is the same one.
    assert.ok(after.includes(`path: ${FILE_NAME}`) && after.includes(`sha512: ${ABC_SHA512_BASE64}`));
  });

  it('still sends the file when it is asked for again, and says the running version for good', async () => {
    const feed = await feedFor('1.20.4');
    await (await get(feed, `/${FILE_NAME}`)).arrayBuffer();
    const again = await get(feed, `/${FILE_NAME}`);
    assert.equal(Buffer.from(await again.arrayBuffer()).toString(), 'abc');
    assert.ok((await (await get(feed, '/latest.yml')).text()).startsWith('version: 1.20.4\n'));
  });

  it('counts only a file sent whole: a download cut off half-way leaves the next patch advertised, and its stream is closed (no descriptor is kept per aborted request)', async () => {
    const streams = [];
    const streamOf = (file) => {
      const stream = createReadStream(file, { highWaterMark: 64 * 1024 });
      streams.push(stream);
      return stream;
    };
    const feed = await feedFor('1.20.4', { bytes: Buffer.alloc(60_000_000, 9), streamOf });
    const { port } = new URL(feed.url);
    const socket = net.connect({ host: '127.0.0.1', port: Number(port) });
    socket.on('error', () => undefined);
    await new Promise((resolve) => socket.once('connect', resolve));
    socket.write(`GET /${FILE_NAME} HTTP/1.1\r\nHost: x\r\n\r\n`);
    await new Promise((resolve) => socket.once('data', resolve));
    // The feed opens the file before it writes the first byte, so the stream exists once data has come: wait on its own close event, never on a clock (a feed that kept it open would hang here until the runner's timeout).
    assert.equal(streams.length, 1, 'the feed opened the file for the request');
    const closed = new Promise((resolve) => streams[0].once('close', resolve));
    socket.destroy();
    await closed;
    assert.equal(streams[0].destroyed, true, 'the read stream of the aborted request is closed');
    assert.ok((await (await get(feed, '/latest.yml')).text()).startsWith('version: 1.20.5\n'), 'a cut-off download is not a file sent');
    await (await get(feed, `/${FILE_NAME}`)).arrayBuffer();
    assert.ok((await (await get(feed, '/latest.yml')).text()).startsWith('version: 1.20.4\n'), 'the whole file, once, is');
    assert.equal(streams.every((stream) => stream.destroyed), true, 'the stream of a whole download ends too');
  }, { timeout: 20_000 });

  it('is not triggered by a request for anything else: the blockmap, the root, another name', async () => {
    const feed = await feedFor('1.20.4');
    for (const missing of [`/${FILE_NAME}.blockmap`, '/', '/other.exe']) await get(feed, missing);
    assert.ok((await (await get(feed, '/latest.yml')).text()).startsWith('version: 1.20.5\n'));
  });
});

describe('what the feed does not know', () => {
  it('answers 404 to the blockmap (the updater then downloads the whole file), to the root, to another name, and to a path that climbs out', async () => {
    const feed = await feedFor();
    for (const missing of [`/${FILE_NAME}.blockmap`, '/latest.yml.blockmap', '/', '/other.exe', '/%2e%2e/secret', '//latest.yml', `/x/${FILE_NAME}`, '/%E0%A4%A']) {
      assert.equal((await get(feed, missing)).status, 404, missing);
    }
  });

  it('answers 404 to a request that is not a GET, even for a known path', async () => {
    const feed = await feedFor();
    assert.equal((await get(feed, '/latest.yml', { method: 'POST', body: 'x' })).status, 404);
    assert.equal((await get(feed, `/${FILE_NAME}`, { method: 'DELETE' })).status, 404);
  });
});

describe('the address', () => {
  it('is http on 127.0.0.1 and a free port, with no path: the updater adds the update file\'s name', async () => {
    const first = await feedFor();
    const second = await feedFor();
    assert.match(first.url, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
    assert.notEqual(first.url, second.url, 'each feed has its own free port');
  });

  it('is the one address the shell\'s test switch takes, so the feed and the switch agree', async () => {
    const feed = await feedFor();
    const parsed = new URL(feed.url);
    assert.equal(parsed.protocol, 'http:');
    assert.equal(parsed.hostname, '127.0.0.1');
  });
});

describe('closing the feed', () => {
  it('ends open connections, so a client that holds one cannot keep the check waiting', async () => {
    const feed = await feedFor();
    const { port } = new URL(feed.url);
    const socket = net.connect({ host: '127.0.0.1', port: Number(port) });
    // The feed ends the connection by force, which the client may read as a reset.
    socket.on('error', () => undefined);
    await new Promise((resolve) => socket.once('connect', resolve));
    // A request the feed will never finish answering: a request line and no end of the headers.
    socket.write('GET /latest.yml HTTP/1.1\r\nHost: x\r\n');
    const ended = new Promise((resolve) => socket.once('close', resolve));
    await feed.close();
    await ended;
    assert.equal(socket.destroyed, true);
  });

  it('answers no more once closed, and closing twice is no error', async () => {
    const feed = await feedFor();
    await feed.close();
    await assert.rejects(get(feed, '/latest.yml'));
    await feed.close();
  });
});

describe('a file that is not there', () => {
  it('stops the feed from being made, naming the file', async () => {
    const missing = path.join(dir, 'nothing.exe');
    await assert.rejects(serveUpdateFeed({ file: missing, version: '1.20.4', updateFileName: 'latest.yml' }), (error) => error.message.includes(missing));
  });
});
