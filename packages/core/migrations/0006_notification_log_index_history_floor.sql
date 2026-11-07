ALTER TABLE `volumes` ADD `history_floor` integer;--> statement-breakpoint
CREATE INDEX `ix_notification_log_notification` ON `notification_log` (`notification_id`);