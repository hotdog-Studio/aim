// Tests for scripts/build-desktop.mjs (Task 221, design 6.10): the argument parsing (what is refused, and what is accepted but not built yet), the file names of a stamped
// version, the layout check of an unpacked app against folder trees built here (the first run on a real app is the owner's first build), the packager's command line, and
// the order of the build with fake steps. The packager itself never runs here: it downloads programs, and no test does.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { buildProblems } from './app-checks.mjs';
import { stampVersion } from './ci-images.mjs';
import { realRun } from './build-app.mjs';
import {
  BUILD_NUMBER_VARIABLES,
  BUILT,
  CONFIG_FILE,
  LINUX_CONFIG_FILE,
  REQUIRED_FILES,
  REQUIRED_FILES_LINUX,
  REQUIRED_IN_ARCHIVE,
  UsageError,
  artifactNames,
  asarEntries,
  buildDesktop,
  checkLayout,
  checkOutputs,
  clearOutput,
  modulesCheck,
  serverInputProblems,
  hostProblem,
  packagerArgs,
  packagerCli,
  packagerEnv,
  parseArgs,
  systemToolProblems,
  toolsProblems,
} from './build-desktop.mjs';
import { nativeModuleProblems } from './native-modules.mjs';
import { peBytes } from './test-pe.mjs';
import { loadManifest } from './tools-manifest.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const VERSION = '1.19.3';

