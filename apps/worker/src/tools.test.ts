import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Platform } from '@aim/core/platform';
import {
  TOOL_CACHE_MS,
  TOOL_MARKER,
  bundledImmichEntry,
  bundledDirOf,
  bundledRefusal,
  BUNDLED_PLATFORM_KEYS,
  LEFT_OUT_FILE,
  SHIPPED_FILE,
  bundledToolsDir,
  checkoutHasFetch,
  LEFT_OUT_ITEMS,
  leftOutItem,
  leftOutMessage,
  leftOutNow,
  leftOutPrograms,
  leftOutWords,
  notInstalledWords,
  parseLeftOut,
  sayOnce,
  setSaidLines,
  notUnpackedTools,
  configureTools,
  createToolResolver,
  forgetTools,
  isShimName,
  locateCommand,
  nodeEntryOf,
  pathEntries,
  resolveTool,
  setToolResolver,
  shimRefusal,
  shippedPrograms,
  toolsDir,
  toolsPlatform,
  withRunSettings,
} from './tools.ts';

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-tools-'));
});

afterEach(() => {
  setToolResolver(null);
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

/** Makes `relative` (below the temp root) an empty file; off Windows it is executable. */
function touch(relative: string): string {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  fs.chmodSync(file, 0o755);
  return file;
}

/** The file name a tool has on `platform`. */
const fileOf = (platform: Platform, name: string): string => (platform === 'win32' ? `${name}.exe` : name);

/** A resolver over the temp tree: tools folder `<root>/tools`, PATH the folders `<root>/<each name>`. */
function resolverFor(platform: Platform, pathDirs: string[] = ['onpath'], extra: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = { PATH: pathDirs.map((d) => path.join(root, d)).join(path.delimiter), ...extra };
  let clock = 0;
  const resolver = createToolResolver({ platform, env, toolsDir: path.join(root, 'tools'), now: () => clock });
  return { resolver, env, advance: (ms: number) => (clock += ms) };
}

describe('toolsDir', () => {
  it('is AIM_TOOLS_DIR when set', () => {
    expect(toolsDir('/config', { AIM_TOOLS_DIR: '/opt/aim-tools' })).toBe('/opt/aim-tools');
  });

  it('is tools in the config folder otherwise, an empty AIM_TOOLS_DIR counting as unset', () => {
    expect(toolsDir('/config', {})).toBe(path.join('/config', 'tools'));
    expect(toolsDir('/config', { AIM_TOOLS_DIR: '' })).toBe(path.join('/config', 'tools'));
  });
});

describe.each<Platform>(['linux', 'win32'])('the lookup order on %s', (platform) => {
  const file = (name: string): string => fileOf(platform, name);

  it('finds a tool on PATH, as a runnable file with an absolute path', async () => {
    const onPath = touch(`onpath/${file('ffmpeg')}`);
    const found = await resolverFor(platform).resolver.resolve('ffmpeg');
    expect(found).toEqual({ name: 'ffmpeg', path: onPath, via: 'path', runnable: true });
    expect(path.isAbsolute(found?.path ?? '')).toBe(true);
  });

  it('prefers the tools folder itself to PATH', async () => {
    const inTools = touch(`tools/${file('ffmpeg')}`);
    touch(`onpath/${file('ffmpeg')}`);
    expect(await resolverFor(platform).resolver.resolve('ffmpeg')).toEqual({ name: 'ffmpeg', path: inTools, via: 'tools', runnable: true });
  });

  it('looks in each direct subfolder of the tools folder, then in each subfolder\'s bin, then on PATH', async () => {
    const { resolver } = resolverFor(platform);
    const onPath = touch(`onpath/${file('cpfind')}`);
    expect(await resolver.resolve('cpfind')).toMatchObject({ path: onPath, via: 'path' });
    resolver.forget();
    const inBin = touch(`tools/hugin/bin/${file('cpfind')}`);
    expect(await resolver.resolve('cpfind')).toMatchObject({ path: inBin, via: 'tools' });
    resolver.forget();
    const inSub = touch(`tools/hugin/${file('cpfind')}`);
    expect(await resolver.resolve('cpfind')).toMatchObject({ path: inSub, via: 'tools' });
    resolver.forget();
    const inTools = touch(`tools/${file('cpfind')}`);
    expect(await resolver.resolve('cpfind')).toMatchObject({ path: inTools, via: 'tools' });
  });

  it('tries every subfolder before any subfolder\'s bin, and the subfolders by name', async () => {
    touch(`tools/a/bin/${file('enfuse')}`);
    const inLaterSub = touch(`tools/b/${file('enfuse')}`);
    const { resolver } = resolverFor(platform);
    expect(await resolver.resolve('enfuse')).toMatchObject({ path: inLaterSub });
    resolver.forget();
    const inEarlierSub = touch(`tools/a/${file('enfuse')}`);
    expect(await resolver.resolve('enfuse')).toMatchObject({ path: inEarlierSub });
  });

  it('walks PATH in order', async () => {
    const first = touch(`one/${file('dnglab')}`);
    touch(`two/${file('dnglab')}`);
    expect(await resolverFor(platform, ['one', 'two']).resolver.resolve('dnglab')).toMatchObject({ path: first });
  });

  it('answers undefined for a tool that is nowhere, and for a folder or a name with a path in it', async () => {
    fs.mkdirSync(path.join(root, 'onpath', file('ffmpeg')), { recursive: true });
    const { resolver } = resolverFor(platform);
    expect(await resolver.resolve('ffmpeg')).toBeUndefined();
    expect(await resolver.resolve('')).toBeUndefined();
    expect(await resolver.resolve(path.join(root, 'onpath', file('ffmpeg')))).toBeUndefined();
    expect(await resolver.resolve('../ffmpeg')).toBeUndefined();
  });

  it('copes with a missing tools folder and an unset PATH', async () => {
    const bare = createToolResolver({ platform, env: {}, toolsDir: path.join(root, 'nowhere') });
    expect(await bare.resolve('ffmpeg')).toBeUndefined();
    const none = createToolResolver({ platform, env: { PATH: path.join(root, 'onpath') }, toolsDir: undefined });
    touch(`onpath/${file('ffmpeg')}`);
    expect(await none.resolve('ffmpeg')).toMatchObject({ via: 'path' });
  });

  it('asks a function for the tools folder at each lookup', async () => {
    const folder: { dir?: string } = {};
    const lazy = createToolResolver({ platform, env: {}, toolsDir: () => folder.dir, now: () => 0 });
    const inTools = touch(`tools/${file('restic')}`);
    expect(await lazy.resolve('restic')).toBeUndefined();
    folder.dir = path.join(root, 'tools');
    expect(await lazy.resolve('restic')).toMatchObject({ path: inTools, via: 'tools' });
  });
});

describe('Windows lookups', () => {
  it('an .exe wins over a .cmd in the same folder when PATHEXT lists it first, a .cmd when it lists that first', async () => {
    touch('onpath/restic.exe');
    const shim = touch('onpath/restic.cmd');
    expect(await resolverFor('win32', ['onpath'], { PATHEXT: '.EXE;.CMD' }).resolver.resolve('restic')).toMatchObject({ runnable: true, path: path.join(root, 'onpath', 'restic.exe') });
    expect(await resolverFor('win32', ['onpath'], { PATHEXT: '.CMD;.EXE' }).resolver.resolve('restic')).toEqual({
      name: 'restic',
      path: shim,
      via: 'path',
      runnable: false,
      reason: 'cmd-shim',
    });
  });

  it('a .cmd or .bat that is all there is comes back as a shim that cannot run', async () => {
    const bat = touch('onpath/old.bat');
    const cmd = touch('tools/immich.cmd');
    const { resolver } = resolverFor('win32');
    expect(await resolver.resolve('old')).toMatchObject({ path: bat, runnable: false, reason: 'cmd-shim' });
    expect(await resolver.resolve('immich')).toMatchObject({ path: cmd, via: 'tools', runnable: false, reason: 'cmd-shim' });
  });

  it('an .exe in the tools folder wins over a .cmd on PATH, and the first hit in the order wins when it is the shim', async () => {
    const exe = touch('tools/rclone.exe');
    touch('onpath/rclone.cmd');
    const { resolver } = resolverFor('win32');
    expect(await resolver.resolve('rclone')).toMatchObject({ path: exe, runnable: true });
    resolver.forget();
    fs.rmSync(exe);
    touch('tools/rclone.cmd');
    touch('onpath/rclone.exe');
    expect(await resolver.resolve('rclone')).toMatchObject({ runnable: false, via: 'tools' });
  });

  it('an extensionless file is no tool, and a name that already ends in an extension is tried as written', async () => {
    touch('onpath/npm');
    const shim = touch('onpath/npm.cmd');
    const { resolver } = resolverFor('win32');
    expect(await resolver.resolve('npm')).toMatchObject({ path: shim });
    expect(await resolver.resolve('npm.cmd')).toMatchObject({ path: shim, name: 'npm.cmd' });
    expect(await resolverFor('win32', ['onpath'], { PATHEXT: '.EXE' }).resolver.resolve('npm')).toBeUndefined();
  });

  it('reads PATHEXT down to the extensions of programs, and uses the default order when it names none', async () => {
    touch('onpath/script.js');
    touch('onpath/script.vbs');
    expect(await resolverFor('win32', ['onpath'], { PATHEXT: '.JS;.VBS' }).resolver.resolve('script')).toBeUndefined();
    const exe = touch('onpath/script.exe');
    expect(await resolverFor('win32', ['onpath'], { PATHEXT: '.JS;.VBS' }).resolver.resolve('script')).toMatchObject({ path: exe });
    expect(await resolverFor('win32', ['onpath'], { PATHEXT: ' .com ;.exe' }).resolver.resolve('script')).toMatchObject({ path: exe });
  });

  it('reads Path and PathExt in any case, and strips the quotes round a PATH entry', async () => {
    const exe = touch('onpath/tool.exe');
    const env = { Path: `"${path.join(root, 'onpath')}"${path.delimiter}`, PathExt: '.EXE' };
    expect(await createToolResolver({ platform: 'win32', env, toolsDir: undefined }).resolve('tool')).toMatchObject({ path: exe, via: 'path' });
  });

  it('does not look at execute permission (PATHEXT decides)', async () => {
    const file = touch('onpath/plain.exe');
    fs.chmodSync(file, 0o644);
    expect(await resolverFor('win32').resolver.resolve('plain')).toMatchObject({ path: file, runnable: true });
  });
});

describe('POSIX lookups', () => {
  it.each<Platform>(['linux', 'darwin'])('%s: no extension is probed, a name is tried as written, and a .cmd is just a file', async (platform) => {
    touch('onpath/tool.exe');
    touch('onpath/other.cmd');
    const { resolver } = resolverFor(platform);
    expect(await resolver.resolve('tool')).toBeUndefined();
    expect(await resolver.resolve('other')).toBeUndefined();
    expect(await resolver.resolve('other.cmd')).toMatchObject({ runnable: true });
  });

  it('a file that is not executable is no tool', async () => {
    touch('onpath/needs-x');
    const { resolver } = resolverFor('linux');
    expect(await resolver.resolve('needs-x')).toMatchObject({ runnable: true });
    resolver.forget();
    // Windows has no execute bit to take away.
    if (process.platform !== 'win32') {
      fs.chmodSync(path.join(root, 'onpath', 'needs-x'), 0o644);
      expect(await resolver.resolve('needs-x')).toBeUndefined();
    }
  });

  it('PATH is read under the name PATH only, and splits by the machine\'s delimiter', async () => {
    const exe = touch('onpath/tool');
    expect(await createToolResolver({ platform: 'linux', env: { Path: path.join(root, 'onpath') }, toolsDir: undefined }).resolve('tool')).toBeUndefined();
    expect(await createToolResolver({ platform: 'linux', env: { PATH: `${path.join(root, 'empty')}${path.delimiter}${path.join(root, 'onpath')}` }, toolsDir: undefined }).resolve('tool')).toMatchObject({ path: exe });
  });
});

describe('pathEntries: a PATH entry that is not an absolute path is never searched', () => {
  it.each<Platform>(['linux', 'win32'])('drops ., a bare folder name, an unexpanded variable and empty entries, keeps the absolute ones (%s)', (platform) => {
    const here = path.resolve('keep-me');
    const entries = ['.', '', 'bin', '..', `%${'SystemRoot'}%`, here].join(path.delimiter);
    expect(pathEntries({ PATH: entries }, platform)).toEqual([here]);
  });

  it('strips the quotes Windows allows around an entry before it tests it, and trims it', () => {
    const here = path.resolve('keep-me');
    expect(pathEntries({ Path: ` "${here}" ${path.delimiter}"."` }, 'win32')).toEqual([here]);
  });
});

describe('the 30 s cache', () => {
  it('remembers a miss until the time is up, then looks again', async () => {
    const { resolver, advance } = resolverFor('linux');
    expect(await resolver.resolve('late')).toBeUndefined();
    const installed = touch('onpath/late');
    advance(TOOL_CACHE_MS - 1);
    expect(await resolver.resolve('late')).toBeUndefined();
    advance(1);
    expect(await resolver.resolve('late')).toMatchObject({ path: installed });
  });

  it('remembers a hit too, and forget() drops it', async () => {
    const { resolver } = resolverFor('linux');
    const file = touch('onpath/gone');
    expect(await resolver.resolve('gone')).toMatchObject({ path: file });
    fs.rmSync(file);
    expect(await resolver.resolve('gone')).toMatchObject({ path: file });
    resolver.forget();
    expect(await resolver.resolve('gone')).toBeUndefined();
  });

  it('shares one lookup between callers that ask at once', async () => {
    const { resolver } = resolverFor('linux');
    touch('onpath/once');
    const [a, b] = await Promise.all([resolver.resolve('once'), resolver.resolve('once')]);
    expect(a).toBe(b);
  });

  it('does not serve an answer for another PATH, another tools folder or another PATHEXT', async () => {
    const env: NodeJS.ProcessEnv = { PATH: path.join(root, 'one') };
    const dirs = { tools: path.join(root, 'tools1') };
    const resolver = createToolResolver({ platform: 'linux', env, toolsDir: () => dirs.tools, now: () => 0 });
    expect(await resolver.resolve('moves')).toBeUndefined();
    const two = touch('two/moves');
    env.PATH = path.join(root, 'two');
    expect(await resolver.resolve('moves')).toMatchObject({ path: two });
    const inTools = touch('tools2/moves');
    dirs.tools = path.join(root, 'tools2');
    expect(await resolver.resolve('moves')).toMatchObject({ path: inTools });
  });
});

describe('the module-level resolver', () => {
  it('follows the config folder it is configured with, and AIM_TOOLS_DIR over it', async () => {
    vi.stubEnv('PATH', '');
    const platform: Platform = process.platform === 'win32' ? 'win32' : 'linux';
    const inConfig = touch(`config/tools/${fileOf(platform, 'restic')}`);
    configureTools({ configDir: path.join(root, 'config'), env: process.env, platform });
    expect(await resolveTool('restic')).toMatchObject({ path: inConfig, via: 'tools' });
    expect(toolsPlatform()).toBe(platform);

    const elsewhere = touch(`elsewhere/${fileOf(platform, 'restic')}`);
    configureTools({ configDir: path.join(root, 'config'), env: { ...process.env, AIM_TOOLS_DIR: path.join(root, 'elsewhere') }, platform });
    expect(await resolveTool('restic')).toMatchObject({ path: elsewhere });
  });

  it('forgetTools() drops what it remembers', async () => {
    const platform: Platform = process.platform === 'win32' ? 'win32' : 'linux';
    configureTools({ configDir: path.join(root, 'config'), env: { PATH: '' }, platform });
    expect(await resolveTool('later')).toBeUndefined();
    const file = touch(`config/tools/${fileOf(platform, 'later')}`);
    expect(await resolveTool('later')).toBeUndefined();
    forgetTools();
    expect(await resolveTool('later')).toMatchObject({ path: file });
  });

  it('is the resolver a test installs, until it is removed', async () => {
    const fake = { platform: 'win32' as const, resolve: vi.fn(() => Promise.resolve(undefined)), forget: vi.fn() };
    setToolResolver(fake);
    await resolveTool('x');
    forgetTools();
    expect(fake.resolve).toHaveBeenCalledWith('x');
    expect(fake.forget).toHaveBeenCalledTimes(1);
    expect(toolsPlatform()).toBe('win32');
    setToolResolver(null);
    expect(toolsPlatform()).not.toBe('freebsd');
  });

  describe('before anything configures it', () => {
    const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    const hostAs = (name: string): void => {
      Object.defineProperty(process, 'platform', { value: name, configurable: true });
    };

    afterEach(() => {
      Object.defineProperty(process, 'platform', realPlatform!);
    });

    it('reads the process environment: AIM_TOOLS_DIR, else tools in AIM_CONFIG_DIR', async () => {
      const platform: Platform = process.platform === 'win32' ? 'win32' : 'linux';
      vi.stubEnv('PATH', '');
      vi.stubEnv('AIM_BUNDLED_TOOLS_DIR', ''); // a checkout that ran tools:fetch has a bundled folder: this test is about the other two places
      const viaDir = touch(`dir/${fileOf(platform, 'ffmpeg')}`);
      const viaConfig = touch(`conf/tools/${fileOf(platform, 'ffprobe')}`);
      vi.stubEnv('AIM_CONFIG_DIR', path.join(root, 'conf'));
      vi.stubEnv('AIM_TOOLS_DIR', path.join(root, 'dir'));
      vi.resetModules();
      const fresh = await import('./tools.ts');
      expect(await fresh.resolveTool('ffmpeg')).toMatchObject({ path: viaDir, via: 'tools' });
      expect(await fresh.resolveTool('ffprobe')).toBeUndefined();
      vi.stubEnv('AIM_TOOLS_DIR', '');
      fresh.forgetTools();
      expect(await fresh.resolveTool('ffprobe')).toMatchObject({ path: viaConfig, via: 'tools' });
    });

    it('finds the Immich CLI that ships with AIM, and under no other name, with the tools folder empty and PATH empty', async () => {
      vi.stubEnv('PATH', '');
      vi.stubEnv('AIM_BUNDLED_TOOLS_DIR', ''); // (no fetched programs either: the Immich CLI is the one bundled package)
      vi.stubEnv('AIM_CONFIG_DIR', path.join(root, 'conf'));
      vi.stubEnv('AIM_TOOLS_DIR', '');
      vi.resetModules();
      const fresh = await import('./tools.ts');
      expect(await fresh.resolveTool('immich')).toEqual({ name: 'immich', path: fresh.bundledImmichEntry(), via: 'bundled', runnable: true, entry: true });
      expect(await fresh.resolveTool('rclone')).toBeUndefined();
    });

    it('on a system with no default config folder (macOS), AIM_TOOLS_DIR alone gives the tools folder, and none is no folder', async () => {
      vi.stubEnv('PATH', '');
      vi.stubEnv('AIM_CONFIG_DIR', undefined);
      const inTools = touch('mac/ffmpeg');
      vi.stubEnv('AIM_TOOLS_DIR', path.join(root, 'mac'));
      hostAs('darwin');
      vi.resetModules();
      const fresh = await import('./tools.ts');
      expect(await fresh.resolveTool('ffmpeg')).toMatchObject({ path: inTools, via: 'tools' });
      vi.stubEnv('AIM_TOOLS_DIR', '');
      fresh.forgetTools();
      expect(await fresh.resolveTool('ffmpeg')).toBeUndefined();
      expect(fresh.toolsPlatform()).toBe('darwin');
    });
  });
});

describe('shims', () => {
  it('names the tool, where it was found and what to do', () => {
    expect(shimRefusal({ name: 'immich', path: 'C:\\npm\\immich.cmd' })).toBe(
      'immich was found at C:\\npm\\immich.cmd, but it is a .cmd shim AIM cannot run. Install the program itself or put its .exe in the tools folder.',
    );
  });

  it('isShimName: .cmd and .bat in any case', () => {
    expect(['a.cmd', 'A.BAT', 'dir\\x.Cmd'].map(isShimName)).toEqual([true, true, true]);
    expect(['a.exe', 'cmd', 'a.cmd.exe', 'a.bat.txt'].map(isShimName)).toEqual([false, false, false, false]);
  });

  it('isShimName: Windows drops trailing dots and spaces when it opens a file, so x.cmd. and x.bat  are shims too', () => {
    expect(['x.cmd.', 'x.bat ', 'x.cmd. .', 'C:\\npm\\immich.CMD..'].map(isShimName)).toEqual([true, true, true, true]);
    expect(['x.exe.', 'x.exe ', 'x. cmd', 'x.cmdx'].map(isShimName)).toEqual([false, false, false, false]);
  });
});

describe('locateCommand', () => {
  const fakeFor = (platform: Platform, answer: Awaited<ReturnType<typeof resolveTool>>) =>
    setToolResolver({ platform, resolve: () => Promise.resolve(answer), forget: () => undefined });

  it('takes a path as written, on either platform', async () => {
    fakeFor('linux', undefined);
    expect(await locateCommand('/usr/bin/tool')).toEqual({ file: '/usr/bin/tool' });
    expect(await locateCommand('/opt/x.cmd')).toEqual({ file: '/opt/x.cmd' });
    fakeFor('win32', undefined);
    expect(await locateCommand('C:\\Tools\\tool.exe')).toEqual({ file: 'C:\\Tools\\tool.exe' });
  });

  it('refuses a path to a .cmd or .bat on Windows', async () => {
    fakeFor('win32', undefined);
    expect(await locateCommand('C:\\npm\\immich.cmd')).toEqual({ refused: shimRefusal({ name: path.basename('C:\\npm\\immich.cmd'), path: 'C:\\npm\\immich.cmd' }) });
    expect(await locateCommand('D:/x/old.BAT')).toHaveProperty('refused');
  });

  it('resolves a name: the resolved file, the shim refusal, or missing', async () => {
    fakeFor('linux', { name: 'ffmpeg', path: '/usr/bin/ffmpeg', via: 'path', runnable: true });
    expect(await locateCommand('ffmpeg')).toEqual({ file: '/usr/bin/ffmpeg' });
    const shim = { name: 'immich', path: 'C:\\npm\\immich.cmd', via: 'path' as const, runnable: false as const, reason: 'cmd-shim' as const };
    fakeFor('win32', shim);
    expect(await locateCommand('immich')).toEqual({ refused: shimRefusal(shim) });
    fakeFor('win32', undefined);
    expect(await locateCommand('nothing')).toEqual({ missing: true });
  });
});

describe('nodeEntryOf', () => {
  /** An npm prefix with the shim and, below it, the Immich package with the given package.json text. */
  function npmPrefix(packageJson: string | undefined, entry: string | undefined = 'bin/immich'): string {
    const shim = touch('npm/immich.cmd');
    if (packageJson !== undefined) {
      fs.mkdirSync(path.join(root, 'npm/node_modules/@immich/cli'), { recursive: true });
      fs.writeFileSync(path.join(root, 'npm/node_modules/@immich/cli/package.json'), packageJson);
    }
    if (entry !== undefined) touch(`npm/node_modules/@immich/cli/${entry}`);
    return shim;
  }

  it('is the package\'s own bin entry, as npm lays it out beside the shim', () => {
    const shim = npmPrefix('{"name":"@immich/cli","bin":{"immich":"./bin/immich"}}');
    expect(nodeEntryOf(shim)).toBe(path.join(root, 'npm/node_modules/@immich/cli/bin/immich'));
  });

  it('accepts a bin written as a string, and a bin object without an immich key (its first entry)', () => {
    const shim = npmPrefix('{"bin":"bin/immich"}');
    expect(nodeEntryOf(shim)).toBe(path.join(root, 'npm/node_modules/@immich/cli/bin/immich'));
    fs.writeFileSync(path.join(root, 'npm/node_modules/@immich/cli/package.json'), '{"bin":{"cli":"bin/immich"}}');
    expect(nodeEntryOf(shim)).toBe(path.join(root, 'npm/node_modules/@immich/cli/bin/immich'));
  });

  it('is undefined with no package, unreadable JSON, no usable bin, a missing entry or an entry outside the package', () => {
    expect(nodeEntryOf(npmPrefix(undefined, undefined))).toBeUndefined();
    const shim = npmPrefix('not json', undefined);
    expect(nodeEntryOf(shim)).toBeUndefined();
    for (const text of ['{}', '{"bin":5}', '{"bin":{"immich":""}}', '{"bin":{"immich":3}}', '{"bin":{"immich":"bin/missing"}}', '{"bin":{"immich":"."}}', '{"bin":"../../../immich.cmd"}']) {
      fs.writeFileSync(path.join(root, 'npm/node_modules/@immich/cli/package.json'), text);
      expect(nodeEntryOf(shim), text).toBeUndefined();
    }
  });

  it('is undefined for an entry that is a folder', () => {
    const shim = npmPrefix('{"bin":{"immich":"bin"}}', 'bin/immich');
    expect(nodeEntryOf(shim)).toBeUndefined();
  });
});

/** A tree like a deployed worker: `<root>/<where>/node_modules/@immich/cli` with the given package.json text and, when named, its entry file. */
function cliPackage(where: string, packageJson = '{"name":"@immich/cli","version":"3.3.5","bin":{"immich":"./bin/immich"}}', entry: string | null = 'bin/immich'): string {
  const dir = path.join(root, where, 'node_modules', '@immich', 'cli');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), packageJson);
  if (entry !== null) touch(path.join(where, 'node_modules', '@immich', 'cli', entry));
  return dir;
}

