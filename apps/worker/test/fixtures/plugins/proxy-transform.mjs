import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

/**
 * A drop-in transformer for the tests: copies each file it is given to `<stem>.proxy.mp4` in the
 * job's work dir (creating it) as the `proxy` variant, under its source's relpath. As the spec's
 * contract says, it yields the original too; the stage ignores that and applies `keep_original`.
 */
export default {
  pluginKind: 'transformer',
  typeId: 'proxy-transform',
  displayName: 'Proxy transform',
  config: z.object({}),
  create: () => ({
    transform: async function* (files, ctx) {
      await mkdir(ctx.workDir, { recursive: true });
      for (const file of files) {
        const proxy = path.join(ctx.workDir, `${path.parse(file.path).name}.proxy.mp4`);
        await copyFile(file.path, proxy);
        yield file;
        yield { path: proxy, relpath: file.relpath, variant: 'proxy' };
      }
    },
  }),
};
