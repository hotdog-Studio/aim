// POST /test/reset with a drop folder (R305, R311). The hook never empties the drop folder (production
// mounts it read-only by default; the e2e stack has mounted it read-write since Task 137, and the e2e
// runner empties it before the hook, R291), so a reset leaves it as it is: it deletes every row first,
// then forgets the drop cards with the revisions they acted on and walks the folder before its poll,
// so whatever the folder holds then comes back as a new card with a row, and nothing "Imported"
// survives without one. The other hooks are tested beside the commands (commands.test.ts).
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { eq } from 'drizzle-orm';
import { volumes } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { DeviceView } from '@aim/core/events';
import { copyCard, fixtureCard } from '../../../test/helpers/cards.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { registerTestHooks } from './test-hooks.ts';
import type { TestHookDeps } from './test-hooks.ts';

describe('POST /test/reset with a drop folder (R305, R311)', () => {
  const SETTLE_MS = 5000;
  /** How far the drop walker's clock runs ahead of the real one, so a folder settles at once. */
  let skew = 0;
  let worker: TestWorker;
  let phone: string;

  beforeEach(async () => {
    skew = 0;
    // The drop source alone (and the upload source every worker has).
    worker = await startWorker({ dropDir: true, sources: [], dropNow: () => Date.now() + skew, env: { AIM_TEST_HOOKS: '1' } });
    phone = path.join(worker.dropDir!, 'phone');
  }, 60_000);

  afterEach(async () => {
    await worker?.stop();
  });

  /** A walk that began after this call (one in flight may predate the last change), then a poll. */
  async function walk(): Promise<void> {
    await worker.drop!.walkNow();
    await worker.drop!.walkNow();
    await worker.devices.pollNow();
  }

  /**
   * `nodcim` dropped as `phone` with a folder exporter into `<config>/<root>` (a reset keeps what an
   * exporter wrote, so each import gets its own), settled by the walker's clock: its job.
   */
  async function dropAndImport(root: string): Promise<JobRow> {
    worker.writeSettings({
      version: 1,
      general: { auto_import: true, drop_settle_s: SETTLE_MS / 1000 },
      exporters: [{ id: 'nas', type: 'folder', name: 'nas', order: 0, enabled: true, config: { root: path.join(worker.configDir, root) } }],
    });
    await copyCard(fixtureCard('nodcim'), phone, { staged: true });
    await walk();
    skew += SETTLE_MS;
    await walk();
    return worker.finishedJob('drop-phone');
  }

  const deviceOf = async (id: string): Promise<DeviceView | undefined> => (await worker.state()).devices.find((d) => d.id === id);
  const rowOf = (id: string) => worker.db.select().from(volumes).where(eq(volumes.id, id)).get();

  it('leaves no drop card once the folder is emptied, and imports the same folder dropped again', { timeout: 20_000 }, async () => {
    expect(await dropAndImport('before')).toMatchObject({ status: 'success', files_done: 1 });

    // As cy.resetAim() does: the folder emptied, then the hook, well inside the walker's 2 s tick.
    await rm(phone, { recursive: true, force: true, maxRetries: 5 });
    expect((await worker.post('/test/reset')).status).toBe(204);
    expect((await worker.state()).devices).toEqual([]);

    // The same files with the same mtimes, so the same fingerprint: a new card all the same.
    expect(await dropAndImport('after')).toMatchObject({ status: 'success', volume_id: 'drop-phone', files_done: 1, files_skipped: 0 });
  });

  it('brings a folder still there back as a new card with a row: settling at the default settle, never "Imported" without a row', { timeout: 20_000 }, async () => {
    expect(await dropAndImport('before')).toMatchObject({ status: 'success', files_done: 1 });
    expect(await deviceOf('drop-phone')).toMatchObject({ state: 'done' });

    expect((await worker.post('/test/reset')).status).toBe(204);
    expect(await deviceOf('drop-phone')).toMatchObject({ state: 'detected', message: 'Settling…' });
    expect(rowOf('drop-phone')).toMatchObject({ id: 'drop-phone', source_state: null });
  });
});

// The plug hook's final rename can be denied for a moment on a Windows Docker bind mount (EACCES);
// it retries with a growing wait before it gives up. The rename and the waits are seams.
describe('POST /test/plug, the rename', () => {
  let root: string;
  let fake: string;
  let polls: number;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'aim-plug-'));
    fake = path.join(root, 'fake');
    await mkdir(fake);
    await mkdir(path.join(root, 'cards', 'basic'), { recursive: true });
    await writeFile(path.join(root, 'cards', 'basic', 'a.txt'), 'photo');
    polls = 0;
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const denied = (): NodeJS.ErrnoException => Object.assign(new Error('EACCES: permission denied, rename'), { code: 'EACCES' });

  /** A bare app with only the hooks; `renames` decides each attempt, `waits` records each backoff. */
  async function plug(renames: Array<() => void>, waits: number[]) {
    const app = Fastify();
    let attempt = 0;
    const deps = {
      env: { AIM_TEST_HOOKS: '1', AIM_TEST_CARDS: path.join(root, 'cards'), AIM_FAKE_DEVICES: fake },
      devices: { pollNow: async () => void (polls += 1) },
      rename: async (from: string, to: string) => {
        attempt += 1;
        renames[Math.min(attempt, renames.length) - 1]?.();
        await rename(from, to);
      },
      sleep: async (ms: number) => void waits.push(ms),
    } as unknown as TestHookDeps;
    registerTestHooks(app, deps);
    try {
      return { res: await app.inject({ method: 'POST', url: '/test/plug', payload: { name: 'basic' } }), attempts: () => attempt };
    } finally {
      await app.close();
    }
  }

  it('retries a rename denied twice, waiting 100 then 200 ms, and plugs the card', async () => {
    const waits: number[] = [];
    const fail = (): void => {
      throw denied();
    };
    const { res, attempts } = await plug([fail, fail, () => undefined], waits);
    expect(res.statusCode).toBe(204);
    expect(waits).toEqual([100, 200]);
    expect(attempts()).toBe(3);
    expect(await readFile(path.join(fake, 'basic', 'a.txt'), 'utf8')).toBe('photo');
    expect(polls).toBe(1);
  });

  it('gives up after five retries with the denial, leaving the staging copy and no card', async () => {
    const waits: number[] = [];
    const { res, attempts } = await plug([
      () => {
        throw denied();
      },
    ], waits);
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ message: expect.stringContaining('EACCES') });
    expect(waits).toEqual([100, 200, 400, 800, 1600]);
    expect(attempts()).toBe(6);
    await expect(stat(path.join(fake, 'basic'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(polls).toBe(0);
  });

  it('does not retry an error that is not a denial', async () => {
    const waits: number[] = [];
    const { res, attempts } = await plug([
      () => {
        throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' });
      },
    ], waits);
    expect(res.statusCode).toBe(500);
    expect(waits).toEqual([]);
    expect(attempts()).toBe(1);
  });
});
