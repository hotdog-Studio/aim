import type { Db } from '@aim/core/db';
import { DropStateSchema } from '@aim/core/drop';
import type { DropState } from '@aim/core/drop';

/** `volumes.source_state` as a drop card's DropState; undefined for NULL and for text that is not one. */
export function parseDropState(text: string | null | undefined): DropState | undefined {
  if (text === null || text === undefined) return undefined;
  try {
    return DropStateSchema.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

/**
 * Each drop card's stored state as `volumes.source_state` holds it now, read by one prepared
 * statement: the drop source asks for every card on each poll and each walk. A value that cannot
 * be read counts as none, so the folder settles and imports as new; it is logged once per card.
 */
export function storedDropStates(db: Db, log: (line: string) => void): (volumeId: string) => DropState | undefined {
  const read = db.sqlite.prepare<[string], string | null>('SELECT source_state FROM volumes WHERE id = ?').pluck();
  const reported = new Set<string>();
  return (volumeId) => {
    const text = read.get(volumeId);
    if (text === null || text === undefined) return undefined;
    const state = parseDropState(text);
    if (state === undefined && !reported.has(volumeId)) {
      reported.add(volumeId);
      log(`drop: ${volumeId}: the stored fingerprint cannot be read; the folder settles and imports as new`);
    }
    return state;
  };
}
