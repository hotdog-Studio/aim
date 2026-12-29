#!/usr/bin/env node
// The image smoke test. Drives the e2e stack (docker-compose.e2e.yml) over
// HTTP from a first start to a finished import of the `basic` fixture card, then checks the two
// things only the shipped image can show: a video thumbnail made by its ffmpeg, and the drop-in
// transform mounted into /config/plugins (loaded at the worker's start, `zod` resolved through the
// app's modules). Last, a browser upload's round trip: one photo checked, created,
// sent in one chunk through the web's streaming route, and imported. One line per step; the first
// failure prints the last response and exits 1. First it runs each tool the image was given for a transform
// (`toolCheck`) in a container of its own, SMOKE_IMAGE (default `aim`).
//
//   docker compose -f docker-compose.e2e.yml -p aim-e2e up -d --wait
//   node scripts/smoke.mjs                   # SMOKE_URL=http://127.0.0.1:8000 by default
//
// It needs a fresh stack: /setup answers 409 once ./e2e/config holds a user.
//
// SMOKE_EXPORT_ROOT (default /import: the folder exporter's root as the worker sees it) and SMOKE_IMPORT_DIR (default ./e2e/import: the
// same folder as this script sees it) point it at another stack, and SMOKE_NATIVE=1 makes it the check of a build folder started on this
// machine (scripts/preflight-native.mjs): no image to run tools in, the worker's tools list and helper checked. A native run
// REQUIRES ffmpeg, ffprobe and rclone (a missing one fails with one plain message, never a skip): the thumbnail step runs, and
// after the first import one video transform (the built-in `video` type, encoding a clip with the real ffmpeg, the result probed with the real
// ffprobe) and one rclone exporter run (a `local:` remote into SMOKE_RCLONE_DIR, a config file in the AIM's own config folder) are checked.
// Every program is looked up with the worker's own resolver, never by a bare name. See scripts/smoke-options.mjs.
import { execFile } from 'node:child_process';
import console from 'node:console';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, rename, stat, utimes } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { URL } from 'node:url';
import { promisify } from 'node:util';
import { byCodePoint } from '../apps/web/cypress/support/code-point.ts';
import { SMOKE_BOUNDS, boundError, execBounded, timedOutRequest, until } from './bounds.mjs';
import { CHILD_TIMEOUT_MS, proveHeifChild } from './heif-child-proof.mjs';
import { IMAGE_LICENCE_FILES, proveImageLicences } from './image-licences.mjs';
import { HEAD_SCRIPT } from '../apps/web/src/lib/theme.ts';
import { helperProblem, missingToolsMessage, NATIVE_TOOLS, shownPath, smokeOptions, toolFound } from './smoke-options.mjs';
import { themeScriptProblem } from './theme-script.mjs';

const { AbortSignal, fetch } = globalThis;
const execFileAsync = promisify(execFile);

const ROOT = path.join(import.meta.dirname, '..');
// pnpm makes hash-wasm resolvable from the worker, not from scripts/: it is loaded the worker's way.
const { createXXHash128 } = createRequire(path.join(ROOT, 'apps', 'worker', 'package.json'))('hash-wasm');