describe('bundledImmichEntry: the Immich CLI that ships with AIM, found from the module location', () => {
  it('is the package\'s own bin entry, in the dev tree (<worker>/src) and in the built folder (<worker>/dist)', () => {
    const dir = cliPackage('worker');
    const entry = path.join(dir, 'bin', 'immich');
    expect(bundledImmichEntry(path.join(root, 'worker', 'src'))).toBe(entry);
    expect(bundledImmichEntry(path.join(root, 'worker', 'dist'))).toBe(entry);
    expect(bundledImmichEntry(path.join(root, 'worker'))).toBe(entry);
  });

  it('walks up from the folder it is given, and the nearest package wins', () => {
    const outer = cliPackage('app');
    const inner = cliPackage('app/worker');
    expect(bundledImmichEntry(path.join(root, 'app', 'worker', 'dist'))).toBe(path.join(inner, 'bin', 'immich'));
    expect(bundledImmichEntry(path.join(root, 'app', 'elsewhere', 'deep'))).toBe(path.join(outer, 'bin', 'immich'));
  });

  it('never looks at the working folder: a package there that the module location does not reach is not found', () => {
    const decoy = cliPackage('decoy');
    fs.mkdirSync(path.join(root, 'bare', 'dist'), { recursive: true });
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(path.dirname(path.dirname(path.dirname(decoy))));
    try {
      expect(bundledImmichEntry(path.join(root, 'bare', 'dist'))).toBeUndefined();
      cliPackage('bare');
      expect(bundledImmichEntry(path.join(root, 'bare', 'dist'))).toBe(path.join(root, 'bare', 'node_modules', '@immich', 'cli', 'bin', 'immich'));
    } finally {
      cwd.mockRestore();
    }
  });

  it('is undefined with no package above the folder, and for a package that has no usable entry (a broken install)', () => {
    fs.mkdirSync(path.join(root, 'none', 'dist'), { recursive: true });
    expect(bundledImmichEntry(path.join(root, 'none', 'dist'))).toBeUndefined();
    cliPackage('broken', '{"name":"@immich/cli","bin":{"immich":"./bin/immich"}}', null);
    expect(bundledImmichEntry(path.join(root, 'broken', 'dist'))).toBeUndefined();
    cliPackage('nobin', '{"name":"@immich/cli"}');
    expect(bundledImmichEntry(path.join(root, 'nobin', 'dist'))).toBeUndefined();
  });

  it('with no folder given it starts at this module and finds the pinned release the worker depends on (the dev tree)', () => {
    const entry = bundledImmichEntry();
    const workerRoot = path.resolve(import.meta.dirname, '..');
    expect(entry).toBe(path.join(workerRoot, 'node_modules', '@immich', 'cli', 'bin', 'immich'));
    const pin = (JSON.parse(fs.readFileSync(path.join(workerRoot, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }).dependencies['@immich/cli'];
    expect(pin).toMatch(/^\d+\.\d+\.\d+$/); // exact: no caret, no tilde, no range
    const installed = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(entry ?? '')), 'package.json'), 'utf8')) as { name: string; version: string };
    expect(installed).toMatchObject({ name: '@immich/cli', version: pin });
  });
});

