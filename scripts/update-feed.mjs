// scripts/update-feed.mjs — a loopback update feed for the build's desktop checks: the stand-in for the GitHub release the app reads its updates from.
//
// The check starts AIM with `AIM_UPDATE_FEED` set to this feed's address, and AIM (apps/desktop/src/updates.ts) asks it for the update file as electron-updater's generic provider does:
// `<address>/<update file's name>`, with a `?noCache=...` after it. The feed answers with the update file the packager wrote beside the program (`latest.yml` beside the Windows installer,
// `latest-linux.yml` or `latest-linux-arm64.yml` beside the AppImage), with two things changed and nothing else: `version` is one patch above the running version, so the updater finds an update to
// take, and the file name in `files[0].url` and in `path` is the name the feed serves the program under (the Linux check serves a copy named for the next version). Every other line, value and the key
// order stay as the packager wrote them: `sha512`, `size` and `blockMapSize` where it wrote them, `releaseDate`. So what the updater reads here is what it reads from a release, and a download that works
// against this feed works against GitHub.
//
// The feed refuses to start, before anything listens, when the update file is not there or when its `sha512` (or its `size`, where it has one) is not the program's: a feed that advertises a file it
// does not serve proves nothing. The few lines it rewrites are found by their line, not by reading the file as YAML (the packager's forms are short and fixed, and the tests hold them).
//
// What it answers, and nothing else (every other path, and every method but GET, is a 404; a `.blockmap` request too: the AppImage carries its blockmap inside itself, and the Windows installer has none):
//   /<update file's name>      the update file, as above
//   /<program's file name>     the program, as GitHub serves a release file: whole (200, `Accept-Ranges: bytes`), or one range of it (206 with `Content-Range` and the exact length) for `Range: bytes=a-b`,
//                              `a-` or `-n`; a range that starts past the end is a 416 with `Content-Range: bytes */size`. A request for several ranges at once is answered with the whole file and a 200, as a server
//                              without multipart answers it (the updater asks for one range at a time from GitHub, and so from here). A Range it cannot read is ignored the same way.
// It listens on 127.0.0.1 only, on a free port.
//
// When the feed stops offering the update: after a response that reached the program's last byte has ended whole (a 200 of the whole file, or a 206 whose end is the last byte and which finished), the
// feed advertises the running version itself, so the AIM the update starts finds nothing newer and the update does not run again. That rule serves both ways a program is fetched. A whole download (always on
// Windows; on Linux when the partial one fails) ends on the last byte. A partial download (the AppImage's) first reads the blockmap from the tail of the file, a range that ends on the last byte, and then asks
// for the changed blocks. When the update file names the same bytes as the file the app runs, as the Linux check's does, the tail is the only range, and it is enough. Nothing before the download can see
// the flip, because nothing before the download has asked for the program. It is also safe for the download that causes it: electron-updater keeps the update file it read until the program is restarted
// (it does not read it again between the download's start and its end), and AIM checks again only every six hours and not at all while an update waits to be installed (apps/desktop/src/updates.ts).
// A response the client cut off, or one that did not reach the last byte (a changed block in the middle), is not a download that is over: the feed goes on offering the update, and a stream of such a
// response is closed at once.
//
// The flip comes a little after the client has the last byte: the response ends when the read stream has found the end of the file, and its `close` follows. A caller that has just finished a download
// in the same process (a test) and then asks for the update file must wait for that, so `settled()` resolves once no response for the program is open. It is counted from the moment the response starts,
// before the client has any byte of it, so a client that has the whole body always finds it counted.
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** A release version, three whole numbers: what the updater compares and the feed can raise by one patch. */
const RELEASE_VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

/** Is `version` a release version, three whole numbers: one the feed can raise by a patch? */
export const isReleaseVersion = (version) => RELEASE_VERSION.test(version);

/** The version one patch above `version` (`1.20.4` gives `1.20.5`); a version that is not three whole numbers has none. */
export function nextPatch(version) {
  const parts = RELEASE_VERSION.exec(version);
  if (parts === null) throw new Error(`'${version}' is not a release version (three whole numbers, like 1.20.4): the feed advertises the next patch of one`);
  return `${parts[1]}.${parts[2]}.${Number(parts[3]) + 1}`;
}

/** The SHA-512 of a file, in base64: the form an update file states it in. One stream, nothing held. */
async function sha512Of(file) {
  const hash = createHash('sha512');
  await pipeline(
    createReadStream(file),
    new Writable({
      write(chunk, _encoding, done) {
        hash.update(chunk);
        done();
      },
    }),
  );
  return hash.digest('base64');
}

/** A value as a YAML scalar: plain when it is made of file-name characters only, else a double-quoted string (JSON's form is YAML's). */
const scalar = (value) => (/^[\w.-]+$/.test(value) ? value : JSON.stringify(value));

