// POST /test/reset with a drop folder (R305, R311). The drop folder is read-only to the worker, so a
// reset cannot empty it: it deletes every row first, then forgets the drop cards with the revisions
// they acted on and walks the folder before its poll, so whatever the folder holds then comes back as
// a new card with a row, and nothing "Imported" survives without one. The e2e runner also empties the
// folder before the hook (R291). The other hooks are tested beside the commands (commands.test.ts).
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { volumes } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { DeviceView } from '@aim/core/events';
import { copyCard, fixtureCard } from '../../../test/helpers/cards.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';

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
