// Tests for the desktop app's packaging files: the pinned values of apps/desktop/electron-builder.config.mjs, the whole configuration checked
// against the packager's own schema (loading its validator downloads nothing), and the text of the installer script apps/desktop/build/installer.nsh: it asks a running AIM
// to quit and waits, handles both exit codes, and ends no process. Running the installer itself is checked by hand. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { appImageFileName } from './appimage-build.mjs';
import { shippedToolIds } from './installer-tools.mjs';
import { loadManifest } from './tools-manifest.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const APP = path.join(ROOT, 'apps', 'desktop');
const read = (...parts) => readFileSync(path.join(ROOT, ...parts), 'utf8');
const json = (...parts) => JSON.parse(read(...parts));

/** `text` without the forms of the organisation's GitHub name that name no holder: the application id, and (when `own`: the text is the configuration's own) the release's `owner` as the configuration writes it. */
const withoutAllowed = (text, own, owner) => ['io.github.hotdog-studio.aim', ...(own ? [`"owner":"${owner}"`, `owner: '${owner}'`] : [])].reduce((rest, name) => rest.replaceAll(name, ''), text);

/** What opens a block in an NSIS script, and what closes one: the macro, the function, the section and its group, the page, and every conditional the compiler knows (`!if`, `!ifdef`, `!ifndef`, `!ifmacrodef`, `!ifmacrondef`). */
const BLOCK_OPENERS = ['!macro', 'Function', 'Section', 'SectionGroup', 'PageEx', '!if', '!ifdef', '!ifndef', '!ifmacrodef', '!ifmacrondef'];
const BLOCK_CLOSERS = ['!macroend', 'FunctionEnd', 'SectionEnd', 'SectionGroupEnd', 'PageExEnd', '!endif'];

/** `lines` without the text of block comments (from the opener `/` and `*` to the closer `*` and `/`): a line that opens one keeps what comes before it, one that closes one keeps what comes after. */
function withoutBlockComments(lines) {
  let inside = false;
  return lines.map((line) => {
    let kept = '';
    let rest = line;
    while (rest !== '') {
      const edge = inside ? rest.indexOf('*/') : rest.indexOf('/*');
      if (edge === -1) {
        if (!inside) kept += rest;
        rest = '';
      } else {
        if (!inside) kept += rest.slice(0, edge);
        inside = !inside;
        rest = rest.slice(edge + 2);
      }
    }
    return kept;
  });
}

/** Is the line at `index` of `lines` outside every block: as many blocks closed as opened above it. The compiler's words are read in any case, after any white space, and not inside a block comment. */
function atTopLevel(lines, index) {
  const first = withoutBlockComments(lines.slice(0, index)).map((line) => line.trim().split(/\s+/)[0].toLowerCase());
  const count = (words) => first.filter((word) => words.some((one) => one.toLowerCase() === word)).length;
  return count(BLOCK_OPENERS) === count(BLOCK_CLOSERS);
}

const config = await import(pathToFileURL(path.join(APP, 'electron-builder.config.mjs')).href);
const manifest = loadManifest();
const sample = config.createConfig({ version: '1.19.3', serverDir: path.join(ROOT, 'dist', 'x-aim'), outputDir: path.join(ROOT, 'dist', 'x-out') });


/** The packager's own code, loaded from where pnpm installed it (the desktop package depends on it; this file only reads it). */
const fromDesktop = createRequire(path.join(APP, 'package.json'));
const builderDir = path.dirname(fromDesktop.resolve('electron-builder/package.json'));
const fromBuilder = createRequire(path.join(builderDir, 'package.json'));
const libDir = path.dirname(fromBuilder.resolve('app-builder-lib/package.json'));

describe('the updater\'s cache folder', () => {
  it('is the name the packager writes into app-update.yml (updaterCacheDirName), which the install check removes the folder by', () => {
    const { AppInfo } = createRequire(path.join(libDir, 'package.json'))(path.join(libDir, 'out', 'appInfo.js'));
    const info = new AppInfo({ metadata: { ...sample.extraMetadata }, config: sample }, null);
    assert.equal(typeof config.UPDATER_CACHE_DIR, 'string');
    assert.equal(config.UPDATER_CACHE_DIR, info.updaterCacheDirName);
    assert.equal(config.UPDATER_CACHE_DIR, 'aim-updater');
  });
});

