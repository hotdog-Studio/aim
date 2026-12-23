import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenError, existingDrives, listDirs, pickerRoots, underAllowedFolders, underAllowedRoots } from './fsdirs.ts';
import type { OpenDriveProbe } from './fsdirs.ts';

// Passes through to the real realpath; a test makes it fail for one path to stand in for ELOOP or EACCES.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, realpathSync: Object.assign(vi.fn(actual.realpathSync), { native: vi.fn(actual.realpathSync.native) }) };
});

const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');

/** Makes resolving any path that contains `part` fail with `code`. */
function failResolving(part: string, code: string): void {
  vi.mocked(realpathSync.native).mockImplementation(((p: string) => {
    if (p.includes(part)) throw Object.assign(new Error(`${code}: cannot resolve`), { code });
    return actualFs.realpathSync.native(p);
  }) as typeof realpathSync.native);
}

let base: string;
let root: string;
let outside: string;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'aim-fsdirs-'));
  root = path.join(base, 'import');
  outside = path.join(base, 'outside');
  await mkdir(path.join(root, 'luts'), { recursive: true });
  await mkdir(outside);
  await writeFile(path.join(root, 'luts', 'a.cube'), 'LUT');
  await writeFile(path.join(outside, 'b.cube'), 'LUT');
});

afterEach(async () => {
  vi.mocked(realpathSync.native).mockReset();
  await rm(base, { recursive: true, force: true });
});

/** A symlink to a directory (a junction on Windows, which needs no privilege); the test skips where even that fails. */
async function linkDir(target: string, link: string, ctx: { skip(): never }): Promise<void> {
  try {
    await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'UNKNOWN') ctx.skip();
    throw e;
  }
}

describe('underAllowedRoots', () => {
  it('passes a root itself, a file below it and a path not created yet', () => {
    expect(underAllowedRoots(root, [root])).toBe(true);
    expect(underAllowedRoots(path.join(root, 'luts', 'a.cube'), [root])).toBe(true);
    expect(underAllowedRoots(path.join(root, 'later', 'deeper', 'new.cube'), [root])).toBe(true);
  });

  it('refuses a path outside every root, one that climbs out with .., and one that only shares a root name as a prefix', () => {
    expect(underAllowedRoots(path.join(outside, 'b.cube'), [root])).toBe(false);
    expect(underAllowedRoots(path.join(root, '..', 'outside', 'b.cube'), [root])).toBe(false);
    expect(underAllowedRoots(`${root}-sibling`, [root])).toBe(false);
    expect(underAllowedRoots(path.join(root, 'luts'), [])).toBe(false);
  });

  it('passes a path below any one of several roots', () => {
    expect(underAllowedRoots(path.join(outside, 'b.cube'), [root, outside])).toBe(true);
  });

  it('accepts a root that does not exist yet, and a path below it', () => {
    const later = path.join(base, 'not-yet');
    expect(underAllowedRoots(path.join(later, 'a.cube'), [later])).toBe(true);
    expect(underAllowedRoots(path.join(outside, 'a.cube'), [later])).toBe(false);
  });

  it('refuses a path through a symlink that leads out of the root, and passes one that stays inside', async (ctx) => {
    await linkDir(outside, path.join(root, 'escape'), ctx);
    await linkDir(path.join(root, 'luts'), path.join(root, 'alias'), ctx);
    expect(underAllowedRoots(path.join(root, 'escape', 'b.cube'), [root])).toBe(false);
    expect(underAllowedRoots(path.join(root, 'escape', 'not-there.cube'), [root])).toBe(false);
    expect(underAllowedRoots(path.join(root, 'alias', 'a.cube'), [root])).toBe(true);
  });

  it('refuses a path it cannot resolve for a reason other than a missing file (a symlink loop, no permission), instead of trusting its spelling', () => {
    const inside = path.join(root, 'luts', 'a.cube');
    expect(underAllowedRoots(inside, [root])).toBe(true);
    for (const code of ['ELOOP', 'EACCES']) {
      failResolving('luts', code);
      expect(underAllowedRoots(inside, [root]), code).toBe(false);
      expect(underAllowedRoots(path.join(root, 'luts', 'later', 'new.cube'), [root]), code).toBe(false);
      // The other paths still resolve.
      expect(underAllowedRoots(path.join(root, 'other.cube'), [root])).toBe(true);
    }
  });

  it('does not count a root it cannot resolve, and still passes a path below another root', () => {
    failResolving('outside', 'EACCES');
    expect(underAllowedRoots(path.join(root, 'luts', 'a.cube'), [outside, root])).toBe(true);
    expect(underAllowedRoots(path.join(root, 'luts', 'a.cube'), [outside])).toBe(false);
  });

  it('judges a root that is itself a symlink by where it leads', async (ctx) => {
    const link = path.join(base, 'root-link');
    await linkDir(root, link, ctx);
    expect(underAllowedRoots(path.join(root, 'luts', 'a.cube'), [link])).toBe(true);
    expect(underAllowedRoots(path.join(link, 'luts', 'a.cube'), [root])).toBe(true);
    expect(underAllowedRoots(path.join(outside, 'b.cube'), [link])).toBe(false);
  });
});

