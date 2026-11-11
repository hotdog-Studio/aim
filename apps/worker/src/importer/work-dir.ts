import path from 'node:path';

/** `<config>/work`: where every running job's derived files and uploaded bytes sit; emptied at start-up. */
export function workRootOf(configDir: string): string {
  return path.join(configDir, 'work');
}

/**
 * `<config>/work/<job>`: a job's own work dir, the `ExportContext.workDir`. The importer reads from it, an upload writes into it,
 * and the work-space check measures its filesystem, so the formula lives here once (SW-B-11 c).
 */
export function workDirOf(configDir: string, jobId: number): string {
  return path.join(workRootOf(configDir), String(jobId));
}