const OPTIONS = smokeOptions(process.env, ROOT);
const BASE_URL = OPTIONS.baseUrl;
// The image whose tools toolCheck runs: the one the stack runs (the Jenkinsfile passes ${APP_IMAGE}).
const IMAGE = OPTIONS.image;
// The dnglab release the image was built to ship: the Dockerfile's one pin, so a bump cannot leave this behind.
const DNGLAB_VERSION = /^ARG DNGLAB_VERSION=(\d{1,3}\.\d{1,3}\.\d{1,3})$/m.exec(await readFile(path.join(ROOT, 'Dockerfile'), 'utf8'))?.[1];
if (DNGLAB_VERSION === undefined) throw new Error('the Dockerfile has no `ARG DNGLAB_VERSION=x.y.z` line');
// The restic release the image was built to ship: the Dockerfile's one pin, read like the dnglab one.
const RESTIC_VERSION = /^ARG RESTIC_VERSION=(\d{1,3}\.\d{1,3}\.\d{1,3})$/m.exec(await readFile(path.join(ROOT, 'Dockerfile'), 'utf8'))?.[1];
if (RESTIC_VERSION === undefined) throw new Error('the Dockerfile has no `ARG RESTIC_VERSION=x.y.z` line');
// What a tool in the image must answer, one per tool a transform needs: a cold container starts in seconds.
const TOOLS = [
  ['ffmpeg', ['-version'], 'ffmpeg version'],
  ['ffprobe', ['-version'], 'ffprobe version'],
  ['rclone', ['version'], 'rclone v'],
  // The HDR merge's tools (Hugin's align_image_stack has no --version; -h prints its usage and exits 0).
  ['align_image_stack', ['-h'], 'align_image_stack: align overlapping images'],
  ['enfuse', ['--version'], 'enfuse '],
  // The panorama's chain: hugin-tools (pano_modify -h exits 0; hugin_executor exits 255 for its help, so it is not asked) and enblend,
  // which hugin_executor blends with.
  ['pano_modify', ['-h'], 'pano_modify: change output parameters'],
  ['enblend', ['--version'], 'enblend '],
  // `dnglab --version` prints "dnglab x.y.z": the pinned release, not merely some dnglab.
  ['dnglab', ['--version'], `dnglab ${DNGLAB_VERSION}`],
  // `restic version` prints "restic x.y.z compiled with go...": the pinned release, not merely some restic (the Restic exporter).
  ['restic', ['version'], `restic ${RESTIC_VERSION} `],
  // util-linux's blockdev: the block source runs `blockdev --setro` before every card mount, and refuses the card without it.
  ['blockdev', ['--version'], 'blockdev from util-linux'],
];
const TOOL_TIMEOUT_MS = SMOKE_BOUNDS.toolMs;
/** Where the worker's decoder child is in the image (the Dockerfile's `COPY --from=build /out/worker ./worker` under /app). */
const HEIF_CHILD_IN_IMAGE = '/app/worker/dist/heif-wasm-child.mjs';
// A user the AIM under test already has (the desktop app's run, scripts/preflight-app.mjs: the app closes the setup page to a browser) is signed in as; else the smoke makes its own.
const GIVEN_USER = OPTIONS.username !== undefined && OPTIONS.password !== undefined;
const USER = GIVEN_USER ? { username: OPTIONS.username, password: OPTIONS.password } : { username: 'smoke', password: randomBytes(6).toString('hex') };
const CARD = 'basic';
const CLIP = 'MOV00004.MP4';
// The originals of the basic card under TZ=UTC and the default date layout (the proxy lands in proxy/).
const DATED_FOLDER = path.join(OPTIONS.importDir, '2026', '2026-10-23');
const EXPECTED_FILES = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.ARW', 'DSC00003.JPG', CLIP];
// The upload: a photo the basic card does not have, from a new upload card with no history; its
// EXIF dates it a day later, so it lands in a folder of its own.
const UPLOAD_PHOTO = path.join(ROOT, 'test', 'fixtures', 'cards', 'second-camera', 'DCIM', '100DJI', 'DJI_0001.JPG');
const UPLOADED = path.join(OPTIONS.importDir, '2026', '2026-10-24', path.basename(UPLOAD_PHOTO));
const TERMINAL = new Set(['success', 'partial', 'failed', 'cancelled']);
const REQUEST_TIMEOUT_MS = SMOKE_BOUNDS.requestMs;
/** How much of a failing response's body is printed. */
const MAX_SHOWN = 2000;

// `{variant}` is empty for an original, so the dated folder holds the originals alone.
const FOLDER_EXPORTER = {
  id: 'smoke-folder',
  type: 'folder',
  name: 'Smoke folder',
  enabled: true,
  order: 0,
  config: { root: OPTIONS.exportRoot, folder_template: '{variant}/{YYYY}/{YYYY}-{MM}-{DD}' },
};
// apps/worker/test/fixtures/plugins/proxy-transform.mjs: a `proxy` copy of each clip.
const PROXY_TRANSFORM = {
  id: 'smoke-proxy',
  type: 'proxy-transform',
  name: 'Smoke proxy',
  enabled: true,
  order: 0,
  apply_to: { kinds: ['video'] },
  keep_original: true,
  config: {},
};

