import { appendFile, readFile, readdir, rm, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { importedFiles, jobFiles } from '@aim/core/db';
import { uploadVolumeId } from '@aim/core/upload';
import type { ManifestFile, UploadCheck, UploadOffsets } from '@aim/core/upload';
import { copyCard, fixtureCard, stageCard } from '../../../test/helpers/cards.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { tree } from '../test/helpers/tree.ts';
import { hashFile } from './hash.ts';
import type { ChunkAnswer } from './uploads/registry.ts';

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

describe('upload', () => {
  /** The basic card as a browser picks it: the five media files first, then the GoPro proxy and the AppleDouble file. */
  const PICKED = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.ARW', 'DSC00003.JPG', 'MOV00004.MP4', 'GOPR0005.LRV', '._DSC00001.JPG'];
  /** The same photos as a phone hands them over again: other names, the extension kept. */
  const RENAMED = ['IMG_1001.JPG', 'IMG_1002.JPG', 'IMG_1003.ARW', 'IMG_1003.JPG', 'IMG_1004.MP4', 'IMG_1005.LRV', '._IMG_1001.JPG'];
  const WANTED = [0, 1, 2, 3, 4];
  const IGNORED: UploadCheck['ignored'] = [
    { n: 5, reason: 'file_type' },
    { n: 6, reason: 'hidden' },
  ];
  /** Sent in one chunk; every other wanted file goes in 2-byte chunks. */
  const WHOLE = 2;
  const PHONE = '1'.repeat(32);
  const LAPTOP = '2'.repeat(32);
  let worker: TestWorker;
  let root: string;
  let files: ManifestFile[];
  let bytes: Buffer[];
  let firstJob: number;

  const manifestOf = (browser: string, picked = files) => ({ card: { id: browser, name: 'iPhone · Safari' }, files: picked });

  async function check(manifest: unknown): Promise<UploadCheck> {
    const res = await worker.post('/uploads/check', manifest);
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as UploadCheck;
  }

  async function create(browser: string): Promise<{ job_id: number; send: number[] }> {
    const res = await worker.post('/uploads', manifestOf(browser));
    expect(res.status, await res.clone().text()).toBe(202);
    return (await res.json()) as { job_id: number; send: number[] };
  }

  /** PUTs file `n` in chunks of at most `size` bytes, each after the answer to the one before, as a browser does. */
  function sendFile(jobId: number, n: number, size: number): Promise<Array<ChunkAnswer & { status: number }>> {
    const data = bytes[n]!;
    const starts = Array.from({ length: Math.ceil(data.length / size) }, (_, i) => i * size);
    return starts.reduce<Promise<Array<ChunkAnswer & { status: number }>>>(
      (previous, start) =>
        previous.then(async (answers) => {
          const end = Math.min(start + size, data.length) - 1;
          const res = await worker.put(`/uploads/${jobId}/files/${n}`, data.subarray(start, end + 1), {
            'Content-Range': `bytes ${start}-${end}/${data.length}`,
          });
          answers.push({ status: res.status, ...((await res.json()) as ChunkAnswer) });
          return answers;
        }),
      Promise.resolve([]),
    );
  }

  /** What `sendFile` answers when every chunk is taken: the running offset, then `done` with the last one. */
  function runningOffsets(length: number, size: number): Array<ChunkAnswer & { status: number }> {
    return Array.from({ length: Math.ceil(length / size) }, (_, i) => {
      const offset = Math.min((i + 1) * size, length);
      return { status: 200, offset, done: offset === length };
    });
  }

  beforeAll(async () => {
    const dir = path.join(fixtureCard('basic'), 'DCIM', '100MSDCF');
    const paths = PICKED.map((name) => path.join(dir, name));
    const [stats, hashes] = await Promise.all([Promise.all(paths.map((p) => stat(p))), Promise.all(paths.map((p) => hashFile(p)))]);
    bytes = await Promise.all(paths.map((p) => readFile(p)));
    files = PICKED.map((name, n) => ({
      n,
      relpath: `DCIM/100MSDCF/${name}`,
      size: stats[n]!.size,
      mtime: Math.trunc(stats[n]!.mtimeMs),
      xxh128: hashes[n]!.xxh128,
    }));
    // No card source: only the upload source the worker always has.
    worker = await startWorker({ sources: [] });
    root = path.join(worker.configDir, 'nas');
    worker.writeSettings({
      version: 1,
      general: { auto_import: false },
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', order: 0, enabled: true, config: { root } }],
    });
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it('checks the basic card, receives its media files in chunks and imports them under their capture dates', { timeout: 60_000 }, async () => {
    const volumeId = uploadVolumeId(PHONE);
    const bytesToSend = WANTED.reduce((sum, n) => sum + files[n]!.size, 0);
    expect(await check(manifestOf(PHONE))).toEqual({ send: WANTED, skipped: [], ignored: IGNORED, bytes_to_send: bytesToSend });

    const { job_id: jobId, send } = await create(PHONE);
    expect(send).toEqual(WANTED);
    firstJob = jobId;
    await vi.waitFor(
      async () => {
        const offsets = (await (await worker.get(`/uploads/${jobId}`)).json()) as UploadOffsets;
        expect(offsets).toMatchObject({ job_id: jobId, phase: 'receiving' });
      },
      { timeout: 5000, interval: 50 },
    );

    const answers = await Promise.all(WANTED.map((n) => sendFile(jobId, n, n === WHOLE ? files[n]!.size : 2)));
    for (const n of WANTED) {
      const expected = runningOffsets(files[n]!.size, n === WHOLE ? files[n]!.size : 2);
      expect(answers[n], PICKED[n]).toEqual(expected);
    }

    const job = await worker.finishedJob(volumeId);
    expect(job).toMatchObject({ id: jobId, status: 'success', files_done: 5, files_skipped: 0, files_ignored: 2 });
    expect(await tree(root)).toEqual(BASIC_FILES);
    expect((await worker.state()).devices.map((d) => d.id)).not.toContain(volumeId);
  });

  it('answers a second check of the same files, and of the same photos under new names and mtimes, with nothing to send (R239)', async () => {
    const expected = { send: [], skipped: WANTED.map((n) => ({ n, job_id: firstJob })), ignored: IGNORED, bytes_to_send: 0 };
    expect(await check(manifestOf(PHONE))).toEqual(expected);

    const renamed = files.map((f) => ({ ...f, relpath: `Camera Roll/${RENAMED[f.n]}`, mtime: f.mtime + 86_400_000 }));
    expect(await check(manifestOf(PHONE, renamed))).toEqual(expected);
  });

  it('goes on without the files when the browser finishes before sending any; a later chunk finds nothing', { timeout: 30_000 }, async () => {
    const { job_id: jobId, send } = await create(LAPTOP);
    expect(send).toEqual(WANTED);
    expect((await worker.post(`/uploads/${jobId}/finish`)).status).toBe(204);

    const job = await worker.finishedJob(uploadVolumeId(LAPTOP));
    // Nothing arrived, so nothing was imported: `finalStatus` fails a job whose every new file failed.
    expect(job).toMatchObject({ id: jobId, status: 'failed', files_done: 0, files_failed: 5, files_ignored: 2 });
    const rows = worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all();
    expect(Object.fromEntries(rows.map((r) => [path.posix.basename(r.relpath ?? ''), [r.status, r.reason]]))).toEqual({
      ...Object.fromEntries(WANTED.map((n) => [PICKED[n], ['failed', 'not_received']])),
      'GOPR0005.LRV': ['ignored', 'file_type'],
      '._DSC00001.JPG': ['ignored', 'hidden'],
    });
    expect(rows).toHaveLength(PICKED.length);

    const late = await worker.put(`/uploads/${jobId}/files/0`, bytes[0]!.subarray(0, 2), { 'Content-Range': `bytes 0-1/${files[0]!.size}` });
    expect(late.status).toBe(404);
    expect(await late.json()).toEqual({ error: `No upload for job ${jobId}` });
  });
});
