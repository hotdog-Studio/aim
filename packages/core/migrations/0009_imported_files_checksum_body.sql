ALTER TABLE `imported_files` ADD `checksum` text;--> statement-breakpoint
ALTER TABLE `imported_files` ADD `body` text;--> statement-breakpoint
CREATE INDEX `ix_imported_files_body_size` ON `imported_files` (`body`,`size`);