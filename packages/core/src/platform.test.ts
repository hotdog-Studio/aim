import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ConfigDirRequired, allowedRootsOf, configDirOf, currentPlatform, defaultDirs, defaultImportRoot } from './platform.ts';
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

describe('defaultDirs (design 5.1)', () => {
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

describe('the default folders appear in product source only here (R1023)', () => {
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
