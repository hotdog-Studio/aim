import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { jobFiles, jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { DeviceInfo } from '@aim/core/plugins';
import { startWorker } from '../../test/harness.ts';
import type { TestWorker } from '../../test/harness.ts';
import { declared } from '../../test/helpers/entries.ts';
import { WinHelper } from '../win-helper.ts';
import type { HelperChild } from '../win-helper.ts';
import type { CameraFile } from './camera/transport.ts';
import { WpdSource } from './wpd.ts';

/**
 * A camera with two card slots, through the real client and the fake helper (Task 205 fix round 1, I1). Two cards that both hold
 * `DCIM/100X/IMG_0001.JPG` are two files: the helper names each slot with a store token and writes `<work>/<store>/<relpath>`; the transport
 * puts the store in `folder` as the PTP/IP transport does (R163) and keeps `relpath` store-less, so the core's twin rule does not see them as one
 * name and both are copied to their own places. What the scan and the destination then do with two files of one relpath is the existing
 * layout's (the same as for a two-slot gphoto2 or PTP/IP camera): the tests below say it.
 */
const FAKE = path.join(import.meta.dirname, '..', '..', 'test', 'fixtures', 'fake-win-helper.mjs');
const ID = String.raw`\\?\usb#vid_04a9&pid_32b4#0000a1b2c3d4#{6ac27878-a6fa-4155-ba85-f98f491d4f33}`;
const CARD = 'ptp-000A1B2C3D4E';
const RELPATH = 'DCIM/100X/IMG_0001.JPG';

interface Slot {
  store: string;
  content: string;
  modified?: string;
}

const camera = (slots: Slot[]): Record<string, unknown> => ({
  id: ID,
  vendor: 'Canon Inc.',
  model: 'Canon EOS R5',
  serial: '000A1B2C3D4E',
  name: 'Canon EOS R5',
  protocol: 'PTP: 1.00',
  files: slots.map((slot, i) => ({ handle: `h${i + 1}`, relpath: RELPATH, size: slot.content.length, modified: slot.modified ?? '2024-03-15T14:30:12', content: slot.content, store: slot.store })),
});

let dir: string;
let script: string;
let helper: WinHelper | undefined;
let children: HelperChild[];

const write = (slots: Slot[]): Promise<void> => writeFile(script, JSON.stringify({ devices: [camera(slots)] }));

async function startHelper(): Promise<WinHelper> {
  helper = await WinHelper.start({
    path: FAKE,
    spawn: () => {
      const child = spawn(process.execPath, [FAKE, `--wpd=${script}`], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }) as HelperChild;
      children.push(child);
      return child;
    },
    log: () => undefined,
    restart: 'once-a-minute',
  });
  return helper;
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-wpd-slots-'));
  script = path.join(dir, 'wpd.json');
  children = [];
});

afterEach(async () => {
  await helper?.stop().catch(() => undefined);
  helper = undefined;
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
  await rm(dir, { recursive: true, force: true });
});

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

describe('two card slots through the source', { timeout: 30_000 }, () => {
  it('lists both files with no twin among them, copies each to its own place with its own bytes, and a store token that changed in between is that file’s failure', async () => {
    await write([
      { store: 'SlotA', content: 'bytes of A.' },
      { store: 'SlotB', content: 'bytes of B.' },
    ]);
    const running = await startHelper();
    const source = new WpdSource({ helper: () => running, log: () => undefined });
    const [device] = await source.poll();
    const session = await source.open(device as DeviceInfo);
    const files = (await collect(session.list())) as CameraFile[];
    expect(files.map((f) => [f.relpath, f.folder, f.readError])).toEqual([
      [RELPATH, '/SlotA/DCIM/100X', undefined],
      [RELPATH, '/SlotB/DCIM/100X', undefined],
    ]);
    const work = path.join(dir, 'work');
    await mkdir(work);
    const results = await collect(session.materializeMany(files, work));
    expect(results.map((r) => ('path' in r ? path.relative(work, r.path).split(path.sep).join('/') : r.error))).toEqual(['SlotA/DCIM/100X/IMG_0001.JPG', 'SlotB/DCIM/100X/IMG_0001.JPG']);
    expect(await readFile(path.join(work, 'SlotA', 'DCIM', '100X', 'IMG_0001.JPG'), 'utf8')).toBe('bytes of A.');
    expect(await readFile(path.join(work, 'SlotB', 'DCIM', '100X', 'IMG_0001.JPG'), 'utf8')).toBe('bytes of B.');

    // A card swapped in between the listing and the copy: the helper resolves the store again, at the copy, and writes under the new token.
    await write([
      { store: 'SlotC', content: 'bytes of A.' },
      { store: 'SlotB', content: 'bytes of B.' },
    ]);
    const second = path.join(dir, 'work2');
    await mkdir(second);
    const again = await collect(session.materializeMany(files, second));
    expect(again[0]).toMatchObject({ file: files[0], error: expect.stringContaining('not in the work folder') });
    expect('path' in again[0]!).toBe(false);
    expect(again[1]).toMatchObject({ path: path.join(second, 'SlotB', 'DCIM', '100X', 'IMG_0001.JPG') });
  });
});

