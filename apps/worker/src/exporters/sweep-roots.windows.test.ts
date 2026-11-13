import { describe, expect, it } from 'vitest';
import { folderRoots, rootsOf } from './folder.ts';
import { manifestRoots } from './manifest.ts';
import { partSweepRoots, partSweepTargets } from './sweep-roots.ts';

// Review focus 1 (Task 184): the `.part` sweep walks each root once, and `D:\Photos` typed two ways is one root on Windows.
const instance = (type: string, config: Record<string, unknown>, id: string, enabled = true) => ({ id, type, name: id, enabled, order: 0, config });

describe('the .part sweep de-duplicates roots by platform', () => {
  it('Windows: d:/Photos/, D:\\Photos and d:\\PHOTOS are one root, the first spelling kept', () => {
    const roots = partSweepRoots(
      [
        instance('folder', { root: 'd:/Photos/' }, 'a'),
        instance('folder', { root: 'D:\\Photos' }, 'b'),
        instance('manifest', { root: 'd:\\PHOTOS' }, 'c'),
        instance('manifest', { root: 'E:\\Other' }, 'd'),
      ],
      'win32',
    );
    expect(roots).toEqual(['d:/Photos/', 'E:\\Other']);
  });

  it('Windows: each of folderRoots and manifestRoots keeps one spelling', () => {
    expect(folderRoots([instance('folder', { root: 'D:\\Photos' }, 'a'), instance('folder', { root: 'd:/photos/' }, 'b')], 'win32')).toEqual(['D:\\Photos']);
    expect(manifestRoots([instance('manifest', { root: 'D:\\M' }, 'a'), instance('manifest', { root: 'd:/m' }, 'b')], 'win32')).toEqual(['D:\\M']);
  });

  it('Windows: a videos root that is the root by another spelling is not a second root', () => {
    const cfg = { root: 'D:\\Photos', videos_root: 'd:/photos/', audio_root: 'D:\\Audio' };
    expect(rootsOf(cfg as Parameters<typeof rootsOf>[0], 'win32')).toEqual(['D:\\Photos', 'D:\\Audio']);
    expect(folderRoots([instance('folder', cfg, 'a')], 'win32')).toEqual(['D:\\Photos', 'D:\\Audio']);
  });

  it('Windows: a root two instances share by different spellings needs the mount when either asks for it', () => {
    const targets = partSweepTargets(
      [
        instance('folder', { root: 'D:\\Photos', require_mountpoint: true }, 'a'),
        instance('manifest', { root: 'd:/photos/' }, 'b'),
        instance('folder', { root: 'E:\\Free' }, 'c'),
      ],
      'win32',
    );
    expect(targets).toEqual([
      { root: 'D:\\Photos', requireMountpoint: true },
      { root: 'E:\\Free', requireMountpoint: false },
    ]);
  });

  it('Linux and macOS: roots that differ in case or in a trailing slash stay separate, as they always did', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      expect(
        partSweepRoots([instance('folder', { root: '/nas' }, 'a'), instance('manifest', { root: '/NAS' }, 'b'), instance('manifest', { root: '/nas' }, 'c')], platform),
      ).toEqual(['/nas', '/NAS']);
    }
  });
});
