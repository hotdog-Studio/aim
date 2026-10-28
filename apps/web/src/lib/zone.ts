// Wall clocks and calendar days in the container's time zone (`TZ`), for display and for date filters.

const DAY_MS = 86_400_000;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

const formats = new Map<string, Intl.DateTimeFormat>();

/** Year to second on a 24-hour clock in `zone`; undefined when Intl rejects the zone (a RangeError). */
function createFormat(zone: string): Intl.DateTimeFormat | undefined {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  } catch (e) {
    if (e instanceof RangeError) return undefined;
    throw e;
  }
}

/** The cached formatter for `zone`; an invalid one gets UTC's (every Intl supports UTC). */
function zoneFormat(zone: string): Intl.DateTimeFormat {
  let format = formats.get(zone);
  if (!format) {
    format = createFormat(zone) ?? zoneFormat('UTC');
    formats.set(zone, format);
  }
  return format;
}

/** The wall clock at `instant` in `tz` (UTC when empty or unknown), as zero-padded parts. */
export function wallClock(instant: Date | number, tz: string): Partial<Record<Intl.DateTimeFormatPartTypes, string>> {
  const part: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
  for (const { type, value } of zoneFormat(tz || 'UTC').formatToParts(instant)) part[type] = value;
  return part;
}

/** How far `tz`'s wall clock runs ahead of UTC at `instant`, in ms. */
function offsetMs(instant: number, tz: string): number {
  const part = wallClock(instant, tz);
  const wall = new Date(0);
  wall.setUTCFullYear(Number(part.year), Number(part.month) - 1, Number(part.day));
  wall.setUTCHours(Number(part.hour), Number(part.minute), Number(part.second));
  return wall.getTime() - instant;
}

/** `date` (YYYY-MM-DD) at UTC midnight in ms; undefined unless it is a real date (not 30 February). */
function utcMidnight(date: string): number | undefined {
  if (!DATE_ONLY.test(date)) return undefined;
  const ms = Date.parse(`${date}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === date ? ms : undefined;
}

/** The calendar day after `date` (YYYY-MM-DD); undefined unless `date` is a real date before 9999-12-31. */
export function nextDate(date: string): string | undefined {
  const ms = utcMidnight(date);
  if (ms === undefined) return undefined;
  const next = new Date(ms + DAY_MS).toISOString().slice(0, 10);
  return DATE_ONLY.test(next) ? next : undefined;
}

/**
 * The instant the calendar day `date` (YYYY-MM-DD) begins in `tz` (UTC when empty or unknown),
 * as a UTC ISO string comparable with `started_at` as text. Undefined unless `date` is a real
 * date whose start falls in a four-digit year.
 *
 * Midnight in UTC minus the zone's offset there, then minus the offset at that first guess: the
 * second pass settles a day on which DST changes the offset. When a DST change skips midnight
 * itself (America/Santiago), the two passes disagree and the day begins at the change, the
 * later of the two.
 */
export function localMidnightUtc(date: string, tz: string): string | undefined {
  const midnight = utcMidnight(date);
  if (midnight === undefined) return undefined;
  const first = midnight - offsetMs(midnight, tz);
  const firstOffset = offsetMs(first, tz);
  const second = midnight - firstOffset;
  const start = offsetMs(second, tz) === firstOffset ? second : Math.max(first, second);
  const iso = new Date(start).toISOString();
  return DATE_ONLY.test(iso.slice(0, 10)) ? iso : undefined;
}
