import type { MediaKind } from '../media.ts';

export interface WallClock { year: number; month: number; day: number; hour: number; minute: number; second: number }
export interface TokenContext { taken?: WallClock; mtime: WallClock; imported: WallClock; camera?: string; make?: string; card: string; label?: string; job: number; filename: string; /** The file's folder on the card, `/`-joined, empty at the card's root (`{card_path}`). */ cardPath?: string; kind: MediaKind; seq: number; variant?: string; extra?: Record<string, string | number | undefined> }

export const TOKEN_GROUPS = {
  date: ['YYYY', 'YY', 'MM', 'M', 'MMM', 'MMMM', 'DD', 'D', 'ddd', 'dddd', 'HH', 'mm', 'ss', 'date', 'week', 'quarter'],
  import: ['import_date', 'import_YYYY', 'import_MM', 'import_DD'],
  source: ['camera', 'make', 'card', 'label', 'job'],
  file: ['filename', 'stem', 'ext', 'EXT', 'kind', 'seq', 'variant', 'card_path'],
} as const;

/** What `{kind}` renders for each media kind. */
const KIND_WORDS: Record<MediaKind, string> = { photo: 'photos', video: 'videos', audio: 'audio' };

export type LayoutErrorCode = 'unknown_token' | 'no_date' | 'escapes_root' | 'bad_template' | 'bad_root';

/** `message` is the human sentence shown to users; `code` is the machine-readable kind. */
export class LayoutError extends Error {
  code: LayoutErrorCode;
  constructor(code: LayoutErrorCode, message: string) {
    super(message);
    this.name = 'LayoutError';
    this.code = code;
  }
}

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAYS_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** The folder part of a card relpath: `DCIM/100MSDCF` for `DCIM/100MSDCF/DSC1.JPG`, empty for a file at the root. */
export function cardDirOf(relpath: string): string {
  const i = relpath.lastIndexOf('/');
  return i < 0 ? '' : relpath.slice(0, i);
}

/**
 * The folders of a card path, in order. Either separator splits; empty and `.` segments are dropped, so an absolute
 * path loses its leading slash. A `..` stays, for the caller to neutralise (`sanitizeSegment` turns it into `_`).
 */
export function cardPathSegments(cardPath: string | undefined): string[] {
  return (cardPath ?? '').split(/[\\/]/).filter((segment) => segment !== '' && segment !== '.');
}

const pad = (n: number, width = 2): string => String(n).padStart(width, '0');

/** Wall-clock fields of an instant in `tz` (process zone when omitted). */
export function wallClockFromEpoch(ms: number, tz?: string): WallClock {
  const fmt = new Intl.DateTimeFormat('en-US', {
    ...(tz === undefined ? {} : { timeZone: tz }),
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const v: Record<string, number> = {};
  for (const p of fmt.formatToParts(new Date(ms))) {
    if (p.type !== 'literal') v[p.type] = Number(p.value);
  }
  return {
    year: v.year!,
    month: v.month!,
    day: v.day!,
    hour: (v.hour as number) % 24, // some engines report midnight as 24
    minute: v.minute!,
    second: v.second!,
  };
}

export function wallClockToIso(w: WallClock): string {
  return `${pad(w.year, 4)}-${pad(w.month)}-${pad(w.day)}T${pad(w.hour)}:${pad(w.minute)}:${pad(w.second)}`;
}

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIME_RE = /^(\d{2}):(\d{2}):(\d{2})(\.\d+)?/;
const ISO_ZONE_RE = /^(Z|[+-]\d{2}:?\d{2})?$/;

/**
 * Inverse of `wallClockToIso`: 'YYYY-MM-DDTHH:mm:ss', optionally with fractional
 * seconds and a trailing `Z` or offset (ignored: the fields are taken as written),
 * or a date-only 'YYYY-MM-DD' (midnight). Anything else, or an impossible date,
 * gives undefined.
 */
export function wallClockFromIso(s: string): WallClock | undefined {
  const [datePart = '', timePart, ...more] = s.split('T');
  const d = ISO_DATE_RE.exec(datePart);
  if (!d || more.length > 0) return undefined;
  let clock = [0, 0, 0];
  if (timePart !== undefined) {
    const t = ISO_TIME_RE.exec(timePart);
    if (!t || !ISO_ZONE_RE.test(timePart.slice(t[0].length))) return undefined;
    clock = [Number(t[1]), Number(t[2]), Number(t[3])];
  }
  const [year, month, day] = [Number(d[1]), Number(d[2]), Number(d[3])];
  const [hour = 0, minute = 0, second = 0] = clock;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth || hour > 23 || minute > 59 || second > 59) return undefined;
  return { year, month, day, hour, minute, second };
}

/** 0 = Sunday. */
export function weekdayOf(w: WallClock): number {
  return new Date(Date.UTC(w.year, w.month - 1, w.day)).getUTCDay();
}

/** ISO-8601 week number (1-53). */
export function isoWeek(w: WallClock): number {
  const d = new Date(Date.UTC(w.year, w.month - 1, w.day));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7)); // Thursday of this ISO week
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  return Math.ceil(((d.getTime() - yearStart) / 86_400_000 + 1) / 7);
}

