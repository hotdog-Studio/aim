import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

/**
 * A drop-in source for the tests: each subfolder of the configured directory is a card (`dir-<folder>`),
 * its files read in place. Declares no capabilities, so it is never gated by camera folders (a card
 * with none is imported whole), never "Safe to remove" and has nothing to mount. A drop-in cannot import `@aim/core`, so it writes the
 * `SourceSession` itself.
 */
async function* files(root, rel = '') {
  for (const name of (await readdir(path.join(root, rel))).sort()) {
    const relpath = rel === '' ? name : `${rel}/${name}`;
    const st = await lstat(path.join(root, relpath));
    if (st.isDirectory()) yield* files(root, relpath);
    else if (st.isFile()) yield { relpath, size: st.size, mtime: Math.round(st.mtimeMs) };
  }
}

async function sizeOf(folder) {
  let size = 0;
  for await (const f of files(folder)) size += f.size;
  return size;
}

export default {
  pluginKind: 'source',
  typeId: 'dir-source',
  displayName: 'Directory source',
  config: z.object({ dir: z.string().min(1) }),
  capabilities: { mounts: false, camera: false, cameraFolders: false, removable: false },
  create: (instanceId, config) => ({
    kind: 'dir-source',
    async poll() {
      let entries;
      try {
        entries = await readdir(config.dir, { withFileTypes: true });
      } catch {
        return [];
      }
      const cards = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        cards.push({
          id: `dir-${entry.name}`,
          sourceKind: 'dir-source',
          sourceInstance: instanceId,
          label: entry.name,
          model: 'Directory',
          fstype: 'dir',
          size: await sizeOf(path.join(config.dir, entry.name)),
        });
      }
      return cards;
    },
    async open(dev) {
      const root = path.join(config.dir, dev.label ?? dev.id.replace(/^dir-/, ''));
      return {
        volumeId: dev.id,
        root,
        hasCameraFolders: async () => true,
        list: () => files(root),
        materialize: async (f) => path.join(root, f.relpath),
        close: async () => {},
      };
    },
  }),
};