describe.each<Platform>(['linux', 'win32'])('the bundled copy in the lookup order on %s: the tools folder, the bundled copy, PATH', (platform) => {
  const file = (name: string): string => fileOf(platform, name);
  /** A resolver whose bundled lookup knows the Immich CLI only, as the worker's own does. */
  const withBundled = (entry: string | undefined, pathDirs: string[] = ['onpath']) => {
    const env: NodeJS.ProcessEnv = { PATH: pathDirs.map((d) => path.join(root, d)).join(path.delimiter) };
    const asked: string[] = [];
    const resolver = createToolResolver({
      platform,
      env,
      toolsDir: path.join(root, 'tools'),
      now: () => 0,
      bundled: (name) => {
        asked.push(name);
        return name === 'immich' ? entry : undefined;
      },
    });
    return { resolver, asked };
  };

  it('finds the bundled copy when nothing else has one, as a runnable tool whose path is its JavaScript entry', async () => {
    const entry = touch('bundle/bin/immich');
    expect(await withBundled(entry).resolver.resolve('immich')).toEqual({ name: 'immich', path: entry, via: 'bundled', runnable: true, entry: true });
  });

  it('prefers the bundled copy to one on PATH (an older global install does not win)', async () => {
    const entry = touch('bundle/bin/immich');
    touch(`onpath/${file('immich')}`);
    expect(await withBundled(entry).resolver.resolve('immich')).toMatchObject({ path: entry, via: 'bundled' });
  });

  it('prefers a copy the user put in the tools folder to the bundled one: itself, in a subfolder and in a subfolder\'s bin', async () => {
    const entry = touch('bundle/bin/immich');
    const { resolver } = withBundled(entry);
    const inBin = touch(`tools/own/bin/${file('immich')}`);
    expect(await resolver.resolve('immich')).toMatchObject({ path: inBin, via: 'tools' });
    resolver.forget();
    const inSub = touch(`tools/own/${file('immich')}`);
    expect(await resolver.resolve('immich')).toMatchObject({ path: inSub, via: 'tools' });
    resolver.forget();
    const inTools = touch(`tools/${file('immich')}`);
    expect(await resolver.resolve('immich')).toMatchObject({ path: inTools, via: 'tools' });
  });

  it('falls back to PATH when there is no bundled copy (a broken install keeps the old lookup)', async () => {
    const onPath = touch(`onpath/${file('immich')}`);
    expect(await withBundled(undefined).resolver.resolve('immich')).toMatchObject({ path: onPath, via: 'path' });
  });

  it('is missing when the tools folder, the bundled copy and PATH all lack it', async () => {
    expect(await withBundled(undefined).resolver.resolve('immich')).toBeUndefined();
  });

  it('answers every other tool as before: the bundled lookup is asked, and says nothing', async () => {
    const entry = touch('bundle/bin/immich');
    const onPath = touch(`onpath/${file('ffmpeg')}`);
    const { resolver, asked } = withBundled(entry);
    expect(await resolver.resolve('ffmpeg')).toEqual({ name: 'ffmpeg', path: onPath, via: 'path', runnable: true });
    expect(await resolver.resolve('rclone')).toBeUndefined();
    expect(asked).toEqual(['ffmpeg', 'rclone']);
  });

  it('is not asked when a copy in the tools folder answers first', async () => {
    const entry = touch('bundle/bin/immich');
    touch(`tools/${file('immich')}`);
    const { resolver, asked } = withBundled(entry);
    await resolver.resolve('immich');
    expect(asked).toEqual([]);
  });
});

describe('the bundled copy in the worker\'s own resolver', () => {
  it('is what configureTools finds on an empty PATH, on both platforms, under the name immich only', async () => {
    const entry = bundledImmichEntry();
    expect(entry).toBeDefined();
    for (const platform of ['linux', 'win32'] as const) {
      configureTools({ configDir: path.join(root, 'config'), env: { PATH: '' }, platform });
      expect(await resolveTool('immich'), platform).toEqual({ name: 'immich', path: entry, via: 'bundled', runnable: true, entry: true });
      expect(await resolveTool('a-tool-nothing-ships'), platform).toBeUndefined();
    }
  });

  it('a copy in the configured tools folder still wins', async () => {
    const platform: Platform = process.platform === 'win32' ? 'win32' : 'linux';
    const own = touch(`config/tools/${fileOf(platform, 'immich')}`);
    configureTools({ configDir: path.join(root, 'config'), env: { PATH: '' }, platform });
    expect(await resolveTool('immich')).toMatchObject({ path: own, via: 'tools' });
  });

  it('locateCommand refuses to start the bundled copy as a command: it is a Node program, started through its entry by cliCommandFor', async () => {
    const entry = touch('bundle/bin/immich');
    setToolResolver({ platform: 'linux', resolve: () => Promise.resolve({ name: 'immich', path: entry, via: 'bundled', runnable: true, entry: true }), forget: () => undefined });
    expect(await locateCommand('immich')).toEqual({ refused: bundledRefusal('immich', entry) });
  });
});

