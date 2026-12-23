import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ConfigDirRequired, allowedRootsOf, anyRootAllowed, configDirOf, currentPlatform, defaultConfigDirOf, defaultDirs, defaultImportRoot, isDesktop } from './platform.ts';
import type { Platform } from './platform.ts';

const WINDOWS_ENV = { ProgramData: 'D:\\ProgramData', SystemDrive: 'E:' };
const REFUSAL = 'Set AIM_CONFIG_DIR and AIM_ALLOWED_ROOTS: AIM has no default folders on this system';

describe('currentPlatform', () => {
  const real = Object.getOwnPropertyDescriptor(process, 'platform')!;
  /** `currentPlatform` takes no argument, so the machine's name is set for one call and put back whatever happens. */
  const readAs = (name: string): Platform => {
    Object.defineProperty(process, 'platform', { value: name, configurable: true });
    try {
      return currentPlatform();
    } finally {
      Object.defineProperty(process, 'platform', real);
    }
  };

  it('reads this machine as one of the three names', () => {
    expect(['linux', 'win32', 'darwin']).toContain(currentPlatform());
  });

  it('win32 and darwin are read as they are', () => {
    expect(readAs('win32')).toBe('win32');
    expect(readAs('darwin')).toBe('darwin');
    expect(readAs('linux')).toBe('linux');
  });

  it('anything else reads as linux', () => {
    for (const other of ['freebsd', 'openbsd', 'sunos', 'aix', 'android', 'cygwin', 'netbsd']) expect(readAs(other), other).toBe('linux');
  });

  it('leaves the real platform in place', () => {
    readAs('win32');
    expect(process.platform).toBe(real.value);
  });
});

describe('defaultDirs', () => {
  it('Linux: /config and /import, whatever the environment says', () => {
    expect(defaultDirs('linux', {})).toEqual({ configDir: '/config', importRoot: '/import' });
    expect(defaultDirs('linux', WINDOWS_ENV)).toEqual({ configDir: '/config', importRoot: '/import' });
  });

  it('Windows: %ProgramData%\\AIM and %SystemDrive%\\AIM\\import', () => {
    expect(defaultDirs('win32', WINDOWS_ENV)).toEqual({ configDir: 'D:\\ProgramData\\AIM', importRoot: 'E:\\AIM\\import' });
  });

  it('Windows without ProgramData and SystemDrive: C:\\ProgramData and C:', () => {
    expect(defaultDirs('win32', {})).toEqual({ configDir: 'C:\\ProgramData\\AIM', importRoot: 'C:\\AIM\\import' });
    expect(defaultDirs('win32', { ProgramData: '', SystemDrive: '' })).toEqual({ configDir: 'C:\\ProgramData\\AIM', importRoot: 'C:\\AIM\\import' });
  });

  it('Windows: a SystemDrive that already ends in a backslash gives the same root', () => {
    expect(defaultDirs('win32', { SystemDrive: 'C:\\' }).importRoot).toBe('C:\\AIM\\import');
  });

  it('macOS: no default folders, and says what to set', () => {
    expect(() => defaultDirs('darwin', {})).toThrow(ConfigDirRequired);
    expect(() => defaultDirs('darwin', {})).toThrow(REFUSAL);
    expect(new ConfigDirRequired().name).toBe('ConfigDirRequired');
  });
});

