// Turns a list of Ubuntu packages into the pinned parts of a tool set (`deb-set` in scripts/tools-manifest.json), from the archive's own package indexes on
// snapshot.ubuntu.com. For one archive (`ubuntu` or `ubuntu-ports`), one snapshot stamp, some suites, some components and one architecture it reads
// `<host>/<archive>/<stamp>/dists/<suite>/<component>/binary-<arch>/Packages.xz`, takes each package at its highest version across the suites (dpkg's order) and
// prints the parts a set's `parts` list takes as they are:
//
//   node scripts/deb-set-resolve.mjs --host snapshot.ubuntu.com --archive ubuntu --stamp 20250101T000000Z --suites jammy,jammy-updates,jammy-security
//        --components main,universe --arch amd64 --packages gphoto2,libgphoto2-6,perl-base
//
// Only the packages named are resolved, not what they depend on: the list is the owner's to make. Nothing is downloaded but the indexes; the packages themselves
// are fetched by `corepack pnpm tools:fetch`, which checks each against the hash printed here. There is no JavaScript decoder: the system's `xz -dc`, found by its
// absolute path, decompresses an index (on Windows, the one Git for Windows carries). The seams are injected (`fetchBytes`, `decompress`), so the tests never touch the network.
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL, URL } from 'node:url';
import { hostMatches, PART_NAME, SNAPSHOT_HOSTS } from './tools-manifest.mjs';
import { findSystemTool } from './tools-unpack.mjs';

/** The one snapshot host this resolver reads: Ubuntu's archive layout (`<archive>/<stamp>/dists/...`). Debian's snapshot has another. */
const UBUNTU_HOST = SNAPSHOT_HOSTS[1];
const ARCHIVES = ['ubuntu', 'ubuntu-ports'];
const ARCHS = ['amd64', 'arm64'];
const STAMP = /^\d{8}T\d{6}Z$/;
/** A suite or a component: lower-case letters, digits and hyphens. */
const WORD = /^[a-z][a-z0-9-]*$/;
const SHA256 = /^[0-9a-f]{64}$/;
/** The cap of one downloaded index, and of one decompressed index (Ubuntu's largest, universe, is about 70 MB as text). */
const MAX_FETCHED_BYTES = 128 * 1024 * 1024;
const MAX_TEXT_BYTES = 512 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 5 * 60_000;
const XZ_TIMEOUT_MS = 5 * 60_000;

// ── dpkg's order of versions ─────────────────────────────────────────────────────────────────────────────────────────

const isDigit = (c) => c >= '0' && c <= '9';
const isLetter = (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');

/** The weight of one character in a non-digit run: `~` below everything (the end of the text too), letters before the rest, which come in character order. */
function order(c) {
  if (c === undefined || isDigit(c)) return 0;
  if (c === '~') return -1;
  return isLetter(c) ? c.codePointAt(0) : c.codePointAt(0) + 256;
}

/** `text` as alternating runs, `[[nonDigits, digits], ...]`, which dpkg compares one pair after the other. */
function runsOf(text) {
  const runs = [];
  let i = 0;
  while (i < text.length) {
    let j = i;
    while (j < text.length && !isDigit(text[j])) j += 1;
    let k = j;
    while (k < text.length && isDigit(text[k])) k += 1;
    runs.push([text.slice(i, j), text.slice(j, k)]);
    i = k;
  }
  return runs;
}

/** A non-digit run against another, character by character; the shorter is padded with the end of the text. */
function compareLetters(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = order(a[i]) - order(b[i]);
    if (diff !== 0) return Math.sign(diff);
  }
  return 0;
}

/** A run of digits against another, as numbers of any length (no leading zero counts). */
function compareNumbers(a, b) {
  const x = a.replace(/^0+/, '');
  const y = b.replace(/^0+/, '');
  if (x.length !== y.length) return Math.sign(x.length - y.length);
  if (x === y) return 0;
  return x < y ? -1 : 1;
}