describe.each<Platform>(['linux', 'win32'])('the programs that ship with AIM (the bundled folder) in the lookup order on %s', (platform) => {
  const file = (name: string): string => fileOf(platform, name);
  /** A resolver over the temp tree whose bundled folder is the given one (or none), with an optional Immich package entry. */
  const withBundledDir = (bundled: string | undefined, immich?: string, pathDirs: string[] = ['onpath']) => {
    const env: NodeJS.ProcessEnv = { PATH: pathDirs.map((d) => path.join(root, d)).join(path.delimiter) };
    return createToolResolver({ platform, env, toolsDir: path.join(root, 'tools'), now: () => 0, bundledDir: () => bundled, bundled: (name) => (name === 'immich' ? immich : undefined) });
  };
  const BUNDLED = (): string => path.join(root, 'vendor', 'tools', `${platform}-x64`);

  it("finds a program in the bundled folder (itself, a subfolder, a subfolder's bin) as a program with no entry flag, via bundled", async () => {
    const inBin = touch(`vendor/tools/${platform}-x64/ffmpeg/bin/${file('ffmpeg')}`);
    const inSub = touch(`vendor/tools/${platform}-x64/rclone/${file('rclone')}`);
    const own = touch(`vendor/tools/${platform}-x64/${file('restic')}`);
    const resolver = withBundledDir(BUNDLED());
    expect(await resolver.resolve('ffmpeg')).toEqual({ name: 'ffmpeg', path: inBin, via: 'bundled', runnable: true });
    expect(await resolver.resolve('rclone')).toEqual({ name: 'rclone', path: inSub, via: 'bundled', runnable: true });
    expect(await resolver.resolve('restic')).toEqual({ name: 'restic', path: own, via: 'bundled', runnable: true });
  });

  it('puts the tools folder first, then the bundled folder, then PATH, for the same name', async () => {
    const bundled = touch(`vendor/tools/${platform}-x64/ffmpeg/bin/${file('ffmpeg')}`);
    const onPath = touch(`onpath/${file('ffmpeg')}`);
    const resolver = withBundledDir(BUNDLED());
    expect(await resolver.resolve('ffmpeg')).toMatchObject({ path: bundled, via: 'bundled' });
    const own = touch(`tools/mine/${file('ffmpeg')}`);
    resolver.forget();
    expect(await resolver.resolve('ffmpeg')).toMatchObject({ path: own, via: 'tools' });
    fs.rmSync(path.join(root, 'tools'), { recursive: true });
    fs.rmSync(path.join(root, 'vendor'), { recursive: true });
    resolver.forget();
    expect(await resolver.resolve('ffmpeg')).toMatchObject({ path: onPath, via: 'path' });
  });

  it('keeps the Immich CLI package first among the bundled places, and a program of the folder never carries its entry flag', async () => {
    const entry = touch('bundle/bin/immich');
    touch(`vendor/tools/${platform}-x64/immich/${file('immich')}`);
    expect(await withBundledDir(BUNDLED(), entry).resolve('immich')).toEqual({ name: 'immich', path: entry, via: 'bundled', runnable: true, entry: true });
    touch(`vendor/tools/${platform}-x64/ffmpeg/${file('ffmpeg')}`);
    expect(await withBundledDir(BUNDLED(), entry).resolve('ffmpeg')).not.toHaveProperty('entry');
  });

  it('is exactly the old lookup when there is no bundled folder (the Linux image, a machine that never fetched)', async () => {
    const onPath = touch(`onpath/${file('ffmpeg')}`);
    const without = createToolResolver({ platform, env: { PATH: path.join(root, 'onpath') }, toolsDir: path.join(root, 'tools'), now: () => 0 });
    for (const resolver of [without, withBundledDir(undefined)]) {
      expect(await resolver.resolve('ffmpeg')).toEqual({ name: 'ffmpeg', path: onPath, via: 'path', runnable: true });
      expect(await resolver.resolve('rclone')).toBeUndefined();
    }
  });

  it('does not see a half-fetched tool: a temporary folder keeps its files one folder down', async () => {
    touch(`vendor/tools/${platform}-x64/.tmp-ffmpeg-1a2b/.aim-fetch-temp`);
    touch(`vendor/tools/${platform}-x64/.tmp-ffmpeg-1a2b/stage/bin/${file('ffmpeg')}`);
    touch(`vendor/tools/${platform}-x64/.tmp-ffmpeg-1a2b/ffmpeg.zip`);
    expect(await withBundledDir(BUNDLED()).resolve('ffmpeg')).toBeUndefined();
  });

  it('refuses a .cmd shim in the bundled folder like one in the tools folder, on Windows only', async () => {
    touch(`vendor/tools/${platform}-x64/ffmpeg/ffmpeg.cmd`);
    const found = await withBundledDir(BUNDLED()).resolve('ffmpeg');
    if (platform === 'win32') expect(found).toMatchObject({ via: 'bundled', runnable: false, reason: 'cmd-shim' });
    else expect(found).toBeUndefined();
  });

  it('locateCommand starts a bundled program by its path (only the Immich package is refused as a command)', async () => {
    const program = touch(`vendor/tools/${platform}-x64/ffmpeg/${file('ffmpeg')}`);
    setToolResolver(withBundledDir(BUNDLED()));
    expect(await locateCommand('ffmpeg')).toEqual({ file: program });
  });
});

// A Linux worker with a bundled tools folder carries no gphoto2 and uses the distribution's package, so the worker finds it on PATH, in /usr/bin, and starts it by that absolute path.
describe('gphoto2 on a Linux worker: the distribution\'s own, found on PATH after the bundled folder, which has none', () => {
  const linuxResolver = (pathDirs: string[]) =>
    createToolResolver({
      platform: 'linux',
      env: { PATH: pathDirs.map((d) => path.join(root, d)).join(path.delimiter) },
      toolsDir: path.join(root, 'tools'),
      now: () => 0,
      bundledDir: () => path.join(root, 'vendor', 'tools', 'linux-x64'),
    });

  it('with no gphoto2 in the bundled folder, resolves the PATH copy by its absolute path, via path, and locateCommand starts it by that path', async () => {
    const installed = touch('usr/bin/gphoto2');
    const resolver = linuxResolver(['usr/bin']);
    expect(await resolver.resolve('gphoto2')).toEqual({ name: 'gphoto2', path: installed, via: 'path', runnable: true });
    setToolResolver(resolver);
    expect(await locateCommand('gphoto2')).toEqual({ file: installed });
  });

  it('finds nothing when gphoto2 is not installed (none on PATH either): the lookup says missing', async () => {
    touch('usr/bin/ffmpeg');
    const resolver = linuxResolver(['usr/bin']);
    expect(await resolver.resolve('gphoto2')).toBeUndefined();
    setToolResolver(resolver);
    expect(await locateCommand('gphoto2')).toEqual({ missing: true });
  });
});

describe('bundledToolsDir: the programs that ship with the worker are at a KNOWN place relative to its own module, never searched for up the tree', () => {
  const folder = (relative: string): string => {
    const dir = path.join(root, relative);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };

  it('is repo/vendor/tools/<platform>-<arch> from apps/worker/src or apps/worker/dist in a checkout, and app/tools/<platform>-<arch> from app/worker/dist in a build folder', () => {
    const checkout = folder('repo/vendor/tools/win32-x64');
    expect(bundledToolsDir(path.join(root, 'repo', 'apps', 'worker', 'src'), 'win32', 'x64')).toBe(checkout);
    expect(bundledToolsDir(path.join(root, 'repo', 'apps', 'worker', 'dist'), 'win32', 'x64')).toBe(checkout);
    const app = folder('app/tools/win32-x64');
    expect(bundledToolsDir(path.join(root, 'app', 'worker', 'dist'), 'win32', 'x64')).toBe(app);
  });

  it('never picks up a stray tools/win32-x64 or vendor/tools/win32-x64 higher up the disk, wherever the worker is', () => {
    folder('tools/win32-x64');
    folder('vendor/tools/win32-x64');
    folder('a/tools/win32-x64');
    folder('a/b/vendor/tools/win32-x64');
    expect(bundledToolsDir(path.join(root, 'a', 'b', 'c', 'repo', 'apps', 'worker', 'src'), 'win32', 'x64')).toBeUndefined();
    expect(bundledToolsDir(path.join(root, 'a', 'b', 'c', 'app', 'worker', 'dist'), 'win32', 'x64')).toBeUndefined();
    expect(bundledToolsDir(path.join(root, 'a', 'b', 'c', 'd', 'e', 'worker', 'dist'), 'win32', 'x64')).toBeUndefined();
  });

  it('has a place for a platform only when the manifest has its key (win32-x64, linux-x64 and linux-arm64): macOS and the other architectures have none, whatever folder is there', () => {
    folder('repo/vendor/tools/win32-arm64');
    folder('repo/vendor/tools/darwin-arm64');
    folder('repo/vendor/tools/linux-riscv64');
    folder('app/tools/darwin-x64');
    const src = path.join(root, 'repo', 'apps', 'worker', 'src');
    for (const [platform, arch] of [['win32', 'arm64'], ['darwin', 'arm64'], ['darwin', 'x64'], ['linux', 'riscv64']] as const) {
      expect(bundledToolsDir(src, platform, arch), `${platform}-${arch}`).toBeUndefined();
      expect(bundledDirOf({}, platform, src, arch), `${platform}-${arch}`).toBeUndefined();
    }
    expect([...BUNDLED_PLATFORM_KEYS]).toEqual(['win32-x64', 'linux-x64', 'linux-arm64']);
  });

  it('has a place on Linux for both architectures of the desktop app, in a checkout and in a build folder, and none until the folder exists', () => {
    const src = path.join(root, 'repo', 'apps', 'worker', 'src');
    expect(bundledToolsDir(src, 'linux', 'x64')).toBeUndefined();
    const x64 = folder('repo/vendor/tools/linux-x64');
    const arm64 = folder('repo/vendor/tools/linux-arm64');
    expect(bundledToolsDir(src, 'linux', 'x64')).toBe(x64);
    expect(bundledDirOf({}, 'linux', src, 'arm64')).toBe(arm64);
    const app = folder('app/tools/linux-x64');
    expect(bundledToolsDir(path.join(root, 'app', 'worker', 'dist'), 'linux', 'x64')).toBe(app);
    expect(bundledToolsDir(path.join(root, 'app', 'worker', 'dist'), 'linux', 'arm64')).toBeUndefined();
  });

  it('never reads the working folder', () => {
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(path.join(root, 'decoy'));
    folder('decoy/vendor/tools/win32-x64');
    expect(bundledToolsDir(path.join(root, 'elsewhere', 'apps', 'worker', 'src'), 'win32', 'x64')).toBeUndefined();
    cwd.mockRestore();
  });
});

