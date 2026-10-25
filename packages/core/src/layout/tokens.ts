export interface WallClock { year: number; month: number; day: number; hour: number; minute: number; second: number }
export interface TokenContext { taken?: WallClock; mtime: WallClock; imported: WallClock; camera?: string; make?: string; card: string; label?: string; job: number; filename: string; kind: 'photo' | 'video'; seq: number; variant?: string; extra?: Record<string, string | number | undefined> }

export const TOKEN_GROUPS = {
  date: ['YYYY', 'YY', 'MM', 'M', 'MMM', 'MMMM', 'DD', 'D', 'ddd', 'dddd', 'HH', 'mm', 'ss', 'date', 'week', 'quarter'],
  import: ['import_date', 'import_YYYY', 'import_MM', 'import_DD'],
  source: ['camera', 'make', 'card', 'label', 'job'],
  file: ['filename', 'stem', 'ext', 'EXT', 'kind', 'seq', 'variant'],
} as const;

export type LayoutErrorCode = 'unknown_token' | 'no_date' | 'escapes_root' | 'bad_template' | 'bad_root';

export class LayoutError extends Error {
  code: LayoutErrorCode;
  constructor(code: LayoutErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'LayoutError';
    this.code = code;
  }
}

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAYS_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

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
  ['kind', (c) => (c.kind === 'photo' ? 'photos' : 'videos')],
  ['seq', (c) => pad(c.seq, 4)],
  ['variant', (c) => c.variant ?? ''],
]);

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

function applyFilter(value: string, filter: string, arg: string | undefined): string | undefined {
  switch (filter) {
    case 'lower': return value.toLowerCase();
    case 'upper': return value.toUpperCase();
    case 'slug': return slug(value);
    case 'default': return value === '' ? (arg ?? '') : value;
    default: return undefined;
  }
}

const TOKEN_RE = /\{\{|\}\}|\{([A-Za-z_]+)(?:\|([a-z]+)(?::([^}]*))?)?\}/g;

/**
 * Render a layout template. `{{` and `}}` are literal braces. With `lenient`,
 * unknown tokens and date tokens lacking a capture date render as written.
 */
export function renderTemplate(template: string, ctx: TokenContext, opts?: { lenient?: boolean }): string {
  const lenient = opts?.lenient === true;
  return template.replace(TOKEN_RE, (match, name?: string, filter?: string, arg?: string) => {
    if (match === '{{') return '{';
    if (match === '}}') return '}';
    const r = resolveToken(name!, ctx);
    if ('error' in r) {
      if (lenient) return match;
      throw new LayoutError(r.error, `${r.error === 'no_date' ? 'token needs a capture date' : 'unknown token'} {${name}}`);
    }
    if (filter === undefined) return r.value;
    const filtered = applyFilter(r.value, filter, arg);
    if (filtered !== undefined) return filtered;
    if (lenient) return match;
    throw new LayoutError('bad_template', `unknown filter "${filter}"`);
  });
}

type Resolved = { value: string } | { error: 'no_date' | 'unknown_token' };

function resolveToken(token: string, ctx: TokenContext): Resolved {
  const dateResolver = DATE_RESOLVERS.get(token);
  if (dateResolver) return ctx.taken ? { value: dateResolver(ctx.taken) } : { error: 'no_date' };
  const resolver = RESOLVERS.get(token);
  if (resolver) return { value: resolver(ctx) };
  if (ctx.extra && Object.hasOwn(ctx.extra, token)) return { value: String(ctx.extra[token] ?? '') };
  return { error: 'unknown_token' };
}

/** Token names in order of appearance (filters stripped, duplicates kept). */
export function listTokens(template: string): string[] {
  return [...template.matchAll(TOKEN_RE)].flatMap((m) => (m[1] === undefined ? [] : [m[1]]));
}
