import { inArray } from 'drizzle-orm';
import { volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { DeviceView } from '@aim/core/events';
import type { Device } from './devices.ts';
import { parseRules } from '@aim/core/rules';

/** The dashboard's views of `devices`; nickname and rules come fresh from the DB, which the web app edits. */
export function deviceViews(db: Db, devices: Device[]): DeviceView[] {
  if (devices.length === 0) return [];
  const ids = [...new Set(devices.map((d) => d.info.id))];
  const rows = new Map(
    db
      .select()
      .from(volumes)
      .where(inArray(volumes.id, ids))
      .all()
      .map((r) => [r.id, r]),
  );
  return devices.map((d) => {
    const row = rows.get(d.info.id);
    const view: DeviceView = {
      id: d.info.id,
      state: d.state,
      message: d.message,
      warning: d.warning,
      sourceKind: d.info.sourceKind,
      sourceName: d.entry.name,
      capabilities: d.entry.capabilities,
      label: d.info.label,
      nickname: row?.nickname ?? undefined,
      vendor: d.info.vendor,
      model: d.info.model,
      size: d.info.size,
      fstype: d.info.fstype,
      newFiles: d.newFiles,
      hasRules: parseRules(row?.rules) !== null,
      jobId: d.jobId,
      busy: d.info.busy,
    };
    // The web words a finished card by it ("Imported", not "Safe to remove", until the card is ejected); absent for a source that cannot eject.
    if (typeof d.entry.source.eject === 'function') view.ejects = true;
    return view;
  });
}
