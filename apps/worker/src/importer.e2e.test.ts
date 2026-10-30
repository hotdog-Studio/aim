import { appendFile, readdir, rm, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { importedFiles } from '@aim/core/db';
import { copyCard, fixtureCard, stageCard } from '../../../test/helpers/cards.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { tree } from '../test/helpers/tree.ts';
import { hashFile } from './hash.ts';

const BASIC_FILES = [
  '2026/2026-10-23/DSC00001.JPG',
  '2026/2026-10-23/DSC00002.JPG',
  '2026/2026-10-23/DSC00003.ARW',
  '2026/2026-10-23/DSC00003.JPG',
  '2026/2026-10-23/MOV00004.MP4',
];

const byName = (a: string, b: string): number => a.localeCompare(b);

/** `a/b.JPG` → `a/b_1.JPG`. */
const suffixed = (relpath: string): string => relpath.replace(/(\.[^./]+)$/, '_1$1');

/** Appends one byte to every file of a card and keeps its mtime, so no file equals the original. */
async function changeEveryFile(dir: string): Promise<void> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = entries.filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
  await Promise.all(
    files.map(async (file) => {
      const { mtime } = await stat(file);
      await appendFile(file, Buffer.from([0x42]));
      await utimes(file, mtime, mtime);
    }),
  );
}

const xxh128Of = async (file: string): Promise<string> => (await hashFile(file)).xxh128;

describe('worker end to end on generated fixture cards', () => {
  let worker: TestWorker;
  let root: string;

  function configure(nas: string, general: Record<string, unknown> = {}): void {
    worker.writeSettings({
      version: 1,
      general: { auto_import: true, poll_interval_s: 1, ...general },
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', order: 0, enabled: true, config: { root: nas } }],
    });
  }

  beforeAll(async () => {
    worker = await startWorker({ fixtureCards: ['basic'] });
    root = path.join(worker.configDir, 'nas');
    // Auto-import is on by default: configuring the exporter starts the waiting card (R33).
    configure(root);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it('imports the basic card into the date layout', async () => {
    const job = await worker.finishedJob('fake-basic', 1);
    expect(job).toMatchObject({ status: 'success', files_done: 5, files_skipped: 0 });
    expect(await tree(root)).toEqual(BASIC_FILES);
  });

  it('imports nothing when the same card is unplugged and plugged again', { timeout: 30_000 }, async () => {
    await rm(path.join(worker.fakeDir, 'basic'), { recursive: true, force: true });
    await worker.waitFor((s) => !s.devices.some((d) => d.id === 'fake-basic'), 15_000);
    await copyCard(fixtureCard('basic'), path.join(worker.fakeDir, 'basic'), { staged: true });

    const job = await worker.finishedJob('fake-basic', 2);
    expect(job).toMatchObject({ status: 'success', files_done: 0, files_skipped: 5 });
    expect(await tree(root)).toEqual(BASIC_FILES);
  });

  it('keeps both files of a card with duplicate names', async () => {
    await copyCard(fixtureCard('dupes'), path.join(worker.fakeDir, 'dupes'), { staged: true });

    const job = await worker.finishedJob('fake-dupes', 1);
    expect(job).toMatchObject({ status: 'success', files_done: 2, files_skipped: 0 });
    const dupes = (await tree(root)).filter((f) => f.includes('DSC_0001'));
    expect(dupes).toHaveLength(2);
    expect(dupes).toContain('2026/2026-10-23/DSC_0001.JPG');
    expect(dupes).toContain('2026/2026-10-23/DSC_0001_1.JPG');
  });

  it('imports two cards with the same file names at once into one root, one set as _1 (R38)', { timeout: 30_000 }, async () => {
    const shared = path.join(worker.configDir, 'nas-shared');
    configure(shared, { max_concurrent_jobs: 2 });
    // The basic card twice; every file of the second differs by a byte, so neither card's copy
    // can pass for the other's and each must land intact under its own name.
    const cards = { a: path.join(worker.fakeDir, 'basicA'), b: path.join(worker.fakeDir, 'basicB') };
    const plugs = await Promise.all([
      stageCard(fixtureCard('basic'), cards.a),
      stageCard(fixtureCard('basic'), cards.b, changeEveryFile),
    ]);
    await Promise.all(plugs.map((plug) => plug()));

    const [a, b] = await Promise.all([worker.finishedJob('fake-basicA', 1), worker.finishedJob('fake-basicB', 1)]);
    for (const job of [a, b]) expect(job).toMatchObject({ status: 'success', files_done: 5, files_failed: 0 });
    expect(await tree(shared)).toEqual([...BASIC_FILES, ...BASIC_FILES.map(suffixed)].sort(byName));

    // Which card won each name depends on timing; each name and its _1 hold the two sources.
    const pairs = await Promise.all(
      BASIC_FILES.map(async (relpath) => {
        const source = path.join('DCIM', '100MSDCF', path.posix.basename(relpath));
        const landed = [relpath, suffixed(relpath)].map((f) => path.join(shared, ...f.split('/')));
        const [onDisk, sources] = await Promise.all([
          Promise.all(landed.map(xxh128Of)),
          Promise.all([cards.a, cards.b].map((card) => xxh128Of(path.join(card, source)))),
        ]);
        return { relpath, onDisk: onDisk.sort(byName), sources: sources.sort(byName) };
      }),
    );
    for (const pair of pairs) {
      expect(pair.sources[0], pair.relpath).not.toBe(pair.sources[1]);
      expect(pair.onDisk, pair.relpath).toEqual(pair.sources);
    }
    for (const volumeId of ['fake-basicA', 'fake-basicB']) {
      expect(worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, volumeId)).all()).toHaveLength(5);
    }
  });
});