let dir;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'aim-desktop-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Writes `text` to `file`, making its folders. */
function put(file, text = 'x') {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** The bytes of an asar archive of `names` (each an empty file), written the way the packager's archive tool writes its header: a pickled JSON string after two sizes. */
function makeAsar(names, extra = {}) {
  const tree = { files: {} };
  for (const name of names) {
    const parts = name.split('/');
    let node = tree;
    for (const part of parts.slice(0, -1)) node = node.files[part] ??= { files: {} };
    node.files[parts.at(-1)] = { size: 0, offset: '0' };
  }
  Object.assign(tree.files, extra);
  const json = Buffer.from(JSON.stringify(tree), 'utf8');
  const padded = Math.ceil(json.length / 4) * 4;
  const head = Buffer.alloc(16);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(8 + padded, 4);
  head.writeUInt32LE(4 + padded, 8);
  head.writeUInt32LE(json.length, 12);
  return Buffer.concat([head, json, Buffer.alloc(padded - json.length)]);
}

/** An unpacked app that is right: every required file, the archive with the shell's files, a VERSION, a tool. */
function makeApp(appDir, { version = VERSION, archive = REQUIRED_IN_ARCHIVE } = {}) {
  for (const file of REQUIRED_FILES) put(path.join(appDir, ...file.split('/')));
  writeFileSync(path.join(appDir, 'resources', 'app.asar'), makeAsar(archive));
  writeFileSync(path.join(appDir, 'resources', 'aim', 'VERSION'), `${version}\n`);
  put(path.join(appDir, 'resources', 'aim', 'tools', 'win32-x64', 'ffmpeg', 'bin', 'ffmpeg.exe'));
}

describe('the arguments', () => {
  it('build the Windows x64 app by default, and --dir stops after the unpacked app', () => {
    assert.deepEqual(parseArgs([]), { dirOnly: false, target: 'win', arch: 'x64', fetch: false });
    assert.deepEqual(parseArgs(['--dir']), { dirOnly: true, target: 'win', arch: 'x64', fetch: false });
    assert.deepEqual(parseArgs(['--target=win', '--arch=x64', '--dir']), { dirOnly: true, target: 'win', arch: 'x64', fetch: false });
    assert.deepEqual(parseArgs(['--', '--dir']), { dirOnly: true, target: 'win', arch: 'x64', fetch: false }, 'a separator handed on is ignored');
    assert.deepEqual(BUILT, { target: 'win', arch: 'x64' });
  });

  it('refuse an unknown argument, target and arch, naming it and the usage', () => {
    assert.throws(() => parseArgs(['--fast']), /unknown argument '--fast'.*usage: corepack pnpm build:desktop/);
    assert.throws(() => parseArgs(['--target=mac']), /unknown target 'mac'.*win and linux.*no Mac app/);
    assert.throws(() => parseArgs(['--arch=ia32']), /unknown arch 'ia32'.*x64 and arm64/);
    assert.throws(() => parseArgs(['--target=']), /unknown target ''/);
  });

  it('accept --target=linux with either architecture, with --dir, --fetch and --from (an absolute path, and only when given)', () => {
    assert.deepEqual(parseArgs(['--target=linux']), { dirOnly: false, target: 'linux', arch: 'x64', fetch: false });
    assert.deepEqual(parseArgs(['--target=linux', '--arch=arm64', '--dir']), { dirOnly: true, target: 'linux', arch: 'arm64', fetch: false });
    assert.deepEqual(parseArgs(['--arch=arm64', '--target=linux', '--from=some/folder', '--fetch']), { dirOnly: false, target: 'linux', arch: 'arm64', fetch: true, from: path.resolve('some/folder') });
    assert.equal('from' in parseArgs(['--target=linux']), false);
  });

  it('refuse --arch=arm64 for Windows: there is no Windows on Arm app, and arm64 is the Linux package\'s', () => {
    assert.throws(() => parseArgs(['--arch=arm64']), (error) => error instanceof UsageError && /--arch=arm64 is not built for Windows.*no Windows on Arm.*--target=linux --arch=arm64/.test(error.message));
    assert.throws(() => parseArgs(['--target=win', '--arch=arm64', '--dir']), UsageError);
  });

  it('refuse --from for Windows (a usage error), an empty --from and a second one', () => {
    assert.throws(() => parseArgs(['--from=/x']), (error) => error instanceof UsageError && /--from names a server folder made on another machine for the Linux package.*no such folder for Windows/.test(error.message));
    assert.throws(() => parseArgs(['--target=win', '--from=/x']), UsageError);
    assert.throws(() => parseArgs(['--target=linux', '--from=']), (error) => error instanceof UsageError && /--from= names no folder/.test(error.message));
    assert.throws(() => parseArgs(['--target=linux', '--from=  ']), UsageError);
    assert.throws(() => parseArgs(['--target=linux', '--from=/a', '--from=/b']), (error) => error instanceof UsageError && /--from is given twice/.test(error.message));
  });

  it('say the usage with --from in it', () => {
    assert.throws(() => parseArgs(['--fast']), /usage: corepack pnpm build:desktop \[--dir\] \[--fetch\] \[--target=win\|linux\] \[--arch=x64\|arm64\] \[--from=<folder>\]/);
  });
});

describe('which machine builds', () => {
  it('is a Windows x64 one for the Windows app', () => {
    const win = { target: 'win', arch: 'x64' };
    assert.equal(hostProblem(win, 'win32', 'x64'), undefined);
    assert.match(hostProblem(win, 'linux', 'x64'), /built on Windows.*C# compiler.*linux/);
    assert.match(hostProblem(win, 'darwin', 'arm64'), /built on Windows.*darwin/);
    assert.match(hostProblem(win, 'win32', 'arm64'), /x64 machine.*arm64/);
  });

  it('is a Linux one for the Linux package, never Windows or macOS (exit as the Windows refusal does: main turns it into a usage error)', () => {
    for (const platform of ['win32', 'darwin']) {
      assert.match(hostProblem({ target: 'linux', arch: 'x64', dirOnly: true }, platform, 'x64'), new RegExp(`built on Linux.*ar and xz.*this is ${platform}`));
    }
    assert.equal(hostProblem({ target: 'linux', arch: 'x64' }, 'linux', 'x64'), undefined);
    assert.equal(hostProblem({ target: 'linux', arch: 'x64', dirOnly: true }, 'linux', 'x64'), undefined);
    assert.match(hostProblem({ target: 'linux', arch: 'x64' }, 'linux', 'ia32'), /x64 or an arm64 machine; this is ia32/);
  });

  it('builds arm64 on an x64 machine only from a server folder (--from), for the package and for --dir alike', () => {
    assert.match(hostProblem({ target: 'linux', arch: 'arm64' }, 'linux', 'x64'), /--arch=arm64 is built on an x64 machine only from a server folder made on an arm64 one.*give --from=<folder>/);
    assert.match(hostProblem({ target: 'linux', arch: 'arm64', dirOnly: true }, 'linux', 'x64'), /give --from=<folder>/);
    assert.equal(hostProblem({ target: 'linux', arch: 'arm64', from: '/f' }, 'linux', 'x64'), undefined);
    assert.equal(hostProblem({ target: 'linux', arch: 'arm64', from: '/f', dirOnly: true }, 'linux', 'x64'), undefined);
    assert.equal(hostProblem({ target: 'linux', arch: 'x64', from: '/f' }, 'linux', 'x64'), undefined);
  });

  it('builds only the unpacked arm64 app on an arm64 machine: a package is refused with a sentence, so are x64 and --from', () => {
    assert.equal(hostProblem({ target: 'linux', arch: 'arm64', dirOnly: true }, 'linux', 'arm64'), undefined);
    assert.match(hostProblem({ target: 'linux', arch: 'arm64' }, 'linux', 'arm64'), /a \.deb is built on an x64 machine.*only the unpacked app is built: add --dir/);
    assert.match(hostProblem({ target: 'linux', arch: 'x64', dirOnly: true }, 'linux', 'arm64'), /x64 app is built on an x64 machine.*this is arm64/);
    assert.match(hostProblem({ target: 'linux', arch: 'arm64', dirOnly: true, from: '/f' }, 'linux', 'arm64'), /--from is for an x64 machine/);
  });
});

describe('the file names of a stamped version', () => {
  const stamped = JSON.parse(stampVersion(readFileSync(path.join(ROOT, 'package.json'), 'utf8'), VERSION)).version;

  it('are AIM-<version>-win-x64-setup.exe and AIM-<version>-win-x64.zip, in the unpacked folder win-unpacked', () => {
    assert.equal(stamped, VERSION);
    assert.deepEqual(artifactNames(stamped), { unpacked: 'win-unpacked', installer: 'AIM-1.19.3-win-x64-setup.exe', zip: 'AIM-1.19.3-win-x64.zip' });
  });

  it('are what the packager\'s name patterns make of them', async () => {
    const { createConfig } = await import(pathToFileURL(CONFIG_FILE).href);
    const config = createConfig({ version: stamped });
    const expand = (pattern, ext) => pattern.replace('${version}', config.extraMetadata.version).replace('${arch}', 'x64').replace('${ext}', ext);
    assert.equal(expand(config.nsis.artifactName, 'exe'), artifactNames(stamped).installer);
    assert.equal(expand(config.win.artifactName, 'zip'), artifactNames(stamped).zip);
  });

  it('are aim_<version>_amd64.deb and aim_<version>_arm64.deb, in the folders linux-unpacked and linux-arm64-unpacked (the packager\'s own names), and what the configuration\'s pattern makes', async () => {
    assert.deepEqual(artifactNames(stamped, 'x64', 'linux'), { unpacked: 'linux-unpacked', deb: 'aim_1.19.3_amd64.deb' });
    assert.deepEqual(artifactNames(stamped, 'arm64', 'linux'), { unpacked: 'linux-arm64-unpacked', deb: 'aim_1.19.3_arm64.deb' });
    const { createConfig } = await import(pathToFileURL(CONFIG_FILE).href);
    const config = createConfig({ version: stamped });
    const expand = (arch) => config.deb.artifactName.replace('${version}', config.extraMetadata.version).replace('${arch}', arch).replace('${ext}', 'deb');
    assert.equal(expand('amd64'), artifactNames(stamped, 'x64', 'linux').deb);
    assert.equal(expand('arm64'), artifactNames(stamped, 'arm64', 'linux').deb);
    assert.deepEqual(artifactNames(stamped), artifactNames(stamped, 'x64', 'win'), 'Windows is the default');
  });
});

describe('the layout check of an unpacked app', () => {
  it('finds nothing wrong with an app that has everything', () => {
    const appDir = path.join(dir, 'win-unpacked');
    makeApp(appDir);
    assert.deepEqual(checkLayout(appDir, { version: VERSION }), []);
  });

  it('needs the server folder: start.mjs, web-entry.mjs, lan-door.mjs, VERSION, node/node.exe, the helper', () => {
    for (const file of ['resources/aim/start.mjs', 'resources/aim/web-entry.mjs', 'resources/aim/lan-door.mjs', 'resources/aim/VERSION', 'resources/aim/node/node.exe', 'resources/aim/helper/aim-helper.exe', 'resources/aim/node/LICENSE']) {
      const appDir = path.join(dir, file.replaceAll('/', '_'));
      makeApp(appDir);
      rmSync(path.join(appDir, ...file.split('/')));
      assert.ok(checkLayout(appDir, { version: VERSION }).includes(`${file} is missing`), file);
    }
  });

  it('needs the program, its licences, the notice file and the icons', () => {
    for (const file of ['AIM.exe', 'LICENSE.electron.txt', 'LICENSES.chromium.html', 'resources/THIRD-PARTY-NOTICES.md', 'resources/LICENSE.txt', 'resources/icons/icon.ico', 'resources/icons/icon-unread.png']) {
      const appDir = path.join(dir, file.replaceAll('/', '_'));
      makeApp(appDir);
      rmSync(path.join(appDir, ...file.split('/')));
      assert.deepEqual(checkLayout(appDir, { version: VERSION }), [`${file} is missing`]);
    }
  });

  it('needs a tools folder for this platform with a tool in it', () => {
    const missing = path.join(dir, 'no-tools');
    makeApp(missing);
    rmSync(path.join(missing, 'resources', 'aim', 'tools'), { recursive: true });
    assert.match(checkLayout(missing, { version: VERSION }).join('\n'), /resources\/aim has no tools folder \(tools\/win32-x64\).*tools:fetch/);
    const empty = path.join(dir, 'empty-tools');
    makeApp(empty);
    rmSync(path.join(empty, 'resources', 'aim', 'tools', 'win32-x64', 'ffmpeg'), { recursive: true });
    assert.match(checkLayout(empty, { version: VERSION }).join('\n'), /resources\/aim: tools\/win32-x64 is empty/);
  });

  it('toolsProblems: nothing there, a file where the folder is wanted and an empty folder each fail with their own words; a folder with a tool passes', () => {
    const key = 'win32-x64';
    const server = path.join(dir, 'server');
    mkdirSync(path.join(server, 'tools'), { recursive: true });
    assert.deepEqual(toolsProblems(server, key), ['the server folder has no tools folder (tools/win32-x64): run corepack pnpm tools:fetch, then build again'], 'nothing there');
    writeFileSync(path.join(server, 'tools', key), 'a file, not a folder');
    assert.deepEqual(toolsProblems(server, key, 'dist/desktop-aim'), ['dist/desktop-aim has no tools folder (tools/win32-x64): run corepack pnpm tools:fetch, then build again'], 'a file where a folder is wanted');
    rmSync(path.join(server, 'tools', key));
    mkdirSync(path.join(server, 'tools', key));
    assert.deepEqual(toolsProblems(server, key), [`the server folder: tools/${key} is empty: run corepack pnpm tools:fetch, then build again`], 'a folder with nothing in it');
    writeFileSync(path.join(server, 'tools', key, 'ffmpeg.exe'), 'x');
    assert.deepEqual(toolsProblems(server, key), [], 'a folder with a tool');
  });

  it('needs the server folder\'s VERSION to be the release\'s', () => {
    const appDir = path.join(dir, 'old');
    makeApp(appDir, { version: '1.18.6' });
    assert.deepEqual(checkLayout(appDir, { version: VERSION }), ['resources/aim/VERSION says 1.18.6, not 1.19.3']);
  });

  it('needs the shell inside the archive: both bundles and both static pages', () => {
    for (const name of ['dist/main.cjs', 'dist/preload.cjs', 'static/starting.html', 'static/failed.html', 'package.json']) {
      const appDir = path.join(dir, name.replaceAll('/', '_'));
      makeApp(appDir, { archive: REQUIRED_IN_ARCHIVE.filter((n) => n !== name) });
      assert.deepEqual(checkLayout(appDir, { version: VERSION }), [`resources/app.asar: the shell's archive holds no ${name}`]);
    }
  });

  it('refuses a link inside the archive and an archive it cannot read', () => {
    const linked = path.join(dir, 'linked');
    makeApp(linked);
    writeFileSync(path.join(linked, 'resources', 'app.asar'), makeAsar(REQUIRED_IN_ARCHIVE, { 'evil.js': { link: '../x' } }));
    assert.match(checkLayout(linked, { version: VERSION }).join('\n'), /holds 1 link\(s\), for example evil\.js/);
    const broken = path.join(dir, 'broken');
    makeApp(broken);
    writeFileSync(path.join(broken, 'resources', 'app.asar'), 'not an archive at all, not even close');
    assert.match(checkLayout(broken, { version: VERSION }).join('\n'), /is not an archive the check can read/);
  });

  it('refuses a loose resources/app folder (the packager\'s fuse loads the archive only)', () => {
    const appDir = path.join(dir, 'loose');
    makeApp(appDir);
    put(path.join(appDir, 'resources', 'app', 'main.js'));
    assert.deepEqual(checkLayout(appDir, { version: VERSION }), ['resources/app exists beside the archive: the app is the archive only']);
  });

  it('refuses a symbolic link or junction anywhere in the app', () => {
    const appDir = path.join(dir, 'linky');
    makeApp(appDir);
    mkdirSync(path.join(appDir, 'resources', 'aim', 'real'), { recursive: true });
    symlinkSync(path.join(appDir, 'resources', 'aim', 'real'), path.join(appDir, 'resources', 'aim', 'web', 'link'), 'junction');
    assert.deepEqual(checkLayout(appDir, { version: VERSION }), [`resources${path.sep}aim${path.sep}web${path.sep}link is a symbolic link or junction: the app holds copies only`]);
  });

  it('says so when the packager made no unpacked app, and when a required file is a folder', () => {
    assert.match(checkLayout(path.join(dir, 'nothing'), { version: VERSION })[0], /does not exist: the packager made no unpacked app/);
    const appDir = path.join(dir, 'folder');
    makeApp(appDir);
    rmSync(path.join(appDir, 'AIM.exe'));
    mkdirSync(path.join(appDir, 'AIM.exe'));
    assert.deepEqual(checkLayout(appDir, { version: VERSION }), ['AIM.exe is not a plain file']);
  });
});

describe('the archive reader', () => {
  it('reads an archive the packager\'s own archive tool wrote, to the file, with its folders', async () => {
    const fromDesktop = createRequire(path.join(ROOT, 'apps', 'desktop', 'package.json'));
    const fromBuilder = createRequire(fromDesktop.resolve('electron-builder/package.json'));
    const fromLib = createRequire(fromBuilder.resolve('app-builder-lib/package.json'));
    const asar = fromLib('@electron/asar');
    const src = path.join(dir, 'src');
    for (const name of REQUIRED_IN_ARCHIVE) put(path.join(src, ...name.split('/')), name);
    const archive = path.join(dir, 'real.asar');
    await asar.createPackage(src, archive);
    const { files, links } = asarEntries(readFileSync(archive));
    assert.deepEqual(files.toSorted(), [...REQUIRED_IN_ARCHIVE].toSorted());
    assert.deepEqual(links, []);
  });
});

describe('the outputs of a full build', () => {
  it('are the installer and the zip, each a non-empty file', () => {
    assert.deepEqual(checkOutputs(dir, VERSION), ['AIM-1.19.3-win-x64-setup.exe was not made', 'AIM-1.19.3-win-x64.zip was not made']);
    put(path.join(dir, 'AIM-1.19.3-win-x64-setup.exe'), 'exe');
    writeFileSync(path.join(dir, 'AIM-1.19.3-win-x64.zip'), '');
    assert.deepEqual(checkOutputs(dir, VERSION), ['AIM-1.19.3-win-x64.zip is empty or not a file']);
    writeFileSync(path.join(dir, 'AIM-1.19.3-win-x64.zip'), 'zip');
    assert.deepEqual(checkOutputs(dir, VERSION), []);
  });
});

describe('the packager\'s command', () => {
  it('runs the packager\'s own program with Node (an absolute path), the configuration, Windows x64 only and nothing published', () => {
    const args = packagerArgs({ cli: '/x/cli.js', dirOnly: false });
    assert.equal(args[0], process.execPath);
    assert.ok(path.isAbsolute(args[0]));
    assert.deepEqual(args.slice(1), ['/x/cli.js', '--config', CONFIG_FILE, '--win', '--x64', '--publish', 'never']);
    assert.deepEqual(packagerArgs({ cli: '/x/cli.js', dirOnly: true }).slice(-1), ['--dir']);
  });

  it('finds the installed packager\'s command file from the desktop app\'s folder', () => {
    const cli = packagerCli();
    assert.ok(path.isAbsolute(cli) && cli.endsWith('cli.js') && existsSync(cli), cli);
  });
});

describe('the output folder', () => {
  it('is emptied inside this repository\'s dist, and nowhere else', () => {
    const root = path.join(dir, 'repo');
    put(path.join(root, 'dist', 'desktop', 'old.txt'));
    clearOutput(path.join(root, 'dist', 'desktop'), root);
    assert.equal(existsSync(path.join(root, 'dist', 'desktop')), false);
    for (const outside of [root, path.join(root, 'dist'), path.join(root, 'apps'), dir, path.parse(dir).root]) {
      assert.throws(() => clearOutput(outside, root), /not a folder inside this repository's dist/, outside);
    }
  });
});

describe('the build', () => {
  /** A stand-in repo with a package.json and a fake packager that makes an unpacked app (and the two outputs) when its command line is run. */
  function world({ makeFails = false, break: breakIt, outputs = true, tools = true } = {}) {
    const root = path.join(dir, 'repo');
    put(path.join(root, 'package.json'), JSON.stringify({ name: 'aim', version: VERSION }));
    put(path.join(root, 'dist', 'desktop', 'stale-from-an-older-build.txt'));
    const calls = [];
    const run = async (argv, { cwd, env }) => {
      calls.push({ argv, cwd, env });
      if (argv[0] === process.execPath) {
        if (makeFails) return 1;
        const appDir = path.join(root, 'dist', 'desktop', 'win-unpacked');
        makeApp(appDir);
        breakIt?.(appDir);
        if (outputs) {
          put(path.join(root, 'dist', 'desktop', `AIM-${VERSION}-win-x64-setup.exe`), 'installer');
          put(path.join(root, 'dist', 'desktop', `AIM-${VERSION}-win-x64.zip`), 'zip');
        }
      }
      return 0;
    };
    const lines = [];
    const steps = [];
    const input = {
      root,
      app: path.join(root, 'apps', 'desktop'),
      cli: path.join(root, 'cli.js'),
      outDir: path.join(root, 'dist', 'desktop'),
      serverDir: path.join(root, 'dist', 'desktop-aim'),
      run,
      makeIcons: async () => steps.push('icons'),
      checkDownloads: async () => [],
      checkInputs: () => [],
      // The machine's environment is no input of a test: the modules are read with an empty one (a run with AIM_BUNDLED_TOOLS_DIR set must give the same answers).
      checkModules: (appDir) => nativeModuleProblems({ appDir, root, manifest: loadManifest(), key: 'win32-x64', env: {}, label: 'resources/aim/' }),
      makeServer: async ({ out }) => {
        steps.push(`server:${path.basename(out)}`);
        if (tools) put(path.join(out, 'tools', 'win32-x64', 'ffmpeg', 'bin', 'ffmpeg.exe'));
      },
      log: (line) => lines.push(line),
    };
    return { input, calls, lines, steps, root };
  }

  it('makes the icons, the shell, the server folder with Node, then runs the packager from the desktop app\'s folder, and checks the layout', async () => {
    const { input, calls, steps, root, lines } = world();
    const made = await buildDesktop({ ...input, options: { dirOnly: false, target: 'win', arch: 'x64' } });
    assert.deepEqual(steps, ['icons', 'server:desktop-aim']);
    assert.deepEqual(calls.map((c) => c.argv.slice(0, 5)), [
      ['corepack', 'pnpm', '--filter', '@aim/desktop', 'build'],
      [process.execPath, path.join(root, 'cli.js'), '--config', CONFIG_FILE, '--win'],
    ]);
    assert.equal(calls[0].cwd, root);
    assert.equal(calls[1].cwd, path.join(root, 'apps', 'desktop'));
    assert.deepEqual(calls[1].argv.slice(5), ['--x64', '--publish', 'never']);
    assert.deepEqual(calls[0].env, {}, 'the build of the shell is run as it is');
    assert.deepEqual(calls[1].env, { NO_UPDATE_NOTIFIER: '1', ELECTRON_DOWNLOAD_CACHE_MODE: '0' }, 'without --fetch the packager asks no registry and reads its cache');
    assert.equal(existsSync(path.join(root, 'dist', 'desktop', 'stale-from-an-older-build.txt')), false, 'an older build\'s files are cleared first');
    assert.equal(made.version, VERSION);
    assert.equal(made.installer, path.join(root, 'dist', 'desktop', 'AIM-1.19.3-win-x64-setup.exe'));
    assert.equal(made.zip, path.join(root, 'dist', 'desktop', 'AIM-1.19.3-win-x64.zip'));
    assert.ok(lines.some((l) => /the layout is right/.test(l)));
  });

  it('runs the packager with the update check off and, only with --fetch, the cache mode left as the environment has it', async () => {
    const fetching = world();
    await buildDesktop({ ...fetching.input, options: { dirOnly: false, target: 'win', arch: 'x64', fetch: true } });
    assert.deepEqual(fetching.calls[1].env, { NO_UPDATE_NOTIFIER: '1' });
    const plain = world();
    await buildDesktop({ ...plain.input, options: { dirOnly: true, target: 'win', arch: 'x64', fetch: false } });
    assert.deepEqual(plain.calls[1].env, { NO_UPDATE_NOTIFIER: '1', ELECTRON_DOWNLOAD_CACHE_MODE: '0' });
  });

  it('with --dir stops at the unpacked app: the packager is asked for the directory only, and no installer or zip is needed', async () => {
    const { input, calls } = world({ outputs: false });
    const made = await buildDesktop({ ...input, options: { dirOnly: true, target: 'win', arch: 'x64' } });
    assert.equal(calls[1].argv.at(-1), '--dir');
    assert.equal(made.installer, undefined);
    assert.equal(made.zip, undefined);
    assert.equal(path.basename(made.unpacked), 'win-unpacked');
  });

  it('fails the build when the layout is wrong, saying each problem', async () => {
    const { input } = world({ break: (appDir) => rmSync(path.join(appDir, 'resources', 'aim', 'node', 'node.exe')) });
    await assert.rejects(buildDesktop({ ...input, options: { dirOnly: true, target: 'win', arch: 'x64' } }), /the build is wrong \(1 problem\(s\)\):\n {2}resources\/aim\/node\/node\.exe is missing/);
  });

  describe('the native modules of resources/aim are read again in the folder that ships (Jenkins build 22)', () => {
    const MODULE = ['web', 'node_modules', '@node-rs', 'argon2-win32-x64-msvc', 'argon2.win32-x64-msvc.node'];
    /** The password module as the real one imports: the two Visual C++ runtime files, which a PC with nothing but Windows lacks. */
    const putModule = (appDir, { beside = [] } = {}) => {
      const file = path.join(appDir, 'resources', 'aim', ...MODULE);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, peBytes({ imports: ['KERNEL32.dll', 'VCRUNTIME140.dll', 'VCRUNTIME140_1.dll'] }));
      for (const name of beside) writeFileSync(path.join(path.dirname(file), name), peBytes({ imports: ['KERNEL32.dll'] }));
    };
    const options = { dirOnly: true, target: 'win', arch: 'x64' };

    it('refuses to finish a build whose module cannot load, with the sentence, and never says the layout is right', async () => {
      const { input, lines } = world({ break: (appDir) => putModule(appDir) });
      await assert.rejects(buildDesktop({ ...input, options }), (error) => {
        assert.match(error.message, /^the build is wrong \(1 problem\(s\)\):\n {2}resources\/aim\/web\/node_modules\/@node-rs\/argon2-win32-x64-msvc\/argon2\.win32-x64-msvc\.node needs VCRUNTIME140\.dll, VCRUNTIME140_1\.dll, which are neither beside it nor among Windows' own DLLs: on a PC that does not have them the module cannot be loaded, so AIM's web would not answer and the app would show its failure page\. /);
        assert.match(error.message, /To have them: run corepack pnpm tools:fetch\.$/);
        return true;
      });
      assert.equal(lines.some((l) => l.includes('the layout is right')), false);
    });

    it('says how many modules it read when they all meet their imports, and keeps the layout line that the smoke reads', async () => {
      const { input, lines } = world({ break: (appDir) => putModule(appDir, { beside: ['vcruntime140.dll', 'VCRUNTIME140_1.DLL'] }) });
      await buildDesktop({ ...input, options });
      assert.ok(lines.includes('build-desktop: the native modules of resources/aim meet their imports (1 native module read)'), lines.join('\n'));
      assert.deepEqual(buildProblems(lines.join('\n')), [], 'the line of the layout is the one buildProblems asks for');
    });

    it('gives the same answer whatever the machine\'s environment holds: the test injects its own, and a hostile AIM_BUNDLED_TOOLS_DIR changes nothing', async () => {
      const before = process.env.AIM_BUNDLED_TOOLS_DIR;
      process.env.AIM_BUNDLED_TOOLS_DIR = path.join(dir, 'hostile', 'tools');
      try {
        const { input } = world({ break: (appDir) => putModule(appDir) });
        await assert.rejects(buildDesktop({ ...input, options }), /To have them: run corepack pnpm tools:fetch\.$/);
      } finally {
        if (before === undefined) delete process.env.AIM_BUNDLED_TOOLS_DIR;
        else process.env.AIM_BUNDLED_TOOLS_DIR = before;
      }
    });

    it('the default reader of the real build takes the environment it is given (the process\'s own when none is), and the key of the build\'s architecture', async () => {
      const appDir = path.join(dir, 'app');
      putModule(appDir);
      const hostile = path.join(dir, 'hostile', 'tools');
      const given = await modulesCheck({ root: dir, arch: 'x64', env: { AIM_BUNDLED_TOOLS_DIR: hostile } })(path.join(appDir, 'resources', 'aim'));
      assert.equal(given.modules, 1);
      assert.match(given.problems[0], /^resources\/aim\/web\/node_modules\/@node-rs\/argon2-win32-x64-msvc\/argon2\.win32-x64-msvc\.node needs /);
      assert.ok(given.problems[0].endsWith(`run corepack pnpm tools:fetch --to=${hostile.split(path.sep).join('/')}.`), given.problems[0]);
      const before = process.env.AIM_BUNDLED_TOOLS_DIR;
      process.env.AIM_BUNDLED_TOOLS_DIR = hostile;
      try {
        const own = await modulesCheck({ root: dir, arch: 'x64' })(path.join(appDir, 'resources', 'aim'));
        assert.ok(own.problems[0].endsWith(`--to=${hostile.split(path.sep).join('/')}.`), own.problems[0]);
      } finally {
        if (before === undefined) delete process.env.AIM_BUNDLED_TOOLS_DIR;
        else process.env.AIM_BUNDLED_TOOLS_DIR = before;
      }
    });

    it('a folder with no native module says so in the same line', async () => {
      const { input, lines } = world();
      await buildDesktop({ ...input, options });
      assert.ok(lines.includes('build-desktop: the native modules of resources/aim meet their imports (0 native modules read)'), lines.join('\n'));
    });
  });


  it('fails the build when the installer or the zip was not made', async () => {
    const { input } = world({ outputs: false });
    await assert.rejects(buildDesktop({ ...input, options: { dirOnly: false, target: 'win', arch: 'x64' } }), (error) => error.message.includes('AIM-1.19.3-win-x64-setup.exe was not made'));
  });

  it('stops before the icons, the shell and the server folder when Node or the tools cannot be found, naming each problem', async () => {
    const { input, calls, steps } = world();
    await assert.rejects(
      buildDesktop({ ...input, checkInputs: () => ['Node 24.22.3 is not fetched', 'the tools this build ships are not all fetched: ffmpeg not found in X'], options: { dirOnly: true, target: 'win', arch: 'x64' } }),
      /the server folder cannot be made, so nothing is built:\n {2}Node 24\.22\.3 is not fetched\n {2}the tools this build ships are not all fetched: ffmpeg not found in X/,
    );
    assert.deepEqual(steps, []);
    assert.deepEqual(calls, []);
  });

  it('asks the server folder to take its tools from where Node is taken from', async () => {
    const { input } = world();
    const seen = [];
    await buildDesktop({ ...input, makeServer: async (request) => seen.push(request), options: { dirOnly: true, target: 'win', arch: 'x64' } }).catch(() => undefined);
    assert.equal(seen.length, 1, 'the server folder is made through the given function');
    const source = readFileSync(path.join(ROOT, 'scripts', 'build-desktop.mjs'), 'utf8');
    // The platform and the architecture are the options' (Windows x64 by default): the literal of the first version, generalised for the Linux target.
    assert.ok(source.includes('buildApp({ root, out, withNode: true, toolsFromFetchedDir: true, platform: PLATFORM_OF[options.target], arch: options.arch })'));
    assert.ok(source.includes("const PLATFORM_OF = { win: 'win32', linux: 'linux' };"));
  });

  it('fails before the packager and its slow compression when the server folder has no tools, naming the command that fetches them', async () => {
    const { input, calls } = world({ tools: false });
    await assert.rejects(buildDesktop({ ...input, options: { dirOnly: false, target: 'win', arch: 'x64' } }), /the packager is not run: .*has no tools folder \(tools\/win32-x64\).*corepack pnpm tools:fetch/);
    assert.deepEqual(calls.map((c) => c.argv[0]), ['corepack'], 'only the shell was built');
  });

  it('fails the build when the packager exits non-zero', async () => {
    const { input } = world({ makeFails: true });
    await assert.rejects(buildDesktop({ ...input, options: { dirOnly: false, target: 'win', arch: 'x64' } }), /electron-builder .* exited with 1/);
  });
});

describe('what the server folder needs, asked before anything is built', () => {
  const KEY = 'win32-x64';
  const manifest = {
    platforms: { [KEY]: { node: { provides: ['node'], version: '24.9.9', kind: 'zip', sha256: 'ab'.repeat(32), files: [{ from: 'n/node.exe', to: 'node.exe' }] }, tools: { rclone: { provides: ['rclone'], version: '1', kind: 'zip', ships: true } } } },
  };

  it('finds nothing wrong when Node and every shipped tool are fetched where the variable names', () => {
    const base = path.join(dir, 'fetched');
    put(path.join(base, 'node', 'node.exe'), 'N');
    put(path.join(base, 'node', '.aim-tool.json'), JSON.stringify({ tool: 'node', version: '24.9.9', sha256: 'ab'.repeat(32) }));
    put(path.join(base, 'rclone', '.aim-tool.json'), '{}');
    assert.deepEqual(serverInputProblems({ root: path.join(dir, 'no-vendor'), manifest, env: { AIM_BUNDLED_TOOLS_DIR: base } }), []);
  });

  it('says what is missing, Node with its fetch command and the tools with where it looked', () => {
    const problems = serverInputProblems({ root: path.join(dir, 'no-vendor'), manifest, env: {} });
    assert.equal(problems.length, 2);
    assert.match(problems[0], /Node 24\.9\.9 is not fetched.*fetch it with: corepack pnpm tools:fetch --only=node/);
    assert.match(problems[1], /the tools this build ships are not all fetched: rclone not found in this checkout's own .*set AIM_BUNDLED_TOOLS_DIR/);
  });
});

// ── The Linux app (Task 231) ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** An unpacked Linux app that is right, made on any machine: no link, and no execute bit (the checks that need them are the Linux-only cases below; `modes: false` says so here). */
function makeLinuxApp(appDir, { version = VERSION, archive = REQUIRED_IN_ARCHIVE, key = 'linux-x64' } = {}) {
  for (const file of REQUIRED_FILES_LINUX) put(path.join(appDir, ...file.split('/')));
  writeFileSync(path.join(appDir, 'resources', 'app.asar'), makeAsar(archive));
  writeFileSync(path.join(appDir, 'resources', 'aim', 'VERSION'), `${version}\n`);
  put(path.join(appDir, 'resources', 'aim', 'tools', key, 'ffmpeg', 'bin', 'ffmpeg'));
}
const linuxLayout = (appDir, extra = {}) => checkLayout(appDir, { version: VERSION, target: 'linux', modes: false, ...extra });

describe('the layout check of an unpacked Linux app', () => {
  it('finds nothing wrong with an app that has everything, for x64 and for arm64', () => {
    const x64 = path.join(dir, 'linux-unpacked');
    makeLinuxApp(x64);
    assert.deepEqual(linuxLayout(x64), []);
    const arm64 = path.join(dir, 'linux-arm64-unpacked');
    makeLinuxApp(arm64, { key: 'linux-arm64' });
    assert.deepEqual(linuxLayout(arm64, { arch: 'arm64' }), []);
    assert.match(linuxLayout(arm64).join('\n'), /resources\/aim has no tools folder \(tools\/linux-x64\)/, 'the tools folder is the target\'s own');
  });

  it('needs each file of the list, and no file of the Windows app: the program aim, chrome-sandbox, both licence files, the notice, the licence, the PNG icons, the shell\'s archive, the server folder with node/bin/node', () => {
    assert.deepEqual(
      REQUIRED_FILES_LINUX.filter((file) => /\.(exe|ico)$/.test(file)),
      [],
    );
    for (const wanted of ['aim', 'chrome-sandbox', 'LICENSE.electron.txt', 'LICENSES.chromium.html', 'resources/app.asar', 'resources/icons/icon.png', 'resources/icons/icon-unread.png', 'resources/aim/node/bin/node', 'resources/aim/node/LICENSE', 'resources/aim/VERSION']) {
      assert.ok(REQUIRED_FILES_LINUX.includes(wanted), wanted);
    }
    for (const file of REQUIRED_FILES_LINUX) {
      const appDir = path.join(dir, file.replaceAll('/', '_'));
      makeLinuxApp(appDir);
      rmSync(path.join(appDir, ...file.split('/')));
      assert.deepEqual(linuxLayout(appDir), [`${file} is missing`], file);
    }
  });

  it('needs the tools folder to hold a tool, the VERSION to be the release\'s and the shell\'s archive to hold the shell, as the Windows check does', () => {
    const empty = path.join(dir, 'empty-tools');
    makeLinuxApp(empty);
    rmSync(path.join(empty, 'resources', 'aim', 'tools', 'linux-x64', 'ffmpeg'), { recursive: true });
    assert.match(linuxLayout(empty).join('\n'), /resources\/aim: tools\/linux-x64 is empty/);
    const old = path.join(dir, 'old');
    makeLinuxApp(old, { version: '1.18.6' });
    assert.deepEqual(linuxLayout(old), ['resources/aim/VERSION says 1.18.6, not 1.19.3']);
    const broken = path.join(dir, 'broken-archive');
    makeLinuxApp(broken, { archive: REQUIRED_IN_ARCHIVE.filter((name) => name !== 'dist/preload.cjs') });
    assert.deepEqual(linuxLayout(broken), ["resources/app.asar: the shell's archive holds no dist/preload.cjs"]);
    const loose = path.join(dir, 'loose');
    makeLinuxApp(loose);
    put(path.join(loose, 'resources', 'app', 'main.js'));
    assert.deepEqual(linuxLayout(loose), ['resources/app exists beside the archive: the app is the archive only']);
  });

  it('is the Windows check for the Windows target: the Linux list is not asked of it, and the sentence for a link is unchanged', () => {
    const appDir = path.join(dir, 'win-unpacked');
    makeApp(appDir);
    assert.deepEqual(checkLayout(appDir, { version: VERSION }), []);
    assert.deepEqual(checkLayout(appDir, { version: VERSION, target: 'win', arch: 'x64' }), []);
    const text = readFileSync(path.join(ROOT, 'scripts', 'build-desktop.mjs'), 'utf8');
    assert.ok(text.includes('is a symbolic link or junction: the app holds copies only`'));
    assert.ok(text.includes("the layout is right (${REQUIRED_FILES.length} files, the shell's archive, the tools, no link)"), 'the line the app smoke matches');
  });
});

const NOT_LINUX = process.platform !== 'linux' && 'Linux only: real relative symbolic links need a privilege on Windows, and an execute bit has no meaning there (the rest of the Linux check runs on every machine over made-up trees)';

describe('the layout check of an unpacked Linux app: links and execute bits (Task 231)', { skip: NOT_LINUX }, () => {
  /** The unpacked app with a Debian-style tool (Hugin's set) whose library carries a relative link, and every program with its execute bit. */
  function appWithTool(appDir) {
    makeLinuxApp(appDir);
    for (const file of ['aim', 'chrome-sandbox', 'resources/aim/node/bin/node']) chmodSync(path.join(appDir, ...file.split('/')), 0o755);
    const lib = path.join(appDir, 'resources', 'aim', 'tools', 'linux-x64', 'hugin', 'usr', 'lib');
    put(path.join(lib, 'libfoo.so.1.2.3'));
    symlinkSync('libfoo.so.1.2.3', path.join(lib, 'libfoo.so.1'));
    return appDir;
  }

  it('finds nothing wrong with a tool\'s own relative link (Hugin\'s Debian libraries) and every program executable', () => {
    assert.deepEqual(checkLayout(appWithTool(path.join(dir, 'ok')), { version: VERSION, target: 'linux' }), []);
  });

  it('refuses a link of a tool that leaves its folder, and an absolute one, by the rule build:app applies', () => {
    const appDir = appWithTool(path.join(dir, 'tool-links'));
    const lib = path.join(appDir, 'resources', 'aim', 'tools', 'linux-x64', 'hugin', 'usr', 'lib');
    symlinkSync('../../../ffmpeg/bin/ffmpeg', path.join(lib, 'libout.so'));
    symlinkSync('/usr/lib/libc.so.6', path.join(lib, 'libabs.so'));
    const problems = checkLayout(appDir, { version: VERSION, target: 'linux' });
    assert.equal(problems.length, 2, problems.join('\n'));
    assert.ok(problems.some((p) => p.includes('libout.so')));
    assert.ok(problems.some((p) => p.includes('libabs.so')));
  });

  it('refuses a link anywhere else, naming it: beside the program, in the server folder, in the tools folder but in no tool', () => {
    for (const where of [['libEGL.so'], ['resources', 'aim', 'web', 'link'], ['resources', 'aim', 'tools', 'linux-x64', 'toplink']]) {
      const appDir = appWithTool(path.join(dir, where.join('_')));
      mkdirSync(path.dirname(path.join(appDir, ...where)), { recursive: true });
      symlinkSync('libfoo.so.1', path.join(appDir, ...where));
      const problems = checkLayout(appDir, { version: VERSION, target: 'linux' });
      assert.equal(problems.length, 1, `${where.join('/')}: ${problems.join(' | ')}`);
      assert.ok(problems[0].includes(where.join('/')), problems[0]);
    }
  });

  it('refuses a link AT resources/aim itself (the server folder as a link), naming it', () => {
    const appDir = appWithTool(path.join(dir, 'aim-itself'));
    renameSync(path.join(appDir, 'resources', 'aim'), path.join(appDir, 'resources', 'aim-real'));
    symlinkSync('aim-real', path.join(appDir, 'resources', 'aim'));
    const problems = checkLayout(appDir, { version: VERSION, target: 'linux' });
    assert.ok(problems.some((p) => p.startsWith('resources/aim is a symbolic link outside a bundled tool\'s folder')), problems.join('\n'));
  });

  it('needs an execute bit on the program, the sandbox helper and Node, saying which has none', () => {
    const appDir = appWithTool(path.join(dir, 'modes'));
    chmodSync(path.join(appDir, 'chrome-sandbox'), 0o644);
    chmodSync(path.join(appDir, 'resources', 'aim', 'node', 'bin', 'node'), 0o600);
    assert.deepEqual(checkLayout(appDir, { version: VERSION, target: 'linux' }), ['chrome-sandbox has no execute bit', 'resources/aim/node/bin/node has no execute bit']);
    assert.deepEqual(checkLayout(appDir, { version: VERSION, target: 'linux', modes: false }), [], 'the modes are asked for unless a test says otherwise');
  });
});

describe('the layout check of an unpacked Linux app: nothing the group or others may write (Task 231)', () => {
  const entry = (file, mode) => ({ path: file, mode });

  it('refuses every entry of the unpacked app that its group or others may write, naming it and its mode, the packager\'s own files and Electron\'s included (it clears nothing: the first real build says what the packager wrote)', () => {
    const appDir = path.join(dir, 'writable-app');
    makeLinuxApp(appDir);
    const found = [entry(path.join(appDir, 'LICENSE.electron.txt'), 0o664), entry(path.join(appDir, 'resources', 'aim', 'web', 'x.js'), 0o666), entry(appDir, 0o775)];
    const problems = checkLayout(appDir, { version: VERSION, target: 'linux', writable: () => found });
    assert.ok(problems.includes('LICENSE.electron.txt is writable by its group or by others (mode 664): the Linux app holds no such entry'), problems.join('\n'));
    assert.ok(problems.includes(`${path.join('resources', 'aim', 'web', 'x.js')} is writable by its group or by others (mode 666): the Linux app holds no such entry`));
    assert.ok(problems.includes('the app\'s own folder is writable by its group or by others (mode 775): the Linux app holds no such entry'));
  });

  it('names the first ten and counts the rest, so that a whole tree of them is one readable sentence', () => {
    const appDir = path.join(dir, 'many-app');
    makeLinuxApp(appDir);
    const found = Array.from({ length: 25 }, (_, n) => entry(path.join(appDir, 'resources', 'aim', 'web', `f${n}.js`), 0o664));
    const problems = checkLayout(appDir, { version: VERSION, target: 'linux', writable: () => found }).filter((p) => p.includes('writable'));
    assert.equal(problems.length, 11);
    assert.equal(problems.at(-1), 'and 15 more entries are writable by their group or by others');
  });

  it('is not asked on a machine whose file system keeps no modes (modes: false), and not for Windows', () => {
    const appDir = path.join(dir, 'no-modes-app');
    makeLinuxApp(appDir);
    const refuses = () => [entry(path.join(appDir, 'x'), 0o666)];
    assert.deepEqual(checkLayout(appDir, { version: VERSION, target: 'linux', modes: false, writable: refuses }), []);
    assert.ok(!checkLayout(appDir, { version: VERSION, target: 'win', writable: refuses }).some((p) => p.includes('writable')));
  });

  it('finds a real 664 file, a 666 file and a 775 folder in a real Linux tree, and nothing in one that was cleared (the real walk)', { skip: NOT_LINUX }, () => {
    const appDir = path.join(dir, 'real-writable');
    makeLinuxApp(appDir);
    for (const file of ['aim', 'chrome-sandbox', 'resources/aim/node/bin/node']) chmodSync(path.join(appDir, ...file.split('/')), 0o755);
    chmodSync(path.join(appDir, 'LICENSE.electron.txt'), 0o664);
    chmodSync(path.join(appDir, 'resources', 'THIRD-PARTY-NOTICES.md'), 0o666);
    chmodSync(path.join(appDir, 'resources', 'aim'), 0o775);
    const problems = checkLayout(appDir, { version: VERSION, target: 'linux' });
    assert.deepEqual(problems, [
      'LICENSE.electron.txt is writable by its group or by others (mode 664): the Linux app holds no such entry',
      `${path.join('resources', 'aim')} is writable by its group or by others (mode 775): the Linux app holds no such entry`,
      `${path.join('resources', 'THIRD-PARTY-NOTICES.md')} is writable by its group or by others (mode 666): the Linux app holds no such entry`,
    ]);
    chmodSync(path.join(appDir, 'LICENSE.electron.txt'), 0o644);
    chmodSync(path.join(appDir, 'resources', 'THIRD-PARTY-NOTICES.md'), 0o644);
    chmodSync(path.join(appDir, 'resources', 'aim'), 0o755);
    assert.deepEqual(checkLayout(appDir, { version: VERSION, target: 'linux' }), []);
  });
});

describe('the outputs of a full Linux build', () => {
  it('are the .deb, a non-empty file', () => {
    assert.deepEqual(checkOutputs(dir, VERSION, { target: 'linux' }), ['aim_1.19.3_amd64.deb was not made']);
    writeFileSync(path.join(dir, 'aim_1.19.3_amd64.deb'), '');
    assert.deepEqual(checkOutputs(dir, VERSION, { target: 'linux' }), ['aim_1.19.3_amd64.deb is empty or not a file']);
    writeFileSync(path.join(dir, 'aim_1.19.3_amd64.deb'), 'deb');
    assert.deepEqual(checkOutputs(dir, VERSION, { target: 'linux' }), []);
    assert.deepEqual(checkOutputs(dir, VERSION, { target: 'linux', arch: 'arm64' }), ['aim_1.19.3_arm64.deb was not made']);
    assert.deepEqual(checkOutputs(dir, VERSION), ['AIM-1.19.3-win-x64-setup.exe was not made', 'AIM-1.19.3-win-x64.zip was not made'], 'Windows is unchanged');
  });
});

describe('the packager\'s command and environment for Linux', () => {
  it('names the Linux configuration file for the Linux target and the Windows one for Windows (the Windows metadata has no homepage: the installer would write it into its uninstall entry)', () => {
    assert.equal(path.basename(CONFIG_FILE), 'electron-builder.config.mjs');
    assert.equal(path.basename(LINUX_CONFIG_FILE), 'electron-builder.linux.config.mjs');
    assert.equal(path.dirname(LINUX_CONFIG_FILE), path.dirname(CONFIG_FILE));
    assert.equal(packagerArgs({ cli: '/x/cli.js', target: 'linux' })[3], LINUX_CONFIG_FILE);
    assert.equal(packagerArgs({ cli: '/x/cli.js', target: 'win' })[3], CONFIG_FILE);
  });

  it('runs the packager with --linux and the architecture, never a Windows flag', () => {
    assert.deepEqual(packagerArgs({ cli: '/x/cli.js', dirOnly: false, target: 'linux', arch: 'x64' }).slice(1), ['/x/cli.js', '--config', LINUX_CONFIG_FILE, '--linux', '--x64', '--publish', 'never']);
    assert.deepEqual(packagerArgs({ cli: '/x/cli.js', dirOnly: true, target: 'linux', arch: 'arm64' }).slice(1), ['/x/cli.js', '--config', LINUX_CONFIG_FILE, '--linux', '--arm64', '--publish', 'never', '--dir']);
    assert.deepEqual(packagerArgs({ cli: '/x/cli.js', dirOnly: false }).slice(1), ['/x/cli.js', '--config', CONFIG_FILE, '--win', '--x64', '--publish', 'never'], 'Windows x64 by default');
  });

  it('lays over the packager\'s environment every build-number variable as undefined for Linux (a child\'s environment leaves out an undefined value), and nothing of the kind for Windows', () => {
    assert.deepEqual(BUILD_NUMBER_VARIABLES.toSorted(), ['APPVEYOR_BUILD_NUMBER', 'BUILD_BUILDNUMBER', 'BUILD_NUMBER', 'CIRCLE_BUILD_NUM', 'CI_PIPELINE_IID', 'TRAVIS_BUILD_NUMBER']);
    const linux = packagerEnv({ fetch: false, target: 'linux' });
    assert.deepEqual(Object.keys(linux).toSorted(), ['ELECTRON_DOWNLOAD_CACHE_MODE', 'NO_UPDATE_NOTIFIER', ...BUILD_NUMBER_VARIABLES].toSorted());
    for (const name of BUILD_NUMBER_VARIABLES) assert.ok(name in linux && linux[name] === undefined, name);
    assert.equal(linux.NO_UPDATE_NOTIFIER, '1');
    assert.equal(linux.ELECTRON_DOWNLOAD_CACHE_MODE, '0');
    assert.deepEqual(Object.keys(packagerEnv({ fetch: true, target: 'linux' })).toSorted(), ['NO_UPDATE_NOTIFIER', ...BUILD_NUMBER_VARIABLES].toSorted());
    assert.deepEqual(packagerEnv({ fetch: false, target: 'win' }), { NO_UPDATE_NOTIFIER: '1', ELECTRON_DOWNLOAD_CACHE_MODE: '0' });
    assert.deepEqual(packagerEnv({ fetch: true }), { NO_UPDATE_NOTIFIER: '1' });
  });

  it('really takes them out of a child process that is started the way the packager is (realRun: the environment laid over this process\'s own)', async () => {
    const script = path.join(dir, 'show-env.cjs');
    const out = path.join(dir, 'env.json');
    writeFileSync(script, `require('node:fs').writeFileSync(process.argv[2], JSON.stringify(Object.keys(process.env).filter((name) => /BUILD_?NUM|PIPELINE_IID|^NO_UPDATE_NOTIFIER$/.test(name)).sort()));`);
    const before = Object.fromEntries(BUILD_NUMBER_VARIABLES.map((name) => [name, process.env[name]]));
    for (const name of BUILD_NUMBER_VARIABLES) process.env[name] = '7';
    try {
      assert.equal(await realRun([process.execPath, script, out], { cwd: dir, env: packagerEnv({ fetch: true, target: 'linux' }) }), 0);
      assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), ['NO_UPDATE_NOTIFIER'], 'the Linux packager sees none of the six');
      assert.equal(await realRun([process.execPath, script, out], { cwd: dir, env: packagerEnv({ fetch: true, target: 'win' }) }), 0);
      assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), ['NO_UPDATE_NOTIFIER', ...BUILD_NUMBER_VARIABLES].toSorted(), 'the Windows packager keeps them');
    } finally {
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe('the Linux build, with fake steps', () => {
  /** A stand-in repo and a fake packager that makes the unpacked Linux app (and the .deb) when its command line is run. */
  function linuxWorld({ arch = 'x64', outputs = true, tools = true, makeFails = false } = {}) {
    const root = path.join(dir, 'repo');
    put(path.join(root, 'package.json'), JSON.stringify({ name: 'aim', version: VERSION }));
    put(path.join(root, 'dist', 'desktop', 'stale-from-an-older-build.txt'));
    const unpackedName = arch === 'x64' ? 'linux-unpacked' : 'linux-arm64-unpacked';
    const calls = [];
    const run = async (argv, { cwd, env }) => {
      calls.push({ argv, cwd, env });
      if (argv[0] !== process.execPath) return 0;
      if (makeFails) return 1;
      makeLinuxApp(path.join(root, 'dist', 'desktop', unpackedName), { key: `linux-${arch}` });
      if (outputs) put(path.join(root, 'dist', 'desktop', `aim_${VERSION}_${arch === 'x64' ? 'amd64' : 'arm64'}.deb`), 'deb');
      return 0;
    };
    const lines = [];
    const steps = [];
    const input = {
      root,
      app: path.join(root, 'apps', 'desktop'),
      cli: path.join(root, 'cli.js'),
      outDir: path.join(root, 'dist', 'desktop'),
      serverDir: path.join(root, 'dist', 'desktop-aim'),
      run,
      modes: false,
      makeIcons: async () => steps.push('icons'),
      checkDownloads: async () => [],
      checkInputs: () => [],
      checkSystem: () => [],
      makeServer: async ({ out }) => {
        steps.push(`server:${path.basename(out)}`);
        if (tools) put(path.join(out, 'tools', `linux-${arch}`, 'ffmpeg', 'bin', 'ffmpeg'));
      },
      log: (line) => lines.push(line),
    };
    return { input, calls, lines, steps, root };
  }

  it('makes the icons, the shell, the server folder, then runs the packager for Linux from the desktop app\'s folder, checks the Linux layout and reports the .deb', async () => {
    const { input, calls, steps, root, lines } = linuxWorld();
    const made = await buildDesktop({ ...input, options: { dirOnly: false, target: 'linux', arch: 'x64', fetch: false } });
    assert.deepEqual(steps, ['icons', 'server:desktop-aim']);
    assert.deepEqual(calls.map((c) => c.argv.slice(0, 5)), [['corepack', 'pnpm', '--filter', '@aim/desktop', 'build'], [process.execPath, path.join(root, 'cli.js'), '--config', LINUX_CONFIG_FILE, '--linux']]);
    assert.deepEqual(calls[1].argv.slice(5), ['--x64', '--publish', 'never']);
    assert.equal(calls[1].cwd, path.join(root, 'apps', 'desktop'));
    assert.deepEqual(Object.keys(calls[1].env).toSorted(), ['ELECTRON_DOWNLOAD_CACHE_MODE', 'NO_UPDATE_NOTIFIER', ...BUILD_NUMBER_VARIABLES].toSorted());
    assert.deepEqual(calls[0].env, {});
    assert.equal(existsSync(path.join(root, 'dist', 'desktop', 'stale-from-an-older-build.txt')), false);
    assert.equal(made.version, VERSION);
    assert.equal(made.unpacked, path.join(root, 'dist', 'desktop', 'linux-unpacked'));
    assert.equal(made.deb, path.join(root, 'dist', 'desktop', 'aim_1.19.3_amd64.deb'));
    assert.equal(made.installer, undefined);
    assert.equal(made.zip, undefined);
    assert.ok(lines.includes(`build-desktop: the layout is right (${REQUIRED_FILES_LINUX.length} files, the shell's archive, the tools, links only inside a tool's folder)`), lines.join('\n'));
    assert.ok(lines.some((l) => l.startsWith(`build-desktop: ${made.deb} (`)));
    assert.ok(lines[0].includes('AIM 1.19.3, linux x64'));
  });

  it('reads no native module of the unpacked app (the reading of PE imports is the Windows build\'s alone), and says nothing of any', async () => {
    const { input, lines } = linuxWorld();
    const read = [];
    await buildDesktop({ ...input, checkModules: (appDir) => { read.push(appDir); return Promise.reject(new Error('a PE read was asked for on a Linux build')); }, options: { dirOnly: false, target: 'linux', arch: 'x64', fetch: false } });
    assert.deepEqual(read, []);
    assert.equal(lines.some((l) => l.includes('native modules')), false, lines.join('\n'));
    // The default reader is not the one a Linux build uses either: a build with no injected reader passes without reading the app's folder for PE images.
    const plain = linuxWorld({ arch: 'arm64' });
    await buildDesktop({ ...plain.input, options: { dirOnly: false, target: 'linux', arch: 'arm64', fetch: false } });
    assert.equal(plain.lines.some((l) => l.includes('native modules')), false);
  });

  it('builds the arm64 app into linux-arm64-unpacked with --arm64, and with --dir makes no package', async () => {
    const { input, calls } = linuxWorld({ arch: 'arm64', outputs: false });
    const made = await buildDesktop({ ...input, options: { dirOnly: true, target: 'linux', arch: 'arm64', fetch: true } });
    assert.deepEqual(calls[1].argv.slice(4), ['--linux', '--arm64', '--publish', 'never', '--dir']);
    assert.equal(path.basename(made.unpacked), 'linux-arm64-unpacked');
    assert.equal(made.deb, undefined);
    assert.equal(Object.keys(calls[1].env).includes('NO_UPDATE_NOTIFIER') && !('ELECTRON_DOWNLOAD_CACHE_MODE' in calls[1].env), true, 'with --fetch the cache mode is left as the environment has it');
  });

  it('fails the build when the .deb was not made or the layout is wrong, saying each problem', async () => {
    const missingDeb = linuxWorld({ outputs: false });
    await assert.rejects(buildDesktop({ ...missingDeb.input, options: { dirOnly: false, target: 'linux', arch: 'x64' } }), (error) => error.message.includes('aim_1.19.3_amd64.deb was not made'));
    const wrong = linuxWorld();
    const run = async (argv, request) => {
      const code = await wrong.input.run(argv, request);
      if (argv[0] === process.execPath) rmSync(path.join(wrong.root, 'dist', 'desktop', 'linux-unpacked', 'chrome-sandbox'));
      return code;
    };
    await assert.rejects(buildDesktop({ ...wrong.input, run, options: { dirOnly: true, target: 'linux', arch: 'x64' } }), /the build is wrong \(1 problem\(s\)\):\n {2}chrome-sandbox is missing/);
  });

  it('stops before anything is built when the machine lacks ar or xz, naming the Debian packages (only for a package, not for --dir)', async () => {
    const lacking = linuxWorld();
    await assert.rejects(buildDesktop({ ...lacking.input, checkSystem: () => ['a .deb is made with the system\'s ar and xz, which are not installed (Debian packages binutils and xz-utils)'], options: { dirOnly: false, target: 'linux', arch: 'x64' } }), /this machine cannot make the package, so nothing is built:\n {2}a \.deb is made with the system's ar and xz.*binutils and xz-utils/);
    assert.deepEqual(lacking.steps, []);
    assert.deepEqual(lacking.calls, []);
  });

  it('does not ask for the system tools of a .deb for --dir or for Windows (the default check is the real one: it is asked only for a Linux package)', async () => {
    const { input } = linuxWorld({ outputs: false });
    const { checkSystem: ignored, ...withoutSeam } = input;
    assert.equal(typeof ignored, 'function');
    const made = await buildDesktop({ ...withoutSeam, options: { dirOnly: true, target: 'linux', arch: 'x64' } });
    assert.equal(path.basename(made.unpacked), 'linux-unpacked', 'a --dir build on this machine needs neither ar nor xz');
  });

  it('asks the downloads check for the full set for a package and Electron alone for --dir, and its advice repeats the options (target, arch, --dir, --from)', async () => {
    const checks = [];
    const { input } = linuxWorld();
    const request = { label: 'fpm', file: '/cache/fpm@2.1.4/fpm.7z', why: 'is not there' };
    const attempt = (options) => buildDesktop({ ...input, checkDownloads: async (asked) => { checks.push(asked); return [request]; }, options });
    await assert.rejects(attempt({ dirOnly: false, target: 'linux', arch: 'x64', fetch: false }), /corepack pnpm build:desktop --target=linux --arch=x64 --fetch \(/);
    await assert.rejects(attempt({ dirOnly: true, target: 'linux', arch: 'arm64', fetch: false, from: '/arm 64/server' }), /corepack pnpm build:desktop --target=linux --arch=arm64 --dir "--from=\/arm 64\/server" --fetch \(/);
    assert.deepEqual(checks, [{ full: true }, { full: false }]);
  });

  it('checks the server folder and stops before the packager when it has no tools for the target', async () => {
    const { input, calls } = linuxWorld({ tools: false });
    await assert.rejects(buildDesktop({ ...input, options: { dirOnly: false, target: 'linux', arch: 'x64' } }), /the packager is not run: .*has no tools folder \(tools\/linux-x64\)/);
    assert.deepEqual(calls.map((c) => c.argv[0]), ['corepack']);
  });
});

describe('the server folder of a Linux build', () => {
  it('is made by build:app with Node for the target\'s platform and arch, or copied from --from (the source holds both)', () => {
    const source = readFileSync(path.join(ROOT, 'scripts', 'build-desktop.mjs'), 'utf8');
    assert.ok(source.includes('if (options.from !== undefined) return copyServerFolder({ from: options.from, out, root });'));
    assert.ok(source.includes('if (options.from !== undefined) return fromFolderProblems({ folder: options.from, version, arch: options.arch, out: serverDir });'));
    assert.ok(source.includes('return serverInputProblems({ root, platform: PLATFORM_OF[options.target], arch: options.arch });'));
  });

  it('asks for the system\'s ar and xz of a Linux package only (not for --dir, not for Windows): the default of the check is the real one, which the other cases replace', () => {
    const source = readFileSync(path.join(ROOT, 'scripts', 'build-desktop.mjs'), 'utf8');
    assert.ok(source.includes("checkSystem = () => (options.target === 'linux' && !options.dirOnly ? systemToolProblems() : []),"));
    assert.ok(source.includes('const lacking = checkSystem();'));
    assert.ok(source.indexOf('const lacking = checkSystem();') < source.indexOf('await checkDownloads({ full: !options.dirOnly })'), 'before the downloads are looked at: --fetch cannot install a program');
  });
});

describe('the system programs a .deb is made with', () => {
  it('are ar and xz, looked for by absolute path in the three system folders; the sentence names the Debian packages', () => {
    assert.deepEqual(systemToolProblems(() => true), []);
    const seen = [];
    const none = systemToolProblems((file) => {
      seen.push(file);
      return false;
    });
    assert.deepEqual(seen, ['/usr/local/bin/ar', '/usr/bin/ar', '/bin/ar', '/usr/local/bin/xz', '/usr/bin/xz', '/bin/xz']);
    assert.equal(none.length, 1);
    assert.match(none[0], /^a \.deb is made with the system's ar and xz, which are not installed in \/usr\/local\/bin, \/usr\/bin, \/bin \(Debian packages binutils and xz-utils\): install them, then build again$/);
    const onlyXz = systemToolProblems((file) => file.endsWith('/ar'));
    assert.match(onlyXz[0], /^a \.deb is made with the system's xz, which is not installed in .* \(Debian package xz-utils\): install it, then build again$/);
    const onlyAr = systemToolProblems((file) => file.endsWith('/xz'));
    assert.match(onlyAr[0], /system's ar, which is not installed.*\(Debian package binutils\)/);
  });
});

describe('the root package.json', () => {
  it('has the build:desktop script that runs this file', () => {
    const { scripts } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(scripts['build:desktop'], 'node scripts/build-desktop.mjs');
  });
});
