import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { and, desc, eq, isNull, ne, or } from 'drizzle-orm';
import { z } from 'zod';
import { importedFileExporters, importedFiles, indexedFilesSql, jobFiles, jobs, volumes } from '@aim/core/db';
import type { Db, JobFileRow, VolumeRow } from '@aim/core/db';
import { isDropVolume } from '@aim/core/drop';
import { ImportCommandSchema, LayoutPreviewBodySchema, MarkReadBodySchema, PluginTestBodySchema } from '@aim/core/events';
import type { ImportCommand, PluginTestBody } from '@aim/core/events';
import { FolderLayoutSchema, SAMPLE_FILES, cardDirOf, previewLayout, wallClockFromEpoch, wallClockFromIso } from '@aim/core/layout';
import type { TokenContext, TreeNode, WallClock } from '@aim/core/layout';
import { mediaKindOf } from '@aim/core/media';
import { formatBytes } from '@aim/core/notifications';
import type { Platform } from '@aim/core/platform';
import { CAMERA_BUSY_MESSAGE, CAMERA_UNREACHABLE_MESSAGE } from '@aim/core/plugins';
import type { TestResult } from '@aim/core/plugins';
import { VolumePatchSchema, parseRules, resolveSettings, validateRules } from '@aim/core/rules';
import type { CardRules, VolumePatch } from '@aim/core/rules';
import { AppSettingsSchema } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import { SettingsFileCardSchema } from '@aim/core/settings-file';
import type { ItemList, SettingsFileCard } from '@aim/core/settings-file';
import { UploadManifestSchema, uploadVolumeId } from '@aim/core/upload';
import type { UploadCheck, UploadManifest, UploadOffsets } from '@aim/core/upload';
import type { Bus } from './bus.ts';
import { EJECTED_MESSAGE, UNMOUNTING_MESSAGE, showsSettling } from './devices.ts';
import type { DeviceManager } from './devices.ts';
import { ConflictError, NotFoundError, UnavailableError, ValidationError, fieldErrors, messageOf } from './errors.ts';
import type { FieldError } from '@aim/core/util';
import { rcloneInstalled } from './exporters/rclone.ts';
import { keepCameraState } from './sources/ptpip-guids.ts';
import { listDirs, pickerRoots } from './fsdirs.ts';
import type { DirListing } from './fsdirs.ts';
import { scrubUserinfo } from './http-url.ts';
import { missingPaths } from './missing-paths.ts';
import type { MissingPath } from './missing-paths.ts';
import { freeBytes } from './fsutil.ts';
import { pickInstances } from './importer/instances.ts';
import { cardName } from './importer/state.ts';
import { workRootOf } from './work-dir.ts';
import type { JobQueue } from './jobs.ts';
import { markRead } from './notifiers/inbox.ts';
import type { PluginRegistry } from './plugins/registry.ts';
import type { RcClient } from './rclone/flags.ts';
import { requestRetry } from './retry.ts';
import type { SettingsStore } from './settings-store.ts';
import { READ_ONLY_MESSAGE, checksWritable } from './sources/after-import.ts';
import type { UploadSource } from './sources/upload.ts';
import { clearThumbs } from './thumbs.ts';
import { NotReceivingError, UploadQueuedError, beforeReceiving } from './uploads/errors.ts';
import { classifyManifest } from './uploads/manifest.ts';
import type { UploadRegistry } from './uploads/registry.ts';
import type { ChunkAnswer, ChunkRange } from './uploads/types.ts';

/**
 * Everything the API can ask the worker to do. Bodies arrive as the client sent them and each
 * command parses its own with the core schemas, so a ZodError (400) comes from here. Other
 * failures are ConflictError (409), NotFoundError (404), ForbiddenError (403) and
 * ValidationError (400 `{ errors }`).
 */
