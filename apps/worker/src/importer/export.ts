import { statSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { exportResults, sidecarCopies } from '@aim/core/db';
import type { ExportResultRow } from '@aim/core/db';
import { READ_ERROR_PREFIX } from '@aim/core/plugins';
import type { EarlierResult, ExportContext, Exporter, FileResult, MediaFile } from '@aim/core/plugins';
import type { CardRules } from '@aim/core/rules';
import type { ExporterInstance } from '@aim/core/settings';
import { makeExportContext } from '../context.ts';
import { invalidSettings, messageOf } from '../errors.ts';
import { isEssentialSidecar } from '../scan-pairing.ts';
import { dropSourceOf } from '../sources/after-import.ts';
import type { SourceEntry } from '../sources/entries.ts';
import { releaseCard } from './release.ts';
import { identityOf } from './destination.ts';
import {
  cardName,
  landed,
  markReadError,
  notifyJob,
  outputsOf,
  recordInstanceHas,
  resultsOwed,
  runsFor,
  setPhase,
  settleIfComplete,
} from './state.ts';
import { exporterFlag, soleTakerKinds } from './takes.ts';
import type { JobState, LandedResult, MountedCard, PendingFile } from './state.ts';

type Exportable = PendingFile & { media: MediaFile };

/** One file an instance gets, on the row it rides: its own, or its source's for a derived file (R127). */
interface Item {
  readonly p: Exportable;
  readonly file: MediaFile;
}

interface Ready {
  readonly exporter: Exporter;
  readonly ctx: ExportContext;
  readonly local: boolean;
}

/** An instance as `prepare` left it: ready to run, or why it cannot. */
interface Prepared {
  readonly instance: ExporterInstance;
  readonly ready: Ready | string;
}

/**
 * Files that still go to an instance: dated, not already settled (a read error) and, given an
 * instance, run for it (a retried file goes only to the instances it is retried against).
 */
function exportable(st: JobState, instanceId?: string): Exportable[] {
  return st.pending.filter(
    (p): p is Exportable =>
      p.media !== undefined && p.final === undefined && (instanceId === undefined || runsFor(p, instanceId)),
  );
}

/** Each row's files: its original, unless a transform dropped it, and the files derived from it. */
const itemsOf = (files: Exportable[]): Item[] => files.flatMap((p) => outputsOf(p).map((file) => ({ p, file })));

/** The size of the files the exporters get, derived ones and the sidecars transforms made for them included (R537; the live total only: a job's stored byte figures count rows, as for derived media). */
export const bytesOf = (files: MediaFile[]): number => files.reduce((sum, f) => sum + f.size, 0) + derivedBytes(files);

/**
 * What an instance does about sidecars: undefined when its exporter has no such option (Immich copies none), else
 * whether it copies them: its `sidecars` option, or `copy_all_files`, which copies the whole tree. With both off the clip's
 * essential files (R517) are still copied.
 */
function sidecarOption(st: JobState, instance: ExporterInstance): boolean | undefined {
  const flag = exporterFlag(instance, st.deps.plugins, 'sidecars');
  return flag === undefined ? undefined : flag || exporterFlag(instance, st.deps.plugins, 'copy_all_files') === true;
}

/** The listed sizes of the sidecars an exporter with this `option` copies: all with it on, the essential ones with it off, none without one. */
function sidecarBytes(st: JobState, sidecars: readonly string[] | undefined, option: boolean | undefined): number {
  if (option === undefined) return 0;
  return (sidecars ?? []).reduce((sum, relpath) => sum + (option || isEssentialSidecar(relpath) ? (st.sidecarSources.get(relpath)?.size ?? 0) : 0), 0);
}

const sizeOf = (from: string): number => {
  try {
    return statSync(from).size;
  } catch {
    return 0;
  }
};

/**
 * The sizes of the sidecars transforms made for `files` (R537), in the work dir. Every exporter that copies sidecars at all copies
 * these whatever its option says; one that sends the first `.xmp` as the asset's sidecar data (`xmpOnly`, Immich) counts that
 * one alone. A file that is gone counts nothing (its copy will warn).
 */
function derivedBytes(files: readonly MediaFile[], xmpOnly = false): number {
  return files.reduce((sum, file) => {
    const made = file.derivedSidecars ?? [];
    const sent = xmpOnly ? made.filter((p) => path.extname(p).toLowerCase() === '.xmp').slice(0, 1) : made;
    return sum + sent.reduce((inner, from) => inner + sizeOf(from), 0);
  }, 0);
}

/**
 * What an instance counts of a file's sidecars: its `sidecars` option (`option`, undefined when the exporter has none), and
 * whether it sends the derived `.xmp` as sidecar data though it has no such option (291).
 */
interface SidecarCount {
  readonly option: boolean | undefined;
  readonly xmpOnly: boolean;
}

/** Exporter types that send a transform's `.xmp` with the asset (Immich's `sidecarData`) though they copy no sidecar files. */
const sendsDerivedXmp = (st: JobState, instance: ExporterInstance): boolean =>
  st.deps.plugins.exporters.get(instance.type)?.sendsDerivedXmp === true;

const sidecarCount = (st: JobState, instance: ExporterInstance): SidecarCount => {
  const option = sidecarOption(st, instance);
  return { option, xmpOnly: option === undefined && sendsDerivedXmp(st, instance) };
};

/** A file's size with its sidecars' as an instance with this count copies or sends them (the sidecars are on the original only). */
const fileBytes = (st: JobState, file: MediaFile, { option, xmpOnly }: SidecarCount): number =>
  file.size + sidecarBytes(st, file.sidecars, option) + (option === undefined && !xmpOnly ? 0 : derivedBytes([file], xmpOnly));

const itemBytes = (st: JobState, items: Item[], count: SidecarCount): number =>
  items.reduce((sum, i) => sum + fileBytes(st, i.file, count), 0);

/**
 * The bytes of `p`'s sidecars the job moves, for its totals (`bytes_total`, the live total): the optional ones count
 * when any instance copies them (its `sidecars` on), the essential ones when any instance can. Built once per phase.
 */
export function sidecarCounter(st: JobState, card: MountedCard): (p: PendingFile) => number {
  const options = card.instances.map((instance) => sidecarOption(st, instance));
  const copies = options.some((o) => o !== undefined);
  const option = copies ? options.includes(true) : undefined;
  return (p) => sidecarBytes(st, p.scanned.sidecars, option);
}

/**
 * Every instance that owes a file in this job is prepared, its `validate()` (the free-space check against the job's bytes
 * included) before the first copy, then run in order; a broken one is recorded per file and the
 * others still run. When none can run, the job fails at once with their problems and no file gets
 * a result, so each stays retryable as it was. An instance that runs after another is checked
 * again at its turn: the earlier one may have filled a disk they share. An instance with no file to export (its
 * type takes none of the job's kinds, R474, or a known file is not its to run) is shown `skipped` and left alone: it
 * is neither validated nor reported, so an unreachable one cannot fail a job that owes it nothing.
 */
export async function exportPhase(st: JobState, card: MountedCard): Promise<void> {
  const first = exportable(st);
  if (first.length === 0) return;
  st.progress.instances(card.instances, itemsOf(first).length);
  const owing = card.instances.filter((instance) => exportable(st, instance.id).length > 0);
  for (const instance of card.instances.filter((i) => !owing.includes(i))) {
    st.progress.skip(instance.id);
    st.log('info', `${instance.name}: skipped — no file of this job is its to take`);
  }
  const prepared = await Promise.all(
    owing.map(async (instance): Promise<Prepared> => ({
      instance,
      // Computed after the transforms, so the free-space check counts the derived files (R127).
      ready: await prepare(st, card, instance, itemBytes(st, itemsOf(exportable(st, instance.id)), sidecarCount(st, instance))),
    })),
  );
  if (!st.token.cancelled) failIfNoneCanRun(st, prepared);
  await runInOrder(st, card, prepared);
  if (st.token.cancelled) st.progress.skipUnfinished();
}

/**
 * The instances one after another until a cancel; each after one that ran checks `validate()` again.
 * After each, the card is released once nothing left to export reads from it (`releaseCard`).
 */
async function runInOrder(st: JobState, card: MountedCard, prepared: Prepared[]): Promise<void> {
  let recheck = false;
  for (const next of prepared) {
    if (st.token.cancelled) {
      // An instance that owes files did not run: they stay unreported, and the job is not one the stop found with nothing left to do.
      st.stopSkipped = true;
      return;
    }
    // In turn by design, so S9382 (await in a loop) is waived: one that ran may have filled a disk the next shares.
    await runInstance(st, card, next, recheck); // NOSONAR
    recheck ||= typeof next.ready !== 'string';
    releaseCard(st, card);
  }
}

/**
 * Throws the job's fatal error when no instance can run, each reported as it would be at its
 * turn: its problem alone for one instance, each named for several.
 */
function failIfNoneCanRun(st: JobState, prepared: Prepared[]): void {
  const problems = prepared.flatMap(({ instance, ready }) => (typeof ready === 'string' ? [{ instance, problem: ready }] : []));
  if (problems.length < prepared.length) return;
  for (const { instance, problem } of problems) reportUnusable(st, instance, itemsOf(exportable(st, instance.id)), problem);
  const [only] = problems;
  throw new Error(
    problems.length === 1 && only !== undefined
      ? only.problem
      : problems.map(({ instance, problem }) => `"${instance.name}" (${instance.id}): ${problem}`).join('; '),
  );
}

async function runInstance(st: JobState, card: MountedCard, { instance, ready }: Prepared, recheck: boolean): Promise<void> {
  const items = itemsOf(exportable(st, instance.id));
  st.progress.begin(instance.id, items.length);
  if (typeof ready === 'string') {
    failInstance(st, card, instance, items, ready);
    return;
  }
  const problem = recheck ? await validationProblem(ready) : undefined;
  if (problem !== undefined) {
    failInstance(st, card, instance, items, problem);
    return;
  }
  setPhase(st, ready.local ? 'copying' : 'uploading');
  const reported = new Set<MediaFile>();
  const results: FileResult[] = [];
  let thrown: string | undefined;
  try {
    await consume(st, card, instance, ready, items, reported, results);
  } catch (e) {
    thrown = `Exporter error: ${messageOf(e)}`;
  }
  // Nothing of this instance is in flight any more, whatever the exporter left unreported.
  st.progress.fileEnded();
  // The sidecars the instance placed are recorded once its export has ended, not as each result arrives (R787): the exporter has settled its
  // writes by now, so a card sidecar it reported is what its destination holds. Recorded for a cancelled job too: the bytes are there.
  for (const r of results) recordSidecars(st, instance, r);
  // Under a cancel, an abort the exporter raised is the cancel itself, and unreported files are cancelled.
  if (st.token.cancelled) {
    // The end-of-job hook is a step the job owed (a snapshot, a manifest): left out, the job is not one that ended whole.
    if (ready.exporter.afterJob !== undefined) st.stopSkipped = true;
    return;
  }
  if (thrown !== undefined) st.log('error', `Exporter "${instance.name}" (${instance.id}) stopped: ${thrown}`);
  const unreported = items.filter((i) => !reported.has(i.file));
  recordFailures(st, card, instance, unreported, thrown ?? 'No result from exporter');
  st.progress.writeOff(instance.id, itemBytes(st, unreported, sidecarCount(st, instance)));
  await finishJob(st, instance, ready, results);
  const failed = items.some(({ p }) => p.results.some((r) => r.exporter_id === instance.id && r.status === 'failed'));
  st.progress.status(instance.id, failed ? 'failed' : 'done');
}

/**
 * The exporter's end-of-job hook (R469), once the instance's results are recorded: given every result it reported. A throw
 * is a warning in the job log and nothing more; the job's outcome is what its files say.
 */
async function finishJob(st: JobState, instance: ExporterInstance, { exporter, ctx }: Ready, results: FileResult[]): Promise<void> {
  if (exporter.afterJob === undefined) return;
  try {
    await exporter.afterJob(ctx, results);
  } catch (e) {
    st.log('warn', `Exporter "${instance.name}" (${instance.id}) could not finish the job: ${messageOf(e)}`);
  }
}

/** The exporter, its context and `validate()`; any problem comes back as one message. */
async function prepare(
  st: JobState,
  card: MountedCard,
  instance: ExporterInstance,
  bytesTotal: number,
): Promise<Ready | string> {
  const type = st.deps.plugins.exporters.get(instance.type);
  if (type === undefined) return `Unknown exporter type "${instance.type}"`;
  const parsed = type.config.safeParse(instance.config);
  if (!parsed.success) return invalidSettings(parsed.error.issues);
  let ready: Ready;
  try {
    const exporter = type.create(instance.id, parsed.data);
    const ctx = jobContext(st, card, bytesTotal, (bytes, current) => st.progress.bytes(instance.id, bytes, current), instance.id);
    ready = { exporter, ctx, local: type.producesLocalCopy === true };
  } catch (e) {
    return messageOf(e);
  }
  return (await validationProblem(ready)) ?? ready;
}

/** What the instance's `validate()` finds wrong, as one message, or undefined. */
async function validationProblem({ exporter, ctx }: Ready): Promise<string | undefined> {
  try {
    const problems = await exporter.validate(ctx);
    return problems.length > 0 ? problems.join('; ') : undefined;
  } catch (e) {
    return messageOf(e);
  }
}

/**
 * The file each recorded result row is about (a derived file shares its source's row, and its location carries the variant, so the
 * row alone cannot tell them apart). Rows seeded by a retry are not here, and are not an earlier instance's result of this job.
 */
const rowFiles = new WeakMap<ExportResultRow, MediaFile>();

/** A row's result as a later instance reads it: the location without the variant prefix the importer stores (R127, R143). */
function earlierOf(row: LandedResult, file: MediaFile): EarlierResult[] {
  // The columns are nullable in the schema only; the importer always writes both.
  if (row.exporter_id === null || row.status === null) return [];
  const prefix = file.variant === undefined ? '' : `${file.variant}:`;
  const location = row.location?.slice(prefix.length) ?? '';
  return [
    {
      exporter_id: row.exporter_id,
      status: row.status as EarlierResult['status'],
      ...(location === '' ? {} : { location }),
      ...(row.verified === null ? {} : { verified: row.verified !== 0 }),
      ...(row.error === null ? {} : { error: row.error }),
    },
  ];
}

/**
 * The variants the job's files are derived as. A result stored since migration 0014 names its variant in a column and needs no
 * guess; one stored before it (`variant` null) is told by a location that starts with one of these (`proxy:`, R127), and only
 * the current job's outputs are known, which is every variant such a row can be asked about.
 */
function variantsOf(st: JobState): string[] {
  return [...new Set(st.pending.flatMap((p) => p.outputs ?? []).flatMap((f) => (f.variant === undefined ? [] : [f.variant])))];
}

/**
 * Whether an earlier job's stored result is about `file`, matched on the stored variant (R636 b): a derived file's results carry its
 * variant, the original's an empty one (R733), so the results of a variant this retry no longer derives belong to no file of it. A row from
 * before migration 0014 has a null variant, so its location's prefix decides, for the variants this job derives.
 */
function isResultOf(row: LandedResult, file: MediaFile, variants: readonly string[]): boolean {
  if (row.variant !== null) return row.variant === (file.variant ?? '');
  const location = row.location ?? '';
  if (file.variant !== undefined) return location.startsWith(`${file.variant}:`);
  return !variants.some((v) => location.startsWith(`${v}:`));
}

/**
 * `ExportContext.earlierResults` (R591): the results of the instances that ran before `instanceId` for a file. In a Retry those start
 * with what the chain's earlier jobs landed for it (final review I-1: the instances that landed it ran in a job this one retries),
 * oldest job first; then the rows the importer holds in memory for this job. Instances run strictly in order, so every row but the
 * instance's own is an earlier one.
 */
function earlierResultsFor(st: JobState, instanceId?: string): (file: MediaFile) => readonly EarlierResult[] {
  const rows = new Map(st.pending.map((p) => [p.rowId, p]));
  let variants: string[] | undefined;
  return (file) => {
    const p = rows.get(file.fileRowId);
    variants ??= variantsOf(st);
    const known = variants;
    const chain = (p?.retry?.landedResults ?? []).filter((row) => row.exporter_id !== instanceId && isResultOf(row, file, known));
    const own = (p?.results ?? []).filter((row) => row.exporter_id !== instanceId && rowFiles.get(row) === file);
    return [...chain, ...own].flatMap((row) => earlierOf(row, file));
  };
}

/**
 * What the exporters are told of a card's source (R668): for a drop folder card, its effective `after_import` (the card's rule over
 * the instance's setting, asked of the source itself); nothing for any other source, so no other exporter sees a `source`. While a settings
 * repair has dropped a destination (`held`, D58) the policy told is `keep` whatever the rule says: the Folder exporter then copies and does not
 * link the original into place, which would take it out of the drop folder before any other destination had it.
 */
export function exportSourceOf(entry: Pick<SourceEntry, 'flow' | 'source'> | undefined, rules: CardRules | null, held = false): ExportContext['source'] {
  const source = dropSourceOf(entry);
  if (source === undefined) return undefined;
  return { kind: 'drop', after_import: held ? 'keep' : source.afterImportFor(rules) };
}

/**
 * `ExportContext.source` for one instance: the card's source plus the kinds this instance is the only destination of (R704). "Only"
 * is over the card's ENABLED instances (`resolved.exporters`), never the job's own list: an Import ▾ to some instances or a Retry
 * of the failed ones narrows the job, not the card's destinations, and a file an enabled instance outside the job has not received
 * must stay in the drop folder (D1, C1-05). The transform stage (no instance) is the sole destination of nothing.
 */
function sourceFor(st: JobState, card: MountedCard, instanceId: string | undefined): ExportContext['source'] {
  if (card.source === undefined) return undefined;
  const instance = card.instances.find((i) => i.id === instanceId);
  return {
    ...card.source,
    only: instance === undefined ? [] : soleTakerKinds(instance, card.resolved.exporters, st.deps.plugins),
    derived: rowsWithDerived(st),
  };
}

/**
 * The rows of the job that have derived files to export besides their original (a proxy, a preview, a conversion), for any instance: the
 * Folder's fast path copies such an original and leaves its drop-folder name for the After import step, as a derived file that fails is made again
 * from it by a Retry (C1-02, C4-07, R797). Known once the transform stage has run, which is before any exporter's context is built.
 */
function rowsWithDerived(st: JobState): ReadonlySet<number> {
  return new Set(st.pending.filter((p) => outputsOf(p).some((f) => f !== p.media)).map((p) => p.rowId));
}

/** The context a plugin gets in this job: an exporter instance (`instanceId`, whose own results `earlierResults` leaves out), or the transform stage. */
export function jobContext(
  st: JobState,
  card: MountedCard,
  bytesTotal: number,
  onProgress: (bytes: number, current?: string) => void,
  instanceId?: string,
): ExportContext {
  const seqs = new Map(st.pending.map((p) => [p.rowId, p.seq]));
  return makeExportContext({
    jobId: st.job.id,
    volume: card.volume,
    workDir: st.workDir,
    bytesTotal,
    wantSha1: card.wantSha1,
    token: st.token,
    bus: st.deps.bus,
    db: st.deps.db,
    importedAt: st.importedAt,
    card: cardName(card.volume),
    tz: st.deps.tz,
    host: st.deps.host ?? hostname(),
    appVersion: st.deps.appVersion ?? 'dev',
    source: sourceFor(st, card, instanceId),
    seqOf: (file) => seqs.get(file.fileRowId) ?? 0,
    earlierResults: earlierResultsFor(st, instanceId),
    onProgress,
  });
}

/**
 * The file a result is about: the very object the exporter was given, else (an exporter that
 * reports a copy) the first file of its row with its variant and relpath that has no result yet:
 * one transform may derive several files of one variant from a file.
 */
function itemFor(r: FileResult, byRow: ReadonlyMap<number, Item[]>, reported: ReadonlySet<MediaFile>): Item | undefined {
  const items = byRow.get(r.file.fileRowId) ?? [];
  const isCopyOf = ({ file }: Item): boolean =>
    !reported.has(file) && file.variant === r.file.variant && file.relpath === r.file.relpath;
  return items.find((i) => i.file === r.file) ?? items.find((item) => isCopyOf(item));
}

/**
 * One `export()` call per instance per job (the folder exporter's in-job duplicates live per call). `results` collects
 * every result the exporter reported for a file it was given, for its `afterJob`.
 */
async function consume(
  st: JobState,
  card: MountedCard,
  instance: ExporterInstance,
  ready: Ready,
  items: Item[],
  reported: Set<MediaFile>,
  results: FileResult[],
): Promise<void> {
  const byRow = Map.groupBy(items, (i) => i.p.rowId);
  for await (const r of ready.exporter.export(items.map((i) => i.file), ready.ctx)) {
    const item = itemFor(r, byRow, reported);
    if (item === undefined) {
      st.log('warn', `Exporter "${instance.name}" reported a file it was not given: ${r.file.relpath}`);
    } else {
      reported.add(item.file);
      results.push(r);
      recordResult(st, card, instance, item, r, ready.local);
    }
    // An orderly stop (a soft cancel) lets the exporter end by itself: it starts no new file and reports the ones in flight. A hard cancel stops reading here.
    if (st.token.hardCancelled) break;
  }
}

/**
 * The row of `item`'s result; a derived file's location carries its variant (`proxy:/photos/…`,
 * R127), and a failed one's is the variant alone (`proxy:`, R143), so it never reads as the original's.
 */
function resultRow(st: JobState, item: Item, instance: ExporterInstance, r: Omit<FileResult, 'file'>): ExportResultRow {
  const { variant } = item.file;
  const location = variant === undefined ? r.location : `${variant}:${r.location ?? ''}`;
  const row: ExportResultRow = {
    job_id: st.job.id,
    file_rowid: item.p.rowId,
    exporter_id: instance.id,
    status: r.status,
    location: location ?? null,
    verified: r.verified === undefined ? null : Number(r.verified),
    error: r.error ?? null,
    // Named in its own column, an original's as an empty one, so a Retry tells a derived file's results from the original's without
    // reading the location (R636 b); null is left to the rows from before migration 0014 (R733).
    variant: variant ?? '',
    // Where a done result landed, for the destinations a path does not name (rclone, restic, Immich): a later job's step trusts this result
    // only while the instance still goes there (D49, R870).
    destination: r.status === 'failed' ? null : (identityOf(instance, st.deps.plugins) ?? null),
  };
  rowFiles.set(row, item.file);
  return row;
}

function recordResult(
  st: JobState,
  card: MountedCard,
  instance: ExporterInstance,
  item: Item,
  r: FileResult,
  local: boolean,
): void {
  // An abort the exporter marked, reported after the cancel, is the cancel's doing: the file stays unreported, so it ends cancelled.
  if (st.token.cancelled && r.status === 'failed' && r.aborted === true) {
    st.progress.fileEnded(item.file.relpath);
    return;
  }
  const { p, file } = item;
  const row = resultRow(st, item, instance, r);
  st.deps.db.insert(exportResults).values(row).run();
  p.results.push(row);
  if (hasEveryFile(p, instance.id)) recordInstanceHas(st, p, instance.id);
  // Later instances read each file's own local copy (the folder exporter already moved `path` on the object it was given).
  if (local && r.status !== 'failed') {
    file.path = r.file.path;
    file.checksum ??= r.file.checksum;
  }
  st.progress.reported(instance.id, fileBytes(st, file, sidecarCount(st, instance)), r.status !== 'failed', file.relpath);
  if (isCardReadError(item, instance.id, r)) markReadError(st, p, r.error ?? READ_ERROR_PREFIX);
  else settleIfComplete(st, card, p);
}

/**
 * The sidecars of the card this instance itself placed for the file (`FileResult.sidecars`, D1, R745), one `sidecar_copies` row each by
 * the sidecar's own key under the card. Written whatever the file's status: a clip that failed after its sidecars landed leaves them
 * there, and a Retry copies only the clip's essential files. It changes no row status, counter or job outcome. A name the scan did not
 * list as a sidecar of this job (an exporter reporting what it was not given) records nothing.
 */
function recordSidecars(st: JobState, instance: ExporterInstance, r: FileResult): void {
  const instanceId = instance.id;
  const placed = (r.sidecars ?? []).flatMap((relpath) => {
    const sidecar = st.sidecarSources.get(relpath);
    return sidecar === undefined ? [] : [sidecar];
  });
  if (placed.length === 0) return;
  const at = st.now().toISOString();
  const destination = identityOf(instance, st.deps.plugins) ?? null;
  st.deps.db.transaction((tx) => {
    for (const { relpath, size, mtime } of placed) {
      const where = r.sidecarAt?.[relpath];
      const row = { volume_id: st.job.volumeId, relpath, size, mtime, exporter_id: instanceId, job_id: st.job.id, copied_at: at, location: where?.location ?? null, xxh128: where?.xxh128 ?? null, destination };
      // The latest placement is the one that stands: a file placed again by a later job replaced the earlier copy.
      tx.insert(sidecarCopies)
        .values(row)
        .onConflictDoUpdate({
          target: [sidecarCopies.volume_id, sidecarCopies.relpath, sidecarCopies.size, sidecarCopies.mtime, sidecarCopies.exporter_id],
          set: { job_id: row.job_id, copied_at: at, location: row.location, xxh128: row.xxh128, destination },
        })
        .run();
    }
  });
}

/**
 * The instance did or skipped each file it owes the row: the original and every derived file share
 * it (R127), so it has the file only once all of them landed, as `fileStatusFrom` counts it.
 */
function hasEveryFile(p: PendingFile, instanceId: string): boolean {
  const own = p.results.filter((r) => r.exporter_id === instanceId);
  return own.length === resultsOwed(p) && own.every((r) => r.status !== 'failed');
}

/**
 * A read error makes the file unreadable (`failed` / `read_error`) only while no other instance
 * has it. Once another instance did or skipped it, in this job or, for a retried file, in the job
 * it retries (R22), the file landed somewhere: the failed read is this instance's problem and the
 * file ends `partial` (or plain `failed` in a retry), so it stays retryable. A derived file is
 * read from the work dir, not the card, so its read error is never the card's.
 */
function isCardReadError({ p, file }: Item, instanceId: string, r: FileResult): boolean {
  if (file.derivedFrom !== undefined) return false;
  if (r.status !== 'failed' || r.error?.startsWith(READ_ERROR_PREFIX) !== true) return false;
  return !landed(p, instanceId);
}

/** One `failed` row per file for this instance, then settle whatever that completes. */
function recordFailures(
  st: JobState,
  card: MountedCard,
  instance: ExporterInstance,
  items: Item[],
  error: string,
): void {
  if (items.length === 0) return;
  const failures = items.map((item) => ({ p: item.p, row: resultRow(st, item, instance, { status: 'failed', error }) }));
  st.deps.db.transaction((tx) => {
    for (const { row } of failures) tx.insert(exportResults).values(row).run();
  });
  for (const { p, row } of failures) p.results.push(row);
  for (const p of new Set(failures.map((f) => f.p))) settleIfComplete(st, card, p);
}

/** An instance that cannot run: logged, and a `system.error` (an unmounted root, a full disk, a broken config). */
function reportUnusable(st: JobState, instance: ExporterInstance, items: Item[], error: string): void {
  st.log('error', `Exporter "${instance.name}" (${instance.id}) skipped: ${error}`);
  notifyJob(st, 'system.error', `Exporter "${instance.name}" (${instance.id}): ${error}`);
  st.progress.writeOff(instance.id, itemBytes(st, items, sidecarCount(st, instance)));
  st.progress.status(instance.id, 'failed');
}

/** An instance that cannot run while others do: reported, and `failed` for every file it would have had. */
function failInstance(st: JobState, card: MountedCard, instance: ExporterInstance, items: Item[], error: string): void {
  reportUnusable(st, instance, items, error);
  recordFailures(st, card, instance, items, error);
}
