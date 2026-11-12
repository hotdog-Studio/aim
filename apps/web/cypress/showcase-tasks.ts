// The local showcase's node side (Task 180, D29/D36, SH-14): the `cy.task` handlers cypress.config.ts adds in showcase mode
// (AIM_E2E_SHOWCASE=1), on top of the e2e suite's own (tasks.ts), which keep working here: the showcase stack is
// docker-compose.demo.yml + docker-compose.demo.hooks.yml with its folders at ./e2e/* and its compose project in AIM_E2E_ALIAS.
// What differs from the e2e stack is that there are no fake devices, so a card is "inserted" by copying it into ./e2e/reader (the
// demo's drop-in card reader), a drop folder is a stored source (./e2e/drop/inbox, ./e2e/drop/moved) that must outlive a reset, and
// the rclone source reads ./e2e/remote.
import { execFile } from 'node:child_process';
import { appendFile, cp, mkdir, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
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
}

/** A card copied into a stored drop source's folder as `folder` (the card's name when left out). */
export interface SourceDrop extends ShowcaseCard {
  source: DropSource;
  folder?: string;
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
  /** Empties the reader, the rclone folder and the drop sources (keeping their folders) and pulls the camera out. */
  showcaseClear(): Promise<null>;
  /** The demo's whole settings document (demo/settings.json): its sources, exporters, transforms and notifiers. */
  demoSettings(): Promise<AppSettings>;
  /** `docker compose restart aim`, then waits until the web answers `/api/health` 200 again. */
  restartStack(poll: { timeoutMs: number }): Promise<null>;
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
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (const wait of RENAME_WAITS_MS) {
    try {
      await rename(from, to);
      return;
    } catch (e) {
      if (!DENIED.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
      await delay(wait); // NOSONAR a retry waits between its attempts
    }
  }
  await rename(from, to);
}

/** `src` copied to `<parent>/<name>` through `<parent>/.plug-<name>` and one rename, so no poll sees half a card. */
async function copyStaged(src: string, parent: string, name: string): Promise<void> {
  const to = path.join(parent, name);
  if (await exists(to)) throw new Error(`${to} is there already`);
  const staging = path.join(parent, `.plug-${name}`);
  await rm(staging, RM);
  await mkdir(parent, { recursive: true });
  await cp(src, staging, { recursive: true, preserveTimestamps: true });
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
      await copyStaged(cardPath(card), path.join(e2e, FOLDER.reader), card.name);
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
    async sourceDrop({ source, folder, ...card }) {
      if (!DROP_SOURCES.includes(source)) throw new Error(`The drop sources are ${DROP_SOURCES.join(' and ')}`);
      await copyStaged(cardPath(card), path.join(e2e, FOLDER.drop, source), plain(folder ?? card.name, 'drop folder'));
      return null;
    },
    async showcaseClear() {
      await emptyKeeping(path.join(e2e, FOLDER.reader), FOLDER.reader);
      await emptyKeeping(path.join(e2e, FOLDER.remote), FOLDER.remote);
      for (const source of DROP_SOURCES) {
        await mkdir(path.join(e2e, FOLDER.drop, source), { recursive: true }); // NOSONAR one folder after the other
        await emptyKeeping(path.join(e2e, FOLDER.drop, source), `${FOLDER.drop}/${source}`); // NOSONAR
      }
      return null;
    },
    async demoSettings() {
      return JSON.parse(await readFile(path.join(repoRoot, 'demo', 'settings.json'), 'utf8')) as AppSettings;
    },
    async restartStack({ timeoutMs }) {
      await execFileAsync('docker', ['compose', '-p', composeProject, 'restart', 'aim']);
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const ok = await fetch(new URL('/api/health', base), { signal: AbortSignal.timeout(5000) }).then(
          (res) => res.status === 200,
          () => false,
        );
        if (ok) return null;
        if (Date.now() > deadline) throw new Error(`The stack did not answer /api/health within ${timeoutMs} ms of its restart`);
        await delay(1000); // NOSONAR a poll waits between its asks
      }
    },
    async waitIdle({ cookie, timeoutMs }) {
      const deadline = Date.now() + timeoutMs;
      let quiet = 0;
      while (quiet < 3) {
        const res = await fetch(new URL('/api/state', base), { headers: { cookie }, signal: AbortSignal.timeout(10_000) }); // NOSONAR a poll waits between its asks
        const { jobs = [] } = (await res.json()) as { jobs?: Array<{ status: string }> };
        quiet = jobs.some((j) => j.status === 'running' || j.status === 'queued') ? 0 : quiet + 1;
        if (quiet < 3) {
          if (Date.now() > deadline) throw new Error(`The worker still has a job running after ${timeoutMs} ms`);
          await delay(1000); // NOSONAR
        }
      }
      return null;
    },
    async showcaseRecord(line) {
      await mkdir(runDir, { recursive: true });
      await appendFile(path.join(runDir, 'records.jsonl'), `${JSON.stringify(line)}\n`);
      return null;
    },
  };
}