describe.each<Platform>(['linux', 'win32', 'darwin'])('the two variables on %s', (platform) => {
  const sep = platform === 'win32' ? ';' : ':';
  const first = platform === 'win32' ? 'D:\\Photos' : '/data/photos';
  const second = platform === 'win32' ? '\\\\nas\\share' : '/mnt/share';

  describe('configDirOf', () => {
    it('AIM_CONFIG_DIR set: it wins, as written, and darwin does not throw', () => {
      expect(configDirOf({ AIM_CONFIG_DIR: first }, platform)).toBe(first);
      expect(configDirOf({ AIM_CONFIG_DIR: first, ...WINDOWS_ENV }, platform)).toBe(first);
    });

    it('AIM_CONFIG_DIR unset: the platform default (macOS refuses)', () => {
      if (platform === 'darwin') expect(() => configDirOf({}, platform)).toThrow(REFUSAL);
      else expect(configDirOf(WINDOWS_ENV, platform)).toBe(defaultDirs(platform, WINDOWS_ENV).configDir);
    });
  });

  describe('allowedRootsOf', () => {
    it('AIM_ALLOWED_ROOTS set: split on the platform delimiter, trimmed, empty entries dropped', () => {
      expect(allowedRootsOf({ AIM_ALLOWED_ROOTS: `${first}${sep}${second}` }, platform)).toEqual([first, second]);
      expect(allowedRootsOf({ AIM_ALLOWED_ROOTS: ` ${first} ${sep}${sep} ${second}${sep}` }, platform)).toEqual([first, second]);
      expect(allowedRootsOf({ AIM_ALLOWED_ROOTS: first }, platform)).toEqual([first]);
    });

    it('AIM_ALLOWED_ROOTS unset, empty or only delimiters: the platform default (macOS refuses)', () => {
      for (const value of [undefined, '', '  ', sep]) {
        const env = { ...WINDOWS_ENV, AIM_ALLOWED_ROOTS: value };
        if (platform === 'darwin') expect(() => allowedRootsOf(env, platform)).toThrow(REFUSAL);
        else expect(allowedRootsOf(env, platform)).toEqual([defaultDirs(platform, env).importRoot]);
      }
    });

    it('takes the delimiter from the platform argument, not from this machine: a drive letter survives on win32, a colon splits on the others', () => {
      expect(allowedRootsOf({ AIM_ALLOWED_ROOTS: 'D:\\a;E:\\b' }, 'win32')).toEqual(['D:\\a', 'E:\\b']);
      expect(allowedRootsOf({ AIM_ALLOWED_ROOTS: '/a:/b' }, 'linux')).toEqual(['/a', '/b']);
      expect(allowedRootsOf({ AIM_ALLOWED_ROOTS: '/a:/b' }, 'darwin')).toEqual(['/a', '/b']);
    });
  });
});

describe('Linux results are the ones the five literals gave', () => {
  it('/config and /import when nothing is set', () => {
    expect(configDirOf({}, 'linux')).toBe('/config');
    expect(allowedRootsOf({}, 'linux')).toEqual(['/import']);
  });

  it('an empty AIM_CONFIG_DIR stays empty, as `?? "/config"` left it', () => {
    expect(configDirOf({ AIM_CONFIG_DIR: '' }, 'linux')).toBe('');
  });
});

describe('defaultImportRoot (the Folder and Manifest exporters\' form default)', () => {
  it('is the platform default import root', () => {
    expect(defaultImportRoot({}, 'linux')).toBe('/import');
    expect(defaultImportRoot(WINDOWS_ENV, 'win32')).toBe('E:\\AIM\\import');
  });

  it('on macOS it is the first allowed root, and refuses with none', () => {
    expect(defaultImportRoot({ AIM_ALLOWED_ROOTS: '/Volumes/photos:/b' }, 'darwin')).toBe('/Volumes/photos');
    expect(() => defaultImportRoot({}, 'darwin')).toThrow(ConfigDirRequired);
  });

  it('defaults to this machine\'s platform', () => {
    const expected = { linux: '/import', win32: 'C:\\AIM\\import', darwin: 'x' }[currentPlatform()];
    expect(defaultImportRoot({ AIM_ALLOWED_ROOTS: 'x' })).toBe(expected);
  });
});

