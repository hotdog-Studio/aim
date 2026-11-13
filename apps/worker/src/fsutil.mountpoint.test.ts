import { describe, expect, it } from 'vitest';
import { isMountpoint, onMountedFilesystem } from './fsutil.ts';

// Windows judges a path by its drive alone (design 5.3): nothing here touches a disk, so every case runs on every machine.
const env = { SystemDrive: 'C:' };

describe('isMountpoint on Windows', () => {
  it('is true on a drive other than the system drive, whatever the case or separator', async () => {
    await expect(isMountpoint('E:\\x', 'win32', env)).resolves.toBe(true);
    await expect(isMountpoint('e:/x/y', 'win32', env)).resolves.toBe(true);
    await expect(isMountpoint('E:\\', 'win32', env)).resolves.toBe(true);
  });

  it('is true on a UNC share', async () => {
    await expect(isMountpoint('\\\\nas\\s\\x', 'win32', env)).resolves.toBe(true);
    await expect(isMountpoint('//nas/s/x', 'win32', env)).resolves.toBe(true);
    await expect(isMountpoint('\\\\nas\\s', 'win32', env)).resolves.toBe(true);
    await expect(isMountpoint('\\\\?\\UNC\\nas\\s\\x', 'win32', env)).resolves.toBe(true);
  });

  it('is false on the system drive, in any case', async () => {
    await expect(isMountpoint('C:\\x', 'win32', env)).resolves.toBe(false);
    await expect(isMountpoint('c:/x', 'win32', env)).resolves.toBe(false);
    await expect(isMountpoint('C:\\', 'win32', env)).resolves.toBe(false);
    await expect(isMountpoint('E:\\x', 'win32', { SystemDrive: 'e:' })).resolves.toBe(false);
  });

  it('takes the system drive from SystemDrive, C: when it is missing', async () => {
    await expect(isMountpoint('D:\\x', 'win32', { SystemDrive: 'D:' })).resolves.toBe(false);
    await expect(isMountpoint('C:\\x', 'win32', {})).resolves.toBe(false);
    await expect(isMountpoint('D:\\x', 'win32', {})).resolves.toBe(true);
  });

  it('is false for a path with no drive: relative, drive-relative, a bare \\folder, or a share with no name', async () => {
    await expect(isMountpoint('photos', 'win32', env)).resolves.toBe(false);
    await expect(isMountpoint('E:photos', 'win32', env)).resolves.toBe(false);
    await expect(isMountpoint('\\photos', 'win32', env)).resolves.toBe(false);
    await expect(isMountpoint('\\\\nas', 'win32', env)).resolves.toBe(false);
    await expect(isMountpoint('', 'win32', env)).resolves.toBe(false);
  });

  it('reads the drive of an extended-length path', async () => {
    await expect(isMountpoint('\\\\?\\E:\\x', 'win32', env)).resolves.toBe(true);
    await expect(isMountpoint('\\\\?\\C:\\x', 'win32', env)).resolves.toBe(false);
  });
});

describe('isMountpoint on Linux and macOS', () => {
  it.each(['linux', 'darwin'] as const)('is the device test on %s: a filesystem root is a mountpoint whatever SystemDrive says', async (platform) => {
    await expect(isMountpoint('/', platform, env)).resolves.toBe(true);
  });
});

describe('onMountedFilesystem on Windows', () => {
  it('is what the drive rule says for the path itself, a drive root included, and false when the probe fails', async () => {
    const probe = (p: string) => isMountpoint(p, 'win32', env);
    await expect(onMountedFilesystem('E:\\', probe, 'win32')).resolves.toBe(true);
    await expect(onMountedFilesystem('E:\\photos\\2026', probe, 'win32')).resolves.toBe(true);
    await expect(onMountedFilesystem('C:\\photos', probe, 'win32')).resolves.toBe(false);
    await expect(onMountedFilesystem('E:\\x', () => Promise.reject(new Error('gone')), 'win32')).resolves.toBe(false);
  });
});