const dateStr = (w: WallClock): string => `${pad(w.year, 4)}-${pad(w.month)}-${pad(w.day)}`;
const extOf = (filename: string): string => {
  const i = filename.lastIndexOf('.');
  return i < 0 ? '' : filename.slice(i + 1);
};

type Resolver = (ctx: TokenContext) => string;
type DateResolver = (w: WallClock) => string;

// Resolve against the capture time; throws no_date (via the caller) when absent.
const DATE_RESOLVERS = new Map<string, DateResolver>([
  ['YYYY', (w) => pad(w.year, 4)],
  ['YY', (w) => pad(w.year % 100)],
  ['MM', (w) => pad(w.month)],
  ['M', (w) => String(w.month)],
  ['MMM', (w) => MONTHS_SHORT[w.month - 1]!],
  ['MMMM', (w) => MONTHS_LONG[w.month - 1]!],
  ['DD', (w) => pad(w.day)],
  ['D', (w) => String(w.day)],
  ['ddd', (w) => DAYS_SHORT[weekdayOf(w)]!],
  ['dddd', (w) => DAYS_LONG[weekdayOf(w)]!],
  ['HH', (w) => pad(w.hour)],
  ['mm', (w) => pad(w.minute)],
  ['ss', (w) => pad(w.second)],
  ['date', dateStr],
  ['week', (w) => pad(isoWeek(w))],
  ['quarter', (w) => `Q${Math.floor((w.month - 1) / 3) + 1}`],
]);

const RESOLVERS = new Map<string, Resolver>([
  ['import_date', (c) => dateStr(c.imported)],
  ['import_YYYY', (c) => pad(c.imported.year, 4)],
  ['import_MM', (c) => pad(c.imported.month)],
  ['import_DD', (c) => pad(c.imported.day)],
  ['camera', (c) => c.camera ?? ''],
  ['make', (c) => c.make ?? ''],
  ['card', (c) => c.card],
  ['label', (c) => c.label ?? ''],
  ['job', (c) => String(c.job)],
  ['filename', (c) => c.filename],
  ['stem', (c) => {
    const i = c.filename.lastIndexOf('.');
    return i < 0 ? c.filename : c.filename.slice(0, i);
  }],
  ['ext', (c) => extOf(c.filename)],
  ['EXT', (c) => extOf(c.filename).toUpperCase()],
  ['kind', (c) => KIND_WORDS[c.kind]],
  ['seq', (c) => pad(c.seq, 4)],
  ['variant', (c) => c.variant ?? ''],
  // A plain render never lets `..` through; `resolvePath` renders it segment by segment instead (`CARD_PATH_SEPARATOR`).
  ['card_path', (c) => cardPathSegments(c.cardPath).map((segment) => (segment === '..' ? '_' : segment)).join('/')],
]);

/** `text` without the dashes at either end (a loop: a `/^-+|-+$/` replace is super-linear on a long run of dashes). */
function trimDashes(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === '-') start++;
  while (end > start && text[end - 1] === '-') end--;
  return text.slice(start, end);
}

const slug = (s: string): string => trimDashes(s.toLowerCase().replace(/[^a-z0-9]+/g, '-'));

function applyFilter(value: string, filter: string, arg: string | undefined): string | undefined {
  switch (filter) {
    case 'lower': return value.toLowerCase();
    case 'upper': return value.toUpperCase();
    case 'slug': return slug(value);
    case 'default': return value === '' ? (arg ?? '') : value;
    default: return undefined;
  }
}

/**
 * A `{card_path}` value cut at each break between its folders: "/" in a plain render, the resolver's separator (U+0001)
 * while a path is built (`CARD_PATH_SEPARATOR` in `resolve.ts`). The folders and the breaks, alternating, folders first.
 */
function foldersAndBreaks(value: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value.charAt(i);
    if (ch !== '/' && ch !== '\u0001') continue;
    parts.push(value.slice(start, i), ch);
    start = i + 1;
  }
  parts.push(value.slice(start));
  return parts;
}

/**
 * A filter on `{card_path}` applies to each folder of the path, so `slug` keeps them separate levels; `default` tests the
 * whole value (an empty path), as for any token (R528). Undefined for an unknown filter.
 */
function filterCardPath(value: string, filter: string, arg: string | undefined): string | undefined {
  if (filter === 'default') return applyFilter(value, filter, arg);
  const parts = foldersAndBreaks(value).map((part, i) => (i % 2 === 1 ? part : applyFilter(part, filter, arg)));
  return parts.includes(undefined) ? undefined : parts.join('');
}

