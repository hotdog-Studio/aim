// scripts/update-feed.mjs — a loopback update feed for the install check: the stand-in for the GitHub release the app reads its updates from.
//
// The install check starts AIM with `AIM_UPDATE_FEED` set to this feed's address, and AIM (apps/desktop/src/updates.ts) asks it for the update file as electron-updater's generic
// provider does: `<address>/<update file's name>`, with a `?noCache=...` after it. The feed answers with the update file of the build's own installer, but advertises a version one patch
// higher than the one that is installed, so the updater finds an update to take; then it sends the installer. After the installer has been sent whole, the feed advertises the running
// version itself (the file is served once), so the AIM that the update starts finds nothing newer and the update does not run again.
//
// What it answers, and nothing else (every other path, and every method but GET, is a 404; a `.blockmap` request too, which makes the updater download the whole file):
//   /<update file's name>      the update file, in the form electron-builder writes it: `version`, `files` (one entry: `url`, `sha512`, `size`), `path`, `sha512` (base64), `releaseDate`
//   /<installer's file name>   the installer
// It listens on 127.0.0.1 only, on a free port.
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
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

/**
 * The update file as electron-builder writes it for an installer. `version` is the one it advertises; the rest names the installer. The date is the file's, so the same file always makes the same text.
 */
function updateFileText({ version, name, sha512, size, releasedAt }) {
  return [
    `version: ${version}`,
    'files:',
    `  - url: ${scalar(name)}`,
    `    sha512: ${sha512}`,
    `    size: ${size}`,
    `path: ${scalar(name)}`,
    `sha512: ${sha512}`,
    `releaseDate: '${releasedAt.toISOString()}'`,
    '',
  ].join('\n');
}

/**
 * Starts the feed over `file` (the installer the update installs) and resolves with `{ url, close() }`: `url` is the address to give AIM as `AIM_UPDATE_FEED` (`http://127.0.0.1:<port>`, no path),
 * `close()` ends the server and every open connection. `version` is the version the installer is: the running AIM's own. `updateFileName` is the file the updater asks for (`latest.yml` on Windows,
 * `latest-linux.yml` or `latest-linux-arm64.yml` on Linux). A file that is not there, or a `version` that is not three whole numbers, rejects before anything listens. `streamOf` opens the file for a
 * download (for tests). A download counts as sent only when the whole body was handed to the connection and the response ended; one the client cut off is not sent, and its file is let go at once.
 * @param {{ file: string, version: string, updateFileName: string }} o
 * @param {(file: string) => import('node:stream').Readable} [streamOf]
 * @returns {Promise<{ url: string, close(): Promise<void> }>}
 */
export async function serveUpdateFeed({ file, version, updateFileName }, streamOf = createReadStream) {
  const next = nextPatch(version);
  const name = path.basename(file);
  const { size, mtime } = await stat(file);
  const sha512 = await sha512Of(file);
  const update = (advertised) => updateFileText({ version: advertised, name, sha512, size, releasedAt: mtime });
  /** Set once the file has been sent whole: from then on the feed advertises the version that runs. */
  let sentWhole = false;

  const server = http.createServer((req, res) => {
    const route = req.method === 'GET' ? pathOf(req.url) : undefined;
    if (route === `/${updateFileName}`) {
      const text = Buffer.from(update(sentWhole ? version : next));
      res.writeHead(200, { 'Content-Type': 'text/yaml; charset=utf-8', 'Content-Length': text.length, 'Cache-Control': 'no-store' });
      res.end(text);
    } else if (route === `/${name}`) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': size });
      const source = streamOf(file);
      // `finish` comes when the whole body has gone to the connection, `close` when the response is over whichever way: a client that gave up half way has no `finish`, does not count as having been served, and
      // its read stream is destroyed (pipe leaves it open when the destination closes first). The limit of this: `finish` means the last bytes were handed to the operating system, not that the client read them,
      // so a client that took the last of the body and then failed to read it counts as served. That is safe here: electron-updater checks the SHA-512 of what it received before it installs anything (a
      // damaged download is refused, never installed), and the install check proves that the install happened apart from the feed, by what the installer did and what AIM logged.
      let finished = false;
      res.on('finish', () => {
        finished = true;
      });
      res.on('close', () => {
        if (finished) sentWhole = true;
        else source.destroy();
      });
      source.on('error', () => res.destroy()).pipe(res);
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
  };
}
