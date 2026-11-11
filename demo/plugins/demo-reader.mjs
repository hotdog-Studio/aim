import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

/**
 * The demo's card reader (Task 179, SH-12): a drop-in source that stands in for a USB card reader on a machine with none. Each
 * subfolder of the configured directory is a card (`demo-<folder>`), read in place, so `node scripts/demo.mjs plug <card>` is
 * "insert a card". It has the capabilities of the built-in fake source (`apps/worker/src/sources/fake.ts`), which a real reader's
 * cards have too: the importer gates it by camera folders ("Only camera folders" applies), the row reads "Safe to remove" when the
 * job is done and offers Unmount. The model is "Demo card reader" and the filesystem "demo", so no row passes for a real card.
 *
 * This is not the fake source: `AIM_FAKE_DEVICES` stays what it was (it replaces every stored source, which would hide the drop
 * folder, the rclone source and the camera the demo shows). It is a plugin file, mounted into `/config/plugins`; nothing here is
 * in the production image. A drop-in cannot import `@aim/core`, so it writes the `SourceSession` itself.
 */

/**
 * The folders at a card's top level (one or two segments) whose files are a camera's: `CAMERA_ROOTS` of `@aim/core/media`, which
 * `demo-reader.test.ts` compares this list with.
 */
export const CAMERA_ROOTS = [
  'DCIM',
  'PRIVATE/M4ROOT',
  'PRIVATE/AVCHD',
  'XDROOT',
  'CONTENTS',
  ...Array.from({ length: 10 }, (_, i) => `FOLDER${String(i + 1).padStart(2, '0')}`),
  'STEREO',
  '4CH',
  'MULTI',
];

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

async function isDirectory(abs) {
  try {
    return (await lstat(abs)).isDirectory();
  } catch {
    return false;
  }
}

/** True when `root` holds a camera folder at its top level, in any letter case, as the built-in readers' check finds one. */
export async function hasCameraFolders(root) {
  let names;
  try {
    names = await readdir(root);
  } catch {
    return false;
  }
  const lower = new Map(names.map((n) => [n.toLowerCase(), n]));
  for (const camera of CAMERA_ROOTS) {
    const [first, second] = camera.toLowerCase().split('/');
    const top = lower.get(first);
    if (top === undefined || !(await isDirectory(path.join(root, top)))) continue;
    if (second === undefined) return true;
    const inner = (await readdir(path.join(root, top))).find((n) => n.toLowerCase() === second);
    if (inner !== undefined && (await isDirectory(path.join(root, top, inner)))) return true;
  }
  return false;
}

export default {
  pluginKind: 'source',
  typeId: 'demo-reader',
  displayName: 'Demo card reader',
  config: z.object({ dir: z.string().min(1) }),
  capabilities: { mounts: false, camera: false, cameraFolders: true, removable: true },
  create: (instanceId, config) => ({
    kind: 'demo-reader',
    async poll() {
      let entries;
      try {
        entries = await readdir(config.dir, { withFileTypes: true });
      } catch {
        return [];
      }
      const cards = [];
      for (const entry of entries) {
        // A dot folder is a card still being copied in (`scripts/demo.mjs plug` stages it as `.plug-<card>` and renames it).
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        cards.push({
          id: `demo-${entry.name}`,
          sourceKind: 'demo-reader',
          sourceInstance: instanceId,
          label: entry.name,
          model: 'Demo card reader',
          fstype: 'demo',
          size: await sizeOf(path.join(config.dir, entry.name)),
        });
      }
      return cards;
    },
    async open(dev) {
      const root = path.join(config.dir, dev.label ?? dev.id.replace(/^demo-/, ''));
      return {
        volumeId: dev.id,
        root,
        hasCameraFolders: () => hasCameraFolders(root),
        list: () => files(root),
        materialize: async (f) => path.join(root, f.relpath),
        close: async () => {},
      };
    },
  }),
};
