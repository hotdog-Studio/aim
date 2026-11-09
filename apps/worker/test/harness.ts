import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { AimEvent, StateSnapshot } from '@aim/core/events';
import { copyCard, fixtureCard } from '../../../test/helpers/cards.ts';
import { createWorker } from '../src/app.ts';
import type { WorkerHandle, WorkerOptions } from '../src/app.ts';
import { freePort } from './helpers/net.ts';

export type StartOverrides = Partial<WorkerOptions> & {
  /** card name → relative path → contents, written under `<fakeDir>/<card>/`. */
  fakeCards?: Record<string, Record<string, Buffer | string>>;
  /** Generated fixture card names (`test/fixtures/cards`), copied to `<fakeDir>/<name>` after `fakeCards`. */
  fixtureCards?: string[];
  /**
   * Runs once the fake dir and `fakeCards` exist and before the worker starts, so a test can
   * build cards with real EXIF (`writeTinyJpeg`) that the first poll already sees.
   */
  prepare?: (fakeDir: string) => Promise<void>;
  /** An empty drop folder `<tmp>/drop` as AIM_DROP_DIR: beside the fake dir, never in it. */
  dropDir?: true;
};

export interface TestWorker extends WorkerHandle {
  url: string;
  configDir: string;
  fakeDir: string;
  /** The drop folder, with the `dropDir` option. */
  dropDir?: string;
  /** A request with the bearer token; a body goes as JSON (an empty JSON body is a 400). */
  send(method: string, path: string, body?: unknown): Promise<Response>;
  get(path: string): Promise<Response>;
  post(path: string, body?: unknown): Promise<Response>;
  /**
   * A `PUT` of raw bytes with the bearer token, as an upload chunk goes: `application/octet-stream`
   * unless `headers` names another `Content-Type`.
   */
  put(path: string, body: Uint8Array, headers?: Record<string, string>): Promise<Response>;
  /** `GET /state`, parsed. */
  state(): Promise<StateSnapshot>;
  /** Parsed `data:` frames of `/events`; comment frames such as `: ping` are skipped. */
  events(): AsyncIterable<AimEvent>;
  /** Polls `GET /state` every 50 ms until `pred` holds. */
  waitFor(pred: (s: StateSnapshot) => boolean, ms?: number): Promise<StateSnapshot>;
  /** Stores `doc` as the settings document, as the web saves it, and has the worker reload it. */
  writeSettings(doc: unknown): void;
  /**
   * The card's `nth` job (1-based; default its latest) once it has left the queued and running
   * states, in its row and in the queue: the importer writes the terminal row before the queue
   * lets the job go (R37). Waits up to 15 s.
   */
  finishedJob(volumeId: string, nth?: number): Promise<JobRow>;
}

/** How long `finishedJob` waits for a job to end. */
const JOB_END_MS = 15_000;

async function writeFakeCards(fakeDir: string, fakeCards: NonNullable<StartOverrides['fakeCards']>): Promise<void> {
  const files = Object.entries(fakeCards).flatMap(([card, byPath]) =>
    Object.entries(byPath).map(([relpath, contents]) => ({ file: path.join(fakeDir, card, relpath), contents })),
  );
  await Promise.all(
    files.map(async ({ file, contents }) => {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, contents);
    }),
  );
}

/**
 * A real worker on a random loopback port with a temp config dir and fake
 * cards. The env is built from scratch so the developer's AIM_* values never
 * reach a test; `TZ` defaults to UTC and can be overridden, and `PATH` is the
 * process's, which rcd is spawned with. The rclone rc API gets a free loopback
 * port. `stop()` stops the worker, then removes the temp dir.
 */