describe('listDirs', () => {
  it('lists a folder below a root and refuses one outside it', async () => {
    expect((await listDirs(root, [root])).dirs.map((d) => d.name)).toEqual(['luts']);
    await expect(listDirs(outside, [root])).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('refuses a folder reached through a symlink that leads out of the root', async (ctx) => {
    await linkDir(outside, path.join(root, 'escape'), ctx);
    await expect(listDirs(path.join(root, 'escape'), [root])).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('any folder allowed', () => {
  const ANY = { AIM_ALLOWED_ROOTS: '*' };
  /** The variables a desktop install builds its per-user folders from, on either host. */
  const homeOf = (dir: string): NodeJS.ProcessEnv => ({ HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir });

  it('underAllowedRoots passes every absolute path that resolves when told any folder is allowed, and still not a relative one', () => {
    expect(underAllowedRoots(path.join(outside, 'b.cube'), [root], undefined, true)).toBe(true);
    expect(underAllowedRoots(path.join(base, 'not', 'there', 'yet.cube'), [], undefined, true)).toBe(true);
    expect(underAllowedRoots(path.join('relative', 'x.cube'), [], undefined, true)).toBe(false);
    // Without the flag the roots decide, as before.
    expect(underAllowedRoots(path.join(outside, 'b.cube'), [root])).toBe(false);
  });

  it('underAllowedRoots with any folder allowed still refuses a path it cannot resolve', () => {
    failResolving('unreadable', 'EACCES');
    expect(underAllowedRoots(path.join(outside, 'unreadable', 'x'), [], undefined, true)).toBe(false);
  });

  it('underAllowedFolders: any absolute path for "*" and for an unset value in desktop mode; the list otherwise', () => {
    const file = path.join(outside, 'b.cube');
    expect(underAllowedFolders(file, ANY)).toBe(true);
    expect(underAllowedFolders(file, { AIM_ALLOWED_ROOTS: ' * ' })).toBe(true);
    // An unset list is any folder in the desktop app, which runs on every system but macOS.
    if (process.platform !== 'darwin') {
      expect(underAllowedFolders(file, { AIM_DESKTOP: '1', ...homeOf(base) })).toBe(true);
      expect(underAllowedFolders(file, { AIM_DESKTOP: '1', AIM_ALLOWED_ROOTS: '', ...homeOf(base) })).toBe(true);
    }
    expect(underAllowedFolders(file, { AIM_ALLOWED_ROOTS: root })).toBe(false);
    expect(underAllowedFolders(path.join(root, 'luts', 'a.cube'), { AIM_ALLOWED_ROOTS: root })).toBe(true);
    expect(underAllowedFolders(file, { AIM_DESKTOP: '1', AIM_ALLOWED_ROOTS: root })).toBe(false);
  });

  it('underAllowedFolders: "*" beside other entries is not any folder; the listed entries decide', () => {
    const list = `*${path.delimiter}${root}`;
    expect(underAllowedFolders(path.join(outside, 'b.cube'), { AIM_ALLOWED_ROOTS: list })).toBe(false);
    expect(underAllowedFolders(path.join(root, 'luts', 'a.cube'), { AIM_ALLOWED_ROOTS: list })).toBe(true);
  });

  it('underAllowedFolders: a relative path is refused when any folder is allowed, not read against the worker\'s own folder', () => {
    expect(underAllowedFolders(path.join('luts', 'a.cube'), ANY)).toBe(false);
    expect(underAllowedFolders('', ANY)).toBe(false);
  });

  it('underAllowedFolders: not any folder and nothing set is the import root alone, as before', () => {
    expect(underAllowedFolders(path.join(outside, 'b.cube'), {})).toBe(false);
  });

  it('pickerRoots: "/" on POSIX, the drives that answer on Windows, the allowed roots otherwise', async () => {
    expect(await pickerRoots(ANY, 'linux')).toEqual(['/']);
    const drives = new Set(['C:\\', 'E:\\']);
    const answers = (r: string): Promise<unknown> => (drives.has(r) ? Promise.resolve({}) : Promise.reject(new Error('ENOENT')));
    expect(await pickerRoots(ANY, 'win32', { stat: answers })).toEqual(['C:\\', 'E:\\']);
    expect(await pickerRoots({ AIM_DESKTOP: '1' }, 'win32', { stat: (r) => answers(r === 'D:\\' ? 'C:\\' : r) })).toContain('D:\\');
    // A drive that was plugged in after the first call is listed by the next one.
    drives.add('F:\\');
    expect(await pickerRoots(ANY, 'win32', { stat: answers })).toEqual(['C:\\', 'E:\\', 'F:\\']);
    expect(await pickerRoots({ AIM_ALLOWED_ROOTS: '/a:/b' }, 'linux')).toEqual(['/a', '/b']);
    expect(await pickerRoots({ AIM_ALLOWED_ROOTS: 'D:\\x;*' }, 'win32', { stat: () => Promise.resolve({}) })).toEqual(['D:\\x']);
    expect(await pickerRoots({}, 'linux')).toEqual(['/import']);
  });

  it('existingDrives probes all 26 letters together, a refusal or a stat that throws at once leaves a letter out', async () => {
    const asked: string[] = [];
    const drives = await existingDrives({
      stat: (r) => {
        asked.push(r);
        if (r === 'G:\\') throw new Error('threw at once');
        return r === 'D:\\' ? Promise.reject(new Error('UNKNOWN')) : Promise.resolve({});
      },
    });
    expect(asked).toHaveLength(26);
    expect(drives).toHaveLength(24);
    expect(drives).not.toContain('D:\\');
    expect(drives).not.toContain('G:\\');
  });

  it('existingDrives on the real machine gives drive roots only', async () => {
    for (const drive of await existingDrives()) expect(drive).toMatch(/^[A-Z]:\\$/);
  });

  it('pickerRoots never blocks the event loop: a letter that does not answer is left out at the bound, and is not probed again while it is open', async () => {
    const timers: Array<() => void> = [];
    const calls: string[] = [];
    const outstanding = new Map<string, OpenDriveProbe>();
    const probe = {
      // E: never answers; every other letter answers at once, F: too.
      stat: (r: string): Promise<unknown> => {
        calls.push(r);
        return r === 'E:\\' ? new Promise(() => undefined) : Promise.resolve({});
      },
      timer: (fn: () => void): (() => void) => {
        timers.push(fn);
        return () => undefined;
      },
      outstanding,
    };
    let ticks = 0;
    const ticker = setInterval(() => (ticks += 1), 1);
    try {
      const first = pickerRoots(ANY, 'win32', probe);
      let settled = false;
      void first.then(() => (settled = true));
      // The event loop keeps running while E: is silent (a synchronous probe would have held it).
      const before = ticks;
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(ticks).toBeGreaterThan(before);
      expect(settled).toBe(false);
      // A second picker request while E: is still open does not start a second stat of E:.
      const second = pickerRoots(ANY, 'win32', probe);
      for (const fire of timers) fire();
      const [one, two] = await Promise.all([first, second]);
      expect(one).not.toContain('E:\\');
      expect(one).toHaveLength(25);
      expect(two).toEqual(one);
      expect(calls.filter((c) => c === 'E:\\')).toHaveLength(1);
      expect(calls.filter((c) => c === 'C:\\')).toHaveLength(2);
      expect(outstanding.has('E')).toBe(true);
    } finally {
      clearInterval(ticker);
    }
  });

  describe('requests that overlap share the probe of a letter', () => {
    // A machine with drives C:, D:, E:; E: hangs when `hang` is set. No `outstanding` is passed, so these run on the module's own state, as the worker does.
    let hung: Array<() => void>;
    let calls: string[];
    let timers: Array<() => void>;
    let hang: boolean;
    const probe = () => ({
      stat: (r: string): Promise<unknown> => {
        calls.push(r);
        if (r === 'E:\\' && hang) return new Promise<void>((resolve) => hung.push(resolve));
        return ['C:\\', 'D:\\', 'E:\\'].includes(r) ? Promise.resolve({}) : Promise.reject(new Error('ENOENT'));
      },
      timer: (fn: () => void): (() => void) => {
        timers.push(fn);
        return () => undefined;
      },
    });
    const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));
    beforeEach(() => {
      hung = [];
      calls = [];
      timers = [];
      hang = false;
    });
    afterEach(async () => {
      for (const answer of hung) answer();
      await settle();
    });

    it('two requests started together on healthy drives both get every drive', async () => {
      const [first, second] = await Promise.all([pickerRoots(ANY, 'win32', probe()), pickerRoots(ANY, 'win32', probe())]);
      expect(first).toEqual(['C:\\', 'D:\\', 'E:\\']);
      expect(second).toEqual(first);
      // The second shares the first's probes: one stat per letter.
      expect(calls).toHaveLength(26);
    });

    it('two requests overlapping while one letter hangs both return at the bound without it, with one stat of it', async () => {
      hang = true;
      const first = pickerRoots(ANY, 'win32', probe());
      const second = pickerRoots(ANY, 'win32', probe());
      await settle();
      for (const fire of timers) fire();
      expect(await Promise.all([first, second])).toEqual([['C:\\', 'D:\\'], ['C:\\', 'D:\\']]);
      expect(calls.filter((c) => c === 'E:\\')).toHaveLength(1);
    });

    it('a request after the bound, while that stat is still open, returns at once without the letter and without a new stat', async () => {
      hang = true;
      const first = pickerRoots(ANY, 'win32', probe());
      await settle();
      for (const fire of timers) fire();
      await first;
      const asked = calls.length;
      const timersBefore = timers.length;
      // Nothing is fired by hand: the answer must not wait for any timer.
      expect(await pickerRoots(ANY, 'win32', probe())).toEqual(['C:\\', 'D:\\']);
      expect(calls.filter((c) => c === 'E:\\')).toHaveLength(1);
      // The other 25 letters are asked as usual; the open one is not asked again and starts no timer.
      expect(calls).toHaveLength(asked + 25);
      expect(timers).toHaveLength(timersBefore + 25);
    });

    it('when the hung stat finally answers, the next request probes the letter afresh', async () => {
      hang = true;
      const first = pickerRoots(ANY, 'win32', probe());
      await settle();
      for (const fire of timers) fire();
      await first;
      hang = false;
      for (const answer of hung) answer();
      await settle();
      expect(await pickerRoots(ANY, 'win32', probe())).toEqual(['C:\\', 'D:\\', 'E:\\']);
      expect(calls.filter((c) => c === 'E:\\')).toHaveLength(2);
    });
  });

  it('pickerRoots lists the letter again once its open stat has answered', async () => {
    let answer: (() => void) | undefined;
    const outstanding = new Map<string, OpenDriveProbe>();
    const timers: Array<() => void> = [];
    const probe = {
      stat: (r: string): Promise<unknown> => (r === 'E:\\' ? new Promise<void>((resolve) => (answer = resolve)) : Promise.resolve({})),
      timer: (fn: () => void): (() => void) => {
        timers.push(fn);
        return () => undefined;
      },
      outstanding,
    };
    const pending = pickerRoots(ANY, 'win32', probe);
    await new Promise((resolve) => setTimeout(resolve, 5));
    for (const fire of timers) fire();
    expect(await pending).not.toContain('E:\\');
    answer?.();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(outstanding.has('E')).toBe(false);
    const again = pickerRoots(ANY, 'win32', { ...probe, stat: () => Promise.resolve({}) });
    expect(await again).toContain('E:\\');
  });

  it('listDirs lists any folder, the roots for an empty path, and refuses a relative one', async () => {
    expect((await listDirs(outside, ['/'], undefined, ANY)).dirs).toEqual([]);
    expect((await listDirs(root, ['/'], undefined, ANY)).dirs.map((d) => d.name)).toEqual(['luts']);
    expect((await listDirs('', ['/'], undefined, ANY)).dirs).toEqual([{ name: '/', path: '/' }]);
    await expect(listDirs('luts', ['/'], undefined, ANY)).rejects.toThrow('Path must be absolute');
    // The same folder without any-folder is outside the allowed roots.
    await expect(listDirs(outside, [root], undefined, {})).rejects.toThrow('Path is outside the allowed roots');
  });

  describe('the config folder is not an allowed folder, whatever is allowed', () => {
    let configDir: string;
    let env: NodeJS.ProcessEnv;
    beforeEach(async () => {
      configDir = path.join(base, 'config');
      await mkdir(path.join(configDir, 'scripts'), { recursive: true });
      env = { AIM_ALLOWED_ROOTS: '*', AIM_CONFIG_DIR: configDir };
    });

    it('underAllowedFolders refuses it and everything inside it, and still takes its sibling and the folder around it', () => {
      expect(underAllowedFolders(configDir, env)).toBe(false);
      expect(underAllowedFolders(path.join(configDir, 'scripts', 'x.sh'), env)).toBe(false);
      expect(underAllowedFolders(path.join(configDir, 'later', 'new'), env)).toBe(false);
      expect(underAllowedFolders(path.join(configDir, 'a', '..', 'b'), env)).toBe(false);
      expect(underAllowedFolders(`${configDir}-backup`, env)).toBe(true);
      expect(underAllowedFolders(path.join(base, 'other'), env)).toBe(true);
      expect(underAllowedFolders(base, env)).toBe(true);
      // An unset list is any folder in the desktop app, which runs on every system but macOS.
      if (process.platform !== 'darwin') expect(underAllowedFolders(configDir, { ...env, AIM_ALLOWED_ROOTS: '', AIM_DESKTOP: '1' })).toBe(false);
    });

    it('underAllowedFolders refuses it through a link into it (a junction on Windows)', async (ctx) => {
      const link = path.join(base, 'link-to-config');
      await linkDir(configDir, link, ctx);
      expect(underAllowedFolders(path.join(link, 'x'), env)).toBe(false);
    });

    it('a list of roots is not changed: the config folder is judged by the roots, as before', () => {
      expect(underAllowedFolders(path.join(configDir, 'x'), { ...env, AIM_ALLOWED_ROOTS: base })).toBe(true);
    });

    it('listDirs answers it as it answers a path outside the allowed roots', async () => {
      await expect(listDirs(configDir, ['/'], undefined, env)).rejects.toThrow('Path is outside the allowed roots');
      await expect(listDirs(path.join(configDir, 'scripts'), ['/'], undefined, env)).rejects.toBeInstanceOf(ForbiddenError);
    });

    it('listDirs does not show it as a folder to browse into, and shows the others', async () => {
      await mkdir(path.join(base, 'visible'));
      const names = (await listDirs(base, ['/'], undefined, env)).dirs.map((d) => d.name);
      expect(names).toContain('visible');
      expect(names).toContain('outside');
      expect(names).not.toContain('config');
    });
  });

  it('listDirs says "Cannot access" for a folder that refuses us, not "outside"', async () => {
    failResolving('locked', 'EACCES');
    await expect(listDirs(path.join(outside, 'locked'), ['/'], undefined, ANY)).rejects.toThrow('Cannot access');
  });
});
