// Tests for the desktop app's packaging files (Task 221, design 6.10): the pinned values of apps/desktop/electron-builder.config.mjs, the whole configuration checked
// against the packager's own schema (loading its validator downloads nothing), and the text of the installer script apps/desktop/build/installer.nsh: it asks a running AIM
// to quit and waits, handles both exit codes, and ends no process. Running the installer itself is the owner's check. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const ROOT = path.join(import.meta.dirname, '..');
const APP = path.join(ROOT, 'apps', 'desktop');
const read = (...parts) => readFileSync(path.join(ROOT, ...parts), 'utf8');
const json = (...parts) => JSON.parse(read(...parts));

const config = await import(pathToFileURL(path.join(APP, 'electron-builder.config.mjs')).href);
const sample = config.createConfig({ version: '1.19.3', serverDir: path.join(ROOT, 'dist', 'x-aim'), outputDir: path.join(ROOT, 'dist', 'x-out') });
const linuxSample = config.createConfig({ version: '1.19.3', serverDir: path.join(ROOT, 'dist', 'x-aim'), outputDir: path.join(ROOT, 'dist', 'x-out'), target: 'linux' });
const linuxFile = await import(pathToFileURL(path.join(APP, 'electron-builder.linux.config.mjs')).href);

/** The packager's own code, loaded from where pnpm installed it (the desktop package depends on it; this file only reads it). */
const fromDesktop = createRequire(path.join(APP, 'package.json'));
const builderDir = path.dirname(fromDesktop.resolve('electron-builder/package.json'));
const fromBuilder = createRequire(path.join(builderDir, 'package.json'));
const libDir = path.dirname(fromBuilder.resolve('app-builder-lib/package.json'));

describe('the pins', () => {
  it('Electron and the packager are the versions the finding and the lockfile pin, and the configuration names the installed Electron\'s version', () => {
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
    const texts = [JSON.stringify(sample), read('apps', 'desktop', 'package.json'), read('apps', 'desktop', 'build', 'installer.nsh'), read('apps', 'desktop', 'electron-builder.config.mjs'), read('apps', 'desktop', 'electron-builder.linux.config.mjs')];
    // The two names that hold the organisation's GitHub name are an application id and the project's address: neither names a holder.
    for (const text of texts) assert.doesNotMatch(text.replaceAll('io.github.hotdog-studio.aim', '').replaceAll(config.PACKAGE_HOMEPAGE, ''), /hotdog[ .-]?studio|\bInc\b|\bLtd\b|\bLLC\b|\bGmbH\b/i);
  });

  it('puts the shell in the archive and the server folder beside it, as resources/aim', () => {
    assert.equal(config.SERVER_FOLDER, 'aim');
    assert.deepEqual(sample.extraResources[0], { from: path.join(ROOT, 'dist', 'x-aim'), to: 'aim' });
    assert.equal(sample.asar, true);
    assert.deepEqual(sample.files, ['dist/**/*', 'static/**/*']);
    assert.equal(json('apps', 'desktop', 'package.json').main, 'dist/main.cjs');
    // The two PNG icons go into every package; the .ico files are Windows only (the Linux package carries none).
    assert.deepEqual(
      sample.extraResources.slice(1).map((r) => r.to),
      ['THIRD-PARTY-NOTICES.md', 'LICENSE.txt', 'icons/icon.png', 'icons/icon-unread.png'],
    );
    assert.deepEqual(
      sample.win.extraResources.map((r) => r.to),
      ['icons/icon.ico', 'icons/icon-unread.ico'],
    );
    assert.equal(sample.linux.extraResources, undefined);
  });
});

