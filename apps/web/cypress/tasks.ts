// The e2e suite's node side: the `cy.task` handlers cypress.config.ts registers. A path a
// spec passes is relative to the REPO root, where the e2e stack's binds live (`e2e/import/<root>`
// is the container's `/import/<root>`), and must stay under `e2e/`. There is no rm or chmod: on
// Jenkins what the stack wrote is root-owned, out of the agent user's reach. The exceptions are the browser's own downloads folder (`takeDownload` reads a file the
// browser saved there and removes it) and `e2e/drop`, the stack's `/drop` (flow 9; the stack has mounted it read-write, though production's
// default is `:ro`): these tasks write there as the runner's user (the runner makes the folder before
// `up`), so they may empty it too; the stack's after-import step can write there as root (a done
// folder), which `dropClear` removes through the stack. Waiting for
// the stack happens here too: a bounded poll sends the browser session's cookie to the
// stack's base URL from Node, so no spec or command waits a fixed time in the browser. The nightly
// lanes' services are driven from here as well: Immich's first admin and API key,
// ntfy's cached messages, and the loop helper that plugs a card image in as a loop device.
import { execFile } from 'node:child_process';
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { JobRow } from '@aim/core/db';
import type { HealthView, JobStatus } from '@aim/core/events';
import { byCodePoint } from './support/code-point.ts';
import { CSRF_HEADER, IMMICH_START_MS, REQUEST_TIMEOUT_MS } from './support/stack.ts';

const isNotFound = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === 'ENOENT';
const execFileAsync = promisify(execFile);

/** A job as `GET /api/jobs` lists it (the counters as the jobs table holds them). */
export type JobItem = Omit<JobRow, 'settings_snapshot' | 'status'> & { status: JobStatus };

/** How the worker's last delivery for one notifier went (`/api/state` `health.notifiers`). */
export type NotifierDelivery = HealthView['notifiers'][string];

/** What `stackSql` answers: the rows of a query, or how many rows a change touched. */
export interface StackSqlResult {
  rows: unknown[];
  changes: number;
}

/** The browser session, as a request from the node side carries it. */
export interface StackSession {
  /** `aim_session=<token>`. */
  cookie: string;
  /** The session's CSRF token, for a POST. */
  csrf?: string;
}

/** A stack response: its status, and its body as JSON (as text when it is not JSON). */
export interface StackAnswer {
  status: number;
  body: unknown;
}

/** A bounded wait: ask every `intervalMs` until the answer is in, for at most `timeoutMs`. */
export interface Polling {
  session: StackSession;
  intervalMs: number;
  timeoutMs: number;
}

/** A bounded wait for a file the browser saves into its downloads folder `dir`. */
export interface DownloadPoll {
  dir: string;
  intervalMs: number;
  timeoutMs: number;
}

/** A file `takeDownload` took: the name the browser saved it under and what it holds. */
export interface TakenDownload {
  name: string;
  text: string;
}

/** What `immichBootstrap` answers: the secret of a new API key with every permission. */
export interface ImmichKey {
  apiKey: string;
}

/** Wait for `count` messages on ntfy `topic` at `server` (as this machine reaches it). */
export interface NtfyPoll {
  server: string;
  topic: string;
  count: number;
  intervalMs: number;
  timeoutMs: number;
}

/** A message as ntfy's JSON poll API lists it: `title` as ntfy decoded it from the header. */
export interface NtfyMessage {
  id: string;
  time: number;
  event: string;
  topic: string;
  title?: string;
  message?: string;
}

/**
 * The card image the loop helper plugged in: its loop device, and its filesystem's UUID (the
 * worker's id for the card).
 */
export interface LoopCard {
  dev: string;
  uuid: string;
}

/**
 * Fixture card `name` (`test/fixtures/cards/<name>`) dropped whole as the drop folder's `folder`;
 * `marked` puts the `.aim-ready` marker file beside its files, in the same rename, so the walker's
 * first sight of the folder already holds it (a sync script saying the folder is complete).
 */
export interface DropCard {
  name: string;
  folder: string;
  marked?: boolean;
}

/**
 * The file `relpath` of fixture card `name`, dropped into the drop folder's `folder` as `as` (its
 * relpath when left out); `folder` '' is the drop folder's top level, the root card's. A folder not
 * there yet arrives whole with the file, in one rename.
 */
