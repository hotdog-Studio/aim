import NextLink from 'next/link.js';
import type { ReactElement } from 'react';
import { formatBytes, formatTimestamp } from '../../lib/format.ts';
import type { JobListItem } from '../../server/queries.ts';
import { StatusBadge } from '../jobs/StatusBadge.tsx';
import { Table } from '../ui/Table.tsx';

const Link = NextLink.default; // see TopBar.tsx

/** The last few jobs, each start time (in the container's zone `tz`) linking to the job in the catalogue. */
export function RecentJobs({ jobs, tz }: Readonly<{ jobs: JobListItem[]; tz: string }>): ReactElement {
  return (
    <section>
      <div className="mb-1 flex items-baseline gap-3">
        <h2 className="font-semibold">Recent jobs</h2>
        <Link href="/jobs">All jobs</Link>
      </div>
      {jobs.length === 0 ? (
        <p className="text-zinc-600 dark:text-zinc-400">No imports yet</p>
      ) : (
        <Table>
          <thead>
            <tr>
              <th>Date</th>
              <th>Card</th>
              <th>Status</th>
              <th className="num">Files</th>
              <th className="num">Size</th>
            </tr>
          </thead>
          <tbody>
            {jobs.map((job) => (
              <tr key={job.id}>
                <td className="font-mono whitespace-nowrap">
                  <Link href={`/jobs/${job.id}`}>{formatTimestamp(job.started_at, tz)}</Link>
                </td>
                <td>{job.nickname ?? job.label ?? job.volume_id ?? '—'}</td>
                <td>
                  <StatusBadge status={job.status} />
                </td>
                <td className="num">{`${job.files_done ?? 0}/${job.files_total ?? 0}`}</td>
                <td className="num">{formatBytes(job.bytes_done ?? 0)}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </section>
  );
}
