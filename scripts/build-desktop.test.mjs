// Tests for scripts/build-desktop.mjs (Task 221, design 6.10): the argument parsing (what is refused, and what is accepted but not built yet), the file names of a stamped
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
import { buildProblems } from './app-checks.mjs';
import { stampVersion } from './ci-images.mjs';
import {
  BUILT,
  CONFIG_FILE,
  LINUX_REFUSED,
  REQUIRED_FILES,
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
  toolsProblems,
} from './build-desktop.mjs';
import { nativeModuleProblems } from './native-modules.mjs';
import { peBytes } from './test-pe.mjs';
import { loadManifest } from './tools-manifest.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const VERSION = '1.19.3';
/** The five optional tools the installer carries as archives of their own (D170), in the manifest's order. */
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

  it('refuse --target=linux with one sentence, whatever else is asked: the desktop app is built for Windows only', () => {
    assert.equal(LINUX_REFUSED, 'the desktop app is built for Windows only; the Linux app returns as an AppImage');
    for (const argv of [['--target=linux'], ['--target=linux', '--arch=arm64', '--dir'], ['--arch=arm64', '--target=linux', '--fetch']]) {
      assert.throws(() => parseArgs(argv), (error) => error instanceof UsageError && error.message === LINUX_REFUSED, argv.join(' '));
    }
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
    assert.throws(() => parseArgs(['--fast']), (error) => error.message.endsWith('usage: corepack pnpm build:desktop [--dir] [--fetch] [--target=win] [--arch=x64]'));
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
        // The packager's copy of the server folder leaves the optional tools out (the filter of apps/desktop/electron-builder.config.mjs): only ExifTool stays.
        rmSync(path.join(appDir, 'resources', 'aim', 'tools'), { recursive: true, force: true });
        put(path.join(appDir, 'resources', 'aim', 'tools', 'win32-x64', 'exiftool', 'exiftool.exe'));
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
    // The platform is Windows' and the architecture the options' (x64).
    assert.ok(source.includes('buildApp({ root, out, withNode: true, toolsFromFetchedDir: true, platform: PLATFORM, arch: options.arch })'));
    assert.ok(source.includes("const PLATFORM = 'win32';"));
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

  describe('the optional tools the installer carries as archives of their own (D170)', () => {
    const full = { dirOnly: false, target: 'win', arch: 'x64' };

    it('makes one archive for each of the five, from the server folder and into dist/desktop-tools, after the server folder and before the packager', async () => {
      const { input, archived, root } = world();
      await buildDesktop({ ...input, options: full });
      assert.deepEqual(archived, [{ serverDir: path.join(root, 'dist', 'desktop-aim'), key: 'win32-x64', ids: TOOLS, outDir: path.join(root, 'dist', 'desktop-tools'), say: undefined, packagerCallsBefore: 1 }]);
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
      assert.ok(source.includes('makeArchives = ({ serverDir, key, ids, outDir, say }) => makeToolArchives({ serverDir, key, ids, outDir, say }),'));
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
    assert.ok(source.includes('return serverInputProblems({ root, platform: PLATFORM, arch: options.arch });'));
  });
});

describe('the root package.json', () => {
  it('has the build:desktop script that runs this file', () => {
    const { scripts } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(scripts['build:desktop'], 'node scripts/build-desktop.mjs');
  });
});
