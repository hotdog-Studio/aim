import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { LAYOUT_PRESETS } from '@aim/core/layout';
import { importedFiles, jobFiles, jobLog, jobs, volumes } from '@aim/core/db';
import type { DeviceState, StateSnapshot } from '@aim/core/events';
import type { ExporterType, Source } from '@aim/core/plugins';
import type { SettingsSnapshot } from '@aim/core/rules';
import { copyCard, fixtureCard } from '../../../test/helpers/cards.ts';
import { writeTinyJpeg } from '../../../test/helpers/media.ts';
import { startWorker } from '../test/harness.ts';
import { declared } from '../test/helpers/entries.ts';
import type { TestWorker } from '../test/harness.ts';
import { requestRetry } from './retry.ts';
import { DirSession } from './sources/dir-session.ts';

/**
 * D54 (makes D42 true): a MANUAL Import of a card the Dashboard shows as "No camera folders" scans that one job with "Only camera
 * folders" off. An automatic import, a camera card and a Retry of an ordinary job keep the rule; a Retry of such an import reads the
 * card as its original did.
 */

const RULE_OFF_LINE = 'Camera-folders rule off for this manual import';

/** Fails the picture named in `failing.relpath` while it is set, and takes every other file. */
const failing = { relpath: undefined as string | undefined };
const flaky: ExporterType = {
  pluginKind: 'exporter',
  typeId: 'flaky-d54',
  displayName: 'flaky-d54',
  config: z.object({}),
  create: () => ({
    validate: async () => [],
    export: async function* (files) {
      for (const f of files) {
        if (f.relpath === failing.relpath) yield { file: f, status: 'failed' as const, error: 'refused' };
        else yield { file: f, status: 'done' as const, location: `flaky/${f.relpath}` };
      }
    },
  }),
};

