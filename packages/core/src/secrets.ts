import { isRecord } from './util.ts';

export const MASK_PREFIX = '••••';

/** A `z.toJSONSchema` document, as the secret walkers and the settings file's marks take it. */
export type JsonSchema = Record<string, unknown>;
type Config = Record<string, unknown>;

/**
 * The schema for a config whose plugin type is unknown: with nothing to say which fields are
 * secret, the whole config is, so maskConfig masks every string at any depth and
 * mergeMaskedConfig restores each masked one by position (fail closed).
 */
export const UNKNOWN_CONFIG_SCHEMA: JsonSchema = Object.freeze({ secret: true });

/** Path segment in `secretPaths` output that matches every array index or record key. */
const ANY = '*';
const BRANCHES = ['anyOf', 'oneOf', 'allOf'] as const;
/** Returned by a leaf transform to remove that leaf from its container. */
const DROP: unique symbol = Symbol('drop');

export function maskSecret(v: string): string {
  return v.length > 4 ? MASK_PREFIX + v.slice(-4) : MASK_PREFIX;
}

/** The exact shape `maskSecret` writes: the prefix plus at most the last four characters (UTF-16 units, as `slice(-4)` counts). */
export function isMasked(v: unknown): v is string {
  return typeof v === 'string' && v.startsWith(MASK_PREFIX) && v.length <= MASK_PREFIX.length + 4;
}

function own(rec: unknown, key: string): unknown {
  return isRecord(rec) && Object.hasOwn(rec, key) ? rec[key] : undefined;
}

/**
 * The schema mark that only the settings file reads: a field with it is left out of a file saved without passwords and keys, as a secret
 * one is, and is asked for when such a file is loaded. Unlike `secret` it does not mask the field or change how it is stored: the
 * Settings page shows it as it does any other.
 */
export const OMIT_FROM_FILE = 'omit_from_file';

/** A node carries one of `marks` when it, or any anyOf/oneOf/allOf branch of it, has the mark set to `true`. */
function isMarkedNode(n: JsonSchema, marks: readonly string[]): boolean {
  if (marks.some((mark) => n[mark] === true)) return true;
  return BRANCHES.some((b) => {
    const list = n[b];
    return Array.isArray(list) && list.some((x) => isRecord(x) && isMarkedNode(x, marks));
  });
}

/**
 * Paths (as segment arrays) to every node of a `z.toJSONSchema` document that carries one of `marks`.
 * Walks `properties`, `anyOf`/`oneOf`/`allOf`, `items` and `additionalProperties`;
 * array items and record values appear as the segment `'*'`. Everything under a
 * marked node is marked, so the walk stops there.
 */
function markedPaths(jsonSchema: JsonSchema, marks: readonly string[], prefix: string[]): string[][] {
  const found = new Map<string, string[]>();
  const walk = (n: unknown, path: string[]): void => {
    if (!isRecord(n)) return;
    if (isMarkedNode(n, marks)) {
      found.set(JSON.stringify(path), path);
      return;
    }
    const props = n['properties'];
    if (isRecord(props)) for (const [key, sub] of Object.entries(props)) walk(sub, [...path, key]);
    for (const b of BRANCHES) {
      const list = n[b];
      if (Array.isArray(list)) for (const sub of list) walk(sub, path);
    }
    const items = n['items'];
    for (const sub of Array.isArray(items) ? items : [items]) walk(sub, [...path, ANY]);
    walk(n['additionalProperties'], [...path, ANY]);
  };
  walk(jsonSchema, prefix);
  return [...found.values()];
}

/** Paths to every secret node of a `z.toJSONSchema` document (`secret: true`), as `markedPaths` walks. */
export function secretPaths(jsonSchema: JsonSchema, prefix: string[] = []): string[][] {
  return markedPaths(jsonSchema, ['secret'], prefix);
}

/** Paths to every field a settings file saved without passwords and keys leaves out: the secret ones and those marked `omit_from_file`. */
export function leftOutPaths(jsonSchema: JsonSchema): string[][] {
  return markedPaths(jsonSchema, ['secret', OMIT_FROM_FILE], []);
}

