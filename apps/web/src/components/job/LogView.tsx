'use client';

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement, RefObject } from 'react';
import { emptyState } from '../../hooks/applyEvent.ts';
import { useEvents } from '../../hooks/useEvents.ts';
import type { LogLine } from '../../hooks/useEvents.ts';
import { ApiError, api } from '../../lib/api.ts';
import { formatTimestamp } from '../../lib/format.ts';
import type { JobLogEntry } from '../../server/queries.ts';
import { FOCUS_RING } from '../ui/focusRing.ts';
import { scrollRegion } from '../ui/scrollRegion.ts';
import { ERROR, MUTED } from '../ui/text.ts';

const POLL_MS = 5000;
/** The answer for a job that is not in the database. */
const NOT_FOUND = 404;
/** What the log says when its job is gone: a check that found nothing new leaves no job behind. */
const JOB_GONE = 'This job is gone: a check that finds nothing new leaves no job.';
const NO_LINES: LogLine[] = [];
const NONE_CHECKED: ReadonlySet<LogLine> = new Set();
/** How far from the end the box may be scrolled and still count as at the bottom. */
const NEAR_BOTTOM_PX = 4;

export interface LogViewProps {
  jobId: number;
  /** The job is queued or running: stream its new lines and poll for the stored ones. */
  live: boolean;
  /** The container's zone, in which the lines' times show (R78). */
  tz: string;
}

/** What `LogView` hands its panel: the streamed lines, and the job whose log the tab has already read (set by `LogView` once the panel's first read is sent). */
type PanelProps = LogViewProps & { streamed: LogLine[]; readJob: RefObject<number | undefined> };

/** Log order: by time, then by rowid (insertion) within a millisecond. */
function byLogOrder(a: JobLogEntry, b: JobLogEntry): number {
  const [ta, tb] = [a.ts ?? '', b.ts ?? ''];
  if (ta !== tb) return ta < tb ? -1 : 1;
  return a.rowid - b.rowid;
}

/** `rows` plus the `fresh` rows it does not hold yet (by rowid, R71), in log order. */
function mergeRows(rows: JobLogEntry[], fresh: JobLogEntry[]): JobLogEntry[] {
  const held = new Set(rows.map((r) => r.rowid));
  const added = fresh.filter((r) => !held.has(r.rowid));
  return added.length === 0 ? rows : [...rows, ...added].toSorted(byLogOrder);
}

/** This job's streamed lines that no stored row matches yet (same ts and line), each with a unique key. */
function pendingLines(streamed: LogLine[], rows: JobLogEntry[], jobId: number): Array<{ key: string; line: LogLine }> {
  const stored = new Set(rows.map((r) => `${r.ts}\n${r.line}`));
  const seen = new Map<string, number>();
  return streamed
    .filter((l) => l.job_id === jobId && !stored.has(`${l.ts}\n${l.line}`))
    .map((line) => {
      const id = `${line.ts}\n${line.line}`;
      const n = (seen.get(id) ?? 0) + 1;
      seen.set(id, n);
      return { key: `${id}\n${n}`, line };
    });
}

/** One log line: its time (the showcase masks that alone, SH-15), the level and the text, as one run of text. */
function LineText({ l, tz }: Readonly<{ l: { ts: string | null; level: string | null; line: string | null }; tz: string }>): ReactElement {
  return (
    <>
      <span data-volatile>{formatTimestamp(l.ts, tz, { seconds: true })}</span>
      {` [${l.level ?? ''}] ${l.line ?? ''}`}
    </>
  );
}

function logUrl(jobId: number, after?: string | null): string {
  return after ? `/api/jobs/${jobId}/log?after=${encodeURIComponent(after)}` : `/api/jobs/${jobId}/log`;
}

/**
 * A streamed line no stored row matches. The worker writes a job's line to `job_log` before it
 * streams it, so a read sent after the line arrived brings its row; one still unmatched after
 * such a read was only ever streamed (a queue-level line) and is marked Live only: a reload
 * loses it. Before that read it is simply not stored yet.
 */
function PendingLine({ line, liveOnly, tz }: Readonly<{ line: LogLine; liveOnly: boolean; tz: string }>): ReactElement {
  return (
    <li
      data-pending="true"
      title={liveOnly ? 'Not in the stored log: gone on reload' : 'Not stored yet'}
      className="text-zinc-500 dark:text-zinc-400"
    >
      <LineText l={line} tz={tz} />
      {liveOnly && <span className={`ml-2 ${MUTED}`}>Live only</span>}
    </li>
  );
}

/**
 * The stored log, and while `live` this job's streamed lines too. Streamed lines show at
 * once, marked pending, and give way to the stored row with the same ts and line when a poll
 * (every 5 s, from the last stored line's ts) brings it.
 */
