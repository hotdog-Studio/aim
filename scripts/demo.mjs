#!/usr/bin/env node
// Drives the AIM demo (Task 179, D30, SH-11; docs/demo.md): docker-compose.demo.yml is the stack, this script is the hand that plugs the
// cards in. It needs Node 24 and Docker on any OS; the host's folders and files are only copied, never changed.
//
//   node scripts/demo.mjs up [--build]        make ./demo/*, the cards and the image, start the stack, apply demo/settings.json
//   node scripts/demo.mjs plug <card>         "insert" a card into the demo card reader
//   node scripts/demo.mjs unplug [<card>]     take it out (all cards without a name)
//   node scripts/demo.mjs camera on [<card>]  connect the fake camera with the card's DCIM folder (default second-camera)
//   node scripts/demo.mjs camera off          disconnect it
//   node scripts/demo.mjs camera busy [on|off]  another program holds the camera (the fake answers as gphoto2 does)
//   node scripts/demo.mjs drop <card> [inbox|moved]  copy a card into a drop folder (inbox: kept; moved: moved aside after import)
//   node scripts/demo.mjs remote <card>       copy a card into the rclone source's folder
//   node scripts/demo.mjs history             a scripted tour that leaves a history of every kind of job
//   node scripts/demo.mjs cards               list the cards
//   node scripts/demo.mjs down                stop the stack (./demo keeps what AIM wrote)
//   node scripts/demo.mjs reset               stop it and empty ./demo, through the image (what AIM wrote there is root-owned on Linux)
//
// Cards are copied in through a dot folder and one rename, with their file times kept (a file's mtime is part of AIM's dedupe key
// and dates it), the way the e2e stack's plug hook does. Environment: AIM_DEMO_IMAGE (default `aim`), AIM_DEMO_PORT (8090),
// AIM_DEMO_SINK_PORT (8092), AIM_DEMO_NTFY_PORT (8091), AIM_DEMO_ROOT (the checkout as the Docker daemon sees it).
import console from 'node:console';
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { runner } from './run.mjs';

const { AbortSignal, fetch } = globalThis;

export const ROOT = path.join(import.meta.dirname, '..');
export const LOGIN = { username: 'demo', password: 'demo-demo-1' };
/** The folders the stack mounts from ./demo, and the subfolders AIM needs to find there. */
export const DEMO_DIRS = ['config', 'import', 'import/manifests', 'drop', 'drop/inbox', 'drop/moved', 'reader', 'remote', 'camera'];
export const DROP_FOLDERS = ['inbox', 'moved'];
export const DEFAULT_CAMERA_CARD = 'second-camera';
export const CAMERA_STORE = 'store_00010001';

const CARD_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * A card or folder name as the commands take it: one plain path segment, letters, digits, ".", "_" and "-", not starting with a dot. Nothing
 * that can leave the folder it is joined to gets through (".." a slash, a backslash, a drive or an absolute path), so "unplug .." cannot
 * delete beyond ./demo/reader.
 */
export function cardName(name) {
  if (typeof name !== 'string' || name.length > 100 || !CARD_NAME.test(name)) {
    throw new Error(`"${String(name)}" is not a card name: letters, digits, ".", "_" and "-", not starting with a dot`);
  }
  return name;
}

export const COMMANDS = ['up', 'plug', 'unplug', 'camera', 'drop', 'remote', 'history', 'cards', 'down', 'reset', 'help'];

