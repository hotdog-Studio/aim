import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sweepPartFiles } from '../lifecycle.ts';
import { partPathFor } from '../hash.ts';
import { folderRoots } from './folder.ts';
import { manifestRoots } from './manifest.ts';
import { partSweepRoots } from './sweep-roots.ts';

/** C3-04: the start-up sweep covers the roots of every exporter that writes `.part` files, not the Folder type alone. */

const instance = (type: string, config: Record<string, unknown>, enabled = true, id = `${type}-${JSON.stringify(config)}`) => ({
  id,
  type,
  name: id,
  enabled,
  order: 0,
  config,
});

const MEDIA = { server: 'jellyfin', url: 'http://jellyfin.lan:8096', api_key: 'k', library: 'Home' };

describe('partSweepRoots (C3-04)', () => {
  it('lists the roots of an enabled Media server instance as it does a Folder one: root, videos root and audio root', () => {
    expect(folderRoots([instance('media_server', { ...MEDIA, root: '/lib', videos_root: '/lib/videos', audio_root: '/lib' })])).toEqual(['/lib', '/lib/videos']);
  });

  it('lists the root of an enabled Manifest instance, with its default when none is stored', () => {
    expect(manifestRoots([instance('manifest', { root: '/manifests' }), instance('manifest', {}), instance('manifest', { root: '/off' }, false)])).toEqual(['/manifests', '/import']);
  });

  it('is the Folder, Media server and Manifest roots, each once, and leaves out a disabled instance, another type and a config that does not parse', () => {
    const roots = partSweepRoots([
      instance('folder', { root: '/nas' }),
      instance('media_server', { ...MEDIA, root: '/lib' }),
      instance('media_server', { ...MEDIA, root: '/nas' }),
      instance('manifest', { root: '/m' }),
      instance('folder', { root: '/off' }, false),
      instance('immich', { url: 'http://x', root: '/not-a-folder' }),
      instance('folder', { root: 42 }),
    ]);
    expect(roots).toEqual(['/nas', '/lib', '/m']);
  });

  it('finds the leftovers of all three kinds under a real sweep, and nothing else', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'aim-sweep-'));
    try {
      const roots = { folder: path.join(base, 'nas'), media: path.join(base, 'lib'), manifest: path.join(base, 'manifests') };
      const leftovers: string[] = [];
      for (const root of Object.values(roots)) {
        await mkdir(path.join(root, 'sub'), { recursive: true });
        const part = partPathFor(path.join(root, 'sub', 'clip.mp4'));
        await writeFile(part, 'half');
        await writeFile(path.join(root, 'sub', 'keep.txt'), 'mine');
        leftovers.push(part);
      }
      const removed = await sweepPartFiles(
        partSweepRoots([
          instance('folder', { root: roots.folder }),
          instance('media_server', { ...MEDIA, root: roots.media }),
          instance('manifest', { root: roots.manifest }),
        ]),
        () => {},
      );
      expect(removed).toBe(3);
      for (const root of Object.values(roots)) expect(await readdir(path.join(root, 'sub'))).toEqual(['keep.txt']);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