describe('the default folders appear in product source only here', () => {
  const repo = fileURLToPath(new URL('../../../', import.meta.url));
  const TEST_FILE = /\.(?:test\.tsx?|cy\.tsx?)$/;
  const SKIPPED_DIRS = new Set(['node_modules', 'test', 'fixtures', '.next', 'dist', 'cypress']);
  const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/;
  const LITERAL = /(['"`])\/(?:config|import)\1/;

  function sourceFiles(dir: string): string[] {
    const found: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) found.push(...sourceFiles(full));
      } else if (/\.tsx?$/.test(entry.name) && !TEST_FILE.test(entry.name)) found.push(full);
    }
    return found;
  }

  it("'/config' and '/import' are string literals in platform.ts and nowhere else under apps/*/src and packages/*/src", () => {
    const roots = ['apps', 'packages'].flatMap((top) =>
      fs.readdirSync(path.join(repo, top)).map((name) => path.join(repo, top, name, 'src')).filter((dir) => fs.existsSync(dir)),
    );
    const files = roots.flatMap(sourceFiles);
    expect(files.length).toBeGreaterThan(100);
    const holders = files
      .filter((f) => fs.readFileSync(f, 'utf8').split('\n').some((line) => !COMMENT_LINE.test(line) && LITERAL.test(line)))
      .map((f) => path.relative(repo, f).replaceAll('\\', '/'));
    expect(holders).toEqual(['packages/core/src/platform.ts']);
  });
});

// Desktop mode (Windows and Linux): one variable, `AIM_DESKTOP=1`, picks the per-user folders and any-folder roots.
const WIN_USER = { USERPROFILE: 'C:\\Users\\José Müller', LOCALAPPDATA: 'C:\\Users\\José Müller\\AppData\\Local' };
const LINUX_USER = { HOME: '/home/jose' };
const DESKTOP = { AIM_DESKTOP: '1' };

describe('isDesktop', () => {
  it('is true for AIM_DESKTOP=1 and for nothing else', () => {
    expect(isDesktop({ AIM_DESKTOP: '1' })).toBe(true);
    for (const other of [undefined, '', '0', 'true', 'yes', ' 1', '1 ', 'on']) expect(isDesktop({ AIM_DESKTOP: other }), String(other)).toBe(false);
    expect(isDesktop({})).toBe(false);
  });

  it('is not inferred from anything else in the environment', () => {
    expect(isDesktop({ DISPLAY: ':0', ELECTRON_RUN_AS_NODE: '1', SUDO_USER: 'x', container: 'docker', XDG_SESSION_TYPE: 'x11' })).toBe(false);
  });
});

