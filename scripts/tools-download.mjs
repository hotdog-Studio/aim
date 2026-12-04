// The downloader of `corepack pnpm tools:fetch` (Task W3-fetch, D75). One URL to one file, under rules that hold whatever the server does:
//   - https only: the first URL and every redirect hop (a redirect to http, to a URL with credentials, or to a host that is not on the
//     redirect list is refused before anything connects there), at most 5 redirects;
//   - TLS is Node's own, never loosened; no credentials, no cookie and no authorization header are sent (a URL carrying credentials is refused);
//   - proxies: this module reads no proxy variable. `node:https` uses the default agent, so the usual proxy variable has no effect unless the user turns
//     on Node's own switch (NODE_USE_ENV_PROXY=1 in Node 24); a download that has to go through a proxy is fetched by hand and given to
//     the command with --from=<folder>. Either way the hash check below decides, not the route;
//   - a size cap (the declared length is checked before the body is read, the running count while it is) and a manifest size that must match;
//   - a stall limit (no data for `idleMs`) and a total limit (`totalMs`), both on an injectable clock;
//   - the file is created exclusively and removed again on any failure of the call that made it (a file already there is never removed), so a broken download is never left to be mistaken for a good one;
//   - a failure that may pass (a network error, the downloader's own time-outs, an HTTP 5xx or 429) is marked, and `downloadWithRetry` tries such a
//     download up to three times (design 6.8); a failure that is a fact about the file or the host (another 4xx, a refusal, a cap, a size) is not.
// `verifyFile` is the SHA-256 check that runs BEFORE anything is unpacked: a mismatch deletes the file and says both hashes.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { readFile, rm, stat } from 'node:fs/promises';
import https from 'node:https';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { clearTimeout, setTimeout } from 'node:timers';
import { URL } from 'node:url';
import { hostMatches } from './tools-manifest.mjs';

const { AbortController } = globalThis;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
export const IDLE_MS = 30_000;
export const TOTAL_MS = 15 * 60_000;
// A generic client string: it names neither this project nor its owner. (Not a browser-like one: SourceForge answers those with an HTML page, not the redirect; measured by HEAD requests on 2026-11-13.)
const HEADERS = { 'user-agent': 'Node.js', accept: '*/*' };

/** An error that is already the message to show (not to be wrapped again). */
const refused = (message) => Object.assign(new Error(message), { refused: true });

/** A refusal that may pass on another try: the downloader's own time-outs, a connection that ended early, an HTTP 5xx or 429. */
const transient = (message) => Object.assign(refused(message), { transient: true });

/** The system error codes of the machine's own file system (the destination of a download): a fact about this machine, never the network's. */
const LOCAL_CODES = new Set(['ENOSPC', 'EDQUOT', 'EACCES', 'EPERM', 'EROFS', 'EMFILE', 'ENFILE', 'ENOENT', 'ENOTDIR', 'EISDIR', 'EEXIST', 'EBUSY', 'EIO']);

/** The system error codes of a connection that failed on the way (a plain error from the transport carries one of these). */
const NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'ENETDOWN', 'EHOSTUNREACH', 'ERR_STREAM_PREMATURE_CLOSE']);

/**
 * Whether a failed download may pass on another try: the downloader marked it (`transient`), or it is a plain error of the transport whose code
 * says the connection failed. A refusal that is not marked (another 4xx, a redirect, a cap, a size) and a certificate error are facts, not weather.
 */
export const isTransient = (error) => error?.transient === true || (error?.refused !== true && NETWORK_CODES.has(error?.code));

/**
 * The wait a `Retry-After` header asks for, in milliseconds from `now`: a whole number of seconds, or an HTTP date; undefined for anything else (garbage, zero, a date that has
 * passed).
 */
export function retryAfterMs(value, now = Date.now()) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '') return undefined;
  if ([...text].every((c) => c >= '0' && c <= '9')) return Number(text) > 0 ? Number(text) * 1000 : undefined;
  const at = text.endsWith('GMT') ? Date.parse(text) : Number.NaN;
  return at > now ? at - now : undefined;
}

