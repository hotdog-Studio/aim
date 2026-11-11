'use client';

import { useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { isUploadVolume } from '@aim/core/upload';
import { ApiError, api } from '../../lib/api.ts';
import type { DestinationFolder, JobDetail } from '../../server/queries.ts';
import { Button } from '../ui/Button.tsx';
import { Link } from '../ui/Link.ts';
import { ERROR, MUTED } from '../ui/text.ts';

export interface JobActionsProps {
  job: Pick<JobDetail, 'id' | 'files_failed' | 'files_retryable' | 'volume_id'> & { retried_as?: JobDetail['retried_as'] };
  /** Where the job's files landed, one entry per folder exporter that wrote any; without one there is no folder to open. */
  destinations?: readonly DestinationFolder[];
  /** Runs once the worker accepts the retry, with the new job's id. Default: open that job, or reload. */
  onRetried?: (jobId: number | undefined) => void;
}

const NO_DESTINATIONS: readonly DestinationFolder[] = [];

function openRetry(jobId: number | undefined): void {
  if (jobId === undefined) window.location.reload();
  else window.location.assign(`/jobs/${jobId}`);
}

/**
 * Why Retry is disabled, or undefined when it is not: an upload's source is the browser that sent
 * it, so its files are uploaded again (R242); a job that has a retry already (`retried_as`) hands its files over to that one, and
 * Retry is for the latest of the chain (D7); any other job's failures are all card read errors,
 * which the worker never retries, or it has none.
 */
function retryRefusal(job: JobActionsProps['job']): string | undefined {
  if (job.volume_id !== null && isUploadVolume(job.volume_id)) return 'Upload the files again';
  if (job.retried_as !== null && job.retried_as !== undefined) return 'Already retried: retry the latest one';
  if (job.files_retryable > 0) return undefined;
  return (job.files_failed ?? 0) > 0 ? 'Nothing to retry: card read errors are not retryable' : 'No failed or partial files to retry';
}

/**
 * The job's actions. "Retry failed" re-runs the retryable files (`files_retryable`: partial, and
 * failed other than by a card read error, what the worker's retry takes) as a new job; without
 * any it is disabled and says why, also for a job partial only from transform failures, whose
 * files all landed (R141). An upload's is always disabled, saying to upload the files again
 * (R242). "Open destination folder" shows the folder's path inline to copy (a browser cannot
 * open a folder on the server), falling back to selecting the text when the clipboard refuses.
 * A job with several folder exporters has one per exporter, named after it; one folder shows at
 * a time. A job that was retried says "Retried as #N", linking the latest retry, and its Retry is disabled (D7).
 */
export function JobActions({ job, destinations = NO_DESTINATIONS, onRetried = openRetry }: Readonly<JobActionsProps>): ReactElement {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [open, setOpen] = useState<string>(); // the exporter whose folder shows
  const [copy, setCopy] = useState<'copied' | 'by-hand'>();
  const path = useRef<HTMLInputElement>(null);
  const refusal = retryRefusal(job);
  const several = destinations.length > 1;
  const shown = destinations.find((d) => d.exporterId === open);
  /** A destination's own words: its exporter's name, when there are several to tell apart. */
  const named = (text: string, d: DestinationFolder): string => (several ? `${text} (${d.name})` : text);

  async function retry(): Promise<void> {
    setBusy(true);
    setError(undefined);
    try {
      const created = await api<{ job_id?: unknown } | undefined>(`/api/jobs/${job.id}/retry`, { method: 'POST' });
      onRetried(typeof created?.job_id === 'number' ? created.job_id : undefined);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Cannot reach AIM. Try again.');
    } finally {
      setBusy(false);
    }
  }

  async function copyPath(text: string): Promise<void> {
    try {
      // Undefined outside a secure context (plain http on the LAN): that throws here too.
      await navigator.clipboard.writeText(text);
      setCopy('copied');
    } catch {
      path.current?.focus();
      path.current?.select();
      setCopy('by-hand');
    }
  }

  return (
    <div className="mb-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          loading={busy}
          disabled={refusal !== undefined}
          title={refusal}
          onClick={() => void retry()}
        >
          Retry failed
        </Button>
        {job.retried_as !== null && job.retried_as !== undefined && (
          <span className={MUTED}>
            Retried as <Link href={`/jobs/${job.retried_as}`}>#{job.retried_as}</Link>
          </span>
        )}
        {destinations.map((d) => (
          <Button
            key={d.exporterId}
            aria-expanded={open === d.exporterId}
            onClick={() => {
              setOpen(open === d.exporterId ? undefined : d.exporterId);
              setCopy(undefined);
            }}
          >
            {named('Open destination folder', d)}
          </Button>
        ))}
      </div>
      {error && (
        <p role="alert" className={`mt-1 ${ERROR}`}>
          {error}
        </p>
      )}
      {shown && (
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <input
            ref={path}
            readOnly
            value={shown.path}
            aria-label={named('Destination folder', shown)}
            className="w-full max-w-md font-mono"
            onFocus={(e) => e.currentTarget.select()}
          />
          <Button size="sm" onClick={() => void copyPath(shown.path)}>
            Copy
          </Button>
          {copy === 'copied' && <span className={MUTED}>Copied</span>}
          {copy === 'by-hand' && <span className={MUTED}>Press Ctrl+C to copy</span>}
        </div>
      )}
    </div>
  );
}
