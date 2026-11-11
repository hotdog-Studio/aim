import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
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
 * A drop-in transformer for the demo and the showcase (Task 178, SH-07): the `transforming` phase otherwise lasts under a second.
 * It waits `delay_ms` before each file, then copies it to `<stem>.slow<ext>` in the job's work dir as the `slow` variant, so a job
 * that runs it holds `transforming` as long as the delay says (the default is a minute: a screenshot, then a cancel). A cancel ends
 * the wait at once and nothing more is produced.
 */
export default {
  pluginKind: 'transformer',
  typeId: 'slow-transform',
  displayName: 'Slow transform (tests)',
  config: z.object({ delay_ms: z.number().int().min(0).default(60_000) }),
  create: (_id, { delay_ms: delayMs }) => ({
    transform: async function* (files, ctx) {
      await mkdir(ctx.workDir, { recursive: true });
      for (const file of files) {
        ctx.progress(0, file.relpath);
        await pause(delayMs, ctx);
        if (ctx.cancelled()) return;
        // Named by the card path, not the file name: two files of one name in different folders must not share a derived file (C4-02).
        const { name, ext } = path.parse(file.relpath.replaceAll('/', '_'));
        const copy = path.join(ctx.workDir, `${name}.slow${ext}`);
        await copyFile(file.path, copy);
        // As the contract asks, the original comes back too; the stage ignores it and applies keep_original.
        yield file;
        if (ctx.cancelled()) return;
        yield { path: copy, relpath: file.relpath, variant: 'slow' };
      }
    },
  }),
};
