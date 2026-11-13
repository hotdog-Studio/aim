// A drop folder's move/delete step takes a file only when its own bytes landed at every enabled destination of the card that keeps
// bytes and takes its kind (D1, R744). Each case runs the real pipeline: a drop folder, a job, the exporters and the step.
import { existsSync } from 'node:fs';
import { appendFile, copyFile, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { importedFiles, jobFiles, jobLog, sidecarCopies } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import { dropVolumeId } from '@aim/core/drop';
import type { ExporterType, MediaFile, TransformerType } from '@aim/core/plugins';
import { fixtureCard, stageCard } from '../../../../test/helpers/cards.ts';
import { startWorker } from '../../test/harness.ts';
import type { TestWorker } from '../../test/harness.ts';
import { tree } from '../../test/helpers/tree.ts';
import { endExiftool } from '../dates.ts';
import { claimedCount } from '../exporters/claims.ts';

const SETTLE_MS = 5000;
const RESCAN_MS = 30_000;
const GENERAL = { auto_import: true, poll_interval_s: 1, drop_settle_s: SETTLE_MS / 1000, drop_rescan_s: RESCAN_MS / 1000 };
const OTHER_VIDEO = path.join(fixtureCard('basic'), 'DCIM', '100MSDCF', 'MOV00004.MP4');
const NEWCOMER_AT = new Date('2026-10-23T12:00:00.000Z');

/** A destination that reports every file `done` and keeps nothing (the Manifest, the Webhook and the Script are such): it never counts. */
const recorder: ExporterType = {
  pluginKind: 'exporter',
  typeId: 'recorder',
  displayName: 'Recorder',
  config: z.object({}),
  takes: ['photo', 'video', 'audio'],
  create: () => ({
    validate: async () => [],
    export: async function* (files) {
      for (const file of files) yield { file, status: 'done' as const, location: `record://${file.relpath}` };
    },
  }),
};

/** Replaces each clip by a copy of it under the variant `copy` (a DNG or HEIC conversion would): with `keep_original` off only the copy is exported. */
const replacer: TransformerType = {
  pluginKind: 'transformer',
  typeId: 'replacer',
  displayName: 'Replacer',
  config: z.object({}),
  create: () => ({
    transform: async function* (files, ctx) {
      await mkdir(ctx.workDir, { recursive: true });
      for (const f of files) {
        const { name, ext } = path.parse(f.path);
        const copy = path.join(ctx.workDir, `${name}.copy${ext}`);
        await copyFile(f.path, copy);
        yield { path: copy, relpath: f.relpath, variant: 'copy' } as MediaFile;
      }
    },
  }),
};

/** Joins the files of a group into one `merged` file on the first file's row, as a timelapse or an HDR merge would; with `keep_original` off the originals are not exported. */
const joiner: TransformerType = {
  pluginKind: 'transformer',
  typeId: 'joiner',
  displayName: 'Joiner',
  config: z.object({}),
  groups: { by: 'folder', min_files: 2, same_camera: false },
  create: () => ({
    transform: async function* (files, ctx) {
      yield* files;
      await mkdir(ctx.workDir, { recursive: true });
      const out = path.join(ctx.workDir, 'joined.mp4');
      await writeFile(out, Buffer.concat(await Promise.all(files.map((x) => readFile(x.path)))));
      yield { path: out, relpath: files[0]!.relpath, variant: 'merged' } as MediaFile;
    },
  }),
};

/** A destination that keeps the clip's bytes (a vault) but places no card sidecar: it declares no `placesSidecar`, as Immich and restic do not. */
const archive: ExporterType = {
  pluginKind: 'exporter',
  typeId: 'archive',
  displayName: 'Archive',
  config: z.object({}),
  keepsBytes: true,
  takes: ['photo', 'video', 'audio'],
  create: () => ({
    validate: async () => [],
    export: async function* (files) {
      for (const file of files) yield { file, status: 'done' as const, location: `archive://${file.relpath}` };
    },
  }),
};

/** What the `reporter` exporter saw of `sidecar_copies` while it ran: after its first result was consumed, and when its job hook ran. */
const seen: { midJob: number[]; atEnd: number[]; count: () => number } = { midJob: [], atEnd: [], count: () => 0 };

/** Keeps the clip and says it placed its sidecar; it looks at the records after its result went out and again at its job hook (R787). */
const reporter: ExporterType = {
  pluginKind: 'exporter',
  typeId: 'reporter',
  displayName: 'Reporter',
  config: z.object({}),
  keepsBytes: true,
  placesSidecar: () => true,
  takes: ['photo', 'video', 'audio'],
  create: () => ({
    validate: async () => [],
    export: async function* (files) {
      for (const file of files) {
        yield { file, status: 'done' as const, location: `reporter://${file.relpath}`, sidecars: file.sidecars ?? [] };
        seen.midJob.push(seen.count());
      }
    },
    afterJob: async () => {
      seen.atEnd.push(seen.count());
    },
  }),
};

/**
 * The order of two jobs that run side by side (R791), injected: the job of the volume `held` stops at the gate (its second destination,
 * after its Folder export has reported done) until the other job reaches the gate, i.e. until the other job's Folder export has ended.
 */
let pairing: { held: string; reached: () => void; release: Promise<void>; let: () => void } | undefined;

/** Keeps nothing (it never counts for the step) and holds one job of a pair at its turn, as `pairing` says. */
const gate: ExporterType = {
  pluginKind: 'exporter',
  typeId: 'gate',
  displayName: 'Gate',
  config: z.object({}),
  takes: ['photo', 'video', 'audio'],
  create: () => ({
    validate: async () => [],
    export: async function* (files, ctx) {
      if (pairing !== undefined && ctx.volume.id === pairing.held) {
        pairing.reached();
        await pairing.release;
      } else {
        pairing?.let();
      }
      for (const file of files) yield { file, status: 'done' as const, location: `gate://${file.relpath}` };
    },
  }),
};

/** A destination that keeps bytes and refuses every file while `down` is set. */
let down = false;
const flaky: ExporterType = {
  pluginKind: 'exporter',
  typeId: 'flaky',
  displayName: 'Flaky',
  config: z.object({}),
  keepsBytes: true,
  takes: ['photo', 'video', 'audio'],
  create: () => ({
    validate: async () => [],
    export: async function* (files) {
      for (const file of files) yield down ? { file, status: 'failed' as const, error: 'refused' } : { file, status: 'done' as const, location: `flaky://${file.relpath}` };
    },
  }),
};

/** Keeps the original and adds a derived copy beside it under the variant `proxy` (a video proxy with "Keep original" on). */
const proxy: TransformerType = {
  pluginKind: 'transformer',
  typeId: 'proxy',
  displayName: 'Proxy',
  config: z.object({}),
  create: () => ({
    transform: async function* (files, ctx) {
      yield* files;
      await mkdir(ctx.workDir, { recursive: true });
      for (const f of files) {
        const { name, ext } = path.parse(f.path);
        const copy = path.join(ctx.workDir, `${name}.proxy${ext}`);
        await copyFile(f.path, copy);
        yield { path: copy, relpath: `${path.parse(f.relpath).name}_proxy${ext}`, variant: 'proxy' } as MediaFile;
      }
    },
  }),
};

/** Like the joiner, with the merged file under a name of its own (`<first>_merged`) so it does not meet the original's; the originals are kept when `keep_original` is on. */
const merger: TransformerType = {
  pluginKind: 'transformer',
  typeId: 'merger',
  displayName: 'Merger',
  config: z.object({}),
  groups: { by: 'folder', min_files: 2, same_camera: false },
  create: () => ({
    transform: async function* (files, ctx) {
      yield* files;
      await mkdir(ctx.workDir, { recursive: true });
      const out = path.join(ctx.workDir, 'merged.mp4');
      await writeFile(out, Buffer.concat(await Promise.all(files.map((x) => readFile(x.path)))));
      const { name, ext } = path.parse(files[0]!.relpath);
      yield { path: out, relpath: `${name}_merged${ext}`, variant: 'merged' } as MediaFile;
    },
  }),
};

/** What the `witness` exporter found: whether each original's drop-folder name still existed when it ran. */
const witnessed: boolean[] = [];

/** Keeps nothing (it never counts for the step) and notes whether the original is still in the drop folder when its turn comes (R749). */
const witness: ExporterType = {
  pluginKind: 'exporter',
  typeId: 'witness',
  displayName: 'Witness',
  config: z.object({}),
  takes: ['photo', 'video', 'audio'],
  create: () => ({
    validate: async () => [],
    export: async function* (files) {
      for (const file of files) {
        witnessed.push(file.variant === undefined && file.sourcePath !== undefined && existsSync(file.sourcePath));
        yield { file, status: 'done' as const, location: `witness://${file.relpath}` };
      }
    },
  }),
};

describe('the step takes only what landed at every destination that keeps bytes (after_import delete, D1)', () => {
  let worker: TestWorker;
  let dropDir: string;
  let nas: string;
  let backup: string;
  let skew = 0;
  let cards = 0;

  async function walk(): Promise<void> {
    await worker.drop!.walkNow();
    await worker.drop!.walkNow();
    await worker.devices.pollNow();
  }

  async function settle(): Promise<void> {
    skew += SETTLE_MS;
    await walk();
    skew += SETTLE_MS;
    await walk();
  }

  const folder = (id: string, root: string, config: Record<string, unknown> = {}, order = 0) => ({ id, type: 'folder', name: id, order, enabled: true, config: { root, ...config } });
  const instance = (id: string, type: string, order: number) => ({ id, type, name: id, order, enabled: true, config: {} });

  function configure(exporters: unknown[], transforms: unknown[] = []): void {
    worker.writeSettings({ version: 1, general: GENERAL, exporters, transforms });
  }

  /** Other bytes at the same time for the clip, so no card's clip is a duplicate of an earlier card's. */
  async function salted(dir: string): Promise<void> {
    const clip = path.join(dir, 'REC001.MP4');
    const { mtime } = await stat(clip);
    await appendFile(clip, Buffer.alloc(10 + cards, 0x41));
    await utimes(clip, mtime, mtime);
  }

  /**
   * A card folder `name` holding `REC001.MP4` (and `extra`'s files), under the rules `rules` plus `after_import: delete`, imported by its
   * first job. Resolves with the volume id and the job.
   */
  async function imported(name: string, extra: (dir: string) => Promise<void> = async () => undefined, rules: Record<string, unknown> = {}): Promise<{ id: string; job: JobRow }> {
    cards += 1;
    const id = dropVolumeId(name);
    const plug = await stageCard(fixtureCard('nodcim'), path.join(dropDir, name), async (dir) => {
      await salted(dir);
      await extra(dir);
    });
    await plug();
    await walk();
    const patched = await worker.send('PATCH', `/volumes/${id}`, { rules: { after_import: 'delete', ...rules } });
    expect(patched.status, await patched.clone().text()).toBe(200);
    await settle();
    return { id, job: await worker.finishedJob(id, 1) };
  }

  const stepLine = (jobId: number): string | undefined =>
    worker.db.select().from(jobLog).where(eq(jobLog.job_id, jobId)).all().map((r) => r.line ?? '').find((l) => l.startsWith('After import: '));
  const left = async (name: string): Promise<string[]> => (await tree(dropDir)).filter((f) => f.startsWith(`${name}/`));

  beforeAll(async () => {
    worker = await startWorker({ dropDir: true, sources: [], dropNow: () => Date.now() + skew });
    dropDir = worker.dropDir!;
    nas = path.join(worker.configDir, 'nas');
    backup = path.join(worker.configDir, 'backup');
    worker.plugins.register(recorder);
    worker.plugins.register(replacer);
    worker.plugins.register(joiner);
    worker.plugins.register(flaky);
    worker.plugins.register(archive);
    worker.plugins.register(reporter);
    worker.plugins.register(gate);
    worker.plugins.register(proxy);
    worker.plugins.register(merger);
    worker.plugins.register(witness);
    seen.count = () => worker.db.select().from(sidecarCopies).all().length;
  }, 60_000);

  afterAll(async () => {
    await Promise.all([worker?.stop(), endExiftool()]);
  });

  it('C1-01: leaves a sidecar the Folder exporter never copied (its sidecars option is off), takes the clip', { timeout: 40_000 }, async () => {
    configure([folder('nas', nas)]);
    const { id, job } = await imported('sidecar-off', async (dir) => {
      await writeFile(path.join(dir, 'REC001.xmp'), '<x:xmpmeta/>');
    });
    expect(job).toMatchObject({ status: 'success', files_done: 1 });
    expect(await left('sidecar-off')).toEqual(['sidecar-off/REC001.xmp']);
    expect(await tree(nas)).toContain('2026/2026-10-23/REC001.MP4');
    expect(await tree(nas)).not.toContain('2026/2026-10-23/REC001.xmp');
    expect(stepLine(job.id)).toContain('1 kept (not at every destination)');
    expect(worker.db.select().from(sidecarCopies).all().filter((r) => r.volume_id === id)).toEqual([]);
  });

  it('C1-01: takes the sidecar with its clip when the Folder exporter copied it, and records what it placed', { timeout: 40_000 }, async () => {
    configure([folder('nas', nas, { sidecars: true })]);
    const { id, job } = await imported('sidecar-on', async (dir) => {
      await writeFile(path.join(dir, 'REC001.xmp'), '<x:xmpmeta/>');
    });
    expect(await left('sidecar-on')).toEqual([]);
    expect((await readdir(dropDir)).includes('sidecar-on')).toBe(false);
    expect(stepLine(job.id)).not.toContain('kept (not at every destination)');
    expect(worker.db.select().from(sidecarCopies).all().map((r) => [r.volume_id, r.relpath, r.exporter_id, r.job_id])).toEqual([[id, 'REC001.xmp', 'nas', job.id]]);
    // The sidecar's row stays an ignored sidecar and the job's totals count the clip alone (R745).
    expect(worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, job.id)).all().map((r) => `${r.relpath}:${r.status}:${r.reason}`).sort()).toEqual(['REC001.MP4:imported:null', 'REC001.xmp:ignored:sidecar']);
    expect(job).toMatchObject({ files_done: 1, files_ignored: 1 });
  });

  it('D47: with two Folder instances, only the one with sidecars on counts for a sidecar: the other cannot place it', { timeout: 40_000 }, async () => {
    configure([folder('nas', nas, { sidecars: true }), folder('backup', backup, { sidecars: false }, 1)]);
    const { job } = await imported('sidecar-one-capable', async (dir) => {
      await writeFile(path.join(dir, 'REC001.xmp'), '<x:xmpmeta/>');
    });
    expect(await left('sidecar-one-capable')).toEqual([]);
    expect(stepLine(job.id)).not.toContain('kept (not at every destination)');
    // The clip is at both destinations, the sidecar at the one that places sidecars.
    expect((await tree(backup)).some((f) => f.endsWith('.xmp'))).toBe(false);
    expect((await tree(nas)).some((f) => f.endsWith('.xmp'))).toBe(true);
  });

  it('D47: a destination that keeps the clip but places no card sidecar (an archive) does not hold the sidecar back', { timeout: 40_000 }, async () => {
    configure([folder('nas', nas, { sidecars: true }), instance('vault', 'archive', 1)]);
    const { job } = await imported('sidecar-archive', async (dir) => {
      await writeFile(path.join(dir, 'REC001.xmp'), '<x:xmpmeta/>');
    });
    expect(await left('sidecar-archive')).toEqual([]);
    expect(stepLine(job.id)).not.toContain('kept (not at every destination)');
  });

  it('D47: with no instance able to place the sidecar (an archive alone), the clip goes and the sidecar stays', { timeout: 40_000 }, async () => {
    configure([instance('vault', 'archive', 0)]);
    const { job } = await imported('sidecar-archive-only', async (dir) => {
      await writeFile(path.join(dir, 'REC001.xmp'), '<x:xmpmeta/>');
    });
    expect(await left('sidecar-archive-only')).toEqual(['sidecar-archive-only/REC001.xmp']);
    expect(stepLine(job.id)).toContain('1 kept (not at every destination)');
  });

  it('D51: under move, a sidecar no destination copies moves with its clip into the done folder; nothing is left alone', { timeout: 40_000 }, async () => {
    // A second destination that records the job, so the Folder is not the file's only destination: it copies (no link fast path) and the step moves the clip.
    configure([folder('nas', nas), instance('witness', 'witness', 1)]);
    const { job } = await imported('unowed-move', async (dir) => {
      await writeFile(path.join(dir, 'REC001.xmp'), '<x:xmpmeta/>');
    }, { after_import: 'move' });
    expect(job).toMatchObject({ status: 'success', files_done: 1 });
    expect(await left('unowed-move')).toEqual([]);
    expect((await tree(dropDir)).filter((f) => f.startsWith('.aim-done/unowed-move/'))).toEqual(['.aim-done/unowed-move/REC001.MP4', '.aim-done/unowed-move/REC001.xmp']);
    expect(await tree(nas)).not.toContain('2026/2026-10-23/REC001.xmp');
  });

  it('D51: under delete, the same sidecar stays: AIM never deletes bytes it did not copy', { timeout: 40_000 }, async () => {
    configure([folder('nas', nas)]);
    const { job } = await imported('unowed-delete', async (dir) => {
      await writeFile(path.join(dir, 'REC001.xmp'), '<x:xmpmeta/>');
    });
    expect(job).toMatchObject({ status: 'success', files_done: 1 });
    expect(await left('unowed-delete')).toEqual(['unowed-delete/REC001.xmp']);
  });

  describe('a clip whose card sidecar the transform’s sidecar replaced stays with it (D48, D56, D57, I-1 of the final review)', () => {
    const ARW_FIXTURE = path.join(fixtureCard('pair-sidecar'), 'DCIM', '100MSDCF', 'DSC.ARW');
    const XMP_FIXTURE = path.join(fixtureCard('pair-sidecar'), 'DCIM', '100MSDCF', 'DSC.xmp');
    const stamp = { id: 'stamp', type: 'metadata', name: 'Stamp', apply_to: { kinds: ['photo'], extensions: ['arw'] }, config: { artist: 'Jane Doe' } };

    /** A card of one RAW with the camera's own `.xmp` (other bytes per card, so no card's clip is a duplicate of an earlier one). */
    const rawCard = async (dir: string): Promise<void> => {
      await rm(path.join(dir, 'REC001.MP4'));
      await copyFile(ARW_FIXTURE, path.join(dir, 'DSC.ARW'));
      await appendFile(path.join(dir, 'DSC.ARW'), Buffer.alloc(10 + cards, 0x42));
      await copyFile(XMP_FIXTURE, path.join(dir, 'DSC.xmp'));
    };
    const logOf = (jobId: number): string[] => worker.db.select().from(jobLog).where(eq(jobLog.job_id, jobId)).all().map((r) => r.line ?? '');

    it('keeps the RAW and its .xmp in the drop folder, says the sidecar is not proven, and lands the clip as a file of its own', { timeout: 60_000 }, async () => {
      const root = path.join(worker.configDir, 'nas-stamped');
      configure([folder('nas', root, { sidecars: true })], [stamp]);
      const { job } = await imported('raw-stamped', rawCard);
      expect(job).toMatchObject({ status: 'success', files_done: 1 });
      // Neither file left the drop folder: the clip is not taken ahead of the sidecar that the transform's replaced at the destination.
      expect(await left('raw-stamped')).toEqual(['raw-stamped/DSC.ARW', 'raw-stamped/DSC.xmp']);
      expect(logOf(job.id).some((l) => l.startsWith('DSC.xmp is not proven at every destination that should hold it'))).toBe(true);
      expect(stepLine(job.id)).toContain('2 kept (not at every destination)');
      // The destination holds the clip (its own bytes, not the drop file's inode) and the transform's .xmp over the card's.
      const dest = (await tree(root)).filter((f) => f.endsWith('.ARW') || f.endsWith('.xmp'));
      expect(dest.map((f) => path.posix.basename(f)).sort()).toEqual(['DSC.ARW', 'DSC.xmp']);
      const arw = path.join(root, dest.find((f) => f.endsWith('.ARW'))!);
      expect((await readFile(arw)).equals(await readFile(path.join(dropDir, 'raw-stamped', 'DSC.ARW')))).toBe(true);
      expect((await stat(arw)).ino).not.toBe((await stat(path.join(dropDir, 'raw-stamped', 'DSC.ARW'))).ino);
      expect(await readFile(path.join(root, dest.find((f) => f.endsWith('.xmp'))!), 'utf8')).toContain('Jane Doe');
    });

    it('control: without the transform the card’s .xmp is placed and the step takes both files', { timeout: 60_000 }, async () => {
      const root = path.join(worker.configDir, 'nas-plain');
      configure([folder('nas', root, { sidecars: true })]);
      const { job } = await imported('raw-plain', rawCard);
      expect(job).toMatchObject({ status: 'success', files_done: 1 });
      expect(await left('raw-plain')).toEqual([]);
      expect((await tree(root)).filter((f) => f.endsWith('.ARW') || f.endsWith('.xmp')).map((f) => path.posix.basename(f)).sort()).toEqual(['DSC.ARW', 'DSC.xmp']);
      expect(logOf(job.id).some((l) => l.includes('is not proven at every destination'))).toBe(false);
    });
  });

  describe('a Retry’s step treats a clip and its sidecars in the drop folder as one group (R883)', () => {
    /** A card with a clip and its `.xmp`, whose first job is `partial` (the flaky destination refuses it): both stay for a Retry. */
    async function firstJob(name: string): Promise<{ id: string; job: JobRow }> {
      configure([folder('nas', nas, { sidecars: true }), instance('shaky', 'flaky', 1)]);
      down = true;
      try {
        const done = await imported(name, async (dir) => {
          await writeFile(path.join(dir, 'REC001.xmp'), '<x:xmpmeta/>');
        });
        expect(done.job.status).toBe('partial');
        expect(await left(name)).toEqual([`${name}/REC001.MP4`, `${name}/REC001.xmp`]);
        return done;
      } finally {
        down = false;
      }
    }

    it('takes the clip and the sidecar the first job placed (verified at its destination) together', { timeout: 60_000 }, async () => {
      const { id, job } = await firstJob('group-ok');
      expect((await worker.send('POST', `/jobs/${job.id}/retry`)).status).toBe(202);
      const retried = await worker.finishedJob(id, 2);
      expect(retried).toMatchObject({ status: 'success' });
      expect(await left('group-ok')).toEqual([]);
    });

    it('keeps both when the sidecar’s record cannot be re-checked (an old row with no location)', { timeout: 60_000 }, async () => {
      const { id, job } = await firstJob('group-old');
      worker.db.update(sidecarCopies).set({ location: null }).where(eq(sidecarCopies.volume_id, id)).run();
      expect((await worker.send('POST', `/jobs/${job.id}/retry`)).status).toBe(202);
      const retried = await worker.finishedJob(id, 2);
      expect(retried).toMatchObject({ status: 'success' });
      expect(await left('group-old')).toEqual(['group-old/REC001.MP4', 'group-old/REC001.xmp']);
      expect(stepLine(retried.id)).toContain('2 kept (not at every destination)');
      // The log says why the group stays.
      const lines = worker.db.select().from(jobLog).where(eq(jobLog.job_id, retried.id)).all().map((r) => r.line ?? '');
      expect(lines.some((l) => l.startsWith('REC001.xmp is not proven at every destination that should hold it'))).toBe(true);
    });

    it('keeps both when the sidecar’s destination was replaced since', { timeout: 60_000 }, async () => {
      const { id, job } = await firstJob('group-replaced');
      const record = worker.db.select().from(sidecarCopies).where(eq(sidecarCopies.volume_id, id)).all()[0]!;
      await writeFile(record.location!, '<x:other/>');
      expect((await worker.send('POST', `/jobs/${job.id}/retry`)).status).toBe(202);
      const retried = await worker.finishedJob(id, 2);
      expect(await left('group-replaced')).toEqual(['group-replaced/REC001.MP4', 'group-replaced/REC001.xmp']);
      expect(stepLine(retried.id)).toContain('kept (not at every destination)');
    });
  });

  it('C1-01: a default Folder takes the RAW and leaves its voice memo and edits; with sidecars on all three go', { timeout: 60_000 }, async () => {
    const photoCard = (name: string) => async (dir: string): Promise<void> => {
      await rm(path.join(dir, 'REC001.MP4'));
      // Not a real RAW: its capture date falls back to the file's time, which is all the layout needs.
      const raw = path.join(dir, 'DSCF0001.RAF');
      await writeFile(raw, `raw bytes of ${name}`);
      await utimes(raw, NEWCOMER_AT, NEWCOMER_AT);
      await writeFile(path.join(dir, 'DSCF0001.WAV'), `memo ${name}`);
      await writeFile(path.join(dir, 'DSCF0001.xmp'), '<x:xmpmeta/>');
    };
    const drop = async (name: string): Promise<{ job: JobRow }> => {
      const id = dropVolumeId(name);
      const plug = await stageCard(fixtureCard('nodcim'), path.join(dropDir, name), photoCard(name));
      await plug();
      await walk();
      const patched = await worker.send('PATCH', `/volumes/${id}`, { rules: { after_import: 'delete' } });
      expect(patched.status, await patched.clone().text()).toBe(200);
      await settle();
      return { job: await worker.finishedJob(id, 1) };
    };
    configure([folder('nas', nas)]);
    const off = await drop('raf-off');
    expect(off.job).toMatchObject({ status: 'success', files_done: 1 });
    expect(await left('raf-off')).toEqual(['raf-off/DSCF0001.WAV', 'raf-off/DSCF0001.xmp']);
    expect(stepLine(off.job.id)).toContain('2 kept (not at every destination)');

    configure([folder('nas', nas, { sidecars: true })]);
    const on = await drop('raf-on');
    expect(on.job).toMatchObject({ status: 'success', files_done: 1 });
    expect(await left('raf-on')).toEqual([]);
  });

  it('R744: a per-card exporter selection decides the destinations: a file is taken once the selected instances have it', { timeout: 40_000 }, async () => {
    configure([folder('nas', nas), folder('backup', backup, {}, 1)]);
    const { id, job } = await imported('selected', undefined, { exporters: ['nas'] });
    expect(job).toMatchObject({ status: 'success', files_done: 1 });
    expect(await left('selected')).toEqual([]);
    expect(worker.db.select().from(jobFiles).all().filter((r) => r.job_id === job.id).length).toBe(1);
    expect(id).toBe(dropVolumeId('selected'));
  });

  it('R744: a disabled instance is not a destination: the file is taken once the enabled ones have it', { timeout: 40_000 }, async () => {
    configure([folder('nas', nas), { ...folder('backup', backup, {}, 1), enabled: false }]);
    const { job } = await imported('disabled');
    expect(job).toMatchObject({ status: 'success', files_done: 1 });
    expect(await left('disabled')).toEqual([]);
  });

  it('R787: the sidecar records are written once the instance has finished, not while it still exports', { timeout: 40_000 }, async () => {
    configure([instance('rep', 'reporter', 0)]);
    const before = worker.db.select().from(sidecarCopies).all().length;
    const { id, job } = await imported('deferred', async (dir) => {
      await writeFile(path.join(dir, 'REC001.xmp'), '<x:xmpmeta/>');
    });
    // Nothing was recorded when its first result had been taken in, the record was there when its job hook ran, and the sidecar went with its clip.
    expect([seen.midJob.at(-1), seen.atEnd.at(-1)]).toEqual([before, before + 1]);
    expect(worker.db.select().from(sidecarCopies).all().filter((r) => r.volume_id === id).map((r) => r.exporter_id)).toEqual(['rep']);
    expect(await left('deferred')).toEqual([]);
    expect(job.status).toBe('success');
  });

  it('C2-01, R744: a card whose only destination keeps no copy keeps every file, and the log says so', { timeout: 40_000 }, async () => {
    configure([instance('record', 'recorder', 0)]);
    const { job } = await imported('record-only');
    expect(job).toMatchObject({ status: 'success', files_done: 1 });
    expect(await left('record-only')).toEqual(['record-only/REC001.MP4']);
    expect(stepLine(job.id)).toContain('1 kept (not at every destination)');
  });

  it('C2-01: a destination that keeps no copy never counts: the Folder alone decides', { timeout: 40_000 }, async () => {
    configure([folder('nas', nas), instance('record', 'recorder', 1)]);
    const { job } = await imported('folder-and-record');
    expect(job).toMatchObject({ status: 'success', files_done: 1 });
    expect(await left('folder-and-record')).toEqual([]);
  });

  it('C4-01, C2-06: an original a keep_original-off transform replaced stays; only its copy reached the destination', { timeout: 40_000 }, async () => {
    configure([folder('nas', nas)], [{ id: 'swap', type: 'replacer', name: 'swap', enabled: true, order: 0, keep_original: false, config: {} }]);
    const { id, job } = await imported('replaced');
    expect(job).toMatchObject({ status: 'success', files_done: 1 });
    expect(await left('replaced')).toEqual(['replaced/REC001.MP4']);
    expect(stepLine(job.id)).toContain('1 kept (not at every destination)');
    expect(worker.db.select().from(importedFiles).all().some((r) => r.volume_id === id)).toBe(true);
  });

  it('C1-04: the first file of a merge stays like its members: only the merged file reached the destination', { timeout: 40_000 }, async () => {
    configure([folder('nas', nas)], [{ id: 'join', type: 'joiner', name: 'join', enabled: true, order: 0, keep_original: false, config: {} }]);
    const { job } = await imported('merge', async (dir) => {
      await copyFile(OTHER_VIDEO, path.join(dir, 'REC002.MP4'));
      await appendFile(path.join(dir, 'REC002.MP4'), Buffer.from([0, 0, 0, 14]));
      await utimes(path.join(dir, 'REC002.MP4'), NEWCOMER_AT, NEWCOMER_AT);
    });
    expect(job).toMatchObject({ status: 'success' });
    const rows = worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, job.id)).all().map((r) => `${r.relpath}:${r.status}:${r.reason}`).sort();
    expect(rows).toEqual(['REC001.MP4:imported:null', 'REC002.MP4:skipped:merged']);
    expect(await left('merge')).toEqual(['merge/REC001.MP4', 'merge/REC002.MP4']);
    expect(stepLine(job.id)).toContain('1 kept (not at every destination)');
  });

  it('C1-05: a Retry that lands the failed destination completes the file: the retry job’s step takes it', { timeout: 60_000 }, async () => {
    configure([folder('nas', nas), instance('shaky', 'flaky', 1)]);
    down = true;
    const { id, job } = await imported('retried');
    expect(job.status).toBe('partial');
    // One destination has it, the other refused: the file stays, and it is not a "kept" file but a failed one.
    expect(await left('retried')).toEqual(['retried/REC001.MP4']);
    down = false;
    const retry = await worker.send('POST', `/jobs/${job.id}/retry`);
    expect(retry.status).toBe(202);
    const second = await worker.finishedJob(id, 2);
    expect(second).toMatchObject({ status: 'success' });
    expect(await left('retried')).toEqual([]);
  });

