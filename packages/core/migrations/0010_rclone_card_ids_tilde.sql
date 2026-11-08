CREATE TEMP TABLE `aim_remap_remotes` AS SELECT DISTINCT json_extract(s.value, '$.config.remote') AS remote FROM json_each((SELECT value FROM settings WHERE key = 'app' AND json_valid(value)), '$.sources') AS s WHERE json_extract(s.value, '$.type') = 'rclone' AND typeof(json_extract(s.value, '$.config.remote')) = 'text';--> statement-breakpoint
CREATE TEMP TABLE `aim_remap_ids` AS SELECT id AS id FROM volumes WHERE id IS NOT NULL UNION SELECT volume_id FROM jobs WHERE volume_id IS NOT NULL UNION SELECT volume_id FROM imported_files UNION SELECT volume_id FROM imported_file_exporters UNION SELECT volume_id FROM notifications WHERE volume_id IS NOT NULL;--> statement-breakpoint
CREATE TEMP TABLE `aim_remap` AS SELECT i.id AS old_id, 'rclone-' || replace(r.remote, '-', '~') || substr(i.id, length('rclone-' || r.remote) + 1) AS new_id FROM aim_remap_ids i JOIN aim_remap_remotes r ON substr(i.id, 1, length('rclone-' || r.remote || '-')) = 'rclone-' || r.remote || '-' WHERE instr(r.remote, '-') > 0 AND (SELECT count(*) FROM aim_remap_remotes q WHERE substr(i.id, 1, length('rclone-' || q.remote || '-')) = 'rclone-' || q.remote || '-') = 1;--> statement-breakpoint
UPDATE volumes SET nickname = coalesce(volumes.nickname, o.nickname), rules = coalesce(volumes.rules, o.rules), first_seen = min(coalesce(volumes.first_seen, o.first_seen), coalesce(o.first_seen, volumes.first_seen)), history_floor = max(coalesce(volumes.history_floor, o.history_floor), coalesce(o.history_floor, volumes.history_floor)) FROM aim_remap m JOIN volumes o ON o.id = m.old_id WHERE volumes.id = m.new_id;--> statement-breakpoint
DELETE FROM volumes WHERE id IN (SELECT old_id FROM aim_remap WHERE new_id IN (SELECT id FROM volumes));--> statement-breakpoint
UPDATE volumes SET id = (SELECT new_id FROM aim_remap WHERE old_id = volumes.id) WHERE id IN (SELECT old_id FROM aim_remap);--> statement-breakpoint
UPDATE jobs SET volume_id = (SELECT new_id FROM aim_remap WHERE old_id = jobs.volume_id) WHERE volume_id IN (SELECT old_id FROM aim_remap);--> statement-breakpoint
UPDATE notifications SET volume_id = (SELECT new_id FROM aim_remap WHERE old_id = notifications.volume_id) WHERE volume_id IN (SELECT old_id FROM aim_remap);--> statement-breakpoint
UPDATE OR IGNORE imported_files SET volume_id = (SELECT new_id FROM aim_remap WHERE old_id = imported_files.volume_id) WHERE volume_id IN (SELECT old_id FROM aim_remap);--> statement-breakpoint
DELETE FROM imported_files WHERE volume_id IN (SELECT old_id FROM aim_remap);--> statement-breakpoint
UPDATE OR IGNORE imported_file_exporters SET volume_id = (SELECT new_id FROM aim_remap WHERE old_id = imported_file_exporters.volume_id) WHERE volume_id IN (SELECT old_id FROM aim_remap);--> statement-breakpoint
DELETE FROM imported_file_exporters WHERE volume_id IN (SELECT old_id FROM aim_remap);--> statement-breakpoint
DROP TABLE `aim_remap`;--> statement-breakpoint
DROP TABLE `aim_remap_ids`;--> statement-breakpoint
DROP TABLE `aim_remap_remotes`;
