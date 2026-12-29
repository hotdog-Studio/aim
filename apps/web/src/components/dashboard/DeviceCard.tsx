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
  /** A waiting upload's "Go on without the rest": the job goes on with the files that arrived. Without it the row offers only Cancel. */
  onFinishUpload?(): Promise<void>;
}

type Action = 'import' | 'unmount' | 'ignore' | 'cancel' | 'finish';
type BadgeLook = Readonly<{ text: string; tone: Tone }>;

const BADGES: Record<Exclude<DeviceState, 'error'>, BadgeLook> = {
  detected: { text: 'Detected', tone: 'muted' },
  not_camera: { text: 'No camera folders (DCIM, PRIVATE/M4ROOT, …)', tone: 'muted' },
  ignored: { text: 'Ignored', tone: 'muted' },
  waiting: { text: 'Waiting', tone: 'info' },
  importing: { text: 'Importing', tone: 'info' },
  done: { text: 'Safe to remove', tone: 'ok' },
  // The OS ejected the card: nothing of AIM holds it, and its row stays after the card is pulled until a volume is listed at its slot again (a new plug), the same card is listed under another key, or a day has passed.
  ejected: { text: 'Ejected — safe to remove', tone: 'ok' },
};
/** `done` for a source with nothing to remove (a drop folder, an upload), or whose cards are ejected before they are safe (`ejects`). */
const IMPORTED: BadgeLook = { text: 'Imported', tone: 'ok' };
/** An upload whose browser has sent nothing for a while. */
const WAITING_FOR_BROWSER: BadgeLook = { text: 'Waiting for the browser', tone: 'warn' };

// `not_camera` too: a manual Import of a card without camera folders imports everything on it.
const IMPORTABLE: ReadonlySet<DeviceState> = new Set(['waiting', 'done', 'detected', 'error', 'not_camera']);

/** What a manual Import does on a card shown as "No camera folders": the card's folders do not matter for it. */
const NOT_CAMERA_IMPORT = 'A manual Import imports everything on this card, whatever its folders. Auto-import still skips it.';

/** The one source kind the web still names: the browser upload, whose row is the sending browser. */
const UPLOAD_KIND = 'upload';

/** How often a waiting upload's countdown reads the clock again; no event arrives while the browser is quiet. */
const COUNTDOWN_TICK_MS = 15_000;

/** The focus is on nothing: on the page's body, where it falls when the focused control is removed. */
const focusLost = (): boolean => document.activeElement === null || document.activeElement === document.body;

function badgeOf(device: DeviceView, waitingForBrowser: boolean): BadgeLook {
  if (device.state === 'error') return { text: device.message || 'Error', tone: 'fail' };
  if (waitingForBrowser) return WAITING_FOR_BROWSER;
  if (device.state === 'done' && (!device.capabilities.removable || device.ejects === true)) return IMPORTED;
  return BADGES[device.state];
}

/**
 * What the row says the card is, after its name. A source with something to plug in (it mounts,
 * drives a camera, or has a card to remove) reports hardware: its make and model, else the
 * instance's name. Any other source (a drop folder, a network source, a drop-in) has no hardware
 * to name, so the row shows the instance's name ("Studio NAS"), not its type. An upload's
 * "device" is the sending browser: the row says "Upload".
 */
function modelOf(device: DeviceView): string {
  if (device.sourceKind === UPLOAD_KIND) return 'Upload';
  const { mounts, camera, removable } = device.capabilities;
  const hardware = mounts || camera || removable ? [device.vendor, device.model].filter(Boolean).join(' ') : '';
  return hardware || device.sourceName;
}

/** Whole minutes from `now` until the instant `iso`, rounded up and never below 0. */
function minutesUntil(iso: string, now: number): number {
  return Math.max(0, Math.ceil((Date.parse(iso) - now) / 60_000));
}

/**
 * A quiet upload's line, `receiving · paused · 118/203 · resumes when the page reopens · gives
 * up in 28 min`, counting the minutes down by itself.
 */
function PausedLine({ job, givesUpAt }: Readonly<{ job: JobView; givesUpAt: string }>): ReactElement {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), COUNTDOWN_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  const line =
    `${job.phase} · paused · ${job.files_done}/${job.files_total} · resumes when the page reopens · ` +
    `gives up in ${minutesUntil(givesUpAt, now)} min`;
  // The server's clock and the browser's may round to different minutes; the browser's shows from its next tick.
  return (
    <p className="font-mono" suppressHydrationWarning>
      {line}
    </p>
  );
}