// Native only: the card of ONE clip the video transform encodes, and the settings the second import adds. The drop-in above is
// switched off for it (a later transform would take the drop-in's copy too, and both make a `proxy`); the settings stay as they are
// afterwards, which scripts/preflight-native.mjs relies on: its kill cases plug a long clip and expect THIS transform to encode it.
const VIDEO_CARD = 'video';
const VIDEO_CLIP = 'VID00001.MP4';
/** The clip it holds is the basic card's own (a real 16x16 MPEG-4 file of two frames), with that card's date. */
const VIDEO_SOURCE = path.join(ROOT, 'test', 'fixtures', 'cards', 'basic', 'DCIM', '100MSDCF', 'MOV00004.MP4');
const VIDEO_TRANSFORM = {
  id: 'smoke-video',
  type: 'video',
  name: 'Smoke video',
  enabled: true,
  order: 1,
  apply_to: { kinds: ['video'] },
  keep_original: true,
  // Quality "high" is x264's slow preset: the kill cases need an encode that runs for many seconds.
  config: { preset: 'proxy', max_height: 1080, quality: 'high', use_camera_proxy: true, hardware: 'off' },
};
/** The `local:` remote of the rclone.conf the preflight wrote into the AIM's config folder, and the folder it writes to. */
const rcloneExporter = () => ({
  id: 'smoke-rclone',
  type: 'rclone',
  name: 'Smoke rclone',
  enabled: true,
  order: 1,
  config: { remote: 'local', path: OPTIONS.rcloneDir, folder_template: FOLDER_EXPORTER.config.folder_template },
});

let cookie = '';
let csrf = '';
/** The last response, or the error of the last request: what a failure prints. */
let last = 'no request made';

const ok = (line) => console.log(`smoke: ${line}`);
const since = (start) => `${((Date.now() - start) / 1000).toFixed(1)} s`;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

/**
 * Runs `tool args` in a fresh container of the image and checks it exits 0 and says `expected`: proof the image ships the
 * tool, which the Linux lane cannot give (it installs its own). An argument array, never a shell; no stack needed.
 */
async function toolCheck(tool, args, expected) {
  const what = [tool, ...args].join(' ');
  let output;
  try {
    const { stdout, stderr } = await execFileAsync('docker', ['run', '--rm', '--pull', 'never', '--entrypoint', tool, IMAGE, ...args], {
      timeout: TOOL_TIMEOUT_MS,
    });
    output = stdout + stderr;
  } catch (e) {
    const bound = boundError(e, `docker run ${IMAGE} ${what} did not finish`, TOOL_TIMEOUT_MS);
    last = `docker run ${IMAGE} ${what} -> ${bound?.message ?? (e.stderr || e.message)}`;
    throw bound ?? new Error(`the image ${IMAGE} cannot run ${what}`, { cause: e });
  }
  check(output.includes(expected), `${what} in the image ${IMAGE} did not say "${expected}"`);
  ok(`image: ${what} runs and says "${expected}"`);
}

/** Every tool a transform needs, one after the other: each one's container is quick and the first failure is the report. */
async function checkTools() {
  for (const [tool, args, expected] of TOOLS) await toolCheck(tool, args, expected); // NOSONAR one container at a time by design: ordered log lines, and the first failure is the report
}

/**
 * The image's HEIC decoder child decodes a small committed picture to a JPEG (scripts/heif-child-proof.mjs): the Linux image has no HEIC program any more, so this is
 * the check that the child the worker starts is in the build and loads its decoder. One container; the picture travels in the command, no mount.
 */
async function checkHeifChild() {
  const heic = await readFile(path.join(ROOT, 'test', 'fixtures', 'heic', 'scene-320.heic'));
  const run = ([cmd, ...args]) =>
    // The bound is above the child's own time-out inside the container (CHILD_TIMEOUT_MS), so that a hung child is told by the proof and the container is not left running behind a killed client.
    execBounded('docker', ['run', '--rm', '--pull', 'never', '--entrypoint', cmd, IMAGE, ...args], CHILD_TIMEOUT_MS + 60_000, `docker run ${IMAGE} ${cmd} did not finish`);
  const problem = await proveHeifChild({ run, child: HEIF_CHILD_IN_IMAGE, heic });
  if (problem !== undefined) {
    last = `docker run ${IMAGE} node -e <the HEIC decoder check> -> ${problem}`;
    throw new Error(`the image ${IMAGE}: ${problem}`);
  }
  ok('image: the HEIC decoder child decodes a picture to a JPEG');
}

