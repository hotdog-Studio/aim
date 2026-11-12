import { useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { api, errorMessages } from '../../lib/api.ts';
import { formatBytes, formatTimestamp } from '../../lib/format.ts';
import type { JobListItem } from '../../server/queries.ts';
import { StatusBadge } from '../jobs/StatusBadge.tsx';
import { Details } from '../ui/Details.tsx';
import { Link } from '../ui/Link.ts';
import { Table } from '../ui/Table.tsx';
import { ERROR, MUTED } from '../ui/text.ts';
import { OfCard } from './OfCard.tsx';

/** How many of the card's latest imports the history shows; the rest are a link away. */
const HISTORY_SIZE = 20;

interface JobsPage {
  items: JobListItem[];
  total: number;
}

function HistoryTable({ volumeId, page, tz }: Readonly<{ volumeId: string; page: JobsPage; tz: string }>): ReactElement {
  if (page.items.length === 0) return <p className={MUTED}>No imports yet</p>;
  return (
    <>
      <Table>
        <thead>
          <tr>
            <th>Date</th>
            <th>Status</th>
            <th className="num" title="Imported / to import">
              Files
            </th>
            <th className="num">Size</th>
          </tr>
        </thead>
        <tbody>
          {page.items.map((job) => (
            <tr key={job.id}>
              <td className="font-mono whitespace-nowrap">
                <Link href={`/jobs/${job.id}`} data-volatile>{formatTimestamp(job.started_at, tz)}</Link>
              </td>
              <td>
                <StatusBadge status={job.status} />
              </td>
              <td className="num whitespace-nowrap">{`${job.files_done ?? 0}/${job.files_total ?? 0}`}</td>
              <td className="num whitespace-nowrap">{formatBytes(job.bytes_done ?? 0)}</td>
            </tr>
          ))}
        </tbody>
      </Table>
      {page.total > page.items.length && (
        <p className="mt-1">
          <Link href={`/jobs?volume=${encodeURIComponent(volumeId)}`}>{`All ${page.total} imports`}</Link>
        </p>
      )}
    </>
  );
}

/**
 * "History": the card's latest imports, fetched the first time it opens and kept; a failed
 * fetch shows inline and is tried again on the next open. Start times show in `tz` (R78).
 * `name` is the card's, for the summary's screen-reader name.
 */
export function CardHistory({ volumeId, name, tz }: Readonly<{ volumeId: string; name: string; tz: string }>): ReactElement {
  const [page, setPage] = useState<JobsPage>();
  const [error, setError] = useState<string>();
  const fetching = useRef(false);

  function load(): void {
    if (page || fetching.current) return;
    fetching.current = true;
    setError(undefined);
    api<JobsPage>(`/api/jobs?volume=${encodeURIComponent(volumeId)}&per_page=${HISTORY_SIZE}`)
      .then(setPage)
      .catch((err: unknown) => setError(errorMessages(err).join(' ')))
      .finally(() => {
        fetching.current = false;
      });
  }

  return (
    <Details
      summary={
        <>
          History
          <OfCard name={name} />
        </>
      }
      onOpen={load}
    >
      {page && <HistoryTable volumeId={volumeId} page={page} tz={tz} />}
      {!page && !error && <p className={MUTED}>Loading…</p>}
      {error && (
        <p role="alert" className={ERROR}>
          {error}
        </p>
      )}
    </Details>
  );
}
