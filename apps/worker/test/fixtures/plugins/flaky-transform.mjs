import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

/**
 * A drop-in transformer for the tests: throws for the first file an instance is given, and copies
 * every later one to `<stem>.flaky<ext>` in the job's work dir as the `flaky` variant.
 */
export default {
  pluginKind: 'transformer',
  typeId: 'flaky-transform',
  displayName: 'Flaky transform',
  config: z.object({}),
  create: () => {
    let seen = 0;
    return {
      transform: async function* (files, ctx) {
        for (const file of files) {
          seen += 1;
          if (seen === 1) throw new Error(`flaky: gave up on ${file.relpath}`);
          await mkdir(ctx.workDir, { recursive: true });
          const { name, ext } = path.parse(file.path);
          const copy = path.join(ctx.workDir, `${name}.flaky${ext}`);
          await copyFile(file.path, copy);
          yield { path: copy, relpath: file.relpath, variant: 'flaky' };
        }
      },
    };
  },
};
