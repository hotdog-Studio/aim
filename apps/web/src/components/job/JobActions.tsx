'use client';

import { useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { ApiError, api } from '../../lib/api.ts';
import type { JobDetail } from '../../server/queries.ts';
import { Button } from '../ui/Button.tsx';

export interface JobActionsProps {
  job: Pick<JobDetail, 'id' | 'files_failed' | 'files_partial'>;
  /** Where the job's files landed (folder exporters only); without one there is no folder to open. */
  destination?: string;
  /** Runs once the worker accepts the retry, with the new job's id. Default: open that job, or reload. */
  onRetried?: (jobId: number | undefined) => void;
}

function openRetry(jobId: number | undefined): void {
  if (jobId === undefined) window.location.reload();
  else window.location.assign(`/jobs/${jobId}`);
}

/**
 * The job's actions. "Retry failed" re-runs the failed and partial files as a new job.
 * "Open destination folder" shows the folder's path inline to copy (a browser cannot open a
 * folder on the server), falling back to selecting the text when the clipboard refuses.
 */
export function JobActions({ job, destination, onRetried = openRetry }: Readonly<JobActionsProps>): ReactElement {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [open, setOpen] = useState(false);
  const [copy, setCopy] = useState<'copied' | 'by-hand'>();
  const path = useRef<HTMLInputElement>(null);
  const retryable = (job.files_failed ?? 0) + (job.files_partial ?? 0) > 0;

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
        <Button loading={busy} disabled={!retryable} onClick={() => void retry()}>
          Retry failed
        </Button>
        {destination !== undefined && (
          <Button
            aria-expanded={open}
            onClick={() => {
              setOpen(!open);
              setCopy(undefined);
            }}
          >
            Open destination folder
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="mt-1 text-red-700 dark:text-red-400">
          {error}
        </p>
      )}
      {open && destination !== undefined && (
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <input
            ref={path}
            readOnly
            value={destination}
            aria-label="Destination folder"
            className="w-full max-w-md font-mono"
            onFocus={(e) => e.currentTarget.select()}
          />
          <Button size="sm" onClick={() => void copyPath(destination)}>
            Copy
          </Button>
          {copy === 'copied' && <span className="text-zinc-600 dark:text-zinc-400">Copied</span>}
          {copy === 'by-hand' && <span className="text-zinc-600 dark:text-zinc-400">Press Ctrl+C to copy</span>}
        </div>
      )}
    </div>
  );
}