describe('two card slots through an import (what the scan and the destination do with two files of one relpath)', { timeout: 60_000 }, () => {
  let worker: TestWorker;
  let nas: string;

  async function start(slots: Slot[]): Promise<void> {
    await write(slots);
    const running = await startHelper();
    worker = await startWorker({ sources: [declared(new WpdSource({ helper: () => running }))] });
    nas = path.join(worker.configDir, 'nas');
    const doc = { version: 1, general: { auto_import: false, thumbnails: false }, exporters: [{ id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0, config: { root: nas } }], notifiers: [] };
    worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
    worker.settings.reload();
    await worker.waitFor((s) => s.devices.some((d) => d.id === CARD && d.state === 'waiting'), 15_000);
  }

  async function importCard(): Promise<JobRow> {
    const id = await worker.queue.enqueue(CARD, 'manual', {});
    await worker.queue.drain();
    return worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
  }

  /** Every file under the destination: its name, and its bytes. */
  async function landed(): Promise<Array<[string, string]>> {
    const entries = await readdir(nas, { recursive: true, withFileTypes: true });
    const files = entries.filter((e) => e.isFile());
    return (await Promise.all(files.map(async (e) => [e.name, await readFile(path.join(e.parentPath, e.name), 'utf8')] as [string, string]))).toSorted((a, b) => Number(a[0] > b[0]) - Number(a[0] < b[0]));
  }

  afterEach(async () => {
    await worker?.stop();
  });

  it('two slots, different bytes: both files reach the destination, under the layout’s own collision rule (the second takes _1), each with its own bytes; each row keeps the store-less relpath', async () => {
    await start([
      { store: 'SlotA', content: 'bytes of slot A' },
      { store: 'SlotB', content: 'other bytes of slot B' },
    ]);
    const job = await importCard();
    expect(job).toMatchObject({ status: 'success', files_done: 2 });
    expect(worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, job.id)).all().map((r) => [r.relpath, r.status])).toEqual([
      [RELPATH, 'imported'],
      [RELPATH, 'imported'],
    ]);
    expect(await landed()).toEqual([
      ['IMG_0001.JPG', 'bytes of slot A'],
      ['IMG_0001_1.JPG', 'other bytes of slot B'],
    ]);
  });

  it('two slots whose files have one size and one modified time but different bytes: the same outcome as different sizes, the bytes decide', async () => {
    await start([
      { store: 'SlotA', content: 'bytes of slot A' },
      { store: 'SlotB', content: 'bytes of slot B' },
    ]);
    const job = await importCard();
    expect(job).toMatchObject({ status: 'success', files_done: 2 });
    expect(await landed()).toEqual([
      ['IMG_0001.JPG', 'bytes of slot A'],
      ['IMG_0001_1.JPG', 'bytes of slot B'],
    ]);
  });

  it('a backup-mode pair (the same bytes on both cards): one file is imported, the other is skipped as a duplicate, as for a two-slot gphoto2 camera', async () => {
    await start([
      { store: 'SlotA', content: 'the same bytes' },
      { store: 'SlotB', content: 'the same bytes' },
    ]);
    const job = await importCard();
    expect(job).toMatchObject({ status: 'success', files_done: 1, files_skipped: 1 });
    expect(await landed()).toEqual([['IMG_0001.JPG', 'the same bytes']]);
  });
});
