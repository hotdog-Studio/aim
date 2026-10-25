CREATE TABLE `export_results` (
	`job_id` integer,
	`file_rowid` integer,
	`exporter_id` text,
	`status` text,
	`location` text,
	`verified` integer,
	`error` text
);
--> statement-breakpoint
CREATE INDEX `ix_export_results_job_file` ON `export_results` (`job_id`,`file_rowid`);--> statement-breakpoint
CREATE TABLE `imported_files` (
	`volume_id` text NOT NULL,
	`relpath` text NOT NULL,
	`size` integer NOT NULL,
	`mtime` integer NOT NULL,
	`job_id` integer,
	`imported_at` text,
	PRIMARY KEY(`volume_id`, `relpath`, `size`, `mtime`)
);
--> statement-breakpoint
CREATE INDEX `ix_imported_files_volume` ON `imported_files` (`volume_id`);--> statement-breakpoint
CREATE TABLE `job_files` (
	`id` integer PRIMARY KEY NOT NULL,
	`job_id` integer,
	`relpath` text,
	`size` integer,
	`mtime` integer,
	`taken_at` text,
	`camera` text,
	`thumb` integer DEFAULT 0,
	`checksum` text,
	`status` text,
	`reason` text,
	`previous_job_id` integer,
	`error` text,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `ix_job_files_job` ON `job_files` (`job_id`);--> statement-breakpoint
CREATE INDEX `ix_job_files_relpath` ON `job_files` (`relpath`);--> statement-breakpoint
CREATE TABLE `job_log` (
	`job_id` integer,
	`ts` text,
	`level` text,
	`line` text
);
--> statement-breakpoint
CREATE INDEX `ix_job_log_job` ON `job_log` (`job_id`);--> statement-breakpoint
CREATE TABLE `jobs` (
	`id` integer PRIMARY KEY NOT NULL,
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
	`date_min` text,
	`date_max` text,
	`settings_snapshot` text,
	`message` text,
	`started_at` text,
	`finished_at` text,
	`retry_of` integer,
	FOREIGN KEY (`volume_id`) REFERENCES `volumes`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `ix_jobs_started` ON `jobs` ("started_at" DESC);--> statement-breakpoint
CREATE TABLE `notification_log` (
	`ts` text,
	`notifier_id` text,
	`event` text,
	`job_id` integer,
	`ok` integer,
	`error` text
);
--> statement-breakpoint
CREATE TABLE `sessions` (
	`token_hash` text PRIMARY KEY NOT NULL,
	`user_id` integer NOT NULL,
	`csrf` text NOT NULL,
	`created_at` text NOT NULL,
	`expires_at` text NOT NULL,
	`ip` text,
	`user_agent` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `users` (
	`id` integer PRIMARY KEY NOT NULL,
	`username` text NOT NULL,
	`password_hash` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_username_unique` ON `users` (`username`);--> statement-breakpoint
CREATE TABLE `volumes` (
	`id` text PRIMARY KEY NOT NULL,
	`label` text,
	`vendor` text,
	`model` text,
	`fstype` text,
	`size` integer,
	`nickname` text,
	`ignored` integer DEFAULT 0,
	`rules` text,
	`first_seen` text,
	`last_seen` text
);
