import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { jobs } from '@aim/core/db';
import type { ExporterType } from '@aim/core/plugins';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';

/**
 * SC-05 (Task 170): "Changes apply to the next job, not to a running one". A job is running; the user saves Settings (another
 * layout, an exporter disabled); the running job finishes as it started (its resolved exporters, its layout, its snapshot), and the
 * next job uses the new settings. The documented exceptions have tests of their own (the after-import rule, `devices.test.ts`; a
 * Retry reads the settings in force, `06-retry.cy.ts`).
 */

const NEW_LAYOUT = '{YYYY}/{MM}';

/** Every file under `root` as sorted POSIX paths relative to it; [] when it is not there. */
async function tree(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort((a, b) => a.localeCompare(b));
}

/** What the `recorder` exporter saw: the files it was given by volume, and the one gate that holds its first volume's job. */
const seen = new Map<string, string[]>();
let gate: { reached: () => void; open: Promise<void> } | undefined;

/**
 * An exporter that reports each file done and, for the first job, stops after its first result until `gate.open` resolves: the
 * moment a user saves Settings while a job is running. It is the first exporter of the job (order 0), so the Folder instance after it
 * has not started when the settings change.
 */
const recorder: ExporterType = {
  pluginKind: 'exporter',
  typeId: 'recorder-sc05',
  displayName: 'Recorder',
  config: z.object({}),
  takes: ['photo', 'video', 'audio'],
  create: () => ({
    validate: async () => [],
    export: async function* (files, ctx) {
      const got: string[] = [];
      seen.set(ctx.volume.id, got);
      for (const file of files) {
        got.push(file.relpath);
        yield { file, status: 'done' as const, location: `record://${file.relpath}` };
        if (got.length === 1 && gate !== undefined) {
          gate.reached();
          await gate.open; // NOSONAR S9382: the job waits at the gate after its first file, by design
        }
      }
    },
  }),
};

describe('a Settings change applies to the next job, not to a running one (SC-05)', () => {
  let worker: TestWorker;
  let nas: string;

  const exporters = (layout: Record<string, unknown>, recorderOn: boolean) => [
    { id: 'rec', type: 'recorder-sc05', name: 'Recorder', order: 0, enabled: recorderOn, config: {} },
    { id: 'nas', type: 'folder', name: 'NAS', order: 1, enabled: true, config: { root: nas, ...layout } },
  ];

  beforeAll(async () => {
    worker = await startWorker({ fixtureCards: ['big', 'second-camera'] });
    nas = path.join(worker.configDir, 'nas');
    worker.plugins.register(recorder);
    worker.writeSettings({ version: 1, general: { auto_import: false }, exporters: exporters({}, true) });
    await worker.waitFor((s) => ['fake-big', 'fake-second-camera'].every((id) => s.devices.some((d) => d.id === id && d.state === 'waiting')), 15_000);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it('SC-05: the running job lands every file under the layout it started with and runs its exporters to the end; the next job follows the new settings', { timeout: 60_000 }, async () => {
    const reached = Promise.withResolvers<void>();
    const open = Promise.withResolvers<void>();
    gate = { reached: reached.resolve, open: open.promise };

    const id = await worker.queue.enqueue('fake-big', 'manual', {});
    const running = worker.queue.drain();
    await reached.promise;
    const before = worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
    expect(before.status).toBe('running');

    // The user saves Settings: another layout, and the recorder switched off.
    worker.writeSettings({ version: 1, general: { auto_import: false }, exporters: exporters({ folder_template: NEW_LAYOUT }, false) });
    gate = undefined;
    open.resolve();
    await running;

    const job = worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
    expect(job).toMatchObject({ status: 'success', files_total: 20, files_done: 20 });
    // The snapshot is the one the job started with.
    expect(job.settings_snapshot).toBe(before.settings_snapshot);
    expect(job.exporters).toBe(before.exporters);
    expect(JSON.parse(job.exporters!)).toEqual(['rec', 'nas']);
    // The recorder, disabled meanwhile, ran for all twenty; the Folder exporter, not started when the settings changed, used the old layout.
    const landed = await tree(nas);
    expect(landed).toHaveLength(20);
    // ...and for the very files that landed under the old layout.
    expect(seen.get('fake-big')!.map((f) => path.posix.basename(f)).sort((a, b) => a.localeCompare(b))).toEqual(landed.map((f) => path.posix.basename(f)));
    expect(landed.every((f) => f.startsWith('2026/2026-10-23/BIG_'))).toBe(true);

    // The next job reads the settings of the moment.
    const next = await worker.queue.enqueue('fake-second-camera', 'manual', {});
    await worker.queue.drain();
    expect(worker.db.select().from(jobs).where(eq(jobs.id, next)).get()).toMatchObject({ status: 'success', files_done: 3 });
    expect(seen.has('fake-second-camera')).toBe(false);
    expect(JSON.parse(worker.db.select().from(jobs).where(eq(jobs.id, next)).get()!.exporters!)).toEqual(['nas']);
    expect((await tree(nas)).filter((f) => f.startsWith('2026/10/'))).toHaveLength(3);
  });
});
