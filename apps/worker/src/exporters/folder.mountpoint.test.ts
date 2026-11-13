import { describe, expect, it } from 'vitest';
import { mountpointProblem } from './folder.ts';

// `require_mountpoint` on Windows (design 5.3): a root passes on a drive other than the system drive and on a UNC share, and fails
// on the system drive. Nothing here reads a disk, so the cases run on every machine.
const env = { SystemDrive: 'C:' };

describe('mountpointProblem', () => {
  it('passes E:\\x and \\\\nas\\s\\x on Windows, fails C:\\x with the same message as before', async () => {
    await expect(mountpointProblem('E:\\x', true, 'win32', env)).resolves.toBeUndefined();
    await expect(mountpointProblem('\\\\nas\\s\\x', true, 'win32', env)).resolves.toBeUndefined();
    await expect(mountpointProblem('C:\\x', true, 'win32', env)).resolves.toBe('Root is not a mountpoint: C:\\x');
  });

  it('asks nothing when require_mountpoint is off', async () => {
    await expect(mountpointProblem('C:\\x', false, 'win32', env)).resolves.toBeUndefined();
    await expect(mountpointProblem('/plain', false, 'linux', env)).resolves.toBeUndefined();
  });

  it('on Linux and macOS a filesystem root is a mountpoint', async () => {
    for (const platform of ['linux', 'darwin'] as const) {
      await expect(mountpointProblem('/', true, platform, env)).resolves.toBeUndefined();
    }
  });
});
