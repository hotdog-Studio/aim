import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { exportResults, jobFiles, jobs, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { JobStatus } from '@aim/core/events';
import { wallClockFromEpoch, wallClockToIso } from '@aim/core/layout';
import { extOf } from '@aim/core/media';
import { formatBytes } from '@aim/core/notifications';
import type { Materialized, MediaFile, SourceFile, SourceSession } from '@aim/core/plugins';
import { parseRules, resolveSettings, snapshotSettings } from '@aim/core/rules';
import type { PluginSchemaLookup, ResolvedSettings, SettingsSnapshot } from '@aim/core/rules';
import { jobLogger } from './context.ts';
import { readDates } from './dates.ts';
import type { FileDates } from './dates.ts';
import { messageOf } from './errors.ts';
import { freeBytes, WORK_RESERVE_BYTES } from './fsutil.ts';
import { duplicatesPhase } from './importer/duplicates.ts';
import { bytesOf, exportPhase, exportSourceOf, jobContext, sidecarCounter } from './importer/export.ts';
import { finishPhase } from './importer/finish.ts';
import { pickInstances } from './importer/instances.ts';
import { Landing, keepersOf } from './importer/landing.ts';
import { JobProgress, transformPassBytes } from './importer/progress.ts';
import { retriedGroupWarnings } from './importer/regroup.ts';
import { estimateOutputBytes } from './importer/space.ts';
import { countedFiles, instanceIdsFor, isSupport, keepSidecarSources, landed, leftSupportLine, markReadError, notifyJob, setPhase, updateJob } from './importer/state.ts';
import { isEssentialSidecar } from './scan-pairing.ts';
import { instancesCopyingAll, instancesLeavingSupport, instancesTaking, skipUntaken } from './importer/takes.ts';
import type { ImportDeps, JobState, MountedCard, PendingFile } from './importer/state.ts';
import { workDirOf } from './work-dir.ts';
import type { CancelToken, QueuedJob } from './jobs.ts';
import type { PluginRegistry } from './plugins/registry.ts';
import { failedResult, planRetry, retryInstances, retryInventory } from './retry.ts';
import { ContentHashes, dedupeKey, loadImportedHashes, loadImportedIndex, loadImportedRows, loadListedIgnored, scanVolume } from './scan.ts';
import type { ScannedFile } from './scan.ts';
import { loadShiftIndex, recordShifted } from './scan-shift.ts';
import type { ShiftedFile } from './scan-shift.ts';
import { ignoredAfterImport } from './sources/after-import.ts';
import { UploadSession, placeBesideClip } from './sources/upload.ts';
import { unpairAmbiguous } from './uploads/manifest.ts';
import { runTransforms } from './transforms/stage.ts';
import type { MergedMember } from './transforms/stage.ts';
import { NOT_RECEIVED } from './uploads/upload.ts';

export type { ImportDeps } from './importer/state.ts';

/** Files per `readDates` call, so a cancel is seen between batches. */
const DATE_BATCH = 64;

/** `localPath` is also the file's `sourcePath`: its sidecars stay beside it when an exporter moves `path`. */
export function buildMediaFile(s: ScannedFile, d: FileDates, localPath: string, rowId: number): MediaFile {
  const file: MediaFile = {
    path: localPath,
    sourcePath: localPath,
    relpath: s.relpath,
    size: s.size,
    mtime: s.mtime,
    kind: s.kind,
    fileRowId: rowId,
  };
  if (d.taken !== undefined) {
    file.taken = d.taken;
    file.taken_at = wallClockToIso(d.taken);
  }
  if (d.camera !== undefined) file.camera = d.camera;
  if (d.make !== undefined) file.make = d.make;
  if (d.body !== undefined) file.body = d.body;
  if (d.bracket !== undefined) file.bracket = d.bracket;
  if (s.sidecars.length > 0) file.sidecars = [...s.sidecars];
  if (s.cameraProxy !== undefined) file.cameraProxy = s.cameraProxy;
  if (s.support !== undefined) file.support = true;
  return file;
}

/** The secret-masked settings snapshot, each config masked with its plugin type's schema. */
function snapshotOf(plugins: PluginRegistry, resolved: ResolvedSettings): string {
  // An unknown type or one whose schema cannot be rendered has none: masked as if unknown, every string leaf.
  const schemaFor: PluginSchemaLookup = (kind, typeId) => plugins.schemaOf(kind, typeId);
  return JSON.stringify(snapshotSettings(resolved, schemaFor));
}

/**
 * Over PTP/MTP "Only camera folders" applies only when the camera's store holds a known camera root: a store without one
 * (Sony's MTP view lists date folders) is read whole, as with the rule off. Only a rule that is on is asked about, so a camera
 * with it off is not listed for this; a session that does not answer (a card in a reader) keeps the rule.
 */
async function ruleForStore(resolved: ResolvedSettings, session: SourceSession, cameraFolders: boolean): Promise<ResolvedSettings> {
  if (!cameraFolders || !resolved.general.require_dcim || session.cameraRootsPresent === undefined) return resolved;
  if (await session.cameraRootsPresent()) return resolved;
  return { ...resolved, general: { ...resolved.general, require_dcim: false } };
}

/** Whether job `jobId` read its card with "Only camera folders" off: its settings snapshot holds the rule it ran with. */
function ruleWasOff(db: Db, jobId: number): boolean {
  const snapshot = db.select({ json: jobs.settings_snapshot }).from(jobs).where(eq(jobs.id, jobId)).get()?.json;
  if (snapshot === null || snapshot === undefined) return false;
  try {
    return (JSON.parse(snapshot) as Partial<SettingsSnapshot>).general?.require_dcim === false;
  } catch {
    return false;
  }
}

/** `resolved` with "Only camera folders" off, for one job. */
const withoutCameraRule = (resolved: ResolvedSettings): ResolvedSettings => ({ ...resolved, general: { ...resolved.general, require_dcim: false } });

/**
 * A Retry reads the card as the job it retries did: the files it plans are that job's, whatever the rule says now. Decided
 * before the card is opened, from the retried job's settings snapshot.
 */
function retryRule(st: JobState, resolved: ResolvedSettings): ResolvedSettings {
  const { job, deps } = st;
  if (!resolved.general.require_dcim || job.retryOf === undefined || !ruleWasOff(deps.db, job.retryOf)) return resolved;
  st.log('info', `Camera-folders rule off for this retry, as it was for job #${job.retryOf}`);
  return withoutCameraRule(resolved);
}

/**
 * Decided at job start from the open session: a MANUAL Import (not a Retry) of a card whose source has camera
 * folders but which holds none is the one-off way past "Only camera folders": that job scans the whole card with the rule off, and its
 * settings snapshot and log say so. An automatic job, a card with camera folders and the card's own rules keep the rule; a session
 * that cannot answer keeps it too. Asked here, not taken from the Dashboard state at the click, so every manual Import of the card
 * (a second one after the first ended, one after a failed first job) reads it the same way.
 */
async function manualRule(st: JobState, resolved: ResolvedSettings, session: SourceSession, cameraFolders: boolean, camera: boolean): Promise<ResolvedSettings> {
  const { job } = st;
  // A camera answers true to `hasCameraFolders` always and is held to its store's roots by `ruleForStore`: it is not listed a second time here.
  if (!cameraFolders || camera || job.trigger !== 'manual' || job.retryOf !== undefined || !resolved.general.require_dcim) return resolved;
  try {
    if (await session.hasCameraFolders()) return resolved;
    // A root that cannot be read is no answer: `hasCameraFolders` reports it as "none", and the rule stays.
    if (session.root !== undefined) await readdir(session.root);
  } catch {
    return resolved;
  }
  st.log('info', 'Camera-folders rule off for this manual import');
  const off = withoutCameraRule(resolved);
  updateJob(st, { settings_snapshot: snapshotOf(st.deps.plugins, off) });
  return off;
}

async function mountPhase(st: JobState): Promise<MountedCard> {
  const { deps, job } = st;
  deps.devices.jobStarted(job.volumeId, job.id);
  setPhase(st, 'mounting');
  st.log('info', `Import of ${job.volumeId} started (${job.trigger})`);
  const volume = deps.db.select().from(volumes).where(eq(volumes.id, job.volumeId)).get();
  if (volume === undefined) throw new Error(`Unknown card ${job.volumeId}`);
  const app = deps.settings.get();
  const resolved = retryRule(st, resolveSettings(app, parseRules(volume.rules)));
  // A retry plans again from its original job, whose rows are the source of truth.
  const retry = job.retryOf === undefined ? undefined : planRetry(deps.db, job.retryOf, app);
  const picked = pickInstances(resolved.exporters, job.exporters, (line) => st.log('warn', line));
  const instances = retry === undefined ? picked : retryInstances(st, picked, retry);
  updateJob(st, {
    settings_snapshot: snapshotOf(deps.plugins, resolved),
    exporters: JSON.stringify(instances.map((i) => i.id)),
  });
  if (retry?.files.length === 0) throw new Error('Nothing to retry');
  if (instances.length === 0) throw new Error('No exporters enabled');
  const session = await deps.devices.openSession(job.volumeId);
  // SHA-1 only when an enabled instance's type reads it; the Folder exporter hashes it beside the xxh128 over bytes it streams anyway.
  const wantSha1 = instances.some((i) => deps.plugins.exporters.get(i.type)?.wantsSha1 === true);
  // Only a source that has camera folders is held to them: a drop folder, an upload or a drop-in source that says otherwise is scanned whole.
  const capabilities = deps.devices.get(job.volumeId)?.entry.capabilities;
  const cameraFolders = capabilities?.cameraFolders === true;
  // A drop folder card tells its exporters the policy for its originals: a Folder exporter renames them into place when they are moved or deleted anyway.
  // While a settings repair has dropped a destination the policy told is keep, and the step holds.
  const entry = deps.devices.get(job.volumeId)?.entry;
  const rules = parseRules(volume.rules);
  const source = exportSourceOf(entry, rules, deps.settings.droppedDestinations().length > 0);
  // The after-import step is the drop folder's alone: a stored move or delete on any other source is ignored, said once for the job.
  const ignored = ignoredAfterImport(entry, rules);
  if (ignored !== undefined) st.log('warn', `This card's stored after-import rule (${ignored}) is ignored: only a drop folder can move or delete its files after an import, so the files stay on the card`);
  const ruled = await manualRule(st, resolved, session, cameraFolders, capabilities?.camera === true);
  return { volume, resolved: await ruleForStore(ruled, session, cameraFolders), session, cameraFolders, instances, wantSha1, source, retry };
}

/** One `job_files` row per listed file: the job's full inventory of the card. */
function inventoryRow(jobId: number, s: ScannedFile) {
  const base = { job_id: jobId, relpath: s.relpath, size: s.size, mtime: s.mtime };
  const c = s.classification;
  switch (c.status) {
    case 'pending':
      return { ...base, status: 'pending' };
    case 'ignored':
      // A support file carries its marker from the start, so a crash recovery never takes it for a photo.
      return { ...base, status: 'ignored', reason: c.reason, ...(s.support === undefined ? {} : { support: 1 }) };
    case 'skipped':
      return {
        ...base,
        status: 'skipped',
        reason: c.reason,
        previous_job_id: c.reason === 'already_imported' && c.previousJobId > 0 ? c.previousJobId : null,
        // The bytes of a renamed copy the scan proved by content: the after-import step looks for a file with them that landed.
        checksum: s.contentSum ?? s.knownSum ?? null,
      };
    case 'failed':
      return { ...base, status: 'failed', reason: c.reason, error: c.error };
  }
}

function insertInventory(db: Db, jobId: number, scanned: ScannedFile[]): Array<{ s: ScannedFile; rowId: number }> {
  return db.transaction((tx) =>
    scanned.map((s) => ({ s, rowId: tx.insert(jobFiles).values(inventoryRow(jobId, s)).returning({ id: jobFiles.id }).get().id })),
  );
}

/**
 * Each listed file counted once: new, re-run for exporters without a record of it, skipped,
 * ignored or unreadable. "For new exporters" also counts a file whose records are all for
 * instances outside this job: the job's instances are new to it.
 */
function scanSummary(scanned: ScannedFile[], pending: PendingFile[]): string {
  const count = (status: string) => scanned.filter((s) => s.classification.status === status).length;
  const untaken = scanned.filter((s) => s.classification.status === 'skipped' && s.classification.reason === 'not_taken').length;
  const notTaken = untaken > 0 ? `, ${untaken} not taken by any exporter` : '';
  const files = countedFiles(pending);
  const known = files.filter((p) => p.only !== undefined).length;
  const forNew = known > 0 ? `, ${known} for new exporters` : '';
  const support = pending.length - files.length;
  const supportNote = support > 0 ? `, ${support} support files to copy` : '';
  return (
    `Scanned ${scanned.length} files: ${files.length - known} new${forNew}, ${count('skipped') - untaken} already imported${notTaken}, ` +
    `${count('ignored')} ignored${supportNote}, ${count('failed')} unreadable`
  );
}

/**
 * The files that get a row: every one listed, except in a drop folder, whose job lists only the
 * files it acts on, and an ignored file once: there the ones already imported, and
 * the ignored ones an earlier job of the card listed, are counted as skipped instead.
 *
 * A drop card whose after-import policy was `move` or `delete` when the job started
 * (`card.source.after_import`) also lists what its step takes with the new files: (a) a file the scan
 * skipped as already imported when some job of the card IMPORTED it under its own relpath, size and
 * mtime (`loadImportedRows`: a re-delivered file, a card switched from `keep`, the walker's job
 * over leftovers; being in the dedupe index is not enough, a merged member or a file found at the
 * destination is indexed too and stays), (b) a renamed copy the scan proved equal BY CONTENT to an
 * imported file, and (c) a sidecar an earlier job listed, again, when it is
 * attached to a clip pending in this job (a re-copied RAW's `.xmp`). A file (a) or (b) is listed
 * only when its own bytes, or those of a file with its bytes, are proven at every enabled destination of
 * the card that keeps bytes: one that is not stays unlisted, and the card's later jobs do not list it again. A file the scan
 * took for a moved or renamed copy of an imported one by its NAME alone (basename, size and mtime) has
 * no imported row under its own key and no proof by content, so it is never listed for the step.
 * A `keep` card, an upload and every other card list as before.
 */
function rowsToList(st: JobState, card: MountedCard, scanned: ScannedFile[]): ScannedFile[] {
  if (card.session.kind !== 'drop') return scanned;
  const { volumeId, id } = st.job;
  const listedEarlier = loadListedIgnored(st.deps.db, volumeId, id);
  const policy = card.source?.after_import;
  const step: StepListing | undefined =
    policy === 'move' || policy === 'delete'
      ? {
          volumeId,
          importedBefore: loadImportedRows(st.deps.db, volumeId),
          landing: new Landing(st.deps.db, keepersOf(card.resolved.exporters, st.deps.plugins)),
          // The sidecars of the clips this job imports (`attachSidecars` lists them on a pending clip only).
          attached: new Set(scanned.filter((s) => s.classification.status === 'pending').flatMap((s) => s.sidecars)),
        }
      : undefined;
  if (step !== undefined) noteKnownSums(scanned, step);
  const listed = scanned.filter((s) => (step !== undefined && listedForStep(s, step)) || listedByRule(s, volumeId, listedEarlier));
  st.unlistedSkipped = scanned.length - listed.length;
  return listed;
}

/** What a move or delete card's after-import step needs listed beyond the job's new files. */
interface StepListing {
  volumeId: string;
  /** The keys some job of the card imported (`loadImportedRows`), each with the checksum its row carries. */
  importedBefore: ReadonlyMap<string, string | null>;
  /** What landed at the card's destinations that keep bytes. */
  landing: Landing;
  /** The sidecars attached to a clip pending in this job. */
  attached: ReadonlySet<string>;
}

/**
 * A file skipped as already imported that some job imported under its own key carries the checksum that job's row has (`knownSum`): its row
 * records it, and a duplicate's twin has the same bytes. Set before the listing is decided, so `listedForStep` only reads.
 */
function noteKnownSums(scanned: readonly ScannedFile[], step: StepListing): void {
  for (const s of scanned) {
    const c = s.classification;
    if (c.status !== 'skipped' || c.reason !== 'already_imported') continue;
    s.knownSum = step.importedBefore.get(dedupeKey(step.volumeId, s.relpath, s.size, s.mtime)) ?? undefined;
  }
}

/**
 * Whether the step takes `s` with the new files: an already-imported file some job imported whose bytes landed at every destination
 * that keeps them, a renamed copy proven equal by content to one that did, or a sidecar of a clip new in this job (whether
 * it was placed is the step's question, answered from its own copy records).
 */
function listedForStep(s: ScannedFile, step: StepListing): boolean {
  const c = s.classification;
  if (c.status === 'ignored') return c.reason === 'sidecar' && step.attached.has(s.relpath);
  if (c.status !== 'skipped' || c.reason !== 'already_imported') return false;
  const { landing, volumeId } = step;
  const key = dedupeKey(volumeId, s.relpath, s.size, s.mtime);
  if (step.importedBefore.has(key)) {
    // Imported under its own key: its own results, else (a duplicate's row) a file with its bytes.
    return landing.original(volumeId, s, s.kind) || landing.twin(s.knownSum ?? null, s.kind);
  }
  return s.contentSum !== undefined && landing.twin(s.contentSum, s.kind);
}

/** A drop job's own rule: no skipped file; an ignored or untaken one only once per card. */
function listedByRule(s: ScannedFile, volumeId: string, listedEarlier: ReadonlySet<string>): boolean {
  const c = s.classification;
  if (c.status !== 'ignored' && !(c.status === 'skipped' && c.reason === 'not_taken')) return c.status !== 'skipped';
  // A support file an instance still has to copy is listed again, whatever an earlier job did with it.
  const listedBefore = (s.support?.due.length ?? 0) === 0 && listedEarlier.has(dedupeKey(volumeId, s.relpath, s.size, s.mtime));
  return !listedBefore;
}

/** One per worker (its database handle): the XXH128s the drop scan read, so a renamed copy is read once per worker run. */
const contentHashesOf = new WeakMap<object, ContentHashes>();

function contentHashes(db: object): ContentHashes {
  let hashes = contentHashesOf.get(db);
  if (hashes === undefined) {
    hashes = new ContentHashes();
    contentHashesOf.set(db, hashes);
  }
  return hashes;
}

/** One warning per sidecar an upload's pick holds more than once under one path: it is not sent. */
function warnAmbiguousSidecars(st: JobState, listed: ScannedFile[]): void {
  const { paths, essential } = unpairAmbiguous(listed);
  for (const relpath of paths) {
    const fails = essential.includes(relpath) ? ' and its clips fail without it' : '';
    st.log('warn', `Sidecar ${relpath} or its file was picked more than once under one path; it is not sent${fails}`);
  }
}

/** Inserts the scan's rows and returns the job's work: the pending media files, then the support files only some instances take. */
function pendingOf(st: JobState, card: MountedCard, scanned: ScannedFile[]): PendingFile[] {
  const pending: PendingFile[] = [];
  let media = 0;
  for (const { s, rowId } of insertInventory(st.deps.db, st.job.id, rowsToList(st, card, scanned))) {
    if (s.classification.status === 'pending') {
      const { only } = s.classification;
      const takers = instancesTaking(card.instances, st.deps.plugins, s.kind);
      pending.push({
        scanned: s,
        rowId,
        seq: ++media,
        localPath: '',
        results: [],
        only,
        takers: takers.length === card.instances.length ? undefined : takers,
      });
    } else if (s.support !== undefined && s.support.due.length > 0) {
      // A support file for the instances that copy every file: it takes no `{seq}` of the job's media, and only they run for it.
      pending.push({ scanned: s, rowId, seq: 0, localPath: '', results: [], takers: s.support.due });
    }
  }
  return pending;
}

/**
 * The files the scan proved by their bytes to be imported ones whose time moved (`shiftedFrom`) get their own index row now, so the next plug
 * finds them by key and reads nothing; the job log says so once, with the count, never per file. Written only for a file that
 * passed the proof, and no `job_files` row, file or other index row changes.
 */
function rememberShifted(st: JobState, listed: readonly ScannedFile[]): void {
  const found = listed.flatMap((s): ShiftedFile[] => (s.shiftedFrom === undefined ? [] : [{ relpath: s.relpath, size: s.size, mtime: s.mtime, shiftedFrom: s.shiftedFrom }]));
  if (found.length === 0) return;
  recordShifted(st.deps.db, st.job.volumeId, found);
  st.scanNoted = true;
  st.log('info', `${found.length} ${found.length === 1 ? 'file' : 'files'} recognised by content after a clock or time-zone change`);
}

/**
 * The full scan: every listed file gets a row (a drop folder's already imported and once-ignored
 * ones aside, unless its after-import step takes them); the new ones, and the known
 * ones an instance lacks, are the job's work. A drop folder or an upload is scanned whole
 * (`scanVolume`), and a drop folder's moved files and renamed copies are already imported.
 */
async function scanCard(st: JobState, card: MountedCard): Promise<PendingFile[]> {
  const { db } = st.deps;
  const index = loadImportedIndex(db, st.job.volumeId);
  const listed = await scanVolume(card.session, {
    requireDcim: card.cameraFolders && card.resolved.general.require_dcim,
    extensions: card.resolved.extensions,
    // Inventoried as sidecars of their media file; copying them is each exporter's choice. An upload's too:
    // the browser sends the `.xmp` and `.wav` a clip's pairing makes its sidecars with it.
    sidecars: true,
    // The files under the camera folders that are neither media nor sidecars are support files; the instances that copy
    // every file are the only ones that take them. An upload has no camera folders.
    supportInstances: card.session.kind === 'upload' ? undefined : instancesCopyingAll(card.instances, st.deps.plugins),
    // A card with camera folders scanned whole ("Only camera folders" off): everything on it is the card's, support files included.
    wholeTree: card.cameraFolders && !card.resolved.general.require_dcim,
    imported: index.keys,
    bySizeMtime: index.bySizeMtime,
    signal: st.token.signal,
    hashCache: contentHashes(db),
    // A card file whose time moved by whole quarter-hours (a clock or zone change) is confirmed by its bytes: every source that is read in place.
    shifted: card.session.root === undefined ? undefined : loadShiftIndex(db, st.job.volumeId),
    warn: (line) => st.log('warn', line),
    // Only an upload's files carry a hash (their manifest's), so only an upload reads the card's hashes.
    hashes: card.session.kind === 'upload' ? loadImportedHashes(db, st.job.volumeId) : undefined,
    instances: card.instances.map((i) => i.id),
  });
  st.listedNothing = listed.length === 0;
  if (card.session.kind === 'upload') warnAmbiguousSidecars(st, listed);
  rememberShifted(st, listed);
  const scanned = skipUntaken(listed, card.instances, st.deps.plugins);
  const pending = pendingOf(st, card, scanned);
  keepSidecarSources(st, scanned);
  st.log('info', scanSummary(scanned, pending));
  logLeftSupport(st, card, scanned, index.keys);
  return pending;
}

/**
 * One line per instance that copies every file but whose layout is no card mirror: the support files it leaves.
 * Only the ones this card has not shown before count: a support file an earlier job already listed, or one some instance
 * has recorded, was said once, so a re-scan of an unchanged card adds no line.
 */
function logLeftSupport(st: JobState, card: MountedCard, scanned: readonly ScannedFile[], known: ReadonlyMap<string, unknown>): void {
  const leaving = instancesLeavingSupport(card.instances, st.deps.plugins);
  const support = scanned.filter((s) => s.support !== undefined);
  if (leaving.length === 0 || support.length === 0) return;
  const { volumeId, id } = st.job;
  const listedEarlier = loadListedIgnored(st.deps.db, volumeId, id);
  const left = support.filter((s) => {
    const key = dedupeKey(volumeId, s.relpath, s.size, s.mtime);
    return !listedEarlier.has(key) && !known.has(key);
  }).length;
  if (left === 0) return;
  st.scanNoted = true;
  for (const instance of leaving) st.log('info', leftSupportLine(instance.name, left));
}

async function scanPhase(st: JobState, card: MountedCard): Promise<void> {
  setPhase(st, 'scanning');
  // A retry inventories only the files it re-runs.
  const pending = card.retry === undefined ? await scanCard(st, card) : await retryInventory(st, card, card.retry);
  st.pending = pending;
  // A cancel before this point may have cut the listing short: only one that is not there yet means the job knows all its files.
  st.scanFinished = !st.token.cancelled;
  // The sidecars the exporters will copy count too: their room is checked against this total.
  const extra = sidecarCounter(st, card);
  const bytes = pending.reduce((sum, p) => sum + p.scanned.size + extra(p), 0);
  // A drop folder's files already imported have no rows: their count shows while the job runs.
  // The support files are in the bytes (and their room), not in the files: the job counts its media.
  const files = countedFiles(pending).length;
  updateJob(st, { files_total: files, bytes_total: bytes, files_skipped: st.unlistedSkipped });
  st.progress.totals(files, bytes);
  st.deps.devices.setNewFiles(st.job.volumeId, files);
}

/** The file's local path from `materialize`, or why it could not be read. */
async function materializeOne(session: SourceSession, file: SourceFile, workDir: string): Promise<Materialized> {
  try {
    return { file, path: await session.materialize(file, workDir) };
  } catch (e) {
    return { file, error: messageOf(e) };
  }
}

/** One `materialize` per file; each starts only once the one before was consumed (`yield` awaits it). */
async function* oneByOne(session: SourceSession, files: SourceFile[], workDir: string): AsyncGenerator<Materialized> {
  for (const file of files) yield materializeOne(session, file, workDir);
}

/** An upload's file the browser never sent: `failed` / `not_received`; the card's next upload sends it. */
function markNotReceived(st: JobState, p: PendingFile): void {
  p.final = 'failed';
  st.deps.db.update(jobFiles).set({ status: 'failed', reason: 'not_received' }).where(eq(jobFiles.id, p.rowId)).run();
  st.log('warn', `${p.scanned.relpath} was not received from the browser`);
}

/**
 * A file the camera could not download: `markReadError`, and, when a file that landed elsewhere stays retryable (a Retry, or a re-run
 * for new instances), a failed result for each instance that runs for it, as "missing from card" writes them: a later
 * Retry asks those instances alone, not every enabled one, and the reason stays in the results. A file nothing landed, or one no instance
 * runs for, stays `read_error`.
 */
export function failRead(st: JobState, p: PendingFile, error: string): void {
  const ids = instanceIdsFor(st.card, p);
  // No instance runs for the file: a Retry would have nothing to ask (and would fall back to every enabled instance), so it stays `read_error`.
  const keeps = landed(p) && ids.length > 0;
  markReadError(st, p, error, keeps);
  if (!keeps) return;
  const failures = ids.map((id) => failedResult(st.job.id, p.rowId, id, error));
  st.deps.db.insert(exportResults).values(failures).run();
  p.results.push(...failures);
}

/**
 * Where the file can be read, or its read error. A downloaded copy carries its own size and time:
 * the listing's stay the dedupe key, but dates and exporters read the copy.
 */
async function useLocal(st: JobState, p: PendingFile, result: Materialized, copied: boolean): Promise<void> {
  if ('error' in result) {
    if (result.error === NOT_RECEIVED) markNotReceived(st, p);
    else failRead(st, p, result.error);
    return;
  }
  p.localPath = result.path;
  if (!copied) return;
  try {
    const copy = await stat(result.path);
    p.local = { size: copy.size, mtime: Math.round(copy.mtimeMs) };
  } catch (e) {
    failRead(st, p, messageOf(e));
  }
}

/**
 * Fails the job before the first download when the work dir cannot hold every new file at its
 * listed size: otherwise each batch would fail inside gphoto2 and the next plug-in start over.
 */
async function checkWorkDirSpace(st: JobState, files: SourceFile[]): Promise<void> {
  const need = files.reduce((sum, f) => sum + f.size, 0);
  const free = await (st.deps.freeBytes ?? freeBytes)(st.workDir);
  if (free < need) {
    throw new Error(`Not enough free space in ${st.workDir}: need ${formatBytes(need)}, ${formatBytes(free)} free`);
  }
}

/** The scanned sidecar entries of `p`, each mapped back to it in `sidecarOf`. */
function sidecarsOf(st: JobState, p: PendingFile, sidecarOf: Map<SourceFile, PendingFile>): SourceFile[] {
  return p.scanned.sidecars.flatMap((relpath) => {
    const sidecar = st.sidecarSources.get(relpath);
    if (sidecar === undefined) return [];
    sidecarOf.set(sidecar, p);
    return [sidecar];
  });
}

/**
 * A camera sidecar that could not be downloaded is logged here, with the camera's reason, and a clip's optional sidecar is then taken
 * off the clip, so the exporters do not look for a file that is not there and log the same loss again. An essential one
 * stays: its clip fails at the exporter, which says why.
 *
 * This prunes the scan's own `sidecars` list in place, so it relies on an order: the list is read again only after the download phase
 * (`buildMediaFile` copies it when the export items are made, and the byte totals are counted after the downloads). Pinned by the
 * "logs a camera sidecar ... once" test: were the list read earlier, the exporter would log the loss a second time.
 */
function lostSidecar(st: JobState, parent: PendingFile | undefined, relpath: string, error: string): void {
  st.log('warn', `Sidecar ${relpath} not downloaded: ${error}`);
  if (parent === undefined || isEssentialSidecar(relpath)) return;
  parent.scanned.sidecars = parent.scanned.sidecars.filter((r) => r !== relpath);
}

/**
 * One result: a file gets its local path, or its read error, and a download's progress. A sidecar
 * is auxiliary: one that cannot be downloaded is logged and leaves its file as it is.
 */
async function takeResult(
  st: JobState,
  result: Materialized,
  todo: ReadonlyMap<SourceFile, PendingFile>,
  sidecarOf: ReadonlyMap<SourceFile, PendingFile>,
  downloads: boolean,
  arrived: Map<SourceFile, string>,
): Promise<void> {
  if (sidecarOf.has(result.file)) {
    if ('error' in result) lostSidecar(st, sidecarOf.get(result.file), result.file.relpath, result.error);
    else arrived.set(result.file, result.path);
    return;
  }
  const p = todo.get(result.file);
  if (p === undefined) return;
  await useLocal(st, p, result, downloads);
  // An upload's bytes were counted chunk by chunk as they arrived (`received`).
  if (downloads) st.progress.downloaded(st.card?.session.kind === 'upload' ? 0 : p.scanned.size, p.scanned.relpath);
}

/**
 * Moves each sidecar that arrived beside its clip (`placeBesideClip`), once the whole receive is in, so the order the
 * two arrived in does not matter. One that cannot be placed is logged and leaves its clip as it is: an optional sidecar
 * is missed, an essential one fails the clip at its exporter, as one that was not downloaded does.
 */
async function placeSidecars(st: JobState, sidecarOf: ReadonlyMap<SourceFile, PendingFile>, arrived: ReadonlyMap<SourceFile, string>): Promise<void> {
  for (const [sidecar, from] of arrived) {
    const clip = sidecarOf.get(sidecar);
    if (clip === undefined || clip.localPath === '') continue;
    try {
      const left = await placeBesideClip(from, { relpath: clip.scanned.relpath, path: clip.localPath }, sidecar.relpath); // NOSONAR S9382 one move at a time: the sidecars of one upload share its work dir
      if (left !== undefined) st.log('warn', `Sidecar ${sidecar.relpath} is beside its file, but ${left}`);
    } catch (e) {
      st.log('warn', `Sidecar ${sidecar.relpath} not placed beside its file: ${messageOf(e)}`);
    }
  }
}

/** An upload's files as they land; meanwhile each accepted chunk counts toward the progress. */
async function* receivedFiles(st: JobState, session: UploadSession, files: SourceFile[]): AsyncGenerator<Materialized> {
  const unsubscribe = session.onChunk((bytes, relpath) => st.progress.received(bytes, relpath));
  try {
    yield* session.materializeMany(files, st.workDir, st.token.signal);
  } finally {
    unsubscribe();
  }
}

/**
 * Each file's local path, or why it has none: an upload's as the browser sends them (the job's
 * cancel ends the wait); all at once when the session downloads in batches; else one by one.
 */
function materializeAll(st: JobState, session: SourceSession, files: SourceFile[]): AsyncIterable<Materialized> {
  if (session instanceof UploadSession) return receivedFiles(st, session, files);
  return session.materializeMany?.(files, st.workDir, st.token.signal, (line) => st.log('info', line)) ?? oneByOne(session, files, st.workDir);
}

/**
 * The work dir, checked for room for every file (an upload's too), then the phase: set
 * last, so a browser told `receiving` finds its chunks taken from that moment.
 */
async function prepareWorkDir(st: JobState, session: SourceSession, files: SourceFile[]): Promise<void> {
  await mkdir(st.workDir, { recursive: true });
  await checkWorkDirSpace(st, files);
  setPhase(st, session.kind === 'upload' ? 'receiving' : 'downloading');
}

/**
 * Makes each new file readable from disk. Directory sessions read in place, so this is only a
 * visible phase, with byte progress per file, for sessions that download (PTP) into the work dir;
 * an upload receives its files there (`receiving`), its progress counted per chunk.
 * A download takes each file's sidecars along, for the exporters that copy them: they need
 * room in the work dir, but the progress counts the media files alone.
 */
async function downloadPhase(st: JobState, card: MountedCard): Promise<void> {
  const downloads = card.session.root === undefined;
  // A retried file missing from the card is already settled.
  const todo = new Map<SourceFile, PendingFile>(st.pending.filter((p) => p.final === undefined).map((p) => [p.scanned, p]));
  const sidecarOf = new Map<SourceFile, PendingFile>();
  // Each sidecar right after its file, so it is usually in the same batch (the batch caps can split them).
  const files = downloads ? [...todo].flatMap(([file, p]) => [file, ...sidecarsOf(st, p, sidecarOf)]) : [...todo.keys()];
  if (downloads) await prepareWorkDir(st, card.session, files);
  const results = materializeAll(st, card.session, files);
  const arrived = new Map<SourceFile, string>();
  for await (const result of results) {
    if (st.token.cancelled) return;
    await takeResult(st, result, todo, sidecarOf, downloads, arrived);
  }
  // A cancel that ended an upload's wait for the browser leaves its files to be cancelled.
  if (st.token.cancelled) return;
  if (card.session.kind === 'upload') await placeSidecars(st, sidecarOf, arrived);
  // A session that yielded nothing for a file must not leave it to be read from an empty path.
  for (const p of todo.values()) {
    if (p.final === undefined && p.localPath === '') failRead(st, p, 'No download result');
  }
  if (downloads) {
    // The live total now counts the copies' real sizes, as the exporters will.
    const extra = sidecarCounter(st, card);
    st.progress.totals(countedFiles(st.pending).length, st.pending.reduce((sum, p) => sum + (p.local?.size ?? p.scanned.size) + extra(p), 0));
    // Everything after this reads the work dir: unplugging the camera now lets the job finish.
    st.deps.devices.cardReleased(st.job.volumeId, st.job.id);
  }
}

/**
 * The file as exporters get it: a downloaded copy with its own size and time, a retried
 * file with the checksum its original job recorded, and an upload's with its manifest hash, which
 * the registry checked the received bytes against: the exporters compare it, never replace it.
 */
function mediaOf(p: PendingFile, d: FileDates): MediaFile {
  const media = buildMediaFile(p.scanned, d, p.localPath, p.rowId);
  if (p.local !== undefined) Object.assign(media, p.local);
  const checksum = p.retry?.checksum ?? p.scanned.xxh128;
  if (checksum !== undefined) media.checksum = checksum;
  return media;
}

/** `dates` is in `batch` order (readDates keeps input order). */
function saveDates(st: JobState, batch: PendingFile[], dates: FileDates[]): void {
  st.deps.db.transaction((tx) => {
    batch.forEach((p, i) => {
      const d = dates[i];
      p.media = mediaOf(p, d);
      tx.update(jobFiles)
        .set({ taken_at: p.media.taken_at ?? null, camera: d.camera ?? null })
        .where(eq(jobFiles.id, p.rowId))
        .run();
    });
  });
}

async function datesPhase(st: JobState, card: MountedCard): Promise<void> {
  const unsettled = st.pending.filter((p) => p.final === undefined);
  // A support file has no capture date to read: it is dated by its modified time when a layout asks (the layout falls back to it), and adds no date to the job.
  const support = unsettled.filter((p) => isSupport(p));
  const readable = unsettled.filter((p) => !isSupport(p));
  if (unsettled.length === 0) return;
  setPhase(st, 'reading_dates');
  saveDates(st, support, support.map((): FileDates => ({ source: 'mtime', suspicious: false })));
  let suspicious = 0;
  for (let i = 0; i < readable.length; i += DATE_BATCH) {
    if (st.token.cancelled) return;
    const batch = readable.slice(i, i + DATE_BATCH);
    const dates = await readDates(
      batch.map((p) => ({ path: p.localPath, mtime: p.local?.mtime ?? p.scanned.mtime })),
      { clockOffsetMs: card.resolved.clockOffsetMs, tz: st.deps.tz },
    );
    saveDates(st, batch, dates);
    suspicious += dates.filter((d) => d.suspicious).length;
  }
  if (suspicious > 0) st.log('warn', `${suspicious} of ${readable.length} files have a suspicious or missing capture date`);
}

/**
 * A thumbnail for every file whose date was read, made before anything is copied: a job that fails, is cancelled or skips its files
 * still leaves them. Over the photos and clips only (audio has none, a support file is no photo) that no earlier step settled. Each file
 * is read in full for its checksum, unless it carries one, and a file whose content already has a thumbnail of the card's size is not
 * rendered again. The checksums the step read go on the files that carry none, so the duplicate check, the destinations that compare, the
 * dedupe index and the finish read nothing again; one a file carries (a retry's, an upload's) is never replaced. A step that fails is a
 * warn line and the job goes on without thumbnails.
 */
async function thumbnailsPhase(st: JobState, card: MountedCard): Promise<void> {
  const { makeThumbs } = st.deps;
  const { thumbnails, thumb_size: size } = card.resolved.general;
  if (makeThumbs === undefined || !thumbnails) return;
  const files = st.pending.filter(
    (p): p is PendingFile & { media: MediaFile } => p.media !== undefined && p.final === undefined && !isSupport(p) && p.media.kind !== 'audio',
  );
  if (files.length === 0) return;
  setPhase(st, 'making_thumbnails');
  st.progress.thumbnails(0, files.length);
  const given = files.map((p) => ({
    rowid: p.rowId,
    relpath: p.scanned.relpath,
    path: p.media.path,
    kind: p.media.kind,
    ext: extOf(p.scanned.relpath),
    ...(p.media.checksum === undefined ? {} : { checksum: p.media.checksum }),
  }));
  try {
    const { checksums } = await makeThumbs(st.job.id, given, {
      size,
      signal: st.token.signal,
      onDone: (done) => st.progress.thumbnails(done, files.length),
    });
    for (const p of files) {
      const sum = checksums.get(p.rowId);
      if (sum !== undefined) p.media.checksum ??= sum;
    }
  } catch (e) {
    if (!st.token.cancelled) st.log('warn', `Thumbnails failed: ${messageOf(e)}`);
  }
}

/**
 * The group members a merge replaced (`keep_original` off) are settled before the export: `skipped` / `merged`, their row
 * naming the merged file, which sits on the group's first file's row. They are exported nowhere, so no instance owes them a result.
 */
function settleMerged(st: JobState, dated: Array<PendingFile & { media: MediaFile }>, merged: MergedMember[]): void {
  const byMedia = new Map(dated.map((p) => [p.media, p]));
  const byRow = new Map(dated.map((p) => [p.rowId, p]));
  st.deps.db.transaction((tx) => {
    for (const { member, row, into } of merged) {
      const p = byMedia.get(member);
      const twin = byRow.get(row);
      if (p === undefined || twin === undefined) continue;
      p.final = 'skipped';
      p.merged = { twin };
      tx.update(jobFiles).set({ status: 'skipped', reason: 'merged', error: into, merged_head: twin.scanned.relpath }).where(eq(jobFiles.id, p.rowId)).run();
    }
  });
  st.log('info', `${merged.length} ${merged.length === 1 ? 'file was' : 'files were'} merged into a file of their group and are not exported on their own`);
}

/**
 * Whether the transforms' outputs fit in the work dir: the estimate (`estimateOutputBytes`) against the free space less
 * the reserve. When they do not, ONE warning names both, and the caller skips the phase: the job exports the originals, the files the
 * transforms would have made are absent, and the outcome is unchanged. A free-space reading that fails says nothing, and the phase runs.
 */
async function outputsFit(st: JobState, estimate: number): Promise<boolean> {
  if (estimate <= 0) return true;
  let free: number;
  try {
    await mkdir(st.workDir, { recursive: true });
    free = await (st.deps.freeBytes ?? freeBytes)(st.workDir);
  } catch {
    return true;
  }
  if (estimate <= free - WORK_RESERVE_BYTES) return true;
  // The way back is Forget history on the card, then Import again: the job succeeded, so every file is `imported` and neither a Retry nor a
  // plain import offers it again; the destinations that hold the originals skip them, and the transforms run.
  st.log(
    'warn',
    `Transforms skipped: they need about ${formatBytes(estimate)}, ${formatBytes(Math.max(0, free - WORK_RESERVE_BYTES))} free in ${st.workDir} beyond the 1 GiB reserve; ` +
      'the originals are exported. Free space, then Forget history on the card and import again to make them',
  );
  return false;
}

/**
 * The card's transforms, in `order`, over the dated files; a derived file rides its source's row.
 * A file a transform failed for goes on as it was and makes the job `partial`; an instance
 * that cannot run also raises a `system.error`. With no transform, nothing runs.
 */
async function transformPhase(st: JobState, card: MountedCard): Promise<void> {
  const { transforms } = card.resolved;
  const dated = st.pending.filter(
    (p): p is PendingFile & { media: MediaFile } => p.media !== undefined && p.final === undefined && !isSupport(p),
  );
  if (transforms.length === 0 || dated.length === 0) return;
  const files = dated.map((p) => p.media);
  // A retry of a merged group exports the originals, so no grouped transform makes the merge again over them.
  const originalOnly = new Set(dated.filter((p) => p.retry?.originalOnly === true).map((p) => p.rowId));
  if (!(await outputsFit(st, estimateOutputBytes(transforms, files, st.deps.plugins, originalOnly)))) return;
  setPhase(st, 'transforming');
  // A transform reports deltas proportional to its source's size, so the phase counts the sizes of the files each instance
  // applies to, summed over the instances; the contexts' own total stays the stage's input.
  const inputBytes = bytesOf(files);
  st.progress.beginTransforms(transformPassBytes(transforms, files, st.deps.plugins, originalOnly));
  const ctx = jobContext(st, card, inputBytes, (bytes, current) => st.progress.transformed(bytes, current));
  const outcome = await runTransforms(transforms, st.deps.plugins, files, ctx, originalOnly);
  st.progress.endTransforms();
  if (outcome.files !== files) {
    const byRow = Map.groupBy(outcome.files, (f) => f.fileRowId);
    for (const p of dated) p.outputs = byRow.get(p.rowId) ?? [];
    if (outcome.merged !== undefined) settleMerged(st, dated, outcome.merged);
    // The live byte total now counts what the exporters get, derived files included.
    const extra = sidecarCounter(st, card);
    // A duplicate moves nothing.
    const bytesOfRow = (p: PendingFile): number => (p.outputs === undefined ? p.scanned.size : bytesOf(p.outputs)) + extra(p);
    const bytes = st.pending.reduce((sum, p) => sum + (p.duplicate === undefined && p.merged === undefined ? bytesOfRow(p) : 0), 0);
    st.progress.totals(countedFiles(st.pending).length, bytes);
  }
  for (const line of retriedGroupWarnings(st.deps.plugins, transforms, dated)) st.log('warn', line);
  const nameOf = (id: string): string => transforms.find((t) => t.id === id)?.name ?? id;
  for (const f of outcome.failures) {
    const file = f.variant === undefined ? f.relpath : `${f.relpath} (${f.variant})`;
    st.log('warn', `Transform "${nameOf(f.instance)}" (${f.instance}) failed for ${file}: ${f.error}`);
  }
  for (const b of outcome.broken) notifyJob(st, 'system.error', `Transform "${nameOf(b.instance)}" (${b.instance}): ${b.error}`);
  st.transformFailures += outcome.failures.length;
}

const PHASES: ReadonlyArray<(st: JobState, card: MountedCard) => Promise<void>> = [
  scanPhase,
  downloadPhase,
  datesPhase,
  thumbnailsPhase,
  duplicatesPhase,
  transformPhase,
  exportPhase,
];

async function runPhases(st: JobState): Promise<void> {
  const card = await mountPhase(st);
  st.card = card;
  for (const phase of PHASES) {
    if (st.token.cancelled) return;
    await phase(st, card);
  }
}

export function newJobState(deps: ImportDeps, job: QueuedJob, token: CancelToken): JobState {
  const now = deps.now ?? (() => new Date());
  const st: JobState = {
    deps,
    job,
    token,
    log: jobLogger(deps.db, deps.bus, job.id, now),
    now,
    workDir: workDirOf(deps.configDir, job.id),
    importedAt: wallClockFromEpoch(now().getTime(), deps.tz),
    progress: new JobProgress(
      (patch) => deps.queue.updateView(job.id, patch),
      () => now().getTime(),
      // The size of the file progress names, for what a stop that waits for it reports.
      (relpath) => st.pending.find((p) => p.scanned.relpath === relpath)?.scanned.size,
    ),
    pending: [],
    sidecarSources: new Map(),
    transformFailures: 0,
    unlistedSkipped: 0,
    scanNoted: false,
    listedNothing: false,
    scanFinished: false,
    stopSkipped: false,
  };
  return st;
}

/**
 * Runs one job end to end: mount, scan (inventory), download, dates, thumbnails, transforms, every exporter
 * instance, then finish (statuses, dedupe index, counters, notification). A retry
 * (`job.retryOf`) takes the original job's retryable files instead of a scan, each to the
 * instances that failed it.
 * Never rejects because of a cancel; a fatal error ends the job `failed` with its message.
 */
export async function runImport(deps: ImportDeps, job: QueuedJob, token: CancelToken): Promise<JobStatus> {
  const st = newJobState(deps, job, token);
  deps.flights?.track(job.id, () => st.progress.filesInFlight());
  try {
    await runPhases(st);
  } catch (e) {
    // Under a cancel, an error (an aborted copy, a closed session) is the cancel itself.
    if (!token.cancelled) {
      st.fatal = messageOf(e);
      st.log('error', `Import failed: ${st.fatal}`);
    }
  }
  try {
    return await finishPhase(st);
  } finally {
    deps.flights?.untrack(job.id);
    await rm(st.workDir, { recursive: true, force: true }).catch((e: unknown) => {
      const line = `Could not remove ${st.workDir}: ${messageOf(e)}`;
      // A job removed at its finish has no log to hold the line: the worker's log does.
      if (job.removed === true) (deps.log ?? console.error)(`Job ${job.id}, which found nothing and was removed: ${line}`);
      else st.log('warn', line);
    });
  }
}