// One pass over a template: `{{` and `}}` escapes, or any brace-delimited run.
// The run's body is then checked against TOKEN_BODY_RE (`name`, `name|filter`,
// `name|filter:arg`); a run that fails it is a malformed token.
const TOKEN_RE = /\{\{|\}\}|\{[^{}]*\}/g;
const TOKEN_BODY_RE = /^([A-Za-z_]+)(?:\|([a-z]+)(?::([^]*))?)?$/;
// Same scan plus the separator, or plus a stray brace: alternation order keeps
// the token spans identical to TOKEN_RE's.
const SPLIT_RE = new RegExp(`${TOKEN_RE.source}|/`, 'g');
const STRAY_RE = new RegExp(`${TOKEN_RE.source}|[{}]`, 'g');

interface ParsedToken { name: string; filter?: string; arg?: string }

function parseToken(run: string): ParsedToken | undefined {
  const m = TOKEN_BODY_RE.exec(run.slice(1, -1));
  return m ? { name: m[1]!, filter: m[2], arg: m[3] } : undefined;
}

const isEscape = (run: string): boolean => run === '{{' || run === '}}';

/**
 * Render a layout template. `{{` and `}}` are literal braces. `ctx.extra` is
 * consulted before the built-in tokens (an extra of the same name wins); a
 * token named in `omit` is treated as unknown. With `lenient`, unknown tokens,
 * unknown filters, malformed `{...}` runs and date tokens lacking a capture
 * date render as written; otherwise they throw LayoutError.
 */
export function renderTemplate(
  template: string,
  ctx: TokenContext,
  opts?: { lenient?: boolean; omit?: ReadonlySet<string> },
): string {
  const lenient = opts?.lenient === true;
  return template.replace(TOKEN_RE, (match) => {
    if (match === '{{') return '{';
    if (match === '}}') return '}';
    const token = parseToken(match);
    if (!token) {
      if (lenient) return match;
      throw new LayoutError('bad_template', `Unbalanced or malformed token near "${match}"`);
    }
    const r: Resolved = opts?.omit?.has(token.name) ? { error: 'unknown_token' } : resolveToken(token.name, ctx);
    if ('error' in r) {
      if (lenient) return match;
      throw new LayoutError(r.error, r.error === 'no_date' ? `Token {${token.name}} needs a capture date` : `Unknown token {${token.name}}`);
    }
    if (token.filter === undefined) return r.value;
    const filtered = token.name === 'card_path' ? filterCardPath(r.value, token.filter, token.arg) : applyFilter(r.value, token.filter, token.arg);
    if (filtered !== undefined) return filtered;
    if (lenient) return match;
    throw new LayoutError('bad_template', `Unknown filter "${token.filter}"`);
  });
}

type Resolved = { value: string } | { error: 'no_date' | 'unknown_token' };

function resolveToken(token: string, ctx: TokenContext): Resolved {
  if (ctx.extra && Object.hasOwn(ctx.extra, token)) return { value: String(ctx.extra[token] ?? '') };
  const dateResolver = DATE_RESOLVERS.get(token);
  if (dateResolver) return ctx.taken ? { value: dateResolver(ctx.taken) } : { error: 'no_date' };
  const resolver = RESOLVERS.get(token);
  if (resolver) return { value: resolver(ctx) };
  return { error: 'unknown_token' };
}

/** Token names in order of appearance (filters stripped, duplicates kept, malformed runs skipped). */
export function listTokens(template: string): string[] {
  return [...template.matchAll(TOKEN_RE)].flatMap((m) => {
    const token = isEscape(m[0]) ? undefined : parseToken(m[0]);
    return token ? [token.name] : [];
  });
}

/** Split on `/` outside tokens, so `{make|default:a/b}` stays one piece. */
export function splitTemplate(template: string): string[] {
  const pieces: string[] = [];
  let start = 0;
  for (const m of template.matchAll(SPLIT_RE)) {
    if (m[0] !== '/') continue;
    pieces.push(template.slice(start, m.index));
    start = m.index + 1;
  }
  pieces.push(template.slice(start));
  return pieces;
}

/**
 * Snippets of every malformed `{...}` run and every unescaped stray `{` or `}`
 * (a stray `{` with the text up to the next brace, a stray `}` with the text
 * since the previous run). Empty for a well-formed template.
 */
export function malformedTokens(template: string): string[] {
  const found: string[] = [];
  let lastEnd = 0;
  for (const m of template.matchAll(STRAY_RE)) {
    const run = m[0];
    if (run === '{') {
      const next = template.slice(m.index + 1).search(/[{}]/);
      found.push(template.slice(m.index, next < 0 ? undefined : m.index + 1 + next));
    } else if (run === '}') {
      found.push(template.slice(lastEnd, m.index + 1));
    } else if (!isEscape(run) && !parseToken(run)) {
      found.push(run);
    }
    lastEnd = m.index + run.length;
  }
  return found;
}