export interface WorkerCommands {
  import(deviceId: string, body: ImportCommand): Promise<{ job_id: number }>;
  /** ConflictError for a card whose source is not `removable` (a drop folder or an upload has nothing to unmount) and while importing. */
  unmount(deviceId: string): Promise<void>;
  cancel(jobId: number): Promise<void>;
  retry(jobId: number): Promise<{ job_id: number }>;
  /**
   * Unknown exporters or transforms, an override key the exporter's type does not offer, or
   * an override value its config schema refuses, in new rules → ValidationError;
   * `clock_offset` is stored inside the rules.
   */
  patchVolume(id: string, patch: VolumePatch): Promise<VolumeRow>;
  /**
   * Several cards at once, from a settings file. Each card's rules are checked against `input.settings`, the document as it will be after the
   * load (not the loaded one): the rules' own check, the exporter overrides and the after-import rule, as `patchVolume` checks them. A trial
   * writes nothing. Otherwise, when no card has an error, one transaction writes them all: a new row gets the id, nickname, ignored flag,
   * rules, label, vendor, model, file system and size, and no first-seen or last-seen time; a known row gets its nickname, ignored flag and
   * rules replaced and nothing else. Each connected card is then judged again. With any error nothing is written (`written` false) and every
   * card's errors are given, in the order sent. A body that does not parse is a ZodError (400).
   */
  importCards(input: ImportCardsInput): Promise<ImportCardsAnswer>;
  /**
   * The folder and file fields of the document (by the marks in each type's schema, and the script exporter's `script`) whose local path is not
   * on this machine. A remote value (`s3:`, `https://…`) and a network folder (`\\\\server\\share`, `//server/share`) are never looked up or reported. With
   * `only` just those items are looked at, never the others. A body that does not parse is a ZodError (400).
   */
  missingPaths(settings: AppSettings, only?: ReadonlyArray<{ list: ItemList; id: string }>): Promise<MissingPath[]>;
  /**
   * Forgets the card's dedupe index, and a drop folder's stored fingerprint, so its next job
   * imports it in full; ConflictError while a job for it is queued or running.
   */
  forgetHistory(id: string): Promise<{ deleted: number }>;
  /**
   * Removes the card's record (nickname, rules, drop fingerprint, history floor) and its import
   * history; its jobs and notifications stay, labelled by the raw id. ConflictError while a job
   * for it is queued or running, and while the card is present in any state (a drop folder: its
   * folder must go first); NotFoundError for a card with no record. Plugging it in again starts
   * a fresh record.
   */
  deleteVolume(id: string): Promise<{ deleted: { files: number } }>;
  /**
   * Marks notifications read: the body's `ids`, or everything up to its `up_to`; a
   * ZodError (400) for anything else. Answers how many are unread now and puts
   * `notifications_read` on the bus.
   */
  markNotificationsRead(body: unknown): Promise<{ unread: number }>;
  /** Samples: the last successful job's first files, else the built-in SAMPLE_FILES. */
  layoutPreview(body: { layout: unknown; root?: string }): Promise<{ paths: string[]; tree: TreeNode }>;
  pluginTest(body: PluginTestBody): Promise<TestResult>;
  listDirs(path: string | undefined): Promise<DirListing>;
  /** The remotes in rclone.conf (starting rcd); none when rclone is not installed. */
  rcloneRemotes(): Promise<string[]>;
  /** Removes every thumbnail and marks every file as having none. */
  clearThumbs(): Promise<void>;
  /**
   * Classifies an upload manifest against its card's history and creates nothing: no job, card,
   * device or registry entry. The instances are the manifest's `exporters` among the
   * enabled ones, else every enabled one, after the card's rules when the card exists.
   * ConflictError when the card is ignored.
   */
  checkUpload(body: unknown): Promise<UploadCheck>;
  /**
   * Starts an upload from the same manifest, classified again: the card's row and device,
   * then its job. An existing card keeps its stored label. ConflictError when the card is
   * ignored, while it has an upload running or when the work dir cannot
   * hold the bytes to send.
   */
  createUpload(body: unknown): Promise<{ job_id: number; send: number[] }>;
  /** Each wanted file's received offset, for a resuming browser; NotFoundError once the job ended. */
  uploadOffsets(jobId: number): Promise<UploadOffsets>;
  /**
   * Appends one chunk of file `n`: ChunkRangeError (416) when it does not continue the file,
   * TooLargeError (413), ConflictError (409; an UploadQueuedError while the job has not reached
   * `receiving`), NotFoundError (404) once the job ended.
   */
  uploadChunk(jobId: number, n: number, range: ChunkRange, body: Readable): Promise<ChunkAnswer>;
  /** Goes on with what has arrived: the files not received fail `not_received`. */
  finishUpload(jobId: number): Promise<void>;
}