describe('the form of the installer and the zip', () => {
  it('is per user: one click and not per machine, so the installer runs at the user\'s own level (its template: RequestExecutionLevel user), with a Start menu entry and the user\'s data left on uninstall', () => {
    assert.equal(sample.nsis.oneClick, true);
    assert.equal(sample.nsis.perMachine, false);
    const template = readFileSync(path.join(libDir, 'templates', 'nsis', 'installer.nsi'), 'utf8').replaceAll('\r\n', '\n');
    assert.ok(template.includes('!else\n  RequestExecutionLevel user\n!endif'), 'without INSTALL_MODE_PER_ALL_USERS the installer asks for no elevation');
    assert.equal(sample.win.requestedExecutionLevel, 'asInvoker');
    assert.equal(sample.nsis.createStartMenuShortcut, true);
    assert.equal(sample.nsis.deleteAppDataOnUninstall, false);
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

  it('has no auto-update parts: no differential package, no blockmap, no elevation helper', () => {
    assert.equal(sample.nsis.differentialPackage, false);
    assert.equal(sample.nsis.packElevateHelper, false);
    assert.equal(sample.publish, null, 'no app-update.yml is written into the app');
  });

  it('uses the installer script of build/installer.nsh, which exists in the packager\'s build resources folder', () => {
    assert.equal(sample.directories.buildResources, 'build');
    assert.equal(sample.nsis.include, 'installer.nsh');
    assert.ok(readdirSync(path.join(APP, 'build')).includes('installer.nsh'));
  });
});

describe('unsigned (D111, D120)', () => {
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

  it('installs into a folder named AIM: a one-click per-user installer takes the folder from the name of the package, not the product name (targetUtil.js getWindowsInstallationDirName)', () => {
    // The flag the packager passes is read out of its source, not restated: these three lines of NsisTarget.js are the whole computation, and the test fails if any of them changes.
    const source = readFileSync(path.join(libDir, 'out', 'targets', 'nsis', 'NsisTarget.js'), 'utf8');
    assert.ok(source.includes('const oneClick = options.oneClick !== false;'));
    assert.ok(source.includes('const isPerMachine = options.perMachine === true;'));
    assert.ok(source.includes('APP_FILENAME: (0, targetUtil_1.getWindowsInstallationDirName)(appInfo, !oneClick || isPerMachine),'));
    const oneClick = sample.nsis.oneClick !== false;
    const isPerMachine = sample.nsis.perMachine === true;
    assert.equal(getWindowsInstallationDirName(appInfo, !oneClick || isPerMachine), 'AIM');
    assert.equal(getWindowsInstallationDirName(appInfo, false), 'AIM', 'the packager\'s own function, for a one-click per-user installer');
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
  it('turns Node mode, NODE_OPTIONS and --inspect off, and loads the app from the archive only, with its integrity checked', () => {
    assert.deepEqual(sample.electronFuses, {
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      onlyLoadAppFromAsar: true,
      enableEmbeddedAsarIntegrityValidation: true,
    });
  });

  it('is a copy: changing one configuration never changes the next', () => {
    const one = config.createConfig({ version: '1.0.0' });
    one.electronFuses.runAsNode = true;
    assert.equal(config.createConfig({ version: '1.0.0' }).electronFuses.runAsNode, false);
  });
});

describe('the two configurations: Windows reads one, Linux the other', () => {
  const withoutMetadata = (value) => ({ ...value, extraMetadata: undefined, beforeBuild: undefined });

  it('hold the Windows packager\'s metadata exactly as it was (name and version, no homepage: the installer writes a homepage into the uninstall entry as four links), and the Linux one adds the two facts the .deb needs', () => {
    assert.deepEqual(sample.extraMetadata, { name: 'AIM', version: '1.19.3' });
    assert.deepEqual(config.default.extraMetadata, { name: 'AIM', version: json('package.json').version });
    assert.deepEqual(linuxSample.extraMetadata, { name: 'AIM', version: '1.19.3', homepage: config.PACKAGE_HOMEPAGE, desktopName: config.DESKTOP_NAME });
    assert.equal(JSON.stringify(sample).includes('homepage'), false);
    assert.equal(JSON.stringify(sample).includes('desktopName'), false);
  });

  it('differ in nothing else', () => {
    assert.deepEqual(withoutMetadata(linuxSample), withoutMetadata(sample));
    assert.equal(sample.beforeBuild(), false);
    assert.equal(linuxSample.beforeBuild(), false);
  });

  it('are two files: the packager reads electron-builder.config.mjs for Windows and electron-builder.linux.config.mjs for Linux, one function making both', () => {
    assert.deepEqual(withoutMetadata(linuxFile.default), withoutMetadata(config.createConfig({ target: 'linux' })));
    assert.deepEqual(linuxFile.default.extraMetadata, { name: 'AIM', version: json('package.json').version, homepage: config.PACKAGE_HOMEPAGE, desktopName: config.DESKTOP_NAME });
    assert.equal(config.default.extraMetadata.homepage, undefined);
    assert.match(read('apps', 'desktop', 'electron-builder.linux.config.mjs'), /export default createConfig\(\{ target: 'linux' \}\);/);
  });
});

describe('the Debian package (design 6.10)', () => {
  const fromLib = createRequire(path.join(libDir, 'package.json'));
  const { AppInfo: PackagerAppInfo } = fromLib('./out/appInfo');
  const { expandMacro } = fromLib('./out/util/macroExpander');
  const { getArtifactArchName, toLinuxArchString, Arch } = fromLib('builder-util');
  const fpmTarget = fromLib('./out/targets/FpmTarget').default;
  const { LinuxTargetHelper } = fromLib('./out/targets/LinuxTargetHelper');
  const { convertIcon } = fromLib('./out/util/iconConverter');
  // What the packaged package.json is: the desktop package's with extraMetadata laid over it.
  const metadata = { ...json('apps', 'desktop', 'package.json'), ...linuxSample.extraMetadata };
  const info = { metadata, config: linuxSample, devMetadata: null, repositoryInfo: Promise.resolve(null) };
  const appInfo = new PackagerAppInfo(info, undefined, sample.linux);
  const merged = { ...linuxSample.linux, ...linuxSample.deb };

  it('is the package aim, in the section graphics, by Thomas Southcott with no e-mail address, under the MIT licence, with the project address as its homepage: the facts a built package is read back against', () => {
    assert.equal(config.PACKAGE_NAME, 'aim');
    assert.equal(config.PACKAGE_SECTION, 'graphics');
    assert.equal(config.PACKAGE_MAINTAINER, 'Thomas Southcott');
    assert.equal(config.PACKAGE_HOMEPAGE, 'https://github.com/hotdog-Studio/aim');
    assert.equal(config.PACKAGE_LICENSE, 'MIT');
    assert.equal(sample.deb.packageName, config.PACKAGE_NAME);
    assert.equal(sample.deb.packageCategory, config.PACKAGE_SECTION);
    assert.equal(sample.deb.maintainer, config.PACKAGE_MAINTAINER);
    assert.equal(sample.deb.vendor, config.PACKAGE_MAINTAINER);
    assert.doesNotMatch(config.PACKAGE_MAINTAINER, /[<>@]/, 'no e-mail address: the field is a name');
    assert.equal(linuxSample.extraMetadata.homepage, config.PACKAGE_HOMEPAGE);
    assert.equal(json('apps', 'desktop', 'package.json').license, config.PACKAGE_LICENSE, 'the licence the package says is the one the packaged package.json carries');
    assert.equal(json('package.json').license, config.PACKAGE_LICENSE);
    assert.match(read('CHANGELOG.md'), new RegExp(`^\\[Unreleased\\]: ${config.PACKAGE_HOMEPAGE}/compare/`, 'm'), 'the address the tracked changelog already gives');
  });

  it('installs into /opt/AIM with the program /opt/AIM/aim, whose name the configuration sets itself', () => {
    assert.equal(config.INSTALL_FOLDER, '/opt/AIM');
    assert.equal(config.INSTALL_PROGRAM, '/opt/AIM/aim');
    assert.equal(config.LINUX_EXECUTABLE, 'aim');
    assert.equal(config.INSTALL_FOLDER, `/opt/${sample.productName}`);
    assert.equal(config.INSTALL_PROGRAM, `${config.INSTALL_FOLDER}/${config.LINUX_EXECUTABLE}`);
    assert.equal(sample.linux.executableName, config.LINUX_EXECUTABLE);
    // Where the packager puts the app and what it names the program: read from its source, not restated.
    assert.ok(readFileSync(path.join(libDir, 'out', 'targets', 'LinuxTargetHelper.js'), 'utf8').includes('exports.installPrefix = "/opt";'));
    assert.ok(readFileSync(path.join(libDir, 'out', 'linuxPackager.js'), 'utf8').includes('const executableName = (_a = this.platformSpecificBuildOptions.executableName) !== null && _a !== void 0 ? _a : info.config.executableName;'));
    assert.equal(appInfo.sanitizedProductName, 'AIM');
    assert.equal(appInfo.productFilename, 'aim', 'the product file name is the executable name once it is set');
    const after = readFileSync(path.join(libDir, 'templates', 'linux', 'after-install.tpl'), 'utf8');
    assert.ok(after.includes("update-alternatives --install '/usr/bin/${executable}' '${executable}' '/opt/${sanitizedProductName}/${executable}' 100"), '/usr/bin/aim comes from the packager\'s own post-install, through update-alternatives');
  });

  it('gives the packager what it asks of a .deb: a homepage and a maintainer, so its own check passes with no author address, and names the package aim', async () => {
    const packager = { appInfo, info, platformSpecificBuildOptions: sample.linux, config: sample };
    const meta = await fpmTarget.prototype.computeFpmMetaInfoOptions.call({ packager, options: merged });
    assert.deepEqual(meta, { name: 'aim', maintainer: 'Thomas Southcott', url: config.PACKAGE_HOMEPAGE, vendor: 'Thomas Southcott' });
    assert.equal(metadata.author.email, undefined, 'the author has no address: it is the maintainer option that spares the packager asking for one');
  });

  it('keeps the packager\'s own nine dependencies, adds perl, udisks2, libcups2, libasound2 and libgbm1, and offers the t64 name of the four libraries Ubuntu 24.04 renamed (the setting REPLACES the packager\'s list)', () => {
    assert.deepEqual(config.DEB_DEPENDS, [
      'libgtk-3-0 | libgtk-3-0t64',
      'libnotify4',
      'libnss3',
      'libxss1',
      'libxtst6',
      'xdg-utils',
      'libatspi2.0-0 | libatspi2.0-0t64',
      'libuuid1',
      'libsecret-1-0',
      'perl',
      'udisks2',
      'libcups2 | libcups2t64',
      'libasound2 | libasound2t64',
      'libgbm1',
    ]);
    assert.deepEqual(sample.deb.depends, config.DEB_DEPENDS);
    assert.notEqual(sample.deb.depends, config.DEB_DEPENDS, 'a copy: changing one configuration never changes the list');
    const stock = fpmTarget.prototype.getDefaultDepends.call(undefined, 'deb');
    assert.equal(stock.length, 9, 'the packager\'s defaults are nine');
    const names = config.DEB_DEPENDS.map((entry) => entry.split(' | ')[0]);
    for (const name of stock) assert.ok(names.includes(name), `${name} is one of the packager's defaults and stays`);
    // Recommends: an option REPLACES the packager's default list, so the list is its default (read here from the packager) and then gphoto2, which the worker runs by name.
    const stockRecommends = fpmTarget.prototype.getDefaultRecommends.call(undefined, 'deb');
    assert.deepEqual(config.DEB_DEFAULT_RECOMMENDS, stockRecommends, 'the default list the configuration repeats is the packager\'s own');
    assert.deepEqual(config.DEB_RECOMMENDS, [...stockRecommends, 'gphoto2'], 'the packager\'s default first, then gphoto2');
    assert.deepEqual(sample.deb.recommends, config.DEB_RECOMMENDS);
    assert.notEqual(sample.deb.recommends, config.DEB_RECOMMENDS, 'a copy: changing one configuration never changes the list');
    assert.ok(!config.DEB_DEPENDS.includes('gphoto2'), 'gphoto2 is recommended, not depended on: an install with --no-install-recommends works');
    const source = readFileSync(path.join(libDir, 'out', 'targets', 'FpmTarget.js'), 'utf8');
    assert.ok(source.includes('fpmConfiguration.customDepends = depends;'), 'an array given as depends replaces the default list');
    assert.ok(source.includes('fpmConfiguration.customRecommends = (0, builder_util_1.asArray)(recommends);'), 'recommends given replace the default list too, which is why the default is repeated first');
  });

  it('names its files aim_<version>_amd64.deb and aim_<version>_arm64.deb, by the packager\'s own expansion of the pattern', () => {
    assert.equal(sample.deb.artifactName, config.DEB_ARTIFACT_NAME);
    assert.equal(sample.artifactName, undefined);
    const expand = (arch) => expandMacro(sample.deb.artifactName, getArtifactArchName(arch, 'deb'), appInfo, { os: 'linux', ext: 'deb' });
    assert.equal(expand(Arch.x64), 'aim_1.19.3_amd64.deb');
    assert.equal(expand(Arch.arm64), 'aim_1.19.3_arm64.deb');
    assert.equal(toLinuxArchString(Arch.x64, 'deb'), 'amd64');
    assert.equal(toLinuxArchString(Arch.arm64, 'deb'), 'arm64');
  });

  it('builds the .deb alone, for the architecture the command line names (no AppImage, no snap)', () => {
    assert.deepEqual(sample.linux.target, [{ target: 'deb' }]);
    assert.equal(sample.linux.target[0].arch, undefined, 'the packager takes the architecture from --x64 or --arm64');
  });

  it('uses the packager\'s own post-install and post-removal scripts unchanged, and adds a pre-install and a pre-removal script through its pass-through to fpm, nothing for an upgrade only', () => {
    assert.equal(sample.deb.afterInstall, undefined);
    assert.equal(sample.deb.afterRemove, undefined);
    assert.equal(sample.deb.appArmorProfile, undefined);
    assert.equal(sample.linux.afterInstall, undefined);
    assert.deepEqual(sample.deb.fpm, ['--before-install', config.BEFORE_INSTALL_SCRIPT, '--before-remove', config.BEFORE_REMOVE_SCRIPT]);
    assert.equal(config.BEFORE_INSTALL_SCRIPT, path.join(APP, 'build', 'linux', 'aim-preinst.sh'));
    assert.equal(config.BEFORE_REMOVE_SCRIPT, path.join(APP, 'build', 'linux', 'aim-prerm.sh'));
    assert.ok(path.isAbsolute(config.BEFORE_INSTALL_SCRIPT) && path.isAbsolute(config.BEFORE_REMOVE_SCRIPT), 'the packager runs fpm from the app\'s folder; an absolute path needs no cwd');
    assert.ok(!sample.deb.fpm.some((argument) => /upgrade/.test(argument)), 'no upgrade-only script: fpm then writes each as the whole preinst and prerm, which dpkg calls with its own arguments');
    const options = readFileSync(path.join(libDir, 'out', 'options', 'linuxOptions.d.ts'), 'utf8');
    assert.match(options, /--before-install=build\/deb-preinstall\.sh/, 'the pass-through is the packager\'s own documented way');
  });

  it('puts the menu entry under Graphics and Photography, named for the program, and gives Electron the same desktop name so that windows and notifications belong to it', async () => {
    assert.equal(sample.linux.category, 'Graphics;Photography');
    assert.equal(config.DESKTOP_NAME, 'aim.desktop');
    assert.equal(linuxSample.extraMetadata.desktopName, config.DESKTOP_NAME, 'Electron reads desktopName from the packaged package.json');
    assert.equal(sample.linux.syncDesktopName, true);
    const packager = { appInfo, info, executableName: config.LINUX_EXECUTABLE, platformSpecificBuildOptions: merged, config: sample, fileAssociations: [] };
    const helper = new LinuxTargetHelper(packager);
    assert.equal(helper.getDesktopFileName(), 'aim', 'the file the packager installs is aim.desktop: the desktop name without its suffix');
    const entry = await helper.computeDesktopEntry(merged);
    assert.match(entry, /^\[Desktop Entry\]\nName=AIM\nExec=\/opt\/AIM\/aim %U\nTerminal=false\nType=Application\nIcon=aim\nStartupWMClass=aim\n/);
    assert.match(entry, /\nCategories=Graphics;Photography;\n/);
    assert.equal(`${helper.getDesktopFileName()}.desktop`, config.DESKTOP_NAME);
  });

  it('names a folder of icons by size, which the packager takes as they are (it runs no icon tool, which would be a download)', async () => {
    assert.equal(sample.linux.icon, 'icons/linux');
    const folder = mkdtempSync(path.join(tmpdir(), 'aim-linux-icons-'));
    try {
      const sizes = [16, 24, 32, 48, 64, 128, 256, 512];
      for (const size of sizes) {
        mkdirSync(path.join(folder, 'icons', 'linux'), { recursive: true });
        writeFileSync(path.join(folder, 'icons', 'linux', `${size}x${size}.png`), 'not a picture: the packager reads names, not pictures, here');
      }
      const found = await convertIcon({ sources: [sample.linux.icon], fallbackSources: [], roots: [folder], format: 'set', outDir: path.join(folder, 'out') });
      assert.deepEqual(found.icons.map((icon) => icon.size), sizes);
      assert.equal(found.isFallback, false);
      assert.equal(readdirSync(folder).includes('out'), false, 'no conversion tool ran: nothing was made');
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('carries the PNG icons the app\'s own window and tray read and no .ico', () => {
    assert.deepEqual(sample.extraResources.filter((r) => r.to.startsWith('icons/')).map((r) => r.to), ['icons/icon.png', 'icons/icon-unread.png']);
    assert.ok(sample.win.extraResources.every((r) => r.to.endsWith('.ico')));
  });
});

describe('Electron\'s three zips', () => {
  it('are pinned to the hashes of the installed Electron package: Windows x64, Linux x64 and Linux arm64', () => {
    const published = JSON.parse(readFileSync(fromDesktop.resolve('electron/checksums.json'), 'utf8'));
    const names = ['electron-v45.3.4-win32-x64.zip', 'electron-v45.3.4-linux-x64.zip', 'electron-v45.3.4-linux-arm64.zip'];
    assert.deepEqual(Object.keys(config.ELECTRON_CHECKSUMS).toSorted(), names.toSorted());
    for (const name of names) assert.equal(config.ELECTRON_CHECKSUMS[name], published[name], name);
    assert.deepEqual(config.electronZipName('win32', 'x64'), names[0]);
    assert.deepEqual(config.electronZipName('linux', 'x64'), names[1]);
    assert.deepEqual(config.electronZipName('linux', 'arm64'), names[2]);
    assert.equal(config.ELECTRON_ZIP, names[0], 'the Windows name keeps its old constant');
    assert.deepEqual(sample.electronDownload, { checksums: config.ELECTRON_CHECKSUMS });
    assert.notEqual(sample.electronDownload.checksums, config.ELECTRON_CHECKSUMS, 'a copy');
  });

  it('are the hashes of the finding\'s table', () => {
    const finding = read('docs', 'superpowers', 'specs', '2026-11-17-desktop-tools-finding.md');
    assert.ok(finding.includes(`\`electron-v45.3.4-linux-x64.zip\` | \`${config.ELECTRON_CHECKSUMS['electron-v45.3.4-linux-x64.zip']}\``));
    assert.ok(finding.includes(`\`electron-v45.3.4-linux-arm64.zip\` | \`${config.ELECTRON_CHECKSUMS['electron-v45.3.4-linux-arm64.zip']}\``));
  });

  it('are one set of fuses for every platform: the object has no platform in it', () => {
    assert.equal(Object.keys(config.FUSES).length, 5);
    assert.deepEqual(sample.electronFuses, config.FUSES);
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
    await assert.doesNotReject(validateConfiguration(linuxSample, debugLogger));
    await assert.doesNotReject(validateConfiguration(linuxFile.default, debugLogger));
    await assert.doesNotReject(validateConfiguration({ ...sample, beforeBuild: undefined }, debugLogger));
    await assert.doesNotReject(validateConfiguration({ ...linuxSample, beforeBuild: undefined }, debugLogger));
  });

  it('is a check that can fail: a wrong value and an unknown key are refused', async () => {
    await assert.rejects(validateConfiguration({ ...sample, nsis: { ...sample.nsis, oneClick: 'yes please' } }, debugLogger), /oneClick/);
    await assert.rejects(validateConfiguration({ ...sample, electronFuses: { ...sample.electronFuses, runAsNodee: false } }, debugLogger), /runAsNodee|electronFuses/);
    await assert.rejects(validateConfiguration({ ...sample, toolsets: { winCodeSign: '9.9.9' } }, debugLogger), /winCodeSign|toolsets/);
  });
});

describe('the installer script', () => {
  const script = read('apps', 'desktop', 'build', 'installer.nsh');
  const code = script
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');

  it('defines the packager\'s "is the app running" step once, for the installer and the uninstaller both', () => {
    assert.equal(script.match(/^!macro customCheckAppRunning$/gm)?.length, 1);
    assert.match(code, /!macroend/);
  });

  it('asks the installed program to quit with --quit and waits for it to exit', () => {
    assert.match(code, /ExecWait '"\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}" --quit' \$R0/);
    assert.match(code, /\$\{if\} \$\{FileExists\} "\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}"/, 'a first install has no program to ask');
  });

  it('goes on at exit code 0 and, for any other code or a program that did not start, lets the person retry or cancel', () => {
    assert.match(code, /\$\{if\} \$\{Errors\}\s+\$\{orIf\} \$R0 != 0/);
    assert.match(code, /MessageBox MB_RETRYCANCEL\|MB_ICONEXCLAMATION "\$\(appCannotBeClosed\)" \/SD IDCANCEL IDRETRY aimAskToQuit/);
    assert.match(code, /aimAskToQuit:\s+ClearErrors\s+ExecWait/, 'a retry asks again');
    assert.match(code, /IDRETRY aimAskToQuit\s+SetErrorLevel 1\s+Quit/, 'cancel (and a silent run) stops the installer with a failure code');
    assert.match(code, /\$\(appClosing\)/);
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

  describe('the start entry (Task 226, design 6.6)', () => {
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

    it('deletes this user\'s entry, and its approval under StartupApproved, by that name, and nothing else', () => {
      const deletes = macro.split('\n').filter((line) => /DeleteReg|RMDir|Delete\b/.test(line)).map((line) => line.trim());
      assert.deepEqual(deletes, [
        String.raw`DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${'$'}{AIM_START_ENTRY}"`,
        String.raw`DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${'$'}{AIM_START_ENTRY}"`,
      ]);
    });

    it('does it only on a real uninstall: both deletions are inside the guard of an install over an existing version', () => {
      const lines = macro.split('\n').map((line) => line.trim()).filter((line) => line !== '');
      assert.equal(lines.length, 4);
      assert.equal(lines[0], '${ifNot} ${isUpdated}');
      assert.ok(lines[1].startsWith('DeleteRegValue HKCU ') && lines[2].startsWith('DeleteRegValue HKCU '));
      assert.equal(lines[3], '${endIf}');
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
