import { useRef, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { ApiError, api } from '../../lib/api.ts';
import { formatBytes, formatCaptureTime } from '../../lib/format.ts';
import { splitVariant } from '../../lib/variant.ts';
import type { JobFileItem } from '../../server/queries.ts';
import { Badge } from '../ui/Badge.tsx';
import type { Tone } from '../ui/Badge.tsx';
import { Details } from '../ui/Details.tsx';
import { Link } from '../ui/Link.ts';
import { ERROR, MUTED } from '../ui/text.ts';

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

type ExportResult = JobFileItem['results'][number];

/** One export result as its row shows it: its exporter, and the variant of the derived file it is for split from its location. */
interface ResultLine {
  key: string;
  result: ExportResult;
  exporter: ExporterName | undefined;
  variant?: string;
  location: string | null;
}

/**
 * A file's results as rows. An exporter has a result for the original and one for each derived
 * file (R139), so a row's key is its exporter and variant, numbered when several share both.
 */
function resultLines(results: readonly ExportResult[], exporters: readonly ExporterName[]): ResultLine[] {
  const seen = new Map<string, number>();
  return results.map((result) => {
    const exporter = exporters.find((e) => e.id === result.exporter_id);
    const split = result.location === null ? undefined : splitVariant(result.location, exporter?.type);
    const alike = `${result.exporter_id ?? ''}\n${split?.variant ?? ''}`;
    const n = (seen.get(alike) ?? 0) + 1;
    seen.set(alike, n);
    return { key: `${alike}\n${n}`, result, exporter, variant: split?.variant, location: split?.location ?? null };
  });
}

/**
 * The detail behind "See details…": capture date, camera, checksum, each exporter's result (an
 * asset as a link; a derived file's labelled by its variant) and the error.
 */
function FileDetail({ file, exporters }: Readonly<{ file: JobFileItem; exporters: ExporterName[] }>): ReactElement {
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
            {resultLines(file.results, exporters).map(({ key, result: r, exporter, variant, location }) => (
              <tr key={key}>
                <td>{exporter?.name ?? r.exporter_id ?? '—'}</td>
                <td>{r.status ?? '—'}</td>
                <td className="font-mono break-all">
                  {variant !== undefined && <span className={`mr-2 ${MUTED}`}>{variant}</span>}
                  <ResultLocation location={location} exporter={exporter} />
                </td>
                <td>{r.verified ? 'yes' : '—'}</td>
                <td className={r.error ? ERROR : undefined}>{r.error ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {file.error && file.reason !== 'duplicate' && file.reason !== 'merged' && <p className={`font-mono whitespace-pre-wrap ${ERROR}`}>{file.error}</p>}
    </div>
  );
}

/**
 * Why a duplicate was skipped: its row's `error` names the file it is identical to, with the job (`<path> (job 12)`) when an
 * earlier job imported that one, which `previous_job_id` also tells. Without an id the twin may be in this job or in an
 * earlier job that has no id (the worker writes null for both), so the text claims neither.
 */
function duplicateText(item: JobFileItem): string {
  const twin = item.error ?? 'another file';
  return item.previous_job_id === null ? `Identical to ${twin}` : `Identical to ${twin}, already imported`;
}

/** Why a group member has no copy of its own: a grouped transform (a timelapse) replaced it with a merged file, which its row names. */
const mergedText = (item: JobFileItem): string => `Merged into ${item.error ?? 'a file of its group'}`;

/**
 * One file on one line: path, size, state and reason. "See details…" expands under it and
 * fetches the file's detail the first time it opens; a failed fetch is tried again on the next
 * open. A file skipped as already imported links to the job that imported it. The summary names
 * its file for screen readers ("See details… of DCIM/…"), so a list of the rows' controls tells
 * them apart.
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
      {/* At least 10rem, so a narrow screen scrolls the table instead of breaking a path every few letters. */}
      <td className="min-w-40 font-mono break-all">{item.relpath}</td>
      <td className="num whitespace-nowrap">{formatBytes(item.size ?? 0)}</td>
      <td>
        <Badge tone={TONES[status] ?? 'muted'}>{status}</Badge>
      </td>
      <td className={MUTED}>{item.reason}</td>
      <td>
        <Details
          summary={
            <>
              See details…<span className="sr-only">{` of ${item.relpath}`}</span>
            </>
          }
          onOpen={load}
        >
          {item.reason === 'already_imported' && item.previous_job_id !== null && (
            <p>
              <Link href={`/jobs/${item.previous_job_id}`}>Already imported in job #{item.previous_job_id}</Link>
            </p>
          )}
          {item.reason === 'not_taken' && <p>No exporter of this job takes this kind of file.</p>}
          {item.reason === 'duplicate' && <p>{duplicateText(item)}</p>}
          {item.reason === 'merged' && <p>{mergedText(item)}</p>}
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
