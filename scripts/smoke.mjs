#!/usr/bin/env node
// The image smoke test (plan Task 57, R153). Drives the e2e stack (docker-compose.e2e.yml) over
// HTTP from a first start to a finished import of the `basic` fixture card, then checks the two
// things only the shipped image can show: a video thumbnail made by its ffmpeg, and the drop-in
// transform mounted into /config/plugins (loaded at the worker's start, `zod` resolved through the
// app's modules). Last, a browser upload's round trip (plan Task 81): one photo checked, created,
// sent in one chunk through the web's streaming route, and imported. One line per step; the first
// failure prints the last response and exits 1. First it runs each tool the image was given for a transform (R534,
// `toolCheck`) in a container of its own, SMOKE_IMAGE (default `aim`).
//
//   docker compose -f docker-compose.e2e.yml -p aim-e2e up -d --wait
//   node scripts/smoke.mjs                   # SMOKE_URL=http://127.0.0.1:8000 by default
//
// It needs a fresh stack: /setup answers 409 once ./e2e/config holds a user.
//
// SMOKE_EXPORT_ROOT (default /import: the folder exporter's root as the worker sees it) and SMOKE_IMPORT_DIR (default ./e2e/import: the
// same folder as this script sees it) point it at another stack, and SMOKE_NATIVE=1 makes it the check of a build folder started on this
// machine (scripts/preflight-native.mjs, Task 191): no image to run tools in, the worker's tools list and helper checked, and, until
// Task 200 makes ffmpeg required, the thumbnail step skipped when ffmpeg is not installed. See scripts/smoke-options.mjs.
import { execFile } from 'node:child_process';
import console from 'node:console';
import { randomBytes } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { byCodePoint } from '../apps/web/cypress/support/code-point.ts';
import { HEAD_SCRIPT } from '../apps/web/src/lib/theme.ts';
import { helperProblem, shownPath, smokeOptions, toolFound } from './smoke-options.mjs';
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
// The dnglab release the image was built to ship: the Dockerfile's one pin (R541), so a bump cannot leave this behind.
const DNGLAB_VERSION = /^ARG DNGLAB_VERSION=(\d{1,3}\.\d{1,3}\.\d{1,3})$/m.exec(await readFile(path.join(ROOT, 'Dockerfile'), 'utf8'))?.[1];
if (DNGLAB_VERSION === undefined) throw new Error('the Dockerfile has no `ARG DNGLAB_VERSION=x.y.z` line');
// The restic release the image was built to ship: the Dockerfile's one pin (R541, R598), read like the dnglab one.
const RESTIC_VERSION = /^ARG RESTIC_VERSION=(\d{1,3}\.\d{1,3}\.\d{1,3})$/m.exec(await readFile(path.join(ROOT, 'Dockerfile'), 'utf8'))?.[1];
if (RESTIC_VERSION === undefined) throw new Error('the Dockerfile has no `ARG RESTIC_VERSION=x.y.z` line');
// What a tool in the image must answer, one per tool a transform needs (R534): a cold container starts in seconds.
const TOOLS = [
  ['ffmpeg', ['-version'], 'ffmpeg version'],
  ['ffprobe', ['-version'], 'ffprobe version'],
  ['rclone', ['version'], 'rclone v'],
  // libheif 1.15's tools have no --version (they print usage and exit 0): ask for the HEVC decoder the transform needs.
  ['heif-convert', ['--list-decoders'], 'libde265'],
  // The HDR merge's tools (Hugin's align_image_stack has no --version; -h prints its usage and exits 0).
  ['align_image_stack', ['-h'], 'align_image_stack: align overlapping images'],
  ['enfuse', ['--version'], 'enfuse '],
  // The panorama's chain: hugin-tools (pano_modify -h exits 0; hugin_executor exits 255 for its help, so it is not asked) and enblend,
  // which hugin_executor blends with.
  ['pano_modify', ['-h'], 'pano_modify: change output parameters'],
  ['enblend', ['--version'], 'enblend '],
  // `dnglab --version` prints "dnglab x.y.z": the pinned release, not merely some dnglab.
  ['dnglab', ['--version'], `dnglab ${DNGLAB_VERSION}`],
  // `restic version` prints "restic x.y.z compiled with go...": the pinned release, not merely some restic (the Restic exporter, R598).
  ['restic', ['version'], `restic ${RESTIC_VERSION} `],
  // util-linux's blockdev: the block source runs `blockdev --setro` before every card mount, and refuses the card without it (Task 153, D3).
  ['blockdev', ['--version'], 'blockdev from util-linux'],
];
const TOOL_TIMEOUT_MS = 60_000;
const USER = { username: 'smoke', password: randomBytes(6).toString('hex') };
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
const POLL_MS = 1000;
const REQUEST_TIMEOUT_MS = 30_000;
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
    last = `docker run ${IMAGE} ${what} -> ${e.stderr || e.message}`;
    throw new Error(`the image ${IMAGE} cannot run ${what}`, { cause: e });
  }
  check(output.includes(expected), `${what} in the image ${IMAGE} did not say "${expected}"`);
  ok(`image: ${what} runs and says "${expected}"`);
}

