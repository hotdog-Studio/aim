import type { Stats } from 'node:fs';
import { rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  exportResults,
  importedFileExporters,
  importedFiles,
  jobFiles,
  jobLog,
  jobs,
  notificationLog,
  notifications,
  sessions,
  settings,
  sidecarCopies,
  users,
  volumes,
} from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { DeviceManager } from './devices.ts';
import { ConflictError, NotFoundError } from './errors.ts';
import { copyDirPreservingMtimes, emptyDir } from './fsutil.ts';
import { parseSeedBody, seedHistory } from './test-seed.ts';
import { workRootOf } from './work-dir.ts';
import type { JobQueue } from './jobs.ts';
import type { SettingsStore } from './settings-store.ts';
import type { DropSource } from './sources/drop.ts';

/**
 * Hooks for end-to-end tests (test builds only, `AIM_TEST_HOOKS=1`):
 *   POST /test/plug { name }    copies <AIM_TEST_CARDS>/<name> to <AIM_FAKE_DEVICES>/<name>
 *   POST /test/unplug { name }  removes <AIM_FAKE_DEVICES>/<name>
 *   POST /test/reset            fails running jobs, empties the fake devices folder, deletes every
 *                               row and re-seeds settings from env, then forgets the drop cards
 *                               and walks the drop folder before its poll, so every card goes and
 *                               a drop folder still present is admitted again as a new card
 *                               (R305, R311); empties thumbs/ and work/. It works without
 *                               AIM_FAKE_DEVICES (the fake folder is emptied only when set, SH-05).
 *   POST /test/seed { at, ... } writes finished jobs (with files, results and log), volumes and
 *                               notifications at fixed times counted back from `at`; answers 200
 *                               with the ids it wrote (SH-07, D35; test-seed.ts)
 * The others answer 204 once the device poll has seen the change.
 */
