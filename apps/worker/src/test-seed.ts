import { eq } from 'drizzle-orm';
import { exportResults, jobFiles, jobLog, jobs, notifications, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { NOTIFICATION_KEEP_DAYS, NOTIFICATION_KEEP_MAX, NOTIFY_EVENTS } from '@aim/core/notifications';
import type { NotifyEventName } from '@aim/core/notifications';
import { z } from 'zod';
import { counterColumns, countsFromRows } from './counters.ts';
import { ValidationError, fieldErrors } from './errors.ts';
import { USER_CANCEL } from './jobs.ts';
import { INTERRUPTED } from './lifecycle.ts';

/**
 * The body of `POST /test/seed` (Task 178, SH-07, D35): history a test could otherwise reach only through hundreds of real jobs.
 * Every time is counted back from `at`, which the caller names, so the rows are the same on every run (R501).
 */

/** The most jobs one seed writes. */
const MAX_JOBS = 2000;
/** The most notifications one seed writes: the notifications page keeps the newest this many (R321), so a seed of more would lose its oldest at the next real event. */
const MAX_NOTIFICATIONS = NOTIFICATION_KEEP_MAX;
/** The most files a seeded job lists. */
const MAX_FILES = 50;
/** The most file rows one seed writes (jobs times files): one transaction of more would hold the worker's event loop for seconds. */
const MAX_FILE_ROWS = 20_000;
/** How long the worker keeps what the seed writes: notifications by their time (every real event prunes), job-log lines by the job's end (start-up and daily). */
const KEEP_DAYS = NOTIFICATION_KEEP_DAYS;
const DAY_MS = 86_400_000;

const MIN_MS = 60_000;
/** A seeded job takes this long: it finishes two minutes after it starts. */
const JOB_MIN = 2;
/** The exporter every seeded job's results name. */
const EXPORTER = { id: 'seed-folder', name: 'Seed folder', type: 'folder' } as const;

const SeedVolumeSchema = z.strictObject({
  id: z.string().min(1),
  label: z.string().optional(),
  nickname: z.string().optional(),
  vendor: z.string().optional(),
  model: z.string().optional(),
  fstype: z.string().optional(),
  size: z.number().int().min(0).optional(),
});

const SeedJobSchema = z.strictObject({
  volume: z.string().min(1),
  /** `interrupted` is what a restart leaves: a failed job whose message says so. */
  status: z.enum(['success', 'partial', 'failed', 'cancelled', 'interrupted']).default('success'),
  /** How many jobs this entry stands for. */
  count: z.number().int().min(1).max(MAX_JOBS).default(1),
  files: z.number().int().min(0).max(MAX_FILES).default(3),
  /** The failure text of a `failed` or `partial` job. */
  message: z.string().optional(),
});

const SeedNotificationSchema = z.strictObject({
  count: z.number().int().min(1).max(MAX_NOTIFICATIONS).default(1),
  event: z.enum(NOTIFY_EVENTS).default('job.finished'),
  read: z.boolean().default(false),
  level: z.enum(['info', 'warn', 'error']).optional(),
  title: z.string().optional(),
  body: z.string().optional(),
  job_id: z.number().int().optional(),
});

export const SeedBodySchema = z
  .strictObject({
    /** The instant everything is counted back from: a UTC ISO-8601 time. */
    at: z.iso.datetime(),
    /** The minutes between two seeded jobs, and between two notifications. */
    step_min: z.number().int().min(1).max(1440).default(10),
    volumes: z.array(SeedVolumeSchema).default([]),
    jobs: z.array(SeedJobSchema).default([]),
    notifications: z.array(SeedNotificationSchema).default([]),
  })
  .superRefine((body, ctx) => {
    const totals = { jobs: body.jobs.reduce((sum, spec) => sum + spec.count, 0), notifications: body.notifications.reduce((sum, spec) => sum + spec.count, 0) };
    if (totals.jobs > MAX_JOBS) ctx.addIssue({ code: 'custom', path: ['jobs'], message: `At most ${MAX_JOBS} jobs in one seed` });
    if (totals.notifications > MAX_NOTIFICATIONS) {
      ctx.addIssue({ code: 'custom', path: ['notifications'], message: `At most ${MAX_NOTIFICATIONS} notifications in one seed: the notifications page keeps no more` });
    }
    const fileRows = body.jobs.reduce((sum, spec) => sum + spec.count * spec.files, 0);
    if (fileRows > MAX_FILE_ROWS) ctx.addIssue({ code: 'custom', path: ['jobs'], message: `At most ${MAX_FILE_ROWS} files in one seed (jobs times files)` });
    body.jobs.forEach((job, i) => {
      // A partial job has files that landed and files that did not; one file cannot be both.
      if (job.status === 'partial' && job.files < 2) ctx.addIssue({ code: 'custom', path: ['jobs', i, 'files'], message: 'A partial job needs at least 2 files' });
    });
  });

type SeedBody = z.infer<typeof SeedBodySchema>;
type SeedJob = SeedBody['jobs'][number];
type SeedNotification = SeedBody['notifications'][number];

/** What the writers use: `db` and its transaction both have these. */
type Writer = Pick<Db, 'select' | 'insert' | 'update'>;

/** The ids a seed wrote, for a test that links to them. */
interface Written {
  count: number;
  first_id?: number;
  last_id?: number;
}

export interface SeedResult {
  jobs: Written;
  notifications: Written;
}

/**
 * The body as zod parses it; anything it refuses is the usual 400 with its field paths. Also refused (path `at`): a seed whose oldest
 * row is more than `KEEP_DAYS` before `nowMs`. The worker prunes notifications older than that after every real event and job-log lines
 * at start-up and daily, so such a row would be written and silently lost; a caller counts `at` back from today instead. `nowMs` is the
 * clock of the check alone (a test injects one, R501): no time is written from it.
 */
export function parseSeedBody(body: unknown, nowMs: number = Date.now()): SeedBody {
  const parsed = SeedBodySchema.safeParse(body);
  if (!parsed.success) throw new ValidationError(fieldErrors(parsed.error.issues));
  const seed = parsed.data;
  const rows = Math.max(seed.jobs.reduce((sum, spec) => sum + spec.count, 0), seed.notifications.reduce((sum, spec) => sum + spec.count, 0));
  const oldest = Date.parse(seed.at) - rows * seed.step_min * MIN_MS;
  if (oldest < nowMs - KEEP_DAYS * DAY_MS) {
    const message = `The oldest seeded row (${new Date(oldest).toISOString()}) is more than ${KEEP_DAYS} days old; the worker would prune it. Count "at" back from today`;
    throw new ValidationError([{ path: 'at', message }]);
  }
  return seed;
}

/** How many of a job's files landed, and what the rest ended as. */
function fileStatuses(job: SeedJob): string[] {
  const n = job.files;
  const rest = (landed: number, status: string): string[] => Array.from({ length: n }, (_, i) => (i < landed ? 'imported' : status));
  switch (job.status) {
    case 'success':
      return rest(n, 'imported');
    case 'partial':
      return rest(n - 1, 'failed');
    case 'failed':
      return rest(0, 'failed');
    default:
      return rest(Math.floor(n / 2), 'cancelled');
  }
}

/** The job's own `status` and `message` columns. */
function endOf(job: SeedJob): { status: string; message: string | null } {
  const failure = job.message ?? 'Seeded failure';
  switch (job.status) {
    case 'failed':
      return { status: 'failed', message: failure };
    case 'interrupted':
      return { status: 'failed', message: INTERRUPTED };
    case 'cancelled':
      return { status: 'cancelled', message: USER_CANCEL };
    case 'partial':
      return { status: 'partial', message: null };
    default:
      return { status: 'success', message: null };
  }
}

const SNAPSHOT = JSON.stringify({ version: 1, exporters: [{ ...EXPORTER, order: 0, enabled: true, config: { root: '/seed' } }] });

/** Writes one finished job with its files, results and log; returns its id. */
function writeJob(db: Writer, job: SeedJob, seq: number, startMs: number): number {
  const started = new Date(startMs).toISOString();
  const finished = new Date(startMs + JOB_MIN * MIN_MS).toISOString();
  const statuses = fileStatuses(job);
  const failure = job.message ?? 'Seeded failure';
  const end = endOf(job);
  const id = db
    .insert(jobs)
    .values({
      volume_id: job.volume,
      trigger: 'auto',
      exporters: JSON.stringify([EXPORTER.id]),
      status: end.status,
      phase: 'finishing',
      files_total: statuses.length,
      bytes_total: statuses.reduce((sum, _s, i) => sum + 4_000_000 + i, 0),
      settings_snapshot: SNAPSHOT,
      message: end.message,
      started_at: started,
      finished_at: finished,
    })
    .returning({ id: jobs.id })
    .get().id;
  statuses.forEach((status, i) => {
    const row = db
      .insert(jobFiles)
      .values({
        job_id: id,
        relpath: `DCIM/100SEED/SEED${String(seq).padStart(4, '0')}_${String(i + 1).padStart(4, '0')}.JPG`,
        size: 4_000_000 + i,
        mtime: startMs,
        taken_at: started,
        camera: 'Seed Camera',
        status,
        support: 0,
      })
      .returning({ id: jobFiles.id })
      .get();
    if (status === 'cancelled') return;
    const failed = status === 'failed';
    db.insert(exportResults)
      .values({
        job_id: id,
        file_rowid: row.id,
        exporter_id: EXPORTER.id,
        status: failed ? 'failed' : 'done',
        location: failed ? null : `/seed/${seq}/${i + 1}.JPG`,
        verified: failed ? 0 : 1,
        error: failed ? failure : null,
        variant: '',
      })
      .run();
  });
  const rows = db.select().from(jobFiles).where(eq(jobFiles.job_id, id)).all();
  const results = db.select().from(exportResults).where(eq(exportResults.job_id, id)).all();
  db.update(jobs).set(counterColumns(countsFromRows(rows, results), rows)).where(eq(jobs.id, id)).run();
  const lines = [
    { ts: started, level: 'info', line: `Import of ${statuses.length} files started` },
    { ts: finished, level: end.status === 'success' ? 'info' : 'warn', line: end.message ?? `Import ${end.status}` },
  ];
  for (const l of lines) db.insert(jobLog).values({ job_id: id, ...l }).run();
  return id;
}

/** One kept entry, written unread unless it is `read` (a minute after it was raised). */
function writeNotification(db: Writer, spec: SeedNotification, n: number, tsMs: number): number {
  const ts = new Date(tsMs).toISOString();
  const level = spec.level ?? levelOf(spec.event);
  return db
    .insert(notifications)
    .values({
      ts,
      event: spec.event,
      level,
      title: spec.title ?? `Seeded notification ${n}`,
      body: spec.body ?? `Written by the test seed at ${ts}.`,
      job_id: spec.job_id ?? null,
      volume_id: null,
      read_at: spec.read ? new Date(tsMs + MIN_MS).toISOString() : null,
    })
    .returning({ id: notifications.id })
    .get().id;
}

const levelOf = (event: NotifyEventName): 'info' | 'error' => (event === 'job.problem' || event === 'system.error' ? 'error' : 'info');

const repeated = <T extends { count: number }>(specs: T[]): T[] => specs.flatMap((spec) => Array.from({ length: spec.count }, () => spec));

/** The ids first and last written, or only the count when nothing was. */
function written(ids: number[]): Written {
  return ids.length === 0 ? { count: 0 } : { count: ids.length, first_id: ids[0]!, last_id: ids.at(-1)! };
}

/** Writes the body in one transaction: all of it or, on an error, none. */
export function seedHistory(db: Db, body: SeedBody): SeedResult {
  const atMs = Date.parse(body.at);
  const stepMs = body.step_min * MIN_MS;
  const plan = repeated(body.jobs);
  const entries = repeated(body.notifications);
  return db.transaction((tx) => {
    const firstStart = new Map<string, number>();
    const jobIds = plan.map((job, i) => {
      const startMs = atMs - (plan.length - i) * stepMs;
      if (!firstStart.has(job.volume)) firstStart.set(job.volume, startMs);
      return writeJob(tx, job, i + 1, startMs);
    });
    const known = new Map(body.volumes.map((v) => [v.id, v]));
    for (const id of new Set([...known.keys(), ...firstStart.keys()])) {
      const given = known.get(id);
      const seen = new Date(firstStart.get(id) ?? atMs).toISOString();
      tx.insert(volumes)
        .values({ id, label: given?.label ?? id, nickname: given?.nickname, vendor: given?.vendor, model: given?.model, fstype: given?.fstype, size: given?.size, first_seen: seen, last_seen: body.at })
        .onConflictDoNothing()
        .run();
    }
    const notificationIds = entries.map((spec, i) => writeNotification(tx, spec, i + 1, atMs - (entries.length - i) * stepMs));
    return { jobs: written(jobIds), notifications: written(notificationIds) };
  });
}
