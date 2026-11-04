import type { Metadata } from 'next';
import { connection } from 'next/server.js';
import { JobFilters } from '../../../components/jobs/JobFilters.tsx';
import { JobTable } from '../../../components/jobs/JobTable.tsx';
import { LiveJobsRefresh } from '../../../components/jobs/LiveJobsRefresh.tsx';
import { Pagination } from '../../../components/jobs/Pagination.tsx';
import { catalogueQuery, emptyText, jobsHref, liveJobs, showsPagination } from '../../../lib/jobs-query.ts';
import type { SearchParams } from '../../../lib/jobs-query.ts';
import { exporterRefs } from '../../../lib/types.ts';
import { getDb } from '../../../server/db.ts';
import { timeZone } from '../../../server/env.ts';
import { listJobs, listVolumes, readStoredSettings } from '../../../server/queries.ts';
import { requireSessionRSC } from '../../../server/session-rsc.ts';

export const metadata: Metadata = { title: 'Jobs' };

/** Jobs (`/jobs`): every import, filtered by the GET form and 50 to a page; a page listing live jobs refreshes as each ends. */
export default async function JobsPage({ searchParams }: Readonly<{ searchParams: Promise<SearchParams> }>) {
  await connection(); // never prerendered: reads SQLite
  await requireSessionRSC();
  const query = catalogueQuery(await searchParams);
  const tz = timeZone(); // dates show in TZ, and the date filters are TZ days (R78, R80)
  const db = getDb();
  const settings = readStoredSettings(db);
  const exporters = exporterRefs(settings);
  const { items, total, page, per_page } = listJobs(db, query, tz);
  const live = liveJobs(items);
  return (
    <>
      {live.length > 0 && <LiveJobsRefresh jobIds={live} />}
      <h1 className="mb-2 font-semibold">Jobs</h1>
      <JobFilters query={query} volumes={listVolumes(db, settings)} exporters={exporters} />
      <p className="mb-1 text-zinc-600 dark:text-zinc-400">{total === 1 ? '1 import' : `${total} imports`}</p>
      <JobTable items={items} exporters={exporters} tz={tz} emptyText={emptyText(query)} />
      {showsPagination(query, total) && <Pagination page={page} per_page={per_page} total={total} href={(p) => jobsHref(query, p)} />}
    </>
  );
}