describe('the pins', () => {
  it('Electron and the packager are the versions the lockfile pins, and the configuration names the installed Electron\'s version', () => {
    const desktop = json('apps', 'desktop', 'package.json');
    assert.equal(desktop.devDependencies.electron, '45.3.4');
    assert.equal(desktop.devDependencies['electron-builder'], '26.18.1');
    assert.equal(config.ELECTRON_VERSION, '45.3.4');
    assert.equal(sample.electronVersion, JSON.parse(readFileSync(fromDesktop.resolve('electron/package.json'), 'utf8')).version);
    assert.equal(JSON.parse(readFileSync(path.join(builderDir, 'package.json'), 'utf8')).version, '26.18.1');
  });

  it('is the release\'s version, from the root package.json, in the app\'s own metadata', () => {
    assert.equal(sample.extraMetadata.version, '1.19.3');
    assert.equal(config.default.extraMetadata.version, json('package.json').version);
    assert.equal(config.releaseVersion(), json('package.json').version);
  });

  it('refuses a root package.json with no plain MAJOR.MINOR.PATCH version', () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'aim-version-'));
    try {
      for (const version of ['1.19', '1.19.0-rc1', 'abc', 19]) {
        writeFileSync(path.join(folder, 'package.json'), JSON.stringify({ version }));
        assert.throws(() => config.releaseVersion(folder), /no MAJOR\.MINOR\.PATCH version/, String(version));
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe('the identity', () => {
  it('is the product AIM, the application id io.github.hotdog-studio.aim, and a person as publisher', () => {
    const desktop = json('apps', 'desktop', 'package.json');
    assert.equal(sample.productName, 'AIM');
    assert.equal(desktop.productName, 'AIM', 'the packaged package.json names the product too (Electron\'s data folder takes it from there)');
    assert.equal(sample.appId, 'io.github.hotdog-studio.aim');
    assert.equal(desktop.author.name, 'Thomas Southcott');
    assert.equal(sample.copyright, 'Copyright © 2026 Thomas Southcott');
    assert.equal(config.PUBLISHER, 'Thomas Southcott');
  });

  it('names no company anywhere (the organisation is a GitHub name, never a holder)', () => {
    // The organisation's GitHub name stands in two places: the application id (anywhere), and the owner of the release the updater reads (the configuration's own texts only). Neither names a holder.
    const texts = [
      [JSON.stringify(sample), true],
      [read('apps', 'desktop', 'package.json'), false],
      [read('apps', 'desktop', 'build', 'installer.nsh'), false],
      [read('apps', 'desktop', 'electron-builder.config.mjs'), true],
    ];
    for (const [text, own] of texts) assert.doesNotMatch(withoutAllowed(text, own, sample.publish.owner), /hotdog[ .-]?studio|\bInc\b|\bLtd\b|\bLLC\b|\bGmbH\b/i);
  });

  it('allows the release\'s owner in the configuration\'s own text only: the same words in another file are a company named', () => {
    const owner = sample.publish.owner;
    for (const form of [`"owner":"${owner}"`, `owner: '${owner}'`]) {
      assert.doesNotMatch(withoutAllowed(form, true, owner), /hotdog/i, `${form} in the configuration`);
      assert.match(withoutAllowed(form, false, owner), /hotdog-studio/, `${form} anywhere else`);
    }
    assert.doesNotMatch(withoutAllowed('io.github.hotdog-studio.aim', false, owner), /hotdog/i, 'the application id is allowed anywhere');
  });

  it('puts the shell in the archive and the server folder beside it, as resources/aim', () => {
    assert.equal(config.SERVER_FOLDER, 'aim');
    assert.deepEqual(sample.extraResources[0], { from: path.join(ROOT, 'dist', 'x-aim'), to: 'aim', filter: config.serverFilter(shippedToolIds(manifest, 'win32-x64')) });
    assert.equal(sample.asar, true);
    assert.deepEqual(sample.files, ['dist/**/*', 'static/**/*']);
    assert.equal(json('apps', 'desktop', 'package.json').main, 'dist/main.cjs');
    // The two PNG icons go into every build, and the .ico files are the Windows block's.
    assert.deepEqual(
      sample.extraResources.slice(1).map((r) => r.to),
      ['THIRD-PARTY-NOTICES.md', 'LICENSE.txt', 'icons/icon.png', 'icons/icon-unread.png'],
    );
    assert.deepEqual(
      sample.win.extraResources.map((r) => r.to),
      ['icons/icon.ico', 'icons/icon-unread.ico'],
    );
    assert.equal(sample.linux, undefined, 'no Linux block in the Windows configuration');
  });
});

describe('the tools the installer carries apart', () => {
  const ids = ['ffmpeg', 'rclone', 'restic', 'dnglab', 'hugin'];

  it('leaves the folder of each of the five optional tools out of the packager\'s copy of the server folder, and nothing else', () => {
    assert.deepEqual(shippedToolIds(manifest, 'win32-x64'), ids);
    assert.deepEqual(sample.extraResources[0].filter, ['**/*', ...ids.map((id) => `!tools/win32-x64/${id}{,/**/*}`)]);
    assert.equal(sample.extraResources[0].filter.length, 6);
    assert.deepEqual(config.createConfig({ version: '1.19.3', toolIds: [] }).extraResources[0].filter, ['**/*'], 'with no tool to leave out, everything is copied');
  });

  it('is read by the packager as such: the files of a tool\'s folder (the marker, a file in a folder, the folder itself) are not copied, a file of any other folder is, and so is a folder that only starts with the tool\'s name', () => {
    const { FileMatcher } = fromBuilder(path.join(libDir, 'out', 'fileMatcher.js'));
    const from = path.join(ROOT, 'dist', 'x-aim');
    const keep = new FileMatcher(from, 'aim', (text) => text, sample.extraResources[0].filter).createFilter();
    const stat = (directory) => ({ isDirectory: () => directory, isFile: () => !directory, isSymbolicLink: () => false });
    const copied = (relative, directory = false) => keep(path.join(from, ...relative.split('/')), stat(directory));
    for (const id of ids) {
      assert.equal(copied(`tools/win32-x64/${id}`, true), false, id);
      assert.equal(copied(`tools/win32-x64/${id}/.aim-tool.json`), false, `${id}'s marker`);
      assert.equal(copied(`tools/win32-x64/${id}/share/a/b.txt`), false, `${id}'s file in a folder`);
      assert.equal(copied(`tools/win32-x64/${id}x/a.txt`), true, `a folder named like ${id} and more`);
    }
    for (const kept of ['AIM-helper.exe', 'node/node.exe', 'tools', 'tools/win32-x64', 'tools/win32-x64/exiftool/exiftool.exe', 'tools/linux-x64/ffmpeg/ffmpeg']) assert.equal(copied(kept, kept === 'tools' || kept === 'tools/win32-x64'), true, kept);
  });

  it('stays without the packager\'s own desktop shortcut: the installer makes it itself when the box is ticked (installer.nsh)', () => {
    assert.equal(sample.nsis.createDesktopShortcut, false);
  });
});

describe('the form of the installer and the zip', () => {
  it('is a short wizard for the signed-in user: not one click, not per machine, no elevation to ask for, no folder page; the installer runs at the user\'s own level (its template: RequestExecutionLevel user), with a Start menu entry and the user\'s data left on uninstall', () => {
    assert.equal(sample.nsis.oneClick, false);
    assert.equal(sample.nsis.perMachine, false);
    assert.equal(sample.nsis.allowElevation, false, 'no all-users choice: the packager then defines no MULTIUSER_INSTALLMODE_ALLOW_ELEVATION');
    assert.equal(sample.nsis.allowToChangeInstallationDirectory, undefined, 'no folder page: the install folder is %LOCALAPPDATA%\\Programs\\AIM');
    assert.equal(sample.nsis.selectPerMachineByDefault, undefined);
    const template = readFileSync(path.join(libDir, 'templates', 'nsis', 'installer.nsi'), 'utf8').replaceAll('\r\n', '\n');
    assert.ok(template.includes('!else\n  RequestExecutionLevel user\n!endif'), 'without INSTALL_MODE_PER_ALL_USERS the installer asks for no elevation');
    assert.equal(sample.win.requestedExecutionLevel, 'asInvoker');
    assert.equal(sample.nsis.createStartMenuShortcut, true);
    assert.equal(sample.nsis.deleteAppDataOnUninstall, false);
  });

  it('is in English only, so that every page and button reads as the wizard\'s texts say (the one language the app has)', () => {
    assert.equal(sample.nsis.multiLanguageInstaller, false);
    assert.equal(sample.nsis.displayLanguageSelector, undefined);
    assert.equal(sample.nsis.runAfterFinish, undefined, 'the Finish page is ours: its "Run AIM" box is not the packager\'s switch');
  });

  it('reads the options the way the pins above rely on: the assisted installer defines what the packager\'s source says it defines', () => {
    const source = readFileSync(path.join(libDir, 'out', 'targets', 'nsis', 'NsisTarget.js'), 'utf8');
    assert.ok(source.includes('if (options.allowElevation !== false) {\n                defines.MULTIUSER_INSTALLMODE_ALLOW_ELEVATION = null;'));
    assert.ok(source.includes('if (options.perMachine === true) {\n            defines.INSTALL_MODE_PER_ALL_USERS = null;'));
    assert.ok(source.includes('if (!oneClick || options.perMachine === true) {\n            defines.INSTALL_MODE_PER_ALL_USERS_REQUIRED = null;'));
    const langs = readFileSync(path.join(libDir, 'out', 'targets', 'nsis', 'nsisLang.js'), 'utf8');
    assert.ok(langs.includes('this.isMultiLang = options.multiLanguageInstaller !== false;'), 'the one switch that leaves English as the only language');
    assert.ok(langs.includes('this.langs = ["en_US"];'));
  });

  it('builds the NSIS installer and the zip for x64 only', () => {
    assert.deepEqual(sample.win.target, [
      { target: 'nsis', arch: ['x64'] },
      { target: 'zip', arch: ['x64'] },
    ]);
  });

  it('names its files AIM-<version>-win-x64-setup.exe and AIM-<version>-win-x64.zip', () => {
    assert.equal(sample.nsis.artifactName, 'AIM-${version}-win-${arch}-setup.${ext}');
    assert.equal(sample.win.artifactName, 'AIM-${version}-win-${arch}.${ext}');
  });

  it('feeds the updater from the GitHub release, with no differential package, no blockmap and no elevation helper', () => {
    assert.equal(sample.nsis.differentialPackage, false);
    assert.equal(sample.nsis.packElevateHelper, false);
    assert.deepEqual(sample.publish, { provider: 'github', owner: 'hotdog-studio', repo: 'aim' }, 'the packager writes app-update.yml into the app and latest.yml beside the installer');
  });

  it('uses the installer script of build/installer.nsh, which exists in the packager\'s build resources folder', () => {
    assert.equal(sample.directories.buildResources, 'build');
    assert.equal(sample.nsis.include, 'installer.nsh');
    assert.ok(readdirSync(path.join(APP, 'build')).includes('installer.nsh'));
  });
});

describe('unsigned', () => {
  /** Every key of the configuration, at any depth. */
  const keysOf = (value) => (value !== null && typeof value === 'object' ? Object.entries(value).flatMap(([key, child]) => [key, ...keysOf(child)]) : []);

  it('holds no certificate, signing tool or Azure setting, and turns the signing of every program off', () => {
    const signing = keysOf(sample).filter((key) => /cert|signtool|azure|csc|forceCodeSigning|publisherName|sign(?:Dlls|Exts)/i.test(key));
    assert.deepEqual(signing, []);
    assert.equal(sample.win.signExecutable, false);
  });
});

describe('the names the packager derives from the metadata of the app', () => {
  const { AppInfo } = fromBuilder('app-builder-lib/out/appInfo');
  const { getWindowsInstallationDirName } = fromBuilder('app-builder-lib/out/targets/targetUtil');
  // The packaged package.json is the desktop package's with extraMetadata laid over it; the packager's own AppInfo reads names from it (and the config).
  const metadata = { ...json('apps', 'desktop', 'package.json'), ...sample.extraMetadata };
  const appInfo = new AppInfo({ metadata, config: sample, devMetadata: null }, undefined, sample.win);

  it('installs into a folder named AIM, whichever name the packager takes it from: the product name (the assisted installer) or the name of the package (the one-click one), targetUtil.js getWindowsInstallationDirName', () => {
    // The flag the packager passes is read out of its source, not restated: these three lines of NsisTarget.js are the whole computation, and the test fails if any of them changes.
    const source = readFileSync(path.join(libDir, 'out', 'targets', 'nsis', 'NsisTarget.js'), 'utf8');
    assert.ok(source.includes('const oneClick = options.oneClick !== false;'));
    assert.ok(source.includes('const isPerMachine = options.perMachine === true;'));
    assert.ok(source.includes('APP_FILENAME: (0, targetUtil_1.getWindowsInstallationDirName)(appInfo, !oneClick || isPerMachine),'));
    const oneClick = sample.nsis.oneClick !== false;
    const isPerMachine = sample.nsis.perMachine === true;
    assert.equal(getWindowsInstallationDirName(appInfo, !oneClick || isPerMachine), 'AIM');
    assert.equal(getWindowsInstallationDirName(appInfo, false), 'AIM', 'the packager\'s own function, with the name of the package');
    assert.equal(getWindowsInstallationDirName(appInfo, true), 'AIM');
  });

  it('gives the packaged package.json the plain name AIM (the workspace package keeps @aim/desktop), and the product name, which names Electron data folder, the same', () => {
    assert.equal(sample.extraMetadata.name, 'AIM');
    assert.equal(json('apps', 'desktop', 'package.json').name, '@aim/desktop');
    assert.equal(metadata.productName, 'AIM');
    assert.equal(appInfo.name, 'AIM');
    assert.equal(appInfo.sanitizedName, 'AIM');
    assert.equal(appInfo.productFilename, 'AIM');
  });

  it('derives nothing else from the name that a user sees: the application id, the install key and the user-model id come from the application id', () => {
    assert.equal(appInfo.id, 'io.github.hotdog-studio.aim');
    assert.equal(appInfo.version, '1.19.3');
    assert.equal(appInfo.companyName, 'Thomas Southcott');
  });
});

describe('what the packager downloads', () => {
  const callersOf = (name) => {
    const found = [];
    const walk = (folder) => {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const file = path.join(folder, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (entry.name.endsWith('.js') && readFileSync(file, 'utf8').includes(name)) found.push(path.relative(path.join(libDir, 'out'), file).replaceAll(path.sep, '/'));
      }
    };
    walk(path.join(libDir, 'out'));
    return found.toSorted();
  };

  it('sets no toolset: nothing of the winCodeSign family is fetched for an unsigned Windows build (the packager edits the icon and version of AIM.exe in JavaScript, util/resEdit.js)', () => {
    assert.equal(sample.toolsets, undefined);
    assert.deepEqual(callersOf('getRceditBundle'), ['toolsets/windows.js'], 'nothing calls the rcedit download');
    assert.deepEqual(callersOf('getSignToolPath'), ['codeSign/windowsSignToolManager.js', 'toolsets/windows.js']);
    assert.deepEqual(callersOf('getWindowsKitsBundle'), ['targets/AppxTarget.js', 'toolsets/windows.js']);
    assert.ok(readFileSync(path.join(libDir, 'out', 'winPackager.js'), 'utf8').includes('editWindowsResources'), 'resources are edited by resedit');
    assert.ok(!sample.win.target.some((t) => t.target === 'appx' || t === 'appx'), 'no AppX target, the other user of the kits');
    assert.equal(sample.win.signExecutable, false);
  });

  it('downloads, for the NSIS installer, the default (legacy) toolset: nsis-3.0.4.1 and its resources, by the hashes the packager holds', () => {
    assert.equal(sample.toolsets, undefined);
    const source = readFileSync(path.join(libDir, 'out', 'toolsets', 'windows.js'), 'utf8');
    assert.ok(source.includes('"nsis-3.0.4.1", "nsis-3.0.4.1.7z", "9877df902530f96357d13a7a31ae2b9df67f48b11ffc9a1700a7c961574ec5fa")'));
    assert.ok(source.includes('"nsis-resources-3.4.1", "nsis-resources-3.4.1.7z", "593a9a92ef958321293ac6a2ee61e64bf1bd543142a5bd6b3d310709cc924103")'));
    const sevenZip = readFileSync(path.join(libDir, 'out', 'toolsets', '7zip.js'), 'utf8');
    assert.ok(sevenZip.includes('"7zip-win-x64.tar.gz": "be071f15bd6da2f78fe81c6ddef2009b0c4d8a51f36b780cb806c7e6df95e1b3"'));
  });

  it('gives the packager an .ico of 256 pixels and more, so that it fetches no icon tool', () => {
    assert.equal(sample.win.icon, 'icons/icon.ico');
    assert.match(read('.gitignore'), /^apps\/desktop\/build\/icons\/$/m);
  });

  it('leaves the warnings of the NSIS compiler to fail the build: the packager shows its output only under DEBUG, so nothing may turn them off', () => {
    assert.equal(sample.nsis.warningsAsErrors, undefined);
  });
});

describe('a packaged AIM is no general-purpose runtime (the fuses)', () => {
  it('turns Node mode, NODE_OPTIONS, --inspect and the extra privileges of file: pages off, and loads the app from the archive only, with its integrity checked', () => {
    assert.deepEqual(sample.electronFuses, {
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      onlyLoadAppFromAsar: true,
      enableEmbeddedAsarIntegrityValidation: true,
      grantFileProtocolExtraPrivileges: false,
    });
  });

  it("keeps the shell's two pages outside the archive, where the shell loads them from (the fuse off, a file: page is read from a plain folder)", () => {
    assert.deepEqual(sample.asarUnpack, ['static/**']);
    assert.ok(sample.files.includes('static/**/*'), 'the pages are still packed, and then unpacked');
  });

  it("is what the app smoke expects of the built program: every fuse as configured, none overridden there", () => {
    const smoke = read('scripts/preflight-app.mjs');
    assert.doesNotMatch(smoke, /grantFileProtocolExtraPrivileges:\s*true/, 'the smoke reads the configuration whole');
    assert.match(smoke, /FuseV1Options, \{ \.\.\.FUSES \}\]/);
  });

  it('is a copy: changing one configuration never changes the next', () => {
    const one = config.createConfig({ version: '1.0.0' });
    one.electronFuses.runAsNode = true;
    assert.equal(config.createConfig({ version: '1.0.0' }).electronFuses.runAsNode, false);
  });
});

describe('the configuration: the Windows packager\'s metadata', () => {
  it('holds name and version and no homepage: the installer writes a homepage into the uninstall entry as four links', () => {
    assert.deepEqual(sample.extraMetadata, { name: 'AIM', version: '1.19.3' });
    assert.deepEqual(config.default.extraMetadata, { name: 'AIM', version: json('package.json').version });
    assert.equal(JSON.stringify(sample).includes('homepage'), false);
    assert.equal(JSON.stringify(sample).includes('desktopName'), false);
    assert.equal(config.default.extraMetadata.homepage, undefined);
    assert.equal(sample.beforeBuild(), false);
  });

  it('carries the PNG icons the app\'s own window and tray read and no .ico', () => {
    assert.deepEqual(sample.extraResources.filter((r) => r.to.startsWith('icons/')).map((r) => r.to), ['icons/icon.png', 'icons/icon-unread.png']);
    assert.ok(sample.win.extraResources.every((r) => r.to.endsWith('.ico')));
  });
});

describe('Electron\'s zip', () => {
  it('is pinned to the hash of the installed Electron package: Windows x64 and the two Linux zips', () => {
    const published = JSON.parse(readFileSync(fromDesktop.resolve('electron/checksums.json'), 'utf8'));
    const names = ['electron-v45.3.4-win32-x64.zip', 'electron-v45.3.4-linux-x64.zip', 'electron-v45.3.4-linux-arm64.zip'];
    assert.deepEqual(Object.keys(config.ELECTRON_CHECKSUMS).toSorted(), names.toSorted());
    for (const name of names) assert.equal(config.ELECTRON_CHECKSUMS[name], published[name], name);
    assert.deepEqual(config.electronZipName('win32', 'x64'), names[0]);
    assert.equal(config.ELECTRON_ZIP, names[0], 'the Windows name keeps its old constant');
    assert.deepEqual(sample.electronDownload, { checksums: config.ELECTRON_CHECKSUMS });
    assert.notEqual(sample.electronDownload.checksums, config.ELECTRON_CHECKSUMS, 'a copy');
  });

  it('are one set of fuses for every platform: the object has no platform in it', () => {
    assert.equal(Object.keys(config.FUSES).length, 6);
    assert.deepEqual(sample.electronFuses, config.FUSES);
  });
});

describe('the Linux configuration: an AppImage on the static runtime', () => {
  const serverDir = path.join(ROOT, 'dist', 'x-aim');
  const linuxConfig = (arch = 'x64') => config.createConfig({ version: '1.20.3', serverDir, outputDir: path.join(ROOT, 'dist', 'x-out'), platform: 'linux', arch });
  const linux = linuxConfig();

  it('builds an AppImage for the architecture asked, named aim inside, in the Graphics and Photography categories', () => {
    for (const arch of ['x64', 'arm64']) {
      const { linux: block } = linuxConfig(arch);
      assert.deepEqual(block.target, [{ target: 'AppImage', arch: [arch] }], arch);
      assert.equal(block.executableName, 'aim');
      assert.equal(block.category, 'Graphics;Photography');
    }
  });

  it('names its file AIM-<version>-linux-<arch>.AppImage, the name the container build copies out (appimage-build.mjs holds the one rule)', () => {
    assert.equal(linux.linux.artifactName, 'AIM-${version}-linux-${arch}.${ext}');
    const expand = (pattern, arch) => pattern.replace('${version}', '1.20.3').replace('${arch}', arch).replace('${ext}', 'AppImage');
    assert.equal(expand(linux.linux.artifactName, 'x86_64'), appImageFileName('1.20.3', 'x64'), 'the packager says x86_64 for an x64 AppImage');
    assert.equal(expand(linux.linux.artifactName, 'arm64'), appImageFileName('1.20.3', 'arm64'));
  });

  it('pins the static runtime: toolset appimage 1.0.3, which needs no libfuse2 on the user\'s machine, with the hash the packager holds for its archive', () => {
    assert.deepEqual(linux.toolsets, { appimage: '1.0.3' });
    const source = readFileSync(path.join(libDir, 'out', 'toolsets', 'linux.js'), 'utf8');
    assert.ok(source.includes('"1.0.3": {\n        "appimage-tools-runtime-20251108.tar.gz": "84021a78ee214ae6fd33a2d62a92ba25542dd10bc86bf117a9b2d0bba44e7665",'));
  });

  it('gives the window, the menu entry and the AppImage\'s own entry one name: the shell\'s entry name and .desktop, and that name as StartupWMClass in the AppImage\'s entry', () => {
    const autostart = read('apps', 'desktop', 'src', 'autostart.ts');
    const entryName = /export const ENTRY_NAME = '([^']+)'/.exec(autostart)?.[1];
    assert.equal(entryName, 'io.github.hotdog-studio.aim');
    assert.deepEqual(linux.extraMetadata, { name: 'AIM', version: '1.20.3', desktopName: `${entryName}.desktop` });
    assert.deepEqual(linux.linux.desktop, { entry: { StartupWMClass: entryName } });
  });

  it('carries the icon set: the packager\'s own icon is the linux folder of the build resources, and the same folder goes into resources/icons/linux for the shell to copy', () => {
    assert.equal(linux.linux.icon, 'icons/linux');
    assert.equal(path.join(APP, linux.directories.buildResources, linux.linux.icon), path.join(APP, 'build', 'icons', 'linux'));
    assert.deepEqual(linux.linux.extraResources, [{ from: path.join(APP, 'build', 'icons', 'linux'), to: 'icons/linux' }]);
    assert.deepEqual(linux.extraResources.filter((r) => r.to.startsWith('icons/')).map((r) => r.to), ['icons/icon.png', 'icons/icon-unread.png']);
  });

  it('holds no .ico, no Windows block and no installer: the Windows files are the Windows configuration\'s', () => {
    assert.equal(JSON.stringify(linux).includes('.ico'), false);
    assert.equal(linux.win, undefined);
    assert.equal(linux.nsis, undefined);
    assert.equal(linux.mac, undefined);
  });

  it('leaves nothing out of the server folder: an AppImage has no installer to add a tool later, so every tool stays inside', () => {
    for (const arch of ['x64', 'arm64']) {
      const { extraResources } = linuxConfig(arch);
      assert.deepEqual(extraResources[0], { from: serverDir, to: 'aim', filter: config.serverFilter([], `linux-${arch}`) });
      assert.deepEqual(extraResources[0].filter, ['**/*']);
    }
    assert.deepEqual(config.serverFilter(['ffmpeg'], 'linux-arm64'), ['**/*', '!tools/linux-arm64/ffmpeg{,/**/*}'], 'the filter takes the key of the platform it is for');
  });

  it('shares what the two platforms share: the identity, the archive, the fuses, the pinned Electron with every hash, and the same release to read updates from', () => {
    for (const key of ['appId', 'productName', 'copyright', 'electronVersion', 'asar', 'asarUnpack', 'files', 'electronFuses', 'directories']) {
      assert.deepEqual(linux[key], key === 'directories' ? { ...sample.directories, output: path.join(ROOT, 'dist', 'x-out') } : sample[key], key);
    }
    assert.deepEqual(linux.electronDownload, { checksums: config.ELECTRON_CHECKSUMS });
    assert.deepEqual(linux.publish, sample.publish);
    assert.deepEqual(linux.publish, { provider: 'github', owner: 'hotdog-studio', repo: 'aim' });
    assert.equal(linux.beforeBuild(), false);
    assert.deepEqual(linux.extraResources.slice(1, 3).map((r) => r.to), ['THIRD-PARTY-NOTICES.md', 'LICENSE.txt']);
  });

  it('is the Windows configuration unchanged when no platform is named, and when win32 is', () => {
    assert.deepEqual(config.createConfig({ version: '1.19.3', serverDir: path.join(ROOT, 'dist', 'x-aim'), outputDir: path.join(ROOT, 'dist', 'x-out'), platform: 'win32', arch: 'x64' }).win, sample.win);
    assert.equal(sample.toolsets, undefined);
    assert.equal(sample.linux, undefined);
    assert.deepEqual(sample.extraMetadata, { name: 'AIM', version: '1.19.3' });
  });

  it('refuses a platform or an architecture it has no build for', () => {
    assert.throws(() => config.createConfig({ version: '1.20.3', platform: 'darwin' }), /no configuration for darwin/);
    assert.throws(() => config.createConfig({ version: '1.20.3', platform: 'linux', arch: 'ia32' }), /linux has no ia32 build/);
    assert.throws(() => config.createConfig({ version: '1.20.3', platform: 'win32', arch: 'arm64' }), /win32 has no arm64 build/);
  });

  it('is accepted by the packager\'s own check, for both architectures, and the check fails on a wrong value of it', async () => {
    const { validateConfiguration } = fromBuilder('app-builder-lib/out/util/config/config');
    const debugLogger = { isEnabled: false, add: () => undefined };
    for (const arch of ['x64', 'arm64']) await assert.doesNotReject(validateConfiguration(linuxConfig(arch), debugLogger), arch);
    await assert.rejects(validateConfiguration({ ...linux, linux: { ...linux.linux, executableArgs: 'not a list' } }, debugLogger), /executableArgs/);
    await assert.rejects(validateConfiguration({ ...linux, toolsets: { appimage: 1 } }, debugLogger), /appimage|toolsets/);
  });
});

