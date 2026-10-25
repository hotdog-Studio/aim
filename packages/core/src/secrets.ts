export const MASK_PREFIX = '••••';

type JsonSchema = Record<string, unknown>;
type Config = Record<string, unknown>;

export function maskSecret(v: string): string {
  return v.length > 4 ? MASK_PREFIX + v.slice(-4) : MASK_PREFIX;
}

export function isMasked(v: unknown): v is string {
  return typeof v === 'string' && v.startsWith(MASK_PREFIX);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function secretPaths(jsonSchema: JsonSchema, prefix = ''): string[] {
  const props = jsonSchema['properties'];
  if (!isRecord(props)) return [];
  const paths: string[] = [];
  for (const [key, sub] of Object.entries(props)) {
    if (!isRecord(sub)) continue;
    const path = prefix ? `${prefix}.${key}` : key;
    if (sub['secret'] === true) paths.push(path);
    paths.push(...secretPaths(sub, path));
  }
  return paths;
}

function getAt(obj: Config, path: string[]): unknown {
  let cur: unknown = obj;
  for (const seg of path) {
    if (!isRecord(cur)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

function parentOf(obj: Config, path: string[]): Config | undefined {
  const parent = getAt(obj, path.slice(0, -1));
  return path.length === 1 ? obj : isRecord(parent) ? parent : undefined;
}

export function maskConfig(config: Config, jsonSchema: JsonSchema): Config {
  const copy = structuredClone(config);
  for (const p of secretPaths(jsonSchema)) {
    const path = p.split('.');
    const parent = parentOf(copy, path);
    const key = path[path.length - 1]!;
    const value = parent?.[key];
    if (parent && typeof value === 'string') parent[key] = maskSecret(value);
  }
  return copy;
}

export function mergeMaskedConfig(incoming: Config, existing: Config | undefined, jsonSchema: JsonSchema): Config {
  const copy = structuredClone(incoming);
  for (const p of secretPaths(jsonSchema)) {
    const path = p.split('.');
    const parent = parentOf(copy, path);
    const key = path[path.length - 1]!;
    if (!parent || !isMasked(parent[key])) continue;
    const stored = existing ? getAt(existing, path) : undefined;
    if (stored === undefined) delete parent[key];
    else parent[key] = stored;
  }
  return copy;
}