/** The upstream part or the revision of a version, against another. */
function compareFragment(a, b) {
  const left = runsOf(a);
  const right = runsOf(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const [lt = '', ld = ''] = left[i] ?? [];
    const [rt = '', rd = ''] = right[i] ?? [];
    const diff = compareLetters(lt, rt) || compareNumbers(ld, rd);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** `[epoch, upstream, revision]` of a version: the epoch is before the first colon, the revision after the last hyphen. */
function splitVersion(version) {
  const colon = version.indexOf(':');
  const epoch = colon === -1 ? '0' : version.slice(0, colon);
  const rest = colon === -1 ? version : version.slice(colon + 1);
  const hyphen = rest.lastIndexOf('-');
  return hyphen === -1 ? [epoch, rest, ''] : [epoch, rest.slice(0, hyphen), rest.slice(hyphen + 1)];
}

/**
 * dpkg's order of two versions: negative when `a` is lower, positive when it is higher, 0 when they are the same. The epoch first (as a number), then the upstream
 * version, then the revision; in each a `~` sorts before everything (even the end), letters before other characters, and digits are compared as numbers.
 */
export function compareVersions(a, b) {
  const [ea, ua, ra] = splitVersion(a);
  const [eb, ub, rb] = splitVersion(b);
  return compareNumbers(ea, eb) || compareFragment(ua, ub) || compareFragment(ra, rb);
}

// ── the indexes ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** Where the index of one suite and component lives. */
export const indexUrl = ({ host, archive, stamp, arch }, suite, component) => `https://${host}/${archive}/${stamp}/dists/${suite}/${component}/binary-${arch}/Packages.xz`;

/** A record of the index as the resolver keeps it: the fields a part needs, a number for the size. */
function recordOf(fields) {
  const size = /^\d+$/.test(fields.Size ?? '') ? Number(fields.Size) : undefined;
  return { name: fields.Package, version: fields.Version, filename: fields.Filename, sha256: fields.SHA256, size };
}

/** The fields of one stanza of an index: `Key: value` lines, where an indented line goes on with the line before (a description). */
function fieldsOf(stanza) {
  const fields = {};
  for (const line of stanza.split('\n')) {
    const colon = line.indexOf(':');
    if (line.startsWith(' ') || line.startsWith('\t') || colon <= 0) continue;
    fields[line.slice(0, colon)] = line.slice(colon + 1).trim();
  }
  return fields;
}

/** The records of `wanted` (a Set of package names) in the text of an index, in the index's order; every other stanza is skipped. */
export function parsePackages(text, wanted) {
  const found = [];
  for (const stanza of text.replaceAll('\r\n', '\n').split(/\n\n+/)) {
    const name = /^Package: *(\S+)/m.exec(stanza)?.[1];
    if (name !== undefined && wanted.has(name)) found.push(recordOf(fieldsOf(stanza)));
  }
  return found;
}

// ── the request ──────────────────────────────────────────────────────────────────────────────────────────────────────

const listProblem = (name, list, valid) => {
  if (!Array.isArray(list) || list.length === 0) return [`${name} is a non-empty list`];
  return list.filter((item) => typeof item !== 'string' || !valid.test(item)).map((item) => `${name}: ${JSON.stringify(item)} is not a plain name`);
};

/** What is wrong with a request, as sentences; empty when it can be fetched. Nothing is fetched before this is empty. */
export function requestProblems(request) {
  const problems = [];
  if (request.host !== UBUNTU_HOST) problems.push(`host ${String(request.host)} is not ${UBUNTU_HOST} (the layout this reads is Ubuntu's)`);
  if (!ARCHIVES.includes(request.archive)) problems.push(`archive ${String(request.archive)} is none of ${ARCHIVES.join(', ')}`);
  if (typeof request.stamp !== 'string' || !STAMP.test(request.stamp)) problems.push(`stamp ${String(request.stamp)} is not YYYYMMDDTHHMMSSZ`);
  if (!ARCHS.includes(request.arch)) problems.push(`arch ${String(request.arch)} is none of ${ARCHS.join(', ')}`);
  problems.push(...listProblem('suites', request.suites, WORD), ...listProblem('components', request.components, WORD));
  const names = Array.isArray(request.packages) ? request.packages : [];
  if (names.length === 0) problems.push('packages is a non-empty list');
  for (const name of names) if (typeof name !== 'string' || !PART_NAME.test(name)) problems.push(`package ${String(name)} is not a Debian package name`);
  return problems;
}

/** What is wrong with a chosen record, or undefined: it must say a file, a hash and a size a manifest part can carry. */
function recordProblem(record) {
  const { name, filename, sha256, size } = record;
  if (filename === undefined || filename === '') return `${name}: the record has no Filename`;
  if (!filename.startsWith('pool/') || !filename.split('/').every((s) => s !== '' && s !== '.' && s !== '..')) return `${name}: Filename ${JSON.stringify(filename)} is not a safe path under pool/`;
  if (!filename.endsWith('.deb')) return `${name}: Filename ${JSON.stringify(filename)} is not a .deb`;
  if (sha256 === undefined || !SHA256.test(sha256)) return `${name}: SHA256 is not 64 lower-case hex digits`;
  if (size === undefined || size <= 0) return `${name}: Size is not a positive integer`;
  return undefined;
}

/** The part of the manifest's shape for a chosen record: the URL is the archive's, as the snapshot serves it (a `+` is spelled `%2B`). */
function partOf(record, { host, archive, stamp }) {
  const file = record.filename.split('/').at(-1);
  const url = `https://${host}/${archive}/${stamp}/${record.filename.split('/').map((segment) => encodeURIComponent(segment)).join('/')}`;
  return { name: record.name, version: record.version, file, url, sha256: record.sha256, size: record.size };
}

/** The higher of the record kept and the new one; on a tie the kept one (the first suite's) stays. */
const higher = (kept, record) => (kept === undefined || compareVersions(record.version ?? '', kept.version ?? '') > 0 ? record : kept);

/**
 * The parts of `request.packages`, sorted by name: each at its highest version across the suites and components, with that record's URL, SHA-256 and size.
 * `deps.fetchBytes(url)` resolves with the bytes of an index and `deps.decompress(bytes)` with its text; a package no index lists, or a record a part cannot
 * be made of, is an error naming it. Nothing is fetched for a request that is refused.
 */
export async function resolveParts(request, deps) {
  const problems = requestProblems(request);
  if (problems.length > 0) throw new Error(problems.join('; '));
  const wanted = new Set(request.packages);
  const urls = request.suites.flatMap((suite) => request.components.map((component) => indexUrl(request, suite, component)));
  const records = await Promise.all(urls.map(async (url) => parsePackages(await deps.decompress(await deps.fetchBytes(url)), wanted)));
  const best = new Map();
  for (const record of records.flat()) best.set(record.name, higher(best.get(record.name), record));
  const missing = [...wanted].filter((name) => !best.has(name)).toSorted((a, b) => a.localeCompare(b, 'en'));
  if (missing.length > 0) throw new Error(`${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} in none of the suites ${request.suites.join(', ')} (components ${request.components.join(', ')}, ${request.arch}, ${request.stamp})`);
  const chosen = [...best.values()].toSorted((a, b) => a.name.localeCompare(b.name, 'en'));
  const bad = chosen.map((record) => recordProblem(record)).filter((problem) => problem !== undefined);
  if (bad.length > 0) throw new Error(bad.join('; '));
  return chosen.map((record) => partOf(record, request));
}

// ── the real seams ───────────────────────────────────────────────────────────────────────────────────────────────────

const isFile = (p) => existsSync(p) && statSync(p).isFile();

/**
 * The absolute path of the `xz` program, or undefined: the system's folders on Linux (`tools-unpack.mjs`), Git for Windows' on Windows (never found by PATH). `exists`
 * is the test seam.
 */
export function findXz(platform, env, exists = isFile) {
  if (platform === 'linux') return findSystemTool('xz', exists);
  if (platform !== 'win32') return undefined;
  const programs = env.ProgramFiles ?? String.raw`C:\Program Files`;
  return ['mingw64', 'usr'].map((folder) => path.win32.join(programs, 'Git', folder, 'bin', 'xz.exe')).find((candidate) => exists(candidate));
}

/** How a decompressor that did not end well ended, in words: its exit status, the bound it ran out of, or the signal that ended it. */
function endOf(code, signal, timeoutMs) {
  if (code !== null) return `exit ${code}`;
  return signal === 'SIGTERM' ? `timed out after ${timeoutMs / 1000} s` : `ended by ${signal}`;
}

/**
 * `decompress` over the program at `xz`: `xz -dc`, the bytes in on its input and the text out, within a time (`timeoutMs`) and a size. `run` is `spawn`, the seam a test replaces.
 * A program that was ended at the bound says so ("timed out after N s"): Node ends it with SIGTERM and gives no exit code then.
 */
export function xzDecompressor(xz, timeoutMs = XZ_TIMEOUT_MS, run = spawn) {
  return (bytes) => new Promise((resolve, reject) => {
    const child = run(xz, ['-dc'], { env: { LC_ALL: 'C' }, timeout: timeoutMs, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    let size = 0;
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_TEXT_BYTES) child.kill();
      else out.push(chunk);
    });
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.stdin.on('error', () => undefined); // xz that stops early closes its input: its exit status says why
    child.on('error', (e) => reject(new Error(`xz could not be run (${e.message})`)));
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve(Buffer.concat(out).toString('utf8'));
        return;
      }
      const how = size > MAX_TEXT_BYTES ? `more than ${MAX_TEXT_BYTES} bytes of text` : endOf(code, signal, timeoutMs);
      const said = Buffer.concat(err).toString('utf8').trim().split('\n').slice(-2).join(' | ');
      reject(new Error(`xz failed (${how}): ${said}`));
    });
    child.stdin.end(bytes);
  });
}

