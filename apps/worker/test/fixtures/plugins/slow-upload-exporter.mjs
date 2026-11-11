import { stat } from 'node:fs/promises';
import { clearInterval, setInterval } from 'node:timers';
import { z } from 'zod';

/** How often a pause looks at the job's cancel flag: a cancel ends it within this. */
const CANCEL_POLL_MS = 25;

/** Resolves once `ms` have passed, or as soon as the job is cancelled. */
function pause(ms, ctx) {
  return new Promise((resolve) => {
    const until = Date.now() + ms;
    const timer = setInterval(() => {
      if (!ctx.cancelled() && Date.now() < until) return;
      clearInterval(timer);
      resolve();
    }, CANCEL_POLL_MS);
  });
}

/**
 * A drop-in exporter for the demo and the showcase (Task 178, SH-07): the slow-exporter with no local copy. Like a hosted service's
 * exporter it declares no `producesLocalCopy`, so its job shows the `uploading` phase where slow-exporter's shows `copying`. It waits
 * `delay_ms` before each file (the default is a minute), then reports it done at `slow-upload://<instance>/<relpath>` and copies
 * nothing. A cancel ends the wait at once and reports nothing more. A file it cannot read fails, and a second export of the same files
 * by one instance skips them, as the exporter contract asks.
 */
export default {
  pluginKind: 'exporter',
  typeId: 'slow-upload-exporter',
  displayName: 'Slow upload exporter (tests)',
  config: z.object({ delay_ms: z.number().int().min(0).default(60_000) }),
  create: (id, { delay_ms: delayMs }) => {
    const sent = new Set();
    return {
      validate: async () => [],
      export: async function* (files, ctx) {
        for (const file of files) {
          const location = `slow-upload://${id}/${file.variant ?? 'original'}/${file.relpath}`;
          if (sent.has(location)) {
            yield { file, status: 'skipped', location };
            continue;
          }
          ctx.progress(0, file.relpath);
          await pause(delayMs, ctx);
          if (ctx.cancelled()) return;
          try {
            await stat(file.path);
          } catch (e) {
            yield { file, status: 'failed', error: e instanceof Error ? e.message : String(e) };
            continue;
          }
          sent.add(location);
          ctx.progress(file.size, file.relpath);
          yield { file, status: 'done', location };
        }
      },
    };
  },
};
