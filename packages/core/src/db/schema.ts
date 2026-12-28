import { sql } from 'drizzle-orm';
import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const users = sqliteTable('users', {
  id: integer('id').primaryKey(),
  username: text('username').notNull().unique(),
  password_hash: text('password_hash').notNull(),
  created_at: text('created_at').notNull(),
});

export const sessions = sqliteTable('sessions', {
  token_hash: text('token_hash').primaryKey(),
  user_id: integer('user_id')
    .notNull()
    .references(() => users.id),
  csrf: text('csrf').notNull(),
  created_at: text('created_at').notNull(),
  expires_at: text('expires_at').notNull(),
  ip: text('ip'),
  user_agent: text('user_agent'),
  remember: integer('remember').notNull().default(0),
});

export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  revision: integer('revision').notNull().default(0),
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
  first_seen: text('first_seen'),
  last_seen: text('last_seen'),
  source_state: text('source_state'),
  // The id of the volume's newest job when "Forget history" last ran (null: never): the
  // ignored-once rule looks only at jobs above it, so the next import lists the ignored files
  // again, as a first import does.
  history_floor: integer('history_floor'),
});

export const jobs = sqliteTable(
  'jobs',
  {
    // AUTOINCREMENT: a job removed at its finish (a check that found nothing) never gives its id to the next job, so a stale page or an earlier event cannot show another job under that number.
    id: integer('id').primaryKey({ autoIncrement: true }),
    // The card's id, no foreign key since migration 0013: a job is history, so deleting a card keeps its jobs.
    volume_id: text('volume_id'),
    trigger: text('trigger'),
    exporters: text('exporters'),
    status: text('status'),
    phase: text('phase'),
    files_total: integer('files_total').default(0),
    files_done: integer('files_done').default(0),
    files_skipped: integer('files_skipped').default(0),
    files_failed: integer('files_failed').default(0),
    files_ignored: integer('files_ignored').default(0),
    files_partial: integer('files_partial').default(0),
    bytes_total: integer('bytes_total').default(0),
    bytes_done: integer('bytes_done').default(0),
    photos: integer('photos').default(0),
    videos: integer('videos').default(0),
    audio: integer('audio').default(0),
    date_min: text('date_min'),
    date_max: text('date_max'),
    settings_snapshot: text('settings_snapshot'),
    message: text('message'),
    started_at: text('started_at'),
    finished_at: text('finished_at'),
    retry_of: integer('retry_of'),
  },
  (t) => [index('ix_jobs_started').on(sql`${t.started_at} DESC`)],
);

export const jobFiles = sqliteTable(
  'job_files',
  {
    id: integer('id').primaryKey(),
    job_id: integer('job_id').references(() => jobs.id),
    relpath: text('relpath'),
    size: integer('size'),
    mtime: integer('mtime'),
    taken_at: text('taken_at'),
    camera: text('camera'),
    // 0: none. 1: a thumbnail in the job's own folder (`thumbPath`, made by an earlier version). From 64 to 512: the thumbnail store's file of this row's `checksum` at that size (`thumbStorePath`).
    thumb: integer('thumb').default(0),
    checksum: text('checksum'),
    status: text('status'),
    reason: text('reason'),
    previous_job_id: integer('previous_job_id'),
    error: text('error'),
    // 1 on the row of a support file, written with the inventory so a crash after the scan still knows it; null: unknown (an older row).
    support: integer('support'),
    // On a group member a merge replaced (reason `merged`): the relpath of the group's first file, whose row the merged file sits on. Null elsewhere, and on a row from before migration 0011.
    merged_head: text('merged_head'),
  },
  // By relpath then job: the web finds an already-imported file's row in its importing job, so a
  // filename every card repeats is no walk through every job that imported one (relpath alone
  // still uses its prefix).
  (t) => [
    index('ix_job_files_job').on(t.job_id),
    index('ix_job_files_relpath_job').on(t.relpath, t.job_id),
    // By content: a duplicate or a renamed copy finds the rows holding its bytes (the after-import step).
    index('ix_job_files_checksum').on(t.checksum),
  ],
);

export const exportResults = sqliteTable(
  'export_results',
  {
    job_id: integer('job_id'),
    file_rowid: integer('file_rowid'),
    exporter_id: text('exporter_id'),
    status: text('status'),
    location: text('location'),
    verified: integer('verified'),
    error: text('error'),
    // The variant of the derived file the result is about (`proxy`); '' for an original, null only for rows from before
    // migration 0014, whose derived files are told apart by the `<variant>:` prefix their location carries.
    variant: text('variant'),
    // Which destination the result landed at, for the instances whose id does not name it: rclone `remote:path`, the restic repository, the
    // Immich server's URL. The after-import step takes an earlier job's result as proof only while this is the instance's destination
    // now. Null for a Folder or Media server (its `location` is under the root), for a failed result, and for rows from before migration 0016.
    destination: text('destination'),
  },
  (t) => [index('ix_export_results_job_file').on(t.job_id, t.file_rowid)],
);