/** The path a request asks for, without the query string and with its escapes read; undefined for an escape that cannot be read. */
function pathOf(url) {
  try {
    return decodeURIComponent((url ?? '').split('?', 1)[0]);
  } catch {
    return undefined;
  }
}

/** A line's value after its key (`sha512: 'abc'` gives `abc`): trimmed, the quotes of a quoted value taken off. */
function valueOf(line) {
  const value = line.slice(line.indexOf(':') + 1).trim();
  return /^(['"]).*\1$/.test(value) ? value.slice(1, -1) : value;
}

/** The index of the first line of `lines` from `from` that `test` accepts, or -1. */
const findLine = (lines, test, from = 0) => {
  for (let i = from; i < lines.length; i += 1) if (test(lines[i])) return i;
  return -1;
};

/**
 * The packager's update file, read for what the feed rewrites and checks, as `{ textFor(version), facts }`: `textFor` is the file as written with the version and the program's name replaced (those three
 * lines only, each keeping its own indent, key and line ending), `facts` the values to check against the program. Throws, saying what is missing, for a file that does not have the lines.
 */
function readUpdateFile(text, updateFile, name) {
  const lines = text.split('\n');
  const versionAt = findLine(lines, (line) => line.startsWith('version:'));
  const urlAt = findLine(lines, (line) => /^\s+- url:/.test(line));
  const pathAt = findLine(lines, (line) => line.startsWith('path:'));
  const topSha512At = findLine(lines, (line) => line.startsWith('sha512:'));
  if (versionAt < 0) throw new Error(`The update file ${updateFile} has no version line: it is not one the packager wrote`);
  if (urlAt < 0) throw new Error(`The update file ${updateFile} has no files entry with a url: it is not one the packager wrote`);
  if (pathAt < 0) throw new Error(`The update file ${updateFile} has no path line: it is not one the packager wrote`);
  // The first files entry: the lines under its `- url:` that are indented and not another entry.
  const entry = {};
  for (let i = urlAt + 1; i < lines.length && /^\s+\S/.test(lines[i]) && !/^\s+- /.test(lines[i]); i += 1) entry[lines[i].trim().split(':', 1)[0]] = valueOf(lines[i]);
  const eol = (line) => (line.endsWith('\r') ? '\r' : '');
  const facts = { entrySha512: entry.sha512, entrySize: entry.size === undefined ? undefined : Number(entry.size), topSha512: topSha512At < 0 ? undefined : valueOf(lines[topSha512At]) };
  const textFor = (version) => {
    const out = [...lines];
    out[versionAt] = `version: ${version}${eol(lines[versionAt])}`;
    out[urlAt] = `${lines[urlAt].slice(0, lines[urlAt].indexOf('url:') + 4)} ${scalar(name)}${eol(lines[urlAt])}`;
    out[pathAt] = `path: ${scalar(name)}${eol(lines[pathAt])}`;
    return out.join('\n');
  };
  return { textFor, facts };
}

/** Refuses an update file whose hash or size is not the program's, naming what it states and what the program is. */
function checkAgainstProgram({ entrySha512, entrySize, topSha512 }, updateFile, program) {
  if (entrySha512 !== program.sha512) throw new Error(`The update file ${updateFile} says files[0].sha512 is ${entrySha512}, the program's is ${program.sha512}`);
  if (topSha512 !== program.sha512) throw new Error(`The update file ${updateFile} says its top-level sha512 is ${topSha512}, the program's is ${program.sha512}`);
  if (entrySize !== undefined && entrySize !== program.size) throw new Error(`The update file ${updateFile} says files[0].size is ${entrySize}, the program is ${program.size} bytes`);
}

/** The text of the packager's update file, or a refusal that says where the packager writes it. */
async function readUpdateText(updateFile) {
  if (typeof updateFile !== 'string' || updateFile === '') throw new Error('The feed needs the update file the packager wrote beside the program (updateFile), and was given none');
  try {
    return await readFile(updateFile, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') throw new Error(`The update file ${updateFile} is not there: the packager writes it beside the program`, { cause: e });
    throw e;
  }
}

/** One range of `Range: bytes=a-b`, `a-` or `-n`: what a request for the program asks of `size` bytes. `whole` for no Range, several ranges, or one that cannot be read; `unsatisfiable` for one past the end. */
const SINGLE_RANGE = /^bytes=(\d*)-(\d*)$/i; // the unit is read in any case (RFC 9110)
function rangeOf(header, size) {
  const parts = SINGLE_RANGE.exec(header ?? '');
  if (parts === null || (parts[1] === '' && parts[2] === '')) return { kind: 'whole' };
  if (size === 0) return { kind: 'unsatisfiable' }; // no byte of a program with none in it can be asked for
  if (parts[1] === '') {
    const wanted = Number(parts[2]);
    return wanted === 0 ? { kind: 'unsatisfiable' } : { kind: 'range', start: Math.max(0, size - wanted), end: size - 1 };
  }
  const start = Number(parts[1]);
  if (parts[2] !== '' && Number(parts[2]) < start) return { kind: 'whole' };
  if (start >= size) return { kind: 'unsatisfiable' };
  return { kind: 'range', start, end: parts[2] === '' ? size - 1 : Math.min(Number(parts[2]), size - 1) };
}

/**
 * Starts the feed over `file` (the program the update installs) and resolves with `{ url, close() }`: `url` is the address to give AIM as `AIM_UPDATE_FEED` (`http://127.0.0.1:<port>`, no path),
 * `close()` ends the server and every open connection; `settled()` resolves once no response for the program is open (the flip, when there is one, has happened by then). `version` is the version the running AIM is. `updateFileName` is the file the updater asks for (`latest.yml` on Windows, `latest-linux.yml` or
 * `latest-linux-arm64.yml` on Linux) and `updateFile` the path of the one the packager wrote. A program or update file that is not there, an update file that does not state the program's hash (or size),
 * or a `version` that is not three whole numbers, rejects before anything listens. `streamOf(file, range)` opens the program (the whole of it when `range` is undefined, else `{ start, end }`, inclusive)
 * for a download (for tests).
 * @param {{ file: string, version: string, updateFileName: string, updateFile: string }} o
 * @param {(file: string, range?: { start: number, end: number }) => import('node:stream').Readable} [streamOf]
 * @returns {Promise<{ url: string, close(): Promise<void>, settled(): Promise<void> }>}
 */
export async function serveUpdateFeed({ file, version, updateFileName, updateFile }, streamOf = createReadStream) {
  const next = nextPatch(version);
  const name = path.basename(file);
  const text = await readUpdateText(updateFile);
  const { size } = await stat(file);
  const program = { sha512: await sha512Of(file), size };
  const { textFor, facts } = readUpdateFile(text, updateFile, name);
  checkAgainstProgram(facts, updateFile, program);
  /** Set once a response that reached the program's last byte has ended whole: from then on the feed advertises the version that runs. */
  let reachedEnd = false;
  /** The responses for the program that have started and not yet closed, and the callers waiting for there to be none. */
  let open = 0;
  let waiting = [];
  const responseClosed = () => {
    open -= 1;
    if (open > 0) return;
    for (const resolve of waiting) resolve();
    waiting = [];
  };

  const sendUpdateFile = (res) => {
    const body = Buffer.from(textFor(reachedEnd ? version : next));
    res.writeHead(200, { 'Content-Type': 'text/yaml; charset=utf-8', 'Content-Length': body.length, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' });
    res.end(body);
  };

  const sendProgram = (req, res) => {
    const asked = rangeOf(req.headers.range, size);
    if (asked.kind === 'unsatisfiable') {
      res.writeHead(416, { 'Content-Range': `bytes */${size}`, 'Content-Length': 0 });
      res.end();
      return;
    }
    const headers = { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes' };
    const range = asked.kind === 'range' ? { start: asked.start, end: asked.end } : undefined;
    const last = range?.end ?? size - 1;
    if (range === undefined) res.writeHead(200, { ...headers, 'Content-Length': size });
    else res.writeHead(206, { ...headers, 'Content-Length': range.end - range.start + 1, 'Content-Range': `bytes ${range.start}-${range.end}/${size}` });
    const source = range === undefined ? streamOf(file) : streamOf(file, range);
    open += 1;
    // `finish` comes when the whole body has gone to the connection, `close` when the response is over whichever way: a client that gave up half way has no `finish`, does not count as having been served, and
    // its read stream is destroyed (pipe leaves it open when the destination closes first). The limit of this: `finish` means the last bytes were handed to the operating system, not that the client read them,
    // so a client that took the last of the body and then failed to read it counts as served. That is safe here: electron-updater checks the SHA-512 of what it received before it installs anything (a
    // damaged download is refused, never installed), and the install check proves that the install happened apart from the feed, by what the installer did and what AIM logged.
    let finished = false;
    res.on('finish', () => {
      finished = true;
    });
    res.on('close', () => {
      if (!finished) source.destroy();
      else if (last === size - 1) reachedEnd = true;
      responseClosed();
    });
    source.on('error', () => res.destroy()).pipe(res);
  };

  const server = http.createServer((req, res) => {
    const route = req.method === 'GET' ? pathOf(req.url) : undefined;
    if (route === `/${updateFileName}`) {
      sendUpdateFile(res);
    } else if (route === `/${name}`) {
      sendProgram(req, res);
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found\n');
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve); // NOSONAR S1313: loopback only
  });
  const { port } = server.address();
  let closed;
  return {
    url: `http://127.0.0.1:${port}`, // NOSONAR S1313: loopback only
    close() {
      closed ??= new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      return closed;
    },
    settled: () => (open === 0 ? Promise.resolve() : new Promise((resolve) => waiting.push(resolve))),
  };
}