describe('D54: a manual Import of a "No camera folders" card', () => {
  let worker: TestWorker;

  const stateOf = (s: StateSnapshot, id: string) => s.devices.find((d) => d.id === id);
  const logOf = (jobId: number): string[] =>
    worker.db.select({ line: jobLog.line }).from(jobLog).where(eq(jobLog.job_id, jobId)).all().map((r) => r.line ?? '');
  const filesOf = (jobId: number): Record<string, string> =>
    Object.fromEntries(
      worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all().map((r) => [r.relpath!, [r.status, r.reason].filter(Boolean).join('/')]),
    );
  const snapshotOf = (jobId: number): SettingsSnapshot =>
    JSON.parse(worker.db.select().from(jobs).where(eq(jobs.id, jobId)).get()!.settings_snapshot!) as SettingsSnapshot;
  const jobsOf = (volumeId: string) => worker.db.select().from(jobs).where(eq(jobs.volume_id, volumeId)).all();

  async function plug(name: string, fixture: string, state: DeviceState): Promise<void> {
    await copyCard(fixtureCard(fixture), path.join(worker.fakeDir, name), { staged: true });
    await worker.waitFor((s) => stateOf(s, `fake-${name}`)?.state === state, 15_000);
  }

  async function importByHand(volumeId: string): Promise<number> {
    const res = await worker.post(`/devices/${volumeId}/import`, {});
    expect(res.status, await res.clone().text()).toBe(202);
    return ((await res.json()) as { job_id: number }).job_id;
  }

  beforeAll(async () => {
    worker = await startWorker();
    worker.plugins.register(flaky);
    worker.writeSettings({
      version: 1,
      general: { auto_import: true, ask_on_new_card: true, poll_interval_s: 1, thumbnails: false },
      exporters: [
        { id: 'nas', type: 'folder', name: 'NAS', order: 0, enabled: true, config: { root: path.join(worker.configDir, 'nas') } },
        { id: 'flaky', type: 'flaky-d54', name: 'Flaky', order: 1, enabled: true, config: {} },
      ],
    });
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it('imports the files on the card, and says so in the job log and the settings snapshot', { timeout: 45_000 }, async () => {
    await plug('recorder', 'nodcim', 'not_camera');
    const id = await importByHand('fake-recorder');
    const job = await worker.finishedJob('fake-recorder');
    expect(job).toMatchObject({ id, status: 'success', trigger: 'manual', files_total: 1, files_done: 1 });
    expect(filesOf(id)).toEqual({ 'REC001.MP4': 'imported' });
    expect(logOf(id)).toContain(RULE_OFF_LINE);
    expect(snapshotOf(id).general.require_dcim).toBe(false);
    // One job only: the card's own rules are not changed.
    expect(worker.db.select().from(volumes).where(eq(volumes.id, 'fake-recorder')).get()?.rules).toBeNull();
  });

  it('keeps the rule for an automatic import: the card is left alone and an auto job finds nothing', { timeout: 45_000 }, async () => {
    await plug('recorder-auto', 'nodcim', 'not_camera');
    expect(jobsOf('fake-recorder-auto')).toEqual([]);
    const id = await worker.queue.enqueue('fake-recorder-auto', 'auto', {});
    await worker.queue.drain();
    // The rule is kept, so the scan finds no file on the card, which is a check that found nothing: it leaves no job.
    expect(worker.db.select().from(jobs).where(eq(jobs.id, id)).get()).toBeUndefined();
    expect(logOf(id)).toEqual([]);
    expect(worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, 'fake-recorder-auto')).all()).toEqual([]);
    expect(stateOf(await worker.state(), 'fake-recorder-auto')).toMatchObject({ state: 'done', newFiles: 0 });
  });

  it('leaves a camera card as it was: a manual Import keeps the rule and says nothing about it', { timeout: 45_000 }, async () => {
    await plug('camera', 'basic', 'waiting');
    const id = await importByHand('fake-camera');
    const job = await worker.finishedJob('fake-camera');
    expect(job).toMatchObject({ id, status: 'success', trigger: 'manual', files_done: 5 });
    expect(logOf(id)).not.toContain(RULE_OFF_LINE);
    expect(snapshotOf(id).general.require_dcim).toBe(true);
  });

  it('imports a file added to the card by a second manual Import, once the row reads Safe to remove (the rule is decided at job time)', { timeout: 75_000 }, async () => {
    await plug('recorder-twice', 'nodcim', 'not_camera');
    const first = await importByHand('fake-recorder-twice');
    await worker.finishedJob('fake-recorder-twice');
    await worker.waitFor((s) => stateOf(s, 'fake-recorder-twice')?.state === 'done', 15_000);
    await writeTinyJpeg(path.join(worker.fakeDir, 'recorder-twice', 'PHOTO3.JPG'), { DateTimeOriginal: '2025:11:09 10:00:03' });
    const second = await importByHand('fake-recorder-twice');
    const job = await worker.finishedJob('fake-recorder-twice', 2);
    expect(job).toMatchObject({ id: second, status: 'success', trigger: 'manual', files_total: 1, files_done: 1 });
    expect(second).not.toBe(first);
    expect(filesOf(second)).toEqual({ 'PHOTO3.JPG': 'imported', 'REC001.MP4': 'skipped/already_imported' });
    expect(logOf(second)).toContain(RULE_OFF_LINE);
    expect(snapshotOf(second).general.require_dcim).toBe(false);
  });

  it('retries such an import as the original read the card', { timeout: 60_000 }, async () => {
    await plug('stick', 'nodcim', 'not_camera');
    await writeTinyJpeg(path.join(worker.fakeDir, 'stick', 'PHOTO2.JPG'), { DateTimeOriginal: '2025:11:09 10:00:02' });
    await writeFile(path.join(worker.fakeDir, 'stick', 'NOTES.TXT'), 'a note');
    failing.relpath = 'PHOTO2.JPG';
    const first = await importByHand('fake-stick');
    const original = await worker.finishedJob('fake-stick');
    failing.relpath = undefined;
    expect(original).toMatchObject({ id: first, status: 'partial' });
    expect(filesOf(first)).toMatchObject({ 'PHOTO2.JPG': 'partial', 'REC001.MP4': 'imported' });

    const retryId = await requestRetry({ db: worker.db, devices: worker.devices, queue: worker.queue }, first);
    await worker.queue.drain();
    expect(worker.db.select().from(jobs).where(eq(jobs.id, retryId)).get()).toMatchObject({ status: 'success', retry_of: first });
    expect(filesOf(retryId)).toEqual({ 'PHOTO2.JPG': 'imported' });
    expect(snapshotOf(retryId).general.require_dcim).toBe(false);
    expect(logOf(retryId).some((l) => l.includes(`as it was for job #${first}`))).toBe(true);
  });
});

