import { rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { exportResults, jobFiles, jobs, volumes } from '@aim/core/db';
import type { JobFileRow, JobRow, VolumeRow } from '@aim/core/db';
import type { DeviceState, DeviceView, StateSnapshot } from '@aim/core/events';
import type { ExporterType } from '@aim/core/plugins';
import type { SettingsSnapshot } from '@aim/core/rules';
import { copyCard, fixtureCard } from '../../../test/helpers/cards.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { tree } from '../test/helpers/tree.ts';

/** Holds its job in `uploading` until the job is cancelled, so a test can act while it runs. */
const held: ExporterType = {
  pluginKind: 'exporter',
  typeId: 'held',
  displayName: 'Held',
  config: z.object({}),
  create: () => ({
    validate: async () => [],
    export: async function* (_files, ctx) {
      while (!ctx.cancelled()) await delay(20);
      yield* []; // cancelled: it reports no file, so each one ends `cancelled`
    },
  }),
};

const NEW_CARD = 'New card: set rules or import';

const deviceIn = (s: StateSnapshot, id: string): DeviceView | undefined => s.devices.find((d) => d.id === id);

describe('per-card rules end to end', { timeout: 30_000 }, () => {
  let worker: TestWorker;
  let nas: Record<string, unknown>;
  let backup: Record<string, unknown>;
  const rootOf = (instance: Record<string, unknown>): string => (instance.config as { root: string }).root;

  /**
   * A new card waits for its rules (`ask_on_new_card`), so each test plugs one, sets its rules
   * with PATCH and lets the auto-import they allow run.
   */
  function configure(exporters: Array<Record<string, unknown>>): void {
    worker.writeSettings({
      version: 1,
      general: { auto_import: true, ask_on_new_card: true, poll_interval_s: 1, thumbnails: false },
      exporters,
    });
  }

  const lastJobOf = (volumeId: string): JobRow | undefined =>
    worker.db.select().from(jobs).where(eq(jobs.volume_id, volumeId)).all().at(-1);
  const filesOf = (jobId: number): JobFileRow[] =>
    worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).orderBy(jobFiles.relpath).all();
  const volumeOf = (id: string): VolumeRow | undefined => worker.db.select().from(volumes).where(eq(volumes.id, id)).get();

  /** Plugs a copy of the fixture card `fixture` as `<fakeDir>/<name>` and waits for it to reach `state`. */
  async function plug(name: string, fixture: string, state: DeviceState): Promise<DeviceView> {
    await copyCard(fixtureCard(fixture), path.join(worker.fakeDir, name), { staged: true });
    const s = await worker.waitFor((st) => deviceIn(st, `fake-${name}`)?.state === state, 15_000);
    return deviceIn(s, `fake-${name}`)!;
  }

  async function unplug(name: string): Promise<void> {
    await rm(path.join(worker.fakeDir, name), { recursive: true, force: true });
    await worker.waitFor((s) => deviceIn(s, `fake-${name}`) === undefined, 15_000);
  }

  async function patchOk(volumeId: string, body: unknown): Promise<VolumeRow> {
    const res = await worker.send('PATCH', `/volumes/${volumeId}`, body);
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as VolumeRow;
  }

  beforeAll(async () => {
    worker = await startWorker();
    worker.plugins.register(held);
    nas = { id: 'nas', type: 'folder', name: 'NAS', order: 0, enabled: true, config: { root: path.join(worker.configDir, 'nas') } };
    backup = { id: 'backup', type: 'folder', name: 'Backup', order: 1, enabled: true, config: { root: path.join(worker.configDir, 'backup') } };
    configure([nas, backup]);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it('exports only to the instances the rules name and snapshots only those', async () => {
    expect(await plug('basic', 'basic', 'waiting')).toMatchObject({ message: NEW_CARD, hasRules: false });
    await patchOk('fake-basic', { rules: { exporters: ['nas'] } });

    const job = await worker.finishedJob('fake-basic');
    expect(job).toMatchObject({ status: 'success', files_done: 5 });
    const results = worker.db.select().from(exportResults).where(eq(exportResults.job_id, job.id)).all();
    expect(results).toHaveLength(5);
    expect(new Set(results.map((r) => r.exporter_id))).toEqual(new Set(['nas']));
    expect(JSON.parse(job.exporters!)).toEqual(['nas']);
    const snapshot = JSON.parse(job.settings_snapshot!) as SettingsSnapshot;
    expect(snapshot.exporters.map((e) => e.id)).toEqual(['nas']);
    expect(snapshot.rules).toEqual({ exporters: ['nas'] });
  });

  it('lays files out with the per-card folder template override, other instances as set globally', async () => {
    await plug('second-camera', 'second-camera', 'waiting');
    await patchOk('fake-second-camera', { rules: { exporter_overrides: { nas: { folder_template: 'Drone/{YYYY}' } } } });

    const job = await worker.finishedJob('fake-second-camera');
    expect(job).toMatchObject({ status: 'success', files_done: 3 });
    const drone = ['DJI_0001.JPG', 'DJI_0002.JPG', 'DJI_0003.JPG'];
    expect((await tree(rootOf(nas))).filter((f) => f.includes('DJI_'))).toEqual(drone.map((f) => `Drone/2026/${f}`));
    expect((await tree(rootOf(backup))).filter((f) => f.includes('DJI_'))).toEqual(drone.map((f) => `2026/2026-10-24/${f}`));
    const snapshot = JSON.parse(job.settings_snapshot!) as SettingsSnapshot;
    expect(snapshot.exporters.find((e) => e.id === 'nas')?.config).toMatchObject({ folder_template: 'Drone/{YYYY}' });
  });

  it('leaves a card whose rules turn auto-import off waiting when it is plugged in', async () => {
    await plug('noexif', 'noexif', 'waiting');
    await patchOk('fake-noexif', { rules: { auto_import: false } });
    expect(deviceIn(await worker.state(), 'fake-noexif')).toMatchObject({ state: 'waiting', message: 'Auto-import is off' });

    await unplug('noexif');
    expect(await plug('noexif', 'noexif', 'waiting')).toMatchObject({ message: 'Auto-import is off', hasRules: true });
    expect(lastJobOf('fake-noexif')).toBeUndefined();
  });

  it('shifts capture times by the card’s clock offset', async () => {
    await plug('pair-sidecar', 'pair-sidecar', 'waiting');
    await patchOk('fake-pair-sidecar', { rules: { clock_offset: '+1h' } });

    const job = await worker.finishedJob('fake-pair-sidecar');
    expect(job.status).toBe('success');
    // Both files carry DateTimeOriginal 2026:10:23 10:00:01 (test/fixtures/cards.ts).
    const taken = filesOf(job.id).filter((f) => f.status !== 'ignored').map((f) => [f.relpath, f.taken_at]);
    expect(taken).toEqual([
      ['DCIM/100MSDCF/DSC.ARW', '2026-10-23T11:00:01'],
      ['DCIM/100MSDCF/DSC.JPG', '2026-10-23T11:00:01'],
    ]);
  });

  it('imports only the extensions the rules list', async () => {
    await plug('clips', 'basic', 'waiting');
    await patchOk('fake-clips', { rules: { extensions: 'mp4' } });

    const job = await worker.finishedJob('fake-clips');
    expect(job).toMatchObject({ status: 'success', files_total: 1 });
    const files = filesOf(job.id);
    expect(files.filter((f) => f.status !== 'ignored').map((f) => [f.relpath, f.status])).toEqual([
      ['DCIM/100MSDCF/MOV00004.MP4', 'imported'],
    ]);
    expect(files.find((f) => f.relpath === 'DCIM/100MSDCF/DSC00001.JPG')).toMatchObject({ status: 'ignored' });
  });

  it('imports a card without DCIM once its rules turn require_dcim off', async () => {
    await plug('nodcim', 'nodcim', 'not_camera');
    await patchOk('fake-nodcim', { rules: { require_dcim: false } });
    await unplug('nodcim');
    await copyCard(fixtureCard('nodcim'), path.join(worker.fakeDir, 'nodcim'), { staged: true });

    const job = await worker.finishedJob('fake-nodcim');
    expect(job).toMatchObject({ status: 'success', files_done: 1 });
    expect(filesOf(job.id).map((f) => [f.relpath, f.status])).toEqual([['REC001.MP4', 'imported']]);
  });

  it('answers 409 to forgetting a card’s history while its import runs (Review Focus 5)', async () => {
    configure([nas, backup, { id: 'hold', type: 'held', name: 'Hold', order: 2, enabled: true, config: {} }]);
    try {
      await plug('dupes', 'dupes', 'waiting');
      await patchOk('fake-dupes', { rules: { exporters: ['hold'] } });
      const id = lastJobOf('fake-dupes')!.id;
      await worker.waitFor((s) => s.jobs.some((j) => j.id === id && j.phase === 'uploading'));

      const busy = await worker.send('DELETE', '/volumes/fake-dupes/history');
      expect(busy.status).toBe(409);
      expect(await busy.json()).toEqual({ error: 'Import in progress' });

      expect((await worker.post(`/jobs/${id}/cancel`)).ok).toBe(true);
      expect((await worker.finishedJob('fake-dupes')).status).toBe('cancelled');
      expect((await worker.send('DELETE', '/volumes/fake-dupes/history')).status).toBe(200);
    } finally {
      configure([nas, backup]);
    }
  });

  it('keeps rules that name a deleted instance, and the device view still has rules', async () => {
    await plug('stale', 'noexif', 'waiting');
    const rules = { exporters: ['backup'], auto_import: false };
    await patchOk('fake-stale', { rules });
    configure([nas]);
    try {
      const s = await worker.waitFor((st) => deviceIn(st, 'fake-stale')?.message === 'No exporters enabled');
      expect(deviceIn(s, 'fake-stale')).toMatchObject({ state: 'waiting', hasRules: true });
      expect(volumeOf('fake-stale')?.rules).toBe(JSON.stringify(rules));
    } finally {
      configure([nas, backup]);
    }
  });

  it('answers 400 to rules it cannot honour and keeps the stored ones', async () => {
    await plug('strict', 'noexif', 'waiting');
    await patchOk('fake-strict', { rules: { auto_import: false } });

    expect((await worker.send('PATCH', '/volumes/fake-strict', { rules: { bogus: 1 } })).status).toBe(400);
    // R124: a card may override only the key its exporter's type offers (folder: folder_template).
    const root = await worker.send('PATCH', '/volumes/fake-strict', { rules: { exporter_overrides: { nas: { root: '/elsewhere' } } } });
    expect(root.status).toBe(400);
    expect(await root.json()).toEqual({ errors: [{ path: 'rules', message: 'Override "root" is not allowed for exporter "nas"' }] });
    expect(volumeOf('fake-strict')?.rules).toBe(JSON.stringify({ auto_import: false }));
  });

  it('answers 400 to an override value its exporter type’s config schema refuses (R136)', async () => {
    await plug('values', 'noexif', 'waiting');
    await patchOk('fake-values', { rules: { auto_import: false } });

    const typed = await worker.send('PATCH', '/volumes/fake-values', { rules: { exporter_overrides: { nas: { folder_template: 42 } } } });
    expect(typed.status).toBe(400);
    expect(await typed.json()).toEqual({
      errors: [{ path: 'rules.exporter_overrides.nas.folder_template', message: expect.any(String) }],
    });
    // A template's syntax is the schema's too, as in Settings.
    const syntax = await worker.send('PATCH', '/volumes/fake-values', {
      rules: { exporter_overrides: { nas: { folder_template: 'Drone/{YYYY' } } },
    });
    expect(syntax.status).toBe(400);
    expect(await syntax.json()).toEqual({
      errors: [{ path: 'rules.exporter_overrides.nas.folder_template', message: 'Unbalanced or malformed token near "{YYYY"' }],
    });
    expect(volumeOf('fake-values')?.rules).toBe(JSON.stringify({ auto_import: false }));

    // `lost` has a type no plugin provides, so nothing can check an override for it; `backup`'s
    // stored root is invalid, which is the instance's problem (Settings), not the card's.
    const lost = { id: 'lost', type: 'lost-drop-in', name: 'Lost', order: 2, enabled: false, config: {} };
    configure([nas, { ...backup, config: { root: 42 } }, lost]);
    try {
      const unknown = await worker.send('PATCH', '/volumes/fake-values', { rules: { exporter_overrides: { lost: {} } } });
      expect(unknown.status).toBe(400);
      expect(await unknown.json()).toEqual({
        errors: [{ path: 'rules.exporter_overrides.lost', message: 'Unknown exporter type "lost-drop-in"' }],
      });
      const rules = { auto_import: false, exporter_overrides: { backup: { folder_template: '{YYYY}' } } };
      expect(JSON.parse((await patchOk('fake-values', { rules })).rules!)).toEqual(rules);
    } finally {
      configure([nas, backup]);
    }
  });

  it('lets a card override the Media server’s folder template and checks it as the Folder’s (D20)', async () => {
    await plug('media-card', 'noexif', 'waiting');
    await patchOk('fake-media-card', { rules: { auto_import: false } });
    const media = {
      id: 'lib',
      type: 'media_server',
      name: 'Library',
      order: 2,
      enabled: true,
      config: { server: 'jellyfin', url: 'http://jellyfin.test:8096', api_key: 'k', root: path.join(worker.configDir, 'lib') },
    };
    configure([nas, backup, media]);
    try {
      const bad = await worker.send('PATCH', '/volumes/fake-media-card', {
        rules: { exporter_overrides: { lib: { folder_template: 'Drone/{YYYY' } } },
      });
      expect(bad.status).toBe(400);
      expect(await bad.json()).toEqual({
        errors: [{ path: 'rules.exporter_overrides.lib.folder_template', message: 'Unbalanced or malformed token near "{YYYY"' }],
      });
      // Only the layout key is a card's: the server, address and key are the instance's.
      const url = await worker.send('PATCH', '/volumes/fake-media-card', { rules: { exporter_overrides: { lib: { url: 'http://other.test' } } } });
      expect(url.status).toBe(400);
      expect(await url.json()).toEqual({ errors: [{ path: 'rules', message: 'Override "url" is not allowed for exporter "lib"' }] });
      const rules = { auto_import: false, exporter_overrides: { lib: { folder_template: 'Drone/{YYYY}' } } };
      expect(JSON.parse((await patchOk('fake-media-card', { rules })).rules!)).toEqual(rules);
    } finally {
      configure([nas, backup]);
    }
  });

  it('leaves stored rules it cannot read untouched on a patch that does not set rules', async () => {
    await plug('unreadable', 'noexif', 'waiting');
    // Only a hand edit or an older worker could store this: PATCH validates the rules it writes.
    worker.db.update(volumes).set({ rules: '{nope' }).where(eq(volumes.id, 'fake-unreadable')).run();

    const row = await patchOk('fake-unreadable', { nickname: 'Old card', ignored: false });
    expect(row).toMatchObject({ nickname: 'Old card', rules: '{nope' });
    expect(volumeOf('fake-unreadable')?.rules).toBe('{nope');
  });
});