export interface DropFile {
  name: string;
  relpath: string;
  folder: string;
  as?: string;
}

/** A fixture card's files, copied into the fake camera's store under `to` (a relative folder; the store's top level when left out). */
export interface CameraPart {
  card: string;
  to?: string;
}

/**
 * The fake camera plugged in: one store (`store_00010001`) holding every part, in one
 * rename, so the worker's poll sees all of it or none. The identity keys are what the fake gphoto2
 * answers (test/fixtures/bin/gphoto2: `MAKER` Nikon Corporation, `MODEL` Nikon Z 6_2, `SERIAL`
 * 6012345, `PORT` usb:001,004 when left out). Plugging replaces the camera's state.
 */
export interface CameraPlug {
  parts: CameraPart[];
  maker?: string;
  model?: string;
  serial?: string;
  port?: string;
  /** The model `--auto-detect` lists (the summary's `model` when left out): a phone lists a generic row there and names itself in `--summary`. */
  listed?: string;
  /** Seconds each file takes to download, so a spec can watch the `downloading` phase. */
  delay?: number;
  /** Another program holds the camera from its first poll (the row reads "Camera busy or locked" until `cameraBusy(false)`). */
  busy?: boolean;
}

/** Wait until the fake camera has been asked for its `--summary` `atLeast` times. */
export interface CameraPoll {
  atLeast: number;
  intervalMs: number;
  timeoutMs: number;
}

// A type, not an interface: Cypress's task map wants the index signature only a type literal has.
export type E2eTasks = {
  /** Every file under `dir`, as sorted POSIX paths relative to it; none when `dir` does not exist. */
  readTree(dir: string): Promise<string[]>;
  /**
   * The first `.json` file in the browser's downloads folder `dir` (an absolute path under apps/web/cypress/) once there is one, its name and its text, the file removed: the
   * next download is found by itself, whatever name the browser gave it. Past `timeoutMs` an error with the names the folder held.
   */
  takeDownload(poll: DownloadPoll): Promise<TakenDownload>;
  /** Whether anything (file or directory) is at `p`. */
  exists(p: string): Promise<boolean>;
  /**
   * One SQL statement on the stack's database (`/config/aim.db`), run inside its `aim` container
   * by the worker's own better-sqlite3, for a state no API can reach (a session last slid minutes
   * ago). `params` bind its `?`s in order.
   */
  stackSql(statement: { sql: string; params?: unknown[] }): Promise<StackSqlResult>;
  /**
   * `POST /api/test/reset`, asked again while the web answers 503 (its worker not listening yet):
   * the first other answer; past `timeoutMs` an error with the last 503's body.
   */
  resetStack(poll: Polling): Promise<StackAnswer>;
  /** The newest job after `after` once it has ended; past `timeoutMs` an error naming the newest seen. */
  waitForJob(poll: Polling & { after: number }): Promise<JobItem>;
  /** Notifier `id`'s last delivery once the worker has one; past `timeoutMs` an error with the notifiers seen. */
  lastDelivery(poll: Polling & { id: string }): Promise<NotifierDelivery>;
  /**
   * The nightly Immich at `baseUrl` (as this machine reaches it) once it answers its ping: its first
   * admin signed up (one already there is fine), logged in, and a new API key with every permission
   * made for AIM. The key is the answer's `secret`; no error message carries it.
   */
  immichBootstrap(baseUrl: string): Promise<ImmichKey>;
  /** The messages ntfy holds for the topic once there are `count`; past `timeoutMs` an error with those seen. */
  ntfyMessages(poll: NtfyPoll): Promise<NtfyMessage[]>;
  /** Plugs the loop helper's card image in as a read-only loop device (docker-compose.e2e.loop.yml). */
  loopPlug(): Promise<LoopCard>;
  /** Pulls the card: the helper detaches loop device `dev`. */
  loopPull(dev: string): Promise<null>;
  /**
   * Copies a fixture card into the stack's drop folder as `e2e/drop/<folder>` (its `/drop/<folder>`),
   * the files' mtimes kept (they are the dedupe key), staged under a hidden name and renamed into
   * place, so the walker never sees half a card. A folder already there is an error.
   */
  dropCard(card: DropCard): Promise<null>;
  /** One file of a fixture card into the drop folder, the same way (an existing file is replaced). */
  dropFile(file: DropFile): Promise<null>;
  /** Removes the drop folder's `folder`, as deleting it on the sending side would. */
  dropRemove(target: { folder: string }): Promise<null>;
  /**
   * Empties `e2e/drop` but keeps it: the stack's bind holds the folder itself. None there is fine. What the
   * worker wrote there (the done folder of an after-import move) is root-owned and removed inside the stack.
   */
  dropClear(): Promise<null>;
  /**
   * Plugs the fake camera in (docker-compose.e2e.yml): fixture cards copied into its store, the mtimes
   * kept, inside the stack and staged under a hidden name, so the poll never sees half a camera. A
   * camera already plugged is an error (unplug it first).
   */
  cameraPlug(camera: CameraPlug): Promise<null>;
  /** Pulls the fake camera out: its store and state gone. None plugged is fine. */
  cameraUnplug(): Promise<null>;
  /** Another program holds the camera (`true`: the fake answers as gphoto2 does when it cannot claim it) or lets go (`false`). */
  cameraBusy(busy: boolean): Promise<null>;
  /**
   * How many times the worker has asked the fake camera for its `--summary` since it was plugged, once that is
   * `atLeast`; past `timeoutMs` an error with the count seen. A spec that must know a poll has run waits on this,
   * never a fixed time.
   */
  cameraSummaries(poll: CameraPoll): Promise<number>;
};