describe('an earlier job’s proof is looked at again where a later job may have replaced the file (R794 1, R799)', () => {
    /** A card whose job is `partial` (the `flaky` destination refuses it) with the Folder at `root`, collision overwrite: the original stays for a Retry. */
    async function partial(name: string, root: string): Promise<{ id: string; job: JobRow }> {
      configure([folder('ow', root, { collision: 'overwrite' }), instance('shaky', 'flaky', 1)]);
      down = true;
      try {
        const done = await imported(name);
        expect(done.job.status).toBe('partial');
        expect(await left(name)).toEqual([`${name}/REC001.MP4`]);
        return done;
      } finally {
        down = false;
      }
    }

    it('takes the file after a Retry when the destination still holds its bytes', { timeout: 60_000 }, async () => {
      const root = path.join(worker.configDir, 'ow-kept-root');
      const { id, job } = await partial('ow-kept', root);
      expect((await worker.send('POST', `/jobs/${job.id}/retry`)).status).toBe(202);
      expect(await worker.finishedJob(id, 2)).toMatchObject({ status: 'success' });
      expect(await left('ow-kept')).toEqual([]);
    });

    it('keeps the file after a Retry when a later job replaced the destination under collision overwrite', { timeout: 60_000 }, async () => {
      const root = path.join(worker.configDir, 'ow-replaced-root');
      const first = await partial('ow-first', root);
      // Another card renders the same path: the first job has ended, so its claim is gone and overwrite replaces the file.
      const second = await partial('ow-second', root);
      const day = path.join(root, '2026', '2026-10-23');
      expect(await tree(day)).toEqual(['REC001.MP4']);
      expect((await readFile(path.join(day, 'REC001.MP4'))).length).toBe((await stat(path.join(dropDir, 'ow-second', 'REC001.MP4'))).size);
      expect(second.job.status).toBe('partial');
      configure([folder('ow', root, { collision: 'overwrite' }), instance('shaky', 'flaky', 1)]);
      expect((await worker.send('POST', `/jobs/${first.job.id}/retry`)).status).toBe(202);
      const retried = await worker.finishedJob(first.id, 2);
      expect(retried).toMatchObject({ status: 'success' });
      // The first card's file is NOT at the destination any more (the second card's bytes are): it stays, and the log says why.
      expect(await left('ow-first')).toEqual(['ow-first/REC001.MP4']);
      expect(stepLine(retried.id)).toContain('1 kept (not at every destination)');
    });

    /** The Folder and `flaky` as a Retry's settings; `ow` goes to `root` under `collision`. */
    const settingsAt = (root: string, collision: string) => [folder('ow', root, { collision }), instance('shaky', 'flaky', 1)];

    it('R868: keeps the file after a Retry when the instance was switched from overwrite to suffix after a later job replaced the destination', { timeout: 60_000 }, async () => {
      const root = path.join(worker.configDir, 'ow-switched-root');
      const first = await partial('ow-sw-first', root);
      await partial('ow-sw-second', root);
      // The rule in force at the replace is gone from the settings: the destination is looked at all the same.
      configure(settingsAt(root, 'suffix'));
      expect((await worker.send('POST', `/jobs/${first.job.id}/retry`)).status).toBe(202);
      const retried = await worker.finishedJob(first.id, 2);
      expect(retried).toMatchObject({ status: 'success' });
      expect(await left('ow-sw-first')).toEqual(['ow-sw-first/REC001.MP4']);
      expect(stepLine(retried.id)).toContain('1 kept (not at every destination)');
    });

    it('R868: keeps the file when ANOTHER instance on the same root replaced it, though the instance that landed it never overwrites', { timeout: 60_000 }, async () => {
      const root = path.join(worker.configDir, 'ow-two-root');
      const both = [folder('plain', root, { collision: 'suffix' }), folder('replacing', root, { collision: 'overwrite' }, 1), instance('shaky', 'flaky', 2)];
      configure(both);
      down = true;
      let first: { id: string; job: JobRow };
      try {
        // The first card goes to `plain` and `shaky`; `shaky` refuses, so its job is partial and the original stays.
        first = await imported('ow-two-first', undefined, { exporters: ['plain', 'shaky'] });
      } finally {
        down = false;
      }
      expect(first.job.status).toBe('partial');
      // The second card goes to `replacing` alone and overwrites the first card's file at the same path.
      const second = await imported('ow-two-second', undefined, { exporters: ['replacing'] });
      expect(second.job.status).toBe('success');
      const day = path.join(root, '2026', '2026-10-23');
      expect(await tree(day)).toEqual(['REC001.MP4']);
      expect((await readFile(path.join(day, 'REC001.MP4'))).length).toBe((await stat(path.join(dropDir, 'ow-two-first', 'REC001.MP4'))).size + 1);
      expect((await worker.send('POST', `/jobs/${first.job.id}/retry`)).status).toBe(202);
      const retried = await worker.finishedJob(first.id, 2);
      expect(retried).toMatchObject({ status: 'success' });
      expect(await left('ow-two-first')).toEqual(['ow-two-first/REC001.MP4']);
      expect(stepLine(retried.id)).toContain('1 kept (not at every destination)');
    });

    it('D49: keeps the file after a Retry when the instance now goes to another root, though the copy at the old root is intact', { timeout: 60_000 }, async () => {
      const [a, b] = [path.join(worker.configDir, 'rc-a-root'), path.join(worker.configDir, 'rc-b-root')];
      const first = await partial('rc-first', a);
      expect(await tree(a)).toEqual(['2026/2026-10-23/REC001.MP4']);
      configure(settingsAt(b, 'suffix'));
      expect((await worker.send('POST', `/jobs/${first.job.id}/retry`)).status).toBe(202);
      const retried = await worker.finishedJob(first.id, 2);
      expect(retried).toMatchObject({ status: 'success' });
      expect(await left('rc-first')).toEqual(['rc-first/REC001.MP4']);
      expect(stepLine(retried.id)).toContain('1 kept (not at every destination)');
    });
  });

  describe('a Retry after the drop file changed never takes the changed file on the old proof (R799)', () => {
    it.each([
      ['grew and has a newer time', true],
      ['has the same size and a newer time', false],
    ])('fails the file as missing from the card and leaves it, with its new bytes, in the drop folder when it %s', { timeout: 60_000 }, async (_what, grows) => {
      const name = grows ? 'changed-after' : 'changed-same-size';
      configure([folder('nas', nas), instance('shaky', 'flaky', 1)]);
      down = true;
      let id: string;
      let job: JobRow;
      try {
        ({ id, job } = await imported(name));
      } finally {
        down = false;
      }
      expect(job.status).toBe('partial');
      const clip = path.join(dropDir, name, 'REC001.MP4');
      // The camera sends the reused name again: other bytes, another time (the same size too, for the second case: the time alone says it changed).
      if (grows) await appendFile(clip, Buffer.from('a longer take'));
      else await writeFile(clip, Buffer.alloc((await stat(clip)).size, 0x42));
      await utimes(clip, new Date(NEWCOMER_AT.getTime() + 60_000), new Date(NEWCOMER_AT.getTime() + 60_000));
      const grown = await readFile(clip);
      expect((await worker.send('POST', `/jobs/${job.id}/retry`)).status).toBe(202);
      const retried = await worker.finishedJob(id, 2);
      expect(retried.status).toBe('failed');
      const rows = worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, retried.id)).all();
      expect(rows.map((r) => `${r.relpath}:${r.status}:${r.error}`)).toEqual(['REC001.MP4:failed:missing from card']);
      // Neither moved nor deleted: the file in the folder is the new one, byte for byte, and no After import line was written.
      expect(await readFile(clip)).toEqual(grown);
      expect(stepLine(retried.id)).toBeUndefined();
      // The changed card is a new revision that the folder would import on its own; take it away so no later case meets that job.
      await rm(path.join(dropDir, name), { recursive: true, force: true });
      await walk();
    });
  });

  it('C1-05: an Import ▾ to one of two destinations takes nothing, and does not link the file away; the other destination completes it', { timeout: 60_000 }, async () => {
    configure([folder('nas', nas), folder('backup', backup, {}, 1)]);
    cards += 1;
    const name = 'partial';
    const id = dropVolumeId(name);
    const plug = await stageCard(fixtureCard('nodcim'), path.join(dropDir, name), salted);
    await plug();
    await walk();
    const patched = await worker.send('PATCH', `/volumes/${id}`, { rules: { auto_import: false, after_import: 'delete' } });
    expect(patched.status, await patched.clone().text()).toBe(200);
    await settle();

    const first = await worker.send('POST', `/devices/${id}/import`, { exporters: ['nas'] });
    expect(first.status).toBe(202);
    const job1 = await worker.finishedJob(id, 1);
    expect(job1).toMatchObject({ status: 'success', files_done: 1 });
    // nas has it, backup does not: the original stays (copied, not linked away), and the log says why.
    expect(await left(name)).toEqual([`${name}/REC001.MP4`]);
    expect(stepLine(job1.id)).toContain('1 kept (not at every destination)');

    const second = await worker.send('POST', `/devices/${id}/import`, { exporters: ['backup'] });
    expect(second.status).toBe(202);
    const job2 = await worker.finishedJob(id, 2);
    expect(job2).toMatchObject({ status: 'success', files_done: 1 });
    // Both instances now have the file's own bytes: the second job's step takes it.
    expect(await left(name)).toEqual([]);
  });

  it('R791: a job running beside another never overwrites a file the other reported done before its step; the step then takes an original whose bytes are there', { timeout: 60_000 }, async () => {
    const pair = path.join(worker.configDir, 'pair');
    configure([folder('pair', pair, { collision: 'overwrite' }), instance('gate', 'gate', 1)]);
    const [a, b] = ['pair-a', 'pair-b'];
    let reached!: () => void;
    const atGate = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let open!: () => void;
    const release = new Promise<void>((resolve) => {
      open = resolve;
    });
    pairing = { held: dropVolumeId(a), reached, release, let: open };
    const bytes = new Map<string, Buffer>();
    /** Stages, plugs and settles the card `name` (its clip salted apart from the other's), so its job starts. */
    const start = async (name: string): Promise<void> => {
      cards += 1;
      const plug = await stageCard(fixtureCard('nodcim'), path.join(dropDir, name), async (dir) => {
        await salted(dir);
        bytes.set(name, await readFile(path.join(dir, 'REC001.MP4')));
      });
      await plug();
      await walk();
      const patched = await worker.send('PATCH', `/volumes/${dropVolumeId(name)}`, { rules: { after_import: 'delete' } });
      expect(patched.status, await patched.clone().text()).toBe(200);
      await settle();
    };
    try {
      // The first job places the clip and reports it done, then waits at the gate; the second job runs its Folder export meanwhile.
      await start(a);
      await atGate;
      await start(b);
      const jobB = await worker.finishedJob(dropVolumeId(b), 1);
      const jobA = await worker.finishedJob(dropVolumeId(a), 1);
      expect([jobA.status, jobB.status]).toEqual(['success', 'success']);
    } finally {
      pairing = undefined;
      open();
    }
    // The first job's done row still holds its own bytes at its step, so taking its original was right; the second job's clip took _1.
    const day = path.join(pair, '2026', '2026-10-23');
    expect(await readFile(path.join(day, 'REC001.MP4'))).toEqual(bytes.get(a));
    expect(await readFile(path.join(day, 'REC001_1.MP4'))).toEqual(bytes.get(b));
    expect([await left(a), await left(b)]).toEqual([[], []]);
    // Both jobs have ended: every claim is given back.
    expect(claimedCount()).toBe(0);
  });

  describe('the link fast path waits for its row (Task 152, C1-02, C4-07, C1-05, R749)', () => {
    const proxying = [{ id: 'prox', type: 'proxy', name: 'prox', enabled: true, order: 0, keep_original: true, config: {} }];

    it('C1-02: a derived file that fails leaves the original in the drop folder, and a Retry makes it', { timeout: 60_000 }, async () => {
      // A root of its own: the other cases of this file share `nas`, and a name taken there would move the files to _1.
      const mine = path.join(worker.configDir, 'proxied-root');
      configure([folder('mine', mine, { collision: 'skip' })], proxying);
      // Another file already holds the proxy's name, so the Folder skips the proxy (collision: skip) after the original has landed.
      const day = path.join(mine, '2026', '2026-10-23');
      await mkdir(day, { recursive: true });
      await writeFile(path.join(day, 'REC001_proxy.MP4'), 'someone else');
      const { id, job } = await imported('proxied');
      expect(job.status).toBe('failed');
      expect(await tree(day)).toEqual(['REC001_proxy.MP4', 'REC001.MP4']);
      expect(await readFile(path.join(day, 'REC001_proxy.MP4'), 'utf8')).toBe('someone else');
      // The original's name is still there: the row has not settled, so neither the fast path nor the step took it.
      expect(await left('proxied')).toEqual(['proxied/REC001.MP4']);
      expect(stepLine(job.id)).toBeUndefined();

      await rm(path.join(day, 'REC001_proxy.MP4'));
      const retry = await worker.send('POST', `/jobs/${job.id}/retry`);
      expect(retry.status).toBe(202);
      const second = await worker.finishedJob(id, 2);
      expect(second).toMatchObject({ status: 'success' });
      expect(await tree(day)).toEqual(['REC001_proxy.MP4', 'REC001.MP4']);
      // Now the whole row landed: the step takes the original.
      expect(await left('proxied')).toEqual([]);
    });

    it('a row whose derived file landed is taken by the step once the job succeeded', { timeout: 40_000 }, async () => {
      const mine = path.join(worker.configDir, 'proxied-ok-root');
      configure([folder('mine', mine)], proxying);
      const { job } = await imported('proxied-ok');
      expect(job).toMatchObject({ status: 'success' });
      expect(await tree(mine)).toEqual(['2026/2026-10-23/REC001_proxy.MP4', '2026/2026-10-23/REC001.MP4']);
      expect(await left('proxied-ok')).toEqual([]);
    });

    it('R749: a destination that only records the job (Manifest, Webhook, Script) still counts as a taker: the Folder copies and the original is there for it', { timeout: 40_000 }, async () => {
      configure([folder('nas', nas), instance('witness', 'witness', 1)]);
      witnessed.length = 0;
      const { job } = await imported('witnessed');
      expect(job).toMatchObject({ status: 'success' });
      // The Folder ran first and did not take the original's name away; the step took it at the end.
      expect(witnessed).toEqual([true]);
      expect(await left('witnessed')).toEqual([]);
    });

    it('C1-05, C1-02: an Import ▾ to one of two destinations with a derived row keeps the original; the other destination completes the row and the step takes it', { timeout: 60_000 }, async () => {
      const [first, second] = [path.join(worker.configDir, 'ivd-first'), path.join(worker.configDir, 'ivd-second')];
      configure([folder('first', first), folder('second', second, {}, 1)], proxying);
      cards += 1;
      const name = 'partial-proxied';
      const id = dropVolumeId(name);
      const plug = await stageCard(fixtureCard('nodcim'), path.join(dropDir, name), salted);
      await plug();
      await walk();
      const patched = await worker.send('PATCH', `/volumes/${id}`, { rules: { auto_import: false, after_import: 'delete' } });
      expect(patched.status, await patched.clone().text()).toBe(200);
      await settle();

      expect((await worker.send('POST', `/devices/${id}/import`, { exporters: ['first'] })).status).toBe(202);
      const job1 = await worker.finishedJob(id, 1);
      expect(job1).toMatchObject({ status: 'success' });
      expect(await tree(first)).toEqual(['2026/2026-10-23/REC001_proxy.MP4', '2026/2026-10-23/REC001.MP4']);
      // The other destination has nothing yet: the original stays in the drop folder, whatever the proxy did.
      expect(await left(name)).toEqual([`${name}/REC001.MP4`]);
      expect(stepLine(job1.id)).toContain('1 kept (not at every destination)');

      expect((await worker.send('POST', `/devices/${id}/import`, { exporters: ['second'] })).status).toBe(202);
      expect(await worker.finishedJob(id, 2)).toMatchObject({ status: 'success' });
      expect(await tree(second)).toEqual(['2026/2026-10-23/REC001_proxy.MP4', '2026/2026-10-23/REC001.MP4']);
      expect(await left(name)).toEqual([]);
    });

    it('C1-02 with a merge: a merged file that fails keeps the first file of the group in the drop folder; its member, a row of its own, went by the fast path', { timeout: 60_000 }, async () => {
      const mine = path.join(worker.configDir, 'merged-root');
      configure([folder('mine', mine, { collision: 'skip' })], [{ id: 'merge', type: 'merger', name: 'merge', enabled: true, order: 0, keep_original: true, config: {} }]);
      const day = path.join(mine, '2026', '2026-10-23');
      await mkdir(day, { recursive: true });
      await writeFile(path.join(day, 'REC001_merged.MP4'), 'someone else');
      const { job } = await imported('merged-fast', async (dir) => {
        await copyFile(OTHER_VIDEO, path.join(dir, 'REC002.MP4'));
        await appendFile(path.join(dir, 'REC002.MP4'), Buffer.from([0, 0, 0, 14]));
        await utimes(path.join(dir, 'REC002.MP4'), NEWCOMER_AT, NEWCOMER_AT);
      });
      expect(job.status).not.toBe('success');
      // The group's first file landed, and its row has the merged file still owed: its name stays. The second file has no derived file
      // on its row (and is the Folder's alone), so it was linked into place and its name removed at once.
      expect(await left('merged-fast')).toEqual(['merged-fast/REC001.MP4']);
      expect(await tree(day)).toEqual(['REC001_merged.MP4', 'REC001.MP4', 'REC002.MP4']);
    });
  });
});
