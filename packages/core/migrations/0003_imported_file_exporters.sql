CREATE TABLE `imported_file_exporters` (
	`volume_id` text NOT NULL,
	`relpath` text NOT NULL,
	`size` integer NOT NULL,
	`mtime` integer NOT NULL,
	`exporter_id` text NOT NULL,
	`job_id` integer,
	`imported_at` text,
	PRIMARY KEY(`volume_id`, `relpath`, `size`, `mtime`, `exporter_id`)
);
--> statement-breakpoint
CREATE INDEX `ix_imported_file_exporters_volume` ON `imported_file_exporters` (`volume_id`);
--> statement-breakpoint
INSERT OR IGNORE INTO imported_file_exporters (volume_id, relpath, size, mtime, exporter_id, job_id, imported_at)
SELECT j.volume_id, f.relpath, f.size, f.mtime, r.exporter_id, j.id, i.imported_at
FROM export_results r
JOIN job_files f ON f.id = r.file_rowid AND f.job_id = r.job_id
JOIN jobs j ON j.id = r.job_id
JOIN imported_files i ON i.volume_id = j.volume_id AND i.relpath = f.relpath AND i.size = f.size AND i.mtime = f.mtime
WHERE r.exporter_id IS NOT NULL AND f.relpath IS NOT NULL AND f.size IS NOT NULL AND f.mtime IS NOT NULL AND j.volume_id IS NOT NULL
GROUP BY r.job_id, r.file_rowid, r.exporter_id
HAVING SUM(r.status = 'failed') = 0;