const TERMINAL: ReadonlySet<JobStatus> = new Set(['success', 'partial', 'failed', 'cancelled']);

/**
 * The e2e stack's compose project, which a runner names in AIM_E2E_ALIAS: on Jenkins this
 * executor's or the nightly lane's, locally the nightly lane's (scripts/preflight-nightly.mjs);
 * otherwise `aim-e2e`, as scripts/preflight-image.mjs and the by-hand commands
 * name it.
 */
const composeProject = (): string => process.env.AIM_E2E_ALIAS ?? 'aim-e2e';

/** Where the stack mounts the fake camera's storage and the fixture cards (docker-compose.e2e.yml). */
const CAMERA_DIR = '/camera';
const CARDS_DIR = '/cards';
/** The folder the fake camera's one store is called (what a Nikon reports for its first slot). */
const CAMERA_STORE = 'store_00010001';
/** A fake camera's identity value: printable, one line, no shell or path syntax (the fake reads it as data anyway). */
const IDENTITY = /^[\w .:,-]+$/;

// The camera tasks run these inside the stack, as `node -e <script> -- /camera /cards <args>` (the container writes /camera as
// root, so no runner has to own the folder). They are Node, not shell, so the same text runs on a Windows machine in the unit test.
// process.argv[1] is the camera's storage and [2] the cards; the task's own arguments follow.
/** Args: the number n of state lines, the n lines, then (card, to) pairs. The store appears in the last rename. */
const NODE_PLUG = String.raw`const fs = require('node:fs'), path = require('node:path');
const [cam, cards, count, ...rest] = process.argv.slice(1);
const n = Number(count), identity = rest.slice(0, n), pairs = rest.slice(n);
if (fs.existsSync(path.join(cam, '${CAMERA_STORE}'))) { console.error('the fake camera is plugged already'); process.exit(1); }
for (const name of ['.stage', '.state.new', '.calls']) fs.rmSync(path.join(cam, name), { recursive: true, force: true });
fs.mkdirSync(path.join(cam, '.stage'));
fs.writeFileSync(path.join(cam, '.state.new'), identity.map((line) => line + '\n').join(''));
for (let i = 0; i < pairs.length; i += 2) {
  const to = path.join(cam, '.stage', pairs[i + 1]);
  fs.mkdirSync(to, { recursive: true });
  fs.cpSync(path.join(cards, pairs[i]), to, { recursive: true, preserveTimestamps: true });
}
fs.renameSync(path.join(cam, '.state.new'), path.join(cam, '.state'));
fs.renameSync(path.join(cam, '.stage'), path.join(cam, '${CAMERA_STORE}'));`;
const NODE_UNPLUG = String.raw`const fs = require('node:fs'), path = require('node:path');
const cam = process.argv[1];
const stores = fs.existsSync(cam) ? fs.readdirSync(cam).filter((name) => name.startsWith('store_')) : [];
for (const name of [...stores, '.stage', '.state', '.state.new', '.calls']) fs.rmSync(path.join(cam, name), { recursive: true, force: true });`;
/** Args: `on` or `off`. */
const NODE_BUSY = String.raw`const fs = require('node:fs'), path = require('node:path');
const [cam, , mode] = process.argv.slice(1);
const state = path.join(cam, '.state');
const lines = fs.existsSync(state) ? fs.readFileSync(state, 'utf8').split('\n').filter((line) => line !== '' && !line.startsWith('BUSY=')) : [];
if (mode === 'on') lines.push('BUSY=1');
fs.writeFileSync(state + '.new', lines.map((line) => line + '\n').join(''));
fs.renameSync(state + '.new', state);`;