/**
 * The failure for an HTTP status that is not a 200: one a busy or failing server sends (429, 5xx) may pass on another try (and carries the wait its `Retry-After` names, `retryAfterMs`),
 * any other is a fact about the file or the host.
 */
function statusFailure(response, current) {
  const { statusCode } = response;
  const message = `HTTP ${statusCode} from ${current.host}${current.pathname}`;
  if (statusCode !== 429 && !(statusCode >= 500 && statusCode <= 599)) return refused(message);
  return Object.assign(transient(message), { retryAfterMs: retryAfterMs(response.headers['retry-after']) });
}

/** Whether `value` is an https URL without credentials on a host of `hosts` (or a subdomain of one); returns the URL, or throws saying why not. */
export function checkUrl(value, hosts) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw refused(`${String(value)} is not a URL`);
  }
  if (url.protocol !== 'https:') throw refused(`${value} is not https`);
  if (url.username !== '' || url.password !== '') throw refused(`${url.origin}${url.pathname} carries credentials`);
  if (!hosts.some((suffix) => hostMatches(url.hostname, suffix))) throw refused(`host ${url.hostname} is not on the list (${hosts.join(', ')})`);
  return url;
}

/** One GET through `node:https`: resolves with `{ statusCode, headers, body }` once the response head is there. */
export function defaultRequest(url, { signal, headers }) {
  return new Promise((resolve, reject) => {
    // rejectUnauthorized is explicit: an option wins over the environment variable that disables checking, so the environment cannot turn it off.
    const req = https.request(url, { method: 'GET', signal, headers, rejectUnauthorized: true }, (res) => resolve({ statusCode: res.statusCode, headers: res.headers, body: res }));
    req.on('error', reject);
    req.end();
  });
}

const defaultTimers = { set: (fn, ms) => setTimeout(fn, ms), clear: (timer) => clearTimeout(timer) };

/** A pass-through that fails past `limit` bytes and counts what went through. */
function capped(limit) {
  const state = { bytes: 0 };
  const stream = new Transform({
    transform(chunk, _encoding, done) {
      state.bytes += chunk.length;
      return state.bytes > limit ? done(refused(`the download is more than the cap of ${limit} bytes: refused`)) : done(null, chunk);
    },
  });
  return { stream, state };
}

/**
 * Ends the connection of a response whose body is not wanted (a refusal made on its head). The body is not read on to its end: a server may make it as long as it likes, and a connection that is read
 * to the end stays open, and the bytes keep coming, for as long as that takes after the refusal has been made.
 */
function closeBody(response) {
  response.body.destroy();
}

/** The next hop of a redirect from `response` at `current`, checked against `redirectHosts`. */
function nextHop(response, current, redirectHosts) {
  closeBody(response);
  const location = response.headers.location;
  if (location === undefined) throw refused(`HTTP ${response.statusCode} from ${current.host} without a Location`);
  try {
    return checkUrl(new URL(location, current).href, redirectHosts);
  } catch (e) {
    const hint = / not on the list /.test(e.message) ? ` (fetch it by hand and give the folder to the command with --from=<folder>)` : '';
    throw refused(`refused a redirect to ${location}: ${e.message}${hint}`);
  }
}

