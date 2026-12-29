// Tests for scripts/build-desktop.mjs: the argument parsing (what is refused, and what is accepted but not built yet), the file names of a stamped
// version, the layout check of an unpacked app against folder trees built here (the first run on a real app is the owner's first build), the packager's command line, and
// the order of the build with fake steps. The packager itself never runs here: it downloads programs, and no test does.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { appImageFileName, updateFileName } from './appimage-build.mjs';
import { buildProblems } from './app-checks.mjs';
import { stampVersion } from './ci-images.mjs';
import {
  BUILT,
  CONFIG_FILE,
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
  floorProblems,
  hostProblem,
  licencePointerProblems,
  linuxConfigFile,
  modulesCheck,
  packagerArgs,
  packagerCli,
  packagerEnv,
  parseArgs,
  platformOf,
  requiredFiles,
  serverInputProblems,
  toolsProblems,
  writeLinuxConfig,
} from './build-desktop.mjs';
import { FLOOR } from './elf-needs.mjs';
import { makeElf } from './elf-fixture.mjs';
import { nativeModuleProblems } from './native-modules.mjs';
import { peBytes } from './test-pe.mjs';
import { licenceTextPaths, loadManifest, MARKER, toolsOf } from './tools-manifest.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const VERSION = '1.19.3';
/** The five optional tools the installer carries as archives of their own, in the manifest's order. */
const TOOLS = ['ffmpeg', 'rclone', 'restic', 'dnglab', 'hugin'];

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
    assert.throws(() => parseArgs(['--target=mac']), /unknown target 'mac'.*the target is win.*no Mac app/);
    assert.throws(() => parseArgs(['--arch=ia32']), /unknown arch 'ia32'.*the architecture is x64/);
    assert.throws(() => parseArgs(['--target=']), /unknown target ''/);
  });

  it('take --target=linux with --arch=x64 or --arch=arm64: the Linux app is an AppImage for either (which machine builds it is hostProblem\'s to say)', () => {
    assert.deepEqual(parseArgs(['--target=linux']), { dirOnly: false, target: 'linux', arch: 'x64', fetch: false });
    assert.deepEqual(parseArgs(['--target=linux', '--arch=arm64', '--fetch']), { dirOnly: false, target: 'linux', arch: 'arm64', fetch: true });
    assert.deepEqual(parseArgs(['--arch=arm64', '--target=linux', '--dir']), { dirOnly: true, target: 'linux', arch: 'arm64', fetch: false });
    assert.deepEqual(parseArgs(['--target=linux', '--arch=x64', '--fetch']), { dirOnly: false, target: 'linux', arch: 'x64', fetch: true }, 'the command line the container build runs');
  });

  it('refuse an architecture there is no build for, naming the two that are built', () => {
    assert.throws(() => parseArgs(['--target=linux', '--arch=ia32']), /unknown arch 'ia32'.*the architecture is x64 or arm64/);
  });

  it('name the platform of a target as Node spells it', () => {
    assert.equal(platformOf('win'), 'win32');
    assert.equal(platformOf('linux'), 'linux');
    assert.equal(platformOf('mac'), undefined);
  });

  it('refuse --arch=arm64: there is no Windows on Arm app', () => {
    assert.throws(() => parseArgs(['--arch=arm64']), (error) => error instanceof UsageError && /--arch=arm64 is not built for Windows.*no Windows on Arm/.test(error.message));
    assert.throws(() => parseArgs(['--target=win', '--arch=arm64', '--dir']), UsageError);
  });

  it('refuse --from, which has no caller since the .deb went: an unknown argument, in any spelling', () => {
    for (const argv of [['--from=/x'], ['--target=win', '--from=/f'], ['--from=']]) {
      assert.throws(() => parseArgs(argv), (error) => error instanceof UsageError && /unknown argument '--from=/.test(error.message), argv.join(' '));
    }
  });

  it('say the usage, without --from', () => {
    assert.throws(() => parseArgs(['--fast']), (error) => error.message.endsWith('usage: corepack pnpm build:desktop [--dir] [--fetch] [--target=win|linux] [--arch=x64|arm64]'));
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

  it('is a Linux machine of the same architecture for the Linux app (the server folder holds the programs and native modules of the machine that builds it), and a Windows target is refused off Windows', () => {
    for (const arch of ['x64', 'arm64']) {
      const linux = { target: 'linux', arch };
      assert.equal(hostProblem(linux, 'linux', arch), undefined, arch);
      assert.match(hostProblem(linux, 'win32', arch), /Linux app is built on Linux.*win32/, arch);
      assert.match(hostProblem(linux, 'darwin', arch), /Linux app is built on Linux.*darwin/, arch);
    }
    assert.match(hostProblem({ target: 'linux', arch: 'arm64' }, 'linux', 'x64'), /Linux arm64 app is built on an arm64 machine.*this is x64/);
    assert.match(hostProblem({ target: 'linux', arch: 'x64' }, 'linux', 'arm64'), /Linux x64 app is built on an x64 machine.*this is arm64/);
    assert.match(hostProblem({ target: 'win', arch: 'x64' }, 'linux', 'x64'), /built on Windows.*linux/);
  });
});

describe('the file names of a stamped version', () => {
  const stamped = JSON.parse(stampVersion(readFileSync(path.join(ROOT, 'package.json'), 'utf8'), VERSION)).version;

  it('are AIM-<version>-win-x64-setup.exe and AIM-<version>-win-x64.zip, in the unpacked folder win-unpacked', () => {
    assert.equal(stamped, VERSION);
    assert.deepEqual(artifactNames(stamped), { unpacked: 'win-unpacked', installer: 'AIM-1.19.3-win-x64-setup.exe', zip: 'AIM-1.19.3-win-x64.zip', updateFile: 'latest.yml' });
  });

  it('are, on Linux, the unpacked folder of the architecture and the AppImage, named by the one rule the container build copies out by', () => {
    assert.deepEqual(artifactNames('1.20.3', 'x64', 'linux'), { unpacked: 'linux-unpacked', appImage: 'AIM-1.20.3-linux-x86_64.AppImage', updateFile: 'latest-linux.yml' });
    assert.deepEqual(artifactNames('1.20.3', 'arm64', 'linux'), { unpacked: 'linux-arm64-unpacked', appImage: 'AIM-1.20.3-linux-arm64.AppImage', updateFile: 'latest-linux-arm64.yml' });
    assert.equal(artifactNames('1.20.3', 'x64', 'linux').appImage, appImageFileName('1.20.3', 'x64'));
    assert.equal(artifactNames('1.20.3', 'arm64', 'linux').appImage, appImageFileName('1.20.3', 'arm64'));
    assert.equal(artifactNames('1.20.3', 'x64', 'linux').updateFile, updateFileName('x64'));
    assert.equal(artifactNames('1.20.3', 'arm64', 'linux').updateFile, updateFileName('arm64'));
    assert.deepEqual(artifactNames('1.20.3', 'x64', 'win32'), { unpacked: 'win-unpacked', installer: 'AIM-1.20.3-win-x64-setup.exe', zip: 'AIM-1.20.3-win-x64.zip', updateFile: 'latest.yml' });
  });

  it('are what the packager\'s name patterns make of them', async () => {
    const { createConfig } = await import(pathToFileURL(CONFIG_FILE).href);
    const config = createConfig({ version: stamped });
    const expand = (pattern, ext) => pattern.replace('${version}', config.extraMetadata.version).replace('${arch}', 'x64').replace('${ext}', ext);
    assert.equal(expand(config.nsis.artifactName, 'exe'), artifactNames(stamped).installer);
    assert.equal(expand(config.win.artifactName, 'zip'), artifactNames(stamped).zip);
  });

});

describe('the layout check of an unpacked app', () => {
  it('finds nothing wrong with an app that has everything', () => {
    const appDir = path.join(dir, 'win-unpacked');
    makeApp(appDir);
    assert.deepEqual(checkLayout(appDir, { version: VERSION }), []);
  });

  it('needs the marker of each optional tool it is given (they are put back after the packager), and asks for none by default', () => {
    const appDir = path.join(dir, 'win-unpacked');
    makeApp(appDir);
    put(path.join(appDir, 'resources', 'aim', 'tools', 'win32-x64', 'ffmpeg', '.aim-tool.json'), '{}');
    assert.deepEqual(checkLayout(appDir, { version: VERSION, toolIds: ['ffmpeg'] }), []);
    assert.deepEqual(checkLayout(appDir, { version: VERSION, toolIds: ['ffmpeg', 'rclone'] }), ['resources/aim/tools/win32-x64/rclone/.aim-tool.json is missing: the tool was not put back after the packager']);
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

  it("needs the shell's two pages unpacked beside the archive: with the file: fuse off the shell loads them from there", () => {
    for (const file of ['resources/app.asar.unpacked/static/starting.html', 'resources/app.asar.unpacked/static/failed.html']) {
      const appDir = path.join(dir, file.replaceAll('/', '_'));
      makeApp(appDir);
      rmSync(path.join(appDir, ...file.split('/')));
      assert.deepEqual(checkLayout(appDir, { version: VERSION }), [`${file} is missing`]);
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
  it('are the installer, the zip and the update file the updater reads, each a non-empty file', () => {
    assert.deepEqual(checkOutputs(dir, VERSION), ['AIM-1.19.3-win-x64-setup.exe was not made', 'AIM-1.19.3-win-x64.zip was not made', 'latest.yml was not made']);
    put(path.join(dir, 'AIM-1.19.3-win-x64-setup.exe'), 'exe');
    writeFileSync(path.join(dir, 'AIM-1.19.3-win-x64.zip'), '');
    assert.deepEqual(checkOutputs(dir, VERSION), ['AIM-1.19.3-win-x64.zip is empty or not a file', 'latest.yml was not made']);
    writeFileSync(path.join(dir, 'AIM-1.19.3-win-x64.zip'), 'zip');
    assert.deepEqual(checkOutputs(dir, VERSION), ['latest.yml was not made']);
    writeFileSync(path.join(dir, 'latest.yml'), '');
    assert.deepEqual(checkOutputs(dir, VERSION), ['latest.yml is empty or not a file']);
    writeFileSync(path.join(dir, 'latest.yml'), 'version: 1.19.3\n');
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
  function world({ makeFails = false, break: breakIt, outputs = true, updateFile = true, tools = true } = {}) {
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
        // The packager's copy of the server folder leaves the optional tools out (the filter of apps/desktop/electron-builder.config.mjs): only ExifTool stays.
        rmSync(path.join(appDir, 'resources', 'aim', 'tools'), { recursive: true, force: true });
        put(path.join(appDir, 'resources', 'aim', 'tools', 'win32-x64', 'exiftool', 'exiftool.exe'));
        breakIt?.(appDir);
        if (outputs) {
          put(path.join(root, 'dist', 'desktop', `AIM-${VERSION}-win-x64-setup.exe`), 'installer');
          put(path.join(root, 'dist', 'desktop', `AIM-${VERSION}-win-x64.zip`), 'zip');
          if (updateFile) put(path.join(root, 'dist', 'desktop', 'latest.yml'), `version: ${VERSION}\n`);
        }
      }
      return 0;
    };
    const lines = [];
    const steps = [];
    const written = [];
    const archived = [];
    const restored = [];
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
      // The five optional tools' archives are made after the server folder and before the list that names them; the stand-in answers one archive for each tool it is asked for.
      makeArchives: async (request) => {
        steps.push('archives');
        archived.push({ ...request, say: undefined, packagerCallsBefore: calls.length });
        return Object.fromEntries(request.ids.map((id) => [id, { file: path.join(request.outDir, `${id}.7z`), last: 'last.txt' }]));
      },
      // The installer's list of what it installs (scripts/installer-components.mjs) is written between the server folder and the packager; the stand-in notes where in the order it was.
      makeComponents: async (request) => {
        steps.push('components');
        written.push({ ...request, packagerCallsBefore: calls.length });
      },
      // The tools are put back after the packager: the stand-in puts each one, with its marker, into the unpacked app, as the real one copies it, and notes what it was asked.
      putToolsBack: async (request) => {
        steps.push('restore');
        restored.push({ ...request, packagerCallsBefore: calls.length });
        for (const id of request.ids) put(path.join(request.unpackedDir, 'resources', 'aim', 'tools', request.key, id, '.aim-tool.json'), '{}');
      },
      log: (line) => lines.push(line),
    };
    return { input, calls, lines, steps, root, written, archived, restored };
  }

  it('makes the icons, the shell, the server folder with Node, then runs the packager from the desktop app\'s folder, and checks the layout', async () => {
    const { input, calls, steps, root, lines } = world();
    const made = await buildDesktop({ ...input, options: { dirOnly: false, target: 'win', arch: 'x64' } });
    assert.deepEqual(steps, ['icons', 'server:desktop-aim', 'archives', 'components', 'restore']);
    assert.deepEqual(calls.map((c) => c.argv.slice(0, 5)), [
      ['corepack', 'pnpm', '--filter', '@aim/desktop', 'build'],
      [process.execPath, path.join(root, 'cli.js'), '--config', CONFIG_FILE, '--win'],
    ]);
    assert.equal(calls[0].cwd, root);
    assert.equal(calls[1].cwd, path.join(root, 'apps', 'desktop'));
    assert.deepEqual(calls[1].argv.slice(5), ['--x64', '--publish', 'never']);
    assert.equal(existsSync(path.join(root, 'dist', 'desktop-config')), false, 'a Windows build writes no configuration module: the packager reads the real file');
    assert.deepEqual(calls[0].env, {}, 'the build of the shell is run as it is');
    assert.deepEqual(calls[1].env, { NO_UPDATE_NOTIFIER: '1', ELECTRON_DOWNLOAD_CACHE_MODE: '0' }, 'without --fetch the packager asks no registry and reads its cache');
    assert.equal(existsSync(path.join(root, 'dist', 'desktop', 'stale-from-an-older-build.txt')), false, 'an older build\'s files are cleared first');
    assert.equal(made.version, VERSION);
    assert.equal(made.installer, path.join(root, 'dist', 'desktop', 'AIM-1.19.3-win-x64-setup.exe'));
    assert.equal(made.zip, path.join(root, 'dist', 'desktop', 'AIM-1.19.3-win-x64.zip'));
    assert.equal(made.updateFile, path.join(root, 'dist', 'desktop', 'latest.yml'));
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

  describe('the native modules of resources/aim are read again in the folder that ships', () => {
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

  it('fails the build, naming it, when the packager wrote no update file beside the installer', async () => {
    const { input } = world({ updateFile: false });
    await assert.rejects(buildDesktop({ ...input, options: { dirOnly: false, target: 'win', arch: 'x64' } }), (error) => error.message.includes('latest.yml was not made') && !error.message.includes('setup.exe'));
  });

  it('logs the update file with the installer and the zip, and a --dir build makes and checks none', async () => {
    const full = world();
    await buildDesktop({ ...full.input, options: { dirOnly: false, target: 'win', arch: 'x64' } });
    assert.ok(full.lines.some((l) => l.startsWith(`build-desktop: ${path.join(full.root, 'dist', 'desktop', 'latest.yml')} (`)), full.lines.join('\n'));
    const dirOnly = world({ outputs: false });
    const made = await buildDesktop({ ...dirOnly.input, options: { dirOnly: true, target: 'win', arch: 'x64' } });
    assert.equal(made.updateFile, undefined);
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
    // The platform is the target's and the architecture the options'.
    assert.ok(source.includes('buildApp({ root, out, withNode: true, toolsFromFetchedDir: true, platform: platformOf(options.target), arch: options.arch })'));
    assert.doesNotMatch(source, /const PLATFORM = /, 'no platform is fixed: the target names it');
  });

  it('fails before the packager and its slow compression when the server folder has no tools, naming the command that fetches them', async () => {
    const { input, calls } = world({ tools: false });
    await assert.rejects(buildDesktop({ ...input, options: { dirOnly: false, target: 'win', arch: 'x64' } }), /the packager is not run: .*has no tools folder \(tools\/win32-x64\).*corepack pnpm tools:fetch/);
    assert.deepEqual(calls.map((c) => c.argv[0]), ['corepack'], 'only the shell was built');
  });

  it('writes the installer\'s list of what it installs from the server folder and the release, after the shell and the server folder and before the packager reads installer.nsh', async () => {
    const { input, written, root } = world();
    await buildDesktop({ ...input, options: { dirOnly: false, target: 'win', arch: 'x64' } });
    assert.deepEqual(written, [{ serverDir: path.join(root, 'dist', 'desktop-aim'), version: VERSION, archives: Object.fromEntries(TOOLS.map((id) => [id, { file: path.join(root, 'dist', 'desktop-tools', `${id}.7z`), last: 'last.txt' }])), packagerCallsBefore: 1 }]);
  });

  it('stops before the packager when the list cannot be made (a shipped tool with no words, a server folder with no ExifTool)', async () => {
    const { input, calls } = world();
    const makeComponents = async () => {
      throw new Error("the installer's list has no words for the tool 'gimp'");
    };
    await assert.rejects(buildDesktop({ ...input, makeComponents, options: { dirOnly: false, target: 'win', arch: 'x64' } }), /no words for the tool 'gimp'/);
    assert.deepEqual(calls.map((c) => c.argv[0]), ['corepack'], 'only the shell was built');
  });

  it('writes it for the real build through scripts/installer-components.mjs', () => {
    const source = readFileSync(path.join(ROOT, 'scripts', 'build-desktop.mjs'), 'utf8');
    assert.ok(source.includes("import { writeComponentsInclude } from './installer-components.mjs';"));
    assert.ok(source.includes('makeComponents = ({ serverDir, version, archives }) => writeComponentsInclude({ serverDir, aimVersion: version, archives }),'));
  });

  describe('the optional tools the installer carries as archives of their own', () => {
    const full = { dirOnly: false, target: 'win', arch: 'x64' };

    it('makes one archive for each of the five, from the server folder and into dist/desktop-tools, after the server folder and before the packager', async () => {
      const { input, archived, root } = world();
      await buildDesktop({ ...input, options: full });
      assert.deepEqual(archived, [{ serverDir: path.join(root, 'dist', 'desktop-aim'), key: 'win32-x64', ids: TOOLS, tools: toolsOf(loadManifest(), 'win32-x64'), outDir: path.join(root, 'dist', 'desktop-tools'), say: undefined, packagerCallsBefore: 1 }]);
    });

    it('puts them back into the unpacked app and the zip after the packager, and before the layout is read', async () => {
      const { input, restored, root } = world();
      await buildDesktop({ ...input, options: full });
      assert.deepEqual(restored, [{
        serverDir: path.join(root, 'dist', 'desktop-aim'),
        unpackedDir: path.join(root, 'dist', 'desktop', 'win-unpacked'),
        zipFile: path.join(root, 'dist', 'desktop', `AIM-${VERSION}-win-x64.zip`),
        key: 'win32-x64',
        ids: TOOLS,
        packagerCallsBefore: 2,
      }]);
    });

    it('with --dir makes no archive and no list (there is no installer), and still puts the tools back into the unpacked app, with no zip', async () => {
      const { input, steps, restored } = world({ outputs: false });
      await buildDesktop({ ...input, options: { ...full, dirOnly: true } });
      assert.deepEqual(steps, ['icons', 'server:desktop-aim', 'restore']);
      assert.equal(restored.length, 1);
      assert.equal(restored[0].zipFile, undefined);
    });

    it('stops before the packager when an archive cannot be made', async () => {
      const { input, calls } = world();
      const makeArchives = async () => {
        throw new Error('7-Zip (a) failed');
      };
      await assert.rejects(buildDesktop({ ...input, makeArchives, options: full }), /7-Zip \(a\) failed/);
      assert.deepEqual(calls.map((c) => c.argv[0]), ['corepack'], 'only the shell was built');
    });

    it('fails the build when a tool was not put back (its marker is missing in the unpacked app), naming it', async () => {
      const { input } = world();
      const putToolsBack = async ({ unpackedDir, key, ids }) => {
        for (const id of ids.filter((tool) => tool !== 'restic')) put(path.join(unpackedDir, 'resources', 'aim', 'tools', key, id, '.aim-tool.json'), '{}');
      };
      await assert.rejects(buildDesktop({ ...input, putToolsBack, options: full }), /the build is wrong \(1 problem\(s\)\):\n {2}resources\/aim\/tools\/win32-x64\/restic\/\.aim-tool\.json is missing: the tool was not put back after the packager/);
    });

    it('does the archives and the putting back through scripts/installer-tools.mjs in the real build', () => {
      const source = readFileSync(path.join(ROOT, 'scripts', 'build-desktop.mjs'), 'utf8');
      assert.ok(source.includes("import { ARCHIVES_FOLDER, makeToolArchives, restoreTools, shippedToolIds } from './installer-tools.mjs';"));
      assert.ok(source.includes('makeArchives = ({ serverDir, key, ids, tools, outDir, say }) => makeToolArchives({ serverDir, key, ids, tools, outDir, say }),'));
      assert.ok(source.includes('putToolsBack = ({ serverDir, unpackedDir, zipFile, key, ids }) => restoreTools({ serverDir, unpackedDir, zipFile, key, ids }),'));
    });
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

describe('the layout check of the Windows app', () => {
  it('is the Windows check: the sentence for a link is a copy-only one, and the line that says the layout is right is the one the app smoke matches', () => {
    const appDir = path.join(dir, 'win-unpacked');
    makeApp(appDir);
    assert.deepEqual(checkLayout(appDir, { version: VERSION }), []);
    assert.deepEqual(checkLayout(appDir, { version: VERSION, arch: 'x64' }), []);
    const text = readFileSync(path.join(ROOT, 'scripts', 'build-desktop.mjs'), 'utf8');
    assert.ok(text.includes('is a symbolic link or junction: the app holds copies only`'));
    assert.ok(text.includes("the layout is right (${REQUIRED_FILES.length} files, the shell's archive, the tools, no link)"), 'the line the app smoke matches');
  });
});

describe('the packager\'s environment', () => {
  it('is NO_UPDATE_NOTIFIER, and without --fetch the cache mode: the build numbers of CI are left as the environment has them', () => {
    assert.deepEqual(packagerEnv({ fetch: false }), { NO_UPDATE_NOTIFIER: '1', ELECTRON_DOWNLOAD_CACHE_MODE: '0' });
    assert.deepEqual(packagerEnv({ fetch: true }), { NO_UPDATE_NOTIFIER: '1' });
    assert.equal('BUILD_NUMBER' in packagerEnv({ fetch: true }), false);
  });
});

describe('the server folder of the build', () => {
  it('is made by build:app with Node for the Windows platform and the options\' arch, and only so: no folder made elsewhere is copied in (the source holds both)', () => {
    const source = readFileSync(path.join(ROOT, 'scripts', 'build-desktop.mjs'), 'utf8');
    assert.ok(!/copyServerFolder|fromFolderProblems|options\.from/.test(source));
    assert.ok(source.includes('return serverInputProblems({ root, platform: platformOf(options.target), arch: options.arch });'));
  });
});

// ── the Linux app: an AppImage, made from the unpacked app after the checks ────────────────────────────────────────────────────────────

/** The files an unpacked Linux app must hold for \`arch\`, as the layout check asks for them, each a plain file; the program is a real ELF file (the floor check reads it). */
function makeLinuxApp(appDir, { version = VERSION, arch = 'x64', archive = REQUIRED_IN_ARCHIVE, node = elfNeeding('GLIBC_2.17') } = {}) {
  for (const file of requiredFiles('linux', arch)) put(path.join(appDir, ...file.split('/')));
  writeFileSync(path.join(appDir, 'resources', 'app.asar'), makeAsar(archive));
  writeFileSync(path.join(appDir, 'resources', 'aim', 'VERSION'), version + '\n');
  writeFileSync(path.join(appDir, 'resources', 'aim', 'node', 'bin', 'node'), node);
  put(path.join(appDir, 'resources', 'aim', 'tools', 'linux-' + arch, 'ffmpeg', 'bin', 'ffmpeg'));
  putLicenceTexts(appDir, 'linux-' + arch);
}

/** The tools of `key` that the manifest ships, as the layout check is given them. */
const shippedTools = (key) => Object.fromEntries(Object.entries(toolsOf(loadManifest(), key)).filter(([, tool]) => tool.ships !== false));

/**
 * Every licence text the manifest names for the shipped tools of `key`, in the tool folders of the unpacked app (a set's folder of common texts holds one file). A set also holds the marker the fetch
 * writes, which lists its packages (the first one's own copyright file stayed, the others' did not), and that one package's copyright file.
 */
function putLicenceTexts(appDir, key) {
  for (const [name, tool] of Object.entries(shippedTools(key))) {
    if (tool.kind === 'deb-set') putSetMarker(path.join(appDir, 'resources', 'aim', 'tools', key, name), tool);
    for (const text of licenceTextPaths(tool)) {
      const folder = path.join(appDir, 'resources', 'aim', 'tools', key, name, ...text.split('/'));
      put(tool.kind === 'deb-set' ? path.join(folder, 'GPL-3') : folder, `the text ${text}`);
    }
  }
}

/** The marker of a set in `folder`, as the fetch writes the part of it that lists the packages, and the copyright file of the one package whose own file stayed. */
function putSetMarker(folder, tool) {
  const parts = tool.parts.map((part, at) => ({ name: part.name, copyright: at === 0 }));
  put(path.join(folder, MARKER), JSON.stringify({ schema: 1, parts }));
  put(path.join(folder, 'usr', 'share', 'doc', parts[0].name, 'copyright'), 'the copyright file of ' + parts[0].name);
}

/** An ELF file that asks libc for \`version\`: what the floor check reads of a program or a library. */
const elfNeeding = (version) => makeElf({ needed: ['libc.so.6'], verneed: [{ file: 'libc.so.6', names: [version] }] });

/** The first glibc version above the floor, as its name. */
const ABOVE_FLOOR = 'GLIBC_' + FLOOR.GLIBC[0] + '.' + (FLOOR.GLIBC[1] + 1);

describe('the files the Linux app must hold', () => {
  it('are the program, the licences, the shell\'s archive and pages, the notice, the icons of every size, and the server folder with Node and the list of the programs shipped for the architecture', () => {
    assert.deepEqual(requiredFiles('linux', 'x64'), REQUIRED_FILES_LINUX.map((file) => file.replace('<key>', 'linux-x64')));
    assert.deepEqual(requiredFiles('linux', 'arm64'), REQUIRED_FILES_LINUX.map((file) => file.replace('<key>', 'linux-arm64')));
    assert.deepEqual(requiredFiles('win32', 'x64'), REQUIRED_FILES);
    const wanted = requiredFiles('linux', 'x64');
    for (const file of ['aim', 'LICENSE.electron.txt', 'LICENSES.chromium.html', 'resources/app.asar', 'resources/app.asar.unpacked/static/starting.html', 'resources/THIRD-PARTY-NOTICES.md', 'resources/LICENSE.txt', 'resources/icons/icon.png', 'resources/icons/icon-unread.png', 'resources/icons/linux/512x512.png', 'resources/icons/linux/16x16.png', 'resources/aim/start.mjs', 'resources/aim/web-entry.mjs', 'resources/aim/lan-door.mjs', 'resources/aim/VERSION', 'resources/aim/node/bin/node', 'resources/aim/node/LICENSE', 'resources/aim/tools/linux-x64/shipped-programs.txt']) {
      assert.ok(wanted.includes(file), file);
    }
    assert.ok(requiredFiles('linux', 'arm64').includes('resources/aim/tools/linux-arm64/shipped-programs.txt'));
    assert.equal(wanted.some((file) => /\.(exe|ico)$/.test(file)), false, 'nothing of Windows');
    assert.equal(wanted.some((file) => file.includes('helper/')), false, 'no helper: it is compiled with Windows\' own compiler');
  });
});

describe('the layout check of an unpacked Linux app', () => {
  const options = (extra = {}) => ({ version: VERSION, arch: 'x64', platform: 'linux', ...extra });

  it('finds nothing wrong with an app that has everything', () => {
    const appDir = path.join(dir, 'linux-unpacked');
    makeLinuxApp(appDir);
    assert.deepEqual(checkLayout(appDir, options()), []);
  });

  it('asks for the arm64 folder of the tools when the architecture is arm64', () => {
    const appDir = path.join(dir, 'linux-arm64-unpacked');
    makeLinuxApp(appDir, { arch: 'arm64' });
    assert.deepEqual(checkLayout(appDir, options({ arch: 'arm64' })), []);
    assert.match(checkLayout(appDir, options({ arch: 'x64' })).join('\n'), /resources\/aim\/tools\/linux-x64\/shipped-programs\.txt is missing/);
  });

  it('needs every file of the list, naming the one that is missing', () => {
    for (const file of requiredFiles('linux', 'x64')) {
      const appDir = path.join(dir, file.replaceAll('/', '_'));
      makeLinuxApp(appDir);
      rmSync(path.join(appDir, ...file.split('/')));
      assert.ok(checkLayout(appDir, options()).includes(file + ' is missing'), file);
    }
  });

  describe('the licence texts of the shipped tools', () => {
    const tools = shippedTools('linux-x64');
    const textOf = (appDir, name, text) => path.join(appDir, 'resources', 'aim', 'tools', 'linux-x64', name, ...text.split('/'));

    it('finds nothing wrong when every tool the manifest ships has its texts, and asks nothing of them when it is not given the tools', () => {
      const appDir = path.join(dir, 'texts-ok');
      makeLinuxApp(appDir);
      assert.deepEqual(checkLayout(appDir, options({ tools })), []);
      rmSync(textOf(appDir, 'rclone', 'COPYING'));
      assert.deepEqual(checkLayout(appDir, options()), [], 'a Windows or a test call without tools checks no text');
    });

    it('names each text a shipped tool lacks, with the path in the app and the tool, and does the same for a text that is a folder', () => {
      const appDir = path.join(dir, 'texts-missing');
      makeLinuxApp(appDir);
      rmSync(textOf(appDir, 'rclone', 'COPYING'));
      rmSync(textOf(appDir, 'ffmpeg', 'LICENSE.txt'));
      mkdirSync(textOf(appDir, 'ffmpeg', 'LICENSE.txt'));
      assert.deepEqual(checkLayout(appDir, options({ tools })), [
        'resources/aim/tools/linux-x64/ffmpeg/LICENSE.txt is not a plain file: the licence text of ffmpeg is not in the app; run corepack pnpm tools:fetch, then build again',
        'resources/aim/tools/linux-x64/rclone/COPYING is missing: the licence text of rclone is not in the app; run corepack pnpm tools:fetch, then build again',
      ], 'in the manifest\'s order of tools');
    });

    it('wants a set\'s usr/share/common-licenses to be a folder holding at least one plain file', () => {
      const appDir = path.join(dir, 'texts-set');
      makeLinuxApp(appDir);
      const folder = textOf(appDir, 'perl', 'usr/share/common-licenses');
      rmSync(folder, { recursive: true });
      const gone = checkLayout(appDir, options({ tools }));
      assert.deepEqual(gone, ['resources/aim/tools/linux-x64/perl/usr/share/common-licenses holds no plain file: the common licence texts of perl are not in the app; run corepack pnpm tools:fetch, then build again']);
      mkdirSync(path.join(folder, 'a-folder'), { recursive: true });
      assert.equal(checkLayout(appDir, options({ tools })).length, 1, 'a folder inside is no text');
      put(path.join(folder, 'Apache-2.0'), 'text');
      assert.deepEqual(checkLayout(appDir, options({ tools })), []);
    });

    it('wants the copyright file of each package of a set that the marker says kept its own, naming the file, the package and the set', () => {
      const appDir = path.join(dir, 'texts-copyright');
      makeLinuxApp(appDir);
      const [kept, other] = tools.perl.parts.map((part) => part.name);
      const file = textOf(appDir, 'perl', `usr/share/doc/${kept}/copyright`);
      rmSync(file);
      assert.deepEqual(checkLayout(appDir, options({ tools })), [`resources/aim/tools/linux-x64/perl/usr/share/doc/${kept}/copyright is missing: the copyright file of ${kept} in perl is not in the app; run corepack pnpm tools:fetch, then build again`]);
      mkdirSync(file);
      assert.deepEqual(checkLayout(appDir, options({ tools })), [`resources/aim/tools/linux-x64/perl/usr/share/doc/${kept}/copyright is not a plain file: the copyright file of ${kept} in perl is not in the app; run corepack pnpm tools:fetch, then build again`]);
      rmSync(file, { recursive: true });
      put(file, 'back');
      assert.deepEqual(checkLayout(appDir, options({ tools })), []);
      assert.equal(existsSync(textOf(appDir, 'perl', `usr/share/doc/${other}/copyright`)), false, 'a package whose own file did not stay has none, and none is asked for');
    });

    it('says so when a set\'s marker is gone or lists no packages, since the copyright files it asks for are then not known', () => {
      const appDir = path.join(dir, 'texts-marker');
      makeLinuxApp(appDir);
      const marker = textOf(appDir, 'perl', MARKER);
      const wanted = ['resources/aim/tools/linux-x64/perl/' + MARKER + ' is missing or lists no packages: the marker of perl, which says which copyright files it holds, is not in the app; run corepack pnpm tools:fetch, then build again'];
      rmSync(marker);
      assert.deepEqual(checkLayout(appDir, options({ tools })), wanted);
      put(marker, 'not json');
      assert.deepEqual(checkLayout(appDir, options({ tools })), wanted);
      put(marker, JSON.stringify({ schema: 1 }));
      assert.deepEqual(checkLayout(appDir, options({ tools })), wanted);
    });

    it('proves in the app that each common text a kept copyright file points to is there, as the fetch does', async () => {
      const appDir = path.join(dir, 'texts-pointers');
      makeLinuxApp(appDir);
      assert.deepEqual(await licencePointerProblems(appDir, 'linux-x64', tools), []);
      const [kept] = tools.perl.parts.map((part) => part.name);
      put(textOf(appDir, 'perl', `usr/share/doc/${kept}/copyright`), 'under /usr/share/common-licenses/Artistic and /usr/share/common-licenses/GPL-3.');
      assert.deepEqual(await licencePointerProblems(appDir, 'linux-x64', tools), [`perl: ${kept}'s copyright file points to /usr/share/common-licenses/Artistic, which the set does not carry`]);
      assert.deepEqual(await licencePointerProblems(appDir, 'linux-x64', { ...tools, perl: { ...tools.perl, ships: false } }), [], 'a tool that does not ship is not asked');
      assert.deepEqual(await licencePointerProblems(appDir, 'linux-x64', { rclone: tools.rclone }), [], 'a tool that is not a set has no pointers');
      rmSync(textOf(appDir, 'perl', ''), { recursive: true });
      assert.deepEqual(await licencePointerProblems(appDir, 'linux-x64', tools), [], 'a set whose folder is not there has no pointers to read (the layout check names what is missing)');
    });

    it('does not ask for the texts of a tool that does not ship', () => {
      const appDir = path.join(dir, 'texts-unshipped');
      makeLinuxApp(appDir);
      const withOne = { ...tools, extra: { ...tools.rclone, ships: false, licenceFiles: [{ kept: 'nothing-here' }] } };
      assert.deepEqual(checkLayout(appDir, options({ tools: withOne })), []);
    });

    it('leaves the Windows list, and the count the app smoke matches, as they were', () => {
      assert.deepEqual(requiredFiles('win32', 'x64'), REQUIRED_FILES);
      assert.equal(REQUIRED_FILES.length, 21);
      assert.equal(requiredFiles('linux', 'x64').some((file) => /COPYING|LICENSE\.txt$|common-licenses/.test(file) && file.includes('tools/')), false, 'the texts are checked beside the list, not in it');
    });
  });

  describe('a symbolic link', () => {
    /** The rules of the layout check, with the links given: \`found\` are paths below \`appDir\`; \`problem\` says what the packager's rule says of a link (undefined: it may stay). */
    const rules = (appDir, found, problem = () => undefined) => {
      const asked = [];
      return { asked, io: { findLinks: () => found.map((file) => path.join(appDir, ...file.split('/'))), toolLinkProblem: (root, at) => { asked.push({ root: path.relative(appDir, root).split(path.sep).join('/'), at: path.relative(appDir, at).split(path.sep).join('/') }); return problem(root, at); } } };
    };

    it('is accepted inside a tool\'s folder under resources/aim/tools when the packager\'s rule for a link in a tool folder accepts it (relative, leading inside that folder), judged against that tool\'s own folder', () => {
      const appDir = path.join(dir, 'with-links');
      makeLinuxApp(appDir);
      const { asked, io } = rules(appDir, ['resources/aim/tools/linux-x64/hugin/usr/lib/libfoo.so', 'resources/aim/tools/linux-x64/hugin/usr/lib/libfoo.so.1']);
      assert.deepEqual(checkLayout(appDir, options({ io })), []);
      assert.deepEqual(asked, [
        { root: 'resources/aim/tools/linux-x64/hugin', at: 'resources/aim/tools/linux-x64/hugin/usr/lib/libfoo.so' },
        { root: 'resources/aim/tools/linux-x64/hugin', at: 'resources/aim/tools/linux-x64/hugin/usr/lib/libfoo.so.1' },
      ]);
    });

    it('is refused inside a tool\'s folder when the rule refuses it (it leads outside), with the rule\'s own sentence, which names it', () => {
      const appDir = path.join(dir, 'leaving');
      makeLinuxApp(appDir);
      const { io } = rules(appDir, ['resources/aim/tools/linux-x64/hugin/lib/escape'], (root, at) => at + ' is a link that leads outside its tool\'s folder');
      assert.deepEqual(checkLayout(appDir, options({ io })), [path.join(appDir, 'resources', 'aim', 'tools', 'linux-x64', 'hugin', 'lib', 'escape') + ' is a link that leads outside its tool\'s folder']);
    });

    it('is refused anywhere else, naming it: the server folder\'s web, the shell, the app\'s root, the tools folder itself, a platform folder, and another platform\'s tools', () => {
      for (const link of ['resources/aim/web/link', 'resources/app.asar.unpacked/static/link', 'link', 'resources/aim/tools/link', 'resources/aim/tools/linux-x64/link', 'resources/aim/tools/win32-x64/ffmpeg/link', 'resources/aim/node/bin/link']) {
        const appDir = path.join(dir, link.replaceAll('/', '_'));
        makeLinuxApp(appDir);
        const { asked, io } = rules(appDir, [link]);
        const problems = checkLayout(appDir, options({ io }));
        assert.equal(problems.length, 1, link);
        assert.ok(problems[0].startsWith(link + ' is a symbolic link outside a tool\'s folder'), problems[0]);
        assert.deepEqual(asked, [], link + ': the packager\'s rule is asked only of a link inside a tool\'s folder');
      }
    });

    it('is judged by the real rule of scripts/tool-links.mjs by default: a relative link to a file beside it stays, a link up and out of the tool does not', async () => {
      const { toolLinkProblem } = await import('./tool-links.mjs');
      const appDir = path.join(dir, 'real-rule');
      makeLinuxApp(appDir);
      const tool = path.join(appDir, 'resources', 'aim', 'tools', 'linux-x64', 'hugin');
      const made = new Map([[path.join(tool, 'lib', 'libx.so'), 'libx.so.1'], [path.join(tool, 'lib', 'escape'), '../../../../../../outside']]);
      const fake = { lstat: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }, readlink: (at) => made.get(at), realpath: (at) => at };
      const io = { findLinks: () => [...made.keys()], toolLinkProblem: (root, at) => toolLinkProblem(root, at, fake) };
      const problems = checkLayout(appDir, options({ io }));
      assert.equal(problems.length, 1);
      assert.ok(problems[0].includes('escape') && problems[0].includes('leads outside its tool'), problems[0]);
    });

    it('is refused everywhere on Windows, a tool\'s folder too: the zip and the installer hold copies only', () => {
      const appDir = path.join(dir, 'win-links');
      makeApp(appDir);
      const { io } = rules(appDir, ['resources/aim/tools/win32-x64/ffmpeg/lib/link']);
      assert.deepEqual(checkLayout(appDir, { version: VERSION, io }), [path.join('resources', 'aim', 'tools', 'win32-x64', 'ffmpeg', 'lib', 'link') + ' is a symbolic link or junction: the app holds copies only']);
    });
  });
});

describe('the floor of the Linux app', () => {
  it('finds no problem in an app whose programs and libraries ask for no more than the floor', async () => {
    const appDir = path.join(dir, 'within');
    makeLinuxApp(appDir);
    put(path.join(appDir, 'resources', 'aim', 'node_modules', 'x', 'x.node'), 'not an ELF file');
    const done = await floorProblems(appDir);
    assert.deepEqual(done.problems, []);
    assert.equal(done.elf, 1);
  });

  it('names a file that asks for ' + ABOVE_FLOOR + ', the floor\'s next version: where it is and what it asks for', async () => {
    const appDir = path.join(dir, 'above');
    makeLinuxApp(appDir);
    put(path.join(appDir, 'resources', 'aim', 'node_modules', 'sharp', 'build', 'sharp.node'), elfNeeding(ABOVE_FLOOR));
    const { problems } = await floorProblems(appDir);
    assert.equal(problems.length, 1);
    assert.match(problems[0], new RegExp('^resources/aim/node_modules/sharp/build/sharp\\.node asks for ' + ABOVE_FLOOR + ' of libc\\.so\\.6, above the floor GLIBC_' + FLOOR.GLIBC.join('\\.')));
  });

  it('says so when the app holds no ELF file at all (nothing was checked), and when one cannot be read', async () => {
    const empty = path.join(dir, 'no-elf');
    put(path.join(empty, 'aim'), 'text');
    assert.deepEqual((await floorProblems(empty)).problems, ['the app holds no ELF file: nothing was checked']);
    const broken = path.join(dir, 'broken-elf');
    put(path.join(broken, 'lib.so'), Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]), Buffer.alloc(4)]));
    assert.match((await floorProblems(broken)).problems[0], /^lib\.so is an ELF file that cannot be read/);
  });

  it('is asked with the floor of scripts/elf-needs.mjs, whatever it is (the source holds the call)', () => {
    const source = readFileSync(path.join(ROOT, 'scripts', 'build-desktop.mjs'), 'utf8');
    assert.match(source, /import \{ FLOOR, checkPath \} from '\.\/elf-needs\.mjs';/);
    assert.ok(source.includes('checkPath(appDir, { floor: FLOOR })'));
  });
});

describe('the packager\'s command for Linux', () => {
  it('makes the unpacked app first: the configuration, --linux dir and the architecture, nothing published', () => {
    for (const arch of ['x64', 'arm64']) {
      const args = packagerArgs({ cli: '/x/cli.js', arch, platform: 'linux' });
      assert.equal(args[0], process.execPath);
      assert.deepEqual(args.slice(1), ['/x/cli.js', '--config', CONFIG_FILE, '--linux', 'dir', '--' + arch, '--publish', 'never']);
    }
  });

  it('makes the AppImage from that folder after it: --prepackaged <the folder> --linux AppImage, no rebuild of the app', () => {
    const args = packagerArgs({ cli: '/x/cli.js', arch: 'arm64', platform: 'linux', prepackaged: '/out/linux-arm64-unpacked' });
    assert.deepEqual(args.slice(1), ['/x/cli.js', '--config', CONFIG_FILE, '--prepackaged', '/out/linux-arm64-unpacked', '--linux', 'AppImage', '--arm64', '--publish', 'never']);
  });

  it('keeps the Windows command as it was, a folder for --prepackaged being no part of it', () => {
    assert.deepEqual(packagerArgs({ cli: '/x/cli.js', dirOnly: false }).slice(1), ['/x/cli.js', '--config', CONFIG_FILE, '--win', '--x64', '--publish', 'never']);
    assert.deepEqual(packagerArgs({ cli: '/x/cli.js', dirOnly: true, prepackaged: '/ignored' }).slice(-1), ['--dir']);
  });
});

describe('the outputs of a full Linux build', () => {
  it('are the AppImage and the update file beside it, each a non-empty file, named by the rule of the container build', () => {
    assert.deepEqual(checkOutputs(dir, '1.20.3', { arch: 'x64', platform: 'linux' }), ['AIM-1.20.3-linux-x86_64.AppImage was not made', 'latest-linux.yml was not made']);
    writeFileSync(path.join(dir, 'AIM-1.20.3-linux-x86_64.AppImage'), '');
    assert.deepEqual(checkOutputs(dir, '1.20.3', { arch: 'x64', platform: 'linux' }), ['AIM-1.20.3-linux-x86_64.AppImage is empty or not a file', 'latest-linux.yml was not made']);
    writeFileSync(path.join(dir, 'AIM-1.20.3-linux-x86_64.AppImage'), 'image');
    assert.deepEqual(checkOutputs(dir, '1.20.3', { arch: 'x64', platform: 'linux' }), ['latest-linux.yml was not made']);
    writeFileSync(path.join(dir, 'latest-linux.yml'), 'version: 1.20.3\n');
    assert.deepEqual(checkOutputs(dir, '1.20.3', { arch: 'x64', platform: 'linux' }), []);
    assert.deepEqual(checkOutputs(dir, '1.20.3', { arch: 'arm64', platform: 'linux' }), ['AIM-1.20.3-linux-arm64.AppImage was not made', 'latest-linux-arm64.yml was not made']);
  });
});

describe('the configuration the packager reads, loaded the way it loads a config file', () => {
  /** The packager's own reader (app-builder-lib's `getConfig`, which `readConfig` serves: the file's default export, called with the request when it is a function), without starting a build. */
  async function loadLikeThePackager(file) {
    const fromDesktop = createRequire(path.join(ROOT, 'apps', 'desktop', 'package.json'));
    const fromBuilder = createRequire(fromDesktop.resolve('electron-builder/package.json'));
    const libDir = path.dirname(fromBuilder.resolve('app-builder-lib/package.json'));
    const { getConfig } = createRequire(path.join(libDir, 'package.json'))(path.join(libDir, 'out', 'util', 'config', 'load.js'));
    return (await getConfig({ projectDir: path.join(ROOT, 'apps', 'desktop'), packageKey: 'build', configFilename: 'electron-builder' }, file)).result;
  }

  it('is the Linux configuration for x64 and for arm64 when the generated module is the file: the linux block, the static runtime, the desktop name, the icons and the file name', async () => {
    for (const arch of ['x64', 'arm64']) {
      const root = path.join(dir, 'repo-' + arch);
      const serverDir = path.join(root, 'dist', 'desktop-aim');
      const outputDir = path.join(root, 'dist', 'desktop');
      const file = writeLinuxConfig({ root, arch, version: '1.20.3', serverDir, outputDir });
      const result = await loadLikeThePackager(file);
      assert.deepEqual(result.linux.target, [{ target: 'AppImage', arch: [arch] }], arch);
      assert.equal(result.linux.executableName, 'aim');
      assert.equal(result.linux.icon, 'icons/linux');
      assert.equal(result.linux.artifactName, 'AIM-${version}-linux-${arch}.${ext}');
      assert.deepEqual(result.toolsets, { appimage: '1.0.3' });
      assert.deepEqual(result.extraMetadata, { name: 'AIM', version: '1.20.3', desktopName: 'io.github.hotdog-studio.aim.desktop' });
      assert.equal(result.win, undefined);
      assert.equal(result.directories.output, outputDir);
      assert.deepEqual(result.extraResources[0], { from: serverDir, to: 'aim', filter: ['**/*'] }, 'nothing is left out of the server folder');
    }
  });

  it('is still the Windows configuration when the real file is the one read: no linux block, no toolset, no desktop name', async () => {
    const result = await loadLikeThePackager(CONFIG_FILE);
    assert.equal(result.linux, undefined);
    assert.equal(result.toolsets, undefined);
    assert.equal(result.extraMetadata.desktopName, undefined);
    assert.deepEqual(result.win.target, [{ target: 'nsis', arch: ['x64'] }, { target: 'zip', arch: ['x64'] }]);
  });

  it('writes a module whose whole text is the import of the real file by its address and one default export with the run\'s values as literals', () => {
    const root = path.join(dir, 'repo-text');
    const file = writeLinuxConfig({ root, arch: 'arm64', version: '1.20.3', serverDir: path.join(root, 'a "b"'), outputDir: path.join(root, 'out') });
    const text = readFileSync(file, 'utf8');
    assert.ok(text.includes(`import { createConfig } from ${JSON.stringify(pathToFileURL(CONFIG_FILE).href)};`));
    assert.ok(text.includes("platform: 'linux'") && text.includes('arch: "arm64"') && text.includes('toolIds: []'));
    assert.ok(text.includes(`serverDir: ${JSON.stringify(path.join(root, 'a "b"'))}`), 'a quote in a path is escaped');
    assert.equal(text.includes('process.env'), false, 'no environment variable is read');
  });
});

describe('the Linux build', () => {
  const VERSION_LINUX = '1.20.3';
  const optionsFor = (arch, extra = {}) => ({ dirOnly: false, target: 'linux', arch, fetch: false, ...extra });

  /** A stand-in repo and a fake packager: the first run (--linux dir) makes the unpacked app, the second (--prepackaged) the AppImage. */
  function linuxWorld({ arch = 'x64', break: breakIt, appImage = true, updateFile = true, fails } = {}) {
    const root = path.join(dir, 'repo');
    put(path.join(root, 'package.json'), JSON.stringify({ name: 'aim', version: VERSION_LINUX }));
    put(path.join(root, 'dist', 'desktop', 'stale-from-an-older-build.txt'));
    const calls = [];
    const steps = [];
    const unpackedName = arch === 'x64' ? 'linux-unpacked' : 'linux-arm64-unpacked';
    const run = async (argv, { cwd, env }) => {
      calls.push({ argv, cwd, env, steps: [...steps] });
      if (argv[0] !== process.execPath) return 0;
      if (fails === calls.length) return 1;
      if (argv.includes('--prepackaged')) {
        steps.push('appimage');
        if (appImage) put(path.join(root, 'dist', 'desktop', appImageFileName(VERSION_LINUX, arch)), 'image');
        if (updateFile) put(path.join(root, 'dist', 'desktop', updateFileName(arch)), `version: ${VERSION_LINUX}\n`);
        return 0;
      }
      steps.push('unpacked');
      const appDir = path.join(root, 'dist', 'desktop', unpackedName);
      makeLinuxApp(appDir, { arch, version: VERSION_LINUX });
      breakIt?.(appDir);
      return 0;
    };
    const lines = [];
    const input = {
      root,
      app: path.join(root, 'apps', 'desktop'),
      cli: path.join(root, 'cli.js'),
      outDir: path.join(root, 'dist', 'desktop'),
      serverDir: path.join(root, 'dist', 'desktop-aim'),
      run,
      makeIcons: async () => steps.push('icons'),
      checkDownloads: async (request) => {
        steps.push('downloads:' + JSON.stringify(request));
        return [];
      },
      checkInputs: () => [],
      makeServer: async ({ out }) => {
        steps.push('server:' + path.basename(out));
        put(path.join(out, 'tools', 'linux-' + arch, 'ffmpeg', 'bin', 'ffmpeg'));
      },
      makeArchives: async () => steps.push('archives'),
      makeComponents: async () => steps.push('components'),
      putToolsBack: async () => steps.push('restore'),
      log: (line) => lines.push(line),
    };
    return { input, calls, steps, lines, root, unpackedName };
  }

  it('makes the icons, the shell and the server folder (with Node, for Linux), then the unpacked app, the checks, and only then the AppImage from that folder', async () => {
    const { input, calls, steps, root, unpackedName } = linuxWorld();
    const made = await buildDesktop({ ...input, options: optionsFor('x64') });
    assert.deepEqual(steps, ['downloads:{"full":true}', 'icons', 'server:desktop-aim', 'unpacked', 'appimage']);
    assert.deepEqual(calls.map((c) => c.argv.slice(0, 5)), [
      ['corepack', 'pnpm', '--filter', '@aim/desktop', 'build'],
      [process.execPath, path.join(root, 'cli.js'), '--config', linuxConfigFile(root, 'x64'), '--linux'],
      [process.execPath, path.join(root, 'cli.js'), '--config', linuxConfigFile(root, 'x64'), '--prepackaged'],
    ]);
    const unpacked = path.join(root, 'dist', 'desktop', unpackedName);
    assert.deepEqual(calls[1].argv.slice(5), ['dir', '--x64', '--publish', 'never']);
    assert.deepEqual(calls[2].argv.slice(5), [unpacked, '--linux', 'AppImage', '--x64', '--publish', 'never']);
    assert.equal(calls[1].cwd, path.join(root, 'apps', 'desktop'));
    assert.equal(calls[2].cwd, path.join(root, 'apps', 'desktop'));
    assert.equal(existsSync(path.join(root, 'dist', 'desktop', 'stale-from-an-older-build.txt')), false, 'an older build\'s files are cleared first, once');
    assert.equal(made.version, VERSION_LINUX);
    assert.equal(made.unpacked, unpacked);
    assert.equal(made.appImage, path.join(root, 'dist', 'desktop', 'AIM-1.20.3-linux-x86_64.AppImage'));
    assert.equal(made.updateFile, path.join(root, 'dist', 'desktop', 'latest-linux.yml'));
  });

  it('hands both packager runs a generated module as the configuration, not the real file (whose default export is the Windows configuration)', async () => {
    for (const arch of ['x64', 'arm64']) {
      const { input, calls, root } = linuxWorld({ arch });
      await buildDesktop({ ...input, options: optionsFor(arch) });
      const generated = path.join(root, 'dist', 'desktop-config', `electron-builder.linux-${arch}.config.mjs`);
      assert.equal(linuxConfigFile(root, arch), generated);
      assert.deepEqual(calls.slice(1).map((c) => c.argv[c.argv.indexOf('--config') + 1]), [generated, generated], arch);
      assert.equal(existsSync(generated), true, 'the module is left where the packager read it');
      assert.ok(generated.startsWith(path.join(root, 'dist') + path.sep), 'in dist, which git ignores');
    }
  });

  it('writes the generated module before the first packager run', async () => {
    const { input, root } = linuxWorld();
    let seen;
    const run = async (argv, request) => {
      if (argv[0] === process.execPath && seen === undefined) seen = existsSync(linuxConfigFile(root, 'x64'));
      return input.run(argv, request);
    };
    await buildDesktop({ ...input, run, options: optionsFor('x64') });
    assert.equal(seen, true);
  });

  it('runs none of the Windows steps: no archives of optional tools, no installer list, no tools put back, and no PE reading', async () => {
    const { input, steps, lines } = linuxWorld();
    await buildDesktop({ ...input, options: optionsFor('x64') });
    for (const windowsOnly of ['archives', 'components', 'restore']) assert.equal(steps.includes(windowsOnly), false, windowsOnly);
    assert.equal(lines.some((line) => /native modules/.test(line)), false);
  });

  it('says the layout is right (links only inside a tool\'s folder: the Windows line says none) and that the app is within the floor', async () => {
    const { input, lines } = linuxWorld();
    await buildDesktop({ ...input, options: optionsFor('x64') });
    assert.ok(lines.includes(`build-desktop: the layout is right (${requiredFiles('linux', 'x64').length} files, the shell's archive, the tools, links only inside a tool's folder)`), lines.join('\n'));
    assert.ok(lines.some((line) => /^build-desktop: the programs and libraries of the app are within the floor \(GLIBC_\d+\.\d+, GLIBCXX_[\d.]+, CXXABI_[\d.]+; 1 ELF file read\)$/.test(line)), lines.join('\n'));
  });

  it('builds the arm64 AppImage the same way, from linux-arm64-unpacked', async () => {
    const { input, calls, root } = linuxWorld({ arch: 'arm64' });
    const made = await buildDesktop({ ...input, options: optionsFor('arm64') });
    assert.deepEqual(calls[1].argv.slice(5), ['dir', '--arm64', '--publish', 'never']);
    assert.deepEqual(calls[2].argv.slice(5), [path.join(root, 'dist', 'desktop', 'linux-arm64-unpacked'), '--linux', 'AppImage', '--arm64', '--publish', 'never']);
    assert.equal(made.appImage, path.join(root, 'dist', 'desktop', 'AIM-1.20.3-linux-arm64.AppImage'));
    assert.equal(made.updateFile, path.join(root, 'dist', 'desktop', 'latest-linux-arm64.yml'));
  });

  it('with --dir stops at the unpacked app, checked: no AppImage is made or asked for', async () => {
    const { input, calls, steps } = linuxWorld({ appImage: false });
    const made = await buildDesktop({ ...input, options: optionsFor('x64', { dirOnly: true }) });
    assert.deepEqual(steps, ['downloads:{"full":false}', 'icons', 'server:desktop-aim', 'unpacked']);
    assert.equal(calls.length, 2);
    assert.equal(made.appImage, undefined);
  });

  it('never makes an AppImage of an app above the floor: the build fails naming the file and what it asks for, and the second packager run never starts', async () => {
    const { input, calls, root, steps } = linuxWorld({ break: (appDir) => put(path.join(appDir, 'resources', 'aim', 'node_modules', 'sharp', 'build', 'sharp.node'), elfNeeding(ABOVE_FLOOR)) });
    await assert.rejects(buildDesktop({ ...input, options: optionsFor('x64') }), (error) => {
      assert.match(error.message, /^the build is wrong \(1 problem\(s\)\):\n {2}resources\/aim\/node_modules\/sharp\/build\/sharp\.node asks for GLIBC_\d+\.\d+ of libc\.so\.6, above the floor /);
      assert.ok(error.message.includes(ABOVE_FLOOR));
      return true;
    });
    assert.equal(calls.filter((c) => c.argv.includes('--prepackaged')).length, 0);
    assert.equal(steps.includes('appimage'), false);
    assert.equal(existsSync(path.join(root, 'dist', 'desktop', 'AIM-1.20.3-linux-x86_64.AppImage')), false);
  });

  it('never makes an AppImage of an app whose tool lacks its licence text: the build fails naming the text and the tool, and the second packager run never starts', async () => {
    const { input, calls, steps } = linuxWorld({ break: (appDir) => rmSync(path.join(appDir, 'resources', 'aim', 'tools', 'linux-x64', 'rclone', 'COPYING')) });
    await assert.rejects(buildDesktop({ ...input, options: optionsFor('x64') }), /the build is wrong \(1 problem\(s\)\):\n {2}resources\/aim\/tools\/linux-x64\/rclone\/COPYING is missing: the licence text of rclone is not in the app; run corepack pnpm tools:fetch/);
    assert.equal(calls.filter((c) => c.argv.includes('--prepackaged')).length, 0);
    assert.equal(steps.includes('appimage'), false);
  });

  it('never makes an AppImage of an app whose set has a copyright file that points to a common text the set lacks: the build fails naming the set, the package and the text', async () => {
    const [kept] = shippedTools('linux-x64').perl.parts.map((part) => part.name);
    const { input, calls } = linuxWorld({ break: (appDir) => put(path.join(appDir, 'resources', 'aim', 'tools', 'linux-x64', 'perl', 'usr', 'share', 'doc', kept, 'copyright'), 'see /usr/share/common-licenses/Artistic') });
    await assert.rejects(buildDesktop({ ...input, options: optionsFor('x64') }), new RegExp(`the build is wrong \\(1 problem\\(s\\)\\):\\n {2}perl: ${kept}'s copyright file points to /usr/share/common-licenses/Artistic, which the set does not carry`));
    assert.equal(calls.filter((c) => c.argv.includes('--prepackaged')).length, 0);
  });

  it('names the missing marker and texts of a set whose folder is not in the app, and not a raw file error: the pointer check leaves a folder that is not there to the layout check', async () => {
    const { input, calls } = linuxWorld({ break: (appDir) => rmSync(path.join(appDir, 'resources', 'aim', 'tools', 'linux-x64', 'perl'), { recursive: true }) });
    await assert.rejects(buildDesktop({ ...input, options: optionsFor('x64') }), (error) => {
      assert.match(error.message, /^the build is wrong \(2 problem\(s\)\):\n {2}resources\/aim\/tools\/linux-x64\/perl\/usr\/share\/common-licenses holds no plain file: .*\n {2}resources\/aim\/tools\/linux-x64\/perl\/\.aim-tool\.json is missing or lists no packages: /);
      assert.doesNotMatch(error.message, /ENOENT/);
      return true;
    });
    assert.equal(calls.filter((c) => c.argv.includes('--prepackaged')).length, 0);
  });

  it('fails on a wrong layout, saying each problem, and makes no AppImage', async () => {
    const { input, calls } = linuxWorld({ break: (appDir) => rmSync(path.join(appDir, 'resources', 'aim', 'tools', 'linux-x64', 'shipped-programs.txt')) });
    await assert.rejects(buildDesktop({ ...input, options: optionsFor('x64') }), /the build is wrong \(1 problem\(s\)\):\n {2}resources\/aim\/tools\/linux-x64\/shipped-programs\.txt is missing/);
    assert.equal(calls.length, 2);
  });

  it('checks the floor between the two packager runs, by the check it is given', async () => {
    const { input, calls } = linuxWorld();
    const seen = [];
    await buildDesktop({ ...input, checkFloor: async (appDir) => {
      seen.push({ appDir: path.relative(input.root, appDir).split(path.sep).join('/'), packagerRuns: calls.filter((c) => c.argv[0] === process.execPath).length });
      return { problems: [], elf: 3, files: 40 };
    }, options: optionsFor('x64') });
    assert.deepEqual(seen, [{ appDir: 'dist/desktop/linux-unpacked', packagerRuns: 1 }]);
  });

  it('fails when the AppImage was not made', async () => {
    const { input } = linuxWorld({ appImage: false });
    await assert.rejects(buildDesktop({ ...input, options: optionsFor('x64') }), (error) => error.message.includes('AIM-1.20.3-linux-x86_64.AppImage was not made'));
  });

  it('fails when the packager wrote no update file beside the AppImage, naming it and only it', async () => {
    const { input } = linuxWorld({ updateFile: false });
    await assert.rejects(buildDesktop({ ...input, options: optionsFor('x64') }), (error) => error.message.includes('latest-linux.yml was not made') && !error.message.includes('AppImage was not made'));
  });

  it('fails when either packager run exits non-zero, saying which', async () => {
    await assert.rejects(buildDesktop({ ...linuxWorld({ fails: 2 }).input, options: optionsFor('x64') }), /electron-builder \(the unpacked app;.* exited with 1/);
    await assert.rejects(buildDesktop({ ...linuxWorld({ fails: 3 }).input, options: optionsFor('x64') }), /electron-builder \(the AppImage, made from the unpacked app;.* exited with 1/);
  });

  it('runs the packager with the update check off and, only with --fetch, the cache mode left as the environment has it, both runs', async () => {
    const plain = linuxWorld();
    await buildDesktop({ ...plain.input, options: optionsFor('x64') });
    assert.deepEqual(plain.calls.slice(1).map((c) => c.env), [{ NO_UPDATE_NOTIFIER: '1', ELECTRON_DOWNLOAD_CACHE_MODE: '0' }, { NO_UPDATE_NOTIFIER: '1', ELECTRON_DOWNLOAD_CACHE_MODE: '0' }]);
    const fetching = linuxWorld();
    await buildDesktop({ ...fetching.input, options: optionsFor('x64', { fetch: true }) });
    assert.deepEqual(fetching.calls.slice(1).map((c) => c.env), [{ NO_UPDATE_NOTIFIER: '1' }, { NO_UPDATE_NOTIFIER: '1' }]);
    assert.equal(fetching.steps.some((step) => step.startsWith('downloads')), false, '--fetch lets the packager download: nothing is checked first');
  });

  it('asks the layout check for the Linux list: a Windows file in the app is no help', async () => {
    const { input } = linuxWorld({ break: (appDir) => rmSync(path.join(appDir, 'aim')) });
    await assert.rejects(buildDesktop({ ...input, options: optionsFor('x64') }), /\n {2}aim is missing(\n|$)/);
  });
});

describe('the root package.json', () => {
  it('has the build:desktop script that runs this file', () => {
    const { scripts } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(scripts['build:desktop'], 'node scripts/build-desktop.mjs');
  });
});

// Node's rmSync ignores its retry options on Windows (it fails with EPERM after no time at all), so the output folder emptied before a build goes through the waiting removal (scripts/remove-waiting.mjs), which is tried.
describe('build-desktop.mjs: its removals wait for a lock', () => {
  it('imports removeWaitingSync and gives no rmSync retry options', () => {
    const source = readFileSync(path.join(import.meta.dirname, 'build-desktop.mjs'), 'utf8');
    assert.match(source, /import \{ removeWaitingSync \} from '\.\/remove-waiting\.mjs';/);
    assert.ok(!/maxRetries|retryDelay/.test(source), 'no removal of the script is given retry options');
  });
});