/** Runs a camera script in the stack with its arguments (after the camera and cards folders). */
export type InCamera = (script: string, args: string[]) => Promise<unknown>;

const runInCamera: InCamera = (script, args) =>
  execFileAsync('docker', ['compose', '-p', composeProject(), 'exec', '-T', 'aim', 'node', '-e', script, '--', CAMERA_DIR, CARDS_DIR, ...args]);

/** A `to` folder as the plug script takes it: relative, plain segments (`.` for the store's top level). */
function partFolder(to: string | undefined): string {
  if (to === undefined || to === '') return '.';
  return to.split('/').map((segment) => nameOf(segment, 'camera folder')).join('/');
}

/** The nightly Immich's first admin. */
const IMMICH_ADMIN = { email: 'admin@aim.test', password: 'aim-e2e-admin', name: 'AIM e2e' };
/** Immich 3.3.5's answer (a 400) to an admin sign-up once it has an admin. */
const ADMIN_EXISTS = 'Admin setup is not available';
/** How often Immich is asked for its ping (IMMICH_START_MS in support/stack.ts is how long it may take). */
const IMMICH_PING_MS = 1_000;
/** Where the loop helper keeps the card's image (docker-compose.e2e.loop.yml). */
const LOOP_CARD_IMAGE = '/loop/card.img';
/**
 * A fixture card's name, or a drop folder's: one path segment, never hidden (the worker's plug hook
 * checks card names the same way, apps/worker/src/test-hooks.ts).
 */
const NAME = /^[\w-][\w.-]*$/;
/** The drop tasks' staging folder, in the drop folder: hidden, so the walker never takes it for a card. */
const STAGING = '.staging';
/**
 * How the drop tasks remove: whole folders, and a few retries, since a Docker Desktop bind can
 * answer EBUSY or EPERM for a moment while the stack reads the folder.
 */
const RM = { recursive: true, force: true, maxRetries: 5 } as const;

/** Whether anything (file or directory) is at the absolute path `abs`. */
async function existsAt(abs: string): Promise<boolean> {
  try {
    await stat(abs);
    return true;
  } catch (e) {
    if (isNotFound(e)) return false;
    throw e;
  }
}

/** Whether `text` is JSON. */
function parses(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Whether `rel`, a `path.relative` answer, leaves the folder it is relative to. */
const leaves = (rel: string): boolean => rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);

/** `name` when it is one segment `NAME` allows; otherwise an error naming `what` it was. */
function nameOf(name: string, what: string): string {
  if (!NAME.test(name)) {
    throw new Error(`A ${what} is letters, digits, ".", "_" and "-", and does not start with ".": "${name}"`);
  }
  return name;
}

/** `rel` resolved under `root`; an error when it is `root` itself or leaves it. */
function inside(root: string, rel: string): string {
  const abs = path.resolve(root, rel);
  const back = path.relative(root, abs);
  if (back === '' || leaves(back)) throw new Error(`${rel} must name something inside ${root}`);
  return abs;
}

interface SendInit {
  method?: string;
  headers?: Record<string, string>;
  /** A body to send as JSON. */
  json?: unknown;
}

