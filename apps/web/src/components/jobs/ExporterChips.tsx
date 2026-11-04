import type { ReactElement } from 'react';
import type { ExporterRef } from '../../lib/types.ts';
import type { ExporterSummary } from '../../server/queries.ts';

const CHIP = 'inline-block rounded-sm border px-1 font-mono text-xs leading-4';
const OK = 'border-zinc-300 text-zinc-600 dark:border-zinc-700 dark:text-zinc-400';
const FAILED = 'border-red-700/40 text-red-700 dark:border-red-400/40 dark:text-red-400';

/** 'NAS' → 'N', 'Cold storage' → 'CS'; an exporter no longer in the settings shows its id's first two characters. */
function initials(id: string, name: string | undefined): string {
  const words = name?.split(/\s+/).filter(Boolean) ?? [];
  if (words.length === 0) return id.slice(0, 2);
  return words
    .slice(0, 2)
    .map((word) => word[0])
    .join('')
    .toUpperCase();
}

/**
 * One small chip per exporter of a job, in the order of `exporters` (the pipeline's, or the
 * job's own snapshot; ids not in it last): the instance name's initials, red and marked ✕ (read
 * "failed") when any file failed there, so the colour is not all that says so. The title spells
 * out the name and its done, skipped and failed counts.
 */
export function ExporterChips({
  summary,
  exporters,
}: Readonly<{ summary: ExporterSummary[]; exporters: Array<Pick<ExporterRef, 'id' | 'name'>> }>): ReactElement {
  const rank = (id: string): number => {
    const index = exporters.findIndex((e) => e.id === id);
    return index === -1 ? exporters.length : index;
  };
  const chips = summary.toSorted((a, b) => rank(a.exporter_id) - rank(b.exporter_id));
  return (
    <span className="inline-flex flex-wrap gap-1">
      {chips.map(({ exporter_id, done, skipped, failed }) => {
        const name = exporters.find((e) => e.id === exporter_id)?.name;
        return (
          <span
            key={exporter_id}
            title={`${name ?? exporter_id}: ${done} done · ${skipped} skipped · ${failed} failed`}
            className={`${CHIP} ${failed > 0 ? FAILED : OK}`}
          >
            {initials(exporter_id, name)}
            {failed > 0 && (
              <>
                <span aria-hidden="true">✕</span>
                <span className="sr-only"> failed</span>
              </>
            )}
          </span>
        );
      })}
    </span>
  );
}
