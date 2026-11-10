import { isRecord, sameJson } from './json.ts';

type Json = Record<string, unknown>;
type Identified = Json & { id: string };

const isIdentified = (v: unknown): v is Identified => isRecord(v) && typeof v['id'] === 'string';
const isIdentifiedList = (v: unknown): v is Identified[] => Array.isArray(v) && v.every(isIdentified);

/**
 * The settings a page shows after the stored document changed under it (Task 134b): the user's
 * unsaved edits (`draft`, against `base`, the document the page was built on) laid over the
 * document the server holds now (`server`). What the user did not edit takes the server's value;
 * an edit stays where the server did not change the same key; a key both changed takes the
 * server's value. Objects merge key by key at any depth; a list of instances merges by `id` in
 * the server's order (an instance the user added is kept, one the user removed stays removed
 * unless the server changed it, one the server removed is gone) and, when its instances carry an
 * `order`, comes back sorted by it and renumbered 0…n−1; any other list is a value.
 */
export function mergeEdits<T>(base: T, draft: T, server: T): T {
  if (sameJson(draft, base) || sameJson(draft, server)) return server;
  if (sameJson(server, base)) return draft;
  if (isRecord(base) && isRecord(draft) && isRecord(server)) return mergeObjects(base, draft, server) as T;
  if (isIdentifiedList(base) && isIdentifiedList(draft) && isIdentifiedList(server)) return mergeInstances(base, draft, server) as T;
  return server;
}

function mergeObjects(base: Json, draft: Json, server: Json): Json {
  const out: Json = {};
  for (const key of new Set([...Object.keys(server), ...Object.keys(draft), ...Object.keys(base)])) {
    const merged = mergeEdits(base[key], draft[key], server[key]);
    if (merged !== undefined) out[key] = merged;
  }
  return out;
}

function mergeInstances(base: Identified[], draft: Identified[], server: Identified[]): Identified[] {
  const before = new Map(base.map((i) => [i.id, i]));
  const edited = new Map(draft.map((i) => [i.id, i]));
  const merged = server.flatMap((theirs) => {
    const original = before.get(theirs.id);
    const mine = edited.get(theirs.id);
    if (original === undefined || mine === undefined) {
      // New on the server (or added by both): the server's. Removed by the user: gone, unless the server changed it.
      return original !== undefined && sameJson(theirs, original) ? [] : [theirs];
    }
    return [mergeEdits(original, mine, theirs)];
  });
  const serverIds = new Set(server.map((i) => i.id));
  const added = draft.filter((i) => !before.has(i.id) && !serverIds.has(i.id));
  return renumbered([...merged, ...added]);
}

const isRanked = (i: Identified): i is Identified & { order: number } => typeof i['order'] === 'number';

/**
 * A merged list of ranked instances (exporters, transforms, notifiers) in its stable sort order by
 * `order`, with the orders 0…n−1 (R736, 106): two sides that each added or moved an instance would
 * otherwise leave duplicate or gapped orders. A list without an `order` (sources) is left as it is.
 */
function renumbered(list: Identified[]): Identified[] {
  if (!list.every(isRanked)) return list;
  return list.toSorted((a, b) => a['order'] - b['order']).map((i, order) => (i['order'] === order ? i : { ...i, order }));
}