/** A JSON request from Node to any of the stacks' services: its status and body (text when not JSON). */
async function send(url: string, { method = 'GET', headers = {}, json }: SendInit = {}): Promise<StackAnswer> {
  const res = await fetch(url, {
    method,
    headers: json === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    body: json === undefined ? undefined : JSON.stringify(json),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return { status: res.status, body: parseBody(await res.text()) };
}

/** The answer when its status is `status`; otherwise an error naming the request and the answer. */
function expectStatus(answer: StackAnswer, status: number, request: string): StackAnswer {
  if (answer.status !== status) throw new Error(`${request} answered ${answer.status}: ${JSON.stringify(answer.body)}`);
  return answer;
}

/** The id of the one running container of this stack's compose service `service`. */
async function containerOf(service: string): Promise<string> {
  const project = composeProject();
  const labels = [`label=com.docker.compose.project=${project}`, `label=com.docker.compose.service=${service}`];
  const { stdout } = await execFileAsync('docker', ['ps', '-q', ...labels.flatMap((l) => ['--filter', l])]);
  const ids = stdout.split('\n').map((id) => id.trim()).filter((id) => id !== '');
  if (ids.length !== 1) {
    throw new Error(`Expected one running "${service}" in compose project ${project}, found ${ids.length}`);
  }
  return ids[0];
}

/** `command` in the loop helper's container; its trimmed stdout. */
async function inLoopHelper(...command: string[]): Promise<string> {
  const { stdout } = await execFileAsync('docker', ['exec', await containerOf('loop'), ...command]);
  return stdout.trim();
}

// Runs in the container: the statement and its JSON params arrive as arguments, never in the source.
const SQL_SCRIPT = `
const Database = require('/app/worker/node_modules/better-sqlite3');
const [sql, params] = process.argv.slice(1);
const db = new Database('/config/aim.db', { timeout: 5000 });
try {
  const statement = db.prepare(sql);
  const bound = JSON.parse(params);
  const answer = statement.reader
    ? { rows: statement.all(...bound), changes: 0 }
    : { rows: [], changes: statement.run(...bound).changes };
  process.stdout.write(JSON.stringify(answer));
} finally {
  db.close();
}`;

function parseBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text; // an empty 204, or a page
  }
}

/** One look at the stack, a value once what is waited for has come (`seen` says what was there). */
type Look<T> = () => Promise<{ value?: T; seen: string }>;

/**
 * `look` until it has a value, again every `intervalMs`; once `deadline` has passed, `failure` of
 * its last `seen` is the error. Recursive, not a loop of awaits (S9382).
 */
async function pollUntil<T>(look: Look<T>, intervalMs: number, deadline: number, failure: (seen: string) => string): Promise<T> {
  const { value, seen } = await look();
  if (value !== undefined) return value;
  if (Date.now() > deadline) throw new Error(failure(seen));
  await delay(intervalMs);
  return pollUntil(look, intervalMs, deadline, failure);
}

/**
 * Removes `/drop/<name>` inside the stack's container, as root: the done folder the worker's after-import
 * step makes there is root-owned, out of the runner's reach. `name` is one entry of the drop folder.
 */
const removeInStack = (name: string): Promise<unknown> =>
  execFileAsync('docker', ['compose', '-p', composeProject(), 'exec', '-T', 'aim', 'rm', '-rf', `/drop/${name}`]);

const isDenied = (e: unknown): boolean => ['EACCES', 'EPERM'].includes((e as NodeJS.ErrnoException).code ?? '');

