import type { ExportContext } from '@aim/core/plugins';

/**
 * The job-log line a transform says once per job instead of once per file (a pass-through reason that would repeat for every
 * clip). Every built-in transform used to carry its own copy keyed by the kind of line alone, which silenced a second camera's
 * or a second reason's line after the first; the key is now the kind AND its subject (`onceKey`).
 */

/** What a transform's per-job state holds for `sayOnce`: the keys already said. */
export interface Sayer {
  said: Set<string>;
}

/** The key of a line: its kind and, when the line names a subject that can differ (a camera, a model, a reason), that subject. */
export const onceKey = (kind: string, subject?: string): string => (subject === undefined ? kind : `${kind}\u0000${subject}`);

/** Logs `line` at `level` unless the job already said the line with this `key`. */
export function sayOnce(job: Sayer, ctx: Pick<ExportContext, 'log'>, key: string, line: string, level: 'info' | 'warn' = 'info'): void {
  if (job.said.has(key)) return;
  job.said.add(key);
  ctx.log(level, line);
}
