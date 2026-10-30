/** Whether `v` is a JSON object: not null, not an array. */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** `v`'s keys that hold a value: a key holding undefined is absent, as in JSON. */
const definedKeys = (v: Record<string, unknown>): string[] => Object.keys(v).filter((key) => v[key] !== undefined);

/**
 * Whether two JSON values are equal: lists item by item, objects key by key whatever the keys'
 * order (a key removed and set again comes last, yet the draft is unchanged).
 */
export function sameJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameJson(v, b[i]));
  }
  if (!isRecord(a) || !isRecord(b)) return false;
  const keys = definedKeys(a);
  return keys.length === definedKeys(b).length && keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]));
}