/** `{ command, args, flags }` from the command line; throws on a command or flag it does not know. */
export function parseArgs(argv) {
  const [command = 'help', ...rest] = argv;
  if (!COMMANDS.includes(command)) throw new Error(`Unknown command "${command}"; the commands are ${COMMANDS.join(', ')}`);
  const flags = new Set();
  const args = [];
  for (const arg of rest) {
    if (arg === '--build' || arg === '--help') flags.add(arg.slice(2));
    else if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}`);
    else args.push(arg);
  }
  const need = { plug: 1, drop: 1, remote: 1, camera: 1 }[command] ?? 0;
  if (args.length < need) throw new Error(`"${command}" needs ${need === 1 && command === 'camera' ? 'on, off or busy' : 'a card name'}`);
  return { command, args, flags };
}

/** The demo's environment: where the stack listens, the image, the checkout. */
export function demoEnv(env = process.env) {
  const port = env.AIM_DEMO_PORT ?? '8090';
  return {
    image: env.AIM_DEMO_IMAGE ?? 'aim',
    port,
    base: `http://127.0.0.1:${port}`,
    sink: `http://127.0.0.1:${env.AIM_DEMO_SINK_PORT ?? '8092'}`,
    ntfy: `http://127.0.0.1:${env.AIM_DEMO_NTFY_PORT ?? '8091'}`,
    root: env.AIM_DEMO_ROOT ?? ROOT,
  };
}

/** The roots a card is looked for in, the demo's own first. */
const byName = (a, b) => a.localeCompare(b);

export const cardRoots = (root = ROOT) => [path.join(root, 'test', 'fixtures', 'demo-cards'), path.join(root, 'test', 'fixtures', 'cards')];

/** Card folders by name under `roots`; the first root that has a name wins. A dot name (the stamp folders) is not a card. */
export async function knownCards(roots = cardRoots()) {
  const listings = await Promise.all(roots.map(async (dir) => ({ dir, entries: await readdir(dir, { withFileTypes: true }).catch(() => []) })));
  const found = new Map();
  for (const { dir, entries } of listings) {
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('.') && !found.has(entry.name)) found.set(entry.name, path.join(dir, entry.name));
    }
  }
  return found;
}

/** The folder of card `name`, or an error that says what to build and which cards there are. */
export async function findCard(name, roots = cardRoots()) {
  cardName(name);
  const cards = await knownCards(roots);
  const dir = cards.get(name);
  if (dir !== undefined) return dir;
  const known = [...cards.keys()].toSorted(byName).join(', ');
  const hint = known === '' ? ': none are built yet, run node scripts/demo.mjs up (or node scripts/make-demo-cards.mjs and node scripts/make-fixture-cards.mjs)' : `; the cards are ${known}`;
  throw new Error(`No card "${name}"${hint}`);
}

/** The waits between a denied rename and its retries (the plug hook's: a Windows bind mount holds a folder for a moment after it was removed). */
export const RENAME_BACKOFF_MS = [100, 200, 400, 800, 1600, 3200];
const RENAME_RETRY_CODES = new Set(['EACCES', 'EPERM', 'EBUSY']);

/** Renames, retrying a denied rename with a growing wait; any other error, and the last denial, is thrown. */
export async function renameWithRetry(from, to, { move = rename, wait = sleep } = {}) {
  for (const ms of RENAME_BACKOFF_MS) {
    try {
      return await move(from, to); // NOSONAR a retry: each attempt follows the wait after the one before
    } catch (e) {
      if (!RENAME_RETRY_CODES.has(e?.code)) throw e;
      await wait(ms); // NOSONAR
    }
  }
  return move(from, to);
}

/**
 * Copies `src` to `<parent>/<name>` through `<parent>/.plug-<name>` and one rename, so a poll never sees half a card, with the file
 * times kept. Refuses a name that is already there. Resolves with the final path. `seams` replace the rename and its wait for a test.
 */
export async function copyStaged(src, parent, name, seams) {
  cardName(name);
  const to = path.join(parent, name);
  if (await stat(to).then(() => true, () => false)) throw new Error(`${to} is already there`);
  const staging = path.join(parent, `.plug-${name}`);
  await rm(staging, { recursive: true, force: true });
  await mkdir(parent, { recursive: true });
  await cp(src, staging, { recursive: true, preserveTimestamps: true });
  await renameWithRetry(staging, to, seams);
  return to;
}