describe('notUnpackedTools: what the last tools:fetch recorded about an installer that did not unpack', () => {
  const stateFile = (folder: string): string => path.join(folder, '.fetch-state.json');

  it('names the tools whose status is not-unpacked, read from the bundled folder, on win32', () => {
    const bundled = path.join(root, 'bundled');
    fs.mkdirSync(bundled, { recursive: true });
    fs.writeFileSync(stateFile(bundled), JSON.stringify({ schema: 1, tools: { hugin: { status: 'not-unpacked', reason: 'x' }, other: { status: 'fine' } } }));
    expect([...notUnpackedTools({ AIM_BUNDLED_TOOLS_DIR: bundled }, 'win32')]).toEqual(['hugin']);
  });

  it('is empty with no file, a damaged file, no bundled folder, or a platform with no bundled place', () => {
    const bundled = path.join(root, 'bundled');
    fs.mkdirSync(bundled, { recursive: true });
    expect(notUnpackedTools({ AIM_BUNDLED_TOOLS_DIR: bundled }, 'win32').size).toBe(0);
    fs.writeFileSync(stateFile(bundled), '{ not json');
    expect(notUnpackedTools({ AIM_BUNDLED_TOOLS_DIR: bundled }, 'win32').size).toBe(0);
    fs.writeFileSync(stateFile(bundled), JSON.stringify({ tools: 'nope' }));
    expect(notUnpackedTools({ AIM_BUNDLED_TOOLS_DIR: bundled }, 'win32').size).toBe(0);
    expect(notUnpackedTools({ AIM_BUNDLED_TOOLS_DIR: '' }, 'win32').size).toBe(0);
    fs.writeFileSync(stateFile(bundled), JSON.stringify({ tools: { hugin: { status: 'not-unpacked' } } }));
    expect(notUnpackedTools({}, 'linux', path.join(root, 'nowhere'), 'x64').size).toBe(0);
  });
});

describe('AIM_BUNDLED_TOOLS_DIR: the bundled folder named by the environment (the one seam for tests and for a packaged app that knows its own folder)', () => {
  it('is the folder named, "none" when it is set to nothing, and the one found from the module location when it is not set', () => {
    const named = path.join(root, 'named');
    fs.mkdirSync(named);
    expect(bundledDirOf({ AIM_BUNDLED_TOOLS_DIR: named }, 'win32')).toBe(named);
    expect(bundledDirOf({ AIM_BUNDLED_TOOLS_DIR: '' }, 'win32')).toBeUndefined();
    expect(bundledDirOf({}, 'win32', path.join(root, 'nowhere', 'dist'))).toBeUndefined();
    fs.mkdirSync(path.join(root, 'repo', 'vendor', 'tools', 'win32-x64'), { recursive: true });
    expect(bundledDirOf({}, 'win32', path.join(root, 'repo', 'apps', 'worker', 'src'), 'x64')).toBe(path.join(root, 'repo', 'vendor', 'tools', 'win32-x64'));
    expect(bundledDirOf({ AIM_BUNDLED_TOOLS_DIR: '' }, 'win32', path.join(root, 'repo', 'apps', 'worker', 'src'), 'x64')).toBeUndefined();
  });

  it("is what the worker's own resolver uses: a program in the named folder is found, via bundled, and with it set to nothing a program of the checkout's vendor folder is not", async () => {
    const platform: Platform = process.platform === 'win32' ? 'win32' : 'linux';
    const program = touch(`bundled/ffmpeg/${fileOf(platform, 'ffmpeg')}`);
    configureTools({ configDir: path.join(root, 'config'), env: { PATH: '', AIM_BUNDLED_TOOLS_DIR: path.join(root, 'bundled') }, platform });
    expect(await resolveTool('ffmpeg')).toEqual({ name: 'ffmpeg', path: program, via: 'bundled', runnable: true });
    configureTools({ configDir: path.join(root, 'config'), env: { PATH: '', AIM_BUNDLED_TOOLS_DIR: '' }, platform });
    expect(await resolveTool('ffmpeg')).toBeUndefined();
  });
});

