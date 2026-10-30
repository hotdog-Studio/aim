import { copyFile, mkdir, stat } from 'node:fs/promises';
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

async function sizeOf(file) {
  try {
    return (await stat(file)).size;
  } catch {
    return undefined;
  }
}

/** One file to `<root>/<relpath>`: skipped when a file of its size is already there. */
async function copyOne(file, root, ctx) {
  const location = path.join(root, ...file.relpath.split('/'));
  try {
    if ((await sizeOf(location)) === file.size) return { file, status: 'skipped', location };
    await mkdir(path.dirname(location), { recursive: true });
    await copyFile(file.path, location);
    ctx.progress(file.size, file.relpath);
    return { file, status: 'done', location };
  } catch (e) {
    return { file, status: 'failed', error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * A drop-in exporter for the e2e suite (R185), mounted into the e2e stack's /config/plugins: it
 * copies each file to `<root>/<relpath>` after waiting `delay_ms`, so a job that runs it stays
 * `Importing` long enough to watch its live progress or to cancel it mid-job. A cancel ends the
 * wait at once and nothing more is copied, so `<root>` then holds exactly the files reported
 * done. A second export of the same files skips them, as the exporter contract asks.
 */
export default {
  pluginKind: 'exporter',
  typeId: 'slow-exporter',
  displayName: 'Slow exporter (tests)',
  producesLocalCopy: true,
  config: z.object({ root: z.string().min(1), delay_ms: z.number().int().min(0).default(1000) }),
  create: (_id, { root, delay_ms: delayMs }) => ({
    validate: async () => [],
    export: async function* (files, ctx) {
      for (const file of files) {
        ctx.progress(0, file.relpath);
        await pause(delayMs, ctx);
        if (ctx.cancelled()) return;
        yield await copyOne(file, root, ctx);
      }
    },
  }),
};