function LogPanel({ jobId, live, tz, streamed, readJob }: Readonly<PanelProps>): ReactElement {
  const [rows, setRows] = useState<JobLogEntry[]>();
  const [error, setError] = useState<string>();
  // The job is not in the database: a check that found nothing new was removed at its finish while this page was open. The page is
  // refreshed to the not-found page as the job leaves the live set; until then this is a sentence, not an error.
  const [gone, setGone] = useState(false);
  // The streamed lines as they stood when the last answered read was sent: any still pending is Live only.
  const [checked, setChecked] = useState(NONE_CHECKED);
  const streamedNow = useRef(streamed);
  const box = useRef<HTMLDivElement>(null);
  /**
   * Whether the box was at the bottom when it last scrolled (it starts there). Kept from the
   * last scroll rather than measured when lines arrive: a box that shrank since (a smaller
   * window) keeps its scrollTop, so its end drops out of view without anyone scrolling away.
   */
  const atBottom = useRef(true);
  /**
   * The scrollTop the follow last set (clamped, as read back), until the next scroll event. An
   * event at that position is the follow's own: the box was at the bottom, also when it shrank
   * before the event came and now reads short of its end (R203). Any scroll event clears it, since
   * a follow that left scrollTop where it was sends none.
   */
  const followedTo = useRef<number | undefined>(undefined);

  useEffect(() => {
    streamedNow.current = streamed;
  }, [streamed]);

  useEffect(() => {
    let stale = false;
    let held: JobLogEntry[] = [];
    // Only the first read of a job in this tab is the page's load, a person's (D60). Each poll is the timer's, and so is
    // the re-read when `live` flips for a job already read (it ended while the tab was open).
    const rerun = readJob.current === jobId;
    const read = async (url: string, automatic = false): Promise<void> => {
      const asked = new Set(streamedNow.current);
      const fresh = await api<JobLogEntry[]>(url, { automatic });
      if (stale) return;
      held = mergeRows(held, fresh);
      setRows(held);
      setError(undefined);
      setChecked(asked);
    };
    read(logUrl(jobId), rerun).catch((err: unknown) => {
      if (stale) return;
      if (err instanceof ApiError && err.status === NOT_FOUND) setGone(true);
      else setError(`Could not load the log: ${err instanceof ApiError ? err.message : 'cannot reach AIM'}`);
    });
    // A failed poll is simply tried again by the next one.
    const timer = live ? setInterval(() => void read(logUrl(jobId, held.at(-1)?.ts), true).catch(() => undefined), POLL_MS) : undefined;
    return () => {
      stale = true;
      clearInterval(timer);
    };
  }, [jobId, live]);

  const pending = useMemo(() => pendingLines(streamed, rows ?? [], jobId), [streamed, rows, jobId]);

  // Newest at the bottom, kept in view while the box was at the bottom: someone reading older lines stays put.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !atBottom.current) return;
    el.scrollTop = el.scrollHeight;
    followedTo.current = el.scrollTop;
  }, [rows, pending]);

  const empty = rows?.length === 0 && pending.length === 0;
  return (
    <section className="mb-4">
      <div className="mb-1 flex items-baseline gap-3">
        <h2 className="font-semibold">Log</h2>
        <a href={`/api/jobs/${jobId}/log?format=text`} download={`job-${jobId}-log.txt`}>
          Download log
        </a>
      </div>
      {gone && <p className={`mb-1 ${MUTED}`}>{JOB_GONE}</p>}
      {error && (
        <p role="alert" className={`mb-1 ${ERROR}`}>
          {error}
        </p>
      )}
      <div
        ref={box}
        data-log
        {...scrollRegion('Job log')}
        className={`max-h-[60vh] overflow-auto rounded-sm border border-zinc-300 px-2 py-1 dark:border-zinc-700 ${FOCUS_RING}`}
        onScroll={(e) => {
          const el = e.currentTarget;
          const followed = el.scrollTop === followedTo.current;
          followedTo.current = undefined;
          if (!followed) atBottom.current = el.scrollTop + el.clientHeight >= el.scrollHeight - NEAR_BOTTOM_PX;
        }}
      >
        {rows === undefined && !error && !gone && <p className={MUTED}>Loading…</p>}
        {empty && <p className={MUTED}>No log lines</p>}
        {(rows?.length ?? 0) + pending.length > 0 && (
          <ol className="font-mono text-xs whitespace-pre-wrap">
            {rows?.map((r) => (
              <li key={r.rowid}>
                <LineText l={r} tz={tz} />
              </li>
            ))}
            {pending.map(({ key, line }) => (
              <PendingLine key={key} line={line} liveOnly={checked.has(line)} tz={tz} />
            ))}
          </ol>
        )}
      </div>
    </section>
  );
}

/** A live job's log: the same panel, fed the event stream's log lines. */
function LiveLog(props: Readonly<LogViewProps & { readJob: RefObject<number | undefined> }>): ReactElement {
  const { lastLog } = useEvents(emptyState, { jobId: props.jobId });
  return <LogPanel {...props} streamed={lastLog} />;
}

/**
 * The job's full log in mono, newest at the bottom, with a download link. While `live`, this
 * job's lines arrive over the event stream and the stored log is polled; when `live` turns
 * false the stream closes, polling stops and the whole log is read once more. This job leaving
 * the live set, also before the stream's first frame, refreshes the page (useEvents' `jobId`,
 * R132), which turns `live` false; another job ending does not.
 */
export function LogView(props: Readonly<LogViewProps>): ReactElement {
  // The panel is a different component live and not, so a job ending remounts it: this ref outlives that. Effects run
  // child first, so the panel's first read of a job sees it unset; a later panel for the same job sees it set (D60).
  const readJob = useRef<number | undefined>(undefined);
  useEffect(() => {
    readJob.current = props.jobId;
  }, [props.jobId]);
  return props.live ? <LiveLog {...props} readJob={readJob} /> : <LogPanel {...props} streamed={NO_LINES} readJob={readJob} />;
}
