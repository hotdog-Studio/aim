// The loopback update feed (scripts/update-feed.mjs), over a real server on 127.0.0.1: the packager's own update file with only its version and its file name changed, the program under that name
// whole or by single ranges as GitHub serves it, the next patch it advertises until the program's last byte has been sent, the paths it answers to, the refusals when it starts, and its end. The
// updater's own partial downloader is driven against it in plain Node (no Electron, no program run, nothing from the network).
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { createReadStream, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { URL } from 'node:url';
import { Readable } from 'node:stream';
import { deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { isReleaseVersion, nextPatch, serveUpdateFeed } from './update-feed.mjs';

/** SHA-512 of the three bytes `abc`, from FIPS 180-4's own examples (hex), so the hash under test is not computed by the code that is tested. */
const ABC_SHA512_HEX =
  'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f';
const ABC_SHA512_BASE64 = Buffer.from(ABC_SHA512_HEX, 'hex').toString('base64');

const FILE_NAME = 'AIM-1.20.4-win-x64-setup.exe';
const LINUX_NAME = 'AIM-1.20.4-linux-x86_64.AppImage';
/** The date the packager wrote into the update file (arbitrary: the feed keeps it as it is). */
const RELEASE_DATE = "releaseDate: '2026-12-23T10:11:12.000Z'";

const { AbortController, fetch } = globalThis;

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

const sha512Base64 = (bytes) => createHash('sha512').update(bytes).digest('base64');

/** A file named `name` holding `bytes` in the test's folder. */
function programWith(bytes, name = FILE_NAME) {
  const file = path.join(dir, name);
  writeFileSync(file, bytes);
  return file;
}

/**
 * The update file as the packager writes it, as text. The Windows installer is built without a blockmap: `files[0]` has `url` and `sha512` only. An AppImage carries its blockmap: `files[0]` has `url`,
 * `sha512`, `size` and `blockMapSize`. The two top-level keys `path` and `sha512` and the date are the same in both. `name` is the program's name as the packager knew it.
 */
function packagerText({ version = '1.20.4', name = FILE_NAME, sha512, size, blockMapSize }) {
  return [
    `version: ${version}`,
    'files:',
    `  - url: ${name}`,
    `    sha512: ${sha512}`,
    ...(size === undefined ? [] : [`    size: ${size}`]),
    ...(blockMapSize === undefined ? [] : [`    blockMapSize: ${blockMapSize}`]),
    `path: ${name}`,
    `sha512: ${sha512}`,
    RELEASE_DATE,
    '',
  ].join('\n');
}

/** The packager's update file for `bytes` written beside the program; `change` alters the facts it states (a wrong hash, a wrong size) to make a feed refuse it. */
function updateFileFor(bytes, { updateFileName = 'latest.yml', packagerName = FILE_NAME, linux = updateFileName !== 'latest.yml', blockMapSize = 7, ...change } = {}) {
  const facts = { sha512: sha512Base64(bytes), size: linux ? Buffer.byteLength(bytes) : undefined, blockMapSize: linux ? blockMapSize : undefined, name: packagerName, ...change };
  const file = path.join(dir, `from-the-packager-${updateFileName}`);
  writeFileSync(file, packagerText(facts));
  return file;
}

/**
 * A feed for `version`, over the program holding `bytes` (named `programName`: the name the feed serves it under), with the update file the packager wrote for it, closed after the test. `update` says
 * how the packager's file differs from the program (`change`), or is the path of one to use as it is.
 */
async function feedFor(version = '1.20.4', { updateFileName = 'latest.yml', bytes = 'abc', streamOf, programName = FILE_NAME, packagerName = FILE_NAME, update = {} } = {}) {
  const file = programWith(bytes, programName);
  const updateFile = typeof update === 'string' ? update : updateFileFor(bytes, { updateFileName, packagerName, ...update });
  const feed = await serveUpdateFeed({ file, version, updateFileName, updateFile }, streamOf);
  feeds.push(feed);
  return feed;
}

const get = (feed, pathAndQuery, init) => fetch(`${feed.url}${pathAndQuery}`, init);

/** A source for `streamOf` that gives all its bytes and then holds its end for `ms` before ending: the slow last step of a read stream (it takes one more read to find the end), made certain. */
function holdingItsEnd(ms) {
  return (file, range) =>
    Readable.from(
      (async function* () {
        yield* createReadStream(file, range);
        await pause(ms);
      })(),
      { objectMode: false },
    );
}

/** Waits for the feed to finish with every download it has started (its flip, if any, has happened by then), but not for ever. Asked of the feed, never a pause: a download is over for the client before it is over for the feed. */
const settled = (feed) => bounded(feed.settled(), 'the feed to finish with the download');

/** Waits for `promise`, but not for ever: a feed that sends nothing fails the case saying what it waited for, instead of hanging the runner (which has no timeout of its own). */
async function bounded(promise, what, ms = 10_000) {
  const abort = new AbortController();
  const late = pause(ms, undefined, { signal: abort.signal }).then(() => {
    throw new Error(`${what}: nothing came within ${ms} ms`);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    abort.abort();
    late.catch(() => undefined);
  }
}

describe('the update file the feed answers', () => {
  it('is the packager\'s own Windows file with only the version raised: no size, as the installer is built without a blockmap, and every other line as it was written', async () => {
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
        `path: ${FILE_NAME}`,
        `sha512: ${ABC_SHA512_BASE64}`,
        "releaseDate: '2026-12-23T10:11:12.000Z'",
        '',
      ].join('\n'),
    );
  });

  it('is the packager\'s own Linux file, with the size and the blockMapSize the AppImage carries, the version raised and the file name the feed serves the program under', async () => {
    const bytes = Buffer.alloc(900, 5);
    const feed = await feedFor('1.20.4', { updateFileName: 'latest-linux.yml', bytes, programName: 'AIM-1.20.5-linux-x86_64.AppImage', packagerName: LINUX_NAME, update: { blockMapSize: 123 } });
    const text = await (await get(feed, '/latest-linux.yml')).text();
    assert.equal(
      text,
      [
        'version: 1.20.5',
        'files:',
        '  - url: AIM-1.20.5-linux-x86_64.AppImage',
        `    sha512: ${sha512Base64(bytes)}`,
        '    size: 900',
        '    blockMapSize: 123',
        'path: AIM-1.20.5-linux-x86_64.AppImage',
        `sha512: ${sha512Base64(bytes)}`,
        "releaseDate: '2026-12-23T10:11:12.000Z'",
        '',
      ].join('\n'),
    );
  });

  it('keeps every other field, value and key order of what the packager wrote (a key this feed has never heard of, a quoted value, the date)', async () => {
    const written = ['version: 1.20.4', 'files:', `  - url: ${FILE_NAME}`, `    sha512: ${ABC_SHA512_BASE64}`, '    size: 3', '    blockMapSize: 9', '    extra: "kept as is"', `path: ${FILE_NAME}`, `sha512: ${ABC_SHA512_BASE64}`, 'releaseName: \'1.20.4 \'', RELEASE_DATE, ''].join('\n');
    const update = path.join(dir, 'written.yml');
    writeFileSync(update, written);
    const feed = await feedFor('1.20.4', { update });
    assert.equal(await (await get(feed, '/latest.yml')).text(), written.replace('version: 1.20.4', 'version: 1.20.5'));
  });

  it('keeps the line endings of what the packager wrote: a file with CRLF line ends is served with CRLF on every line, the three rewritten ones too, and every other byte as it was', async () => {
    const bytes = Buffer.alloc(900, 5);
    const served = 'AIM-1.20.5-linux-x86_64.AppImage';
    const written = packagerText({ name: LINUX_NAME, sha512: sha512Base64(bytes), size: 900, blockMapSize: 123 }).replaceAll('\n', '\r\n');
    const update = path.join(dir, 'crlf.yml');
    writeFileSync(update, written);
    const feed = await feedFor('1.20.4', { updateFileName: 'latest-linux.yml', bytes, programName: served, packagerName: LINUX_NAME, update });
    const text = await (await get(feed, '/latest-linux.yml')).text();
    assert.equal(text, written.replace('version: 1.20.4\r\n', 'version: 1.20.5\r\n').replaceAll(LINUX_NAME, served));
    assert.equal(text.split('\n').length, text.split('\r\n').length, 'every line end is a CRLF');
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
    await assert.rejects(serveUpdateFeed({ file: programWith('abc'), version: '1.20.4-rc.1', updateFileName: 'latest.yml', updateFile: updateFileFor('abc') }), /not a release version/);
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
    const feed = await feedFor('1.20.4', { streamOf: holdingItsEnd(200) });
    assert.ok((await (await get(feed, '/latest.yml')).text()).startsWith('version: 1.20.5\n'));
    assert.ok((await (await get(feed, '/latest.yml')).text()).startsWith('version: 1.20.5\n'), 'asking again changes nothing');
    await (await get(feed, `/${FILE_NAME}`)).arrayBuffer();
    await settled(feed);
    const after = await (await get(feed, '/latest.yml')).text();
    assert.ok(after.startsWith('version: 1.20.4\n'), after);
    // Only the version moves: the file the update file names is the same one.
    assert.ok(after.includes(`path: ${FILE_NAME}`) && after.includes(`sha512: ${ABC_SHA512_BASE64}`));
  });

  it('still sends the file when it is asked for again, and says the running version for good', async () => {
    const feed = await feedFor('1.20.4', { streamOf: holdingItsEnd(200) });
    await (await get(feed, `/${FILE_NAME}`)).arrayBuffer();
    const again = await get(feed, `/${FILE_NAME}`);
    assert.equal(Buffer.from(await again.arrayBuffer()).toString(), 'abc');
    await settled(feed);
    assert.ok((await (await get(feed, '/latest.yml')).text()).startsWith('version: 1.20.4\n'));
  });

  it('counts only a file sent whole: a download cut off half-way leaves the next patch advertised, and its stream is closed (no descriptor is kept per aborted request)', async () => {
    const streams = [];
    const streamOf = (file, range) => {
      const stream = createReadStream(file, { ...range, highWaterMark: 64 * 1024 });
      streams.push(stream);
      return stream;
    };
    const feed = await feedFor('1.20.4', { bytes: Buffer.alloc(60_000_000, 9), streamOf });
    const { port } = new URL(feed.url);
    const socket = net.connect({ host: '127.0.0.1', port: Number(port) });
    socket.on('error', () => undefined);
    await bounded(new Promise((resolve) => socket.once('connect', resolve)), 'the connection to the feed');
    socket.write(`GET /${FILE_NAME} HTTP/1.1\r\nHost: x\r\n\r\n`);
    await bounded(new Promise((resolve) => socket.once('data', resolve)), 'the first bytes of the download');
    // The feed opens the file before it writes the first byte, so the stream exists once data has come: wait on its own close event, never on a clock (a feed that kept it open would hang here until the runner's timeout).
    assert.equal(streams.length, 1, 'the feed opened the file for the request');
    const closed = new Promise((resolve) => streams[0].once('close', resolve));
    socket.destroy();
    await bounded(closed, 'the close of the aborted request\'s read stream');
    assert.equal(streams[0].destroyed, true, 'the read stream of the aborted request is closed');
    await settled(feed);
    assert.ok((await (await get(feed, '/latest.yml')).text()).startsWith('version: 1.20.5\n'), 'a cut-off download is not a file sent');
    await (await get(feed, `/${FILE_NAME}`)).arrayBuffer();
    await settled(feed);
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
    await bounded(new Promise((resolve) => socket.once('connect', resolve)), 'the connection to the feed');
    // A request the feed will never finish answering: a request line and no end of the headers.
    socket.write('GET /latest.yml HTTP/1.1\r\nHost: x\r\n');
    const ended = new Promise((resolve) => socket.once('close', resolve));
    await feed.close();
    await bounded(ended, 'the end of the held connection');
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
    await assert.rejects(serveUpdateFeed({ file: missing, version: '1.20.4', updateFileName: 'latest.yml', updateFile: updateFileFor('abc') }), (error) => error.message.includes(missing));
  });
});

describe('what the feed refuses to start with (nothing listens, and the message names the cause)', () => {
  /** Starts a feed over the program `abc`; one that starts is closed after the test. */
  const start = async (extra) => {
    const updateFile = 'updateFile' in extra ? extra.updateFile : updateFileFor('abc');
    const feed = await serveUpdateFeed({ file: programWith('abc'), version: '1.20.4', updateFileName: 'latest.yml', updateFile });
    feeds.push(feed);
    return feed;
  };

  it('an update file that is not there, naming it and saying the packager writes it beside the program', async () => {
    const missing = path.join(dir, 'latest.yml');
    await assert.rejects(start({ updateFile: missing }), (error) => error.message.includes(missing) && /packager writes it beside the program/.test(error.message));
  });

  it('an update file whose sha512 is not the program\'s, in the files list or at the top: a feed that advertises a file it does not serve proves nothing', async () => {
    const other = sha512Base64('abd');
    await assert.rejects(start({ updateFile: updateFileFor('abc', { sha512: other }) }), /files\[0\]\.sha512 is .*, the program's is /);
    const topOnly = path.join(dir, 'top-only.yml');
    writeFileSync(topOnly, packagerText({ sha512: ABC_SHA512_BASE64 }).replace(/\nsha512: .*\n/, `\nsha512: ${other}\n`));
    await assert.rejects(start({ updateFile: topOnly }), /sha512 is .*, the program's is /);
  });

  it('an update file with a size that is not the program\'s (where it has one), and not one with no size', async () => {
    await assert.rejects(start({ updateFile: updateFileFor('abc', { updateFileName: 'latest-linux.yml', size: 4 }) }), /files\[0\]\.size is 4, the program is 3 bytes/);
    const feed = await start({ updateFile: updateFileFor('abc') });
    assert.match(feed.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it('an update file that is not one the packager wrote: no version, no files entry with a url, or no path', async () => {
    for (const [text, why] of [
      ['files:\n  - url: a\n    sha512: x\npath: a\n', /no version/],
      ['version: 1.20.4\npath: a\nsha512: x\n', /no files entry with a url/],
      ['version: 1.20.4\nfiles:\n  - url: a\n    sha512: x\nsha512: x\n', /no path/],
    ]) {
      const bad = path.join(dir, 'bad.yml');
      writeFileSync(bad, text);
      await assert.rejects(start({ updateFile: bad }), why);
    }
  });

  it('a feed given no update file at all', async () => {
    await assert.rejects(start({ updateFile: undefined }), /update file/);
  });
});

describe('the program by single ranges, as GitHub serves them', () => {
  const BYTES = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz'); // 36 bytes
  const range = (feed, value) => get(feed, `/${FILE_NAME}`, { headers: { Range: value } });

  it('says it takes ranges on every whole answer: the program and the update file', async () => {
    const feed = await feedFor('1.20.4', { bytes: BYTES });
    assert.equal((await get(feed, `/${FILE_NAME}`)).headers.get('accept-ranges'), 'bytes');
    assert.equal((await get(feed, '/latest.yml')).headers.get('accept-ranges'), 'bytes');
  });

  it('answers a range of the form a-b with 206, its Content-Range, its exact length and exactly those bytes', async () => {
    const feed = await feedFor('1.20.4', { bytes: BYTES });
    const answer = await range(feed, 'bytes=5-9');
    assert.equal(answer.status, 206);
    assert.equal(answer.headers.get('content-range'), 'bytes 5-9/36');
    assert.equal(answer.headers.get('content-length'), '5');
    assert.equal(answer.headers.get('accept-ranges'), 'bytes');
    assert.equal(Buffer.from(await answer.arrayBuffer()).toString(), '56789');
  });

  it('answers an open ended range (a-) to the end, and a suffix range (-n) the last n bytes', async () => {
    const feed = await feedFor('1.20.4', { bytes: BYTES });
    const open = await range(feed, 'bytes=30-');
    assert.equal(open.status, 206);
    assert.equal(open.headers.get('content-range'), 'bytes 30-35/36');
    assert.equal(Buffer.from(await open.arrayBuffer()).toString(), 'uvwxyz');
    const suffix = await range(feed, 'bytes=-4');
    assert.equal(suffix.status, 206);
    assert.equal(suffix.headers.get('content-range'), 'bytes 32-35/36');
    assert.equal(suffix.headers.get('content-length'), '4');
    assert.equal(Buffer.from(await suffix.arrayBuffer()).toString(), 'wxyz');
  });

  it('clips an end past the last byte to it, and a suffix longer than the program to the whole of it, as 206', async () => {
    const feed = await feedFor('1.20.4', { bytes: BYTES });
    const clipped = await range(feed, 'bytes=30-999');
    assert.equal(clipped.status, 206);
    assert.equal(clipped.headers.get('content-range'), 'bytes 30-35/36');
    const long = await range(feed, 'bytes=-999');
    assert.equal(long.status, 206);
    assert.equal(long.headers.get('content-range'), 'bytes 0-35/36');
    assert.equal(Buffer.from(await long.arrayBuffer()).toString(), BYTES.toString());
  });

  it('is read the way the updater\'s downloader reads the tail: size - (blockMapSize + 4) to size - 1', async () => {
    const feed = await feedFor('1.20.4', { bytes: BYTES });
    const blockMapSize = 10;
    const answer = await range(feed, `bytes=${36 - (blockMapSize + 4)}-${36 - 1}`);
    assert.equal(answer.status, 206);
    assert.equal(answer.headers.get('content-range'), 'bytes 22-35/36');
    assert.equal(Buffer.from(await answer.arrayBuffer()).toString(), BYTES.subarray(22).toString());
  });

  it('reads the unit of a Range in any case, as RFC 9110 has it', async () => {
    const feed = await feedFor('1.20.4', { bytes: BYTES });
    for (const value of ['BYTES=5-9', 'Bytes=5-9']) {
      const answer = await range(feed, value);
      assert.equal(answer.status, 206, value);
      assert.equal(answer.headers.get('content-range'), 'bytes 5-9/36', value);
      assert.equal(Buffer.from(await answer.arrayBuffer()).toString(), '56789', value);
    }
  });

  it('answers 416 with Content-Range bytes */0 to any range of a program with no bytes in it, a suffix too', async () => {
    const feed = await feedFor('1.20.4', { bytes: '' });
    for (const value of ['bytes=0-', 'bytes=0-0', 'bytes=-5']) {
      const answer = await range(feed, value);
      assert.equal(answer.status, 416, value);
      assert.equal(answer.headers.get('content-range'), 'bytes */0', value);
      await answer.arrayBuffer();
    }
  });

  it('answers 416 with Content-Range bytes */size to a range that cannot be met: it starts past the end, a suffix of nothing', async () => {
    const feed = await feedFor('1.20.4', { bytes: BYTES });
    for (const value of ['bytes=36-', 'bytes=40-50', 'bytes=-0']) {
      const answer = await range(feed, value);
      assert.equal(answer.status, 416, value);
      assert.equal(answer.headers.get('content-range'), 'bytes */36', value);
      await answer.arrayBuffer();
    }
  });

  it('answers a request for several ranges with the whole file and 200, as a server without multipart does, and ignores a range it cannot read the same way', async () => {
    const feed = await feedFor('1.20.4', { bytes: BYTES });
    for (const value of ['bytes=0-3,10-12', 'bytes=abc', 'items=0-3', 'bytes=9-3', 'bytes=']) {
      const answer = await range(feed, value);
      assert.equal(answer.status, 200, value);
      assert.equal(answer.headers.get('content-range'), null, value);
      assert.equal(Buffer.from(await answer.arrayBuffer()).toString(), BYTES.toString(), value);
    }
  });

  it('still answers 404 to the other methods and paths, the blockmap and the root', async () => {
    const feed = await feedFor('1.20.4', { bytes: BYTES });
    assert.equal((await get(feed, `/${FILE_NAME}`, { method: 'HEAD' })).status, 404);
    assert.equal((await get(feed, `/${FILE_NAME}.blockmap`, { headers: { Range: 'bytes=0-3' } })).status, 404);
    assert.equal((await get(feed, '/', { headers: { Range: 'bytes=0-3' } })).status, 404);
  });
});

describe('when the feed stops offering the update', () => {
  const BYTES = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');
  /** The version line the feed offers once it has finished with every download so far. */
  const advertised = async (feed) => {
    await settled(feed);
    return (await (await get(feed, '/latest.yml')).text()).split('\n')[0];
  };
  const slow = { bytes: BYTES, streamOf: holdingItsEnd(200) };
  const ranged = async (feed, value) => (await get(feed, `/${FILE_NAME}`, { headers: { Range: value } })).arrayBuffer();

  it('keeps offering it through a range that does not reach the last byte (a changed block in the middle)', async () => {
    const feed = await feedFor('1.20.4', slow);
    await ranged(feed, 'bytes=0-9');
    await ranged(feed, 'bytes=10-20');
    assert.equal(await advertised(feed), 'version: 1.20.5');
  });

  it('stops offering it once a range that ends at the last byte has been sent whole: the partial download\'s read of the blockmap at the tail, which may be its only request', async () => {
    const feed = await feedFor('1.20.4', slow);
    assert.equal(await advertised(feed), 'version: 1.20.5');
    await ranged(feed, 'bytes=22-35');
    assert.equal(await advertised(feed), 'version: 1.20.4');
  });

  it('stops offering it after the whole download, as before, and after a request for several ranges (the whole file)', async () => {
    const whole = await feedFor('1.20.4', slow);
    await (await get(whole, `/${FILE_NAME}`)).arrayBuffer();
    assert.equal(await advertised(whole), 'version: 1.20.4');
    const several = await feedFor('1.20.4', slow);
    await ranged(several, 'bytes=0-3,10-12');
    assert.equal(await advertised(several), 'version: 1.20.4');
  });

  it('does not stop offering it for a range that was cut off, or one that could not be met', async () => {
    const streams = [];
    const streamOf = (file, range) => {
      const stream = createReadStream(file, { ...range, highWaterMark: 64 * 1024 });
      streams.push(stream);
      return stream;
    };
    const feed = await feedFor('1.20.4', { bytes: Buffer.alloc(60_000_000, 9), streamOf });
    await ranged(feed, 'bytes=60000000-');
    const { port } = new URL(feed.url);
    const socket = net.connect({ host: '127.0.0.1', port: Number(port) });
    socket.on('error', () => undefined);
    await bounded(new Promise((resolve) => socket.once('connect', resolve)), 'the connection to the feed');
    socket.write(`GET /${FILE_NAME} HTTP/1.1\r\nHost: x\r\nRange: bytes=1000-\r\n\r\n`);
    await bounded(new Promise((resolve) => socket.once('data', resolve)), 'the first bytes of the range');
    socket.destroy();
    await settled(feed);
    assert.equal(streams[0]?.destroyed, true, 'the stream of the cut-off range is closed');
    assert.equal(await advertised(feed), 'version: 1.20.5');
  });
});

describe('the updater\'s own partial downloader, run against the feed in plain Node', () => {
  const fromDesktop = createRequire(path.join(import.meta.dirname, '..', 'apps', 'desktop', 'package.json'));
  const updaterDir = path.dirname(fromDesktop.resolve('electron-updater/package.json'));
  const fromUpdater = createRequire(path.join(updaterDir, 'package.json'));
  const { FileWithEmbeddedBlockMapDifferentialDownloader } = fromUpdater('./out/differentialDownloader/FileWithEmbeddedBlockMapDifferentialDownloader.js');
  const { HttpExecutor } = fromUpdater('builder-util-runtime');

  /** The updater's HTTP executor over Node's own http (Electron's net is what it uses in the app); it records each request's Range header. */
  class NodeExecutor extends HttpExecutor {
    constructor(seen) {
      super();
      this.seen = seen;
    }

    createRequest(options, callback) {
      this.seen.push(options.headers?.range);
      return http.request(options, callback);
    }
  }

  const BLOCK = 1000;
  const sha256Base64 = (bytes) => createHash('sha256').update(bytes).digest('base64');

  /** A file as the packager builds an AppImage: the blocks, then the blockmap (deflated) and its length in four bytes. The packager's `blockMapSize` is the deflated length. */
  function withEmbeddedBlockMap(blocks) {
    const map = { version: '2', files: [{ name: 'file', offset: 0, checksums: blocks.map(sha256Base64), sizes: blocks.map((block) => block.length) }] };
    const deflated = deflateRawSync(Buffer.from(JSON.stringify(map)));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(deflated.length);
    return { bytes: Buffer.concat([...blocks, deflated, length]), blockMapSize: deflated.length };
  }

  const blocksOf = (...fills) => fills.map((fill) => Buffer.alloc(BLOCK, fill));
  const logger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };

  /** Runs the downloader as the updater runs it for an AppImage: the new file's info from the update file the feed served, the old file on disk, the new file's name from that update file. */
  async function download({ oldBlocks, newBlocks }) {
    const next = withEmbeddedBlockMap(newBlocks);
    const old = withEmbeddedBlockMap(oldBlocks);
    const oldFile = path.join(dir, 'old.AppImage');
    const newFile = path.join(dir, 'downloaded.AppImage');
    writeFileSync(oldFile, old.bytes);
    const servedAs = 'AIM-1.20.5-linux-x86_64.AppImage';
    const feed = await feedFor('1.20.4', { updateFileName: 'latest-linux.yml', bytes: next.bytes, streamOf: holdingItsEnd(200), programName: servedAs, packagerName: LINUX_NAME, update: { blockMapSize: next.blockMapSize } });
    const text = await (await get(feed, '/latest-linux.yml')).text();
    const field = (key) => new RegExp(String.raw`^\s+(?:- )?${key}: (.+)$`, 'm').exec(text)?.[1];
    const info = { url: field('url'), sha512: field('sha512'), size: Number(field('size')), blockMapSize: Number(field('blockMapSize')) };
    const seen = [];
    const downloader = new FileWithEmbeddedBlockMapDifferentialDownloader(info, new NodeExecutor(seen), {
      newUrl: new URL(`${feed.url}/${info.url}`),
      oldFile,
      logger,
      newFile,
      isUseMultipleRangeRequest: false,
      requestHeaders: {},
    });
    await downloader.download();
    return { feed, seen, result: readFileSync(newFile), next, text };
  }

  it('reads the blockmap at the tail by one range when no block has changed, builds the same file from the old one, and the feed then offers nothing newer', async () => {
    const same = blocksOf(1, 2, 3, 4);
    const { feed, seen, result, next } = await download({ oldBlocks: same, newBlocks: same });
    assert.deepEqual(seen, [`bytes=${next.bytes.length - (next.blockMapSize + 4)}-${next.bytes.length - 1}`]);
    assert.equal(sha512Base64(result), sha512Base64(next.bytes));
    await settled(feed);
    assert.equal((await (await get(feed, '/latest-linux.yml')).text()).split('\n')[0], 'version: 1.20.4');
  });

  it('then asks for each changed block by one single range, copies the rest from the old file, and ends with the whole new file, byte for byte', async () => {
    const { seen, result, next } = await download({ oldBlocks: blocksOf(1, 2, 9, 4), newBlocks: blocksOf(1, 2, 3, 4) });
    assert.equal(seen.length, 2, `the tail and one changed block: ${seen.join(' ')}`);
    assert.equal(seen[1], `bytes=${2 * BLOCK}-${3 * BLOCK - 1}`);
    assert.equal(result.length, next.bytes.length);
    assert.equal(sha512Base64(result), sha512Base64(next.bytes));
  });

  it('is served the file under the name the update file names, which is the name the feed serves the program under', async () => {
    const { text } = await download({ oldBlocks: blocksOf(1, 2), newBlocks: blocksOf(1, 2) });
    assert.match(text, /^ {2}- url: AIM-1\.20\.5-linux-x86_64\.AppImage$/m);
    assert.match(text, /^path: AIM-1\.20\.5-linux-x86_64\.AppImage$/m);
  });
});
