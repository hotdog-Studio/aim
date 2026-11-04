import path from 'node:path';
import { and, desc, eq, ne } from 'drizzle-orm';
import { importedFileExporters, importedFiles, jobFiles, jobs, volumes } from '@aim/core/db';
import type { Db, JobFileRow, VolumeRow } from '@aim/core/db';
import { ImportCommandSchema, LayoutPreviewBodySchema, PluginTestBodySchema } from '@aim/core/events';
import type { ImportCommand, PluginTestBody } from '@aim/core/events';
import { FolderLayoutSchema, SAMPLE_FILES, previewLayout, wallClockFromEpoch, wallClockFromIso } from '@aim/core/layout';
import type { TokenContext, TreeNode, WallClock } from '@aim/core/layout';
import { mediaKindOf } from '@aim/core/media';
import { CAMERA_BUSY_MESSAGE } from '@aim/core/plugins';
import type { TestResult } from '@aim/core/plugins';
import { VolumePatchSchema, validateRules } from '@aim/core/rules';
import type { CardRules, VolumePatch } from '@aim/core/rules';
import type { AppSettings } from '@aim/core/settings';
import { parseRules } from './devices.ts';
import type { DeviceManager } from './devices.ts';
import { ConflictError, NotFoundError, ValidationError, fieldErrors, messageOf } from './errors.ts';
import type { FieldError } from './errors.ts';
import { rcloneInstalled } from './exporters/rclone.ts';
import { allowedRoots, listDirs } from './fsdirs.ts';
import type { DirListing } from './fsdirs.ts';
import { cardName } from './importer/state.ts';
import type { JobQueue } from './jobs.ts';
import type { PluginRegistry } from './plugins/registry.ts';
import type { RcClient } from './rclone/flags.ts';
import { requestRetry } from './retry.ts';
import type { SettingsStore } from './settings-store.ts';
import { clearThumbs } from './thumbs.ts';

/**
 * Everything the API can ask the worker to do. Bodies arrive as the client sent them and each
 * command parses its own with the core schemas, so a ZodError (400) comes from here. Other
 * failures are ConflictError (409), NotFoundError (404), ForbiddenError (403) and
 * ValidationError (400 `{ errors }`).
 */
export interface WorkerCommands {
  import(deviceId: string, body: ImportCommand): Promise<{ job_id: number }>;
  unmount(deviceId: string): Promise<void>;
  cancel(jobId: number): Promise<void>;
  retry(jobId: number): Promise<{ job_id: number }>;
  /**
   * Unknown exporters or transforms, an override key the exporter's type does not offer (R124), or
   * an override value its config schema refuses (R136), in new rules → ValidationError;
   * `clock_offset` is stored inside the rules.
   */
  patchVolume(id: string, patch: VolumePatch): Promise<VolumeRow>;
  /** Forgets the card's dedupe index; ConflictError while a job for it is queued or running. */
  forgetHistory(id: string): Promise<{ deleted: number }>;
  /** Samples: the last successful job's first files, else the built-in SAMPLE_FILES. */
  layoutPreview(body: { layout: unknown; root?: string }): Promise<{ paths: string[]; tree: TreeNode }>;
  pluginTest(body: PluginTestBody): Promise<TestResult>;
  listDirs(path: string | undefined): Promise<DirListing>;
  /** The remotes in rclone.conf (starting rcd); none when rclone is not installed. */
  rcloneRemotes(): Promise<string[]>;
  /** Removes every thumbnail and marks every file as having none. */
  clearThumbs(): Promise<void>;
}

export interface CommandDeps {
  db: Db;
  devices: DeviceManager;
  queue: JobQueue;
  settings: SettingsStore;
  plugins: PluginRegistry;
  configDir: string;
  env: NodeJS.ProcessEnv;
  /** Zone for the samples' mtime and import wall clocks (process zone when omitted). */
  tz?: string;
  /** The worker's shared rclone rcd (R90). */
  rcd: () => RcClient;
}

/** How many of the last successful job's files the layout preview renders. */
const PREVIEW_SAMPLES = 40;
const NO_TEST = 'No connection test for this type';

const PreviewBodySchema = LayoutPreviewBodySchema.extend({ layout: FolderLayoutSchema });

/** Runs the synchronous `fn` as a promise: its throw becomes a rejection, as in an async function. */
function promised<T>(fn: () => T): Promise<T> {
  return Promise.resolve().then(fn);
}

