import type { FieldError } from '@aim/core/util';
import { isRecord } from './json.ts';

/** A JSON Schema node as the worker emits a plugin config's (`z.toJSONSchema(config, { io: 'input' })`). */
export type JsonSchema = Record<string, unknown>;

/** How SchemaForm renders one property. */
export type Control =
  | 'secret'
  | 'widget'
  | 'options'
  | 'testOptions'
  | 'enum'
  | 'checkbox'
  | 'integer'
  | 'number'
  | 'text'
  | 'lines'
  | 'fieldset'
  | 'json';

/** A field path SchemaForm shows errors at: exactly, or also the paths under it (`nested`, a list's items). */
export interface Claim {
  path: string;
  nested: boolean;
}

/** The declared properties of an object schema, in declaration order. */
export function propertiesOf(schema: JsonSchema): Array<[string, JsonSchema]> {
  const props = schema['properties'];
  if (!isRecord(props)) return [];
  return Object.entries(props).filter((entry): entry is [string, JsonSchema] => isRecord(entry[1]));
}

/** A key in words, first letter up: `folder_template` → `Folder template`, `job.finished` → `Job finished`. */
export function humanise(key: string): string {
  const words = key
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s._-]+/)
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A property's label: its `title`, else its key in words. */
export function labelOf(key: string, prop: JsonSchema): string {
  const title = prop['title'];
  return typeof title === 'string' && title.trim() !== '' ? title : humanise(key);
}

/** Keys whose values are paths or templates, shown in the mono font: `root`, `*_root`, `*_template`, `path`, `*_path`. */
export function isPathKey(key: string): boolean {
  return /^(root|path)$|_(root|path|template)$/.test(key);
}

/** What an `options` meta starts with when the list comes from a Test, not from the API. */
const TEST_PREFIX = 'test:';

/** The JSON type of a property: the first non-null one of a list, `object` for a schema with properties. */
export function typeOf(prop: JsonSchema): string | undefined {
  const type = prop['type'];
  if (typeof type === 'string') return type;
  if (Array.isArray(type)) return type.find((t): t is string => typeof t === 'string' && t !== 'null');
  return isRecord(prop['properties']) ? 'object' : undefined;
}

/**
 * The control for a property, in this order: a secret string is a password input (a secret of
 * another type is shown read-only); a `widget` meta names a custom control when it is in
 * `registered`, else the property falls through to its plain input; `options` is a select
 * filled from the API, except `test:<key>`, a select over the list the last Test answered with
 * (R597); `enum` a select; then by type. What has no control (a record, a list of objects) is
 * shown as read-only JSON.
 */
export function widgetOf(prop: JsonSchema, registered: readonly string[] = []): Control {
  const type = typeOf(prop);
  if (prop['secret'] === true) return type === 'string' ? 'secret' : 'json';
  const widget = prop['widget'];
  if (typeof widget === 'string' && registered.includes(widget)) return 'widget';
  if (testOptionsKey(prop) !== undefined) return 'testOptions';
  if (typeof prop['options'] === 'string') return 'options';
  if (Array.isArray(prop['enum'])) return 'enum';
  switch (type) {
    case 'boolean':
      return 'checkbox';
    case 'integer':
      return 'integer';
    case 'number':
      return 'number';
    case 'string':
      return 'text';
    case 'array': {
      const items = prop['items'];
      return isRecord(items) && typeOf(items) === 'string' ? 'lines' : 'json';
    }
    case 'object':
      return isRecord(prop['properties']) ? 'fieldset' : 'json';
    default:
      return 'json';
  }
}

/** `value` with `key` set to `next`, or removed when `next` is undefined; `value` itself is left alone. */
export function withValue(value: Record<string, unknown>, key: string, next: unknown): Record<string, unknown> {
  if (next !== undefined) return { ...value, [key]: next };
  return Object.fromEntries(Object.entries(value).filter(([k]) => k !== key));
}

/** A textarea's lines: split on newlines, trimmed, blank ones dropped. */
export function linesOf(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/**
 * A typed number, as every settings form reads one: emptied (blank) it is undefined, so the
 * key is left out and its default applies; one that does not parse is NaN, for the schema to
 * refuse rather than the default to apply in its place.
 */
export function numberFromText(text: string): number | undefined {
  const trimmed = text.trim();
  return trimmed === '' ? undefined : Number(trimmed);
}

/**
 * The value typed into a text-like control. Emptied text or numbers give undefined, which
 * removes the key so the schema default applies, except text whose default is `''`. A number
 * is read by `numberFromText`.
 */
export function valueFromText(control: Control, text: string, prop: JsonSchema): unknown {
  if (control === 'lines') return linesOf(text);
  if (control === 'integer' || control === 'number') return numberFromText(text);
  if (text === '') return prop['default'] === '' && control === 'text' ? '' : undefined;
  return text;
}

/** A stored value as a text-like control shows it: list items one per line, nothing as ''. */
export function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map((item) => textOf(item)).join('\n');
  return value === undefined || value === null ? '' : JSON.stringify(value);
}

/** The key of the list a `test:<key>` options source reads from the last Test's `options`; undefined for any other property. */
export function testOptionsKey(prop: JsonSchema): string | undefined {
  const source = prop['options'];
  return typeof source === 'string' && source.startsWith(TEST_PREFIX) && source.length > TEST_PREFIX.length ? source.slice(TEST_PREFIX.length) : undefined;
}

/** The API URL of an `options` source (`rclone/remotes` → `/api/rclone/remotes`); undefined for anything but plain path segments. */
export function optionsUrl(source: string): string | undefined {
  return /^[\w-]+(?:\/[\w-]+)*$/.test(source) ? `/api/${source}` : undefined;
}

/** The choices an `options` source answers: its `remotes`, else its first list, else none. */
export function optionsFrom(body: unknown): string[] {
  let list: unknown = body;
  if (isRecord(body)) list = Array.isArray(body['remotes']) ? body['remotes'] : Object.values(body).find((entry) => Array.isArray(entry));
  if (!Array.isArray(list)) return [];
  return list.filter((v): v is string | number => typeof v === 'string' || typeof v === 'number').map(String);
}

/** The messages for `path` (and, when `nested`, for the paths under it), joined; undefined when none. */
export function messagesAt(errors: readonly FieldError[], path: string, nested = true): string | undefined {
  const found = errors.filter((e) => e.path === path || (nested && e.path.startsWith(`${path}.`)));
  return found.length > 0 ? found.map((e) => e.message).join(' ') : undefined;
}

/**
 * The paths SchemaForm shows errors at for `schema` under `prefix`, mirroring its rendering: a
 * fieldset claims its own path exactly and its properties in turn; every other control claims
 * its path and what is under it.
 */
export function schemaClaims(schema: JsonSchema, prefix: string, registered: readonly string[] = []): Claim[] {
  return propertiesOf(schema).flatMap(([key, prop]) => {
    const path = `${prefix}.${key}`;
    if (widgetOf(prop, registered) !== 'fieldset') return [{ path, nested: true }];
    return [{ path, nested: false }, ...schemaClaims(prop, path, registered)];
  });
}

/** Whether a field shows the error at `path`. */
export function claimed(claims: readonly Claim[], path: string): boolean {
  return claims.some((c) => c.path === path || (c.nested && path.startsWith(`${c.path}.`)));
}
