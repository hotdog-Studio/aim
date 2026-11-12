import type { ReactElement } from 'react';
import { formatBytes, formatCaptureRange, formatElapsed, formatTimestamp } from '../../lib/format.ts';
import type { ExporterRef } from '../../lib/types.ts';
import type { JobListItem } from '../../server/queries.ts';
import { Link } from '../ui/Link.ts';
import { Table } from '../ui/Table.tsx';
import { HINT } from '../ui/text.ts';
import { ExporterChips } from './ExporterChips.tsx';
import { StatusBadge } from './StatusBadge.tsx';

const FILES_ORDER = 'To import / imported / skipped / ignored / failed';

/** A job still copying or waiting: its counts change by the second (the showcase masks them, SH-15). */
const moving = (job: JobListItem): boolean => job.status === 'running' || job.status === 'queued';

/** `340 / 118 / 210 / 12 / 0`: to import, imported, skipped, ignored, failed. */
function filesCell(job: JobListItem): string {
  return [job.files_total, job.files_done, job.files_skipped, job.files_ignored, job.files_failed]
    .map((n) => n ?? 0)
    .join(' / ');
}

/**
 * The jobs catalogue, newest first as given. Start times show in the container's zone `tz`
 * (R78) and link to the job; capture dates are wall-clock days, cut rather than converted.
 * With no jobs it says `emptyText` (`No matching imports` while filters are in force).
 */
export function JobTable({
  items,
  exporters,
  tz,
  emptyText = 'No imports yet',
}: Readonly<{ items: JobListItem[]; exporters: ExporterRef[]; tz: string; emptyText?: string }>): ReactElement {
  if (items.length === 0) return <p className="text-zinc-600 dark:text-zinc-400">{emptyText}</p>;
  return (
    <Table>
      <thead>
        <tr>
          <th>Date</th>
          <th>Card</th>
          <th>Exporters</th>
          <th>Status</th>
          <th className="num" title={FILES_ORDER}>
            Files
          </th>
          <th className="num">Size</th>
          <th>Capture range</th>
          <th className="num">Duration</th>
        </tr>
      </thead>
      <tbody>
        {items.map((job) => (
          <tr key={job.id}>
            <td className="font-mono whitespace-nowrap">
              <Link href={`/jobs/${job.id}`} data-volatile>{formatTimestamp(job.started_at, tz)}</Link>
            </td>
            <td>
              {job.nickname ?? job.label ?? job.volume_id ?? '—'}
              {job.retry_of !== null && (
                <div className={HINT}>
                  retry of <Link href={`/jobs/${job.retry_of}`}>#{job.retry_of}</Link>
                </div>
              )}
            </td>
            <td>
              <ExporterChips summary={job.exporter_summary} exporters={exporters} />
            </td>
            <td>
              <StatusBadge status={job.status} />
            </td>
            <td className="num whitespace-nowrap" data-volatile={moving(job) ? true : undefined}>
              {filesCell(job)}
            </td>
            <td className="num whitespace-nowrap" data-volatile={moving(job) ? true : undefined}>
              {formatBytes(job.bytes_done ?? 0)}
            </td>
            <td className="font-mono whitespace-nowrap" data-volatile data-capture>
              {formatCaptureRange(job.date_min, job.date_max)}
            </td>
            <td className="num whitespace-nowrap" data-volatile>
              {formatElapsed(job.started_at, job.finished_at)}
            </td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}
