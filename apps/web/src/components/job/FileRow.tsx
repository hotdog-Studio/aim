import { useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { ApiError, api } from '../../lib/api.ts';
import { formatBytes, formatCaptureTime } from '../../lib/format.ts';
import type { JobFileItem } from '../../server/queries.ts';
import { Badge } from '../ui/Badge.tsx';
import type { Tone } from '../ui/Badge.tsx';
import { Details } from '../ui/Details.tsx';
import { Link } from '../ui/Link.ts';

/** What a file row needs to know of an exporter: its name, from the job's snapshot. */
export interface ExporterName {
  id: string;
  name: string;
}

const TONES: Record<string, Tone> = {
  imported: 'ok',
  skipped: 'warn',
  partial: 'warn',
  failed: 'fail',
  ignored: 'muted',
  pending: 'muted',
  cancelled: 'muted',
};

const MUTED = 'text-zinc-600 dark:text-zinc-400';
const ERROR = 'text-red-700 dark:text-red-400';

/** The detail behind "See details…": capture date, camera, checksum, each exporter's result and the error. */
function FileDetail({ file, exporters }: Readonly<{ file: JobFileItem; exporters: ExporterName[] }>): ReactElement {
  const nameOf = (id: string | null): string => exporters.find((e) => e.id === id)?.name ?? id ?? '—';
  return (
    <div className="space-y-1">
      <dl className="grid grid-cols-[max-content_1fr] gap-x-3">
        <dt className={MUTED}>Capture date</dt>
        <dd className="font-mono">{formatCaptureTime(file.taken_at)}</dd>
        <dt className={MUTED}>Camera</dt>
        <dd>{file.camera ?? '—'}</dd>
        <dt className={MUTED}>Checksum</dt>
        <dd className="font-mono break-all">{file.checksum ?? '—'}</dd>
      </dl>
      {file.results.length > 0 && (
        // Inside the files table: its header cells must not stick like the outer table's.
        <table className="[&_th]:static!">
          <thead>
            <tr>
              <th>Exporter</th>
              <th>Status</th>
              <th>Location</th>
              <th>Verified</th>
              <th>Error</th>
            </tr>
          </thead>
          <tbody>
            {file.results.map((r) => (
              <tr key={r.exporter_id ?? ''}>
                <td>{nameOf(r.exporter_id)}</td>
                <td>{r.status ?? '—'}</td>
                <td className="font-mono break-all">{r.location ?? '—'}</td>
                <td>{r.verified ? 'yes' : '—'}</td>
                <td className={r.error ? ERROR : undefined}>{r.error ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {file.error && <p className={`font-mono whitespace-pre-wrap ${ERROR}`}>{file.error}</p>}
    </div>
  );
}

/**
 * One file on one line: path, size, state and reason. "See details…" expands under it and
 * fetches the file's detail the first time it opens; a failed fetch is tried again on the next
 * open. A file skipped as already imported links to the job that imported it.
 */
export function FileRow({ item, exporters }: Readonly<{ item: JobFileItem; exporters: ExporterName[] }>): ReactElement {
  const [detail, setDetail] = useState<JobFileItem>();
  const [error, setError] = useState<string>();
  const fetching = useRef(false);

  function load(): void {
    if (detail || fetching.current) return;
    fetching.current = true;
    setError(undefined);
    api<JobFileItem>(`/api/jobs/${item.job_id}/files/${item.id}`)
      .then(setDetail)
      .catch((err: unknown) => setError(err instanceof ApiError ? err.message : 'Cannot reach AIM. Try again.'))
      .finally(() => {
        fetching.current = false;
      });
  }

  const status = item.status ?? 'unknown';
  return (
    <tr id={`file-${item.id}`} className="align-top">
      <td className="font-mono break-all">{item.relpath}</td>
      <td className="num whitespace-nowrap">{formatBytes(item.size ?? 0)}</td>
      <td>
        <Badge tone={TONES[status] ?? 'muted'}>{status}</Badge>
      </td>
      <td className={MUTED}>{item.reason}</td>
      <td>
        <Details onOpen={load}>
          {item.reason === 'already_imported' && item.previous_job_id !== null && (
            <p>
              <Link href={`/jobs/${item.previous_job_id}`}>Already imported in job #{item.previous_job_id}</Link>
            </p>
          )}
          {detail && <FileDetail file={detail} exporters={exporters} />}
          {!detail && !error && <p className={MUTED}>Loading…</p>}
          {error && (
            <p role="alert" className={ERROR}>
              {error}
            </p>
          )}
        </Details>
      </td>
    </tr>
  );
}
