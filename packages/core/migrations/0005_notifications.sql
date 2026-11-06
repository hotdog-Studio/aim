CREATE TABLE `notifications` (
	`id` integer PRIMARY KEY NOT NULL,
	`ts` text NOT NULL,
	`event` text NOT NULL,
	`level` text NOT NULL,
	`title` text NOT NULL,
	`body` text NOT NULL,
	`job_id` integer,
	`volume_id` text,
	`read_at` text
);
--> statement-breakpoint
CREATE INDEX `ix_notifications_unread` ON `notifications` (`id`) WHERE read_at is null;--> statement-breakpoint
ALTER TABLE `notification_log` ADD `notification_id` integer;