/** Paths to the fields marked `omit_from_file` that are not secret too: what the Settings page shows and stores as any other field. */
export function fileOnlyPaths(jsonSchema: JsonSchema): string[][] {
  const secret = new Set(secretPaths(jsonSchema).map((path) => JSON.stringify(path)));
  return leftOutPaths(jsonSchema).filter((path) => !secret.has(JSON.stringify(path)));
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
  if (Array.isArray(v)) return v.map((item) => maskDeep(item));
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

/**
 * `config` without its secret fields (the ones `secretPaths` finds in `jsonSchema`), as a copy: what is left names where a plugin puts its
 * files and can be compared or hashed without a secret in it. Without a schema nothing is known, so nothing is kept: the whole config is secret.
 */
export function stripSecrets(config: Config, jsonSchema: JsonSchema): Config {
  return stripAt(config, secretPaths(jsonSchema));
}

/** `config` without the fields at `paths`, as a copy. */
function stripAt(config: Config, paths: readonly string[][]): Config {
  let copy: unknown = structuredClone(config);
  for (const path of paths) copy = applyAt(copy, undefined, path, () => DROP);
  return (copy === DROP ? {} : copy) as Config;
}

/** `config` without the fields a settings file saved without passwords and keys leaves out (`leftOutPaths`), as a copy. */
export function stripLeftOut(config: Config, jsonSchema: JsonSchema): Config {
  return stripAt(config, leftOutPaths(jsonSchema));
}

/** True when both are lists or both are records: the same kind of container. */
const sameContainer = (a: unknown, b: unknown): boolean => (Array.isArray(a) && Array.isArray(b)) || (isRecord(a) && isRecord(b));

/**
 * `value` with the leaf at `path` taken from `from`, pairing the two by position as `applyAt` does (so a list of objects with a secret
 * in each pairs entry by entry, by index). Where `from` has no value the target keeps its own; a branch the target lacks is not made, as a
 * secret with no parent to sit in has no meaning. A path that ends in `*` makes each element or value itself the secret: the whole list
 * or record of `from` is copied, when `from` holds the same kind of container, since the target's has been stripped to empty.
 */
function copyAt(from: unknown, value: unknown, path: readonly string[]): unknown {
  if (path.length === 0) return from === undefined ? value : structuredClone(from);
  const [seg, ...rest] = path as [string, ...string[]];
  if (seg === ANY && rest.length === 0) return sameContainer(from, value) ? structuredClone(from) : value;
  if (seg === ANY && Array.isArray(value)) {
    const fromList: unknown[] = Array.isArray(from) ? from : [];
    return value.map((v, i) => copyAt(fromList[i], v, rest));
  }
  if (!isRecord(value)) return value;
  return copyInRecord(from, value, seg === ANY ? Object.keys(value) : [seg], rest);
}

/** `record` with the leaf at `rest` under each of `keys` copied from the same key of `from`. */
function copyInRecord(from: unknown, record: Record<string, unknown>, keys: readonly string[], rest: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = { ...record };
  for (const key of keys) {
    const next = copyAt(own(from, key), own(record, key), rest);
    if (next !== undefined) out[key] = next;
  }
  return out;
}

/**
 * `to` with every secret field (by `jsonSchema`) that `from` has set at the same path, as a copy of `to`. A secret `from` has no value for
 * leaves `to` as it is, and a field that is not secret is never copied. For a type nobody describes pass `UNKNOWN_CONFIG_SCHEMA`: the whole
 * config is secret, so all of `from` comes across. This is what keeps a machine's keys for an item that a file without secrets replaces.
 */
export function copySecrets(from: Config, to: Config, jsonSchema: JsonSchema): Config {
  return copyPaths(from, to, secretPaths(jsonSchema));
}

/** `to` with the field at each of `paths` that `from` has set at the same path, as a copy of `to`. */
function copyPaths(from: Config, to: Config, paths: readonly string[][]): Config {
  let copy: unknown = structuredClone(to);
  for (const path of paths) copy = copyAt(from, copy, path);
  return copy as Config;
}

/** `copySecrets` for every field a settings file saved without passwords and keys leaves out (`leftOutPaths`): what keeps this machine's own values for an item such a file replaces. */
export function copyLeftOut(from: Config, to: Config, jsonSchema: JsonSchema): Config {
  return copyPaths(from, to, leftOutPaths(jsonSchema));
}

export function mergeMaskedConfig(incoming: Config, existing: Config | undefined, jsonSchema: JsonSchema): Config {
  let copy: unknown = structuredClone(incoming);
  for (const path of secretPaths(jsonSchema)) copy = applyAt(copy, existing, path, restoreDeep);
  return (copy === DROP ? {} : copy) as Config;
}
