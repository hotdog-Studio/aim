PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_jobs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`volume_id` text,
	`trigger` text,
	`exporters` text,
	`status` text,
	`phase` text,
	`files_total` integer DEFAULT 0,
	`files_done` integer DEFAULT 0,
	`files_skipped` integer DEFAULT 0,
	`files_failed` integer DEFAULT 0,
	`files_ignored` integer DEFAULT 0,
	`files_partial` integer DEFAULT 0,
	`bytes_total` integer DEFAULT 0,
	`bytes_done` integer DEFAULT 0,
	`photos` integer DEFAULT 0,
	`videos` integer DEFAULT 0,
	`audio` integer DEFAULT 0,
	`date_min` text,
	`date_max` text,
	`settings_snapshot` text,
	`message` text,
	`started_at` text,
	`finished_at` text,
	`retry_of` integer
);
--> statement-breakpoint
INSERT INTO `__new_jobs`("id", "volume_id", "trigger", "exporters", "status", "phase", "files_total", "files_done", "files_skipped", "files_failed", "files_ignored", "files_partial", "bytes_total", "bytes_done", "photos", "videos", "audio", "date_min", "date_max", "settings_snapshot", "message", "started_at", "finished_at", "retry_of") SELECT "id", "volume_id", "trigger", "exporters", "status", "phase", "files_total", "files_done", "files_skipped", "files_failed", "files_ignored", "files_partial", "bytes_total", "bytes_done", "photos", "videos", "audio", "date_min", "date_max", "settings_snapshot", "message", "started_at", "finished_at", "retry_of" FROM `jobs`;--> statement-breakpoint
DROP TABLE `jobs`;--> statement-breakpoint
ALTER TABLE `__new_jobs` RENAME TO `jobs`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `ix_jobs_started` ON `jobs` ("started_at" DESC);