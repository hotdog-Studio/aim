import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Platform } from '@aim/core/platform';
import {
  TOOL_ALIASES,
  TOOL_CACHE_MS,
  bundledImmichEntry,
  bundledDirOf,
  bundledRefusal,
  BUNDLED_PLATFORM_KEYS,
  bundledToolsDir,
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
  toolsDir,
  toolsPlatform,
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

describe('heif-convert and its renamed tool', () => {
  it.each<Platform>(['linux', 'win32'])('%s: heif-dec alone answers a lookup of heif-convert, under the name asked for', async (platform) => {
    const dec = touch(`onpath/${fileOf(platform, 'heif-dec')}`);
    expect(TOOL_ALIASES['heif-convert']).toEqual(['heif-convert', 'heif-dec']);
    expect(await resolverFor(platform).resolver.resolve('heif-convert')).toEqual({ name: 'heif-convert', path: dec, via: 'path', runnable: true });
  });

  it.each<Platform>(['linux', 'win32'])('%s: heif-convert wins over heif-dec in the same folder, and a folder earlier in the order wins over both', async (platform) => {
    const convert = touch(`onpath/${fileOf(platform, 'heif-convert')}`);
    touch(`onpath/${fileOf(platform, 'heif-dec')}`);
    const { resolver } = resolverFor(platform);
    expect(await resolver.resolve('heif-convert')).toMatchObject({ path: convert });
    resolver.forget();
    const dec = touch(`tools/${fileOf(platform, 'heif-dec')}`);
    expect(await resolver.resolve('heif-convert')).toMatchObject({ path: dec, via: 'tools' });
  });

  it('a lookup of heif-dec by that name finds only heif-dec', async () => {
    touch('onpath/heif-convert');
    expect(await resolverFor('linux').resolver.resolve('heif-dec')).toBeUndefined();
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

describe('pathEntries: a PATH entry that is not an absolute path is never searched (final review M7)', () => {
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

describe.each<Platform>(['linux', 'win32'])('the programs that ship with AIM (the bundled folder) in the lookup order on %s (D75)', (platform) => {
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

describe('bundledToolsDir: the programs that ship with the worker are at a KNOWN place relative to its own module, never searched for up the tree (W3-fetch fix round 1)', () => {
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

  it('has a place for a platform only when the manifest has its key (win32-x64 now): Linux, macOS and other architectures have none, whatever folder is there', () => {
    folder('repo/vendor/tools/linux-x64');
    folder('repo/vendor/tools/win32-arm64');
    folder('repo/vendor/tools/darwin-arm64');
    folder('app/tools/linux-x64');
    const src = path.join(root, 'repo', 'apps', 'worker', 'src');
    for (const [platform, arch] of [['linux', 'x64'], ['win32', 'arm64'], ['darwin', 'arm64'], ['linux', 'arm64']] as const) {
      expect(bundledToolsDir(src, platform, arch), `${platform}-${arch}`).toBeUndefined();
      expect(bundledDirOf({}, platform, src, arch), `${platform}-${arch}`).toBeUndefined();
    }
    expect(bundledDirOf({}, 'linux', path.join(root, 'app', 'worker', 'dist'), 'x64')).toBeUndefined();
    expect([...BUNDLED_PLATFORM_KEYS]).toEqual(['win32-x64']);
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
