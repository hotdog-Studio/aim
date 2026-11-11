import type { ExporterInstance } from '@aim/core/settings';

/**
 * The enabled instances (`resolveSettings` already filtered and ordered them), narrowed to the ones a job or an upload manifest
 * names; all of them when it names none. The importer picks with `warn` (a job log line per name that is not enabled); the upload
 * check asks the same question without one, so the check and the job agree on which instances a manifest means (SW-B-11 d).
 */
export function pickInstances(enabled: ExporterInstance[], wanted: readonly string[] | undefined, warn?: (line: string) => void): ExporterInstance[] {
  if (wanted === undefined) return enabled;
  for (const id of wanted) {
    if (!enabled.some((i) => i.id === id)) warn?.(`Exporter "${id}" is not enabled; ignored`);
  }
  return enabled.filter((i) => wanted.includes(i.id));
}