describe('a fetched Linux tool: where its programs are and the environment its marker names', () => {
  const BUNDLED = (): string => path.join(root, 'vendor', 'tools', 'linux-x64');
  const RUN = { libraryPath: ['usr/lib/x86_64-linux-gnu', 'lib/x86_64-linux-gnu', 'usr/lib/hugin'], path: ['usr/bin'] };
  /** Writes `<bundled>/<tool>/.aim-tool.json`; a string is written as it is (garbled text), an object as JSON. */
  const marker = (tool: string, body: object | string): void => {
    const file = path.join(BUNDLED(), tool, TOOL_MARKER);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
  };
  const single = { schema: 1, tool: 'ffmpeg', version: '1', kind: 'tar.xz', files: [] };
  const setOf = (run: unknown) => ({ schema: 1, tool: 'hugin', version: '1', kind: 'deb-set', files: [], run });
  /** An empty PATH: every program found is found in the bundled folder. */
  const resolver = (platform: Platform = 'linux') => createToolResolver({ platform, env: { PATH: '' }, toolsDir: undefined, now: () => 0, bundledDir: () => BUNDLED() });
  const nona = (): string => touch('vendor/tools/linux-x64/hugin/usr/bin/nona');
  const inside = (...parts: string[]): string => path.join(BUNDLED(), 'hugin', ...parts);

  it('finds each kind of bundled tool where the fetch put it, with an empty PATH: at the folder, in bin, and in a set\'s run.path', async () => {
    const ffmpeg = touch('vendor/tools/linux-x64/ffmpeg/bin/ffmpeg');
    const rclone = touch('vendor/tools/linux-x64/rclone/rclone');
    const dnglab = touch('vendor/tools/linux-x64/dnglab/dnglab');
    const program = nona();
    marker('ffmpeg', single);
    marker('rclone', { ...single, tool: 'rclone', kind: 'zip' });
    marker('dnglab', { ...single, tool: 'dnglab', kind: 'deb' });
    marker('hugin', setOf(RUN));
    const found = resolver();
    expect(await found.resolve('ffmpeg')).toEqual({ name: 'ffmpeg', path: ffmpeg, via: 'bundled', runnable: true });
    expect(await found.resolve('rclone')).toEqual({ name: 'rclone', path: rclone, via: 'bundled', runnable: true });
    expect(await found.resolve('dnglab')).toEqual({ name: 'dnglab', path: dnglab, via: 'bundled', runnable: true });
    expect(await found.resolve('nona')).toEqual({
      name: 'nona',
      path: program,
      via: 'bundled',
      runnable: true,
      run: { libraryPath: RUN.libraryPath.map((entry) => inside(...entry.split('/'))), path: [inside('usr', 'bin')] },
    });
  });

  it('gives a single archive no run settings, and a set\'s other programs the same ones', async () => {
    touch('vendor/tools/linux-x64/ffmpeg/bin/ffmpeg');
    touch('vendor/tools/linux-x64/hugin/usr/bin/enfuse');
    nona();
    marker('ffmpeg', single);
    marker('hugin', setOf(RUN));
    const found = resolver();
    expect(await found.resolve('ffmpeg')).not.toHaveProperty('run');
    const [a, b] = [await found.resolve('enfuse'), await found.resolve('nona')];
    expect(a).toHaveProperty('run');
    expect((a as { run?: unknown }).run).toEqual((b as { run?: unknown }).run);
  });

  it.each<[string, string | object | undefined]>([
    ['no marker', undefined],
    ['text that is not JSON', '{"schema": 1, "run": '],
    ['a marker that is not an object', '[1]'],
    ['a schema this worker does not know', { ...setOf(RUN), schema: 2 }],
    ['a run that is not an object', setOf('usr/bin')],
    ['a library path that is not a list', setOf({ libraryPath: 'usr/lib', path: ['usr/bin'] })],
    ['a path that is not a list', setOf({ libraryPath: ['usr/lib'], path: 'usr/bin' })],
    ['a null library path (only a missing list is absent)', setOf({ libraryPath: null, path: ['usr/bin'] })],
    ['a null path', setOf({ libraryPath: ['usr/lib'], path: null })],
    ['an entry that is not text', setOf({ libraryPath: [4], path: ['usr/bin'] })],
    ['an empty entry', setOf({ libraryPath: [''], path: ['usr/bin'] })],
    ['an entry that goes up', setOf({ libraryPath: ['../other/lib'], path: ['usr/bin'] })],
    ['an entry that goes up in the middle', setOf({ libraryPath: ['usr/../../lib'], path: ['usr/bin'] })],
    ['an absolute entry', setOf({ libraryPath: ['/usr/lib'], path: ['usr/bin'] })],
    ['a Windows drive entry', setOf({ libraryPath: ['C:/lib'], path: ['usr/bin'] })],
    ['an entry with a backslash', setOf({ libraryPath: ['usr\\lib'], path: ['usr/bin'] })],
    ['an entry that would split the list', setOf({ libraryPath: [`usr${path.delimiter}lib`], path: ['usr/bin'] })],
    ['a path entry that goes up', setOf({ libraryPath: ['usr/lib'], path: ['../bin'] })],
    ['a run with nothing in it', setOf({ libraryPath: [], path: [] })],
    ['an entry with a newline', setOf({ libraryPath: ['usr/lib\nusr/evil'], path: ['usr/bin'] })],
    ['an entry with a tab', setOf({ libraryPath: ['usr/\tlib'], path: ['usr/bin'] })],
    ['an entry with a delete character', setOf({ libraryPath: ['usr/\u007flib'], path: ['usr/bin'] })],
    ['an entry of 513 characters', setOf({ libraryPath: [`usr/${'a'.repeat(509)}`], path: ['usr/bin'] })],
    ['33 entries in the two lists together', setOf({ libraryPath: Array.from({ length: 17 }, (_, i) => `usr/lib${i}`), path: [...Array.from({ length: 15 }, (_, i) => `usr/bin${i}`), 'usr/bin'] })],
    ['200000 entries', setOf({ libraryPath: Array.from({ length: 200_000 }, () => 'usr/lib'), path: ['usr/bin'] })],
  ])('gives a set with %s no run settings and finds none of its programs (as for a broken tool: it is reported missing)', async (_label, body) => {
    nona();
    if (body !== undefined) marker('hugin', body);
    const found = await resolver().resolve('nona');
    expect(found).toBeUndefined();
  });

  it('keeps what is at the limits: an entry of 512 characters and 32 entries together', async () => {
    nona();
    // Several folders, so that no one name is longer than a file system allows (255): the entry is 512 characters in all.
    const longest = `usr/${Array.from({ length: 4 }, () => 'a'.repeat(100)).join('/')}/${'a'.repeat(104)}`;
    expect(longest).toHaveLength(512);
    marker('hugin', setOf({ libraryPath: [longest], path: ['usr/bin'] }));
    expect(await resolver().resolve('nona')).toHaveProperty('run');
    marker('hugin', setOf({ libraryPath: Array.from({ length: 16 }, (_, i) => `usr/lib${i}`), path: ['usr/bin', ...Array.from({ length: 15 }, (_, i) => `usr/bin${i}`)] }));
    expect(await resolver().resolve('nona')).toHaveProperty('run');
  });

  describe("a marker's env: names to values, with the tool's own folder as the one placeholder", () => {
    const ENV = { CAMLIBS: '${dir}/usr/lib/camlibs', IOLIBS: '${dir}/usr/lib/iolibs' };
    /** A single-archive program with a marker that has only `env` (no list). */
    const camera = (env: unknown): string => {
      const program = touch('vendor/tools/linux-x64/gphoto2/gphoto2');
      marker('gphoto2', { schema: 1, tool: 'gphoto2', version: '1', kind: 'tar.xz', files: [], run: { env } });
      return program;
    };
    const gphoto2Dir = (): string => path.join(BUNDLED(), 'gphoto2');

    it('is valid alone, and ${dir} in a value is the tool\'s folder as found', async () => {
      const program = camera(ENV);
      expect(await resolver().resolve('gphoto2')).toEqual({
        name: 'gphoto2',
        path: program,
        via: 'bundled',
        runnable: true,
        run: { libraryPath: [], path: [], env: { CAMLIBS: `${gphoto2Dir()}/usr/lib/camlibs`, IOLIBS: `${gphoto2Dir()}/usr/lib/iolibs` } },
      });
    });

    it('replaces every ${dir} of a value, and keeps a value that has none as it is', async () => {
      camera({ TWICE: '${dir}:${dir}/x', PLAIN: 'one-value', EMPTY: '' });
      expect(await resolver().resolve('gphoto2')).toMatchObject({ run: { env: { TWICE: `${gphoto2Dir()}:${gphoto2Dir()}/x`, PLAIN: 'one-value', EMPTY: '' } } });
    });

    it('comes with the lists of a set, and a marker without env gives none', async () => {
      nona();
      marker('hugin', setOf({ ...RUN, env: { HUGIN_DATA: '${dir}/usr/share/hugin' } }));
      expect(await resolver().resolve('nona')).toMatchObject({ run: { path: [inside('usr', 'bin')], env: { HUGIN_DATA: `${inside()}/usr/share/hugin` } } });
      marker('hugin', setOf(RUN));
      expect(await resolver().resolve('nona')).not.toHaveProperty('run.env');
    });

    it.each<[string, unknown]>([
      ['a placeholder other than ${dir}', { CAMLIBS: '${HOME}/camlibs' }],
      ['a placeholder with ${dir} inside its name', { CAMLIBS: '${dir2}/camlibs' }],
      ['an unfinished placeholder', { CAMLIBS: '${dir' }],
      ['a placeholder written in capitals', { CAMLIBS: '${DIR}/camlibs' }],
      ['a name in lower case', { camlibs: '${dir}/x' }],
      ['a name that starts with a digit', { '1LIBS': 'x' }],
      ['a name with a dash', { 'CAM-LIBS': 'x' }],
      ['an empty name', { '': 'x' }],
      ['PATH, which the list owns', { PATH: '${dir}/bin' }],
      ['LD_LIBRARY_PATH, which the list owns', { LD_LIBRARY_PATH: '${dir}/lib' }],
      ['another LD_ name', { LD_PRELOAD: '${dir}/evil.so' }],
      ['a value that is not text', { CAMLIBS: 4 }],
      ['a value that is null', { CAMLIBS: null }],
      ['a value with a newline', { CAMLIBS: 'a\nb' }],
      ['a value with a NUL', { CAMLIBS: 'a\u0000b' }],
      ['a value of 513 characters', { CAMLIBS: 'a'.repeat(513) }],
      ['an env that is a list', ['CAMLIBS=x']],
      ['an env that is text', 'CAMLIBS=x'],
      ['an env that is null', null],
      ['33 names', Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`NAME${i}`, 'x']))],
      ['nothing in it', {}],
    ])('gives a marker with %s no run settings (the tool reads as it would with a broken marker)', async (_label, env) => {
      const program = camera(env);
      // A single archive's program is still found at its folder, only without run settings.
      expect(await resolver().resolve('gphoto2')).toEqual({ name: 'gphoto2', path: program, via: 'bundled', runnable: true });
    });

    it('counts its names with the two lists toward the 32 entries, and keeps 32', async () => {
      nona();
      const names = (count: number): Record<string, string> => Object.fromEntries(Array.from({ length: count }, (_, i) => [`NAME${i}`, 'x']));
      marker('hugin', setOf({ libraryPath: ['usr/lib'], path: ['usr/bin'], env: names(31) }));
      expect(await resolver().resolve('nona')).toBeUndefined();
      marker('hugin', setOf({ libraryPath: ['usr/lib'], path: ['usr/bin'], env: names(30) }));
      expect(await resolver().resolve('nona')).toHaveProperty('run');
    });

    it('refuses the whole marker when one name is refused, even if the lists are fine', async () => {
      nona();
      marker('hugin', setOf({ ...RUN, env: { GOOD: 'x', PATH: 'y' } }));
      expect(await resolver().resolve('nona')).toBeUndefined();
    });

    it('is refused when the tool folder holds the list delimiter, as the lists are', async () => {
      const program = touch(`vendor/tools/linux-x64/gphoto2${path.delimiter}x/gphoto2`);
      marker(`gphoto2${path.delimiter}x`, { schema: 1, tool: 'gphoto2', version: '1', kind: 'tar.xz', files: [], run: { env: ENV } });
      expect(await resolver().resolve('gphoto2')).toEqual({ name: 'gphoto2', path: program, via: 'bundled', runnable: true });
    });
  });

  describe("an entry that exists must really be inside the tool's folder (a link is followed); one that does not exist is kept as text", () => {
    // A junction (a directory link that needs no privilege on Windows) is a plain symbolic link on Linux.
    const link = (from: string, to: string): void => {
      fs.mkdirSync(path.dirname(from), { recursive: true });
      fs.symlinkSync(to, from, 'junction');
    };
    const outside = (): string => {
      const dir = path.join(root, 'outside');
      fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
      return dir;
    };

    it('refuses an entry that is a link leading outside, and an entry that passes through one (even to a place that is not there)', async () => {
      nona();
      link(inside('escape'), outside());
      for (const entry of ['escape', 'escape/lib', 'escape/not/there']) {
        marker('hugin', setOf({ libraryPath: [entry], path: ['usr/bin'] }));
        expect(await resolver().resolve('nona'), entry).toBeUndefined();
      }
      marker('hugin', setOf({ libraryPath: ['usr/lib'], path: ['escape'] }));
      expect(await resolver().resolve('nona'), 'a path entry').toBeUndefined();
    });

    it('refuses an entry that is a DANGLING link whose target (not there yet) is outside, and one below it; keeps one whose missing target is inside', async () => {
      const program = nona();
      link(inside('dangling'), path.join(root, 'outside-not-yet'));
      for (const entry of ['dangling', 'dangling/sub', 'dangling/sub/deeper']) {
        marker('hugin', setOf({ libraryPath: [entry], path: ['usr/bin'] }));
        expect(await resolver().resolve('nona'), entry).toBeUndefined();
      }
      marker('hugin', setOf({ libraryPath: ['usr/lib'], path: ['dangling'] }));
      expect(await resolver().resolve('nona'), 'a path entry').toBeUndefined();
      // A link that points at a place inside the folder that is merely not there yet is as good as that place not being there.
      link(inside('usr', 'later-link'), inside('usr', 'later'));
      marker('hugin', setOf({ libraryPath: ['usr/later-link', 'usr/later-link/sub'], path: ['usr/bin'] }));
      expect(await resolver().resolve('nona')).toMatchObject({ path: program, run: { libraryPath: [inside('usr', 'later-link'), inside('usr', 'later-link', 'sub')] } });
    });

    it('keeps an entry that is a link to a place inside the folder, and one that does not exist (the merged set may not have that library folder)', async () => {
      const program = nona();
      fs.mkdirSync(inside('usr', 'real-lib'), { recursive: true });
      link(inside('usr', 'lib-link'), inside('usr', 'real-lib'));
      marker('hugin', setOf({ libraryPath: ['usr/lib-link', 'usr/not-there', 'lib/not-there/either'], path: ['usr/bin'] }));
      const found = await resolver().resolve('nona');
      expect(found).toMatchObject({ path: program, run: { libraryPath: [inside('usr', 'lib-link'), inside('usr', 'not-there'), inside('lib', 'not-there', 'either')] } });
    });

    it("still works when the tool's own folder is reached through a link (its real path is the base)", async () => {
      const real = path.join(root, 'elsewhere', 'hugin');
      fs.mkdirSync(path.join(real, 'usr', 'bin'), { recursive: true });
      fs.mkdirSync(path.join(real, 'usr', 'lib'), { recursive: true });
      const program = path.join(real, 'usr', 'bin', 'nona');
      fs.writeFileSync(program, '');
      fs.chmodSync(program, 0o755);
      fs.mkdirSync(BUNDLED(), { recursive: true });
      link(path.join(BUNDLED(), 'hugin'), real);
      fs.writeFileSync(path.join(real, TOOL_MARKER), JSON.stringify(setOf({ libraryPath: ['usr/lib'], path: ['usr/bin'] })));
      expect(await resolver().resolve('nona')).toMatchObject({ run: { libraryPath: [inside('usr', 'lib')], path: [inside('usr', 'bin')] } });
    });
  });

  it('still finds a single archive program when its marker is missing or garbled, with no run settings (its folder and bin need none)', async () => {
    const program = touch('vendor/tools/linux-x64/ffmpeg/bin/ffmpeg');
    for (const body of [undefined, 'not json', { schema: 1, run: { libraryPath: ['../x'], path: [] } }]) {
      fs.rmSync(path.join(BUNDLED(), 'ffmpeg', TOOL_MARKER), { force: true });
      if (body !== undefined) marker('ffmpeg', body);
      const found = await resolver().resolve('ffmpeg');
      expect(found, JSON.stringify(body)).toEqual({ name: 'ffmpeg', path: program, via: 'bundled', runnable: true });
    }
  });

  it('keeps a set\'s places after the folder and bin places, and after the tools folder, and before PATH', async () => {
    const program = nona();
    marker('hugin', setOf(RUN));
    const onPath = touch('onpath/nona');
    const env = { PATH: path.join(root, 'onpath') };
    const withPath = createToolResolver({ platform: 'linux', env, toolsDir: path.join(root, 'tools'), now: () => 0, bundledDir: () => BUNDLED() });
    expect(await withPath.resolve('nona')).toMatchObject({ path: program, via: 'bundled' });
    const own = touch('tools/nona');
    withPath.forget();
    expect(await withPath.resolve('nona')).toMatchObject({ path: own, via: 'tools' });
    expect(await withPath.resolve('nona')).not.toHaveProperty('run');
    fs.rmSync(path.join(BUNDLED(), 'hugin'), { recursive: true });
    fs.rmSync(path.join(root, 'tools'), { recursive: true });
    withPath.forget();
    expect(await withPath.resolve('nona')).toMatchObject({ path: onPath, via: 'path' });
  });

  it('reads no marker and searches no set place on Windows: the lookup there is as it was', async () => {
    const program = touch('vendor/tools/linux-x64/hugin/usr/bin/nona.exe');
    marker('hugin', setOf(RUN));
    touch('vendor/tools/linux-x64/ffmpeg/ffmpeg.exe');
    const found = resolver('win32');
    expect(await found.resolve('nona')).toBeUndefined();
    expect(await found.resolve('ffmpeg')).toEqual({ name: 'ffmpeg', path: path.join(BUNDLED(), 'ffmpeg', 'ffmpeg.exe'), via: 'bundled', runnable: true });
    expect(program).toContain('nona.exe');
  });

  it('locateCommand hands the run settings on with the file, and none for a path as written or a program with none', async () => {
    const program = nona();
    touch('vendor/tools/linux-x64/ffmpeg/bin/ffmpeg');
    marker('hugin', setOf(RUN));
    marker('ffmpeg', single);
    setToolResolver(resolver());
    const located = await locateCommand('nona');
    expect(located).toEqual({ file: program, run: { libraryPath: RUN.libraryPath.map((entry) => inside(...entry.split('/'))), path: [inside('usr', 'bin')] } });
    expect(await locateCommand('ffmpeg')).toEqual({ file: path.join(BUNDLED(), 'ffmpeg', 'bin', 'ffmpeg') });
    expect(await locateCommand(program)).toEqual({ file: program });
  });
});

