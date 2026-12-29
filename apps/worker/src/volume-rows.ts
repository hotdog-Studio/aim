import { eq } from 'drizzle-orm';
import { volumes } from '@aim/core/db';
import type { Db, VolumeRow } from '@aim/core/db';
import type { DeviceInfo } from '@aim/core/plugins';

/** The card's row as it is now, or undefined when it has none. */
export function volumeRow(db: Db, volumeId: string): VolumeRow | undefined {
  return db.select().from(volumes).where(eq(volumes.id, volumeId)).get();
}

/**
 * Writes the card's row from what `info` reports, at `at`: inserted when it has none (`isNew`), else
 * updated and seen again (its nickname, rules and ignored flag are kept). A row with no first-seen time is one a settings file
 * made before the card was ever plugged in here: it gets the time now and counts as known (`isNew` stays false). Returns the row as written.
 */
export function writeVolume(
  db: Db,
  info: DeviceInfo,
  at: string,
): { row: VolumeRow; isNew: boolean } {
  const meta = {
    label: info.label,
    vendor: info.vendor,
    model: info.model,
    fstype: info.fstype,
    size: info.size,
  };
  const existing = volumeRow(db, info.id);
  const isNew = existing === undefined;
  if (isNew) {
    db.insert(volumes)
      .values({ id: info.id, ...meta, first_seen: at, last_seen: at })
      .run();
  } else {
    db.update(volumes)
      .set({ ...meta, last_seen: at, first_seen: existing.first_seen ?? at })
      .where(eq(volumes.id, info.id))
      .run();
  }
  return { row: volumeRow(db, info.id)!, isNew };
}
