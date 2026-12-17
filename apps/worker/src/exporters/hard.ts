import type { ExportContext } from '@aim/core/plugins';

/**
 * The two strengths of a stop, as an exporter reads them from its context (`ExportContext.hardSignal`). `cancelled()` is true for both: no new file starts. A hard cancel
 * (a person's, a pulled card, a forced stop, Quit now) is the one that ends what is in flight at once; an orderly stop of the worker lets it land. A context
 * with no `hardSignal` (a drop-in's own, a sidecar placed beside a clip) knows one strength only: every cancel is hard.
 */
type Strength = Pick<ExportContext, 'cancelled' | 'hardSignal'>;

/** True when what is in flight must end now. */
export const hardCancelled = (ctx: Strength): boolean => (ctx.hardSignal === undefined ? ctx.cancelled() : ctx.hardSignal.aborted);

/** The signal that ends what is in flight, as the members of a list to spread into `AbortSignal.any`: none when the context has no `hardSignal` (its calls end by the exporter's own means). */
export const hardSignalOf = (ctx: Pick<ExportContext, 'hardSignal'>): AbortSignal[] => (ctx.hardSignal === undefined ? [] : [ctx.hardSignal]);
