import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { jobFiles, jobs } from '@aim/core/db';
import { writeTinyJpeg } from '../../../test/helpers/media.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { declared } from '../test/helpers/entries.ts';
import { SysError } from './sys.ts';
import type { Runner } from './sys.ts';
import { PtpSource } from './sources/ptp.ts';

/**
 * The camera-folders rule over PTP/MTP, composed end to end (Task 147, deferred 113): a real worker with a real
 * `PtpSource` whose gphoto2 is a stub that prints listings in gphoto2's words. The camera's listing → `cameraRootsPresent`
 * → the importer's `ruleForStore` → the scan, each half having its own tests (`ptp.test.ts`, `importer.ptp-roots.test.ts`).
 */

const STORE = '/store_00010001';

/** A camera: its port, model and serial as `--auto-detect` and `--summary` print them, and its store as folder → file names. */
interface StubCamera {
  port: string;
  model: string;
  serial: string;
  folders: Record<string, string[]>;
}

/** Sony's MTP view of its card: date folders under the store, no DCIM (the ZV-E10, 2026-11-09). */
const SONY: StubCamera = {
  port: 'usb:001,004',
  model: 'Sony ZV-E10',
  serial: '1111111',
  folders: { '2025-11-09': ['DSC03093.JPG', 'DSC03094.JPG'], '2025-11-10': ['DSC03095.JPG'] },
};
/** A phone's: its camera folder, and folders whose pictures are not the camera's. */
const PHONE: StubCamera = {
  port: 'usb:001,005',
  model: 'Pixel 8',
  serial: '2222222',
  folders: { 'DCIM/Camera': ['IMG_0001.JPG'], Download: ['saved.JPG'], 'Pictures/Screenshots': ['Screenshot_1.JPG'] },
};
const CAMERAS = [SONY, PHONE];

/** What `gphoto2 --list-files` prints for `camera`: a header per folder, files numbered from 1 within it as the fixtures show. */
function listing(camera: StubCamera): string {
  return Object.entries(camera.folders)
    .map(([folder, names]) => {
      const count = names.length === 1 ? 'is 1 file' : 'are ' + names.length + ' files';
      const head = `There ${count} in folder '${STORE}/${folder}'.`;
      return [head, ...names.map((name, i) => `#${i + 1}     ${name.padEnd(27)}rd     8 KB`)].join('\n');
    })
    .join('\n');
}

/** A gphoto2 that answers `--auto-detect`, `--summary` and `--list-files` for the cameras, and writes a picture for each `--get-file`. */
function gphoto2Stub(cameras: StubCamera[]): Runner {
  const flag = (args: string[], name: string): string => args[args.indexOf(name) + 1]!;
  let second = 0;
  return async (cmd, args) => {
    if (cmd !== 'gphoto2') throw new Error(`unexpected command ${cmd}`);
    const done = (stdout: string) => ({ stdout, stderr: '', code: 0 });
    if (args[0] === '--auto-detect') {
      const rows = cameras.map((c) => `${c.model.padEnd(31)}${c.port}`);
      return done(['Model                          Port            ', '-'.repeat(58), ...rows].join('\n'));
    }
    const camera = cameras.find((c) => c.port === flag(args, '--port'));
    if (camera === undefined) throw new SysError(cmd, args, 1, '*** Error: No camera found. ***');
    if (args.includes('--summary')) return done(`Camera summary:\nModel: ${camera.model}\n  Serial Number: ${camera.serial}\n`);
    if (args.includes('--list-files')) return done(listing(camera));
    // A download: each picture gets its own capture time, so no two are one body's identical bytes (R545).
    const folder = flag(args, '--folder').slice(STORE.length + 1);
    const pattern = flag(args, '--filename');
    const indices = args.flatMap((a, i) => (args[i - 1] === '--get-file' ? [Number(a)] : []));
    for (const index of indices) {
      const name = camera.folders[folder]![index - 1]!;
      second += 1;
      const target = pattern.replace('%f', name.slice(0, name.lastIndexOf('.'))).replace('%C', name.slice(name.lastIndexOf('.') + 1));
      await writeTinyJpeg(target, { DateTimeOriginal: `2025:11:09 10:00:${String(second).padStart(2, '0')}` }); // NOSONAR S9382: one file at a time, in order
    }
    return done('');
  };
}

describe('the camera-folders rule over PTP/MTP, composed from the listing to the scan (113)', () => {
  let scratch: string;
  let worker: TestWorker;

  beforeAll(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), 'aim-ptp-compose-'));
    const source = new PtpSource({ run: gphoto2Stub(CAMERAS), available: async () => true, log: () => {} });
    worker = await startWorker({ sources: [declared(source)], env: { AIM_AUTO_IMPORT: '0' } });
    worker.writeSettings({
      version: 1,
      general: { auto_import: false },
      exporters: [
        { enabled: true, id: 'nas', type: 'folder', name: 'nas', order: 0, config: { root: path.join(scratch, 'nas') } },
      ],
      notifiers: [],
    });
    const ids = CAMERAS.map((c) => `ptp-${c.serial}`);
    await worker.waitFor((s) => ids.every((id) => s.devices.some((d) => d.id === id && d.state === 'waiting')), 15_000);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await rm(scratch, { recursive: true, force: true });
  }, 20_000);

  async function importCamera(camera: StubCamera) {
    const id = await worker.queue.enqueue(`ptp-${camera.serial}`, 'manual', {});
    await worker.queue.drain();
    const job = worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
    const rows = worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, id)).all();
    return { job, byPath: Object.fromEntries(rows.map((r) => [r.relpath!, r.status])) };
  }

  it('reads a store of date folders and no camera root whole: every file is imported', { timeout: 20_000 }, async () => {
    const { job, byPath } = await importCamera(SONY);
    expect(job).toMatchObject({ status: 'success', files_total: 3, files_done: 3 });
    expect(byPath).toEqual({
      '2025-11-09/DSC03093.JPG': 'imported',
      '2025-11-09/DSC03094.JPG': 'imported',
      '2025-11-10/DSC03095.JPG': 'imported',
    });
  });

  it('keeps the rule for a store with DCIM and Download: DCIM only', { timeout: 20_000 }, async () => {
    const { job, byPath } = await importCamera(PHONE);
    expect(job).toMatchObject({ status: 'success', files_total: 1, files_done: 1 });
    expect(Object.entries(byPath).filter(([, status]) => status === 'imported')).toEqual([['DCIM/Camera/IMG_0001.JPG', 'imported']]);
  });
});
