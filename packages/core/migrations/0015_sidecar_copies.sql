CREATE TABLE `sidecar_copies` (
	`volume_id` text NOT NULL,
	`relpath` text NOT NULL,
	`size` integer NOT NULL,
	`mtime` integer NOT NULL,
	`exporter_id` text NOT NULL,
	`job_id` integer,
	`copied_at` text,
	PRIMARY KEY(`volume_id`, `relpath`, `size`, `mtime`, `exporter_id`)
);
--> statement-breakpoint
CREATE INDEX `ix_sidecar_copies_volume` ON `sidecar_copies` (`volume_id`);--> statement-breakpoint
CREATE INDEX `ix_job_files_checksum` ON `job_files` (`checksum`);