/**
 * D54: a Retry reads the card as its original job did. With a Card mirror, the original of a rule-off import classifies the note at the
 * card's root as a support file and copies it; the retry that copies the note again must find it a support file too, which it does
 * only with the original's rule: read with the rule on, nothing on a card without camera folders is a support file.
 */
describe('a Retry of a manual Import of a "No camera folders" card, with a Card mirror', () => {
  let worker: TestWorker;
  let nas: string;
  const text = (p: string) => readFile(p, 'utf8');

  beforeAll(async () => {
    worker = await startWorker();
    nas = path.join(worker.configDir, 'nas');
    worker.writeSettings({
      version: 1,
      general: { auto_import: true, ask_on_new_card: true, poll_interval_s: 1, thumbnails: false },
      exporters: [
        {
          id: 'mirror',
          type: 'folder',
          name: 'Mirror',
          order: 0,
          enabled: true,
          config: { root: nas, preset: 'card_mirror', folder_template: LAYOUT_PRESETS.card_mirror.folderTemplate, copy_all_files: true, verify: 'reread' },
        },
      ],
    });
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it('copies the note the original could not copy, as a support file', { timeout: 60_000 }, async () => {
    await copyCard(fixtureCard('nodcim'), path.join(worker.fakeDir, 'mirrored'), { staged: true });
    await worker.waitFor((s) => s.devices.some((d) => d.id === 'fake-mirrored' && d.state === 'not_camera'), 15_000);
    await writeFile(path.join(worker.fakeDir, 'mirrored', 'NOTES.TXT'), 'a note');
    // The note's copy is corrupted on its way out, so the re-read verification fails it.
    const create = fs.createWriteStream;
    const spy = vi.spyOn(fs, 'createWriteStream').mockImplementation((file, options) => {
      const stream = create(file, options);
      if (!String(file).includes('NOTES')) return stream;
      const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
      stream.write = ((chunk: unknown, ...rest: unknown[]) => write(Buffer.isBuffer(chunk) ? Buffer.alloc(chunk.length, 0xff) : chunk, ...rest)) as typeof stream.write;
      return stream;
    });
    let firstId: number;
    try {
      const res = await worker.post('/devices/fake-mirrored/import', {});
      firstId = ((await res.json()) as { job_id: number }).job_id;
      await worker.finishedJob('fake-mirrored');
    } finally {
      spy.mockRestore();
    }
    const rows = (id: number) =>
      Object.fromEntries(worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, id)).all().map((r) => [r.relpath!, [r.status, r.reason].filter(Boolean).join('/')]));
    expect(rows(firstId)['NOTES.TXT']).toBe('failed/support');

    const retryId = await requestRetry({ db: worker.db, devices: worker.devices, queue: worker.queue }, firstId);
    await worker.queue.drain();
    expect(worker.db.select().from(jobs).where(eq(jobs.id, retryId)).get()).toMatchObject({ status: 'success' });
    expect(rows(retryId)).toEqual({ 'NOTES.TXT': 'ignored/support' });
    const copied = await readdir(nas, { recursive: true });
    expect(await text(path.join(nas, copied.find((p) => p.endsWith('NOTES.TXT'))!))).toBe('a note');
  });
});

/**
 * The job-time check asks the session for camera folders only where its answer means something: a root that cannot be read is no
 * answer (the rule stays), and a camera, which always answers yes and is held to its store's roots by another check, is not listed twice.
 */
