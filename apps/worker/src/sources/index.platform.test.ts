import { z } from 'zod';
import type { Source, SourceType } from '@aim/core/plugins';
import { builtinSourceTypes } from './index.ts';
import type { BuiltinSourceContext } from './index.ts';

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
  it('registers block and ptp on linux, with the drop folder and rclone', () => {
    expect(ids({ platform: 'linux' })).toEqual(['block', 'ptp', 'drop', 'rclone']);
  });

  it('registers block and ptp when the platform is not given (a test, an older caller)', () => {
    expect(ids({})).toEqual(['block', 'ptp', 'drop', 'rclone']);
    expect(builtinSourceTypes().map((t) => t.typeId)).toEqual(['block', 'ptp', 'drop', 'rclone']);
  });

  it.each(['win32', 'darwin'] as const)('registers neither block nor ptp on %s', (platform) => {
    expect(ids({ platform })).toEqual(['drop', 'rclone']);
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

  it('registers volumes beside the drop folder and rclone on win32, never beside block or ptp', () => {
    expect(ids({ platform: 'win32', volumes: () => volumes })).toEqual(['volumes', 'drop', 'rclone']);
  });

  it('asks nothing of the seam that is not there: no volumes type until it is given', () => {
    expect(ids({ platform: 'win32' })).not.toContain('volumes');
  });
});
