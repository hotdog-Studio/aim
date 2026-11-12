import type { ReactElement } from 'react';
import { formatAverageRate, formatBytes, formatElapsed } from '../../lib/format.ts';
import type { JobDetail } from '../../server/queries.ts';
import { MUTED, WARNING } from '../ui/text.ts';

/** The tiles whose value depends on how fast this run was (the showcase blacks them out, SH-15). */
const VOLATILE: ReadonlySet<string> = new Set(['Duration', 'Average speed']);

/** Whether a job's message is the worker's flag for files with suspicious capture dates. */
export function mentionsSuspiciousDates(message: string | null): boolean {
  return message !== null && /suspicious date/i.test(message);
}

/**
 * The job at a glance: one small bordered tile per figure (label muted, value mono), wrapping
 * on narrow screens. "Verified" counts files, each once however many exporters verified it
 * (`files_verified`, the worker's own count). The worker's suspicious-dates flag shows in
 * amber under the tiles.
 */
export function SummaryTiles({ job }: Readonly<{ job: JobDetail }>): ReactElement {
  const count = (n: number | null): string => String(n ?? 0);
  const tiles: Array<[label: string, value: string]> = [
    ['Files to import', count(job.files_total)],
    ['Imported', count(job.files_done)],
    ['Skipped', count(job.files_skipped)],
    ['Ignored', count(job.files_ignored)],
    ['Failed', count(job.files_failed)],
    ['Verified', `${job.files_verified} verified`],
    ['Bytes', formatBytes(job.bytes_done ?? 0)],
    ['Photos / videos / audio', `${count(job.photos)} / ${count(job.videos)} / ${count(job.audio)}`],
    ['Duration', formatElapsed(job.started_at, job.finished_at)],
    ['Average speed', formatAverageRate(job.bytes_done ?? 0, job.started_at, job.finished_at)],
  ];
  return (
    <section className="mb-4">
      <dl className="flex flex-wrap gap-2">
        {tiles.map(([label, value]) => (
          <div key={label} className="rounded-sm border border-zinc-300 px-2 py-1 dark:border-zinc-700">
            <dt className={`text-xs ${MUTED}`}>{label}</dt>
            <dd className="font-mono" data-volatile={VOLATILE.has(label) ? true : undefined}>
              {value}
            </dd>
          </div>
        ))}
      </dl>
      {mentionsSuspiciousDates(job.message) && <p className={`mt-1 ${WARNING}`}>{job.message}</p>}
    </section>
  );
}
