#!/usr/bin/env node
// The image smoke test (plan Task 57, R153). Drives the e2e stack (docker-compose.e2e.yml) over
// HTTP from a first start to a finished import of the `basic` fixture card, then checks the two
// things only the shipped image can show: a video thumbnail made by its ffmpeg, and the drop-in
// transform mounted into /config/plugins (loaded at the worker's start, `zod` resolved through the
// app's modules). One line per step; the first failure prints the last response and exits 1.
//
//   docker compose -f docker-compose.e2e.yml -p aim-e2e up -d --wait
//   node scripts/smoke.mjs                   # SMOKE_URL=http://127.0.0.1:8000 by default
//
// It needs a fresh stack: /setup answers 409 once ./e2e/config holds a user.
import console from 'node:console';
import { randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';

const { AbortSignal, fetch } = globalThis;

const BASE_URL = process.env.SMOKE_URL ?? 'http://127.0.0.1:8000';
const USER = { username: 'smoke', password: randomBytes(6).toString('hex') };
const CARD = 'basic';
const CLIP = 'MOV00004.MP4';
// The originals of the basic card under TZ=UTC and the default date layout (the proxy lands in proxy/).
const DATED_FOLDER = path.join(import.meta.dirname, '..', 'e2e', 'import', '2026', '2026-10-23');
const EXPECTED_FILES = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.ARW', 'DSC00003.JPG', CLIP];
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
  config: { root: '/import', folder_template: '{variant}/{YYYY}/{YYYY}-{MM}-{DD}' },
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

/** A Next HTML page (a 404) runs to kilobytes of markup; its head says enough. */
const shortened = (text) => (text.length > MAX_SHOWN ? text.slice(0, MAX_SHOWN) + '…' : text);

/** One request with the session cookie and, unless a GET, the CSRF header. A JSON body is parsed. */
async function request(method, urlPath, body) {
  const what = `${method} ${urlPath}`;
  const headers = { cookie };
  if (method !== 'GET') headers['x-aim-csrf'] = csrf;
  if (body !== undefined) headers['content-type'] = 'application/json';
  let res;
  try {
    res = await fetch(BASE_URL + urlPath, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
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
  ok('settings: a folder exporter at /import and the proxy transform enabled');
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
  const names = (await readdir(DATED_FOLDER)).sort((a, b) => a.localeCompare(b));
  check(names.join() === EXPECTED_FILES.join(), `${DATED_FOLDER} holds ${names.join(', ') || 'nothing'}`);
  ok(`files: e2e/import/2026/2026-10-23 holds exactly ${names.join(', ')}`);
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

async function checkThumbnail(clip) {
  const res = await request('GET', `/api/thumbs/${clip.id}`);
  check(res.status === 200 && res.type === 'image/webp', `the ${CLIP} thumbnail is not a 200 image/webp`);
  ok(`thumbnail: ${CLIP} (row ${clip.id}) is ${res.text}`);
}

try {
  await waitForHealth();
  await setUp();
  await logIn();
  await enableImport(await readSettings());
  await plugCard();
  const job = await waitForJob();
  await checkFolder();
  const clip = await clipOf(job);
  checkDerived(clip);
  await checkThumbnail(clip);
  console.log('smoke PASSED');
} catch (e) {
  console.error(`smoke FAILED: ${e instanceof Error ? e.message : String(e)}`);
  console.error(`last response: ${last}`);
  process.exitCode = 1;
}
