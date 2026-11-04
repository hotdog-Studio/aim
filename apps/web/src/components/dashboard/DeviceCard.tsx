import { useEffect, useId, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type { DeviceState, DeviceView, JobView } from '@aim/core/events';
import { ApiError } from '../../lib/api.ts';
import { formatBytes, formatEta, formatRate } from '../../lib/format.ts';
import type { ExporterRef } from '../../lib/types.ts';
import { Badge } from '../ui/Badge.tsx';
import type { Tone } from '../ui/Badge.tsx';
import { Button } from '../ui/Button.tsx';
import { Link } from '../ui/Link.ts';
import { ProgressBar } from '../ui/ProgressBar.tsx';
import { ExporterMenu } from './ExporterMenu.tsx';

/**
 * The actions resolve once the command is accepted and reject with the reason it was not. The
 * row itself changes only through the live state, never from a command's response.
 */
export interface DeviceCardProps {
  device: DeviceView;
  job?: JobView;
  exporters: ExporterRef[];
  onImport(exporters?: string[]): Promise<void>;
  onUnmount(): Promise<void>;
  onIgnore(): Promise<void>;
  onCancel(): Promise<void>;
}

type Action = 'import' | 'unmount' | 'ignore' | 'cancel';

const BADGES: Record<Exclude<DeviceState, 'error'>, { text: string; tone: Tone }> = {
  detected: { text: 'Detected', tone: 'muted' },
  not_camera: { text: 'Not a camera card', tone: 'muted' },
  ignored: { text: 'Ignored', tone: 'muted' },
  waiting: { text: 'Waiting', tone: 'info' },
  importing: { text: 'Importing', tone: 'info' },
  done: { text: 'Safe to remove', tone: 'ok' },
};

const IMPORTABLE: ReadonlySet<DeviceState> = new Set(['waiting', 'done', 'detected', 'error']);

function badgeOf(device: DeviceView): { text: string; tone: Tone } {
  return device.state === 'error' ? { text: device.message || 'Error', tone: 'fail' } : BADGES[device.state];
}

/** The thin bar (named after the card), `copying · 118/340 · 84 MB/s · ETA 51 s`, the current file and one line per exporter. */
function Progress({ job, name }: Readonly<{ job: JobView; name: string }>): ReactElement {
  // Bytes move the bar smoothly through large files; before the scan knows them, files do.
  const [value, max] = job.bytes_total > 0 ? [job.bytes_done, job.bytes_total] : [job.files_done, job.files_total];
  return (
    <div className="mt-1 space-y-0.5">
      <ProgressBar value={value} max={max} label={`Import of ${name}`} />
      <p className="font-mono">
        {`${job.phase} · ${job.files_done}/${job.files_total} · ${formatRate(job.rate_bps)} · ETA ${formatEta(job.eta_s)}`}
      </p>
      {job.current_file && <p className="truncate font-mono text-zinc-600 dark:text-zinc-400">{job.current_file}</p>}
      {job.exporters.length > 0 && (
        <ul className="text-zinc-600 dark:text-zinc-400">
          {job.exporters.map((x) => (
            <li key={x.id}>
              {`${x.name}: ${x.status} · ${x.files_done}/${x.files_total} · ${formatBytes(x.bytes_done)}`}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * One bordered row per connected volume: name, model, size and state badge on the left, the
 * actions on the right; progress while importing; new-file count, warning and notes below.
 * The cancel prompt takes the focus on No, the safe choice, and its buttons are described by its
 * question; once it closes, the focus goes back to Cancel (while the import still shows it).
 */
export function DeviceCard({
  device,
  job,
  exporters,
  onImport,
  onUnmount,
  onIgnore,
  onCancel,
}: Readonly<DeviceCardProps>): ReactElement {
  const [busy, setBusy] = useState<Action>();
  const [error, setError] = useState<string>();
  // The job the cancel prompt is open for: a new job (or none) on the same card closes it.
  const [confirmFor, setConfirmFor] = useState<number>();
  const confirmCancel = confirmFor !== undefined && confirmFor === device.jobId;
  const promptId = useId();
  const cancelButton = useRef<HTMLButtonElement>(null);
  const noButton = useRef<HTMLButtonElement>(null);
  /** The prompt was open: once it closes, Cancel takes the focus back. */
  const wasConfirming = useRef(false);

  useEffect(() => {
    if (confirmCancel) {
      wasConfirming.current = true;
      noButton.current?.focus();
    } else if (wasConfirming.current) {
      wasConfirming.current = false;
      cancelButton.current?.focus();
    }
  }, [confirmCancel]);

  async function run(action: Action, command: () => Promise<void>): Promise<void> {
    setBusy(action);
    setError(undefined);
    try {
      await command();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Cannot reach AIM. Try again.');
    } finally {
      setBusy(undefined);
    }
  }

  const importing = device.state === 'importing';
  const badge = badgeOf(device);
  const name = device.nickname ?? device.label ?? device.id;
  const model = [device.vendor, device.model].filter(Boolean).join(' ');
  // The worker's note ('Auto-import is off', 'Unmounted'); an error's is already the badge.
  const note = device.state !== 'error' && device.message !== device.warning ? device.message : undefined;

  return (
    <li className="rounded-sm border border-zinc-300 px-2 py-1.5 dark:border-zinc-700">
      <div className="flex flex-wrap items-start gap-x-2 gap-y-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="font-semibold">{name}</span>
          {device.hasRules && <Badge tone="muted">rules</Badge>}
          {model && <span className="text-zinc-600 dark:text-zinc-400">{model}</span>}
          {device.size !== undefined && (
            <span className="font-mono text-zinc-600 dark:text-zinc-400">{formatBytes(device.size)}</span>
          )}
          <Badge tone={badge.tone}>{badge.text}</Badge>
        </div>
        <div className="ml-auto flex flex-wrap items-start justify-end gap-1">
          {IMPORTABLE.has(device.state) && (
            <ExporterMenu
              exporters={exporters}
              busy={busy === 'import'}
              onImport={(ids) => void run('import', () => (ids ? onImport(ids) : onImport()))}
            />
          )}
          {device.state === 'waiting' && (
            // A card held for the user (ask_on_new_card): import with the defaults, or set its rules first.
            <Link href="/cards" className="py-px text-xs leading-5">
              Set rules first
            </Link>
          )}
          {!importing && (
            <Button size="sm" loading={busy === 'unmount'} onClick={() => void run('unmount', onUnmount)}>
              Unmount
            </Button>
          )}
          {!importing && (
            <Button size="sm" loading={busy === 'ignore'} onClick={() => void run('ignore', onIgnore)}>
              Ignore
            </Button>
          )}
          {importing && !confirmCancel && (
            <Button
              ref={cancelButton}
              size="sm"
              variant="danger"
              loading={busy === 'cancel'}
              disabled={device.jobId === undefined}
              onClick={() => setConfirmFor(device.jobId)}
            >
              Cancel
            </Button>
          )}
          {importing && confirmCancel && (
            <span className="flex items-center gap-1">
              <span id={promptId}>Cancel this import?</span>
              <Button
                size="sm"
                variant="danger"
                aria-describedby={promptId}
                onClick={() => {
                  setConfirmFor(undefined);
                  void run('cancel', onCancel);
                }}
              >
                Yes, cancel
              </Button>
              <Button ref={noButton} size="sm" aria-describedby={promptId} onClick={() => setConfirmFor(undefined)}>
                No
              </Button>
            </span>
          )}
        </div>
      </div>
      {importing && job && <Progress job={job} name={name} />}
      {!importing && device.newFiles !== undefined && (
        <p>{`${device.newFiles} new ${device.newFiles === 1 ? 'file' : 'files'}`}</p>
      )}
      {device.warning && <p className="text-amber-700 dark:text-amber-400">{device.warning}</p>}
      {note && <p className="text-zinc-600 dark:text-zinc-400">{note}</p>}
      {error && (
        <p role="alert" className="text-red-700 dark:text-red-400">
          {error}
        </p>
      )}
    </li>
  );
}
