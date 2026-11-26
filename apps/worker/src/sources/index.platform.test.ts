import { z } from 'zod';
import type { Platform } from '@aim/core/platform';
import type { Source, SourceRunner, SourceType } from '@aim/core/plugins';
import { builtinSourceTypes } from './index.ts';
import type { BuiltinSourceContext } from './index.ts';
import { volumesTypeFor } from './volumes.ts';

const ids = (ctx: BuiltinSourceContext): string[] => builtinSourceTypes(ctx).map((t) => t.typeId);

/** A stand-in for the `volumes` type Task 193 builds: what the seam is given and what it must be registered as. */
const volumes: SourceType = {
  pluginKind: 'source',
  typeId: 'volumes',
  displayName: 'Card reader',
  config: z.object({}),
  capabilities: { mounts: false, camera: false, cameraFolders: true, removable: true },
  create: (): Source => ({ kind: 'volumes', poll: async () => [], open: () => Promise.reject(new Error('not opened')) }),
};

describe('the built-in source types by platform (Task 192, design 6.1)', () => {
  it('registers block and ptp on linux, with the network camera, the drop folder and rclone', () => {
    expect(ids({ platform: 'linux' })).toEqual(['block', 'ptp', 'ptpip', 'drop', 'rclone']);
  });

  it('registers block and ptp when the platform is not given (a test, an older caller)', () => {
    expect(ids({})).toEqual(['block', 'ptp', 'ptpip', 'drop', 'rclone']);
    expect(builtinSourceTypes().map((t) => t.typeId)).toEqual(['block', 'ptp', 'ptpip', 'drop', 'rclone']);
  });

  it.each(['win32', 'darwin'] as const)('registers neither block nor ptp on %s, and the network camera on every platform', (platform) => {
    expect(ids({ platform })).toEqual(['ptpip', 'drop', 'rclone']);
  });

  it.each(['linux', 'win32', 'darwin'] as const)('registers volumes on %s only where the seam gives a type', (platform) => {
    const seen: string[] = [];
    const given = builtinSourceTypes({
      platform,
      volumes: (p) => {
        seen.push(p);
        return p === 'win32' ? volumes : undefined;
      },
    }).map((t) => t.typeId);
    expect(seen).toEqual([platform]);
    expect(given.includes('volumes')).toBe(platform === 'win32');
  });

  it('registers volumes beside the network camera, the drop folder and rclone on win32, never beside block or ptp', () => {
    expect(ids({ platform: 'win32', volumes: () => volumes })).toEqual(['volumes', 'ptpip', 'drop', 'rclone']);
  });

  it('asks nothing of the seam that is not there: no volumes type until it is given', () => {
    expect(ids({ platform: 'win32' })).not.toContain('volumes');
  });
});

describe('the volumes type through the real wiring (Task 193)', () => {
  /** What `app.ts` hands the seam: `volumesTypeFor` over a lister's dependencies. */
  const wired = (platform: Platform): SourceType | undefined =>
    volumesTypeFor(platform, { helper: () => undefined, log: () => {}, ownRoots: () => [], systemDrive: 'C:' });

  it.each(['linux', 'win32', 'darwin'] as const)('registers volumes on %s only where a lister exists', (platform) => {
    const registered = ids({ platform, volumes: wired }).includes('volumes');
    expect(registered).toBe(platform === 'win32');
  });

  it('registers the real volumes type beside the network camera, the drop folder and rclone on win32, and block and ptp on linux only', () => {
    expect(ids({ platform: 'win32', volumes: wired })).toEqual(['volumes', 'ptpip', 'drop', 'rclone']);
    expect(ids({ platform: 'linux', volumes: wired })).toEqual(['block', 'ptp', 'ptpip', 'drop', 'rclone']);
    expect(ids({ platform: 'darwin', volumes: wired })).toEqual(['ptpip', 'drop', 'rclone']);
  });

  it('is shown as the Card reader, as block is on Linux: one name for the one job', () => {
    const types = builtinSourceTypes({ platform: 'win32', volumes: wired });
    expect(types.find((t) => t.typeId === 'volumes')?.displayName).toBe('Card reader');
  });
});

describe('a Linux desktop (AIM_DESKTOP=1): the card source is volumes and block is not registered', () => {
  const wired = (platform: Platform, desktop: boolean, run: SourceRunner | undefined = RUN): SourceType | undefined =>
    volumesTypeFor(platform, { helper: () => undefined, log: () => {}, ownRoots: () => [], desktop, run });

  const RUN: SourceRunner = async () => ({ stdout: '', stderr: '', code: 0 });

  it('registers volumes where block would be, then ptp, and no block, with the real wiring', () => {
    expect(ids({ platform: 'linux', desktop: true, volumes: (p) => wired(p, true) })).toEqual(['volumes', 'ptp', 'ptpip', 'drop', 'rclone']);
  });

  it('registers ptp and no card source when nothing gives a volumes type (the seam is absent): never block', () => {
    expect(ids({ platform: 'linux', desktop: true })).toEqual(['ptp', 'ptpip', 'drop', 'rclone']);
  });

  it('is exactly today\'s answer without desktop mode, whether the flag is false or absent, even with a seam that would give a type', () => {
    expect(ids({ platform: 'linux', desktop: false, volumes: (p) => wired(p, false) })).toEqual(['block', 'ptp', 'ptpip', 'drop', 'rclone']);
    expect(ids({ platform: 'linux', volumes: (p) => wired(p, false) })).toEqual(['block', 'ptp', 'ptpip', 'drop', 'rclone']);
  });

  it('the real wiring gives a lister only to desktop Linux with a runner: not Linux alone, not a runner-less desktop, not macOS', () => {
    expect(wired('linux', true)?.typeId).toBe('volumes');
    expect(wired('linux', false)).toBeUndefined();
    expect(volumesTypeFor('linux', { helper: () => undefined, log: () => {}, ownRoots: () => [], desktop: true })).toBeUndefined();
    expect(wired('darwin', true)).toBeUndefined();
  });

  it('is the same Card reader on Windows, whatever desktop says, and nothing on macOS', () => {
    expect(ids({ platform: 'win32', desktop: true, volumes: (p) => wired(p, true) })).toEqual(['volumes', 'ptpip', 'drop', 'rclone']);
    expect(ids({ platform: 'darwin', desktop: true, volumes: (p) => wired(p, true) })).toEqual(['ptpip', 'drop', 'rclone']);
  });

  it('shows as the Card reader, as block does', () => {
    expect(builtinSourceTypes({ platform: 'linux', desktop: true, volumes: (p) => wired(p, true) }).find((t) => t.typeId === 'volumes')?.displayName).toBe('Card reader');
  });
});