describe('the job-time check of a manual Import', () => {
  let scratch: string;
  let worker: TestWorker;
  let asked = 0;

  beforeAll(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), 'aim-manual-rule-'));
    await mkdir(path.join(scratch, 'readable'), { recursive: true });
    await writeTinyJpeg(path.join(scratch, 'readable', 'IMG_0001.JPG'), { DateTimeOriginal: '2025:11:09 10:00:00' });
    await mkdir(path.join(scratch, 'camera', 'DCIM', '100CAM'), { recursive: true });
    await writeTinyJpeg(path.join(scratch, 'camera', 'DCIM', '100CAM', 'IMG_0001.JPG'), { DateTimeOriginal: '2025:11:09 10:00:01' });
    // `missing` is a card whose root cannot be read.
    const roots: Record<string, string> = { readable: 'block', missing: 'block', camera: 'ptp' };
    const open = (kind: string): Source => ({
      kind,
      poll: async () =>
        Object.entries(roots)
          .filter(([, k]) => k === kind)
          .map(([id]) => ({ id, sourceKind: kind, sourceInstance: kind, label: id })),
      open: async (dev) => {
        const session = new DirSession(dev.id, path.join(scratch, dev.id), async () => {});
        if (kind !== 'ptp') return session;
        // A camera's session answers yes whatever it lists; each question is one more listing of the camera.
        return Object.assign(session, {
          hasCameraFolders: async () => {
            asked += 1;
            return true;
          },
        });
      },
    });
    worker = await startWorker({ sources: [declared(open('block')), declared(open('ptp'))], env: { AIM_AUTO_IMPORT: '0' } });
    worker.writeSettings({
      version: 1,
      general: { auto_import: false, poll_interval_s: 1, thumbnails: false },
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', order: 0, enabled: true, config: { root: path.join(worker.configDir, 'nas') } }],
      notifiers: [],
    });
    // Each card has been through the gate (its open and its camera-folders check), not only listed: `detected` is the state
    // before that check, and under load a card is listed a while before it leaves it.
    await worker.waitFor((s) => ['readable', 'missing', 'camera'].every((id) => s.devices.some((d) => d.id === id && d.state !== 'detected')), 15_000);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await rm(scratch, { recursive: true, force: true });
  }, 20_000);

  const logOf = (jobId: number): string[] =>
    worker.db.select({ line: jobLog.line }).from(jobLog).where(eq(jobLog.job_id, jobId)).all().map((r) => r.line ?? '');
  const snapshotOf = (jobId: number): SettingsSnapshot =>
    JSON.parse(worker.db.select().from(jobs).where(eq(jobs.id, jobId)).get()!.settings_snapshot!) as SettingsSnapshot;

  it('keeps the rule when the root cannot be read, and lifts it for a readable card with no camera folders', { timeout: 45_000 }, async () => {
    expect((await worker.state()).devices.find((d) => d.id === 'missing')?.state).toBe('not_camera');
    const missing = await worker.queue.enqueue('missing', 'manual', {});
    await worker.queue.drain();
    expect(logOf(missing)).not.toContain(RULE_OFF_LINE);
    expect(snapshotOf(missing).general.require_dcim).toBe(true);

    const readable = await worker.queue.enqueue('readable', 'manual', {});
    await worker.queue.drain();
    expect(logOf(readable)).toContain(RULE_OFF_LINE);
    expect(snapshotOf(readable).general.require_dcim).toBe(false);
  });

  it('does not list a camera a second time: its manual Import asks nothing more than the gate did', { timeout: 45_000 }, async () => {
    const before = asked;
    expect(before).toBeGreaterThan(0);
    const id = await worker.queue.enqueue('camera', 'manual', {});
    await worker.queue.drain();
    expect(worker.db.select().from(jobs).where(eq(jobs.id, id)).get()).toMatchObject({ status: 'success', files_done: 1 });
    expect(asked).toBe(before);
    expect(logOf(id)).not.toContain(RULE_OFF_LINE);
  });
});