describe('defaultDirs in desktop mode', () => {
  it.each([
    ['Windows, both variables set', 'win32', { ...DESKTOP, ...WIN_USER }, { configDir: 'C:\\Users\\José Müller\\AppData\\Local\\AIM\\config', importRoot: 'C:\\Users\\José Müller\\Pictures\\AIM' }],
    ['Windows, LOCALAPPDATA missing: under the profile', 'win32', { ...DESKTOP, USERPROFILE: 'D:\\Users\\a' }, { configDir: 'D:\\Users\\a\\AppData\\Local\\AIM\\config', importRoot: 'D:\\Users\\a\\Pictures\\AIM' }],
    ['Windows, LOCALAPPDATA empty: under the profile', 'win32', { ...DESKTOP, LOCALAPPDATA: '', USERPROFILE: 'D:\\Users\\a' }, { configDir: 'D:\\Users\\a\\AppData\\Local\\AIM\\config', importRoot: 'D:\\Users\\a\\Pictures\\AIM' }],
    ['Windows, trailing separators', 'win32', { ...DESKTOP, USERPROFILE: 'D:\\Users\\a\\', LOCALAPPDATA: 'D:\\L\\' }, { configDir: 'D:\\L\\AIM\\config', importRoot: 'D:\\Users\\a\\Pictures\\AIM' }],
    ['Windows, ProgramData and SystemDrive are not read', 'win32', { ...DESKTOP, ...WIN_USER, ProgramData: 'E:\\PD', SystemDrive: 'E:' }, { configDir: 'C:\\Users\\José Müller\\AppData\\Local\\AIM\\config', importRoot: 'C:\\Users\\José Müller\\Pictures\\AIM' }],
  ] as const)('%s', (_name, platform, env, expected) => {
    expect(defaultDirs(platform, env)).toEqual(expected);
  });

  it.each([
    ['HOME only', { ...LINUX_USER }, { configDir: '/home/jose/.local/share/AIM/config', importRoot: '/home/jose/Pictures/AIM' }],
    ['an absolute XDG_DATA_HOME', { ...LINUX_USER, XDG_DATA_HOME: '/data/xdg' }, { configDir: '/data/xdg/AIM/config', importRoot: '/home/jose/Pictures/AIM' }],
    ['XDG_DATA_HOME=/data', { HOME: '/home/ana', XDG_DATA_HOME: '/data' }, { configDir: '/data/AIM/config', importRoot: '/home/ana/Pictures/AIM' }],
    ['a relative XDG_DATA_HOME is ignored', { ...LINUX_USER, XDG_DATA_HOME: 'rel' }, { configDir: '/home/jose/.local/share/AIM/config', importRoot: '/home/jose/Pictures/AIM' }],
    ['an empty XDG_DATA_HOME is ignored', { ...LINUX_USER, XDG_DATA_HOME: '' }, { configDir: '/home/jose/.local/share/AIM/config', importRoot: '/home/jose/Pictures/AIM' }],
    ['XDG_DATA_HOME with a trailing slash', { ...LINUX_USER, XDG_DATA_HOME: '/data/xdg/' }, { configDir: '/data/xdg/AIM/config', importRoot: '/home/jose/Pictures/AIM' }],
    ['HOME with a trailing slash', { HOME: '/home/ana/' }, { configDir: '/home/ana/.local/share/AIM/config', importRoot: '/home/ana/Pictures/AIM' }],
    ['a home and a data folder with a space and a non-ASCII letter', { HOME: '/home/José Müller', XDG_DATA_HOME: '/mnt/Données AIM' }, { configDir: '/mnt/Données AIM/AIM/config', importRoot: '/home/José Müller/Pictures/AIM' }],
    ['AIM_IMPORT_ROOT wins for the import folder', { ...LINUX_USER, AIM_IMPORT_ROOT: '/pics' }, { configDir: '/home/jose/.local/share/AIM/config', importRoot: '/pics' }],
  ] as const)('Linux desktop, %s', (_name, env, expected) => {
    expect(defaultDirs('linux', { ...DESKTOP, ...env })).toEqual(expected);
  });

  it('Linux desktop: the home is HOME when it is absolute, else the system\'s home for the user; Linux never throws for want of one', () => {
    const homedir = () => '/home/from-passwd';
    for (const HOME of [undefined, '', 'relative/home', '~']) {
      expect(defaultDirs('linux', { ...DESKTOP, HOME }, homedir)).toEqual({ configDir: '/home/from-passwd/.local/share/AIM/config', importRoot: '/home/from-passwd/Pictures/AIM' });
    }
    expect(defaultConfigDirOf('linux', DESKTOP, homedir)).toBe('/home/from-passwd/.local/share/AIM/config');
    expect(defaultDirs('linux', { ...DESKTOP, XDG_DATA_HOME: '/data' }, homedir)).toEqual({ configDir: '/data/AIM/config', importRoot: '/home/from-passwd/Pictures/AIM' });
  });

  describe.skipIf(process.platform !== 'linux')('with the real system home (Linux only: os.homedir reads the passwd entry)', () => {
    it('a missing or relative HOME falls back to os.homedir()', () => {
      const home = os.homedir();
      for (const HOME of [undefined, 'relative/home']) {
        expect(defaultDirs('linux', { ...DESKTOP, HOME })).toEqual({ configDir: path.posix.join(home, '.local', 'share', 'AIM', 'config'), importRoot: path.posix.join(home, 'Pictures', 'AIM') });
      }
    });
  });

  it('Linux desktop: AIM_CONFIG_DIR wins over the folder, and the other readers follow', () => {
    expect(configDirOf({ ...DESKTOP, ...LINUX_USER, AIM_CONFIG_DIR: '/mine' }, 'linux')).toBe('/mine');
    expect(configDirOf({ ...DESKTOP, ...LINUX_USER }, 'linux')).toBe('/home/jose/.local/share/AIM/config');
    expect(defaultImportRoot({ ...DESKTOP, ...LINUX_USER }, 'linux')).toBe('/home/jose/Pictures/AIM');
    expect(defaultImportRoot({ ...DESKTOP, ...LINUX_USER, AIM_IMPORT_ROOT: '/pics' }, 'linux')).toBe('/pics');
    expect(allowedRootsOf({ ...DESKTOP, ...LINUX_USER }, 'linux')).toEqual(['/home/jose/Pictures/AIM']);
    expect(allowedRootsOf({ ...DESKTOP, ...LINUX_USER, AIM_ALLOWED_ROOTS: '/a:/b' }, 'linux')).toEqual(['/a', '/b']);
  });

  it('Linux without AIM_DESKTOP is the server: /config and /import, whatever else is set', () => {
    expect(defaultDirs('linux', { ...LINUX_USER, XDG_DATA_HOME: '/data/xdg' })).toEqual({ configDir: '/config', importRoot: '/import' });
    expect(configDirOf({ ...LINUX_USER }, 'linux')).toBe('/config');
    expect(defaultImportRoot({ ...LINUX_USER }, 'linux')).toBe('/import');
    expect(allowedRootsOf({ ...LINUX_USER }, 'linux')).toEqual(['/import']);
    expect(anyRootAllowed({}, 'linux')).toBe(false);
  });

  it('on Windows with no profile to build from it throws ConfigDirRequired, as macOS does', () => {
    expect(() => defaultDirs('win32', DESKTOP)).toThrow(ConfigDirRequired);
    expect(() => defaultDirs('win32', { ...DESKTOP, LOCALAPPDATA: 'C:\\L' })).toThrow(ConfigDirRequired); // the import folder needs the profile
    expect(() => defaultDirs('win32', { ...DESKTOP, USERPROFILE: '' })).toThrow(REFUSAL);
  });

  it('macOS is unchanged: it throws in desktop mode too', () => {
    expect(() => defaultDirs('darwin', { ...DESKTOP, HOME: '/Users/x' })).toThrow(ConfigDirRequired);
  });

  it('configDirOf follows: AIM_CONFIG_DIR still wins, else the per-user folder', () => {
    expect(configDirOf({ ...DESKTOP, ...WIN_USER, AIM_CONFIG_DIR: 'D:\\mine' }, 'win32')).toBe('D:\\mine');
    expect(configDirOf({ ...DESKTOP, ...WIN_USER }, 'win32')).toBe('C:\\Users\\José Müller\\AppData\\Local\\AIM\\config');
  });

  it('is not desktop mode without AIM_DESKTOP=1: every row is today\'s answer, whatever else is set', () => {
    for (const AIM_DESKTOP of [undefined, '', '0', 'true']) {
      expect(defaultDirs('linux', { AIM_DESKTOP, ...LINUX_USER, XDG_DATA_HOME: '/data/xdg' })).toEqual({ configDir: '/config', importRoot: '/import' });
      expect(defaultDirs('win32', { AIM_DESKTOP, ...WIN_USER, ...WINDOWS_ENV })).toEqual({ configDir: 'D:\\ProgramData\\AIM', importRoot: 'E:\\AIM\\import' });
    }
  });
});