describe('no native module is rebuilt, and no package manager is asked', () => {
  it('answers false to the packager\'s beforeBuild (the app\'s node_modules are handled outside it), and sets no rebuild', () => {
    assert.equal(sample.beforeBuild(), false);
    assert.notEqual(sample.npmRebuild, true);
    assert.notEqual(sample.nodeGypRebuild, true);
    assert.notEqual(sample.buildDependenciesFromSource, true);
  });

  it('does so in a way the packager honours: its install step returns before any rebuild once beforeBuild answers false', () => {
    const source = readFileSync(path.join(libDir, 'out', 'packager.js'), 'utf8');
    const step = source.slice(source.indexOf('async installAppDependencies'));
    assert.match(step, /_nodeModulesHandledExternally = !performDependenciesInstallOrRebuild;\s+if \(!performDependenciesInstallOrRebuild\) {\s+return;/);
    assert.ok(step.indexOf('performDependenciesInstallOrRebuild') < step.indexOf('yarn_1.installOrRebuild'), 'the rebuild comes after the check');
  });
});

describe('the packager\'s own check of the configuration', () => {
  const { validateConfiguration } = fromBuilder('app-builder-lib/out/util/config/config');
  const debugLogger = { isEnabled: false, add: () => undefined };

  it('accepts it (the packager\'s JSON schema, loaded from node_modules: nothing is downloaded or built)', async () => {
    await assert.doesNotReject(validateConfiguration(sample, debugLogger));
    await assert.doesNotReject(validateConfiguration({ ...sample, beforeBuild: undefined }, debugLogger));
  });

  it('is a check that can fail: a wrong value and an unknown key are refused', async () => {
    await assert.rejects(validateConfiguration({ ...sample, nsis: { ...sample.nsis, oneClick: 'yes please' } }, debugLogger), /oneClick/);
    await assert.rejects(validateConfiguration({ ...sample, electronFuses: { ...sample.electronFuses, runAsNodee: false } }, debugLogger), /runAsNodee|electronFuses/);
    await assert.rejects(validateConfiguration({ ...sample, toolsets: { winCodeSign: '9.9.9' } }, debugLogger), /winCodeSign|toolsets/);
  });
});

/** What the installer's status text says, in the order it says it: the generated include's "Installing <tool>…" lines come between "Installing AIM…" and "Creating shortcuts…" (scripts/installer-components.test.mjs). */
const STATUS_LINES = [
  'AIM is being closed. If it is finishing a file, setup waits for it and goes on by itself.',
  'AIM is closed.',
  'Removing the old version\u2026',
  'Installing AIM\u2026',
  'Creating shortcuts\u2026',
];

describe('the installer script', () => {
  const script = read('apps', 'desktop', 'build', 'installer.nsh');
  const code = script
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');

  it('tells a top-level line from one inside a macro, a function, a section, a page or any of the compiler\'s conditions (so the CRCCheck test below can fail)', () => {
    const at = (...lines) => atTopLevel(lines, lines.findIndex((line) => line.trim() === 'CRCCheck off'));
    assert.equal(at('!macro a', '!macroend', 'CRCCheck off'), true);
    assert.equal(at('!ifndef A', '!define A 1', '!endif', 'CRCCheck off', '!macro b', '  x', '!macroend'), true);
    for (const opener of ['!macro a', 'Function f', 'Section s', 'SectionGroup g', 'PageEx license', '!if 1 == 1', '!ifdef A', '!ifndef A', '!ifmacrodef a', '!ifmacrondef a']) {
      assert.equal(at(opener, 'CRCCheck off'), false, `inside ${opener}`);
    }
    assert.equal(at('!ifmacrondef a', '  CRCCheck off', '!endif'), false, 'a line inside an !ifmacrondef block');
  });

  it('reads the compiler\'s words in any case and after any white space, leaves out the text of a /* */ block, and counts each closer against its own opener', () => {
    const at = (...lines) => atTopLevel(lines, lines.findIndex((line) => line.trim() === 'CRCCheck off'));
    assert.equal(at('!IFNDEF A', 'CRCCheck off'), false, 'a conditional written in capitals');
    assert.equal(at('function f', 'CRCCheck off'), false, 'a function written in lower case');
    assert.equal(at('!macro\ta', 'CRCCheck off'), false, 'a tab after the keyword');
    assert.equal(at('Section   s', 'CRCCheck off'), false, 'several spaces after the keyword');
    assert.equal(at('!macro a', '!MACROEND', 'CRCCheck off'), true, 'a closer in capitals');
    assert.equal(at('/*', '!macro a', '*/', 'CRCCheck off'), true, 'an opener inside a block comment opens nothing');
    assert.equal(at('/* Function f */', 'CRCCheck off'), true, 'a block comment on one line');
    assert.equal(at('/* a note */ Function f', 'CRCCheck off'), false, 'what follows the block comment on its line is read');
    for (const [opener, closer] of [['Function f', 'FunctionEnd'], ['Section s', 'SectionEnd'], ['SectionGroup g', 'SectionGroupEnd'], ['PageEx license', 'PageExEnd'], ['!macro a', '!macroend'], ['!ifdef A', '!endif']]) {
      assert.equal(at(opener, 'CRCCheck off'), false, `inside ${opener}`);
      assert.equal(at(opener, closer, 'CRCCheck off'), true, `after ${closer}`);
    }
  });

  it('turns the installer\'s own check of its file off, once, at the top level, so no "verifying installer" window shows in a silent update or in a person\'s own install; and nothing the packager does turns it back on', () => {
    const lines = code.split('\n');
    const isCrc = (line) => line.trim().startsWith('CRCCheck');
    assert.deepEqual(lines.filter(isCrc), ['CRCCheck off'], 'one CRCCheck line in the script, at the first column, saying off');
    assert.ok(atTopLevel(lines, lines.findIndex(isCrc)), 'outside every macro, function, section, page and condition');
    // The packager includes this file above its template (a test below), and none of its templates but the portable one's sets the check; its own code names no /NCRC and no CRC setting.
    const templates = path.join(libDir, 'templates', 'nsis');
    const setting = readdirSync(templates, { recursive: true })
      .filter((name) => name.endsWith('.nsi') || name.endsWith('.nsh'))
      .filter((name) => readFileSync(path.join(templates, name), 'utf8').split('\n').some(isCrc));
    assert.deepEqual(setting, ['portable.nsi'], 'only the portable target sets CRCCheck, and this configuration builds no portable target');
    assert.ok(!sample.win.target.some((target) => (target.target ?? target) === 'portable'));
    const nsisTarget = readFileSync(path.join(libDir, 'out', 'targets', 'nsis', 'NsisTarget.js'), 'utf8');
    assert.ok(!nsisTarget.includes('CRCCheck') && !nsisTarget.includes('NCRC'));
  });

  it('defines the packager\'s "is the app running" step once, for the installer and the uninstaller both', () => {
    assert.equal(script.match(/^!macro customCheckAppRunning$/gm)?.length, 1);
    assert.match(code, /!macroend/);
  });

  it('asks the installed program to quit with --quit and waits for it to exit', () => {
    assert.match(code, /ExecWait '"\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}" --quit' \$R0/);
    assert.match(code, /\$\{if\} \$\{FileExists\} "\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}"/, 'a first install has no program to ask');
  });

  it('waits for as long as AIM finishes a file, except in a silent run, which asks with --bounded and keeps the 90 seconds', () => {
    assert.match(code, /\$\{if\} \$\{Silent\}\s+ExecWait '"\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}" --quit --bounded' \$R0\s+\$\{else\}\s+ExecWait '"\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}" --quit' \$R0\s+\$\{endif\}/);
    assert.equal(code.match(/--bounded/g)?.length, 1, 'only the silent run is bounded');
  });

  // The packager hides the details list while an assisted installer runs (installSection.nsh: `SetDetailsPrint none`, and common.nsh: `ShowInstDetails nevershow`), so a DetailPrint shows nothing: only the one status text above
  // the progress bar can, and it shows the last line printed in `textonly` mode. Each line is printed in `textonly` and the mode put back (`lastused`) at once: the wait itself runs in the packager's mode, `none`
  // in the installer, so ExecWait's own "Execute: …AIM.exe --quit" does not write over the line (it did that in 1.19.25). None of this is compiled or run until Jenkins builds the installer.
  it('says on the installer\'s status text, in one line, that AIM is being closed and that the installer waits for a file AIM is finishing and goes on by itself', () => {
    assert.match(code, /aimAskToQuit:\s+ClearErrors\s+SetDetailsPrint textonly\s+DetailPrint "AIM is being closed\. If it is finishing a file, setup waits for it and goes on by itself\."\s+SetDetailsPrint lastused\s+SetDetailsPrint none\s+\$\{if\} \$\{Silent\}/);
  });

  it('says "AIM is closed." when AIM has gone, so the line does not still say it is being closed while the files are replaced', () => {
    assert.match(code, /IDRETRY aimAskToQuit\s+SetErrorLevel 1\s+Quit\s+\$\{endIf\}\s+SetDetailsPrint textonly\s+DetailPrint "AIM is closed\."\s+SetDetailsPrint lastused\s+Pop \$R0/);
    assert.deepEqual(code.match(/DetailPrint "[^"]*"/g), STATUS_LINES.map((line) => `DetailPrint "${line}"`), 'the status lines, in the order they are said, nothing else but the packager\'s two notes (in backticks)');
    assert.equal(code.match(/DetailPrint `/g)?.length, 2, 'the packager\'s two notes of a failed uninstall, repeated in customUnInstallCheck');
  });

  it('says "setup", not "installer": the line shows in the uninstaller too, and the comment says where the packager runs the check there', () => {
    assert.doesNotMatch(code, /this installer waits/);
    assert.match(script, /silent uninstall runs it in `un\.onInit`[^]*assisted, interactive uninstaller runs it inside its Uninstall section/);
    assert.doesNotMatch(script, /before its page exists \(un\.onInit\)/);
  });

  it('puts the details mode back right after each line, so the failure box and the rest of the installer run in the packager\'s mode', () => {
    assert.equal(code.match(/SetDetailsPrint textonly/g)?.length, STATUS_LINES.length);
    assert.equal(code.match(/SetDetailsPrint textonly\s+DetailPrint "[^"]*"\s+SetDetailsPrint lastused/g)?.length, STATUS_LINES.length, 'each line between textonly and lastused, nothing else between them');
    assert.equal(code.match(/SetDetailsPrint lastused/g)?.length, STATUS_LINES.length + 1, 'the lines and the wait, each a pair');
    assert.equal(code.match(/SetDetailsPrint /g)?.length, 2 * STATUS_LINES.length + 2, 'no other mode: a second set before lastused would make lastused give back the one before it');
  });

  it('waits with the details mode set to none, in the uninstaller as in the installer, so ExecWait\'s own "Execute:" line is printed nowhere', () => {
    const flat = code.split('\n').map((line) => line.trim()).filter((line) => line !== '').join('\n');
    const wait = [
      'SetDetailsPrint lastused',
      'SetDetailsPrint none',
      '${if} ${Silent}',
      'ExecWait \'"$INSTDIR\\${APP_EXECUTABLE_FILENAME}" --quit --bounded\' $R0',
      '${else}',
      'ExecWait \'"$INSTDIR\\${APP_EXECUTABLE_FILENAME}" --quit\' $R0',
      '${endif}',
      'SetDetailsPrint lastused',
      '${if} ${Errors}',
    ].join('\n');
    assert.ok(flat.includes(wait), flat);
    assert.equal(code.match(/SetDetailsPrint none/g)?.length, 1);
  });

  it('goes on at exit code 0 and, for any other code or a program that did not start, lets the person retry or cancel, with what to do in plain words', () => {
    assert.match(code, /\$\{if\} \$\{Errors\}\s+\$\{orIf\} \$R0 != 0/);
    assert.match(code, /MessageBox MB_RETRYCANCEL\|MB_ICONEXCLAMATION "AIM did not close\.[^"]*Quit[^"]*Retry[^"]*Cancel[^"]*" \/SD IDCANCEL IDRETRY aimAskToQuit/);
    assert.match(code, /aimAskToQuit:\s+ClearErrors\s+SetDetailsPrint textonly/, 'a retry asks again, and says so again');
    assert.match(code, /IDRETRY aimAskToQuit\s+SetErrorLevel 1\s+Quit/, 'cancel (and a silent run) stops the installer with a failure code');
  });

  it('ends no process: none of the words, programs and calls that end one by force', () => {
    for (const forbidden of [/taskkill/i, /Stop-Process/i, /KillProcess/i, /KILL_PROCESS/, /TerminateProcess/i, /nsProcess::/i, /\bkill\b/i, /\/F\b/, /-Force\b/i, /\/T\b/, /wmic/i, /Win32_Process/i]) {
      assert.doesNotMatch(script, forbidden);
    }
  });

  it('does not insert the packager\'s own step', () => {
    assert.doesNotMatch(script, /_CHECK_APP_RUNNING|IS_POWERSHELL_AVAILABLE|FIND_PROCESS/);
  });

  it('ends nothing in the packager\'s templates either, once its own step is replaced: the stock force is in that one step, reached only when the custom one is not defined', () => {
    const templates = path.join(libDir, 'templates', 'nsis');
    const files = [];
    const walk = (folder) => {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (entry.isDirectory()) walk(path.join(folder, entry.name));
        else if (/\.(nsh|nsi)$/.test(entry.name)) files.push(path.join(folder, entry.name));
      }
    };
    walk(templates);
    const enders = files.filter((file) => /taskkill|Stop-Process|nsProcess::_?KillProcess|KILL_PROCESS/.test(readFileSync(file, 'utf8'))).map((file) => path.relative(templates, file).replaceAll('\\', '/'));
    // nsProcess.nsh only defines the plug-in's macros (nothing runs unless one is inserted, and installer.nsh inserts none: the test above); the stock step is the one that does.
    assert.deepEqual(enders, ['include/allowOnlyOneInstallerInstance.nsh', 'include/nsProcess.nsh'], 'a packager update moved the forced end: read it again');
    const stock = readFileSync(path.join(templates, 'include', 'allowOnlyOneInstallerInstance.nsh'), 'utf8');
    const check = stock.slice(stock.indexOf('!macro CHECK_APP_RUNNING'), stock.indexOf('!macro IS_POWERSHELL_AVAILABLE'));
    assert.match(check, /!ifmacrodef customCheckAppRunning\s+!insertmacro customCheckAppRunning\s+!else\s+!insertmacro IS_POWERSHELL_AVAILABLE\s+!insertmacro _CHECK_APP_RUNNING\s+!endif/);
    assert.ok(stock.slice(0, stock.indexOf('!macro CHECK_APP_RUNNING')).includes('!ifmacrondef customCheckAppRunning'), 'the stock step\'s helpers are not even included');
  });

  describe('the start entry', () => {
    const entryName = /export const ENTRY_NAME = '([^']+)'/.exec(read('apps', 'desktop', 'src', 'autostart.ts'))?.[1];
    const macro = /^!macro customUnInstall$([\s\S]*?)^!macroend$/m.exec(script)?.[1] ?? '';

    it('names the entry as src/autostart.ts does: one constant, compared here', () => {
      assert.ok(entryName, 'ENTRY_NAME of autostart.ts was not found');
      assert.match(script, new RegExp(`^\\s+!define AIM_START_ENTRY "${entryName}"$`, 'm'));
      assert.equal(script.match(/!define AIM_START_ENTRY/g)?.length, 1);
    });

    it('is the packager\'s application id: the name no other program\'s start entry can have', () => {
      assert.equal(entryName, sample.appId);
    });

    it('defines the packager\'s customUnInstall macro once', () => {
      assert.equal(script.match(/^!macro customUnInstall$/gm)?.length, 1);
      assert.notEqual(macro, '');
    });

    it('deletes this user\'s entry, and its approval under StartupApproved, by that name, and the desktop shortcut, and nothing else', () => {
      const deletes = macro.split('\n').filter((line) => /DeleteReg|RMDir|Delete\b/.test(line)).map((line) => line.trim());
      assert.deepEqual(deletes, [
        String.raw`DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${'$'}{AIM_START_ENTRY}"`,
        String.raw`DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${'$'}{AIM_START_ENTRY}"`,
        'Delete "$oldDesktopLink"',
      ]);
    });

    it('does it only on a real uninstall: the deletions (the start entry, its approval and the desktop shortcut) are inside the guard of an install over an existing version, which keeps the shortcut', () => {
      const lines = macro.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'));
      assert.equal(lines.length, 6);
      assert.equal(lines[0], '${ifNot} ${isUpdated}');
      assert.ok(lines[1].startsWith('DeleteRegValue HKCU ') && lines[2].startsWith('DeleteRegValue HKCU '));
      assert.deepEqual(lines.slice(3, 5), ['WinShell::UninstShortcut "$oldDesktopLink"', 'Delete "$oldDesktopLink"']);
      assert.equal(lines[5], '${endIf}');
    });

    it('is inserted by the packager inside the uninstall section, and the packager runs the old version\'s uninstaller with --updated for an install over it', () => {
      const templates = path.join(libDir, 'templates', 'nsis');
      const uninstaller = readFileSync(path.join(templates, 'uninstaller.nsh'), 'utf8');
      const section = uninstaller.slice(uninstaller.indexOf('Section "un.${UNINSTALL_SECTION_NAME}"'), uninstaller.indexOf('SectionEnd'));
      assert.match(section, /!ifmacrodef customUnInstall\s+!insertmacro customUnInstall\s+!endif/);
      assert.match(section, /\$\{if\} \$\{isUpdated\}/, 'the packager\'s own uninstall step reads the same condition');
      const util = readFileSync(path.join(templates, 'include', 'installUtil.nsh'), 'utf8');
      assert.match(util, /StrCpy \$0 "\$0 --updated"/);
      assert.match(util, /ExecWait '"\$uninstallerFileNameTemp" \/S \/KEEP_APP_DATA \$0 _\?=\$installationDir'/);
    });

    it('leaves the Linux file and the data folder alone: nothing in the script names them', () => {
      assert.doesNotMatch(code, /autostart|aim\.desktop|desktop\.json|\$APPDATA|\$LOCALAPPDATA/);
    });
  });

  it('is included before the packager\'s own script reads it (the packager puts the custom include in the common header)', () => {
    const source = readFileSync(path.join(libDir, 'out', 'targets', 'nsis', 'NsisTarget.js'), 'utf8');
    const at = source.indexOf('async computeCommonInstallerScriptHeader');
    assert.ok(at > 0);
    assert.match(source.slice(at), /getResource\(this\.options\.include, "installer\.nsh"\)[\s\S]*scriptGenerator\.include\(customInclude\)/);
  });
});

