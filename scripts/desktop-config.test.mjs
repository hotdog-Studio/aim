// Tests for the desktop app's packaging files (Task 221, design 6.10): the pinned values of apps/desktop/electron-builder.config.mjs, the whole configuration checked
// against the packager's own schema (loading its validator downloads nothing), and the text of the installer script apps/desktop/build/installer.nsh: it asks a running AIM
// to quit and waits, handles both exit codes, and ends no process. Running the installer itself is the owner's check. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
    const texts = [JSON.stringify(sample), read('apps', 'desktop', 'package.json'), read('apps', 'desktop', 'build', 'installer.nsh'), read('apps', 'desktop', 'electron-builder.config.mjs')];
    for (const text of texts) assert.doesNotMatch(text.replace('io.github.hotdog-studio.aim', ''), /hotdog[ .-]?studio|\bInc\b|\bLtd\b|\bLLC\b|\bGmbH\b/i);
  });

  it('puts the shell in the archive and the server folder beside it, as resources/aim', () => {
    assert.equal(config.SERVER_FOLDER, 'aim');
    assert.deepEqual(sample.extraResources[0], { from: path.join(ROOT, 'dist', 'x-aim'), to: 'aim' });
    assert.equal(sample.asar, true);
    assert.deepEqual(sample.files, ['dist/**/*', 'static/**/*']);
    assert.equal(json('apps', 'desktop', 'package.json').main, 'dist/main.cjs');
    assert.deepEqual(
      sample.extraResources.slice(1).map((r) => r.to),
      ['THIRD-PARTY-NOTICES.md', 'LICENSE.txt', 'icons/icon.png', 'icons/icon-unread.png', 'icons/icon-unread.ico'],
    );
  });
});

describe('the form of the installer and the zip', () => {
  it('is per user with no administrator rights asked or needed, a Start menu entry, and the user\'s data left on uninstall', () => {
    assert.equal(sample.nsis.oneClick, true);
    assert.equal(sample.nsis.perMachine, false);
    assert.equal(sample.nsis.allowElevation, false);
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

describe('what the packager downloads', () => {
  it('uses the winCodeSign toolset whose only download is a plain zip (the default one holds symbolic links a standard Windows user cannot unpack), and the default NSIS', () => {
    assert.deepEqual(sample.toolsets, { winCodeSign: '1.1.0' });
    const { wincodesignChecksums } = fromBuilder('app-builder-lib/out/toolsets/windows');
    assert.equal(wincodesignChecksums['1.1.0']['rcedit-windows-2_0_0.zip'], 'c66591ebe0919c60231f0bf79ff223e6504bfa69bc13edc1fa8bfc6177b73402');
  });

  it('gives the packager an .ico of 256 pixels and more, so that it fetches no icon tool', () => {
    assert.equal(sample.win.icon, 'icons/icon.ico');
    assert.match(read('.gitignore'), /^apps\/desktop\/build\/icons\/$/m);
    assert.equal(json('apps', 'desktop', 'package.json').name, '@aim/desktop');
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

  it('is included before the packager\'s own script reads it (the packager puts the custom include in the common header)', () => {
    const source = readFileSync(path.join(libDir, 'out', 'targets', 'nsis', 'NsisTarget.js'), 'utf8');
    const at = source.indexOf('async computeCommonInstallerScriptHeader');
    assert.ok(at > 0);
    assert.match(source.slice(at), /getResource\(this\.options\.include, "installer\.nsh"\)[\s\S]*scriptGenerator\.include\(customInclude\)/);
  });
});