describe('AIM_IMPORT_ROOT', () => {
  it.each([
    ['linux', {}, '/pics/in'],
    ['win32', WINDOWS_ENV, 'F:\\Pics\\In'],
    ['win32', { ...DESKTOP, ...WIN_USER }, 'F:\\Pics\\In'],
  ] as const)('wins for the import folder on %s %j', (platform, base, root) => {
    const env = { ...base, AIM_IMPORT_ROOT: root };
    expect(defaultDirs(platform, env).importRoot).toBe(root);
    expect(defaultImportRoot(env, platform)).toBe(root);
    expect(allowedRootsOf(env, platform)).toEqual([root]);
  });

  it('leaves the config folder alone', () => {
    expect(defaultDirs('linux', { AIM_IMPORT_ROOT: '/pics' }).configDir).toBe('/config');
    expect(defaultDirs('win32', { ...WINDOWS_ENV, AIM_IMPORT_ROOT: 'F:\\P' }).configDir).toBe('D:\\ProgramData\\AIM');
  });

  it('empty or blank is not set', () => {
    expect(defaultImportRoot({ AIM_IMPORT_ROOT: '' }, 'linux')).toBe('/import');
    expect(defaultImportRoot({ AIM_IMPORT_ROOT: '  ' }, 'linux')).toBe('/import');
    expect(defaultImportRoot({ ...DESKTOP, ...WIN_USER, AIM_IMPORT_ROOT: '' }, 'win32')).toBe('C:\\Users\\José Müller\\Pictures\\AIM');
  });

  it('wins on macOS too, where there is no default; AIM_ALLOWED_ROOTS entries still stay the allowed roots', () => {
    expect(defaultImportRoot({ AIM_IMPORT_ROOT: '/Volumes/pics' }, 'darwin')).toBe('/Volumes/pics');
    expect(defaultImportRoot({ AIM_IMPORT_ROOT: '/Volumes/pics', AIM_ALLOWED_ROOTS: '/a:/b' }, 'darwin')).toBe('/Volumes/pics');
    expect(allowedRootsOf({ AIM_IMPORT_ROOT: '/Volumes/pics', AIM_ALLOWED_ROOTS: '/a:/b' }, 'darwin')).toEqual(['/a', '/b']);
  });

  it('a configured AIM_ALLOWED_ROOTS list is still the allowed roots; the import root only fills an empty one', () => {
    expect(allowedRootsOf({ AIM_IMPORT_ROOT: '/pics', AIM_ALLOWED_ROOTS: '/a:/b' }, 'linux')).toEqual(['/a', '/b']);
  });
});

