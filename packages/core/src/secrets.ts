export const MASK_PREFIX = '••••';

type JsonSchema = Record<string, unknown>;
type Config = Record<string, unknown>;

/** Path segment in `secretPaths` output that matches every array index or record key. */
const ANY = '*';
const BRANCHES = ['anyOf', 'oneOf', 'allOf'] as const;
/** Returned by a leaf transform to remove that leaf from its container. */
const DROP: unique symbol = Symbol('drop');

export function maskSecret(v: string): string {
  return v.length > 4 ? MASK_PREFIX + v.slice(-4) : MASK_PREFIX;
}

export function isMasked(v: unknown): v is string {
  return typeof v === 'string' && v.startsWith(MASK_PREFIX);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function own(rec: unknown, key: string): unknown {
  return isRecord(rec) && Object.hasOwn(rec, key) ? rec[key] : undefined;
}

/** A node is secret when it, or any anyOf/oneOf/allOf branch of it, carries `secret: true`. */
function isSecretNode(node: JsonSchema): boolean {
  if (node['secret'] === true) return true;
  return BRANCHES.some((b) => {
    const list = node[b];
    return Array.isArray(list) && list.some((x) => isRecord(x) && isSecretNode(x));
  });
}

/**
 * Paths (as segment arrays) to every secret node of a `z.toJSONSchema` document.
 * Walks `properties`, `anyOf`/`oneOf`/`allOf`, `items` and `additionalProperties`;
 * array items and record values appear as the segment `'*'`. Everything under a
 * secret node is secret, so the walk stops there.
 */
export function secretPaths(jsonSchema: JsonSchema, prefix: string[] = []): string[][] {
  const found = new Map<string, string[]>();
  const walk = (node: unknown, path: string[]): void => {
    if (!isRecord(node)) return;
    if (isSecretNode(node)) {
      found.set(JSON.stringify(path), path);
      return;
    }
    const props = node['properties'];
    if (isRecord(props)) for (const [key, sub] of Object.entries(props)) walk(sub, [...path, key]);
    for (const b of BRANCHES) {
      const list = node[b];
      if (Array.isArray(list)) for (const sub of list) walk(sub, path);
    }
    const items = node['items'];
    for (const sub of Array.isArray(items) ? items : [items]) walk(sub, [...path, ANY]);
    walk(node['additionalProperties'], [...path, ANY]);
  };
  walk(jsonSchema, prefix);
  return [...found.values()];
}

type Leaf = (value: unknown, stored: unknown) => unknown;

/**
 * Apply `fn` to the value(s) at `path` in `value` (mutated in place, already a
 * copy), pairing each with the value at the same place in `stored`.
 */
function applyAt(value: unknown, stored: unknown, path: readonly string[], fn: Leaf): unknown {
  if (path.length === 0) return fn(value, stored);
  const [seg, ...rest] = path as [string, ...string[]];
  if (seg === ANY && Array.isArray(value)) {
    const storedList: unknown[] = Array.isArray(stored) ? stored : [];
    return value.map((v, i) => applyAt(v, storedList[i], rest, fn)).filter((v) => v !== DROP);
  }
  if (!isRecord(value)) return value;
  let keys: string[] = [];
  if (seg === ANY) keys = Object.keys(value);
  else if (Object.hasOwn(value, seg)) keys = [seg];
  for (const key of keys) {
    const next = applyAt(value[key], own(stored, key), rest, fn);
    if (next === DROP) delete value[key];
    else value[key] = next;
  }
  return value;
}

/** Mask every non-empty string leaf; other leaves pass through. */
function maskDeep(v: unknown): unknown {
  if (typeof v === 'string') return v === '' ? v : maskSecret(v);
  if (Array.isArray(v)) return v.map(maskDeep);
  if (isRecord(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskDeep(x)]));
  return v;
}

/** Restore masked leaves from `stored` (dropped when nothing is stored); plaintext leaves win. */
function restoreDeep(v: unknown, stored: unknown): unknown {
  if (isMasked(v)) return stored === undefined ? DROP : stored;
  if (Array.isArray(v)) {
    const storedList: unknown[] = Array.isArray(stored) ? stored : [];
    return v.map((x, i) => restoreDeep(x, storedList[i])).filter((x) => x !== DROP);
  }
  if (isRecord(v)) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      const r = restoreDeep(x, own(stored, k));
      if (r !== DROP) out[k] = r;
    }
    return out;
  }
  return v;
}

export function maskConfig(config: Config, jsonSchema: JsonSchema): Config {
  let copy: unknown = structuredClone(config);
  for (const path of secretPaths(jsonSchema)) copy = applyAt(copy, undefined, path, maskDeep);
  return copy as Config;
}

export function mergeMaskedConfig(incoming: Config, existing: Config | undefined, jsonSchema: JsonSchema): Config {
  let copy: unknown = structuredClone(incoming);
  for (const path of secretPaths(jsonSchema)) copy = applyAt(copy, existing, path, restoreDeep);
  return (copy === DROP ? {} : copy) as Config;
}