export async function startWorker(overrides: StartOverrides = {}): Promise<TestWorker> {
  const { fakeCards = {}, fixtureCards = [], env: extraEnv, prepare, dropDir: withDrop, ...rest } = overrides;
  const tempDir = await mkdtemp(path.join(tmpdir(), 'aim-worker-'));
  const fakeDir = path.join(tempDir, 'fake');
  // A sibling of the fake dir: inside it, its folders would be polled as fake cards too.
  const dropDir = withDrop ? path.join(tempDir, 'drop') : undefined;

  const options: WorkerOptions = {
    configDir: tempDir,
    port: 0,
    log: () => {},
    // Never the real 5572: parallel test files each get their own rcd. The worker starts it itself on its first rclone job,
    // so the harness has no start to try again on a new port (R650); `startRcloneFixture` starts its own and does.
    rcloneAddr: `127.0.0.1:${await freePort()}`,
    ...rest,
    env: {
      AIM_FAKE_DEVICES: fakeDir,
      ...(dropDir === undefined ? {} : { AIM_DROP_DIR: dropDir }),
      TZ: 'UTC',
      PATH: process.env.PATH,
      ...extraEnv,
    },
  };
  let handle: WorkerHandle;
  try {
    await mkdir(fakeDir);
    if (dropDir !== undefined) await mkdir(dropDir);
    await writeFakeCards(fakeDir, fakeCards);
    await Promise.all(fixtureCards.map((name) => copyCard(fixtureCard(name), path.join(fakeDir, name))));
    await prepare?.(fakeDir);
    handle = await createWorker(options);
  } catch (e) {
    await rm(tempDir, { recursive: true, force: true });
    throw e;
  }

  const url = `http://127.0.0.1:${handle.port}`;
  const auth = { Authorization: `Bearer ${handle.token}` };
  const send = (method: string, p: string, body?: unknown) =>
    body === undefined
      ? fetch(url + p, { method, headers: auth })
      : fetch(url + p, {
          method,
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
  const get = (p: string) => send('GET', p);
  const post = (p: string, body?: unknown) => send('POST', p, body);
  const put = (p: string, body: Uint8Array, headers: Record<string, string> = {}) =>
    fetch(url + p, { method: 'PUT', headers: { ...auth, 'Content-Type': 'application/octet-stream', ...headers }, body });

  async function state(): Promise<StateSnapshot> {
    const res = await get('/state');
    if (!res.ok) throw new Error(`GET /state answered ${res.status}: ${await res.text()}`);
    return (await res.json()) as StateSnapshot;
  }

  async function waitFor(pred: (s: StateSnapshot) => boolean, ms = 5000): Promise<StateSnapshot> {
    const deadline = Date.now() + ms;
    for (;;) {
      const last = await state();
      if (pred(last)) return last;
      if (Date.now() >= deadline) {
        throw new Error(`waitFor timed out after ${ms} ms; last state: ${JSON.stringify(last)}`);
      }
      await delay(50);
    }
  }

  function writeSettings(doc: unknown): void {
    handle.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
    handle.settings.reload();
  }

  async function finishedJob(volumeId: string, nth?: number): Promise<JobRow> {
    const pick = (): JobRow | undefined => {
      const all = handle.db.select().from(jobs).where(eq(jobs.volume_id, volumeId)).orderBy(jobs.id).all();
      return nth === undefined ? all.at(-1) : all[nth - 1];
    };
    const deadline = Date.now() + JOB_END_MS;
    let job = pick();
    while (job === undefined || job.status === 'queued' || job.status === 'running') {
      if (Date.now() >= deadline) {
        throw new Error(`No finished job ${nth ?? '(latest)'} for ${volumeId} after ${JOB_END_MS} ms; last: ${JSON.stringify(job)}`);
      }
      await delay(50);
      job = pick();
    }
    const { id } = job;
    await waitFor((s) => !s.jobs.some((j) => j.id === id) && !s.queue.includes(id), JOB_END_MS);
    return pick()!;
  }

  return {
    ...handle,
    url,
    configDir: options.configDir,
    fakeDir,
    dropDir,
    send,
    get,
    post,
    put,
    state,
    events: () => ({ [Symbol.asyncIterator]: () => eventStream(url + '/events', auth) }),
    waitFor,
    writeSettings,
    finishedJob,
    stop: async (graceMs = 2000) => {
      await handle.stop(graceMs);
      await rm(tempDir, { recursive: true, force: true });
    },
  };
}

/** One SSE connection; `return()` aborts the fetch, even while a read is pending. */
function eventStream(
  url: string,
  headers: Record<string, string>,
): AsyncIterableIterator<AimEvent> {
  const controller = new AbortController();
  const frames = (async function* (): AsyncGenerator<AimEvent> {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok || !res.body) throw new Error(`GET ${url} answered ${res.status}`);
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let end = buffer.indexOf('\n\n'); end !== -1; end = buffer.indexOf('\n\n')) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = frame
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n');
        if (data) yield JSON.parse(data) as AimEvent;
      }
    }
  })();
  const done = (): IteratorResult<AimEvent> => ({ done: true, value: undefined });
  return {
    next: () =>
      frames.next().catch((e: unknown) => {
        if (controller.signal.aborted) return done();
        throw e;
      }),
    return: async () => {
      controller.abort();
      await frames.return(undefined).catch(() => {});
      return done();
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}
