// The local showcase's node side (Task 180, D29/D36, SH-14): the `cy.task` handlers cypress.config.ts adds in showcase mode
// (AIM_E2E_SHOWCASE=1), on top of the e2e suite's own (tasks.ts), which keep working here: the showcase stack is
// docker-compose.demo.yml + docker-compose.demo.hooks.yml with its folders at ./e2e/* and its compose project in AIM_E2E_ALIAS.
// What differs from the e2e stack is that there are no fake devices, so a card is "inserted" by copying it into ./e2e/reader (the
// demo's drop-in card reader), a drop folder is a stored source (./e2e/drop/inbox, ./e2e/drop/moved) that must outlive a reset, and
// the rclone source reads ./e2e/remote.
import { execFile } from 'node:child_process';
import { appendFile, cp, mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { AppSettings } from '@aim/core/settings';

const execFileAsync = promisify(execFile);

/** Where the showcase's own folders are, as the stack mounts them (docker-compose.demo.hooks.yml). */
const FOLDER = { reader: 'reader', remote: 'remote', drop: 'drop' } as const;
/** The demo's two stored drop sources (demo/settings.json): the folders the stack must keep after a reset. */
export const DROP_SOURCES = ['inbox', 'moved'] as const;
export type DropSource = (typeof DROP_SOURCES)[number];

/** A card by its name in test/fixtures/cards (`cards`) or test/fixtures/demo-cards (`demo`). */
export interface ShowcaseCard {
  name: string;
  from?: 'cards' | 'demo';
  /** Every file of the card gets this time (an ISO instant) instead of its own: a card whose dates the app calls suspicious (1990 to 2000). */
  mtime?: string;
}

/** A card copied into a stored drop source's folder as `folder` (the card's name when left out); `marked` puts `.aim-ready` beside its files. */
export interface SourceDrop extends ShowcaseCard {
  source: DropSource;
  folder?: string;
  marked?: boolean;
}

/** One file of a card copied into a stored drop source, into its folder `folder` ('' is the source's top level), as `as` (its own name when left out). */
export interface SourceDropFile extends ShowcaseCard {
  source: DropSource;
  relpath: string;
  folder: string;
  as?: string;
}

/** One line of the run's records (shots, axe results, failures), written beside the pictures. */
export type ShowcaseRecord = Record<string, unknown> & { kind: string };

export type ShowcaseTasks = {
  /** Inserts a card into the demo card reader: copied through a dot folder and one rename, the mtimes kept. */
  readerPlug(card: ShowcaseCard): Promise<null>;
  /** Takes the card `name` out of the reader (none there is fine). */
  readerUnplug(name: string): Promise<null>;
  /** Copies a card into the rclone source's folder. */
  remoteDrop(card: ShowcaseCard): Promise<null>;
  /** Copies a card into a stored drop source's folder. */
  sourceDrop(drop: SourceDrop): Promise<null>;
  /** Copies one file of a card into a stored drop source, at its top level or in one of its folders. */
  sourceDropFile(drop: SourceDropFile): Promise<null>;
  /** Copies a card into the folder the plain `dir-source` drop-in reads (`/import/plain`). */
  plainPlug(card: ShowcaseCard): Promise<null>;
  /** Empties the reader, the rclone folder and the drop sources (keeping their folders) and pulls the camera out. */
  showcaseClear(): Promise<null>;
  /** The demo's whole settings document (demo/settings.json): its sources, exporters, transforms and notifiers. */
  demoSettings(): Promise<AppSettings>;
  /** `docker compose kill aim`: the container, and the worker in it, are gone at once (SIGKILL, no grace), as in a crash. */
  stackKill(): Promise<null>;
  /** `docker compose pause aim`: the container freezes with its sockets open and nothing answering, as a hung worker or a dead network does. */
  stackPause(): Promise<null>;
  /** `docker compose unpause aim`; a container that is not paused is fine. */
  stackUnpause(): Promise<null>;
  /** `docker compose restart aim`, then waits until the web answers `/api/health` 200 again. */
  restartStack(poll: { timeoutMs: number }): Promise<null>;
  /** Makes a folder under the stack's /import (a state's exporter root), so the status strip reads its free space from the first look, not "folder not created yet" until the import has made it and the next health check has seen it. */
  makeRoot(rel: string): Promise<null>;
  /** Claims a state's export root for this run: an error naming both states when another state already holds it. */
  claimRoot(claim: { dir: string; owner: string }): Promise<null>;
  /** Waits until the worker has no job queued or running (what a spec that failed halfway left behind), as the session sees it. */
  waitIdle(poll: { cookie: string; timeoutMs: number }): Promise<null>;
  /** Appends a line to the run's records file. */
  showcaseRecord(line: ShowcaseRecord): Promise<null>;
};

/** A card's name: one plain path segment, as the demo script takes one. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const RM = { recursive: true, force: true, maxRetries: 5 } as const;
const DENIED = new Set(['EACCES', 'EPERM', 'EBUSY']);
const RENAME_WAITS_MS = [100, 200, 400, 800, 1600, 3200];

const plain = (name: string, what: string): string => {
  if (!NAME.test(name)) throw new Error(`A ${what} is letters, digits, ".", "_" and "-", and does not start with ".": "${name}"`);
  return name;
};

const exists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false);

/** Renames, asking again after a growing wait while a Docker Desktop bind holds the folder (the plug hook's own retry). */
async function renameWithRetry(from: string, to: string, waits: readonly number[] = RENAME_WAITS_MS): Promise<void> {
  try {
    await rename(from, to);
  } catch (e) {
    const [wait, ...rest] = waits;
    if (wait === undefined || !DENIED.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
    await delay(wait);
    await renameWithRetry(from, to, rest);
  }
}

/** `look` until it says true, again every second; past `deadline` an error saying `what`. Recursive, not a loop of awaits. */
async function until(look: () => Promise<boolean>, deadline: number, what: string): Promise<void> {
  if (await look()) return;
  if (Date.now() > deadline) throw new Error(what);
  await delay(1000);
  await until(look, deadline, what);
}

/** Every file under `dir` given the time `iso` (access and modification); an error unless it is an ISO instant. */
async function stamp(dir: string, iso: string): Promise<void> {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) throw new Error(`The card's file time is an ISO instant: "${iso}"`);
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  await Promise.all(entries.filter((e) => e.isFile()).map((e) => utimes(path.join(e.parentPath, e.name), at, at)));
}

/** `src` copied to `<parent>/<name>` through `<parent>/.plug-<name>` and one rename, so no poll sees half a card. */
async function copyStaged(src: string, parent: string, name: string, marker?: string, mtime?: string): Promise<void> {
  const to = path.join(parent, name);
  if (await exists(to)) throw new Error(`${to} is there already`);
  const staging = path.join(parent, `.plug-${name}`);
  await rm(staging, RM);
  await mkdir(parent, { recursive: true });
  await cp(src, staging, { recursive: true, preserveTimestamps: true });
  if (marker !== undefined) await writeFile(path.join(staging, marker), '');
  if (mtime !== undefined) await stamp(staging, mtime);
  await renameWithRetry(staging, to);
}

/**
 * The showcase's task handlers. `repoRoot` is the checkout; `runDir` the run's folder (records go to `records.jsonl` in it);
 * `base` is the URL the specs visit; `composeProject` the stack's compose project. `inStack` removes an entry of the drop
 * folder the runner may not (what the worker wrote there is root-owned on Linux).
 */
export function showcaseTasks(
  repoRoot: string,
  runDir: string,
  base: string,
  composeProject: string,
  inStack: (rel: string) => Promise<unknown> = (rel) =>
    execFileAsync('docker', ['compose', '-p', composeProject, 'exec', '-T', 'aim', 'rm', '-rf', `/drop/${rel}`]),
): ShowcaseTasks {
  const e2e = path.join(repoRoot, 'e2e');
  /** The export roots the states of this run hold, by folder name. */
  const claims = new Map<string, string>();
  const cardPath = (card: ShowcaseCard): string => {
    const root = card.from === 'demo' ? 'demo-cards' : 'cards';
    return path.join(repoRoot, 'test', 'fixtures', root, plain(card.name, 'card'));
  };

  async function emptyKeeping(dir: string, rel: string): Promise<void> {
    const names = await readdir(dir).catch(() => [] as string[]);
    await Promise.all(
      names.map(async (name) => {
        try {
          await rm(path.join(dir, name), RM);
        } catch (e) {
          if (!DENIED.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
          await inStack(`${rel}/${name}`);
        }
      }),
    );
  }

  return {
    async readerPlug(card) {
      await copyStaged(cardPath(card), path.join(e2e, FOLDER.reader), card.name, undefined, card.mtime);
      return null;
    },
    async readerUnplug(name) {
      await rm(path.join(e2e, FOLDER.reader, plain(name, 'card')), RM);
      return null;
    },
    async remoteDrop(card) {
      await copyStaged(cardPath(card), path.join(e2e, FOLDER.remote), card.name);
      return null;
    },
    async sourceDrop({ source, folder, marked, ...card }) {
      if (!DROP_SOURCES.includes(source)) throw new Error(`The drop sources are ${DROP_SOURCES.join(' and ')}`);
      await copyStaged(cardPath(card), path.join(e2e, FOLDER.drop, source), plain(folder ?? card.name, 'drop folder'), marked === true ? '.aim-ready' : undefined);
      return null;
    },
    async sourceDropFile({ source, relpath, folder, as, ...card }) {
      if (!DROP_SOURCES.includes(source)) throw new Error(`The drop sources are ${DROP_SOURCES.join(' and ')}`);
      const from = path.join(cardPath(card), ...relpath.split('/').map((s) => plain(s, 'file path segment')));
      const parent = folder === '' ? path.join(e2e, FOLDER.drop, source) : path.join(e2e, FOLDER.drop, source, plain(folder, 'drop folder'));
      const name = plain(as ?? path.basename(from), 'file name');
      // A dot-named staging file is not listed; the rename makes the whole file appear at once.
      const staging = path.join(parent, `.plug-${name}`);
      await cp(from, staging, { preserveTimestamps: true });
      await renameWithRetry(staging, path.join(parent, name));
      return null;
    },
    async plainPlug(card) {
      await copyStaged(cardPath(card), path.join(e2e, 'import', 'plain'), card.name);
      return null;
    },
    async showcaseClear() {
      await emptyKeeping(path.join(e2e, FOLDER.reader), FOLDER.reader);
      await emptyKeeping(path.join(e2e, FOLDER.remote), FOLDER.remote);
      await rm(path.join(e2e, 'import', 'plain'), RM);
      await Promise.all(
        DROP_SOURCES.map(async (source) => {
          await mkdir(path.join(e2e, FOLDER.drop, source), { recursive: true });
          await emptyKeeping(path.join(e2e, FOLDER.drop, source), `${FOLDER.drop}/${source}`);
        }),
      );
      return null;
    },
    async demoSettings() {
      return JSON.parse(await readFile(path.join(repoRoot, 'demo', 'settings.json'), 'utf8')) as AppSettings;
    },
    async stackKill() {
      await execFileAsync('docker', ['compose', '-p', composeProject, 'kill', 'aim']);
      return null;
    },
    async stackPause() {
      await execFileAsync('docker', ['compose', '-p', composeProject, 'pause', 'aim']);
      return null;
    },
    async stackUnpause() {
      await execFileAsync('docker', ['compose', '-p', composeProject, 'unpause', 'aim']).catch(() => undefined); // not paused: nothing to do
      return null;
    },
    async restartStack({ timeoutMs }) {
      await execFileAsync('docker', ['compose', '-p', composeProject, 'restart', 'aim']);
      const healthy = (): Promise<boolean> =>
        fetch(new URL('/api/health', base), { signal: AbortSignal.timeout(5000) }).then(
          (res) => res.status === 200,
          () => false,
        );
      await until(healthy, Date.now() + timeoutMs, `The stack did not answer /api/health within ${timeoutMs} ms of its restart`);
      return null;
    },
    claimRoot({ dir, owner }) {
      const held = claims.get(dir);
      if (held !== undefined && held !== owner) return Promise.reject(new Error(`Two states would use the export root /import/${dir}: "${held}" and "${owner}"`));
      claims.set(dir, owner);
      return Promise.resolve(null);
    },
    async makeRoot(rel) {
      const dir = path.join(e2e, 'import', ...rel.split('/').map((s) => plain(s, 'folder name')));
      await mkdir(dir, { recursive: true });
      return null;
    },
    async waitIdle({ cookie, timeoutMs }) {
      // Three looks in a row with no job queued or running: a job may be between two states for a moment.
      let quiet = 0;
      const idle = async (): Promise<boolean> => {
        const res = await fetch(new URL('/api/state', base), { headers: { cookie }, signal: AbortSignal.timeout(10_000) });
        const { jobs = [] } = (await res.json()) as { jobs?: Array<{ status: string }> };
        quiet = jobs.some((j) => j.status === 'running' || j.status === 'queued') ? 0 : quiet + 1;
        return quiet >= 3;
      };
      await until(idle, Date.now() + timeoutMs, `The worker still has a job running after ${timeoutMs} ms`);
      return null;
    },
    async showcaseRecord(line) {
      await mkdir(runDir, { recursive: true });
      await appendFile(path.join(runDir, 'records.jsonl'), `${JSON.stringify(line)}\n`);
      return null;
    },
  };
}
