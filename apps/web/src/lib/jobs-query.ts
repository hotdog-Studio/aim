import { JobsQuerySchema } from '@aim/core/events';
import type { JobsQuery } from '@aim/core/events';

/** The catalogue page always shows this many jobs; the JSON API keeps its own `per_page`. */
export const JOBS_PER_PAGE = 50;

/** A page's `searchParams`, as Next.js hands them over. */
export type SearchParams = Record<string, string | string[] | undefined>;

const FILTERS = ['status', 'volume', 'exporter', 'q', 'from', 'to'] as const;

/**
 * The `/jobs` page's query from its search params. A repeated key counts once (its first value),
 * and empty values are dropped: the filter form sends every field, '' for "Any". Input the
 * schema rejects (a page of 'abc') shows the unfiltered first page rather than an error.
 */
export function catalogueQuery(params: SearchParams): JobsQuery {
  const flat: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) {
    const first = Array.isArray(value) ? value[0] : value;
    if (key !== 'per_page' && first) flat[key] = first;
  }
  const parsed = JobsQuerySchema.safeParse(flat);
  return { ...(parsed.success ? parsed.data : JobsQuerySchema.parse({})), per_page: JOBS_PER_PAGE };
}

/** The catalogue URL for `page` under the same filters as `query`. */
export function jobsHref(query: JobsQuery, page: number): string {
  const params = new URLSearchParams();
  for (const key of FILTERS) {
    const value = query[key];
    if (value !== undefined) params.set(key, value);
  }
  params.set('page', String(page));
  return `/jobs?${params.toString()}`;
}
