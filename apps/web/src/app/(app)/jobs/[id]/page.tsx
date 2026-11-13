import type { Metadata } from 'next';
import { notFound } from 'next/navigation.js';
import { connection } from 'next/server.js';
import { isDropVolume } from '@aim/core/drop';
import { FilesTab } from '../../../../components/job/FilesTab.tsx';
import { HideSkippedHeader, HideSkippedProvider } from '../../../../components/job/HideSkipped.tsx';
import { JobActions } from '../../../../components/job/JobActions.tsx';
import { LogView } from '../../../../components/job/LogView.tsx';
import { SettingsUsed } from '../../../../components/job/SettingsUsed.tsx';
import { SummaryTiles, mentionsSuspiciousDates } from '../../../../components/job/SummaryTiles.tsx';
import { ThumbStrip } from '../../../../components/job/ThumbStrip.tsx';
import { ExporterChips } from '../../../../components/jobs/ExporterChips.tsx';
import { StatusBadge } from '../../../../components/jobs/StatusBadge.tsx';
import { Link } from '../../../../components/ui/Link.ts';
import { formatCaptureRange, formatTimestamp } from '../../../../lib/format.ts';
import { STRIP_PAGE_SIZE } from '../../../../lib/thumb-strip.ts';
import { getDb } from '../../../../server/db.ts';
import { timeZone } from '../../../../server/env.ts';
import {
  destinationFolders,
  getJob,
  jobFileCounts,
  parseRowId,
  thumbStripFiles,
  thumbStripReady,
  thumbStripTotal,
} from '../../../../server/queries.ts';
import { requireSessionRSC } from '../../../../server/session-rsc.ts';

type JobRoute = Readonly<{ params: Promise<{ id: string }> }>;

/** The tab's title: the job's number, or that there is no such job. */
export async function generateMetadata({ params }: JobRoute): Promise<Metadata> {
  await connection();
  await requireSessionRSC();
  const jobId = parseRowId((await params).id);
  const job = jobId === null ? null : getJob(getDb(), jobId);
  return { title: job ? `Job #${job.id}` : 'Job not found' };
}

/**
 * Job detail (`/jobs/:id`): the summary, the thumbnail strip, the settings it ran with, every file
 * found on the card, the log and the actions. The strip carries its first 60 tiles and a count; the
 * rest come from `/api/jobs/:id/strip` as it scrolls (R170). An unknown id is a 404: `retry of #N`
 * can name a deleted job. "Hide skipped" sits at the heading's top right and governs the strip and the Files list (one
 * browser-side choice, `HideSkipped.tsx`); `skippedRows` is the count its line shows.
 */
export default async function JobPage({ params }: JobRoute) {
  await connection(); // never prerendered: reads SQLite
  await requireSessionRSC();
  const jobId = parseRowId((await params).id);
  const db = getDb();
  const job = jobId === null ? null : getJob(db, jobId);
  if (!job) notFound();

  const tz = timeZone(); // instants show in TZ (R78)
  const live = job.status === 'running' || job.status === 'queued';
  // Names from the job's snapshot: the exporters it ran, as they were named then (R68: no config,
  // only the type and the url an Immich asset link starts from, R110). The header chips and the
  // file rows share them, so both agree after a rename.
  const exporters = job.exporter_summary.map(({ exporter_id, name, type, url }) => ({ id: exporter_id, name, type, url }));
  const captured = formatCaptureRange(job.date_min, job.date_max);
  const counts = jobFileCounts(db, job.id);
  // The files "Hide skipped" can hide: the rows in state skipped. A drop job's skipped files that have no rows are not among them.
  const skippedRows = Math.max(0, (counts.skipped ?? 0) - (counts.skippedUnlisted ?? 0));
  return (
    <HideSkippedProvider>
      <HideSkippedHeader skipped={skippedRows}>
        <h1 className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="font-semibold">Job #{job.id}</span>
          <span>{job.nickname ?? job.label ?? job.volume_id ?? '—'}</span>
          <StatusBadge status={job.status} />
          <ExporterChips summary={job.exporter_summary} exporters={exporters} />
        </h1>
        <p className="text-zinc-600 dark:text-zinc-400">
          Started <span className="font-mono" data-volatile>{formatTimestamp(job.started_at, tz)}</span> · finished{' '}
          <span className="font-mono" data-volatile>{formatTimestamp(job.finished_at, tz)}</span>
          {captured !== '—' && (
            <>
              {' '}
              · captured{' '}
              <span className="font-mono" data-volatile data-capture>
                {captured}
              </span>
            </>
          )}
        </p>
        {job.retry_of !== null && (
          <p className="text-zinc-600 dark:text-zinc-400">
            retry of <Link href={`/jobs/${job.retry_of}`}>#{job.retry_of}</Link>
          </p>
        )}
        {/* The suspicious-dates flag shows in amber under the tiles; any other message here. */}
        {job.message && !mentionsSuspiciousDates(job.message) && (
          <p className="text-zinc-600 dark:text-zinc-400">{job.message}</p>
        )}
      </HideSkippedHeader>
      <JobActions
        job={{ id: job.id, files_failed: job.files_failed, files_retryable: job.files_retryable, volume_id: job.volume_id, retried_as: job.retried_as }}
        destinations={destinationFolders(db, job)}
      />
      <SummaryTiles job={job} />
      <ThumbStrip
        jobId={job.id}
        files={thumbStripFiles(db, job.id, { limit: STRIP_PAGE_SIZE })}
        total={thumbStripTotal(db, job.id)}
        ready={thumbStripReady(db, job.id)}
      />
      <SettingsUsed snapshot={job.snapshot} />
      <FilesTab
        jobId={job.id}
        counts={counts}
        exporters={exporters}
        dropJob={isDropVolume(job.volume_id ?? '')}
      />
      <LogView jobId={job.id} live={live} tz={tz} />
    </HideSkippedProvider>
  );
}