describe('checkoutHasFetch: the fetch command exists only where the worker runs from a checkout (the one place bundledToolsDir derives vendor/tools from)', () => {
  /** A made-up file system: these files exist. */
  const has = (...files: string[]) => (file: string): boolean => files.map((f) => path.resolve(f)).includes(path.resolve(file));
  const FETCH = path.join(path.sep, 'repo', 'scripts', 'tools-fetch.mjs');

  it('is true from the worker\'s source and its built bundle in a checkout, when scripts/tools-fetch.mjs is there', () => {
    for (const from of ['apps/worker/src', 'apps/worker/dist']) expect(checkoutHasFetch(path.join(path.sep, 'repo', from), has(FETCH)), from).toBe(true);
  });

  it('is false in a build folder, in the Docker image and in a checkout that lacks the script, whatever else is there', () => {
    // <app>/worker/dist: three folders up is the folder that holds the app; <image>/app/worker/dist: the image's root.
    expect(checkoutHasFetch(path.join(path.sep, 'app', 'worker', 'dist'), has(path.join(path.sep, 'app', 'tools', 'linux-x64'), path.join(path.sep, 'tools-fetch.mjs')))).toBe(false);
    expect(checkoutHasFetch(path.join(path.sep, 'repo', 'apps', 'worker', 'src'), has(path.join(path.sep, 'repo', 'vendor', 'tools', 'linux-x64')))).toBe(false);
    expect(checkoutHasFetch(path.join(path.sep, 'repo', 'apps', 'worker', 'src'), () => false)).toBe(false);
  });

  it('is true from this very checkout (the tests run from apps/worker/src)', () => {
    expect(checkoutHasFetch(import.meta.dirname)).toBe(true);
  });
});

describe('withRunSettings: the environment of one tool\'s spawn', () => {
  const run = { libraryPath: [path.join(path.sep, 'a', 'lib'), path.join(path.sep, 'a', 'lib2')], path: [path.join(path.sep, 'a', 'bin')] };

  it('puts the tool\'s folders before an existing LD_LIBRARY_PATH and PATH, and leaves everything else as it is', () => {
    const base = { LD_LIBRARY_PATH: '/system/lib', PATH: '/usr/bin', HOME: '/home/x', GONE: undefined };
    const env = withRunSettings(base, run);
    expect(env.LD_LIBRARY_PATH).toBe([...run.libraryPath, '/system/lib'].join(path.delimiter));
    expect(env.PATH).toBe([...run.path, '/usr/bin'].join(path.delimiter));
    expect(env.HOME).toBe('/home/x');
    expect(base).toEqual({ LD_LIBRARY_PATH: '/system/lib', PATH: '/usr/bin', HOME: '/home/x', GONE: undefined });
  });

  it('sets the variables when there is no old value, with no trailing delimiter, and treats an empty one as none', () => {
    expect(withRunSettings({}, run)).toEqual({ LD_LIBRARY_PATH: run.libraryPath.join(path.delimiter), PATH: run.path.join(path.delimiter) });
    expect(withRunSettings({ LD_LIBRARY_PATH: '', PATH: '' }, run)).toEqual({ LD_LIBRARY_PATH: run.libraryPath.join(path.delimiter), PATH: run.path.join(path.delimiter) });
  });

  it('is the same environment, as a new object, with no run settings, and touches only the lists the settings have', () => {
    const base = { PATH: '/usr/bin' };
    expect(withRunSettings(base, undefined)).toEqual(base);
    expect(withRunSettings(base, undefined)).not.toBe(base);
    expect(withRunSettings(base, { libraryPath: run.libraryPath, path: [] })).toEqual({ PATH: '/usr/bin', LD_LIBRARY_PATH: run.libraryPath.join(path.delimiter) });
  });

  it('sets each env entry over what the environment had, in a new object', () => {
    const base = { CAMLIBS: '/system/camlibs', HOME: '/home/x' };
    const env = withRunSettings(base, { env: { CAMLIBS: '/a/camlibs', IOLIBS: '/a/iolibs' } });
    expect(env).toEqual({ CAMLIBS: '/a/camlibs', IOLIBS: '/a/iolibs', HOME: '/home/x' });
    expect(base).toEqual({ CAMLIBS: '/system/camlibs', HOME: '/home/x' });
  });

  it('takes settings that have only env, only lists, or all three', () => {
    expect(withRunSettings({ PATH: '/usr/bin' }, { env: { A: '1' } })).toEqual({ PATH: '/usr/bin', A: '1' });
    expect(withRunSettings({ PATH: '/usr/bin' }, { path: run.path })).toEqual({ PATH: [...run.path, '/usr/bin'].join(path.delimiter) });
    expect(withRunSettings({}, { ...run, env: { A: '1' } })).toEqual({ LD_LIBRARY_PATH: run.libraryPath.join(path.delimiter), PATH: run.path.join(path.delimiter), A: '1' });
  });
});

const RECORD_FIRST_LINE = "# Written by AIM's installer: the tools left out at install, one per line.";

describe('parseLeftOut: the form of left-out-at-install.txt', () => {
  it('reads one key per line, CRLF or LF, and ignores the comment line and blank lines', () => {
    expect(parseLeftOut(`${RECORD_FIRST_LINE}\r\nffmpeg\r\n\r\nrestic\r\n`)).toEqual({ keys: ['ffmpeg', 'restic'], unknown: [] });
    expect(parseLeftOut(`${RECORD_FIRST_LINE}\nhugin\ndnglab\nrclone\n`)).toEqual({ keys: ['hugin', 'dnglab', 'rclone'], unknown: [] });
  });

  it('reads a file with no trailing newline, spaces around a word and a leading byte order mark', () => {
    expect(parseLeftOut('\uFEFF# x\r\n  ffmpeg  \r\nrclone')).toEqual({ keys: ['ffmpeg', 'rclone'], unknown: [] });
  });

  it('hands back an unknown word apart and keeps the known ones; an empty file leaves nothing out', () => {
    expect(parseLeftOut('ffmpeg\nnotatool\nrclone\n')).toEqual({ keys: ['ffmpeg', 'rclone'], unknown: ['notatool'] });
    expect(parseLeftOut('')).toEqual({ keys: [], unknown: [] });
    expect(parseLeftOut(`${RECORD_FIRST_LINE}\r\n`)).toEqual({ keys: [], unknown: [] });
  });

  it('counts a key once however often it is written', () => {
    expect(parseLeftOut('ffmpeg\nffmpeg\n').keys).toEqual(['ffmpeg']);
  });
});

describe('leftOutPrograms: a key stands for every program it provides', () => {
  const folderWith = (text: string | undefined): string => {
    const folder = path.join(root, 'bundled');
    fs.mkdirSync(folder, { recursive: true });
    if (text !== undefined) fs.writeFileSync(path.join(folder, LEFT_OUT_FILE), text);
    return folder;
  };

  it('has the file name the installer writes', () => {
    expect(LEFT_OUT_FILE).toBe('left-out-at-install.txt');
  });

  it('maps ffmpeg to ffmpeg and ffprobe, and hugin to its programs, nona included', () => {
    expect([...leftOutPrograms(folderWith('ffmpeg\r\n'))].sort()).toEqual(['ffmpeg', 'ffprobe']);
    expect([...leftOutPrograms(folderWith('hugin\r\n'))].sort()).toEqual(
      ['align_image_stack', 'autooptimiser', 'cpclean', 'cpfind', 'enblend', 'enfuse', 'hugin_executor', 'nona', 'pano_modify', 'pto_gen'].sort(),
    );
    expect([...leftOutPrograms(folderWith('rclone\r\nrestic\r\ndnglab\r\n'))].sort()).toEqual(['dnglab', 'rclone', 'restic']);
  });

  it('is empty with no file, no folder, an empty folder name or an unreadable file', () => {
    expect(leftOutPrograms(folderWith(undefined)).size).toBe(0);
    expect(leftOutPrograms(undefined).size).toBe(0);
    expect(leftOutPrograms('').size).toBe(0);
    fs.mkdirSync(path.join(root, 'bundled', LEFT_OUT_FILE));
    expect(leftOutPrograms(path.join(root, 'bundled')).size).toBe(0);
  });

  it('says an unknown word once, through the log it is given, and still leaves the known keys out', () => {
    const said: string[] = [];
    setSaidLines(new Set());
    const folder = folderWith('ffmpeg\r\nwhatever\r\n');
    expect([...leftOutPrograms(folder, (line) => said.push(line))].sort()).toEqual(['ffmpeg', 'ffprobe']);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('whatever');
    expect(said[0]).toContain(LEFT_OUT_FILE);
    leftOutPrograms(folder, (line) => said.push(line));
    expect(said).toHaveLength(1);
    setSaidLines(null);
  });

  it('cuts a very long unknown word to about 40 characters in the line it says', () => {
    const said: string[] = [];
    setSaidLines(new Set());
    const word = 'x'.repeat(500);
    leftOutPrograms(folderWith(`${word}\r\n`), (line) => said.push(line));
    setSaidLines(null);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('x'.repeat(40));
    expect(said[0]).not.toContain('x'.repeat(41));
    expect(said[0]!.length).toBeLessThan(140);
  });
});

