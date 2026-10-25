import { sql } from 'drizzle-orm';
import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const users = sqliteTable('users', {
  id: integer('id').primaryKey(),
  username: text('username').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  createdAt: text('created_at').notNull(),
});

export const sessions = sqliteTable('sessions', {
  tokenHash: text('token_hash').primaryKey(),
  userId: integer('user_id')
    .notNull()
    .references(() => users.id),
  csrf: text('csrf').notNull(),
  createdAt: text('created_at').notNull(),
  expiresAt: text('expires_at').notNull(),
  ip: text('ip'),
  userAgent: text('user_agent'),
});

export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

export const volumes = sqliteTable('volumes', {
  id: text('id').primaryKey(),
  label: text('label'),
  vendor: text('vendor'),
  model: text('model'),
  fstype: text('fstype'),
  size: integer('size'),
  nickname: text('nickname'),
  ignored: integer('ignored').default(0),
  rules: text('rules'),
  firstSeen: text('first_seen'),
  lastSeen: text('last_seen'),
});

export const jobs = sqliteTable(
  'jobs',
  {
    id: integer('id').primaryKey(),
    volumeId: text('volume_id').references(() => volumes.id),
    trigger: text('trigger'),
    exporters: text('exporters'),
    status: text('status'),
    phase: text('phase'),
    filesTotal: integer('files_total').default(0),
    filesDone: integer('files_done').default(0),
    filesSkipped: integer('files_skipped').default(0),
    filesFailed: integer('files_failed').default(0),
    filesIgnored: integer('files_ignored').default(0),
    filesPartial: integer('files_partial').default(0),
    bytesTotal: integer('bytes_total').default(0),
    bytesDone: integer('bytes_done').default(0),
    photos: integer('photos').default(0),
    videos: integer('videos').default(0),
    dateMin: text('date_min'),
    dateMax: text('date_max'),
    settingsSnapshot: text('settings_snapshot'),
    message: text('message'),
    startedAt: text('started_at'),
    finishedAt: text('finished_at'),
    retryOf: integer('retry_of'),
  },
  (t) => [index('ix_jobs_started').on(sql`${t.startedAt} DESC`)],
);

export const jobFiles = sqliteTable(
  'job_files',
  {
    id: integer('id').primaryKey(),
    jobId: integer('job_id').references(() => jobs.id),
    relpath: text('relpath'),
    size: integer('size'),
    mtime: integer('mtime'),
    takenAt: text('taken_at'),
    camera: text('camera'),
    thumb: integer('thumb').default(0),
    checksum: text('checksum'),
    status: text('status'),
    reason: text('reason'),
    previousJobId: integer('previous_job_id'),
    error: text('error'),
  },
  (t) => [index('ix_job_files_job').on(t.jobId), index('ix_job_files_relpath').on(t.relpath)],
);

export const exportResults = sqliteTable('export_results', {
  jobId: integer('job_id'),
  fileRowid: integer('file_rowid'),
  exporterId: text('exporter_id'),
  status: text('status'),
  location: text('location'),
  verified: integer('verified'),
  error: text('error'),
});

export const notificationLog = sqliteTable('notification_log', {
  ts: text('ts'),
  notifierId: text('notifier_id'),
  event: text('event'),
  jobId: integer('job_id'),
  ok: integer('ok'),
  error: text('error'),
});

export const importedFiles = sqliteTable(
  'imported_files',
  {
    volumeId: text('volume_id').notNull(),
    relpath: text('relpath').notNull(),
    size: integer('size').notNull(),
    mtime: integer('mtime').notNull(),
    jobId: integer('job_id'),
    importedAt: text('imported_at'),
  },
  (t) => [
    primaryKey({ columns: [t.volumeId, t.relpath, t.size, t.mtime] }),
    index('ix_imported_files_volume').on(t.volumeId),
  ],
);

export const jobLog = sqliteTable('job_log', {
  jobId: integer('job_id'),
  ts: text('ts'),
  level: text('level'),
  line: text('line'),
});

export type UserRow = typeof users.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;
export type VolumeRow = typeof volumes.$inferSelect;
export type JobRow = typeof jobs.$inferSelect;
export type JobFileRow = typeof jobFiles.$inferSelect;
export type ExportResultRow = typeof exportResults.$inferSelect;
export type ImportedFileRow = typeof importedFiles.$inferSelect;
export type JobLogRow = typeof jobLog.$inferSelect;
export type NotificationLogRow = typeof notificationLog.$inferSelect;