/** Every tool a transform needs, one after the other: each one's container is quick and the first failure is the report. */
async function checkTools() {
  for (const [tool, args, expected] of TOOLS) await toolCheck(tool, args, expected); // NOSONAR one container at a time by design: ordered log lines, and the first failure is the report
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
    last = `${what} -> ${e.cause?.code ?? e.message}`;
    throw e;
  }
  const type = res.headers.get('content-type') ?? '';
  const text = type.startsWith('image/') ? `${(await res.arrayBuffer()).byteLength} bytes of ${type}` : await res.text();
  last = `${what} -> ${res.status}\n${shortened(text)}`;
  return { status: res.status, type, text, headers: res.headers, json: type.includes('json') ? JSON.parse(text) : undefined };
}

/** Calls `attempt` every POLL_MS until it returns something other than undefined; fails after `limitS`. */
async function until(what, limitS, attempt, deadline = Date.now() + limitS * 1000) {
  const value = await attempt();
  if (value !== undefined) return value;
  check(Date.now() < deadline, `no ${what} within ${limitS} s`);
  await sleep(POLL_MS);
  return until(what, limitS, attempt, deadline);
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
  await until('GET /api/health 200', 60, healthy);
  ok(`health: 200 from ${BASE_URL} after ${since(start)}`);
}

async function setUp() {
  const res = await request('POST', '/api/auth/setup', { ...USER, confirm: USER.password });
  check(res.status === 201, 'setup did not answer 201 (it needs an empty ./e2e/config)');
  ok(`setup: user "${USER.username}" created`);
}

/**
 * The built page carries the theme script where it must (SW-B-08): the signed-out /login page, as the image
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
  const res = await until('answer from the worker', 30, answered);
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

/** The import that auto-import starts for the card, once it has finished. */
async function waitForJob() {
  const start = Date.now();
  const finished = async () => {
    const res = await request('GET', '/api/jobs');
    check(res.status === 200, 'GET /api/jobs did not answer 200');
    return res.json.items.find((j) => TERMINAL.has(j.status));
  };
  const job = await until('finished import', 120, finished);
  check(job.status === 'success', `job ${job.id} ended ${job.status}`);
  check(job.files_done === 5, `job ${job.id} has files_done ${job.files_done}, not 5`);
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
 * A native run only: the worker lists the tools it knows (Task 190) and, on Windows, raised no complaint about its helper (the build
 * folder's helper/aim-helper.exe must be where the worker looks). What a tool's entry says is not asserted: the box may have none.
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
  ok(`native: the worker lists ${tools.length} tools${process.platform === 'win32' ? ' and reports no helper problem' : ''}`);
  return tools;
}

/**
 * TEMPORARY (Task 200 deletes this function and calls checkThumbnail itself): a native run on a machine without ffmpeg cannot make a
 * video thumbnail, and ffmpeg is not yet a required tool of the native preflight, so that step is skipped there, with one line.
 */
async function checkThumbnailUnlessNativeWithoutFfmpeg(clip, tools) {
  if (OPTIONS.native && !toolFound(tools, 'ffmpeg')) {
    ok(`thumbnail: SKIPPED for ${CLIP} (a native run without ffmpeg installed; Task 200 makes it required)`);
    return;
  }
  await checkThumbnail(clip);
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
  const offsets = await until(`upload ${jobId} receiving`, 60, receiving);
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
  const job = await until(`finished upload job ${jobId}`, 120, finished);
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

try {
  if (!OPTIONS.native) await checkTools();
  await waitForHealth();
  await setUp();
  await checkThemeScript();
  await logIn();
  const tools = OPTIONS.native ? await checkNativeWorker() : [];
  await enableImport(await readSettings());
  await plugCard();
  const job = await waitForJob();
  await checkFolder();
  const clip = await clipOf(job);
  checkDerived(clip);
  await checkThumbnailUnlessNativeWithoutFfmpeg(clip, tools);
  await uploadPhoto();
  console.log('smoke PASSED');
} catch (e) {
  console.error(`smoke FAILED: ${e instanceof Error ? e.message : String(e)}`);
  console.error(`last response: ${last}`);
  process.exitCode = 1;
}
