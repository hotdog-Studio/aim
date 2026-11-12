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

/** The promise of a synchronous body: what it returns resolves, what it throws rejects, and nothing throws at the call (what an `async` function gives). */
const promised = (body) =>
  new Promise((resolve) => {
    resolve(body());
  });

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
  for (const name of (await readdir(path.join(root, rel))).sort((a, b) => a.localeCompare(b, 'en'))) {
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

const ROOTS = CAMERA_ROOTS.map((root) => root.toLowerCase().split('/'));

/** The extension of a file name, lower case, as core's `extOf` reads it. */
const extOf = (name) => (name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '');

/** Core's `isCameraPath` for a path of one or more segments below the card's root (`relpath` has no leading slash). */
function isCameraPath(relpath) {
  const segments = relpath.toLowerCase().split('/');
  const first = segments[0] ?? '';
  if (segments.length === 1) return extOf(first) === 'braw';
  if (first.endsWith('.rdm')) return true;
  return ROOTS.some((root) => segments.length > root.length && root.every((segment, i) => segments[i] === segment));
}

/** Whether a top-level entry is a camera's: a file or folder core's rule names, or a folder holding the second folder of a two-segment root. */
async function isCameraEntry(root, name) {
  if (!(await isDirectory(path.join(root, name)))) return isCameraPath(name);
  if (isCameraPath(`${name}/x`)) return true;
  try {
    const children = (await readdir(path.join(root, name))).filter((child) => isCameraPath(`${name}/${child}/x`));
    return (await Promise.all(children.map((child) => isDirectory(path.join(root, name, child))))).some(Boolean);
  } catch {
    return false;
  }
}

/**
 * True when `root` holds a camera folder: core's rule (`dirHasCameraFolders` of apps/worker/src/sources/dir-session.ts over
 * `isCameraPath`), a camera root in any letter case, a RED `.RDM` folder or a Blackmagic `.braw` file at the top level.
 * demo-reader.test.ts runs both over every fixture card and compares.
 */
export async function hasCameraFolders(root) {
  try {
    return (await Promise.all((await readdir(root)).map((name) => isCameraEntry(root, name)))).some(Boolean);
  } catch {
    return false;
  }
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
    open: (dev) =>
      promised(() => {
        const root = path.join(config.dir, dev.label ?? dev.id.replace(/^demo-/, ''));
        return {
          volumeId: dev.id,
          root,
          hasCameraFolders: () => hasCameraFolders(root),
          list: () => files(root),
          materialize: (f) => promised(() => path.join(root, f.relpath)),
          close: async () => {},
        };
      }),
  }),
};
