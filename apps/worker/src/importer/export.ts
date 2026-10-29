import { exportResults } from '@aim/core/db';
import type { ExportResultRow } from '@aim/core/db';
import { READ_ERROR_PREFIX } from '@aim/core/plugins';
import type { ExportContext, Exporter, FileResult, MediaFile } from '@aim/core/plugins';
import type { ExporterInstance } from '@aim/core/settings';
import { makeExportContext } from '../context.ts';
import { messageOf } from '../errors.ts';
import { cardName, markReadError, notifyJob, runsFor, setPhase, settleIfComplete } from './state.ts';
import type { JobState, MountedCard, PendingFile } from './state.ts';

type Exportable = PendingFile & { media: MediaFile };

interface Ready {
  readonly exporter: Exporter;
  readonly ctx: ExportContext;
  readonly local: boolean;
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

const sizeOf = (files: PendingFile[]): number => files.reduce((sum, p) => sum + p.scanned.size, 0);

/** Every instance in order; a broken one is recorded per file and the others still run. */
export async function exportPhase(st: JobState, card: MountedCard): Promise<void> {
  const first = exportable(st);
  if (first.length === 0) return;
  st.progress.instances(card.instances, first.length);
  for (const instance of card.instances) {
    if (st.token.cancelled) break;
    await runInstance(st, card, instance);
  }
  if (st.token.cancelled) st.progress.skipUnfinished();
}

async function runInstance(st: JobState, card: MountedCard, instance: ExporterInstance): Promise<void> {
  const files = exportable(st, instance.id);
  st.progress.begin(instance.id, files.length);
  const ready = await prepare(st, card, instance, files);
  if (typeof ready === 'string') {
    failInstance(st, card, instance, files, ready);
    return;
  }
  setPhase(st, ready.local ? 'copying' : 'uploading');
  let thrown: string | undefined;
  try {
    await consume(st, card, instance, ready, files);
  } catch (e) {
    thrown = `Exporter error: ${messageOf(e)}`;
  }
  // Under a cancel, an abort the exporter raised is the cancel itself, and unreported files are cancelled.
  if (st.token.cancelled) return;
  if (thrown !== undefined) st.log('error', `Exporter "${instance.name}" (${instance.id}) stopped: ${thrown}`);
  const unreported = files.filter((p) => !p.results.some((r) => r.exporter_id === instance.id));
  recordFailures(st, card, instance, unreported, thrown ?? 'No result from exporter');
  st.progress.writeOff(instance.id, sizeOf(unreported));
  const failed = files.some((p) => p.results.some((r) => r.exporter_id === instance.id && r.status === 'failed'));
  st.progress.status(instance.id, failed ? 'failed' : 'done');
}

/** The exporter, its context and `validate()`; any problem comes back as one message. */
async function prepare(
  st: JobState,
  card: MountedCard,
  instance: ExporterInstance,
  files: Exportable[],
): Promise<Ready | string> {
  const type = st.deps.plugins.exporters.get(instance.type);
  if (type === undefined) return `Unknown exporter type "${instance.type}"`;
  const parsed = type.config.safeParse(instance.config);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.map(String).join('.') || 'config'}: ${i.message}`);
    return `Invalid settings: ${issues.join('; ')}`;
  }
  try {
    const exporter = type.create(instance.id, parsed.data);
    const ctx = contextFor(st, card, instance, sizeOf(files));
    const problems = await exporter.validate(ctx);
    if (problems.length > 0) return problems.join('; ');
    return { exporter, ctx, local: type.producesLocalCopy === true };
  } catch (e) {
    return messageOf(e);
  }
}

function contextFor(st: JobState, card: MountedCard, instance: ExporterInstance, bytesTotal: number): ExportContext {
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
    seqOf: (file) => seqs.get(file.fileRowId) ?? 0,
    onProgress: (bytes, current) => st.progress.bytes(instance.id, bytes, current),
  });
}

/** One `export()` call per instance per job (the folder exporter's in-job duplicates live per call). */
async function consume(
  st: JobState,
  card: MountedCard,
  instance: ExporterInstance,
  ready: Ready,
  files: Exportable[],
): Promise<void> {
  const byRow = new Map(files.map((p) => [p.rowId, p]));
  for await (const r of ready.exporter.export(files.map((p) => p.media), ready.ctx)) {
    const p = byRow.get(r.file.fileRowId);
    if (p === undefined) st.log('warn', `Exporter "${instance.name}" reported a file it was not given: ${r.file.relpath}`);
    else recordResult(st, card, instance, p, r, ready.local);
    if (st.token.cancelled) break;
  }
}

function resultRow(st: JobState, p: PendingFile, instanceId: string, r: Omit<FileResult, 'file'>): ExportResultRow {
  return {
    job_id: st.job.id,
    file_rowid: p.rowId,
    exporter_id: instanceId,
    status: r.status,
    location: r.location ?? null,
    verified: r.verified === undefined ? null : Number(r.verified),
    error: r.error ?? null,
  };
}

function recordResult(
  st: JobState,
  card: MountedCard,
  instance: ExporterInstance,
  p: Exportable,
  r: FileResult,
  local: boolean,
): void {
  // An abort reported after the cancel is the cancel's doing: the file stays unreported, so it ends cancelled.
  if (st.token.cancelled && r.status === 'failed' && /abort/i.test(r.error ?? '')) return;
  const row = resultRow(st, p, instance.id, r);
  st.deps.db.insert(exportResults).values(row).run();
  p.results.push(row);
  // Later instances read the local copy (the folder exporter already moved `path` on this object).
  if (local && r.status !== 'failed') {
    p.media.path = r.file.path;
    p.media.checksum ??= r.file.checksum;
  }
  st.progress.reported(instance.id, p.scanned.size, r.status !== 'failed');
  if (isCardReadError(p, instance.id, r)) markReadError(st, p, r.error ?? READ_ERROR_PREFIX);
  else settleIfComplete(st, card, p);
}

/**
 * A read error makes the file unreadable (`failed` / `read_error`) only while no other instance
 * has it. Once another instance did or skipped it, the file landed somewhere: the failed read is
 * this instance's problem and the file ends `partial`, so it stays retryable.
 */
function isCardReadError(p: PendingFile, instanceId: string, r: FileResult): boolean {
  if (r.status !== 'failed' || r.error?.startsWith(READ_ERROR_PREFIX) !== true) return false;
  return !p.results.some((x) => x.exporter_id !== instanceId && x.status !== 'failed');
}

/** One `failed` row per file for this instance, then settle whatever that completes. */
function recordFailures(
  st: JobState,
  card: MountedCard,
  instance: ExporterInstance,
  files: PendingFile[],
  error: string,
): void {
  if (files.length === 0) return;
  const failures = files.map((p) => ({ p, row: resultRow(st, p, instance.id, { status: 'failed', error }) }));
  st.deps.db.transaction((tx) => {
    for (const { row } of failures) tx.insert(exportResults).values(row).run();
  });
  for (const { p, row } of failures) {
    p.results.push(row);
    settleIfComplete(st, card, p);
  }
}

/**
 * An instance that cannot run: logged, a `system.error` (an unmounted root, a full disk, a broken
 * config) and `failed` for every file it would have had.
 */
function failInstance(st: JobState, card: MountedCard, instance: ExporterInstance, files: Exportable[], error: string): void {
  st.log('error', `Exporter "${instance.name}" (${instance.id}) skipped: ${error}`);
  notifyJob(st, 'system.error', `Exporter "${instance.name}" (${instance.id}): ${error}`);
  recordFailures(st, card, instance, files, error);
  st.progress.writeOff(instance.id, sizeOf(files));
  st.progress.status(instance.id, 'failed');
}
