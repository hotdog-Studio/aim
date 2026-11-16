import { afterEach, describe, expect, it, vi } from 'vitest';
import { ROOT_STAT_TIMEOUT_MS, driveRootOf, mountedNow, onMountedFilesystem } from './fsutil.ts';

// Fix round 1 (Task 184): "is this destination's filesystem there right now" on Windows is a stat of the drive or share root, injected
// here, so every case runs on every machine. `isMountpoint` itself stays pure string work (require_mountpoint at export time).
const env = { SystemDrive: 'C:' };
const errno = (code: string): Error => Object.assign(new Error(`${code}: gone`), { code });

/** A stat that answers for the roots in `present` and fails with `code` for any other, recording what it was asked. */
function fakeStat(present: string[], code = 'ENOENT') {
  const asked: string[] = [];
  const stat = (root: string): Promise<unknown> => {
    asked.push(root);
    return present.includes(root) ? Promise.resolve({}) : Promise.reject(errno(code));
  };
  return { stat, asked };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('driveRootOf', () => {
  it('is the drive root or the share root of a mounted Windows path, whatever the spelling', () => {
    expect(driveRootOf('E:\\Photos\\x', env)).toBe('E:\\');
    expect(driveRootOf('e:/photos', env)).toBe('e:\\');
    expect(driveRootOf('\\\\nas\\share\\a\\b', env)).toBe('\\\\nas\\share\\');
    expect(driveRootOf('//nas/share', env)).toBe('\\\\nas\\share\\');
    expect(driveRootOf('\\\\?\\UNC\\nas\\share\\a', env)).toBe('\\\\nas\\share\\');
    expect(driveRootOf('\\\\?\\E:\\a', env)).toBe('E:\\');
  });

  it('is undefined on the system drive and for a path with no drive', () => {
    expect(driveRootOf('C:\\x', env)).toBeUndefined();
    expect(driveRootOf('photos', env)).toBeUndefined();
    expect(driveRootOf('E:photos', env)).toBeUndefined();
    expect(driveRootOf('\\\\nas', env)).toBeUndefined();
  });
});

describe('mountedNow on Windows', () => {
  it('is true for a present drive, asking the stat once, for the drive root', async () => {
    const { stat, asked } = fakeStat(['E:\\']);
    await expect(mountedNow('E:\\Photos\\2026', 'win32', env, stat)).resolves.toBe(true);
    expect(asked).toEqual(['E:\\']);
  });

  it('is false for an unplugged letter (ENOENT), an empty reader slot (UNKNOWN) and any other refusal', async () => {
    for (const code of ['ENOENT', 'UNKNOWN', 'EPERM', 'EIO']) {
      await expect(mountedNow('E:\\Photos', 'win32', env, fakeStat([], code).stat), code).resolves.toBe(false);
    }
  });

  it('is true for a present share and false for an unreachable one, asking for the share root', async () => {
    const present = fakeStat(['\\\\nas\\share\\']);
    await expect(mountedNow('\\\\nas\\share\\photos', 'win32', env, present.stat)).resolves.toBe(true);
    expect(present.asked).toEqual(['\\\\nas\\share\\']);
    await expect(mountedNow('//nas/share/photos', 'win32', env, fakeStat([], 'ENOENT').stat)).resolves.toBe(false);
  });

  it('does not ask the disk about the system drive or a path with no drive: not mounted', async () => {
    const { stat, asked } = fakeStat(['C:\\']);
    await expect(mountedNow('C:\\x', 'win32', env, stat)).resolves.toBe(false);
    await expect(mountedNow('photos', 'win32', env, stat)).resolves.toBe(false);
    expect(asked).toEqual([]);
  });

  it('treats a stat that never answers as not mounted, after the bound', async () => {
    // Only the timeout is faked: the one turn a timer that fires gives the stat (D94) is a real `setImmediate`.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const hung = (): Promise<unknown> => new Promise(() => {});
    const answer = mountedNow('\\\\nas\\share\\x', 'win32', env, hung);
    await vi.advanceTimersByTimeAsync(ROOT_STAT_TIMEOUT_MS - 1);
    let settled = false;
    void answer.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(answer).resolves.toBe(false);
  });

  it('leaves no timer behind when the stat answers', async () => {
    vi.useFakeTimers();
    await mountedNow('E:\\x', 'win32', env, fakeStat(['E:\\']).stat);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('mountedNow on Linux and macOS', () => {
  it.each(['linux', 'darwin'] as const)('is the device test on %s and never calls the root stat', async (platform) => {
    const { stat, asked } = fakeStat([]);
    await expect(mountedNow('/', platform, env, stat)).resolves.toBe(true);
    expect(asked).toEqual([]);
  });
});

describe('onMountedFilesystem on Windows with its default probe', () => {
  it('is false for a drive that has gone away, so the health report does not call it "not created yet"', async () => {
    await expect(onMountedFilesystem('E:\\Photos', undefined, 'win32', fakeStat([], 'ENOENT').stat)).resolves.toBe(false);
    await expect(onMountedFilesystem('E:\\', undefined, 'win32', fakeStat([], 'UNKNOWN').stat)).resolves.toBe(false);
  });

  it('is true for a present drive, its root included', async () => {
    const { stat } = fakeStat(['E:\\']);
    await expect(onMountedFilesystem('E:\\Photos', undefined, 'win32', stat)).resolves.toBe(true);
    await expect(onMountedFilesystem('E:\\', undefined, 'win32', stat)).resolves.toBe(true);
  });

  it('is false on the system drive without a stat', async () => {
    const { stat, asked } = fakeStat(['C:\\']);
    await expect(onMountedFilesystem('C:\\Photos', undefined, 'win32', stat)).resolves.toBe(false);
    expect(asked).toEqual([]);
  });
});