describe('anyRootAllowed', () => {
  it.each<Platform>(['linux', 'win32'])('is true for exactly "*" on %s, in either mode, after trimming', (platform) => {
    for (const env of [{ AIM_ALLOWED_ROOTS: '*' }, { AIM_ALLOWED_ROOTS: ' * ' }, { ...DESKTOP, AIM_ALLOWED_ROOTS: '*' }]) expect(anyRootAllowed(env, platform)).toBe(true);
  });

  it('is true on Windows when AIM_ALLOWED_ROOTS is unset or blank in desktop mode only', () => {
    for (const AIM_ALLOWED_ROOTS of [undefined, '', '   ']) {
      expect(anyRootAllowed({ ...DESKTOP, AIM_ALLOWED_ROOTS }, 'win32')).toBe(true);
      expect(anyRootAllowed({ AIM_ALLOWED_ROOTS }, 'win32')).toBe(false);
    }
    expect(anyRootAllowed({}, 'win32')).toBe(false);
    expect(anyRootAllowed({ AIM_DESKTOP: '0' }, 'win32')).toBe(false);
  });

  it('is true on Linux when AIM_ALLOWED_ROOTS is unset or blank in desktop mode only: a Linux server keeps the list', () => {
    for (const AIM_ALLOWED_ROOTS of [undefined, '', '   ']) {
      expect(anyRootAllowed({ ...DESKTOP, AIM_ALLOWED_ROOTS }, 'linux')).toBe(true);
      expect(anyRootAllowed({ AIM_ALLOWED_ROOTS }, 'linux')).toBe(false);
    }
    expect(anyRootAllowed({ AIM_DESKTOP: '0' }, 'linux')).toBe(false);
  });

  it('is false for a list, in either mode, "*" among other entries included', () => {
    for (const mode of [{}, DESKTOP]) {
      expect(anyRootAllowed({ ...mode, AIM_ALLOWED_ROOTS: '/a:/b' }, 'linux')).toBe(false);
      expect(anyRootAllowed({ ...mode, AIM_ALLOWED_ROOTS: '*:/b' }, 'linux')).toBe(false);
      expect(anyRootAllowed({ ...mode, AIM_ALLOWED_ROOTS: '*;D:\\x' }, 'win32')).toBe(false);
      expect(anyRootAllowed({ ...mode, AIM_ALLOWED_ROOTS: '**' }, 'linux')).toBe(false);
      expect(anyRootAllowed({ ...mode, AIM_ALLOWED_ROOTS: '*;' }, 'win32')).toBe(false);
    }
  });

  it('macOS has no desktop default (AIM_DESKTOP=1 is refused there): unset stays a refusal, an explicit "*" is any folder', () => {
    expect(anyRootAllowed({ ...DESKTOP }, 'darwin')).toBe(false);
    expect(anyRootAllowed({ AIM_ALLOWED_ROOTS: '*' }, 'darwin')).toBe(true);
  });
});