/** Streams the 200 response body of `response` into a new file `dest`, within `maxBytes` and (when given) exactly `expectedSize`. */
async function saveBody(response, { dest, maxBytes, expectedSize, signal, onData, made }) {
  const declared = Number(response.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) {
    closeBody(response);
    throw refused(`the server declares ${declared} bytes, over the cap of ${maxBytes}: refused`);
  }
  const { stream, state } = capped(maxBytes);
  response.body.on('data', onData);
  try {
    const out = createWriteStream(dest, { flags: 'wx' });
    // From here the file is this call's to remove; when the exclusive open finds a file already there, that file is somebody else's.
    made.file = true;
    out.once('error', (e) => {
      if (e?.code === 'EEXIST') made.file = false;
    });
    await pipeline(response.body, stream, out, { signal });
  } catch (e) {
    if (e?.refused === true || signal.aborted) throw e;
    if (LOCAL_CODES.has(e?.code)) throw refused(`could not write the download to ${dest} (${e.message}): a fact about this machine, not the network`);
    throw transient(`the download ended early after ${state.bytes} bytes (${e instanceof Error ? e.message : String(e)})`);
  }
  // A body that closes cleanly but short (it never said how long it was) is a size mismatch, a fact about the file: not tried again.
  if (expectedSize !== undefined && state.bytes !== expectedSize) throw refused(`received ${state.bytes} bytes, expected ${expectedSize}: refused`);
  return state.bytes;
}

/**
 * Downloads `url` to the new file `dest`. `allowedHosts` and `redirectHosts` are host suffixes; `maxBytes` the size cap, `expectedSize` the
 * manifest's size when it has one. `request(url, { signal, headers })` and `timers` are the test seams. Resolves with `{ bytes, finalUrl }`;
 * on any failure the file this call made is removed (a file that was already there is left alone) and the error says what happened.
 */
export async function downloadFile({ url, dest, allowedHosts, redirectHosts, maxBytes, expectedSize, request = defaultRequest, timers = defaultTimers, idleMs = IDLE_MS, totalMs = TOTAL_MS }) {
  const controller = new AbortController();
  const made = { file: false };
  let idle;
  const rearm = () => {
    timers.clear(idle);
    idle = timers.set(() => controller.abort(transient(`no data for ${idleMs / 1000} s: the download was ended (on a network that blocks this, download the file by hand and give its folder with --from=<folder>; this command reads no proxy variable)`)), idleMs);
  };
  const total = timers.set(() => controller.abort(transient(`the download took longer than ${totalMs / 1000} s and was ended`)), totalMs);
  try {
    rearm();
    let current = checkUrl(url, allowedHosts);
    for (let hops = 0; ; hops += 1) {
      const response = await request(current, { signal: controller.signal, headers: HEADERS }); // NOSONAR S9382: each hop depends on the last
      if (REDIRECTS.has(response.statusCode)) {
        if (hops >= MAX_REDIRECTS) {
          closeBody(response);
          throw refused(`more than ${MAX_REDIRECTS} redirects from ${url}`);
        }
        current = nextHop(response, current, redirectHosts);
        rearm();
        continue;
      }
      if (response.statusCode !== 200) {
        closeBody(response);
        throw statusFailure(response, current);
      }
      const bytes = await saveBody(response, { dest, maxBytes, expectedSize, signal: controller.signal, onData: rearm, made }); // NOSONAR S9382: the last hop
      return { bytes, finalUrl: current.href };
    }
  } catch (e) {
    if (made.file) await rm(dest, { force: true });
    if (controller.signal.aborted && controller.signal.reason instanceof Error) throw controller.signal.reason;
    throw e;
  } finally {
    timers.clear(idle);
    timers.clear(total);
  }
}

/** How long to wait before the second and the third attempt of a download: 5 s, then 20 s (a busy server or a dropped link is given time, and a gate is not held up long). */
export const RETRY_WAITS_MS = [5000, 20_000];

/** The longest wait a server's `Retry-After` is given. */
export const MAX_RETRY_WAIT_MS = 120_000;

/** How long to wait before the next attempt: the retry's own wait, or the server's `Retry-After` when that is longer (at most MAX_RETRY_WAIT_MS), and the words that say so. */
function waitFor(own, asked) {
  if (asked === undefined || asked <= own) return { wait: own, note: '' };
  const wait = Math.min(asked, MAX_RETRY_WAIT_MS);
  const capped = wait < asked ? `; at most ${MAX_RETRY_WAIT_MS / 1000} s is waited` : '';
  return { wait, note: ` (the server asked for ${asked / 1000} s${capped})` };
}