/** `KEY=VALUE` lines of the fake gphoto2's state file with `key` set to `value` (removed when `value` is undefined). */
export function withState(text, key, value) {
  const lines = text.split('\n').filter((line) => line !== '' && !line.startsWith(`${key}=`));
  if (value !== undefined) lines.push(`${key}=${value}`);
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}

/** What the compose file reads from the environment. */
const stackEnvOf = (env) => ({ AIM_DEMO_IMAGE: env.image, AIM_DEMO_PORT: env.port, AIM_DEMO_ROOT: env.root });

/** The docker compose arguments for the demo stack. */
export const composeArgs = (...args) => ['compose', '-f', 'docker-compose.demo.yml', '-p', 'aim-demo', ...args];

/** The Dockerfile's text has no line that copies from the demo: `COPY`/`ADD` sources under `demo/` or `scripts/demo/` (the demo is no part of the image). */
export function demoCopies(dockerfile) {
  return dockerfile
    .split('\n')
    .filter((line) => /^\s*(COPY|ADD)\s/i.test(line))
    .filter((line) => line.split(/\s+/).slice(1).filter((tok) => !tok.startsWith('--')).slice(0, -1).some((src) => /^\.?\/?(scripts\/)?demo(\/|$)/.test(src)));
}

// ---------------------------------------------------------------------------------------------------------------------
// The commands. Everything below talks to Docker or the running stack.

const say = (line) => console.log(`demo: ${line}`);

async function makeDirs(demo) {
  await Promise.all(DEMO_DIRS.map((d) => mkdir(path.join(demo, d), { recursive: true })));
}

async function dockerOk(sh, args) {
  return (await sh.run('docker', args, { capture: true })).code === 0;
}

async function ensureImage(sh, env, build) {
  const present = await dockerOk(sh, ['image', 'inspect', env.image]);
  if (present && !build) return;
  say(`building the image ${env.image} (a few minutes the first time)`);
  const code = await sh.exitCode('docker', ['build', '-t', env.image, '--build-arg', 'APP_VERSION=dev', '--build-arg', 'NEXT_PUBLIC_APP_VERSION=dev', '.']);
  if (code !== 0) throw new Error(`docker build failed with exit ${code}`);
}