/** What `importCards` takes: the cards of a settings file, the document as it will be after the load, and whether this is only a check. */
export interface ImportCardsInput {
  cards: SettingsFileCard[];
  settings: AppSettings;
  trial: boolean;
}

/** `written` is true only when the cards were written; each card's errors are `{ path, message }` as `patchVolume`'s. */
export interface ImportCardsAnswer {
  written: boolean;
  cards: Array<{ id: string; errors: FieldError[] }>;
}

const ImportCardsBodySchema = z.object({ cards: z.array(SettingsFileCardSchema), settings: AppSettingsSchema, trial: z.boolean() });

export interface CommandDeps {
  db: Db;
  devices: DeviceManager;
  queue: JobQueue;
  settings: SettingsStore;
  plugins: PluginRegistry;
  /** Where `notifications_read` goes. */
  bus: Bus;
  configDir: string;
  env: NodeJS.ProcessEnv;
  /** The worker's operating system, for the roots and the picker; this machine's when omitted. */
  platform?: Platform;
  /** Zone for the samples' mtime and import wall clocks (process zone when omitted). */
  tz?: string;
  /** The worker's shared rclone rcd. */
  rcd: () => RcClient;
  /** The browser uploads in progress. */
  uploads: UploadRegistry;
  /** The source an upload's card is attached with: the one the device manager polls. */
  uploadSource: UploadSource;
  /** Bytes free where the work dir is, checked when an upload is created. Default: the filesystem's (`statfs`). */
  freeBytes?: (dir: string) => Promise<number>;
}

/** How many of the last successful job's files the layout preview renders. */
const PREVIEW_SAMPLES = 40;
const NO_TEST = 'No connection test for this type';
/** One upload per card at a time. */
const UPLOAD_RUNNING = 'An upload from this device is already running';
/** Deleting a card that is present: a drop folder is a card for as long as its folder exists. */
const CARD_PRESENT = 'Unplug it first';
const DROP_PRESENT = 'Remove or disable its folder first';
/** An ignored card takes no upload: the check says so, and so does the create. */
const UPLOAD_IGNORED = 'This device is ignored. Un-ignore it on Cards.';
/** An upload card's model, and its device's message until its job starts. */
const UPLOAD_MODEL = 'Upload';
/** What an unmount of a drop folder answers. */
const NOTHING_TO_UNMOUNT = 'Nothing to unmount';

const PreviewBodySchema = LayoutPreviewBodySchema.extend({ layout: FolderLayoutSchema });

/** Runs the synchronous `fn` a microtask later, as a promise: its throw becomes a rejection. (`promised()` of `@aim/core/util` runs it at the call.) */
function afterTick<T>(fn: () => T): Promise<T> {
  return Promise.resolve().then(fn);
}

const volumeRow = (db: Db, id: string): VolumeRow | undefined =>
  db.select().from(volumes).where(eq(volumes.id, id)).get();

/**
 * How many files the card's dedupe index holds, as the Cards page counts them (a file recognised under a second time, is one file,
 * not two rows; a file only some instances covered counts too). Asked BEFORE the card's `imported_file_exporters` rows are deleted: the
 * answer of Forget history and Delete card is the number the page showed.
 */
/** How much of rclone's own words a 503 of `/rclone/remotes` carries. */
const RCLONE_ERROR_CHARS = 500;

