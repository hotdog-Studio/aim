import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { dropVolumeId } from '@aim/core/drop';
import type { ExporterType } from '@aim/core/plugins';
import { migrateDb, openDb, settings } from '@aim/core/db';
import { copyCard, fixtureCard } from '../../../test/helpers/cards.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import type { DropSource } from './sources/drop.ts';

/**
 * SC-07 (Task 170): a source switched off or removed while a job reads its card. The user disables or removes the instance in
 * Settings; the source is dropped at the next poll, the card leaves, and the running job fails "Device removed" (spec :942,
 * operations :882-883). `sources/instances.test.ts` stops the source; `SourceList.cy.tsx` shows the warning; this runs the whole chain
 * with a real worker and a stored drop-folder instance.
 */

const SETTLE_MS = 5000;
const GENERAL = { auto_import: true, poll_interval_s: 1, drop_settle_s: SETTLE_MS / 1000, drop_rescan_s: 30 };

/** Holds its job in the export until the job is cancelled (its abort signal). */
const held: ExporterType = {
  pluginKind: 'exporter',
  typeId: 'held',
  displayName: 'Held',
  config: z.object({}),
  create: () => ({
    validate: async () => [],
    export: async function* (_files, ctx) {
      // The job's cancel (R531) ends the wait: an event, not a poll.
      const { signal } = ctx;
      if (signal !== undefined && !signal.aborted) await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      yield* []; // cancelled: it reports no file
    },
  }),
};

describe('a source switched off or removed while a job reads its card (SC-07)', () => {
  let worker: TestWorker;
  let dropDir: string;
  let skew = 0;
  const instance = (enabled = true) => ({ id: 'phone', type: 'drop', name: 'Phone sync', enabled, config: { dir: dropDir } });
  const exporters = [{ id: 'hold', type: 'held', name: 'Hold', order: 0, enabled: true, config: {} }];

  /** The stored instance's drop source: the walker of the folder the settings name. */
  const dropSource = (): DropSource => worker.sources.entries().find((e) => e.instance === 'phone')!.source as DropSource;

  async function walk(): Promise<void> {
    await dropSource().walkNow();
    await dropSource().walkNow();
    await worker.devices.pollNow();
  }

  const deviceIds = async (): Promise<string[]> => (await worker.state()).devices.map((d) => d.id);

  beforeAll(async () => {
    dropDir = await mkdtemp(path.join(tmpdir(), 'aim-source-off-'));
    worker = await startWorker({
      // The stored instances are polled only without fake cards.
      env: { AIM_FAKE_DEVICES: undefined },
      dropNow: () => Date.now() + skew,
      prepare: async (fakeDir) => {
        const configDir = path.dirname(fakeDir);
        await mkdir(path.join(configDir, 'nas'), { recursive: true });
        const seed = openDb(path.join(configDir, 'aim.db'));
        migrateDb(seed);
        const doc = { version: 1, general: GENERAL, exporters, sources: [instance()] };
        seed.insert(settings).values({ key: 'app', value: JSON.stringify(doc) }).run();
        seed.sqlite.close();
      },
    });
    worker.plugins.register(held);
    worker.writeSettings({ version: 1, general: GENERAL, exporters, sources: [instance()] });
  }, 60_000);

  // Each case starts with the instance on, and leaves no card folder for the next.
  beforeEach(() => {
    worker.writeSettings({ version: 1, general: GENERAL, exporters, sources: [instance()] });
  });

  afterEach(async () => {
    await Promise.all((await readdir(dropDir)).map((entry) => rm(path.join(dropDir, entry), { recursive: true, force: true, maxRetries: 5 })));
  });

  afterAll(async () => {
    await worker?.stop();
    await rm(dropDir, { recursive: true, force: true });
  });

  it.each([
    ['switched off', (): unknown[] => [instance(false)]],
    ['removed', (): unknown[] => []],
  ])('SC-07: the instance %s in Settings fails the running job "Device removed" and the card leaves /state', { timeout: 40_000 }, async (name, after) => {
    const id = dropVolumeId(`card-${name.replace(' ', '-')}`);
    await copyCard(fixtureCard('nodcim'), path.join(dropDir, `card-${name.replace(' ', '-')}`), { staged: true });
    await walk();
    skew += SETTLE_MS;
    await walk();
    await worker.waitFor((s) => s.jobs.some((j) => j.volume_id === id && j.phase === 'uploading'), 15_000);
    expect(await deviceIds()).toContain(id);

    // The user saves Settings with the instance off, or gone; the next poll finds no source for the card.
    worker.writeSettings({ version: 1, general: GENERAL, exporters, sources: after() });
    await worker.devices.pollNow();

    expect(await worker.finishedJob(id, 1)).toMatchObject({ status: 'failed', message: 'Device removed' });
    expect(await deviceIds()).not.toContain(id);
  });
});