/** `inStack` removes an entry of the drop folder the runner may not (the worker's done folder); the default asks the stack's container. */
export function e2eTasks(
  repoRoot: string,
  baseUrl: string,
  inStack: (name: string) => Promise<unknown> = removeInStack,
  inCamera: InCamera = runInCamera,
): E2eTasks {
  const e2eDir = path.join(repoRoot, 'e2e');
  const resolve = (p: string): string => {
    const abs = path.resolve(repoRoot, p);
    if (leaves(path.relative(e2eDir, abs))) {
      throw new Error(`cy.task paths stay under e2e/ (relative to the repo root): ${p}`);
    }
    return abs;
  };
  const dropDir = resolve(path.join('e2e', 'drop'));
  const cameraDir = resolve(path.join('e2e', 'camera'));
  const staging = path.join(dropDir, STAGING);
  /** Fixture card `name`'s folder: outside e2e/, read only, so the name is checked instead. */
  const cardDir = (name: string): string => path.join(repoRoot, 'test', 'fixtures', 'cards', nameOf(name, 'fixture card'));
  /** The drop folder's `folder`, one segment under `e2e/drop`. */
  const dropFolder = (folder: string): string => resolve(path.join('e2e', 'drop', nameOf(folder, 'drop folder')));

  /**
   * `from` (a file or a folder) copied to `to` in the drop folder with its mtimes, through the
   * staging folder and one rename of the topmost entry on the way to `to` that is not there yet (a
   * new folder with the folders under it, or `to` itself), so the walker sees all of it or none:
   * never a new card still empty.
   */
  async function dropCopy(from: string, to: string, marker?: string): Promise<void> {
    const segments = path.relative(dropDir, to).split(path.sep);
    const ways = segments.map((_, i) => path.join(dropDir, ...segments.slice(0, i + 1)));
    const missing = (await Promise.all(ways.map(existsAt))).indexOf(false);
    // Nothing missing (-1): `to` is a file already there, which the rename replaces.
    const head = ways[missing] ?? to;
    const stagedHead = path.join(staging, path.basename(head));
    const staged = path.join(stagedHead, path.relative(head, to));
    await rm(staging, RM);
    await mkdir(path.dirname(staged), { recursive: true });
    await cp(from, staged, { recursive: true, preserveTimestamps: true });
    if (marker !== undefined) await writeFile(path.join(staged, marker), '');
    await rename(stagedHead, head);
    await rm(staging, RM);
  }

  /** Whether the fake camera's storage holds nothing to pull (no store, state or staging), as the runner sees the bind. */
  async function cameraIdle(): Promise<boolean> {
    try {
      const names = await readdir(cameraDir);
      return !names.some((name) => name.startsWith('store_') || name.startsWith('.state') || name === '.stage');
    } catch (e) {
      if (isNotFound(e)) return true;
      throw e;
    }
  }

  function ask(method: 'GET' | 'POST', route: string, { cookie, csrf }: StackSession): Promise<StackAnswer> {
    const headers: Record<string, string> = csrf === undefined ? { cookie } : { cookie, [CSRF_HEADER]: csrf };
    return send(new URL(route, baseUrl).href, { method, headers });
  }

  /** `GET route`'s JSON body; anything but a 200 is an error naming the answer. */
  async function getJson<T>(route: string, session: StackSession): Promise<T> {
    const { status, body } = await ask('GET', route, session);
    if (status !== 200) throw new Error(`GET ${route} answered ${status}: ${JSON.stringify(body)}`);
    return body as T;
  }

  return {
    async readTree(dir) {
      const root = resolve(dir);
      try {
        const entries = await readdir(root, { recursive: true, withFileTypes: true });
        return entries
          .filter((e) => e.isFile())
          .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
          .sort(byCodePoint);
      } catch (e) {
        if (isNotFound(e)) return [];
        throw e;
      }
    },
    async takeDownload({ dir, intervalMs, timeoutMs }) {
      const root = path.resolve(dir);
      if (leaves(path.relative(path.join(repoRoot, 'apps', 'web', 'cypress', 'downloads'), root))) {
        throw new Error(`cy.task download folders stay under apps/web/cypress/downloads/: ${dir}`);
      }
      const look: Look<TakenDownload> = async () => {
        const entries = await readdir(root, { withFileTypes: true }).catch((e: unknown) => {
          if (isNotFound(e)) return [];
          throw e;
        });
        const names = entries.map((e) => e.name);
        const name = entries
          .filter((e) => e.isFile() && e.name.endsWith('.json'))
          .map((e) => e.name)
          .toSorted(byCodePoint)[0];
        if (name === undefined) return { seen: JSON.stringify(names) };
        const text = await readFile(path.join(root, name), 'utf8');
        // A settings file always parses: one that does not yet is the browser still writing it, and is waited for like its temporary file.
        if (!parses(text)) return { seen: `${JSON.stringify(names)}, and ${name} read as ${JSON.stringify(text.slice(0, 200))}, which is not JSON` };
        await rm(path.join(root, name), RM);
        return { value: { name, text }, seen: name };
      };
      const failure = (seen: string) => `No .json file in the downloads folder within ${timeoutMs} ms; it holds ${seen}`;
      return pollUntil(look, intervalMs, Date.now() + timeoutMs, failure);
    },
    exists: (p) => existsAt(resolve(p)),
    async stackSql({ sql, params = [] }) {
      const exec = ['compose', '-p', composeProject(), 'exec', '-T', 'aim'];
      const { stdout } = await execFileAsync('docker', [...exec, 'node', '-e', SQL_SCRIPT, sql, JSON.stringify(params)]);
      return JSON.parse(stdout) as StackSqlResult;
    },
    async resetStack({ session, intervalMs, timeoutMs }) {
      const look: Look<StackAnswer> = async () => {
        const answer = await ask('POST', '/api/test/reset', session);
        return { value: answer.status === 503 ? undefined : answer, seen: JSON.stringify(answer.body) };
      };
      const failure = (seen: string) => `POST /api/test/reset: ${seen}: still 503 after ${timeoutMs} ms`;
      return pollUntil(look, intervalMs, Date.now() + timeoutMs, failure);
    },
    async waitForJob({ session, intervalMs, timeoutMs, after }) {
      const look: Look<JobItem> = async () => {
        const { items } = await getJson<{ items: JobItem[] }>('/api/jobs', session);
        const [newest] = items.filter((j) => j.id > after).toSorted((a, b) => b.id - a.id);
        const ended = newest !== undefined && TERMINAL.has(newest.status);
        return { value: ended ? newest : undefined, seen: JSON.stringify(newest ?? null) };
      };
      const failure = (seen: string) => `No job after #${after} ended within ${timeoutMs} ms; the newest: ${seen}`;
      return pollUntil(look, intervalMs, Date.now() + timeoutMs, failure);
    },
    async lastDelivery({ session, intervalMs, timeoutMs, id }) {
      const look: Look<NotifierDelivery> = async () => {
        const { health } = await getJson<{ health: HealthView }>('/api/state', session);
        return { value: health.notifiers[id], seen: JSON.stringify(health.notifiers) };
      };
      const failure = (seen: string) => `No delivery result for ${id} within ${timeoutMs} ms; the notifiers: ${seen}`;
      return pollUntil(look, intervalMs, Date.now() + timeoutMs, failure);
    },
    async immichBootstrap(immich) {
      const api = (route: string): string => new URL(`/api/${route}`, immich).href;
      const ping: Look<true> = async () => {
        // Refused while the server starts: fetch rejects (`fetch failed`).
        const answer = await send(api('server/ping')).catch((e: Error) => ({ status: 0, body: e.message }));
        return { value: answer.status === 200 ? true : undefined, seen: JSON.stringify(answer) };
      };
      const noPong = (seen: string) =>
        `Immich at ${immich} did not answer its ping within ${IMMICH_START_MS} ms: ${seen}`;
      await pollUntil(ping, IMMICH_PING_MS, Date.now() + IMMICH_START_MS, noPong);
      const signUp = await send(api('auth/admin-sign-up'), { method: 'POST', json: IMMICH_ADMIN });
      const exists = signUp.status === 400 && (signUp.body as { message?: unknown } | null)?.message === ADMIN_EXISTS;
      if (!exists) expectStatus(signUp, 201, 'POST /api/auth/admin-sign-up');
      const { email, password } = IMMICH_ADMIN;
      const login = await send(api('auth/login'), { method: 'POST', json: { email, password } });
      const { accessToken } = expectStatus(login, 201, 'POST /api/auth/login').body as { accessToken: string };
      const key = await send(api('api-keys'), {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}` },
        json: { name: 'aim', permissions: ['all'] },
      });
      return { apiKey: (expectStatus(key, 201, 'POST /api/api-keys').body as { secret: string }).secret };
    },
    async ntfyMessages({ server, topic, count, intervalMs, timeoutMs }) {
      // `since=all`: every message the server still holds for the topic, as JSON lines.
      const url = new URL(`/${encodeURIComponent(topic)}/json?poll=1&since=all`, server).href;
      const look: Look<NtfyMessage[]> = async () => {
        const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        const text = await res.text();
        if (res.status !== 200) throw new Error(`GET ${url} answered ${res.status}: ${text}`);
        const messages = text
          .split('\n')
          .filter((line) => line.trim() !== '')
          .map((line) => JSON.parse(line) as NtfyMessage)
          .filter((m) => m.event === 'message');
        return { value: messages.length >= count ? messages : undefined, seen: JSON.stringify(messages) };
      };
      const failure = (seen: string) =>
        `Fewer than ${count} messages on ntfy topic ${topic} within ${timeoutMs} ms: ${seen}`;
      return pollUntil(look, intervalMs, Date.now() + timeoutMs, failure);
    },
    async loopPlug() {
      const dev = await inLoopHelper('losetup', '--find', '--show', '--read-only', LOOP_CARD_IMAGE);
      return { dev, uuid: await inLoopHelper('blkid', '-p', '-o', 'value', '-s', 'UUID', dev) };
    },
    async loopPull(dev) {
      await inLoopHelper('losetup', '--detach', dev);
      return null;
    },
    async dropCard({ name, folder, marked = false }) {
      const to = dropFolder(folder);
      if (await existsAt(to)) throw new Error(`e2e/drop/${folder} is there already`);
      await dropCopy(cardDir(name), to, marked ? '.aim-ready' : undefined);
      return null;
    },
    async dropFile({ name, relpath, folder, as = relpath }) {
      const into = folder === '' ? dropDir : dropFolder(folder);
      await dropCopy(inside(cardDir(name), relpath), inside(into, as));
      return null;
    },
    async dropRemove({ folder }) {
      await rm(dropFolder(folder), RM);
      return null;
    },
    async cameraPlug({ parts, maker, model, serial, port, listed, delay, busy }) {
      if (parts.length === 0) throw new Error('A fake camera needs at least one part');
      const identity = Object.entries({ MAKER: maker, MODEL: model, SERIAL: serial, PORT: port, LISTED: listed }).flatMap(([key, value]) => {
        if (value === undefined) return [];
        if (!IDENTITY.test(value)) throw new Error(`The fake camera's ${key} is plain text on one line: "${value}"`);
        return [`${key}=${value}`];
      });
      if (delay !== undefined) {
        if (!(delay >= 0 && delay <= 60)) throw new Error(`The fake camera's delay is 0 to 60 seconds: ${delay}`);
        identity.push(`DELAY=${delay}`);
      }
      if (busy === true) identity.push('BUSY=1');
      const copies = parts.flatMap(({ card, to }) => [nameOf(card, 'fixture card'), partFolder(to)]);
      await inCamera(NODE_PLUG, [String(identity.length), ...identity, ...copies]);
      return null;
    },
    async cameraUnplug() {
      // Every spec's reset pulls the camera, so skip the trip into the stack when nothing is plugged. The call
      // log is no sign of one (the fake keeps it for the life of the stack); a plug and an unplug both remove it.
      if (!(await cameraIdle())) await inCamera(NODE_UNPLUG, []);
      return null;
    },
    async cameraBusy(busy) {
      await inCamera(NODE_BUSY, [busy ? 'on' : 'off']);
      return null;
    },
    async cameraSummaries({ atLeast, intervalMs, timeoutMs }) {
      const look: Look<number> = async () => {
        let calls = '';
        try {
          calls = await readFile(path.join(cameraDir, '.calls'), 'utf8');
        } catch (e) {
          if (!isNotFound(e)) throw e;
        }
        const asked = calls.split('\n').filter((line) => line.includes('--summary')).length;
        return { value: asked >= atLeast ? asked : undefined, seen: String(asked) };
      };
      const failure = (seen: string) => `The fake camera was asked for its summary ${seen} times, not ${atLeast}, within ${timeoutMs} ms`;
      return pollUntil(look, intervalMs, Date.now() + timeoutMs, failure);
    },
    async dropClear() {
      let names: string[];
      try {
        names = await readdir(dropDir);
      } catch (e) {
        if (isNotFound(e)) return null;
        throw e;
      }
      await Promise.all(
        names.map(async (name) => {
          try {
            await rm(path.join(dropDir, name), RM);
          } catch (e) {
            if (!isDenied(e)) throw e;
            await inStack(name);
          }
        }),
      );
      return null;
    },
  };
}