describe.each<Platform>(['linux', 'win32'])('a tool left out at install, in the lookup on %s', (platform) => {
  const file = (name: string): string => fileOf(platform, name);
  const bundled = (): string => path.join(root, 'vendor', 'tools', `${platform}-x64`);
  const resolverOf = (pathDirs: string[] = ['onpath']) => {
    const env: NodeJS.ProcessEnv = { PATH: pathDirs.map((d) => path.join(root, d)).join(path.delimiter) };
    let clock = 0;
    const resolver = createToolResolver({ platform, env, toolsDir: path.join(root, 'tools'), now: () => clock, bundledDir: () => bundled(), log: () => undefined });
    return { resolver, advance: (ms: number) => (clock += ms) };
  };
  const record = (text: string): void => {
    fs.mkdirSync(bundled(), { recursive: true });
    fs.writeFileSync(path.join(bundled(), LEFT_OUT_FILE), text);
  };

  it('is never looked up in the bundled folder, even where a copy is still lying there', async () => {
    touch(`vendor/tools/${platform}-x64/ffmpeg/bin/${file('ffmpeg')}`);
    touch(`vendor/tools/${platform}-x64/ffmpeg/bin/${file('ffprobe')}`);
    const keep = touch(`vendor/tools/${platform}-x64/rclone/${file('rclone')}`);
    record('ffmpeg\r\n');
    const { resolver } = resolverOf();
    expect(await resolver.resolve('ffmpeg')).toBeUndefined();
    expect(await resolver.resolve('ffprobe')).toBeUndefined();
    expect(await resolver.resolve('rclone')).toMatchObject({ path: keep, via: 'bundled' });
    expect([...resolver.leftOut!()].sort()).toEqual(['ffmpeg', 'ffprobe']);
  });

  it("the person's own copy in the tools folder wins and the tool is found", async () => {
    touch(`vendor/tools/${platform}-x64/ffmpeg/bin/${file('ffmpeg')}`);
    const own = touch(`tools/${file('ffmpeg')}`);
    record('ffmuseless\r\nffmpeg\r\n');
    const { resolver } = resolverOf();
    expect(await resolver.resolve('ffmpeg')).toMatchObject({ path: own, via: 'tools' });
  });

  it("the person's own copy on PATH wins and the tool is found", async () => {
    const own = touch(`onpath/${file('restic')}`);
    record('restic\r\n');
    const { resolver } = resolverOf();
    expect(await resolver.resolve('restic')).toMatchObject({ path: own, via: 'path' });
  });

  it('reads the record with the lookup: kept for the cache time, dropped by forget()', async () => {
    const inBundle = touch(`vendor/tools/${platform}-x64/rclone/${file('rclone')}`);
    const { resolver, advance } = resolverOf();
    expect(await resolver.resolve('rclone')).toMatchObject({ path: inBundle });
    record('rclone\r\n');
    expect(await resolver.resolve('rclone')).toMatchObject({ path: inBundle });
    expect(resolver.leftOut!().size).toBe(0);
    resolver.forget();
    expect(await resolver.resolve('rclone')).toBeUndefined();
    expect([...resolver.leftOut!()]).toEqual(['rclone']);
    fs.rmSync(path.join(bundled(), LEFT_OUT_FILE));
    expect([...resolver.leftOut!()]).toEqual(['rclone']);
    advance(TOOL_CACHE_MS + 1);
    expect(resolver.leftOut!().size).toBe(0);
  });

  it('changes nothing with no record: every program of the bundled folder is found as before', async () => {
    const inBundle = touch(`vendor/tools/${platform}-x64/ffmpeg/bin/${file('ffmpeg')}`);
    const { resolver } = resolverOf();
    expect(await resolver.resolve('ffmpeg')).toMatchObject({ path: inBundle, via: 'bundled' });
    expect(resolver.leftOut!().size).toBe(0);
  });
});

describe('shippedPrograms: the list a build writes of the programs it ships', () => {
  const folderWith = (text: string | undefined): string => {
    const folder = path.join(root, 'bundled');
    fs.mkdirSync(folder, { recursive: true });
    if (text !== undefined) fs.writeFileSync(path.join(folder, SHIPPED_FILE), text);
    return folder;
  };

  it('is named shipped-programs.txt, as scripts/build-app.mjs writes it', () => {
    expect(SHIPPED_FILE).toBe('shipped-programs.txt');
  });

  it('reads one program a line, CRLF or LF, ignoring blank lines, comment lines and a leading byte order mark, each program once', () => {
    expect([...shippedPrograms(folderWith('﻿# the programs\r\nffmpeg\r\n\r\n  gphoto2  \n#ffprobe\nffmpeg\n'))].sort()).toEqual(['ffmpeg', 'gphoto2']);
  });

  it('lists nothing with no folder, no file or one that cannot be read (a checkout, the Docker image and an older build have none)', () => {
    expect(shippedPrograms(undefined).size).toBe(0);
    expect(shippedPrograms('').size).toBe(0);
    expect(shippedPrograms(folderWith(undefined)).size).toBe(0);
    fs.mkdirSync(path.join(root, 'bundled', SHIPPED_FILE));
    expect(shippedPrograms(path.join(root, 'bundled'), () => {}).size).toBe(0);
  });

  it('says nothing for a list that is not there, and says once that a list it cannot read is not known, so PATH is looked in again', () => {
    setSaidLines(new Set());
    const said: string[] = [];
    const log = (line: string): void => void said.push(line);
    expect(shippedPrograms(folderWith(undefined), log).size).toBe(0);
    expect(said).toEqual([]);
    const denied = (): string => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    };
    expect(shippedPrograms(folderWith('ffmpeg\n'), log, denied).size).toBe(0);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(SHIPPED_FILE);
    expect(said[0]).toContain('EACCES');
    expect(said[0]).toContain('PATH');
    shippedPrograms(folderWith('ffmpeg\n'), log, denied);
    expect(said).toHaveLength(1);
    setSaidLines(null);
  });
});

describe.each<Platform>(['linux', 'win32'])('a program the build ships, in the lookup on %s', (platform) => {
  const file = (name: string): string => fileOf(platform, name);
  const bundled = (): string => path.join(root, 'vendor', 'tools', `${platform}-x64`);
  const resolverOf = () => {
    const env: NodeJS.ProcessEnv = { PATH: path.join(root, 'onpath') };
    let clock = 0;
    const resolver = createToolResolver({ platform, env, toolsDir: path.join(root, 'tools'), now: () => clock, bundledDir: () => bundled(), log: () => undefined });
    return { resolver, advance: (ms: number) => (clock += ms) };
  };
  const shipped = (...names: string[]): void => {
    fs.mkdirSync(bundled(), { recursive: true });
    fs.writeFileSync(path.join(bundled(), SHIPPED_FILE), `${names.join('\n')}\n`);
  };
  const fakesOnPath = (): void => {
    for (const name of ['gphoto2', 'ffmpeg', 'perl', 'exiftool']) touch(`onpath/${file(name)}`);
  };

  it('is never taken from PATH when the bundled folder lacks it: the program is missing, and one the folder has is the bundled one', async () => {
    fakesOnPath();
    const own = touch(`vendor/tools/${platform}-x64/ffmpeg/bin/${file('ffmpeg')}`);
    shipped('exiftool', 'ffmpeg', 'gphoto2', 'perl');
    const { resolver } = resolverOf();
    expect(await resolver.resolve('gphoto2')).toBeUndefined();
    expect(await resolver.resolve('perl')).toBeUndefined();
    expect(await resolver.resolve('exiftool')).toBeUndefined();
    expect(await resolver.resolve('ffmpeg')).toMatchObject({ path: own, via: 'bundled' });
  });

  it('still takes a program the list does not name from PATH', async () => {
    const fake = touch(`onpath/${file('ffprobe')}`);
    shipped('ffmpeg');
    const { resolver } = resolverOf();
    expect(await resolver.resolve('ffprobe')).toMatchObject({ path: fake, via: 'path' });
  });

  it("still takes the person's own copy in the tools folder", async () => {
    fakesOnPath();
    const own = touch(`tools/${file('gphoto2')}`);
    shipped('gphoto2');
    const { resolver } = resolverOf();
    expect(await resolver.resolve('gphoto2')).toMatchObject({ path: own, via: 'tools' });
  });

  it('takes a program the installer left out from PATH, the person having installed it themselves', async () => {
    const fake = touch(`onpath/${file('rclone')}`);
    touch(`onpath/${file('restic')}`);
    shipped('rclone', 'restic');
    fs.writeFileSync(path.join(bundled(), LEFT_OUT_FILE), 'rclone\r\n');
    const { resolver } = resolverOf();
    expect(await resolver.resolve('rclone')).toMatchObject({ path: fake, via: 'path' });
    expect(await resolver.resolve('restic')).toBeUndefined();
  });

  it('changes nothing with no list: PATH is searched as before', async () => {
    const fake = touch(`onpath/${file('gphoto2')}`);
    const { resolver } = resolverOf();
    expect(await resolver.resolve('gphoto2')).toMatchObject({ path: fake, via: 'path' });
    expect(resolver.shipped!().size).toBe(0);
  });

  it('reads the list with the lookup: kept for the cache time, dropped by forget()', async () => {
    const fake = touch(`onpath/${file('gphoto2')}`);
    const { resolver, advance } = resolverOf();
    expect(await resolver.resolve('gphoto2')).toMatchObject({ path: fake });
    shipped('gphoto2');
    expect(resolver.shipped!().size).toBe(0);
    resolver.forget();
    expect(await resolver.resolve('gphoto2')).toBeUndefined();
    expect([...resolver.shipped!()]).toEqual(['gphoto2']);
    fs.rmSync(path.join(bundled(), SHIPPED_FILE));
    expect([...resolver.shipped!()]).toEqual(['gphoto2']);
    advance(TOOL_CACHE_MS + 1);
    expect(resolver.shipped!().size).toBe(0);
  });
});

describe('the words of a left-out tool at run time', () => {
  it('leftOutMessage is "<program> was left out when AIM was installed", and names the installer item when it is not the program name', () => {
    expect(leftOutMessage('rclone')).toBe('rclone was left out when AIM was installed');
    expect(leftOutMessage('ffmpeg')).toBe('ffmpeg was left out when AIM was installed');
    expect(leftOutMessage('ffprobe')).toBe('ffprobe was left out when AIM was installed (part of ffmpeg)');
    expect(leftOutMessage('pano_modify')).toBe('pano_modify was left out when AIM was installed (part of Hugin)');
    expect(leftOutMessage('nona')).toBe('nona was left out when AIM was installed (part of Hugin)');
    expect(leftOutMessage('dnglab')).toBe('dnglab was left out when AIM was installed');
  });

  it('names each key by the installer item, the word on its components page, and every program of a key has it', () => {
    expect(LEFT_OUT_ITEMS).toEqual({ ffmpeg: 'ffmpeg', rclone: 'rclone', restic: 'restic', dnglab: 'dnglab', hugin: 'Hugin' });
    expect(leftOutItem('ffprobe')).toBe('ffmpeg');
    expect(leftOutItem('hugin_executor')).toBe('Hugin');
    expect(leftOutItem('restic')).toBe('restic');
    expect(leftOutItem('somethingelse')).toBe('somethingelse');
  });

  it('notInstalledWords is the left-out words for a tool the record names, else "<tool> is not installed"', () => {
    setToolResolver({ platform: 'linux', resolve: () => Promise.resolve(undefined), forget: () => undefined, leftOut: () => new Set(['restic']) });
    expect(notInstalledWords('restic')).toBe('restic was left out when AIM was installed');
    expect(notInstalledWords('rclone')).toBe('rclone is not installed');
  });

  it("leftOutWords gives them only for a tool the module-level resolver's record names, and else undefined", () => {
    const names = new Set(['restic']);
    setToolResolver({ platform: 'linux', resolve: () => Promise.resolve(undefined), forget: () => undefined, leftOut: () => names });
    expect(leftOutWords('restic')).toBe('restic was left out when AIM was installed');
    expect(leftOutWords('rclone')).toBeUndefined();
  });

  it('a resolver with no record seam leaves nothing out', () => {
    setToolResolver({ platform: 'linux', resolve: () => Promise.resolve(undefined), forget: () => undefined });
    expect(leftOutWords('restic')).toBeUndefined();
    expect(leftOutNow().size).toBe(0);
  });

  it('sayOnce says a line once per key until forgotten', () => {
    const said: string[] = [];
    setSaidLines(new Set());
    sayOnce('k', 'one', (line) => said.push(line));
    sayOnce('k', 'two', (line) => said.push(line));
    sayOnce('other', 'three', (line) => said.push(line));
    expect(said).toEqual(['one', 'three']);
    setSaidLines(new Set());
    sayOnce('k', 'four', (line) => said.push(line));
    expect(said).toEqual(['one', 'three', 'four']);
    setSaidLines(null);
  });
});