function indexedFiles(db: Db, id: string): number {
  const row = db.sqlite.prepare(`SELECT (${indexedFilesSql('@id', true)}) AS n`).get({ id }) as { n: number };
  return row.n;
}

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
 * The card's `after_import` rule: it belongs to a drop folder card only, and `move` or
 * `delete` needs a folder that can be written to. The check runs while the card is connected, as the
 * source knows its folder; a rule for a card that is absent is accepted, and a folder that is read-only
 * when it next ends a job fails that step with one warn line and leaves the files.
 */
async function afterImportErrors(rules: CardRules, id: string, devices: DeviceManager): Promise<FieldError[]> {
  if (rules.after_import === undefined) return [];
  if (!isDropVolume(id)) return [{ path: 'rules', message: 'After import applies to drop folder cards only' }];
  if (rules.after_import === 'keep') return [];
  const source = devices.get(id)?.entry.source;
  if (source === undefined || !checksWritable(source) || (await source.isWritable())) return [];
  return [{ path: 'rules', message: READ_ONLY_MESSAGE }];
}

/**
 * Each exporter override merged onto its instance's stored config and checked with the type's
 * config schema, as Settings checks an instance. An issue on a key the override does not
 * set is the instance's (Settings reports it), not the card's. An instance whose type no plugin
 * provides cannot be checked, so its override is refused.
 */
async function overrideErrors(rules: CardRules, app: AppSettings, plugins: PluginRegistry): Promise<FieldError[]> {
  const checks = Object.entries(rules.exporter_overrides ?? {}).map(async ([id, override]): Promise<FieldError[]> => {
    const instance = app.exporters.find((e) => e.id === id);
    if (instance === undefined) return []; // validateRules names it
    const at = `rules.exporter_overrides.${id}`;
    const result = await plugins.validateInstanceConfig('exporter', instance.type, { ...instance.config, ...override });
    if (result === 'unknown_type') return [{ path: at, message: `Unknown exporter type "${instance.type}"` }];
    return result
      .filter((issue) => Object.hasOwn(override, issue.path.split('.')[0] ?? ''))
      .map((issue) => ({ path: `${at}.${issue.path}`, message: issue.message }));
  });
  return (await Promise.all(checks)).flat();
}

/** A card's rules as they are stored: the text, or none when nothing is set in them. */
function storedRules(rules: CardRules | null): string | null {
  return rules !== null && Object.values(rules).some((v) => v !== undefined) ? JSON.stringify(rules) : null;
}

/** What is wrong with a card's rules under `app`, the document it will be in: the three checks `patchVolume` makes. */
async function cardErrors(card: SettingsFileCard, app: AppSettings, deps: CommandDeps): Promise<FieldError[]> {
  const { rules } = card;
  if (rules === null) return [];
  return [
    ...validateRules(rules, app).map((message) => ({ path: 'rules', message })),
    ...(await overrideErrors(rules, app, deps.plugins)),
    ...(await afterImportErrors(rules, card.id, deps.devices)),
  ];
}

/**
 * Writes the cards in one transaction. A card with no row gets one: no first-seen and no last-seen time, so the Cards page shows it as not seen
 * here yet and its first plug-in sets them. A card with a row has its nickname, ignored flag and rules replaced and nothing else.
 */
function writeCards(db: Db, cards: SettingsFileCard[]): void {
  db.transaction((tx) => {
    for (const card of cards) {
      const own = { nickname: card.nickname === '' ? null : card.nickname, ignored: Number(card.ignored), rules: storedRules(card.rules) };
      if (tx.select({ id: volumes.id }).from(volumes).where(eq(volumes.id, card.id)).get() === undefined) {
        const { id, label, vendor, model, fstype, size } = card;
        tx.insert(volumes).values({ id, label, vendor, model, fstype, size, ...own }).run();
      } else {
        tx.update(volumes).set(own).where(eq(volumes.id, card.id)).run();
      }
    }
  });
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
    cardPath: cardDirOf(relpath),
    kind: mediaKindOf(relpath),
    seq,
  };
}