export const notificationLog = sqliteTable(
  'notification_log',
  {
    ts: text('ts'),
    notifier_id: text('notifier_id'),
    event: text('event'),
    job_id: integer('job_id'),
    ok: integer('ok'),
    error: text('error'),
    // The kept entry this delivery belongs to; null when the inbox did not keep the event, and on
    // every row from before migration 0005. No foreign key: the prune deletes both.
    notification_id: integer('notification_id'),
  },
  (t) => [index('ix_notification_log_notification').on(t.notification_id)],
);

/**
 * The notifications page's entries: one row per event AIM raised that
 * `general.inbox_events` keeps, written by the worker alone. `read_at` is null while unread.
 */
export const notifications = sqliteTable(
  'notifications',
  {
    id: integer('id').primaryKey(),
    ts: text('ts').notNull(),
    event: text('event').notNull(),
    level: text('level').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    job_id: integer('job_id'),
    volume_id: text('volume_id'),
    read_at: text('read_at'),
  },
  (t) => [index('ix_notifications_unread').on(t.id).where(sql`read_at is null`)],
);

export const importedFiles = sqliteTable(
  'imported_files',
  {
    volume_id: text('volume_id').notNull(),
    relpath: text('relpath').notNull(),
    size: integer('size').notNull(),
    mtime: integer('mtime').notNull(),
    job_id: integer('job_id'),
    imported_at: text('imported_at'),
    /** The file's xxh128 (hex) when known; null on a row from before migration 0009, which never matches a duplicate. */
    checksum: text('checksum'),
    /** The camera body: the file's EXIF serial number when it carried one; null otherwise (make and model do not identify a body). */
    body: text('body'),
  },
  (t) => [
    primaryKey({ columns: [t.volume_id, t.relpath, t.size, t.mtime] }),
    index('ix_imported_files_volume').on(t.volume_id),
    index('ix_imported_files_body_size').on(t.body, t.size),
  ],
);

/**
 * The dedupe index per exporter instance: one row each time an instance did or skipped a
 * file. A key in `imported_files` with no row here was indexed before migration 0003 and counts as
 * imported for every instance.
 */
export const importedFileExporters = sqliteTable(
  'imported_file_exporters',
  {
    volume_id: text('volume_id').notNull(),
    relpath: text('relpath').notNull(),
    size: integer('size').notNull(),
    mtime: integer('mtime').notNull(),
    exporter_id: text('exporter_id').notNull(),
    job_id: integer('job_id'),
    imported_at: text('imported_at'),
  },
  (t) => [
    primaryKey({ columns: [t.volume_id, t.relpath, t.size, t.mtime, t.exporter_id] }),
    index('ix_imported_file_exporters_volume').on(t.volume_id),
  ],
);

/**
 * The sidecars an exporter instance itself placed at its destination: one row per sidecar file (by its dedupe key under the
 * card) and instance, written when the exporter reports it in `FileResult.sidecars`. The after-import step of a drop folder takes a
 * sidecar only when every enabled instance that keeps bytes has a row. No counter, row status or job outcome reads this table.
 */
export const sidecarCopies = sqliteTable(
  'sidecar_copies',
  {
    volume_id: text('volume_id').notNull(),
    relpath: text('relpath').notNull(),
    size: integer('size').notNull(),
    mtime: integer('mtime').notNull(),
    exporter_id: text('exporter_id').notNull(),
    job_id: integer('job_id'),
    copied_at: text('copied_at'),
    // Where the copy landed and the XXH3-128 it was written with, when the exporter reported them; null in a row from before migration
    // 0016, which the step refuses. `destination` as on `export_results`.
    location: text('location'),
    xxh128: text('xxh128'),
    destination: text('destination'),
  },
  (t) => [
    primaryKey({ columns: [t.volume_id, t.relpath, t.size, t.mtime, t.exporter_id] }),
    index('ix_sidecar_copies_volume').on(t.volume_id),
  ],
);

export const jobLog = sqliteTable(
  'job_log',
  {
    job_id: integer('job_id'),
    ts: text('ts'),
    level: text('level'),
    line: text('line'),
  },
  (t) => [index('ix_job_log_job').on(t.job_id)],
);

export type UserRow = typeof users.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;
export type VolumeRow = typeof volumes.$inferSelect;
export type JobRow = typeof jobs.$inferSelect;
export type JobFileRow = typeof jobFiles.$inferSelect;
export type ExportResultRow = typeof exportResults.$inferSelect;
export type ImportedFileRow = typeof importedFiles.$inferSelect;
export type ImportedFileExporterRow = typeof importedFileExporters.$inferSelect;
export type SidecarCopyRow = typeof sidecarCopies.$inferSelect;
export type JobLogRow = typeof jobLog.$inferSelect;
export type NotificationLogRow = typeof notificationLog.$inferSelect;
export type NotificationRow = typeof notifications.$inferSelect;