/** The session of the demo user: cookie and CSRF token. */
async function logIn(env) {
  const res = await fetch(`${env.base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(LOGIN) });
  if (res.status !== 200) throw new Error(`login answered ${res.status}`);
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith('aim_session='))?.split(';')[0];
  const { csrf } = await res.json();
  if (cookie === undefined || typeof csrf !== 'string') throw new Error('login gave no session');
  return { cookie, csrf };
}

/** A request with the session; a body goes as JSON. Resolves `{ status, json }`. */
async function api(env, session, method, urlPath, body) {
  const headers = { cookie: session.cookie };
  if (method !== 'GET') headers['x-aim-csrf'] = session.csrf;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(env.base + urlPath, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  return { status: res.status, json: res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : undefined, text };
}

async function until(what, limitS, attempt, intervalMs = 1000) {
  const deadline = Date.now() + limitS * 1000;
  for (;;) {
    const value = await attempt();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`no ${what} within ${limitS} s`);
    await sleep(intervalMs); // NOSONAR a poll is the point of this loop
  }
}

async function applySettings(env, session) {
  const doc = JSON.parse(await readFile(path.join(ROOT, 'demo', 'settings.json'), 'utf8'));
  const res = await until('settings saved', 60, async () => {
    const r = await api(env, session, 'PUT', '/api/settings', doc);
    return r.status === 503 ? undefined : r;
  });
  if (res.status !== 200) throw new Error(`PUT /api/settings answered ${res.status}: ${res.text.slice(0, 600)}`);
  say('demo/settings.json applied: sources, exporters, transforms and notifiers');
}

async function up(sh, env, flags) {
  const demo = path.join(ROOT, 'demo');
  await makeDirs(demo);
  // The fixture cards are built by this checkout's own tools (needs `corepack pnpm install` once); the demo cards in the lane's container.
  // The two scripts write to different folders and do not depend on each other (the showcase runs them together too).
  const scripts = ['make-fixture-cards.mjs', 'make-demo-cards.mjs'];
  const codes = await Promise.all(scripts.map((script) => sh.exitCode(process.execPath, [path.join(ROOT, 'scripts', script)])));
  for (const [i, script] of scripts.entries()) {
    if (codes[i] !== 0) say(`${script} failed (exit ${codes[i]}); the cards it makes will be missing`);
  }
  await ensureImage(sh, env, flags.has('build'));
  const code = await sh.exitCode('docker', composeArgs('up', '-d', '--build', '--wait'), { env: stackEnvOf(env) });
  if (code !== 0) throw new Error(`docker compose up failed with exit ${code}`);
  const session = await until('login', 60, () => logIn(env).catch(() => undefined));
  await applySettings(env, session);
  say(`AIM is at ${env.base} (log in as ${LOGIN.username} / ${LOGIN.password}); ntfy at ${env.ntfy}/aim-demo; the webhook sink at ${env.sink}`);
  say('next: `node scripts/demo.mjs plug holiday`, or `node scripts/demo.mjs history`; see docs/demo.md');
}

async function plug(args) {
  const [name] = args;
  const dir = await findCard(name);
  await copyStaged(dir, path.join(ROOT, 'demo', 'reader'), name);
  say(`card "${name}" is in the card reader`);
}

async function unplug(args) {
  const reader = path.join(ROOT, 'demo', 'reader');
  const names = args.length > 0 ? args.map((name) => cardName(name)) : (await readdir(reader, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name);
  await Promise.all(names.map((name) => rm(path.join(reader, name), { recursive: true, force: true })));
  say(names.length === 0 ? 'the card reader is empty' : `took out: ${names.join(', ')}`);
}

async function camera(args) {
  const folder = path.join(ROOT, 'demo', 'camera');
  const stateFile = path.join(folder, '.state');
  const state = await readFile(stateFile, 'utf8').catch(() => '');
  const [action, extra] = args;
  const storeOf = async () => (await readdir(folder).catch(() => [])).filter((n) => n.startsWith('store_'));
  if (action === 'on') {
    const card = await findCard(extra ?? DEFAULT_CAMERA_CARD);
    await Promise.all((await storeOf()).map((n) => rm(path.join(folder, n), { recursive: true, force: true })));
    await mkdir(path.join(folder, CAMERA_STORE), { recursive: true });
    await cp(path.join(card, 'DCIM'), path.join(folder, CAMERA_STORE, 'DCIM'), { recursive: true, preserveTimestamps: true });
    await writeFile(stateFile, withState(state, 'BUSY', undefined));
    say(`the camera is connected with the DCIM folder of "${extra ?? DEFAULT_CAMERA_CARD}"`);
  } else if (action === 'off') {
    await Promise.all((await storeOf()).map((n) => rm(path.join(folder, n), { recursive: true, force: true })));
    say('the camera is disconnected');
  } else if (action === 'busy') {
    const on = extra !== 'off';
    await mkdir(folder, { recursive: true });
    await writeFile(stateFile, withState(state, 'BUSY', on ? '1' : undefined));
    say(on ? 'another program holds the camera now' : 'the camera is free again');
  } else {
    throw new Error('camera takes on [<card>], off or busy [on|off]');
  }
}

async function drop(args) {
  const [name, folder = 'inbox'] = args;
  if (!DROP_FOLDERS.includes(folder)) throw new Error(`The drop folders are ${DROP_FOLDERS.join(' and ')}`);
  await copyStaged(await findCard(name), path.join(ROOT, 'demo', 'drop', folder), name);
  say(`"${name}" is in the drop folder ${folder}; AIM imports it once it has settled`);
}

async function remote(args) {
  const [name] = args;
  await copyStaged(await findCard(name), path.join(ROOT, 'demo', 'remote'), name);
  say(`"${name}" is in the rclone source's folder`);
}

async function cards() {
  const found = await knownCards();
  for (const name of [...found.keys()].toSorted(byName)) console.log(`${name}${found.get(name).includes('demo-cards') ? '  (demo)' : ''}`);
}

async function down(sh, env, clean) {
  await sh.exitCode('docker', composeArgs('down', '--remove-orphans'), { env: stackEnvOf(env) });
  if (clean) {
    // What the container wrote is root-owned on Linux, so ./demo is emptied through the image (scripts/preflight-image.mjs does the same).
    const demo = path.join(env.root, 'demo');
    const code = await sh.exitCode('docker', ['run', '--rm', '--entrypoint', 'sh', '-v', `${demo}:/demo`, env.image, '-c', 'rm -rf /demo/config /demo/import /demo/drop /demo/reader /demo/remote /demo/camera']);
    say(code === 0 ? './demo is empty' : `emptying ./demo failed (exit ${code}); is the image ${env.image} built?`);
  }
  say('the stack is down');
}

// ---------------------------------------------------------------------------------------------------------------------
// The tour.

const TERMINAL = new Set(['success', 'partial', 'failed', 'cancelled']);

async function jobsOf(env, session) {
  return (await api(env, session, 'GET', '/api/jobs')).json?.items ?? [];
}

/** The newest job of `volume` newer than `after`, once it has ended (or `until` says to stop waiting). */
async function waitJob(env, session, volume, after, { limitS = 180, running = false } = {}) {
  return await until(`job for ${volume}`, limitS, async () => {
    const job = (await jobsOf(env, session)).find((j) => j.volume_id === volume && j.id > after);
    if (job === undefined) return undefined;
    return TERMINAL.has(job.status) || (running && job.status === 'running') ? job : undefined;
  });
}

/** The job's live view while it runs (files done so far), from the state snapshot; undefined when none of the volume's newer jobs is running. */
async function runningView(env, session, volume, after) {
  const state = (await api(env, session, 'GET', '/api/state')).json;
  return (state?.jobs ?? []).find((j) => j.volume_id === volume && j.id > after && j.status === 'running');
}

/** The phases of the copy itself: after the scan and before the finish. */
const COPY_PHASES = new Set(['transforming', 'copying', 'uploading']);

/**
 * Waits until a job of `volume` newer than `after` is running its copy, so an interruption (a cancel, a pulled card, a
 * restart) lands in the middle of it; or until the job has ended before that was seen (a poll is a second, a short card can be quicker).
 * Resolves `{ midway, job }`: the live view when midway, else the ended job's row.
 */
async function waitMidway(env, session, volume, after) {
  return await until(`job for ${volume} to be running`, 180, async () => {
    const live = await runningView(env, session, volume, after);
    // Partway: in the copy (a file counts as done only when the last destination has it, so the count stays 0 for most of the copy), not in the scan before it or the finish after it.
    if (live !== undefined && COPY_PHASES.has(live.phase)) return { midway: true, job: live };
    const ended = (await jobsOf(env, session)).find((j) => j.volume_id === volume && j.id > after && TERMINAL.has(j.status));
    return ended === undefined ? undefined : { midway: false, job: ended };
  }, 300);
}

/** Waits until the card `volume` has left the reader as AIM sees it. */
async function waitGone(env, session, volume) {
  await until(`${volume} to leave`, 60, async () => (((await api(env, session, 'GET', '/api/state')).json.devices ?? []).some((d) => d.id === volume) ? undefined : true));
}

const lastJobId = async (env, session) => (await jobsOf(env, session))[0]?.id ?? 0;

/** What a card's row says once AIM has checked it and found nothing new: the worker's `NOTHING_NEW_MESSAGE` (the demo tests pin the two together). */
export const NOTHING_NEW_MESSAGE = 'Checked: nothing new to import';

/**
 * The card `volume`'s row in a state snapshot once it says it was checked and has nothing new, else undefined. A check that finds nothing
 * leaves no job, so the row is the only place the check shows.
 */
export function checkedNothingNew(state, volume) {
  const row = (state?.devices ?? []).find((d) => d.id === volume);
  return row?.state === 'done' && row.message === NOTHING_NEW_MESSAGE ? row : undefined;
}

/** The tour's steps: what each does and why it is worth seeing. Each resolves with a line about its outcome. */
function tourSteps(ctx) {
  const { env, session, sh } = ctx;
  const note = (job) => [`job ${job.id} ${job.status}`, job.files_done === undefined ? '' : `, ${job.files_done} done`, job.files_skipped ? `, ${job.files_skipped} skipped` : ''].join('');
  const insert = async (name, volume) => {
    const after = await lastJobId(env, session);
    await plug([name]);
    return waitJob(env, session, volume ?? `demo-${name}`, after);
  };
  const settingsWith = async (patch) => {
    const current = (await api(env, session, 'GET', '/api/settings')).json.settings;
    const res = await api(env, session, 'PUT', '/api/settings', patch(globalThis.structuredClone(current)));
    if (res.status !== 200) throw new Error(`settings: ${res.status} ${res.text.slice(0, 300)}`);
  };
  const setBackup = (enabled) => settingsWith((doc) => {
    for (const e of doc.exporters) if (e.id === 'backup') e.enabled = enabled;
    return doc;
  });
  return [
    ['a card with a RAW-less happy path (basic)', async () => note(await insert('basic'))],
    ['the same card put in again: a check that finds nothing new and leaves no job', async () => {
      await unplug(['basic']);
      await waitGone(env, session, 'demo-basic');
      const after = await lastJobId(env, session);
      await plug(['basic']);
      // No job comes of it: the card's row says it was checked (this waited for a job for 180 s before, and found none).
      await until('the card to say it was checked and has nothing new', 60, async () => checkedNothingNew((await api(env, session, 'GET', '/api/state')).json, 'demo-basic'));
      const added = (await jobsOf(env, session)).filter((j) => j.volume_id === 'demo-basic' && j.id > after);
      if (added.length > 0) throw new Error(`${note(added[0])}: a job was started although every file is remembered`);
      return `the card's row says "${NOTHING_NEW_MESSAGE}" and no job was added: every file is remembered, none is copied again`;
    }],
    ['holiday: 24 photos on two days, a RAW pair, HEIC, MPO, clips, a voice memo', async () => note(await insert('holiday'))],
    ['brackets: an HDR bracket, a panorama, a focus stack and a timelapse', async () => note(await insert('brackets'))],
    ...['braw', 'p2', 'xdroot', 'red', 'canon-cinema', 'sony-xavc', 'avchd', 'action-cams'].map((name) => [`pro card ${name}`, async () => note(await insert(name))]),
    ['a photo with no EXIF date (noexif)', async () => note(await insert('noexif'))],
    ['a USB stick with no camera folder (usb-stick): AIM leaves it alone', async () => {
      await plug(['usb-stick']);
      await until('usb-stick as not_camera', 30, async () => ((await api(env, session, 'GET', '/api/state')).json.devices ?? []).find((d) => d.id === 'demo-usb-stick' && d.state === 'not_camera'));
      return 'listed as not a camera, no job';
    }],
    ['duplicate file names (dupes), and the backup destination that needs a mount: a partial job', async () => {
      await setBackup(true);
      try {
        return note(await insert('dupes'));
      } finally {
        await setBackup(false);
      }
    }],
    ['a big card cancelled while it runs (big)', async () => {
      const after = await lastJobId(env, session);
      await plug(['big']);
      const { midway, job } = await waitMidway(env, session, 'demo-big', after);
      if (midway) await api(env, session, 'POST', `/api/jobs/${job.id}/cancel`);
      const ended = await waitJob(env, session, 'demo-big', after);
      return midway ? `cancelled while ${job.phase}: ${note(ended)}` : `finished before it could be cancelled: ${note(ended)}`;
    }],
    ['a card pulled out during its import (many)', async () => {
      const after = await lastJobId(env, session);
      await plug(['many']);
      const { midway, job } = await waitMidway(env, session, 'demo-many', after);
      if (midway) await unplug(['many']);
      const ended = await waitJob(env, session, 'demo-many', after);
      return midway ? `pulled while ${job.phase}: ${note(ended)}` : `finished before it could be pulled: ${note(ended)}`;
    }],
    ['a folder dropped into the drop inbox, and one moved aside after import', async () => {
      const after = await lastJobId(env, session);
      await drop(['pair-sidecar', 'inbox']);
      await drop(['basic', 'moved']);
      const [a, b] = await Promise.all([waitJob(env, session, 'drop-pair-sidecar', after), waitJob(env, session, 'drop-basic', after)]);
      return `${note(a)}; ${note(b)}`;
    }],
    ['a folder on the rclone remote', async () => {
      const after = await lastJobId(env, session);
      await remote(['zoom-recorder']);
      return note(await waitJob(env, session, 'rclone-demo~local-zoom-recorder', after, { limitS: 240 }));
    }],
    ['the worker restarted in the middle of an import: an interrupted job (big, again)', async () => {
      // Every card goes first: after a restart AIM meets each card in the reader as new and checks it (nothing to copy, so no job, but a row on the card each).
      await unplug([]);
      await until('the reader to be empty', 60, async () => (((await api(env, session, 'GET', '/api/state')).json.devices ?? []).some((d) => d.id.startsWith('demo-')) ? undefined : true));
      const after = await lastJobId(env, session);
      await plug(['big']);
      const { midway, job } = await waitMidway(env, session, 'demo-big', after);
      if (!midway) return `finished before it could be interrupted: ${note(job)}`;
      // The stop is a SIGTERM with a grace period: a job that can finish inside it does, so the outcome is read back and told as it is.
      await sh.exitCode('docker', composeArgs('restart', 'aim'), { env: stackEnvOf(env) });
      const fresh = await until('login after the restart', 90, () => logIn(env).catch(() => undefined));
      const row = (await api(env, fresh, 'GET', `/api/jobs/${job.id}`)).json;
      return `restarted while ${job.phase}: job ${job.id} reads ${row?.status} (${row?.message ?? 'no message'})`;
    }],
    ['the camera', async () => {
      const after = await lastJobId(env, session);
      await camera(['on', 'second-camera']);
      const job = await waitJob(env, session, 'ptp-6012345', after);
      await camera(['off']);
      return note(job);
    }],
  ];
}

async function history(env, sh) {
  const session = await logIn(env);
  const steps = tourSteps({ env, session, sh });
  let n = 0;
  for (const [title, run] of steps) {
    n += 1;
    say(`${n}/${steps.length} ${title}`);
    try {
      say(`   ${await run()}`); // NOSONAR the tour is a story: one step after the other
    } catch (e) {
      say(`   skipped: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  say('the history is there: Dashboard, Jobs, Cards and Notifications have something to show');
}

/** What `help` prints. */
export const USAGE = [
  'Usage: node scripts/demo.mjs <command>',
  '',
  'Commands: up [--build], plug <card>, unplug [<card>], camera on [<card>] | off | busy [on|off], drop <card> [inbox|moved],',
  'remote <card>, history, cards, down, reset. docs/demo.md has the tour.',
].join('\n');

export async function main(argv, env = process.env) {
  const { command, args, flags } = parseArgs(argv);
  const demo = demoEnv(env);
  const sh = runner(ROOT, env);
  switch (command) {
    case 'up':
      return await up(sh, demo, flags);
    case 'plug':
      return await plug(args);
    case 'unplug':
      return await unplug(args);
    case 'camera':
      return await camera(args);
    case 'drop':
      return await drop(args);
    case 'remote':
      return await remote(args);
    case 'history':
      return await history(demo, sh);
    case 'cards':
      return await cards();
    case 'down':
      return await down(sh, demo, false);
    case 'reset':
      return await down(sh, demo, true);
    default:
      return console.log(USAGE);
  }
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (e) {
    console.error(`demo: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