/** The last successful job's first media files (ignored ones and support files left out, 511) as token contexts, else SAMPLE_FILES. */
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
    .where(and(eq(jobFiles.job_id, job.id), ne(jobFiles.status, 'ignored'), or(isNull(jobFiles.support), ne(jobFiles.support, 1)), or(isNull(jobFiles.reason), ne(jobFiles.reason, 'support'))))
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
  if (t === undefined || t.pluginKind === 'transformer' || t.pluginKind === 'source') throw new NotFoundError(`Unknown ${kind} type "${type}"`);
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

/**
 * The manifest's card and its classification against that card's history; nothing is written. An ignored card is refused. The instances are picked as the job will pick them
 * (`mountPhase`): the card's rules, then the manifest's `exporters` among the enabled instances.
 * `manifest` is the one given with the card named by its stored label when the card exists:
 * the manifest's `card.name` names only a new card, so the registry entry, the polled device, the
 * attach and the row all carry one name.
 */
function classifyUpload(db: Db, app: AppSettings, given: UploadManifest): { volumeId: string; manifest: UploadManifest; check: UploadCheck } {
  const volumeId = uploadVolumeId(given.card.id);
  const row = volumeRow(db, volumeId);
  if (row?.ignored) throw new ConflictError(UPLOAD_IGNORED);
  const manifest = { ...given, card: { ...given.card, name: row?.label ?? given.card.name } };
  const resolved = resolveSettings(app, parseRules(row?.rules));
  // The instances the job will pick (`pickInstances`), so the check and the job agree on what the manifest means.
  const instances = pickInstances(resolved.exporters, manifest.exporters).map((i) => i.id);
  return { volumeId, manifest, check: classifyManifest(db, volumeId, manifest.files, resolved.extensions, instances) };
}

/** ConflictError when the work dir's filesystem cannot hold the bytes to send. */
async function ensureWorkSpace(deps: CommandDeps, need: number): Promise<void> {
  const workDir = workRootOf(deps.configDir);
  // A worker that has run no job yet may have no work dir to ask about.
  await mkdir(workDir, { recursive: true });
  const free = await (deps.freeBytes ?? freeBytes)(workDir);
  if (free < need) throw new ConflictError(`Not enough free space for this upload: need ${formatBytes(need)}, ${formatBytes(free)} free`);
}

/**
 * The create sequence after its checks: the registry entry, then the card's row and device,
 * in one synchronous stretch (a poll in between would find the entry and add the device itself),
 * then the job. A failed attach or enqueue undoes what came before it: no entry without a device,
 * no device without a job.
 */
async function startUpload(deps: CommandDeps, volumeId: string, manifest: UploadManifest, send: number[]): Promise<number> {
  const { devices, uploads } = deps;
  uploads.register(volumeId, manifest, send);
  try {
    const { kind: sourceKind, instance: sourceInstance } = deps.uploadSource;
    const info = { id: volumeId, sourceKind, sourceInstance, label: manifest.card.name, model: UPLOAD_MODEL, fstype: 'upload' };
    devices.attach(info, deps.uploadSource, UPLOAD_MODEL);
  } catch (e) {
    uploads.unregister(volumeId);
    throw e;
  }
  try {
    return await deps.queue.enqueue(volumeId, 'manual', { exporters: manifest.exporters });
  } catch (e) {
    uploads.unregister(volumeId);
    // An upload's device leaves the dashboard when its job ends; this one's job never began.
    await devices.jobFinished(volumeId, 'failed');
    throw e;
  }
}