/**
 * Runs `download(options)` and, when it fails in a way that may pass (`isTransient`), again: up to `waits.length + 1` attempts in all, the wait before each
 * retry through `sleep(ms)` (the caller's injected clock), one plain line for each retry through `progress(line)` (which file, which attempt, why). A failure that is
 * not transient is thrown as it is, at once; after the last attempt the last error is thrown with the number of attempts said.
 */
export async function downloadWithRetry({ download, options, label, sleep, progress, waits = RETRY_WAITS_MS }) {
  const attempts = waits.length + 1;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await download(options); // NOSONAR S9382: the attempts are one after the other
    } catch (e) {
      if (!isTransient(e)) throw e;
      const why = e instanceof Error ? e.message : String(e);
      if (attempt >= attempts) throw Object.assign(new Error(`${why} (tried ${attempts} times)`, { cause: e }), { refused: true });
      const { wait, note } = waitFor(waits[attempt - 1], e.retryAfterMs);
      progress(`  ${label}: attempt ${attempt} of ${attempts} failed (${why}); trying again in ${wait / 1000} s${note}`);
      await sleep(wait); // NOSONAR S9382: the wait between two attempts
    }
  }
}

/**
 * The file's bytes, read ONCE and checked: at most `maxBytes` (before it is read), `size` bytes when the manifest has one, hashing to `sha256`.
 * The caller unpacks or writes THESE bytes, never the path again, so a file swapped on disk after the check cannot be what is used. A bad file
 * is deleted (never a user's own, `keep`) and the error says both hashes. Resolves with `{ buffer, sha256, bytes }`.
 */
export async function loadVerified(file, { sha256, size }, { maxBytes, keep = false } = {}) {
  const fate = keep ? 'it was left where it is' : 'it was deleted';
  const drop = () => (keep ? Promise.resolve() : rm(file, { force: true }));
  const { size: onDisk } = await stat(file);
  if (maxBytes !== undefined && onDisk > maxBytes) {
    await drop();
    throw refused(`the file is ${onDisk} bytes, over the cap of ${maxBytes}: ${fate} and nothing was unpacked`);
  }
  const buffer = await readFile(file);
  if (size !== null && size !== undefined && buffer.length !== size) {
    await drop();
    throw refused(`the file is ${buffer.length} bytes, expected ${size}: ${fate} and nothing was unpacked`);
  }
  const actual = createHash('sha256').update(buffer).digest('hex');
  if (actual !== sha256.toLowerCase()) {
    await drop();
    throw refused(`SHA-256 mismatch: the manifest says ${sha256.toLowerCase()}, the file hashes to ${actual}: ${fate} and nothing was unpacked`);
  }
  return { buffer, sha256: actual, bytes: buffer.length };
}

/** The SHA-256 of a file, as lower-case hex, read as a stream. */
export async function hashFile(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

/**
 * The check that runs before anything is unpacked: the file must be `size` bytes (when the manifest has one) and hash to `sha256`. On a
 * mismatch the file is DELETED (unless `keep`: a file the user gave with --from is never deleted) and the error says both hashes. Resolves with `{ sha256, bytes }`.
 */
export async function verifyFile(file, { sha256, size }, { keep = false } = {}) {
  const { size: bytes } = await stat(file);
  const fate = keep ? 'it was left where it is' : 'it was deleted';
  const drop = () => (keep ? Promise.resolve() : rm(file, { force: true }));
  if (size !== null && size !== undefined && bytes !== size) {
    await drop();
    throw refused(`the file is ${bytes} bytes, expected ${size}: ${fate} and nothing was unpacked`);
  }
  const actual = await hashFile(file);
  if (actual !== sha256.toLowerCase()) {
    await drop();
    throw refused(`SHA-256 mismatch: the manifest says ${sha256.toLowerCase()}, the file hashes to ${actual}: ${fate} and nothing was unpacked`);
  }
  return { sha256: actual, bytes };
}