const volumeRow = (db: Db, id: string): VolumeRow | undefined =>
  db.select().from(volumes).where(eq(volumes.id, id)).get();

/**
 * The card's rules after `patch`: `rules` replaces them (null clears them), and the clock offset
 * inside is the patch's when it sets one (null removes it), else the one already stored.
 */
function patchedRules(current: CardRules | null, patch: VolumePatch): CardRules | null {
  const replaced = patch.rules !== undefined;
  const next: CardRules = { ...(replaced ? patch.rules : current) };
  if (patch.clock_offset === undefined) next.clock_offset ??= current?.clock_offset;
  else next.clock_offset = patch.clock_offset ?? undefined;
  return Object.values(next).some((v) => v !== undefined) ? next : null;
}

/**
 * The columns `patch` writes. `rules` (the stored text of `rules`) only when the patch sets rules
 * or a clock offset, so a rename keeps stored rules as they are, even ones that cannot be read.
 */
function volumeChanges(patch: VolumePatch, rules: CardRules | null): Partial<VolumeRow> {
  const set: Partial<VolumeRow> = {};
  if (patch.rules !== undefined || patch.clock_offset !== undefined) set.rules = rules === null ? null : JSON.stringify(rules);
  if (patch.nickname !== undefined) set.nickname = patch.nickname;
  if (patch.ignored !== undefined) set.ignored = Number(patch.ignored);
  return set;
}

/**
 * Each exporter override merged onto its instance's stored config and checked with the type's
 * config schema, as Settings checks an instance (R136). An issue on a key the override does not
 * set is the instance's (Settings reports it), not the card's. An instance whose type no plugin
 * provides cannot be checked, so its override is refused.
 */
function overrideErrors(rules: CardRules, app: AppSettings, plugins: PluginRegistry): FieldError[] {
  const errors: FieldError[] = [];
  for (const [id, override] of Object.entries(rules.exporter_overrides ?? {})) {
    const instance = app.exporters.find((e) => e.id === id);
    if (instance === undefined) continue; // validateRules names it
    const at = `rules.exporter_overrides.${id}`;
    const result = plugins.validateInstanceConfig('exporter', instance.type, { ...instance.config, ...override });
    if (result === 'unknown_type') {
      errors.push({ path: at, message: `Unknown exporter type "${instance.type}"` });
      continue;
    }
    for (const issue of result) {
      const [key = ''] = issue.path.split('.');
      if (Object.hasOwn(override, key)) errors.push({ path: `${at}.${issue.path}`, message: issue.message });
    }
  }
  return errors;
}

interface SampleBase {
  imported: WallClock;
  card: string;
  label?: string;
  job: number;
  tz?: string;
}

function sampleOf(row: JobFileRow, base: SampleBase, seq: number): TokenContext {
  const relpath = row.relpath ?? '';
  return {
    taken: row.taken_at === null ? undefined : wallClockFromIso(row.taken_at),
    mtime: wallClockFromEpoch(row.mtime ?? 0, base.tz),
    imported: base.imported,
    camera: row.camera ?? undefined,
    card: base.card,
    label: base.label,
    job: base.job,
    filename: path.posix.basename(relpath),
    kind: mediaKindOf(relpath),
    seq,
  };
}

/** The last successful job's first media files (ignored ones left out) as token contexts, else SAMPLE_FILES. */
function previewSamples(db: Db, tz: string | undefined): TokenContext[] {
  const job = db
    .select({ id: jobs.id, volumeId: jobs.volume_id })
    .from(jobs)
    .where(eq(jobs.status, 'success'))
    .orderBy(desc(jobs.id))
    .limit(1)
    .get();
  if (job === undefined) return SAMPLE_FILES;
  const rows = db
    .select()
    .from(jobFiles)
    .where(and(eq(jobFiles.job_id, job.id), ne(jobFiles.status, 'ignored')))
    .orderBy(jobFiles.id)
    .limit(PREVIEW_SAMPLES)
    .all();
  if (rows.length === 0) return SAMPLE_FILES;
  const volume = job.volumeId === null ? undefined : volumeRow(db, job.volumeId);
  const base: SampleBase = {
    imported: wallClockFromEpoch(Date.now(), tz),
    card: volume === undefined ? (job.volumeId ?? '') : cardName(volume),
    label: volume?.label ?? undefined,
    job: job.id,
    tz,
  };
  return rows.map((row, i) => sampleOf(row, base, i + 1));
}