/**
 * `copying · 118/340 · 84 MB/s · ETA 51 s`; while the job makes its thumbnails it counts those instead, with no rate: `making_thumbnails · 12/284 thumbnails`.
 */
function StatusLine({ job }: Readonly<{ job: JobView }>): ReactElement {
  if (job.thumbs !== undefined) {
    return (
      <p className="font-mono">
        {`${job.phase} · `}
        <span data-volatile>{job.thumbs.done}</span>
        {`/${job.thumbs.total} thumbnails`}
      </p>
    );
  }
  return (
    <p className="font-mono">
      {`${job.phase} · `}
      <span data-volatile>{job.files_done}</span>
      {`/${job.files_total} · `}
      <span data-volatile>{formatRate(job.rate_bps)}</span>
      {' · ETA '}
      <span data-volatile>{formatEta(job.eta_s)}</span>
    </p>
  );
}

/**
 * The thin bar (named after the card), `copying · 118/340 · 84 MB/s · ETA 51 s` (or a quiet
 * upload's paused line), the current file and one line per exporter.
 */
function Progress({ job, name, quiet }: Readonly<{ job: JobView; name: string; quiet: NonNullable<JobView['waiting']> | undefined }>): ReactElement {
  // Bytes move the bar smoothly through large files; before the scan knows them, files do.
  const [value, max] = job.bytes_total > 0 ? [job.bytes_done, job.bytes_total] : [job.files_done, job.files_total];
  return (
    <div className="mt-1 space-y-0.5">
      <ProgressBar value={value} max={max} label={`Import of ${name}`} />
      {quiet ? <PausedLine job={job} givesUpAt={quiet.gives_up_at} /> : <StatusLine job={job} />}
      {job.current_file && (
        <p className="truncate font-mono text-zinc-600 dark:text-zinc-400" data-volatile>
          {job.current_file}
        </p>
      )}
      {job.exporters.length > 0 && (
        <ul className="text-zinc-600 dark:text-zinc-400">
          {job.exporters.map((x) => (
            <li key={x.id}>
              {`${x.name}: ${x.status} · `}
              <span data-volatile>{`${x.files_done}/${x.files_total} · ${formatBytes(x.bytes_done)}`}</span>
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
 * A drop folder or an upload has nothing to unmount or remove: no Unmount, and `done` reads
 * "Imported". A drop folder still changing is `detected` with the worker's "Settling…" as its
 * note, and Import ▾ imports it at once. An upload's model reads "Upload", it offers no
 * Import ▾ (it queues its own job), and while its browser is quiet the row turns amber and offers
 * "Go on without the rest" beside Cancel.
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
  onFinishUpload,
}: Readonly<DeviceCardProps>): ReactElement {
  const [busy, setBusy] = useState<Action>();
  const [error, setError] = useState<string>();
  // The job the cancel prompt is open for: a new job (or none) on the same card closes it.
  const [confirmFor, setConfirmFor] = useState<number>();
  const confirmCancel = confirmFor !== undefined && confirmFor === device.jobId;
  const promptId = useId();
  const notCameraId = useId();
  const cancelButton = useRef<HTMLButtonElement>(null);
  const noButton = useRef<HTMLButtonElement>(null);
  /** The prompt was open: once it closes, Cancel takes the focus back. */
  const wasConfirming = useRef(false);
  /** "Go on without the rest" was pressed and has not failed: when it goes, Cancel takes the focus. */
  const pressedFinish = useRef(false);
  /** Unmount was pressed and has not failed or been answered: if the answer is the card's ejection, its buttons go and the row takes the focus. */
  const pressedUnmount = useRef(false);
  const row = useRef<HTMLLIElement>(null);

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
      if (action === 'finish') pressedFinish.current = false;
      if (action === 'unmount') pressedUnmount.current = false;
      setError(err instanceof ApiError ? err.message : 'Cannot reach AIM. Try again.');
    } finally {
      setBusy(undefined);
    }
  }

  const importing = device.state === 'importing';
  const notCamera = device.state === 'not_camera';
  // An ejected card is out of its reader: no job to start, nothing to unmount, nothing to ignore.
  const ejected = device.state === 'ejected';
  // The source says whether there is anything to unplug (its capabilities), not its kind's name.
  const removable = device.capabilities.removable;
  // An upload queues its own job: Import ▾ on its row (waiting between the attach and the job's start,
  // or done) would race that, and its rules are set on Cards like any card's.
  const upload = device.sourceKind === UPLOAD_KIND;
  // The one reading of "waiting" for an upload's quiet browser, as the badge, the line and the button all use it.
  const quiet = importing ? job?.waiting : undefined;
  const waitingForBrowser = quiet !== undefined;
  const canFinish = waitingForBrowser && onFinishUpload !== undefined && !confirmCancel;
  const couldFinish = useRef(false);
  // "Go on without the rest" was pressed and the job went on: the button goes, and the focus it held would fall to the page.
  useEffect(() => {
    if (couldFinish.current && !canFinish && pressedFinish.current && focusLost()) cancelButton.current?.focus();
    if (!canFinish) pressedFinish.current = false;
    couldFinish.current = canFinish;
  }, [canFinish]);
  // Unmount was pressed on a card that is then ejected: Unmount and Ignore are removed and the focus they held would fall to the page. The
  // row (not focusable by the keyboard, only by this) takes it and reads out as the card now stands. The press is waited on until the card's
  // next change of state or message (an ejection, a refusal, a failed press): that ends the wait, so a later ejection the person did not
  // ask for moves nothing. An Unmount that succeeds and changes neither leaves the wait open; a later ejection with the focus on the page
  // then takes it too, which is harmless (the row is where it belongs).
  useEffect(() => {
    if (!pressedUnmount.current) return;
    if (ejected && focusLost()) row.current?.focus();
    pressedUnmount.current = false;
  }, [device.state, device.message, ejected]);
  const badge = badgeOf(device, waitingForBrowser);
  const name = device.nickname ?? device.label ?? device.id;
  const model = modelOf(device);
  // The worker's note ('Auto-import is off', 'Unmounted', a drop folder's 'Settling…'); an error's
  // is already the badge.
  const note = device.state !== 'error' && device.message !== device.warning ? device.message : undefined;

  return (
    <li ref={row} tabIndex={-1} className="rounded-sm border border-zinc-300 px-2 py-1.5 dark:border-zinc-700">
      {/* Always mounted, so a screen reader hears it when the card is ejected (an ejected card has no button left to say so). */}
      <output className="sr-only">
        {ejected ? `${name} was ejected: safe to remove` : ''}
      </output>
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
          {!upload && IMPORTABLE.has(device.state) && (
            <ExporterMenu
              exporters={exporters}
              busy={busy === 'import'}
              describedBy={notCamera ? notCameraId : undefined}
              onImport={(ids) => void run('import', () => (ids ? onImport(ids) : onImport()))}
            />
          )}
          {!upload && device.state === 'waiting' && (
            // A card held for the user (ask_on_new_card): import with the defaults, or set its rules first.
            <Link href="/cards" className="py-px text-xs leading-5">
              Set rules first
            </Link>
          )}
          {!importing && !ejected && removable && (
            <Button
              size="sm"
              loading={busy === 'unmount'}
              onClick={() => {
                pressedUnmount.current = true;
                void run('unmount', onUnmount);
              }}
            >
              Unmount
            </Button>
          )}
          {!importing && !ejected && (
            <Button size="sm" loading={busy === 'ignore'} onClick={() => void run('ignore', onIgnore)}>
              Ignore
            </Button>
          )}
          {canFinish && onFinishUpload && (
            <Button
              size="sm"
              loading={busy === 'finish'}
              onClick={() => {
                pressedFinish.current = true;
                void run('finish', onFinishUpload);
              }}
            >
              Go on without the rest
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
      {importing && job && <Progress job={job} name={name} quiet={quiet} />}
      {!importing && device.newFiles !== undefined && (
        <p>{`${device.newFiles} new ${device.newFiles === 1 ? 'file' : 'files'}`}</p>
      )}
      {notCamera && !upload && (
        <p id={notCameraId} className="text-zinc-600 dark:text-zinc-400">
          {NOT_CAMERA_IMPORT}
        </p>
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