describe('the short wizard of the installer', () => {
  const script = read('apps', 'desktop', 'build', 'installer.nsh');
  const code = script
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
  const templates = path.join(libDir, 'templates', 'nsis');
  const template = (...parts) => readFileSync(path.join(templates, ...parts), 'utf8').replaceAll('\r\n', '\n');
  /** The lines of a macro or a function of installer.nsh, trimmed, without blank lines and comments. */
  const linesOf = (kind, name) => {
    const [open, close] = kind === 'macro' ? ['!macro', '!macroend'] : ['Function', 'FunctionEnd'];
    const found = new RegExp(String.raw`^\s*${open} ${name}\n([\s\S]*?)^\s*${close}$`, 'm').exec(code)?.[1];
    assert.notEqual(found, undefined, `${open} ${name} is in installer.nsh`);
    return found
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
  };
  const hiddenArgument = /export const HIDDEN_ARGUMENT = '([^']+)'/.exec(read('apps', 'desktop', 'src', 'autostart.ts'))?.[1];
  const RUN_KEY = String.raw`"Software\Microsoft\Windows\CurrentVersion\Run"`;
  const APPROVED_KEY = String.raw`"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"`;

  describe('who it installs for', () => {
    it('forces the current user under both spellings of the macro, the second only if the first did not define it (the packager\'s guard is spelled customInstallmode and its insert customInstallMode)', () => {
      assert.deepEqual(linesOf('macro', 'customInstallMode'), ['StrCpy $isForceCurrentInstall "1"']);
      assert.deepEqual(linesOf('macro', 'customInstallmode'), ['StrCpy $isForceCurrentInstall "1"']);
      assert.match(code, /!ifmacrondef customInstallmode\s+!macro customInstallmode/);
      const ui = template('multiUserUi.nsh');
      assert.match(ui, /!ifmacrodef customInstallmode\s+!insertmacro customInstallMode\s+!endif/);
      assert.match(ui, /\$\{if\} \$isForceCurrentInstall == "1"[\s\S]*?!insertmacro setInstallModePerUser\s+Abort/i);
    });

    it('never asks for administrator rights: no elevation, no all-users mode in the script', () => {
      const from = code.indexOf('!macro preInit');
      const withoutRefusal = code.slice(0, from) + code.slice(code.indexOf('!macroend', from) + '!macroend'.length);
      assert.doesNotMatch(withoutRefusal, /UAC_|RequestExecutionLevel|isForceMachineInstall|setInstallModePerAllUsers|\/allusers/i);
    });

    it('refuses /allusers on the command line with a message, before the packager\'s own start-up reads it and can start an elevation (a silent run answers the message by itself)', () => {
      const lines = linesOf('macro', 'preInit');
      assert.ok(lines.includes('${GetOptions} $R0 "/allusers" $R1'));
      const at = lines.findIndex((l) => l.startsWith('MessageBox'));
      assert.match(lines[at], /^MessageBox MB_OK\|MB_ICONSTOP "AIM installs for the signed-in user only\. Run the installer without \/allusers\." \/SD IDOK$/);
      assert.deepEqual(lines.slice(at + 1, at + 3), ['SetErrorLevel 1', 'Quit']);
      const installer = template('installer.nsi');
      assert.ok(installer.indexOf('!insertmacro preInit') < installer.indexOf('!insertmacro initMultiUser'), 'the hook runs before the packager reads /allusers');
      assert.match(installer, /!ifmacrodef preInit\s+!insertmacro preInit\s+!endif/);
    });
  });

  describe('the pages', () => {
    const assisted = template('assistedInstaller.nsh');

    it('are the components page, the progress page and the Finish page: no welcome, licence or folder page is defined', () => {
      assert.doesNotMatch(code, /!macro (?:customWelcomePage|licensePage|customUnWelcomePage|customUninstallPage)\b/);
      assert.doesNotMatch(code, /MUI_PAGE_DIRECTORY|MUI_PAGE_LICENSE|MUI_PAGE_WELCOME/);
      assert.equal(sample.nsis.license, undefined);
      assert.match(assisted, /!insertmacro customPageAfterChangeDir\s+!endif\s+!insertmacro MUI_PAGE_INSTFILES\s+!ifmacrodef customFinishPage\s+!insertmacro customFinishPage\s+!else/, 'the hook before the progress page, and the Finish page that replaces the packager\'s');
      assert.deepEqual(linesOf('macro', 'customPageAfterChangeDir').filter((line) => line.startsWith('!insertmacro')), ['!insertmacro MUI_PAGE_COMPONENTS']);
      assert.deepEqual(linesOf('macro', 'customFinishPage').filter((line) => line.startsWith('!insertmacro')), ['!insertmacro MUI_PAGE_FINISH']);
    });

    it('titles the components page "Choose what AIM installs", before the page is inserted', () => {
      const lines = linesOf('macro', 'customPageAfterChangeDir');
      assert.ok(lines.includes('!define MUI_PAGE_HEADER_TEXT "Choose what AIM installs"'));
      assert.ok(lines.findIndex((l) => l.startsWith('!define MUI_PAGE_HEADER_TEXT')) < lines.indexOf('!insertmacro MUI_PAGE_COMPONENTS'));
      assert.ok(lines.some((l) => l.startsWith('!define MUI_COMPONENTSPAGE_TEXT_DESCRIPTION_INFO ')), 'the box says what to do with it');
    });

    it('shows the components page on every install: nothing skips it on an update', () => {
      assert.doesNotMatch(linesOf('macro', 'customPageAfterChangeDir').join('\n'), /skipPageIfUpdated|isUpdated|Abort/);
    });

    it('shows the page\'s lines from the generated include, whose sections come before the packager\'s own one, and hides that one by its index, only after reading that its text is "install"', () => {
      assert.match(code, /!include "installer-components\.nsh"/);
      const init = linesOf('macro', 'customInit');
      const read = init.indexOf('SectionGetText ${AIM_SECTION_COUNT} $0');
      const compare = init.indexOf('${if} $0 == "install"');
      const hide = init.indexOf('SectionSetText ${AIM_SECTION_COUNT} ""');
      assert.ok(read >= 0 && read < compare && compare < hide, 'read, compared, then hidden: a section added before the packager\'s moves its index and no other line is blanked');
      assert.ok(init.indexOf('!insertmacro aimSectionSizes') > compare, 'the sizes follow the same check');
      assert.ok(init.indexOf('Call aimInitChoices') > hide);
      const installer = template('installer.nsi');
      assert.equal(installer.match(/^Section /gm)?.length, 1, 'the packager\'s template has one section of its own, "install": the index after the page\'s lines');
      assert.match(installer, /^Section "install" INSTALL_SECTION_ID$/m);
      assert.ok(installer.indexOf('!insertmacro customInit') < installer.indexOf('Section "install"'), 'the index, not INSTALL_SECTION_ID, which is not defined yet where customInit is inserted');
      assert.ok(linesOf('macro', 'customHeader').includes('!insertmacro aimComponentDescriptions'));
    });

    it('keeps every installer-only line out of the uninstaller, which is compiled from the same header', () => {
      const guarded = /^!ifndef BUILD_UNINSTALLER\n([\s\S]*)^!endif$/m.exec(code)?.[1] ?? '';
      for (const name of ['customHeader', 'customInit', 'customInstall', 'customPageAfterChangeDir', 'customFinishPage']) {
        assert.ok(guarded.includes(`!macro ${name}`), `${name} is inside the guard`);
      }
      assert.ok(guarded.includes('!include "installer-components.nsh"'));
      assert.equal(code.slice(0, code.indexOf('!ifndef BUILD_UNINSTALLER')).includes('installer-components'), false);
    });
  });

  describe('what it reads before the old version goes', () => {
    it('reads the choices in .onInit, which runs before the install section removes the old version (the old uninstaller runs inside that section)', () => {
      assert.ok(linesOf('macro', 'customInit').includes('Call aimInitChoices'));
      const section = template('installSection.nsh');
      assert.ok(section.indexOf('!insertmacro uninstallOldVersion SHELL_CONTEXT') < section.indexOf('!insertmacro installApplicationFiles'));
      assert.ok(section.indexOf('!insertmacro installApplicationFiles') < section.indexOf('!insertmacro customInstall'), 'customInstall is after the files');
      assert.match(template('installer.nsi'), /!insertmacro initMultiUser\s+!ifmacrodef customInit\s+!insertmacro customInit/, 'after the install folder is known');
    });

    it('takes the left-out tools from the record in the installed folder, none of it when there is no record or no installed program, and changes nothing', () => {
      const lines = linesOf('function', 'aimInitChoices');
      assert.ok(lines.includes('${if} ${FileExists} "$INSTDIR\\${APP_EXECUTABLE_FILENAME}"'));
      assert.ok(lines.includes('FileOpen $0 "$INSTDIR\\${AIM_RECORD_PATH}" r'));
      assert.ok(lines.includes('!insertmacro aimUnselectLeftOut'));
      assert.equal(lines.filter((l) => /^(?:WriteReg|DeleteReg|FileWrite|RMDir|Delete\b|CopyFiles|Rename)/.test(l)).length, 0);
    });

    it('reads the start entry: there, and not switched off in Task Manager (the first byte of its StartupApproved value odd)', () => {
      const lines = linesOf('function', 'aimInitChoices');
      assert.ok(lines.includes('ReadRegStr $1 HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "${AIM_START_ENTRY}"'));
      assert.ok(lines.some((l) => l.startsWith('System::Call \'advapi32::RegQueryValueExW(') && l.includes('"${AIM_START_ENTRY}"')));
      assert.ok(lines.some((l) => l.includes('StartupApproved\\Run')));
      assert.ok(lines.some((l) => /^IntOp \$\d \$\d & 1$/.test(l)), 'the odd first byte is the "switched off" one');
      assert.ok(lines.includes('StrCpy $aimStartWasOn "1"'));
    });
  });

  describe('what the status text says, and where', () => {
    const flat = (lines) => lines.join('\n');

    it('says "Removing the old version…" only when an older AIM is installed (its uninstall entry holds an UninstallString, the one the packager reads to run the old uninstaller), in the installer only, after "AIM is closed."', () => {
      const lines = linesOf('macro', 'customCheckAppRunning');
      const at = lines.indexOf('!ifndef BUILD_UNINSTALLER');
      assert.ok(at > lines.indexOf('DetailPrint "AIM is closed."'), 'after the closing lines');
      assert.deepEqual(lines.slice(at, at + 10), [
        '!ifndef BUILD_UNINSTALLER',
        'Push $R0',
        'ReadRegStr $R0 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString',
        '${if} $R0 != ""',
        'SetDetailsPrint textonly',
        'DetailPrint "Removing the old version\u2026"',
        'SetDetailsPrint lastused',
        '${endIf}',
        'Pop $R0',
        '!endif',
      ]);
      assert.match(template('include', 'installUtil.nsh'), /!insertmacro readReg \$uninstallString "\$rootKey" "\$\{UNINSTALL_REGISTRY_KEY\}" UninstallString/, 'the packager reads the same value to find the old uninstaller');
      const section = template('installSection.nsh');
      assert.ok(section.indexOf('!insertmacro CHECK_APP_RUNNING') < section.indexOf('!insertmacro uninstallOldVersion SHELL_CONTEXT'), 'the line is said before the old version is removed');
    });

    it('says "Installing AIM…" when the old uninstaller has returned (or none ran), from the macro the packager inserts into its result handling, and repeats that handling as the packager has it', () => {
      const util = template('include', 'installUtil.nsh');
      const handling = util.slice(util.indexOf('Function handleUninstallResult'), util.indexOf('!macro handleUninstallResult'));
      assert.match(handling, /!ifmacrodef customUnInstallCheck\s+!insertmacro customUnInstallCheck\s+Return\s+!endif/, 'a defined macro replaces the rest of the packager\'s handling');
      const section = template('installSection.nsh');
      assert.ok(section.indexOf('!insertmacro handleUninstallResult SHELL_CONTEXT') < section.indexOf('!insertmacro installApplicationFiles'), 'before the app is unpacked');
      // What the packager does with the result (the lines it ends with), word for word, is what the macro does: a note when the uninstaller could not start, a message, the error level 2 and a quit on an exit code.
      const rest = handling.slice(handling.indexOf('IfErrors 0 +3'));
      const packagers = rest.split('\n').map((line) => line.trim()).filter((line) => /^(?:DetailPrint `|MessageBox |SetErrorLevel 2$|Quit$)/.test(line));
      assert.equal(packagers.length, 5, rest);
      const mine = linesOf('macro', 'customUnInstallCheck');
      assert.deepEqual(mine.filter((l) => /^(?:DetailPrint `|MessageBox |SetErrorLevel|Quit)/.test(l)), packagers);
      assert.deepEqual(mine.slice(0, 2), ['${if} ${Errors}', packagers[0]], 'an uninstaller that could not start is noted and the install goes on');
      assert.ok(mine.includes('${elseIf} $R0 != 0'), 'a non-zero exit code of the uninstaller stops the install');
      assert.deepEqual(mine.slice(-4), ['${endIf}', 'SetDetailsPrint textonly', 'DetailPrint "Installing AIM\u2026"', 'SetDetailsPrint lastused']);
      assert.match(script, /^ {2}!macro customUnInstallCheck$/m);
      assert.ok(script.indexOf('!macro customUnInstallCheck') > script.indexOf('!ifndef BUILD_UNINSTALLER\n  !include'), 'only the installer has it (the uninstaller has no handleUninstallResult)');
    });

    it('says "Creating shortcuts…" from the function that makes the desktop shortcut, which runs after the tools and the record', () => {
      const lines = linesOf('function', 'aimApplyDesktopShortcut');
      assert.deepEqual(lines.slice(0, 5), ['Push $0', 'SetDetailsPrint textonly', 'DetailPrint "Creating shortcuts\u2026"', 'SetDetailsPrint lastused', 'SectionGetFlags ${AIM_SEC_DESKTOP} $0']);
      assert.equal(flat(linesOf('macro', 'customInstall')), 'Call aimApplyChoices\nCall aimApplyDesktopShortcut');
    });

    it('leaves the "Installing <tool>…" lines to the generated include, whose lines come between "Installing AIM…" and "Creating shortcuts…": the tools are unpacked in aimApplyChoices, after the packager\'s files and before the shortcut', () => {
      assert.ok(linesOf('function', 'aimApplyChoices').includes('!insertmacro aimInstallTools'));
      assert.doesNotMatch(code, /Installing (?:ffmpeg|rclone|restic|dnglab|Hugin)/, 'the tools\' words are the generated include\'s, from the manifest\'s words, not typed here');
    });
  });

  describe('the Desktop shortcut line', () => {
    it('is not the packager\'s: createDesktopShortcut stays false, so the packager defines DO_NOT_CREATE_DESKTOP_SHORTCUT, creates none and its uninstaller removes none', () => {
      assert.equal(sample.nsis.createDesktopShortcut, false);
      assert.match(readFileSync(path.join(libDir, 'out', 'targets', 'nsis', 'NsisTarget.js'), 'utf8'), /defines\.DO_NOT_CREATE_DESKTOP_SHORTCUT = null/);
      assert.match(template('uninstaller.nsh'), /!ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT\s+WinShell::UninstShortcut "\$oldDesktopLink"\s+Delete "\$oldDesktopLink"/);
    });

    it('opens ticked on an install over an existing AIM whose shortcut is on the desktop, and unticked on a first install (the generated line is not ticked)', () => {
      const lines = linesOf('function', 'aimInitChoices');
      assert.equal(lines[4], 'StrCpy $aimStartWasOn "0"');
      assert.equal(lines[5], 'StrCpy $aimDesktopWasOn "0"');
      const at = lines.indexOf('${if} ${FileExists} "$DESKTOP\\${SHORTCUT_NAME}.lnk"');
      assert.ok(at > lines.indexOf('${if} ${FileExists} "$INSTDIR\\${APP_EXECUTABLE_FILENAME}"'), 'only where an installed program is');
      assert.deepEqual(lines.slice(at + 1, at + 5), ['StrCpy $aimDesktopWasOn "1"', 'SectionGetFlags ${AIM_SEC_DESKTOP} $1', 'IntOp $1 $1 | 1', 'SectionSetFlags ${AIM_SEC_DESKTOP} $1']);
      assert.equal(lines.filter((l) => l.startsWith('SectionSetFlags ${AIM_SEC_DESKTOP}')).length, 1);
      assert.equal(sample.nsis.createDesktopShortcut, false);
    });

    it('makes the shortcut as the packager\'s own addDesktopLink does when the line is ticked (and the install was not told --no-desktop-shortcut), and removes AIM\'s shortcut when it is unticked on an upgrade that had one', () => {
      const lines = linesOf('function', 'aimApplyDesktopShortcut');
      const packager = template('include', 'installer.nsh');
      for (const word of ['CreateShortCut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"', 'WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"', "System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'"]) {
        assert.ok(packager.includes(word), `the packager still says: ${word}`);
        assert.ok(lines.includes(word), `so does the function: ${word}`);
      }
      const make = lines.indexOf('${if} $0 == 1');
      assert.deepEqual(lines.slice(make, make + 2), ['${if} $0 == 1', '${ifNot} ${isNoDesktopShortcut}']);
      const remove = lines.indexOf('${elseIf} $aimDesktopWasOn == "1"');
      assert.ok(remove > make, 'removed only when it was there at the start');
      assert.deepEqual(lines.slice(remove + 1, remove + 3), ['WinShell::UninstShortcut "$newDesktopLink"', 'Delete "$newDesktopLink"']);
    });

    it('is removed by a real uninstall and kept by an update, as the start entry is (the packager runs the old version\'s uninstaller with --updated for an install over it)', () => {
      const lines = linesOf('macro', 'customUnInstall');
      assert.equal(lines[0], '${ifNot} ${isUpdated}');
      assert.ok(lines.indexOf('Delete "$oldDesktopLink"') > 0 && lines.indexOf('Delete "$oldDesktopLink"') < lines.lastIndexOf('${endIf}'));
      const common = template('common.nsh');
      assert.ok(common.includes('StrCpy $oldDesktopLink "$DESKTOP\\$oldShortcutName.lnk"'));
      assert.ok(common.includes('StrCpy $newDesktopLink "$DESKTOP\\${SHORTCUT_NAME}.lnk"'), 'the name the install makes the shortcut under is the one the uninstaller looks for');
    });
  });

  describe('what it does to the tools', () => {
    it('removes the folder of each unticked tool and writes the record after the files, in the install section, and nothing else', () => {
      assert.deepEqual(linesOf('macro', 'customInstall'), ['Call aimApplyChoices', 'Call aimApplyDesktopShortcut']);
      // the generated macros work in $0, $1, $R8 and $R9: all four are kept and given back; the tools are unpacked before the record is written, so one that failed is in it
      assert.deepEqual(linesOf('function', 'aimApplyChoices'), ['Push $0', 'Push $1', 'Push $R8', 'Push $R9', '!insertmacro aimInstallTools', '!insertmacro aimWriteLeftOut', 'Pop $R9', 'Pop $R8', 'Pop $1', 'Pop $0']);
      assert.doesNotMatch(linesOf('function', 'aimApplyChoices').join('\n'), /WriteReg|DeleteReg/, 'a silent install changes no start entry: that is the Finish page\'s');
    });

    it('touches nothing outside the install folder, AIM\'s own start entry and AIM\'s own desktop shortcut: every RMDir, Delete and registry write is under $INSTDIR, the entry or the shortcut\'s name', () => {
      const writes = code.split('\n').map((l) => l.trim()).filter((l) => /^(?:RMDir|Delete\b|DeleteRegValue|DeleteRegKey|WriteReg\w+)/.test(l));
      for (const line of writes) assert.match(line, /\$INSTDIR|\$\{AIM_START_ENTRY\}|\$(?:old|new)DesktopLink/, line);
    });
  });

  describe('the Finish page', () => {
    const finish = () => linesOf('macro', 'customFinishPage');

    it('has two boxes: "Run AIM", ticked, and "Start when I sign in", not ticked until the page says so', () => {
      assert.ok(finish().includes('!define MUI_FINISHPAGE_RUN_TEXT "Run AIM"'));
      assert.ok(finish().includes('!define MUI_FINISHPAGE_SHOWREADME_TEXT "Start when I sign in"'));
      assert.ok(finish().includes('!define MUI_FINISHPAGE_SHOWREADME_NOTCHECKED'));
      assert.equal(finish().some((l) => l.startsWith('!define MUI_FINISHPAGE_RUN_NOTCHECKED')), false);
      assert.ok(finish().includes('!define MUI_FINISHPAGE_RUN_FUNCTION aimRunApp'));
      assert.ok(finish().includes('!define MUI_PAGE_CUSTOMFUNCTION_SHOW aimFinishShow'));
      assert.ok(finish().includes('!define MUI_PAGE_CUSTOMFUNCTION_LEAVE aimApplyStartChoice'));
    });

    it('ticks "Start when I sign in" on an upgrade whose entry is there and on, and on no other install', () => {
      assert.deepEqual(linesOf('function', 'aimFinishShow').slice(0, 3), ['${if} $aimStartWasOn == "1"', 'SendMessage $mui.FinishPage.ShowReadme ${BM_SETCHECK} ${BST_CHECKED} 0', '${endif}']);
    });

    it('greys the window\'s X on the Finish page: closing it would skip the page\'s leave function and lose a ticked "Start when I sign in" (the entry is applied by Finish alone)', () => {
      assert.deepEqual(linesOf('function', 'aimFinishShow').slice(3), [
        'Push $0',
        "System::Call 'user32::GetSystemMenu(p $HWNDPARENT, i 0) p .r0'",
        "System::Call 'user32::EnableMenuItem(p r0, i 0xF060, i 1)'",
        'Pop $0',
      ]);
      assert.equal(linesOf('macro', 'customFinishPage').some((l) => l.includes('MUI_FINISHPAGE_CANCEL_ENABLED')), false, 'Cancel stays disabled there too');
    });

    it('says where the full licences are on the components page: THIRD-PARTY-NOTICES.md in the install folder, which the build puts in resources', () => {
      const top = linesOf('macro', 'customPageAfterChangeDir').find((l) => l.startsWith('!define MUI_COMPONENTSPAGE_TEXT_TOP '));
      assert.ok(top?.includes('THIRD-PARTY-NOTICES.md'));
      assert.ok(top.length < 240, 'two lines of the page\'s 300-unit-wide text');
      assert.ok(sample.extraResources.some((r) => r.to === 'THIRD-PARTY-NOTICES.md'), 'resources\\THIRD-PARTY-NOTICES.md is in the app');
    });

    it('writes the entry as the app does: the program in quotes and the app\'s --hidden under the Run key, and the approval enabled, by the app\'s entry name', () => {
      assert.equal(hiddenArgument, '--hidden');
      const lines = linesOf('function', 'aimApplyStartChoice');
      assert.ok(lines.includes(`WriteRegStr HKCU ${RUN_KEY} "\${AIM_START_ENTRY}" '"$INSTDIR\\\${APP_EXECUTABLE_FILENAME}" ${hiddenArgument}'`));
      assert.ok(lines.includes(`WriteRegBin HKCU ${APPROVED_KEY} "\${AIM_START_ENTRY}" 020000000000000000000000`));
      const uninstall = linesOf('macro', 'customUnInstall').join('\n');
      assert.ok(uninstall.includes(RUN_KEY) && uninstall.includes(APPROVED_KEY), 'the uninstaller names the same two keys');
    });

    it('removes both values when the box is unticked on an upgrade whose entry was on, and leaves an entry the person switched off in Task Manager as it is', () => {
      const lines = linesOf('function', 'aimApplyStartChoice');
      const at = lines.findIndex((l) => l === '${elseIf} $aimStartWasOn == "1"');
      assert.ok(at > 0, 'only when it was on');
      assert.deepEqual(lines.slice(at + 1, at + 3), [`DeleteRegValue HKCU ${RUN_KEY} "\${AIM_START_ENTRY}"`, `DeleteRegValue HKCU ${APPROVED_KEY} "\${AIM_START_ENTRY}"`]);
      assert.equal(lines.filter((l) => l.startsWith('DeleteRegValue')).length, 2);
    });

    it('writes or removes the entry before AIM is started: as the page\'s leave function, which runs first, and again at the top of the function that starts AIM', () => {
      const run = linesOf('function', 'aimRunApp');
      assert.equal(run[0], 'Call aimApplyStartChoice');
      assert.ok(run.findIndex((l) => l.includes('ExecShellAsUser')) > 0);
      assert.ok(run.includes('${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"'), 'AIM is started as the user, as the packager\'s own StartApp does');
      assert.ok(run.includes('StrCpy $1 "--updated"'), 'with --updated on an update');
      assert.equal(linesOf('function', 'aimApplyStartChoice').filter((l) => /^(?:WriteReg|DeleteReg)/.test(l)).length, 4, 'the same two writes and two deletes, so that the second call changes nothing');
    });

    it('writes no start entry anywhere else: a silent install, which shows no page, leaves the entry as it was', () => {
      // Which function each registry write or delete is in: walked line by line (a function's name is the one after the last `Function` line).
      const writers = new Set();
      let current = '';
      for (const line of code.split('\n').map((l) => l.trim())) {
        if (line.startsWith('Function ')) current = line.slice('Function '.length);
        else if (line === 'FunctionEnd') current = '';
        else if (/^(?:WriteReg|DeleteReg)/.test(line)) writers.add(current === '' ? '(a macro)' : current);
      }
      assert.deepEqual([...writers].toSorted(), ['(a macro)', 'aimApplyStartChoice'], "the macro is customUnInstall, the uninstaller's");
    });
  });

  describe('what is generated, not typed', () => {
    it('is not committed: the include the build writes is ignored by git, and the build writes it before the packager runs', () => {
      assert.match(read('.gitignore'), /^apps\/desktop\/build\/installer-components\.nsh$/m);
    });
  });
});