/**
 * `fetchBytes` over a `fetch` function (global `fetch` in the command): https on a snapshot host only, redirects followed but the answer must come from a snapshot host
 * too, an error status and an answer past `maxBytes` refused. Every error names the URL.
 */
export function fetchOver(fetchFn, { maxBytes = MAX_FETCHED_BYTES } = {}) {
  const onSnapshot = (hostname) => SNAPSHOT_HOSTS.some((host) => hostMatches(hostname, host));
  return async (url) => {
    const asked = new URL(url);
    if (asked.protocol !== 'https:') throw new Error(`${url} is not https`);
    if (!onSnapshot(asked.hostname)) throw new Error(`${url}: ${asked.hostname} is not a snapshot host`);
    let response;
    try {
      response = await fetchFn(url, { redirect: 'follow', signal: globalThis.AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    } catch (e) {
      throw new Error(`${url}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
    const from = new URL(response.url || url).hostname;
    if (!onSnapshot(from)) throw new Error(`${url} was answered from ${from}, which is not a snapshot host`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxBytes) throw new Error(`${url}: more than ${maxBytes} bytes`);
    return bytes;
  };
}

// ── the command ──────────────────────────────────────────────────────────────────────────────────────────────────────

const OPTIONS = ['host', 'archive', 'stamp', 'suites', 'components', 'arch', 'packages'];
const LISTS = new Set(['suites', 'components', 'packages']);
export const USAGE = `usage: node scripts/deb-set-resolve.mjs --host ${UBUNTU_HOST} --archive ubuntu|ubuntu-ports --stamp <YYYYMMDDTHHMMSSZ> --suites <a,b,...> --components <a,b,...> --arch amd64|arm64 --packages <a,b,...> [--xz <absolute path of xz>]`;

/** The options of the command line: `{ request, xz }`, or `{ error }` for one that is unknown, repeated, valueless or missing. */
export function parseArgs(argv) {
  const given = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    if (!flag.startsWith('--')) return { error: `unexpected argument ${flag}` };
    const name = flag.slice(2);
    if (name !== 'xz' && !OPTIONS.includes(name)) return { error: `unknown option ${flag}` };
    if (i + 1 >= argv.length) return { error: `${flag} needs a value` };
    if (given.has(name)) return { error: `${flag} is given twice` };
    given.set(name, argv[i + 1]);
  }
  if (given.has('xz') && !path.isAbsolute(given.get('xz'))) return { error: `--xz needs an absolute path, not '${given.get('xz')}': a bare name would be looked up on PATH` };
  const lacking = OPTIONS.find((name) => !given.has(name));
  if (lacking !== undefined) return { error: `--${lacking} is missing` };
  const request = Object.fromEntries(OPTIONS.map((name) => [name, LISTS.has(name) ? given.get(name).split(',') : given.get(name)]));
  return given.has('xz') ? { request, xz: given.get('xz') } : { request };
}

/** The decompressor of a run: the one injected, else the program at `--xz` or the one found; undefined when there is none. */
function decompressorOf(io, parsed) {
  if (io.decompress !== undefined) return io.decompress;
  const xz = parsed.xz ?? findXz(io.platform ?? process.platform, process.env, io.exists);
  return xz === undefined ? undefined : xzDecompressor(xz);
}

/**
 * The command: prints the parts as a JSON array on `io.out` and resolves with the exit status: 0, 2 for a command line or a request that is refused (nothing was
 * fetched), 1 for what failed after (a missing package, an index that did not come). `io` injects `out`, `err`, `fetchBytes`, `decompress`, `platform` and `exists`.
 */
export async function main(argv, io = {}) {
  const out = io.out ?? ((text) => process.stdout.write(text));
  const err = io.err ?? ((text) => process.stderr.write(text));
  const parsed = parseArgs(argv);
  const problems = parsed.error === undefined ? requestProblems(parsed.request) : [parsed.error];
  if (problems.length > 0) {
    err(`deb-set-resolve: ${problems.join('; ')}\n${USAGE}\n`);
    return 2;
  }
  const decompress = decompressorOf(io, parsed);
  if (decompress === undefined) {
    err("deb-set-resolve: it needs the system's xz program to read an index, and none was found (--xz <absolute path> names one)\n");
    return 1;
  }
  try {
    const parts = await resolveParts(parsed.request, { fetchBytes: io.fetchBytes ?? fetchOver(globalThis.fetch), decompress });
    out(`${JSON.stringify(parts, null, 2)}\n`);
    return 0;
  } catch (e) {
    err(`deb-set-resolve: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
