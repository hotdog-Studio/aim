DROP INDEX `ix_job_files_relpath`;--> statement-breakpoint
CREATE INDEX `ix_job_files_relpath_job` ON `job_files` (`relpath`,`job_id`);