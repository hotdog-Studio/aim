import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { jobFiles, jobs } from '@aim/core/db';
import type { Source } from '@aim/core/plugins';
import { writeTinyJpeg } from '../../../test/helpers/media.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { declared } from '../test/helpers/entries.ts';
import { DirSession } from './sources/dir-session.ts';

/**
 * Over PTP/MTP the camera-folders rule applies only when the device's store holds a known camera root (Task 133, R662):
 * a Sony in MTP mode lists date folders and is read whole; a phone with `DCIM` and `Download` keeps the rule. The
 * importer asks the session (`cameraRootsPresent`); a session that does not answer (a card reader) keeps the rule.
 */

/** The cards by name: relpath → whether the camera's session answers "a camera root is present" (undefined: it does not answer). */
const CARDS: Record<string, { files: string[]; roots: boolean | undefined }> = {
  'ptp-sony': { files: ['2025-11-09/DSC03093.JPG', '2025-11-09/DSC03094.JPG', '2025-11-10/DSC03095.JPG'], roots: false },
  'ptp-phone': { files: ['DCIM/Camera/IMG_0001.JPG', 'Download/saved.JPG', 'Pictures/Screenshots/Screenshot_1.JPG'], roots: true },
  'ptp-reader': { files: ['DCIM/100MSDCF/DSC00001.JPG', 'Download/saved.JPG'], roots: undefined },
};

describe('the camera-folders rule over PTP/MTP through the worker', () => {
  let scratch: string;
  let worker: TestWorker;
  const asked: string[] = [];

  beforeAll(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), 'aim-ptp-roots-'));
    // Each picture has its own capture time, so no two are one body's identical bytes (R545).
    let second = 0;
    await Promise.all(
      Object.entries(CARDS).flatMap(([name, card]) =>
        card.files.map(async (relpath) => {
          const file = path.join(scratch, name, relpath);
          await mkdir(path.dirname(file), { recursive: true });
          second += 1;
          await writeTinyJpeg(file, { DateTimeOriginal: `2025:11:09 10:00:${String(second).padStart(2, '0')}` });
        }),
      ),
    );
    const source: Source = {
      kind: 'ptp',
      poll: async () => Object.keys(CARDS).map((id) => ({ id, sourceKind: 'ptp', sourceInstance: 'ptp', label: id })),
      open: async (dev) => {
        const roots = CARDS[dev.id].roots;
        // The camera lists its card as the PTP session does: the gate is told yes, the importer asks about the roots.
        const session = new DirSession(dev.id, path.join(scratch, dev.id), async () => {});
        return Object.assign(session, {
          hasCameraFolders: async () => true,
          ...(roots === undefined
            ? {}
            : {
                cameraRootsPresent: async () => {
                  asked.push(dev.id);
                  return roots;
                },
              }),
        });
      },
    };
    worker = await startWorker({ sources: [declared(source)], env: { AIM_AUTO_IMPORT: '0' } });
    worker.writeSettings({
      version: 1,
      general: { auto_import: false },
      exporters: [{ enabled: true, id: 'nas', type: 'folder', name: 'nas', order: 0, config: { root: path.join(worker.configDir, 'nas') } }],
      notifiers: [],
    });
    await worker.waitFor((s) => Object.keys(CARDS).every((id) => s.devices.some((d) => d.id === id && d.state === 'waiting')), 15_000);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await rm(scratch, { recursive: true, force: true });
  });

  async function importCard(volumeId: string) {
    const id = await worker.queue.enqueue(volumeId, 'manual', {});
    await worker.queue.drain();
    const job = worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
    const rows = worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, id)).all();
    return { job, byPath: Object.fromEntries(rows.map((r) => [r.relpath!, `${r.status}${r.reason ? `/${r.reason}` : ''}`])) };
  }

  it('does not file a camera that lists date folders and no DCIM as "No camera folders"', async () => {
    const sony = (await worker.state()).devices.find((d) => d.id === 'ptp-sony');
    expect(sony?.state).toBe('waiting');
  });

  it("reads Sony's MTP date folders whole: every picture is taken", async () => {
    const { job, byPath } = await importCard('ptp-sony');
    expect(job).toMatchObject({ status: 'success', files_total: 3, files_done: 3 });
    expect(byPath).toEqual({
      '2025-11-09/DSC03093.JPG': 'imported',
      '2025-11-09/DSC03094.JPG': 'imported',
      '2025-11-10/DSC03095.JPG': 'imported',
    });
    expect(asked).toContain('ptp-sony');
  });

  it('keeps the rule for a phone that has DCIM: DCIM only, never Download or Screenshots', async () => {
    const { job, byPath } = await importCard('ptp-phone');
    expect(job).toMatchObject({ status: 'success', files_total: 1, files_done: 1 });
    expect(byPath['DCIM/Camera/IMG_0001.JPG']).toBe('imported');
    expect(Object.keys(byPath).filter((p) => p.startsWith('Download/') || p.startsWith('Pictures/')).every((p) => byPath[p] !== 'imported')).toBe(true);
    expect(asked).toContain('ptp-phone');
  });

  it('keeps the rule for a session that does not answer about camera roots (the old rule)', async () => {
    const { job } = await importCard('ptp-reader');
    expect(job).toMatchObject({ status: 'success', files_total: 1, files_done: 1 });
  });
});
