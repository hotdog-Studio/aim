import { URL } from 'node:url';
import { z } from 'zod';

/**
 * A drop-in exporter for the e2e suite, mounted into the e2e stack's /config/plugins: it copies
 * nothing and reports each file done at a web address, `<base><variant or "original">/<relpath>`,
 * as a hosted service's exporter would. The job page links such a location, and a derived file's
 * (`proxy:https://…`, R127) by its variant (R139).
 */
export default {
  pluginKind: 'exporter',
  typeId: 'url-exporter',
  displayName: 'URL exporter (tests)',
  config: z.object({ base: z.url({ protocol: /^https?$/ }) }),
  create: (_id, { base }) => ({
    validate: async () => [],
    export: async function* (files, ctx) {
      for (const file of files) {
        if (ctx.cancelled()) return;
        const location = new URL(`${file.variant ?? 'original'}/${file.relpath}`, base).href;
        ctx.progress(file.size, file.relpath);
        yield { file, status: 'done', location };
      }
    },
  }),
};