/** Runs the type's connection test on a throwaway instance; any failure is a not-ok result. */
async function runPluginTest(plugins: PluginRegistry, body: PluginTestBody): Promise<TestResult> {
  const { kind, type, config } = PluginTestBodySchema.parse(body);
  const t = plugins.get(kind, type);
  if (t === undefined || t.pluginKind === 'transformer') throw new NotFoundError(`Unknown ${kind} type "${type}"`);
  const parsed = t.config.safeParse(config);
  if (!parsed.success) throw new ValidationError(fieldErrors(parsed.error.issues, 'config'));
  try {
    const instance = t.create('test', parsed.data);
    if (!instance.test) return { ok: false, message: NO_TEST };
    return await instance.test();
  } catch (e) {
    return { ok: false, message: messageOf(e) };
  }
}

export function makeCommands(deps: CommandDeps): WorkerCommands {
  const { db, devices, queue, settings } = deps;
  return {
    async import(deviceId, body) {
      const { exporters } = ImportCommandSchema.parse(body);
      const device = devices.require(deviceId);
      // A camera another program holds may have no row yet, and a job needs one (R162).
      if (device.info.busy === true) throw new ConflictError(CAMERA_BUSY_MESSAGE);
      // The add-time gate is still opening and checking the card; it decides first.
      if (device.state === 'detected') throw new ConflictError('Card is still being detected');
      if (device.state === 'importing') throw new ConflictError('Import in progress');
      // The row decides: a re-evaluation leaves a finished card's state alone, so a flag patched
      // since shows only there.
      if (volumeRow(db, deviceId)?.ignored) throw new ConflictError('Card is ignored');
      // Still shown ignored while its row is not: its gate is unmounting it and opens it again next.
      if (device.state === 'ignored') throw new ConflictError('Card is still being detected');
      const jobId = await queue.enqueue(deviceId, 'manual', { exporters });
      // The card tracks auto imports by itself; tracking this one too fails it if the card is pulled.
      devices.jobStarted(deviceId, jobId);
      return { job_id: jobId };
    },

    unmount: (deviceId) => devices.unmount(deviceId),

    cancel: (jobId) => queue.cancel(jobId),

    async retry(jobId) {
      return { job_id: await requestRetry({ db, devices, queue }, jobId) };
    },

    async patchVolume(id, patch) {
      const p = VolumePatchSchema.parse(patch);
      const row = volumeRow(db, id);
      if (row === undefined) throw new NotFoundError(`Unknown card ${id}`);
      const rules = patchedRules(parseRules(row.rules), p);
      // Only rules this patch brings are checked: stale ones must not block a rename or an ignore.
      if (p.rules && rules !== null) {
        const app = settings.get();
        const errors = [
          ...validateRules(rules, app).map((message) => ({ path: 'rules', message })),
          ...overrideErrors(rules, app, deps.plugins),
        ];
        if (errors.length > 0) throw new ValidationError(errors);
      }
      const changes = volumeChanges(p, rules);
      if (Object.keys(changes).length > 0) db.update(volumes).set(changes).where(eq(volumes.id, id)).run();
      if (!(await devices.reevaluate(id))) devices.announce(id);
      return volumeRow(db, id)!;
    },

    forgetHistory: (id) =>
      promised(() => {
        if (queue.isBusy(id)) throw new ConflictError('Import in progress');
        if (volumeRow(db, id) === undefined) throw new NotFoundError(`Unknown card ${id}`);
        // The per-instance rows go too, or the next import would still skip the files for those instances (GC7).
        const deleted = db.transaction((tx) => {
          tx.delete(importedFileExporters).where(eq(importedFileExporters.volume_id, id)).run();
          return tx.delete(importedFiles).where(eq(importedFiles.volume_id, id)).run().changes;
        });
        return { deleted };
      }),

    layoutPreview: (body) =>
      promised(() => {
        const { layout, root } = PreviewBodySchema.parse(body);
        return previewLayout(layout, previewSamples(db, deps.tz), root ?? '/');
      }),

    pluginTest: (body) => runPluginTest(deps.plugins, body),

    listDirs: (p) => listDirs(p, allowedRoots(deps.env)),

    // An rc error reaches the API as a 500, which the web's remote picker shows.
    async rcloneRemotes() {
      if (!(await rcloneInstalled())) return [];
      const rcd = deps.rcd();
      await rcd.ensure();
      return rcd.listRemotes();
    },

    clearThumbs: () => clearThumbs(db, deps.configDir),
  };
}
