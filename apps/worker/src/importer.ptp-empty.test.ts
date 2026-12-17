import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { jobFiles, jobs } from '@aim/core/db';
import type { Source } from '@aim/core/plugins';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { declared } from '../test/helpers/entries.ts';
import { NOTHING_NEW_MESSAGE } from './importer/empty.ts';
import { DirSession } from './sources/dir-session.ts';

/**
 * R673 (Task 170): an empty or camera-folder-less PTP store is admitted and starts an import instead of "No camera folders".
 * The PTP session answers the gate's "camera folders?" with yes for every camera (ptp.test.ts), so the card waits for its
 * import like any other; the import then lists nothing and ends `success` with no file. Since Task w10empty such a check leaves no
 * job: a camera with no pictures no longer shows in the job list at each plug, and its row says it was checked.
 */

/** The stores by name: whether the camera's session says a known camera root (DCIM…) is present. */
const STORES: Record<string, { dirs: string[]; roots: boolean }> = {
  'ptp-bare': { dirs: [], roots: false },
  'ptp-dcim-empty': { dirs: ['DCIM/100CANON'], roots: true },
};

describe('an empty PTP store through the worker (R673)', () => {
  let scratch: string;
  let worker: TestWorker;

  beforeAll(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), 'aim-ptp-empty-'));
    await Promise.all(Object.entries(STORES).map(([name, store]) => mkdir(path.join(scratch, name, ...(store.dirs[0]?.split('/') ?? [])), { recursive: true })));
    const source: Source = {
      kind: 'ptp',
      poll: async () => Object.keys(STORES).map((id) => ({ id, sourceKind: 'ptp', sourceInstance: 'ptp', label: id })),
      open: async (dev) =>
        // As the PTP session answers: the gate is told yes; the importer asks whether a camera root is present.
        Object.assign(new DirSession(dev.id, path.join(scratch, dev.id), async () => {}), {
          hasCameraFolders: async () => true,
          cameraRootsPresent: async () => STORES[dev.id]!.roots,
        }),
    };
    worker = await startWorker({ sources: [declared(source)], env: { AIM_AUTO_IMPORT: '0' } });
    worker.writeSettings({
      version: 1,
      general: { auto_import: false },
      exporters: [{ enabled: true, id: 'nas', type: 'folder', name: 'nas', order: 0, config: { root: path.join(worker.configDir, 'nas') } }],
      notifiers: [],
    });
    await worker.waitFor((s) => Object.keys(STORES).every((id) => s.devices.some((d) => d.id === id && d.state === 'waiting')), 15_000);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await rm(scratch, { recursive: true, force: true });
  }, 20_000);

  it.each(Object.keys(STORES))('R673: admits %s as waiting, not "No camera folders"', { timeout: 20_000 }, async (id) => {
    const device = (await worker.state()).devices.find((d) => d.id === id);
    expect(device).toMatchObject({ state: 'waiting' });
    expect(device?.message).not.toMatch(/No camera folders/);
  });

  it.each(Object.keys(STORES))('R673: starts an import for %s that finds no file, succeeds and leaves no job', { timeout: 20_000 }, async (id) => {
    const jobId = await worker.queue.enqueue(id, 'manual', {});
    await worker.queue.drain();
    expect(worker.db.select().from(jobs).where(eq(jobs.id, jobId)).get()).toBeUndefined();
    expect(worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all()).toEqual([]);
    const device = (await worker.state()).devices.find((d) => d.id === id);
    expect(device).toMatchObject({ state: 'done', newFiles: 0, message: NOTHING_NEW_MESSAGE });
    expect(device?.message).not.toMatch(/No camera folders/);
  });
});