export function makeCommands(deps: CommandDeps): WorkerCommands {
  const { db, devices, queue, settings, uploads } = deps;
  return {
    async import(deviceId, body) {
      const { exporters } = ImportCommandSchema.parse(body);
      const device = devices.require(deviceId);
      // An ejected card is no longer in its reader: it starts no job.
      if (device.state === 'ejected') throw new ConflictError(EJECTED_MESSAGE);
      if (device.ejecting === true) throw new ConflictError(UNMOUNTING_MESSAGE);
      // A camera another program holds may have no row yet, and a job needs one.
      // A held camera says what holds it when it knows (`problem`), else the default words.
      if (device.info.busy === true) throw new ConflictError(device.info.problem ?? CAMERA_BUSY_MESSAGE);
      if (device.info.unreachable === true) throw new ConflictError(CAMERA_UNREACHABLE_MESSAGE);
      // The add-time gate is still opening and checking the card; it decides first. A drop folder
      // still settling is no gate's: Import ▾ then imports it at once (spec: Drop source).
      if (device.state === 'detected' && !showsSettling(device)) throw new ConflictError('Card is still being detected');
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

    async unmount(deviceId) {
      // A drop folder is read in place, never mounted: an unmount would only mark it "Unmounted".
      if (!devices.require(deviceId).entry.capabilities.removable) throw new ConflictError(NOTHING_TO_UNMOUNT);
      await devices.unmount(deviceId);
    },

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
          ...(await overrideErrors(rules, app, deps.plugins)),
          ...(await afterImportErrors(rules, id, devices)),
        ];
        if (errors.length > 0) throw new ValidationError(errors);
      }
      const changes = volumeChanges(p, rules);
      if (Object.keys(changes).length > 0) db.update(volumes).set(changes).where(eq(volumes.id, id)).run();
      if (!(await devices.reevaluate(id))) devices.announce(id);
      return volumeRow(db, id)!;
    },

    async importCards(input) {
      const { cards, settings: app, trial } = ImportCardsBodySchema.parse(input);
      const answered = await Promise.all(cards.map(async (card) => ({ id: card.id, errors: await cardErrors(card, app, deps) })));
      if (trial || answered.some((c) => c.errors.length > 0)) return { written: false, cards: answered };
      writeCards(db, cards);
      // As a patch does: a connected card is judged again, and shown again when that changed nothing it shows (its nickname).
      await Promise.all(
        cards
          .filter((card) => devices.get(card.id) !== undefined)
          .map(async (card) => {
            if (!(await devices.reevaluate(card.id))) devices.announce(card.id);
          }),
      );
      return { written: true, cards: answered };
    },

    missingPaths: (given, only) => missingPaths(AppSettingsSchema.parse(given), deps.plugins, deps.env, undefined, only === undefined ? undefined : new Set(only.map((one) => `${one.list}:${one.id}`))),

    forgetHistory: (id) =>
      afterTick(() => {
        if (queue.isBusy(id)) throw new ConflictError('Import in progress');
        const card = volumeRow(db, id);
        if (card === undefined) throw new NotFoundError(`Unknown card ${id}`);
        // The per-instance rows go too, or the next import would still skip the files for those instances.
        // So does a drop folder's stored fingerprint, or it would stay "Imported". The card's
        // newest job becomes the history floor, so the ignored files its jobs listed are listed again.
        const deleted = db.transaction((tx) => {
          const files = indexedFiles(db, id);
          tx.delete(importedFileExporters).where(eq(importedFileExporters.volume_id, id)).run();
          const newest = tx.select({ id: jobs.id }).from(jobs).where(eq(jobs.volume_id, id)).orderBy(desc(jobs.id)).limit(1).get();
          tx.update(volumes)
            .set({ source_state: keepCameraState(card.source_state), ...(newest === undefined ? {} : { history_floor: newest.id }) })
            .where(eq(volumes.id, id))
            .run();
          tx.delete(importedFiles).where(eq(importedFiles.volume_id, id)).run();
          return files;
        });
        devices.forgetDrop(id);
        return { deleted };
      }),

    deleteVolume: (id) =>
      afterTick(() => {
        if (queue.isBusy(id)) throw new ConflictError('Import in progress');
        if (devices.get(id) !== undefined) throw new ConflictError(isDropVolume(id) ? DROP_PRESENT : CARD_PRESENT);
        if (volumeRow(db, id) === undefined) throw new NotFoundError(`Unknown card ${id}`);
        // One transaction, children first. The jobs stay: a job is history, not the card's, and
        // migration 0013 took the foreign key off `jobs.volume_id` so the row can go.
        const files = db.transaction((tx) => {
          const deleted = indexedFiles(db, id);
          tx.delete(importedFileExporters).where(eq(importedFileExporters.volume_id, id)).run();
          tx.delete(importedFiles).where(eq(importedFiles.volume_id, id)).run();
          tx.delete(volumes).where(eq(volumes.id, id)).run();
          return deleted;
        });
        // `unregister` is a no-op today: an upload card is registered only while its upload runs, which
        // `isBusy` refused above. It stays so the registry's memory entry goes with the row should that
        // ever change. No `forgetDrop`: a drop card in the device map was refused as present, and the
        // fingerprint lived in the row just deleted.
        deps.uploads.unregister(id);
        return { deleted: { files } };
      }),

    markNotificationsRead: (body) =>
      afterTick(() => {
        const result = markRead(db, MarkReadBodySchema.parse(body), new Date());
        deps.bus.emit({ type: 'notifications_read', unread: result.unread });
        return result;
      }),

    layoutPreview: (body) =>
      afterTick(() => {
        const { layout, root } = PreviewBodySchema.parse(body);
        return previewLayout(layout, previewSamples(db, deps.tz), root ?? '/');
      }),

    pluginTest: (body) => runPluginTest(deps.plugins, body),

    listDirs: async (p) => listDirs(p, await pickerRoots(deps.env, deps.platform), deps.platform, deps.env),

    // An rc error reaches the API as a 500, which the web's remote picker shows.
    async rcloneRemotes() {
      if (!(await rcloneInstalled())) return [];
      const rcd = deps.rcd();
      try {
        await rcd.ensure();
        return await rcd.listRemotes();
      } catch (e) {
        // rclone would not start or did not answer: its own words (the address, its last error lines) reach the page, as a 503 and not "Internal error".
        // What reaches the browser is rclone's own text, which can repeat an address with `user:pass@` in it, and is bounded: the arguments of its
        // start hold no credential by design, its stderr is rclone's. `scrubUserinfo` is the repo's means for an address in a text.
        throw new UnavailableError(scrubUserinfo(messageOf(e)).slice(0, RCLONE_ERROR_CHARS));
      }
    },

    clearThumbs: () => clearThumbs(db, deps.configDir),

    checkUpload: (body) => afterTick(() => classifyUpload(db, settings.get(), UploadManifestSchema.parse(body)).check),

    async createUpload(body) {
      const { volumeId, manifest, check } = classifyUpload(db, settings.get(), UploadManifestSchema.parse(body));
      // Two tabs uploading as the same card.
      if (uploads.entries().some((e) => e.volumeId === volumeId) || queue.isBusy(volumeId)) {
        throw new ConflictError(UPLOAD_RUNNING);
      }
      // The only wait before the job is queued, so it comes before the registry entry.
      await ensureWorkSpace(deps, check.bytes_to_send);
      const jobId = await startUpload(deps, volumeId, manifest, check.send);
      devices.jobStarted(volumeId, jobId);
      uploads.bind(volumeId, jobId);
      return { job_id: jobId, send: check.send };
    },

    uploadOffsets: (jobId) => afterTick(() => uploads.offsets(jobId)),

    async uploadChunk(jobId, n, range, body) {
      try {
        return await uploads.appendChunk(jobId, n, range, body);
      } catch (e) {
        // Not receiving yet (queued, mounting or scanning): the browser keeps polling (409 `queued`).
        const queued = e instanceof NotReceivingError && beforeReceiving(queue.view(jobId));
        throw queued ? new UploadQueuedError() : e;
      }
    },

    finishUpload: (jobId) => afterTick(() => uploads.finish(jobId)),
  };
}
