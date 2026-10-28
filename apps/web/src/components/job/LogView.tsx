'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { useEvents } from '../../hooks/useEvents.ts';
import type { LogLine } from '../../hooks/useEvents.ts';
import { ApiError, api } from '../../lib/api.ts';
import { formatTimestamp } from '../../lib/format.ts';
import type { JobLogEntry } from '../../server/queries.ts';

const POLL_MS = 5000;
const NO_LINES: LogLine[] = [];

export interface LogViewProps {
  jobId: number;
  /** The job is queued or running: stream its new lines and poll for the stored ones. */
  live: boolean;
  /** The container's zone, in which the lines' times show (R78). */
  tz: string;
}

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

function lineText(l: { ts: string | null; level: string | null; line: string | null }, tz: string): string {
  return `${formatTimestamp(l.ts, tz, { seconds: true })} [${l.level ?? ''}] ${l.line ?? ''}`;
}

function logUrl(jobId: number, after?: string | null): string {
  return after ? `/api/jobs/${jobId}/log?after=${encodeURIComponent(after)}` : `/api/jobs/${jobId}/log`;
}

/**
 * The stored log, and while `live` this job's streamed lines too. Streamed lines show at
 * once, marked pending, and give way to the stored row with the same ts and line when a poll
 * (every 5 s, from the last stored line's ts) brings it.
 */
function LogPanel({ jobId, live, tz, streamed }: Readonly<LogViewProps & { streamed: LogLine[] }>): ReactElement {
  const [rows, setRows] = useState<JobLogEntry[]>();
  const [error, setError] = useState<string>();
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let stale = false;
    let held: JobLogEntry[] = [];
    const take = (fresh: JobLogEntry[]): void => {
      if (stale) return;
      held = mergeRows(held, fresh);
      setRows(held);
      setError(undefined);
    };
    api<JobLogEntry[]>(logUrl(jobId))
      .then(take)
      .catch((err: unknown) => {
        if (!stale) setError(`Could not load the log: ${err instanceof ApiError ? err.message : 'cannot reach AIM'}`);
      });
    // A failed poll is simply tried again by the next one.
    const timer = live
      ? setInterval(() => {
          api<JobLogEntry[]>(logUrl(jobId, held.at(-1)?.ts))
            .then(take)
            .catch(() => undefined);
        }, POLL_MS)
      : undefined;
    return () => {
      stale = true;
      clearInterval(timer);
    };
  }, [jobId, live]);

  const pending = useMemo(() => pendingLines(streamed, rows ?? [], jobId), [streamed, rows, jobId]);

  // Newest at the bottom, kept in view.
  useEffect(() => {
    const el = box.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [rows, pending]);

  const empty = rows !== undefined && rows.length === 0 && pending.length === 0;
  return (
    <section className="mb-4">
      <div className="mb-1 flex items-baseline gap-3">
        <h2 className="font-semibold">Log</h2>
        <a href={`/api/jobs/${jobId}/log?format=text`} download={`job-${jobId}-log.txt`}>
          Download log
        </a>
      </div>
      {error && (
        <p role="alert" className="mb-1 text-red-700 dark:text-red-400">
          {error}
        </p>
      )}
      <div ref={box} data-log className="max-h-[60vh] overflow-auto rounded-sm border border-zinc-300 px-2 py-1 dark:border-zinc-700">
        {rows === undefined && !error && <p className="text-zinc-600 dark:text-zinc-400">Loading…</p>}
        {empty && <p className="text-zinc-600 dark:text-zinc-400">No log lines</p>}
        {(rows?.length ?? 0) + pending.length > 0 && (
          <ol className="font-mono text-xs whitespace-pre-wrap">
            {rows?.map((r) => (
              <li key={r.rowid}>{lineText(r, tz)}</li>
            ))}
            {pending.map(({ key, line }) => (
              <li key={key} data-pending="true" title="Not stored yet" className="text-zinc-500">
                {lineText(line, tz)}
              </li>
            ))}
          </ol>
        )}
      </div>
    </section>
  );
}

/** A live job's log: the same panel, fed the event stream's log lines. */
function LiveLog(props: Readonly<LogViewProps>): ReactElement {
  const { lastLog } = useEvents();
  return <LogPanel {...props} streamed={lastLog} />;
}

/**
 * The job's full log in mono, newest at the bottom, with a download link. While `live`, this
 * job's lines arrive over the event stream and the stored log is polled; when `live` turns
 * false the stream closes, polling stops and the whole log is read once more.
 */
export function LogView(props: Readonly<LogViewProps>): ReactElement {
  return props.live ? <LiveLog {...props} /> : <LogPanel {...props} streamed={NO_LINES} />;
}