/**
 * The image carries the licence files its programs need (scripts/image-licences.mjs): AIM's licence and the notices, the texts of the programs it downloads, the common licence texts and each
 * Debian program's copyright file. One container runs `ls` on all of them; a missing file is named, every one in one failure. No stack needed.
 */
async function checkImageLicences() {
  const run = ([cmd, ...args]) =>
    execBounded('docker', ['run', '--rm', '--pull', 'never', '--entrypoint', cmd, IMAGE, ...args], TOOL_TIMEOUT_MS, `docker run ${IMAGE} ${cmd} did not finish`);
  const problem = await proveImageLicences({ run, image: IMAGE });
  if (problem !== undefined) {
    last = `docker run ${IMAGE} ls <the licence files> -> ${problem}`;
    throw new Error(problem);
  }
  ok(`image: ${IMAGE_LICENCE_FILES.length} licence files are in place`);
}

/** A Next HTML page (a 404) runs to kilobytes of markup; its head says enough. */
const shortened = (text) => (text.length > MAX_SHOWN ? text.slice(0, MAX_SHOWN) + '…' : text);

/**
 * One request with the session cookie and, unless a GET, the CSRF header. A JSON body is sent as
 * JSON; `raw` bytes are sent as they are, with `headers`. A JSON answer is parsed.
 */