describe('allowedRootsOf with any folder allowed', () => {
  it('returns the import root alone, a real folder, so a caller that was not taught fails closed', () => {
    expect(allowedRootsOf({ AIM_ALLOWED_ROOTS: '*' }, 'linux')).toEqual(['/import']);
    expect(allowedRootsOf({ AIM_ALLOWED_ROOTS: '*', ...WINDOWS_ENV }, 'win32')).toEqual(['E:\\AIM\\import']);
    expect(allowedRootsOf({ ...DESKTOP, ...WIN_USER, AIM_ALLOWED_ROOTS: '*' }, 'win32')).toEqual(['C:\\Users\\José Müller\\Pictures\\AIM']);
    expect(allowedRootsOf({ ...DESKTOP, ...WIN_USER, AIM_ALLOWED_ROOTS: '*', AIM_IMPORT_ROOT: 'F:\\pics' }, 'win32')).toEqual(['F:\\pics']);
  });

  it('"*" beside other entries is not any folder: the literal entries, the "*" dropped', () => {
    expect(allowedRootsOf({ AIM_ALLOWED_ROOTS: '*;D:\\x' }, 'win32')).toEqual(['D:\\x']);
    expect(allowedRootsOf({ AIM_ALLOWED_ROOTS: '/a:*:/b' }, 'linux')).toEqual(['/a', '/b']);
    // Nothing is left of "*;": the import root, as for an empty value.
    expect(allowedRootsOf({ AIM_ALLOWED_ROOTS: '*;', ...WINDOWS_ENV }, 'win32')).toEqual(['E:\\AIM\\import']);
  });

  it('a list in desktop mode is the list', () => {
    expect(allowedRootsOf({ ...DESKTOP, ...WIN_USER, AIM_ALLOWED_ROOTS: 'D:\\a;D:\\b' }, 'win32')).toEqual(['D:\\a', 'D:\\b']);
  });

  it('macOS with "*" and no AIM_IMPORT_ROOT refuses: there is no import root to name', () => {
    expect(() => allowedRootsOf({ AIM_ALLOWED_ROOTS: '*' }, 'darwin')).toThrow(ConfigDirRequired);
    expect(() => defaultImportRoot({ AIM_ALLOWED_ROOTS: '*' }, 'darwin')).toThrow(ConfigDirRequired);
  });
});

describe('not desktop and unset: today\'s answers, byte for byte', () => {
  it.each([
    ['linux', {}, '/config', '/import'],
    ['linux', { HOME: '/home/x', XDG_DATA_HOME: '/x', AIM_IMPORT_ROOT: undefined }, '/config', '/import'],
    ['win32', {}, 'C:\\ProgramData\\AIM', 'C:\\AIM\\import'],
    ['win32', WINDOWS_ENV, 'D:\\ProgramData\\AIM', 'E:\\AIM\\import'],
    ['win32', { ...WIN_USER, ...WINDOWS_ENV }, 'D:\\ProgramData\\AIM', 'E:\\AIM\\import'],
  ] as const)('%s %j', (platform, env, configDir, importRoot) => {
    expect(defaultDirs(platform, env)).toEqual({ configDir, importRoot });
    expect(configDirOf(env, platform)).toBe(configDir);
    expect(defaultImportRoot(env, platform)).toBe(importRoot);
    expect(allowedRootsOf(env, platform)).toEqual([importRoot]);
    expect(anyRootAllowed(env, platform)).toBe(false);
  });
});
