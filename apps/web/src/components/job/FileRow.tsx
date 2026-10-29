import { useRef, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { ApiError, api } from '../../lib/api.ts';
import { formatBytes, formatCaptureTime } from '../../lib/format.ts';
import type { JobFileItem } from '../../server/queries.ts';
import { Badge } from '../ui/Badge.tsx';
import type { Tone } from '../ui/Badge.tsx';
import { Details } from '../ui/Details.tsx';
import { Link } from '../ui/Link.ts';

/** What a file row needs to know of an exporter, from the job's snapshot: its name and type, and its url when it has one. */
export interface ExporterName {
  id: string;
  name: string;
  type: string;
  /** The instance's `config.url` (not a secret): an Immich result's asset page is under it (R110). */
  url?: string;
}

/** The types whose result location is an Immich asset id. */
const IMMICH_TYPES: ReadonlySet<string> = new Set(['immich', 'immich-cli']);
const WEB_URL = /^https?:\/\//i;

/** The asset's page in the Immich instance at `base`; undefined when `base` is not an http(s) URL. */
function assetPage(base: string, assetId: string): string | undefined {
  try {
    const page = new URL(`photos/${encodeURIComponent(assetId)}`, base.endsWith('/') ? base : `${base}/`);
    return page.protocol === 'http:' || page.protocol === 'https:' ? page.href : undefined;
  } catch {
    return undefined; // not a URL at all
  }
}

/** Where a result's location opens: itself when it is an http(s) URL, an Immich exporter's asset page, else nowhere. */
function locationHref(location: string, exporter: ExporterName | undefined): string | undefined {
  if (WEB_URL.test(location)) return location;
  const base = exporter !== undefined && IMMICH_TYPES.has(exporter.type) ? exporter.url : undefined;
  return base === undefined ? undefined : assetPage(base, location);
}

/** A result's location: a path as text, an asset or a URL as a link that opens in a new tab. */
function ResultLocation({ location, exporter }: Readonly<{ location: string | null; exporter: ExporterName | undefined }>): ReactNode {
  const href = location === null ? undefined : locationHref(location, exporter);
  if (href === undefined) return location ?? '—';
  return (
    <a href={href} target="_blank" rel="noreferrer">
      {location}
    </a>
  );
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

/** The detail behind "See details…": capture date, camera, checksum, each exporter's result (an asset as a link) and the error. */
function FileDetail({ file, exporters }: Readonly<{ file: JobFileItem; exporters: ExporterName[] }>): ReactElement {
  const exporterOf = (id: string | null): ExporterName | undefined => exporters.find((e) => e.id === id);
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
                <td>{exporterOf(r.exporter_id)?.name ?? r.exporter_id ?? '—'}</td>
                <td>{r.status ?? '—'}</td>
                <td className="font-mono break-all">
                  <ResultLocation location={r.location} exporter={exporterOf(r.exporter_id)} />
                </td>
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