async function request(method, urlPath, body, { raw, headers: extra = {} } = {}) {
  const what = `${method} ${urlPath}`;
  const headers = { cookie, ...extra };
  if (method !== 'GET') headers['x-aim-csrf'] = csrf;
  let payload = raw;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(BASE_URL + urlPath, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (e) {
    const bound = timedOutRequest(what, e, REQUEST_TIMEOUT_MS);
    last = `${what} -> ${bound?.message ?? e.cause?.code ?? e.message}`;
    throw bound ?? e;
  }
  const type = res.headers.get('content-type') ?? '';
  const text = type.startsWith('image/') ? `${(await res.arrayBuffer()).byteLength} bytes of ${type}` : await res.text();
  last = `${what} -> ${res.status}\n${shortened(text)}`;
  return { status: res.status, type, text, headers: res.headers, json: type.includes('json') ? JSON.parse(text) : undefined };
}

/** The web answers 200 once the worker has migrated the database; before it listens, nothing. */
async function waitForHealth() {
  const start = Date.now();
  const healthy = async () => {
    try {
      return (await request('GET', '/api/health')).status === 200 ? true : undefined;
    } catch {
      return undefined; // not listening yet; `last` names the error
    }
  };
  await until('GET /api/health 200', SMOKE_BOUNDS.healthS, healthy);
  ok(`health: 200 from ${BASE_URL} after ${since(start)}`);
}

async function setUp() {
  const res = await request('POST', '/api/auth/setup', { ...USER, confirm: USER.password });
  check(res.status === 201, 'setup did not answer 201 (it needs an empty ./e2e/config)');
  ok(`setup: user "${USER.username}" created`);
}

/**
 * The built page carries the theme script where it must: the signed-out /login page, as the image
 * serves it, holds layout.tsx's HEAD_SCRIPT inline in <body> ahead of the skip link, so a stored Light or
 * Dark is on <html> before anything paints. Nothing else checks the shipped markup.
 */
async function checkThemeScript() {
  const res = await request('GET', '/login');
  check(res.status === 200 && res.type.startsWith('text/html'), 'GET /login did not answer 200 HTML');
  const problem = themeScriptProblem(res.text, HEAD_SCRIPT);
  check(problem === undefined, `/login: ${problem}`);
  ok('theme: /login ships the theme script inline in <body>, before the skip link');
}

async function logIn() {
  const res = await request('POST', '/api/auth/login', USER);
  check(res.status === 200, 'login did not answer 200');
  cookie = res.headers.getSetCookie().find((c) => c.startsWith('aim_session='))?.split(';')[0] ?? '';
  csrf = res.json?.csrf;
  check(cookie !== '' && typeof csrf === 'string', 'login set no aim_session cookie or gave no csrf');
  ok('login: session cookie and CSRF token');
}

/** The settings document, once the worker answers (503 while it starts), with the drop-in loaded. */
async function readSettings() {
  const answered = async () => {
    const res = await request('GET', '/api/settings');
    return res.status === 503 ? undefined : res;
  };
  const res = await until('answer from the worker', SMOKE_BOUNDS.workerS, answered);
  check(res.status === 200, 'GET /api/settings did not answer 200');
  const { settings, plugins, plugin_errors: errors } = res.json;
  check(errors.length === 0, 'the worker reports plugin load errors');
  const dropIn = plugins.find((p) => p.kind === 'transformer' && p.typeId === PROXY_TRANSFORM.type);
  check(dropIn !== undefined && !dropIn.builtin, `no drop-in transformer "${PROXY_TRANSFORM.type}" loaded`);
  ok(`drop-in: transformer "${PROXY_TRANSFORM.type}" loaded from /config/plugins`);
  return settings;
}

async function enableImport(settings) {
  const doc = {
    ...settings,
    exporters: [...settings.exporters, FOLDER_EXPORTER],
    transforms: [...settings.transforms, PROXY_TRANSFORM],
  };
  const res = await request('PUT', '/api/settings', doc);
  check(res.status === 200 && res.json?.reloaded === true, 'PUT /api/settings was not saved and reloaded');
  ok(`settings: a folder exporter at ${OPTIONS.exportRoot} and the proxy transform enabled`);
}

async function plugCard() {
  const res = await request('POST', '/api/test/plug', { name: CARD });
  check(res.status === 204, `plugging "${CARD}" did not answer 204`);
  ok(`plug: fixture card "${CARD}" plugged in`);
}

/** The import that auto-import starts for the card, once it has finished; `skip` holds the ids of jobs that were already there, `files` how many it must have done. */
async function waitForJob(files = 5, skip = []) {
  const start = Date.now();
  const finished = async () => {
    const res = await request('GET', '/api/jobs');
    check(res.status === 200, 'GET /api/jobs did not answer 200');
    return res.json.items.find((j) => TERMINAL.has(j.status) && !skip.includes(j.id));
  };
  const job = await until('finished import', SMOKE_BOUNDS.importS, finished);
  check(job.status === 'success', `job ${job.id} ended ${job.status}`);
  check(job.files_done === files, `job ${job.id} has files_done ${job.files_done}, not ${files}`);
  ok(`job: ${job.id} success with ${job.files_done} files done after ${since(start)}`);
  ok(`job item: ${JSON.stringify(job)}`);
  return job;
}

async function checkFolder() {
  const names = (await readdir(DATED_FOLDER)).sort(byCodePoint);
  check(names.join() === EXPECTED_FILES.join(), `${DATED_FOLDER} holds ${names.join(', ') || 'nothing'}`);
  ok(`files: ${shownPath(ROOT, DATED_FOLDER)} holds exactly ${names.join(', ')}`);
}

async function clipOf(job) {
  const res = await request('GET', `/api/jobs/${job.id}/files?per_page=1000`);
  check(res.status === 200, `GET /api/jobs/${job.id}/files did not answer 200`);
  const clip = res.json.items.find((f) => f.relpath?.endsWith(`/${CLIP}`));
  check(clip !== undefined, `job ${job.id} has no ${CLIP} row`);
  return clip;
}

function checkDerived(clip) {
  const derived = clip.results.find((r) => r.location?.startsWith('proxy:'));
  check(derived?.status === 'done', `${CLIP} has no done "proxy:" result from the drop-in transform`);
  ok(`transform: ${CLIP} has a derived result at ${derived.location}`);
}

/**
 * A native run only: the worker lists the tools it knows and, on Windows, raised no complaint about its helper (the build
 * folder's helper/aim-helper.exe must be where the worker looks). The programs of NATIVE_TOOLS must be listed as found: a native run
 * never skips for want of one.
 */
async function checkNativeWorker() {
  const state = await request('GET', '/api/state');
  check(state.status === 200, 'GET /api/state did not answer 200');
  const tools = state.json?.health?.tools;
  check(Array.isArray(tools) && tools.length > 0, 'the worker reports no tools list in /api/state (health.tools)');
  const notifications = await request('GET', '/api/notifications');
  check(notifications.status === 200, 'GET /api/notifications did not answer 200');
  const problem = helperProblem(process.platform, notifications.text);
  check(problem === undefined, problem ?? '');
  const missing = NATIVE_TOOLS.filter((name) => !toolFound(tools, name));
  check(missing.length === 0, missingToolsMessage(process.platform, missing));
  ok(`native: the worker lists ${tools.length} tools${process.platform === 'win32' ? ' and reports no helper problem' : ''}`);
  return tools;
}

async function checkThumbnail(clip) {
  const res = await request('GET', `/api/thumbs/${clip.id}`);
  check(res.status === 200 && res.type === 'image/webp', `the ${CLIP} thumbnail is not a 200 image/webp`);
  ok(`thumbnail: ${CLIP} (row ${clip.id}) is ${res.text}`);
}

/** XXH128 as 32 lower-case hex: the digest the browser sends in its manifest and the worker stores. */
async function xxh128Of(bytes) {
  const hasher = await createXXHash128();
  hasher.init();
  hasher.update(bytes);
  return hasher.digest('hex');
}

/** What a browser posts for one picked file: a new card (a fresh browser id), the file's size, mtime and hash. */
async function manifestOf(bytes) {
  const { mtimeMs } = await stat(UPLOAD_PHOTO);
  const file = { n: 0, relpath: path.basename(UPLOAD_PHOTO), size: bytes.length, mtime: Math.trunc(mtimeMs) };
  return {
    card: { id: randomBytes(16).toString('hex'), name: 'Smoke upload' },
    files: [{ ...file, xxh128: await xxh128Of(bytes) }],
  };
}

async function checkUpload(manifest) {
  const res = await request('POST', '/api/uploads/check', manifest);
  check(res.status === 200, 'POST /api/uploads/check did not answer 200');
  const { send, skipped, ignored, bytes_to_send: bytes } = res.json;
  const one = send.join() === '0' && skipped.length === 0 && ignored.length === 0;
  check(one && bytes === manifest.files[0].size, 'the check did not offer the photo, and only it, to send');
  ok(`upload check: 1 new file, ${bytes} bytes to send`);
}

async function createUpload(manifest) {
  const res = await request('POST', '/api/uploads', manifest);
  check(res.status === 202 && res.json?.send?.join() === '0', 'POST /api/uploads did not answer 202 asking for the photo');
  ok(`upload: job ${res.json.job_id} created`);
  return res.json.job_id;
}

/** The job queues and scans its manifest first; then it takes chunks, from offset 0. */
async function waitForReceiving(jobId) {
  const receiving = async () => {
    const res = await request('GET', `/api/uploads/${jobId}`);
    check(res.status === 200, `GET /api/uploads/${jobId} did not answer 200`);
    return res.json.phase === 'receiving' ? res.json : undefined;
  };
  const offsets = await until(`upload ${jobId} receiving`, SMOKE_BOUNDS.receivingS, receiving);
  check(offsets.files[0]?.offset === 0, `upload ${jobId} does not start the photo at offset 0`);
  ok(`upload offsets: job ${jobId} receiving, the photo at offset 0`);
}

/** The whole photo in one PUT, as the browser sends a file under one chunk's size. */
async function sendChunk(jobId, bytes) {
  const headers = { 'content-type': 'application/octet-stream', 'content-range': `bytes 0-${bytes.length - 1}/${bytes.length}` };
  const res = await request('PUT', `/api/uploads/${jobId}/files/0`, undefined, { raw: bytes, headers });
  check(res.status === 200, `PUT /api/uploads/${jobId}/files/0 did not answer 200`);
  check(res.json.offset === bytes.length && res.json.done === true, 'the chunk did not finish the photo');
  ok(`chunk: ${bytes.length} bytes in one PUT, the photo done`);
}

/** With every wanted file in, the job goes on by itself. */
async function waitForUploadJob(jobId) {
  const start = Date.now();
  const finished = async () => {
    const res = await request('GET', `/api/jobs/${jobId}`);
    check(res.status === 200, `GET /api/jobs/${jobId} did not answer 200`);
    return TERMINAL.has(res.json.status) ? res.json : undefined;
  };
  const job = await until(`finished upload job ${jobId}`, SMOKE_BOUNDS.uploadS, finished);
  check(job.status === 'success', `upload job ${jobId} ended ${job.status}`);
  check(job.files_done === 1, `upload job ${jobId} has files_done ${job.files_done}, not 1`);
  ok(`upload job: ${jobId} success with 1 file done after ${since(start)}`);
}

async function checkUploaded(bytes) {
  const landed = await readFile(UPLOADED).catch(() => undefined);
  check(landed !== undefined, `${UPLOADED} is not there`);
  check((await xxh128Of(landed)) === (await xxh128Of(bytes)), `${UPLOADED} is not the photo sent`);
  ok(`files: ${shownPath(ROOT, UPLOADED)} is the photo sent, byte for byte`);
}

/** A browser upload's round trip: check, create, the offsets, one chunk, the job, the file on disk. */
async function uploadPhoto() {
  const bytes = await readFile(UPLOAD_PHOTO);
  const manifest = await manifestOf(bytes);
  await checkUpload(manifest);
  const jobId = await createUpload(manifest);
  await waitForReceiving(jobId);
  await sendChunk(jobId, bytes);
  await waitForUploadJob(jobId);
  await checkUploaded(bytes);
}

/** The absolute path of a program, found the way the worker finds it (its config folder, the bundled tools, PATH); never a bare name. */
async function programPath(name) {
  check(OPTIONS.configDir !== undefined, 'SMOKE_CONFIG_DIR is not set: a native run looks for programs where the AIM under test does');
  const tools = await import(new URL('../apps/worker/src/tools.ts', import.meta.url).href);
  tools.configureTools({ configDir: OPTIONS.configDir, env: process.env, platform: process.platform });
  const found = await tools.resolveTool(name);
  check(found?.runnable === true, missingToolsMessage(process.platform, [name]));
  return found.path;
}

/** What ffprobe says of the first video stream of `file`: `{ codec_name, width, height }`. */
async function videoStreamOf(file) {
  const ffprobe = await programPath('ffprobe');
  const args = ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height', '-of', 'json', file];
  const stdout = await execBounded(ffprobe, args, TOOL_TIMEOUT_MS, 'ffprobe did not finish reading the clip');
  const stream = JSON.parse(stdout).streams?.[0];
  check(stream !== undefined, `ffprobe found no video stream in ${file}`);
  return stream;
}

/** Native only: the second import, of one clip. The drop-in is off, the video transform and an rclone exporter are on, then the card is plugged. */
async function importVideoClip(first) {
  check(OPTIONS.rcloneDir !== undefined, 'SMOKE_RCLONE_DIR is not set: a native run needs a folder for the rclone exporter');
  const current = await request('GET', '/api/settings');
  check(current.status === 200, 'GET /api/settings did not answer 200');
  const { settings } = current.json;
  const doc = {
    ...settings,
    exporters: [...settings.exporters, rcloneExporter()],
    transforms: [...settings.transforms.map((t) => (t.id === PROXY_TRANSFORM.id ? { ...t, enabled: false } : t)), VIDEO_TRANSFORM],
  };
  const saved = await request('PUT', '/api/settings', doc);
  check(saved.status === 200 && saved.json?.reloaded === true, 'PUT /api/settings (the video transform and the rclone exporter) was not saved and reloaded');
  ok(`settings: the drop-in off, the "${VIDEO_TRANSFORM.type}" transform and an rclone exporter (remote "local") on`);
  await plugVideoCard();
  return waitForJob(1, [first.id]);
}

/**
 * Native only: a card of the one clip, made in the fake devices folder the way the test hook plugs one (under a dot name the fake source skips,
 * then renamed into place), because the fixture cards that hold a real video hold more than one file. The fixture clip keeps its date.
 */
async function plugVideoCard() {
  check(OPTIONS.fakeDir !== undefined, 'SMOKE_FAKE_DIR is not set: a native run makes its one-clip card in the fake devices folder');
  const staged = path.join(OPTIONS.fakeDir, '.video-card');
  const folder = path.join(staged, 'DCIM', '100VIDEO');
  await mkdir(folder, { recursive: true });
  const clip = path.join(folder, VIDEO_CLIP);
  await copyFile(VIDEO_SOURCE, clip);
  const { mtime } = await stat(VIDEO_SOURCE);
  await utimes(clip, mtime, mtime);
  await rename(staged, path.join(OPTIONS.fakeDir, VIDEO_CARD));
  ok(`plug: a card "${VIDEO_CARD}" of one clip, ${VIDEO_CLIP}, in the fake devices folder`);
}

/** The place and status of each result of `row` whose location starts with `<variant>:`. */
const resultsOf = (row, variant) => row.results.filter((r) => r.location?.startsWith(`${variant}:`));

/** Native only: the clip's proxy was encoded by the real ffmpeg (H.264, probed), and both exporters hold the clip and its proxy, byte for byte. */
async function checkVideoClip(job) {
  const row = await clipVideoRow(job);
  const proxies = resultsOf(row, 'proxy');
  check(proxies.length >= 2 && proxies.every((r) => r.status === 'done'), `${VIDEO_CLIP} has ${proxies.length} "proxy:" result(s), not all done: ${JSON.stringify(row.results)}`);
  const dated = path.join('2026', '2026-10-23');
  const original = path.join(OPTIONS.importDir, dated, VIDEO_CLIP);
  // The folder also holds the first import's proxy (the drop-in's copy of the basic card's clip): the encoded one is named for its own source.
  const proxy = path.join(OPTIONS.importDir, 'proxy', dated, VIDEO_CLIP);
  const made = (await readdir(path.dirname(proxy))).sort(byCodePoint);
  check(made.includes(VIDEO_CLIP), `${path.dirname(proxy)} holds ${made.join(', ') || 'nothing'}, no ${VIDEO_CLIP}`);
  const stream = await videoStreamOf(proxy);
  check(stream.codec_name === 'h264', `the proxy ${proxy} is ${stream.codec_name}, not h264: the real ffmpeg did not encode it`);
  ok(`video: ${shownPath(ROOT, proxy)} is ${stream.codec_name} ${stream.width}x${stream.height}, encoded by ffmpeg`);
  const bytes = { original: await readFile(original), proxy: await readFile(proxy) };
  for (const [kind, rel] of [
    ['original', path.join(dated, VIDEO_CLIP)],
    ['proxy', path.join('proxy', dated, VIDEO_CLIP)],
  ]) {
    const copy = await readFile(path.join(OPTIONS.rcloneDir, rel)).catch(() => undefined); // NOSONAR S9382: two files, one after the other, so the first failure is the report
    check(copy !== undefined, `the rclone exporter wrote no ${kind} at ${path.join(OPTIONS.rcloneDir, rel)}`);
    check((await xxh128Of(copy)) === (await xxh128Of(bytes[kind])), `the rclone copy of the ${kind} differs from the folder exporter's`); // NOSONAR S9382: as above
  }
  ok(`rclone: local:${shownPath(ROOT, OPTIONS.rcloneDir)} holds the clip and its proxy, byte for byte`);
}

async function clipVideoRow(job) {
  const res = await request('GET', `/api/jobs/${job.id}/files?per_page=1000`);
  check(res.status === 200, `GET /api/jobs/${job.id}/files did not answer 200`);
  const row = res.json.items.find((f) => f.relpath?.endsWith(`/${VIDEO_CLIP}`));
  check(row !== undefined, `job ${job.id} has no ${VIDEO_CLIP} row`);
  return row;
}

try {
  if (!OPTIONS.native) await checkTools();
  if (!OPTIONS.native) await checkHeifChild();
  if (!OPTIONS.native) await checkImageLicences();
  await waitForHealth();
  if (GIVEN_USER) ok(`setup: skipped, signing in as the user "${USER.username}" the AIM under test has`);
  else await setUp();
  await checkThemeScript();
  await logIn();
  if (OPTIONS.native) await checkNativeWorker();
  await enableImport(await readSettings());
  await plugCard();
  const job = await waitForJob();
  await checkFolder();
  const clip = await clipOf(job);
  checkDerived(clip);
  await checkThumbnail(clip);
  if (OPTIONS.native) await checkVideoClip(await importVideoClip(job));
  await uploadPhoto();
  console.log('smoke PASSED');
} catch (e) {
  console.error(`smoke FAILED: ${e instanceof Error ? e.message : String(e)}`);
  console.error(`last response: ${last}`);
  process.exitCode = 1;
}