export interface TestHookDeps {
  db: Db;
  devices: DeviceManager;
  queue: JobQueue;
  settings: SettingsStore;
  configDir: string;
  env: NodeJS.ProcessEnv;
  /** The drop folder's source while AIM_DROP_DIR is set: a reset walks it before its poll (R305). */
  drop?: Pick<DropSource, 'walkNow'>;
  /** The clock of the seed's "too old" check (epoch ms); default `Date.now`. No time is written from it. */
  now?: () => number;
  /** Seams for the plug hook's rename retry; a test replaces them to fail the rename and skip the waits. */
  rename?: (from: string, to: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

/** The waits between a denied rename and its retries; five retries, then the last error is thrown. */
const RENAME_BACKOFF_MS = [100, 200, 400, 800, 1600];

/** What a Docker bind mount on Windows answers while another process still holds the directory. */
const RENAME_RETRY_CODES = new Set(['EACCES', 'EPERM', 'EBUSY']);

const sleepFor = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Renames, retrying a denied rename with a growing wait: the bind-mount race of the e2e stack on Windows. */
function renameWithRetry(deps: TestHookDeps, from: string, to: string): Promise<void> {
  const move = deps.rename ?? rename;
  const sleep = deps.sleep ?? sleepFor;
  // One attempt, then (on a denied rename with a wait left) the next after its wait: a recursion, since each retry needs the one before.
  const attempt = async (n: number): Promise<void> => {
    try {
      await move(from, to);
    } catch (err) {
      const wait = RENAME_BACKOFF_MS[n];
      const code = (err as NodeJS.ErrnoException).code;
      if (wait === undefined || code === undefined || !RENAME_RETRY_CODES.has(code)) throw err;
      await sleep(wait);
      await attempt(n + 1);
    }
  };
  return attempt(0);
}

/** The reason `/test/reset` fails the jobs it finds running with. */
const RESET = 'reset';

/** Every table, children first, so deleting in this order never trips a foreign key. */
export const RESET_TABLES: SQLiteTable[] = [
  exportResults,
  jobLog,
  jobFiles,
  jobs,
  importedFiles,
  importedFileExporters,
  sidecarCopies,
  notificationLog,
  notifications,
  sessions,
  users,
  volumes,
  settings,
];

const CardBodySchema = z.object({
  name: z
    .string()
    .regex(/^[\w-][\w.-]*$/, 'A card name is letters, digits, ".", "_" and "-", and does not start with "."'),
});

const cardNameOf = (body: unknown): string => CardBodySchema.parse(body).name;

function folderOf(env: NodeJS.ProcessEnv, name: 'AIM_TEST_CARDS' | 'AIM_FAKE_DEVICES'): string {
  const dir = env[name];
  if (!dir) throw new ConflictError(`${name} is not set`);
  return dir;
}

/** What is at `p`, or undefined when nothing is. */
async function statOf(p: string): Promise<Stats | undefined> {
  try {
    return await stat(p);
  } catch {
    return undefined;
  }
}

/**
 * Copies the test card in under a dot name, which the fake source skips, and then renames it into
 * place, so no poll sees half a card. File mtimes are kept: they are part of the dedupe key.
 */
async function plugCard(deps: TestHookDeps, name: string): Promise<void> {
  const from = path.join(folderOf(deps.env, 'AIM_TEST_CARDS'), name);
  const fake = folderOf(deps.env, 'AIM_FAKE_DEVICES');
  const to = path.join(fake, name);
  if (!(await statOf(from))?.isDirectory()) throw new NotFoundError(`No test card "${name}"`);
  if ((await statOf(to)) !== undefined) throw new ConflictError(`Card "${name}" is already plugged in`);
  const staging = path.join(fake, `.plug-${name}`);
  await rm(staging, { recursive: true, force: true });
  await copyDirPreservingMtimes(from, staging);
  await renameWithRetry(deps, staging, to);
  await deps.devices.pollNow();
}

async function unplugCard(deps: TestHookDeps, name: string): Promise<void> {
  const dir = path.join(folderOf(deps.env, 'AIM_FAKE_DEVICES'), name);
  if ((await statOf(dir)) === undefined) throw new NotFoundError(`Card "${name}" is not plugged in`);
  await rm(dir, { recursive: true, force: true });
  await deps.devices.pollNow();
}

/** Back to a first start: no jobs, no cards, no rows, settings seeded from env, no thumbs or work dirs. */
async function resetWorker(deps: TestHookDeps): Promise<void> {
  const { db, devices, queue } = deps;
  const ids = [...queue.queued(), ...queue.running().map((j) => j.id)];
  // A job may end between the listing and its cancel; that one needs nothing more.
  await Promise.all(ids.map((id) => queue.cancel(id, RESET).catch(() => undefined)));
  await queue.drain();
  // Plug and unplug need the fake folder; a stack with the stored sources and no fake devices has none to empty (SH-05).
  if (deps.env.AIM_FAKE_DEVICES) await emptyDir(deps.env.AIM_FAKE_DEVICES);
  // The rows and the settings go before the poll (R311): the drop folder is not emptied here (the e2e
  // runner empties it before the hook, R291; production mounts it read-only by default and the e2e stack has mounted it read-write
  // since Task 137), so a folder still in it comes back as a first start sees it, a new card with a row under the seeded
  // settings, never as "Imported" from a fingerprint about to be deleted.
  db.transaction((tx) => {
    for (const table of RESET_TABLES) tx.delete(table).run();
  });
  deps.settings.reset();
  // Its cards are forgotten with the revisions they acted on (R305). Then a walk that began after
  // the reset: `walkNow()` may hand back a walk already in flight, begun before the e2e runner
  // emptied the folder (R291), so the second call waits for one that began after the first ended.
  await devices.forgetDrops();
  await deps.drop?.walkNow();
  await deps.drop?.walkNow();
  await devices.pollNow();
  await Promise.all([emptyDir(path.join(deps.configDir, 'thumbs')), emptyDir(workRootOf(deps.configDir))]);
}

/** Routes the hooks, only when `env.AIM_TEST_HOOKS` is '1'; otherwise the routes do not exist. */
export function registerTestHooks(app: FastifyInstance, deps: TestHookDeps): void {
  if (deps.env.AIM_TEST_HOOKS !== '1') return;

  app.post('/test/plug', async (request, reply) => {
    await plugCard(deps, cardNameOf(request.body));
    return reply.code(204).send();
  });

  app.post('/test/unplug', async (request, reply) => {
    await unplugCard(deps, cardNameOf(request.body));
    return reply.code(204).send();
  });

  app.post('/test/reset', async (_request, reply) => {
    await resetWorker(deps);
    return reply.code(204).send();
  });

  // Not async: it hands back the seeding's promise, and a body the schema refuses throws before it, which Fastify answers as it does a rejection.
  app.post('/test/seed', (request) => seedHistory(deps.db, parseSeedBody(request.body, (deps.now ?? Date.now)())));
}
