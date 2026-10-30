import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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
};

export interface TestWorker extends WorkerHandle {
  url: string;
  configDir: string;
  fakeDir: string;
  get(path: string): Promise<Response>;
  post(path: string, body?: unknown): Promise<Response>;
  /** Parsed `data:` frames of `/events`; comment frames such as `: ping` are skipped. */
  events(): AsyncIterable<AimEvent>;
  /** Polls `GET /state` every 50 ms until `pred` holds. */
  waitFor(pred: (s: StateSnapshot) => boolean, ms?: number): Promise<StateSnapshot>;
}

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
  const { fakeCards = {}, fixtureCards = [], env: extraEnv, prepare, ...rest } = overrides;
  const tempDir = await mkdtemp(path.join(tmpdir(), 'aim-worker-'));
  const fakeDir = path.join(tempDir, 'fake');

  const options: WorkerOptions = {
    configDir: tempDir,
    port: 0,
    log: () => {},
    // Never the real 5572: parallel test files each get their own rcd.
    rcloneAddr: `127.0.0.1:${await freePort()}`,
    ...rest,
    env: { AIM_FAKE_DEVICES: fakeDir, TZ: 'UTC', PATH: process.env.PATH, ...extraEnv },
  };
  let handle: WorkerHandle;
  try {
    await mkdir(fakeDir);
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
  const get = (p: string) => fetch(url + p, { headers: auth });
  const post = (p: string, body?: unknown) =>
    body === undefined
      ? fetch(url + p, { method: 'POST', headers: auth })
      : fetch(url + p, {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });

  async function waitFor(pred: (s: StateSnapshot) => boolean, ms = 5000): Promise<StateSnapshot> {
    const deadline = Date.now() + ms;
    for (;;) {
      const res = await get('/state');
      if (!res.ok) throw new Error(`GET /state answered ${res.status}: ${await res.text()}`);
      const last = (await res.json()) as StateSnapshot;
      if (pred(last)) return last;
      if (Date.now() >= deadline) {
        throw new Error(`waitFor timed out after ${ms} ms; last state: ${JSON.stringify(last)}`);
      }
      await delay(50);
    }
  }

  return {
    ...handle,
    url,
    configDir: options.configDir,
    fakeDir,
    get,
    post,
    events: () => ({ [Symbol.asyncIterator]: () => eventStream(url + '/events', auth) }),
    waitFor,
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
