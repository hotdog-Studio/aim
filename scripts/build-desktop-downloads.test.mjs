// Tests for what scripts/build-desktop.mjs lets the packager download (Task 221, fix round 1): nothing unless the build is told (`--fetch`). Without it the script checks the
// packager's caches first and stops, before any slow step, naming what is missing and the command that fetches it. The check is a function tested against cache folders built here;
// the files and hashes it expects are pinned against the packager's own source and the installed Electron package. Nothing here downloads or runs the packager.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { BUILDER_ARCHIVES, BUILD_NUMBER_VARIABLES, CONFIG_FILE, LINUX_ARCHIVES, buildDesktop, fetchAdvice, missingDownloads, packagerCaches, packagerEnv, parseArgs, redirectingVariables } from './build-desktop.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const APP = path.join(ROOT, 'apps', 'desktop');
const config = await import(pathToFileURL(CONFIG_FILE).href);

let dir;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'aim-downloads-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const sha = (text) => createHash('sha256').update(text).digest('hex');

/** Writes `text` to `file`, making its folders. */
function put(file, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** Stand-in archives with the hashes of their own contents, in the shape of BUILDER_ARCHIVES, and Electron's zip. */
const archives = BUILDER_ARCHIVES.map((a) => ({ ...a, sha256: sha(`content of ${a.file}`) }));
const electron = { label: 'Electron 45.3.4 for Windows x64', sha256: sha('electron zip') };

/** A cache that has everything: Electron's zip somewhere under `electronRoot`, every archive at `<builder>/<release>/<file>`. */
function fillCaches() {
  const electronFile = path.join(dir, 'electron-cache', 'abc123', 'electron-v45.3.4-win32-x64.zip');
  const builderCacheDir = path.join(dir, 'builder-cache');
  put(electronFile, 'electron zip');
  for (const a of archives) put(path.join(builderCacheDir, a.release, a.file), `content of ${a.file}`);
  return { electron: { ...electron, file: electronFile }, builderCacheDir, archives };
}

describe('the check of the packager\'s caches', () => {
  it('finds nothing missing when everything is there, for the unpacked app and for the full build', async () => {
    const caches = fillCaches();
    assert.deepEqual(await missingDownloads({ ...caches, full: false, env: {} }), []);
    assert.deepEqual(await missingDownloads({ ...caches, full: true, env: {} }), []);
  });

  it('wants only Electron\'s zip for --dir: the 7-Zip and NSIS archives are not looked for', async () => {
    const caches = fillCaches();
    for (const a of archives) rmSync(path.join(caches.builderCacheDir, a.release), { recursive: true });
    assert.deepEqual(await missingDownloads({ ...caches, full: false, env: {} }), []);
    const missing = await missingDownloads({ ...caches, full: true, env: {} });
    assert.deepEqual(missing.map((m) => m.label), archives.map((a) => a.label));
  });

  it('names Electron\'s zip when it alone is missing, for either build', async () => {
    const caches = fillCaches();
    rmSync(caches.electron.file);
    for (const full of [false, true]) {
      const missing = await missingDownloads({ ...caches, full, env: {} });
      assert.equal(missing.length, 1);
      assert.equal(missing[0].label, 'Electron 45.3.4 for Windows x64');
      assert.equal(missing[0].file, caches.electron.file);
      assert.match(missing[0].why, /is not there/);
    }
  });

  it('counts a folder where Electron\'s zip should be as not there, for either build (only a plain file is the file)', async () => {
    const caches = fillCaches();
    rmSync(caches.electron.file);
    mkdirSync(caches.electron.file);
    for (const full of [false, true]) {
      const missing = await missingDownloads({ ...caches, full, env: {} });
      assert.equal(missing.length, 1);
      assert.equal(missing[0].file, caches.electron.file);
      assert.match(missing[0].why, /is not there/);
    }
  });

  it('names one archive missing only for the full build', async () => {
    const caches = fillCaches();
    const nsis = archives.find((a) => a.release === 'nsis-3.0.4.1');
    rmSync(path.join(caches.builderCacheDir, nsis.release, nsis.file));
    assert.deepEqual(await missingDownloads({ ...caches, full: false, env: {} }), []);
    const missing = await missingDownloads({ ...caches, full: true, env: {} });
    assert.deepEqual(missing.map((m) => [m.label, m.file]), [[nsis.label, path.join(caches.builderCacheDir, nsis.release, nsis.file)]]);
  });

  it('says every file is missing when the cache folders do not exist', async () => {
    const caches = { electron: { ...electron, file: path.join(dir, 'no-such', 'electron.zip') }, builderCacheDir: path.join(dir, 'no-such-builder'), archives };
    assert.equal((await missingDownloads({ ...caches, full: false, env: {} })).length, 1);
    assert.equal((await missingDownloads({ ...caches, full: true, env: {} })).length, 1 + archives.length);
  });

  it('refuses a file that is there but is not the one expected (the packager would fetch it again)', async () => {
    const caches = fillCaches();
    writeFileSync(caches.electron.file, 'a truncated download');
    const missing = await missingDownloads({ ...caches, full: false, env: {} });
    assert.equal(missing.length, 1);
    assert.match(missing[0].why, /is not the file expected \(its SHA-256 differs\)/);
  });

  it('does not look for an archive its own variable names a local copy of (an absolute path of the right type)', async () => {
    const caches = fillCaches();
    for (const a of archives) rmSync(path.join(caches.builderCacheDir, a.release), { recursive: true });
    const folder = path.join(dir, 'local-folder');
    const file = path.join(dir, 'local-7za.exe');
    mkdirSync(folder);
    writeFileSync(file, 'x');
    const env = { ELECTRON_BUILDER_7ZIP_PATH: file, ELECTRON_BUILDER_NSIS_DIR: folder };
    assert.deepEqual((await missingDownloads({ ...caches, full: true, env })).map((m) => m.label), ['NSIS resources']);
  });

  it('says what is true of a variable that names a path that is not there, or of the wrong kind: the packager stops on it and does not download, so --fetch would not help', async () => {
    const caches = fillCaches();
    const folder = path.join(dir, 'a-folder');
    mkdirSync(folder);
    for (const [name, value] of [
      ['ELECTRON_BUILDER_7ZIP_PATH', path.join(dir, 'gone.exe')],
      ['ELECTRON_BUILDER_7ZIP_PATH', folder],
      ['ELECTRON_BUILDER_NSIS_DIR', path.join(dir, 'local-7za.exe')],
      ['ELECTRON_BUILDER_NSIS_RESOURCES_DIR', 'relative/path'],
    ]) {
      writeFileSync(path.join(dir, 'local-7za.exe'), 'x');
      const missing = await missingDownloads({ ...caches, full: true, env: { [name]: value } });
      assert.equal(missing.length, 1, `${name}=${value}`);
      assert.equal(missing[0].kind, 'fix');
      assert.equal(missing[0].file, value);
      assert.match(missing[0].why, new RegExp(`is named by ${name}, which is not an existing absolute path of a (file|directory): the packager stops on that, it does not download`));
      const advice = fetchAdvice(missing, { dirOnly: false });
      assert.match(advice, /Correct the variable named above first: --fetch would not help with it\./);
      assert.doesNotMatch(advice, /Fetch what is missing/);
    }
  });

  it('counts a custom-folder variable that is set to nothing as set (the packager tests for null, and an empty folder name still moves the release folder), and a blank override URL as not set', async () => {
    const caches = fillCaches();
    for (const name of ['ELECTRON_BUILDER_BINARIES_CUSTOM_DIR', 'NPM_CONFIG_ELECTRON_BUILDER_BINARIES_CUSTOM_DIR', 'npm_config_electron_builder_binaries_custom_dir', 'npm_package_config_electron_builder_binaries_custom_dir']) {
      const missing = await missingDownloads({ ...caches, full: true, env: { [name]: '' } });
      assert.equal(missing.length, 1, name);
      assert.equal(missing[0].kind, 'unjudged');
    }
    assert.deepEqual(await missingDownloads({ ...caches, full: true, env: { ELECTRON_BUILDER_BINARIES_DOWNLOAD_OVERRIDE_URL: '  ' } }), []);
    assert.deepEqual(redirectingVariables({ ELECTRON_BUILDER_BINARIES_CUSTOM_DIR: '', ELECTRON_BUILDER_BINARIES_DOWNLOAD_OVERRIDE_URL: 'https://mirror.example/x' }), ['ELECTRON_BUILDER_BINARIES_CUSTOM_DIR', 'ELECTRON_BUILDER_BINARIES_DOWNLOAD_OVERRIDE_URL']);
  });

  it('says, for the unpacked app, that it needs no builder program and is stopped only because it cannot be judged', async () => {
    const caches = fillCaches();
    const dirOnly = await missingDownloads({ ...caches, full: false, env: { ELECTRON_BUILDER_BINARIES_CUSTOM_DIR: 'x' } });
    assert.match(dirOnly[0].why, /\(the unpacked app needs no builder program; the build is stopped only because it cannot be judged\)/);
    const full = await missingDownloads({ ...caches, full: true, env: { ELECTRON_BUILDER_BINARIES_CUSTOM_DIR: 'x' } });
    assert.doesNotMatch(full[0].why, /unpacked app needs no builder program/);
  });

  it('stops, for either build, when the packager is pointed at another release folder or URL: it cannot be judged, and the message says to unset it or use --fetch', async () => {
    const caches = fillCaches();
    for (const full of [false, true]) {
      for (const name of ['ELECTRON_BUILDER_BINARIES_CUSTOM_DIR', 'NPM_CONFIG_ELECTRON_BUILDER_BINARIES_CUSTOM_DIR', 'npm_config_electron_builder_binaries_custom_dir', 'npm_package_config_electron_builder_binaries_custom_dir', 'ELECTRON_BUILDER_BINARIES_DOWNLOAD_OVERRIDE_URL']) {
        const missing = await missingDownloads({ ...caches, full, env: { [name]: 'somewhere' } });
        assert.equal(missing.length, 1, `${name} ${full}`);
        assert.equal(missing[0].kind, 'unjudged');
        assert.match(missing[0].why, new RegExp(`${name} is set: .*cannot say what it would fetch; unset it, or use --fetch`));
        const advice = fetchAdvice(missing, { dirOnly: !full });
        assert.doesNotMatch(advice, /Fetch what is missing/);
      }
    }
  });
});

describe('the advice', () => {
  it('lists each missing file with where the packager looks, and the command that fetches (with --dir for the unpacked app)', () => {
    const missing = [{ label: 'Electron 45.3.4 for Windows x64', file: 'C:/cache/e.zip', why: 'is not there' }];
    const text = fetchAdvice(missing, { dirOnly: true });
    assert.match(text, /would have to download programs, or cannot be judged, and this build was not told it may download \(no --fetch\)/);
    assert.match(text, /- Electron 45\.3\.4 for Windows x64: C:\/cache\/e\.zip is not there/);
    assert.match(text, /Fetch what is missing once, with: corepack pnpm build:desktop --dir --fetch \(the packager uses what it already has and downloads only what it lacks\)/);
    assert.match(text, /later builds need no --fetch/i);
    assert.match(fetchAdvice(missing, { dirOnly: false }), /corepack pnpm build:desktop --fetch\b(?! --dir)/);
  });
});

describe('the --fetch argument', () => {
  it('is off by default and on with --fetch, with --dir or without', () => {
    assert.equal(parseArgs([]).fetch, false);
    assert.equal(parseArgs(['--dir']).fetch, false);
    assert.deepEqual(parseArgs(['--fetch']), { dirOnly: false, target: 'win', arch: 'x64', fetch: true });
    assert.deepEqual(parseArgs(['--dir', '--fetch']), { dirOnly: true, target: 'win', arch: 'x64', fetch: true });
  });
});

describe('a build that is not told to fetch', () => {
  /** A build with fake steps; `checkDownloads` answers what is missing. */
  function build(options, missing) {
    const steps = [];
    const checked = [];
    const input = {
      options,
      root: path.join(dir, 'repo'),
      cli: 'cli.js',
      log: () => undefined,
      run: async (argv) => {
        steps.push(argv[0]);
        return 1;
      },
      makeIcons: async () => steps.push('icons'),
      makeServer: async () => steps.push('server'),
      checkInputs: () => [],
      checkDownloads: async (request) => {
        checked.push(request);
        return missing;
      },
    };
    put(path.join(input.root, 'package.json'), JSON.stringify({ version: '1.19.3' }));
    return { input, steps, checked };
  }

  it('stops before the icons, the shell, the server folder and the packager, with the list and the command', async () => {
    const { input, steps, checked } = build({ dirOnly: true, target: 'win', arch: 'x64', fetch: false }, [{ label: 'Electron 45.3.4 for Windows x64', file: '/c/e.zip', why: 'is not there' }]);
    await assert.rejects(buildDesktop(input), (error) => /Electron 45\.3\.4 for Windows x64: \/c\/e\.zip is not there/.test(error.message) && /build:desktop --dir --fetch/.test(error.message) && !error.message.includes('\n    at '));
    assert.deepEqual(steps, []);
    assert.deepEqual(checked, [{ full: false }]);
  });

  it('asks for the full set for a full build', async () => {
    const { input, checked } = build({ dirOnly: false, target: 'win', arch: 'x64', fetch: false }, [{ label: '7-Zip', file: '/c/7z', why: 'is not there' }]);
    await assert.rejects(buildDesktop(input), /7-Zip/);
    assert.deepEqual(checked, [{ full: true }]);
  });

  it('goes on when nothing is missing, and does not check at all with --fetch', async () => {
    const ok = build({ dirOnly: true, target: 'win', arch: 'x64', fetch: false }, []);
    await assert.rejects(buildDesktop(ok.input), /exited with 1/, 'it got as far as the first step');
    assert.deepEqual(ok.steps, ['icons', 'corepack']);
    const fetching = build({ dirOnly: true, target: 'win', arch: 'x64', fetch: true }, [{ label: 'x', file: 'y', why: 'z' }]);
    await assert.rejects(buildDesktop(fetching.input), /exited with 1/);
    assert.deepEqual(fetching.checked, []);
    assert.deepEqual(fetching.steps, ['icons', 'corepack']);
  });
});

describe('the environment of the packager step', () => {
  it('always switches the update check off, and without --fetch forces the packager\'s reading cache mode', () => {
    assert.deepEqual(packagerEnv({ fetch: false }), { NO_UPDATE_NOTIFIER: '1', ELECTRON_DOWNLOAD_CACHE_MODE: '0' });
    assert.deepEqual(packagerEnv({ fetch: true }), { NO_UPDATE_NOTIFIER: '1' });
    assert.deepEqual(packagerEnv({}), packagerEnv({ fetch: false }));
  });

  it('uses values that mean what is claimed, in the packager\'s and @electron/get\'s source: 0 is ReadWrite (read the cache first), 2 and 3 ignore it; the update check is skipped by NO_UPDATE_NOTIFIER', () => {
    const { libDir, getDir, builderDir } = installed();
    const types = readFileSync(path.join(getDir, 'types.js'), 'utf8');
    assert.ok(types.includes('ElectronDownloadCacheMode[ElectronDownloadCacheMode["ReadWrite"] = 0]'));
    assert.ok(types.includes('ElectronDownloadCacheMode[ElectronDownloadCacheMode["WriteOnly"] = 2]') && types.includes('ElectronDownloadCacheMode[ElectronDownloadCacheMode["Bypass"] = 3]'));
    const utils = readFileSync(path.join(getDir, 'utils.js'), 'utf8');
    assert.match(utils, /function shouldTryReadCache\(cacheMode\) \{\s+return \(cacheMode === types_1\.ElectronDownloadCacheMode\.ReadOnly \|\|\s+cacheMode === types_1\.ElectronDownloadCacheMode\.ReadWrite\);/);
    const electronGet = readFileSync(path.join(libDir, 'out', 'util', 'electronGet.js'), 'utf8');
    assert.ok(electronGet.includes('const varName = "ELECTRON_DOWNLOAD_CACHE_MODE";') && electronGet.includes('return get_1.ElectronDownloadCacheMode.ReadWrite;'));
    const cliUtil = readFileSync(path.join(builderDir, 'out', 'cli', 'cli-util.js'), 'utf8');
    assert.ok(cliUtil.includes('if (ci_info_1.isCI || process.env.NO_UPDATE_NOTIFIER != null) {'));
  });

  it('has read every variable the packager reads (directly, through its helpers, and in @electron/get), and where a name is built at run time it pins the places that build it: an update that adds one fails here, to be read again', () => {
    const { libDir, builderDir, utilDir, getDir } = installed();
    const names = new Set();
    const dynamic = [];
    const mirrorNames = new Set();
    const walk = (folder) => {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const file = path.join(folder, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (entry.name.endsWith('.js')) scan(readFileSync(file, 'utf8'));
      }
    };
    const scan = (text) => {
      // Read directly: process.env.NAME and process.env["NAME"].
      for (const m of text.matchAll(/process\.env\.([A-Za-z_]+)|process\.env\["([A-Za-z_]+)"\]/g)) names.add(m[1] ?? m[2]);
      // Named in a string, in the families these helpers and lists use: the custom-folder array of binDownload.js, the mirror list of electronGet.js, the toolset paths, @electron/get's reads.
      for (const m of text.matchAll(/["'`]((?:ELECTRON|npm_config|NPM_CONFIG|npm_package|LINUX|CUSTOM|APPIMAGE|SIGNTOOL)[A-Za-z0-9_]*)["'`]/g)) names.add(m[1]);
      // Passed to a helper that reads it: resolveEnvToolsetPath("NAME", ...), parseValidEnvVarUrl("NAME"), resolveEnvShellValue("NAME").
      for (const m of text.matchAll(/(?:resolveEnvToolsetPath|parseValidEnvVarUrl|resolveEnvShellValue)\)?\(\s*["']([A-Z][A-Za-z0-9_]+)["']/g)) names.add(m[1]);
      // @electron/get builds the mirror variables from a short name: mirrorVar("mirror"), mirrorVar("customDir", ...).
      for (const m of text.matchAll(/mirrorVar\(\s*["']([A-Za-z_]+)["']/g)) mirrorNames.add(m[1]);
      // Read by a name held in a variable or built from a template: they take the names above (or the mirror family below), and these sites are pinned by hand.
      for (const m of text.matchAll(/process\.env\[`[^`]*`\]|process\.env\[[a-zA-Z_.]+\]/g)) dynamic.push(m[0]);
    };
    for (const folder of [path.join(libDir, 'out'), path.join(builderDir, 'out'), utilDir, getDir]) walk(folder);
    assert.deepEqual([...names].toSorted(), REVIEWED_VARIABLES);
    assert.deepEqual([...mirrorNames].toSorted(), ['customDir', 'customFilename', 'customVersion', 'mirror', 'nightlyMirror', 'nightly_mirror']);
    assert.deepEqual(dynamic.toSorted(), REVIEWED_DYNAMIC_READS);
    // The ones that decide a download, each handled by the script: the update check and the cache mode are set for the packager's step, the builder-binaries ones that move a
    // download are refused without --fetch (redirectingVariables), the cache folder and the local copies are what the check itself reads, the mirror family is read by the same code in
    // the same environment as the check (ELECTRON_MIRROR and the npm_config forms of mirror, customDir, customFilename, customVersion change the URL and so the cache folder).
    for (const handled of ['NO_UPDATE_NOTIFIER', 'ELECTRON_DOWNLOAD_CACHE_MODE', 'ELECTRON_BUILDER_CACHE', 'ELECTRON_BUILDER_BINARIES_ALLOW_HTTP', 'ELECTRON_BUILDER_BINARIES_CUSTOM_DIR', 'ELECTRON_BUILDER_BINARIES_DOWNLOAD_OVERRIDE_URL', 'ELECTRON_BUILDER_BINARIES_MIRROR', 'ELECTRON_BUILDER_7ZIP_PATH', 'ELECTRON_BUILDER_NSIS_DIR', 'ELECTRON_BUILDER_NSIS_RESOURCES_DIR', 'ELECTRON_BUILDER_ICONS_TOOLSET_DIR', 'ELECTRON_GET_USE_PROXY', 'LOCALAPPDATA', 'XDG_CACHE_HOME', 'HTTPS_PROXY', 'https_proxy', 'CUSTOM_FPM_PATH', 'USE_SYSTEM_FPM', ...BUILD_NUMBER_VARIABLES]) assert.ok(names.has(handled), handled);
  });

  it('finds no electron-builder.env beside the configuration (the packager reads one from its folder at every start)', () => {
    assert.equal(existsSync(path.join(APP, 'electron-builder.env')), false);
  });
});

/** The packager's own installed code: its library, @electron/get's files, its command's folder and builder-util. */
function installed() {
  const fromBuilder = createRequire(createRequire(path.join(APP, 'package.json')).resolve('electron-builder/package.json'));
  const builderDir = path.dirname(createRequire(path.join(APP, 'package.json')).resolve('electron-builder/package.json'));
  const libDir = path.dirname(fromBuilder.resolve('app-builder-lib/package.json'));
  const fromLib = createRequire(path.join(libDir, 'package.json'));
  const getDir = path.dirname(fromLib.resolve('@electron/get'));
  const utilDir = path.join(path.dirname(createRequire(path.join(libDir, 'package.json')).resolve('builder-util/package.json')), 'out');
  return { libDir, getDir, builderDir, utilDir };
}

/**
 * Every environment variable that app-builder-lib, electron-builder, builder-util and @electron/get (26.18.1 and 3.1.0) read, found by the scan of the test above (read directly, named in
 * the families of strings the helpers use, or passed to the helpers), read once. A few entries are not variables: `ELECTRONASAR` (a resource id) and `CUSTOM_NSIS_RESOURCES` (a word in
 * an error message), and `ELECTRON_BUILDER_` is the prefix a template adds to a name. Names built at run time, which a scan cannot collect, are the mirror family (below) and the
 * dynamic read sites pinned in REVIEWED_DYNAMIC_READS; the families they make are handled by hand in the test above.
 */
const REVIEWED_VARIABLES = [
  'ALLOW_ELECTRON_BUILDER_AS_PRODUCTION_DEPENDENCY',
  'APPIMAGE_TOOLS_PATH',
  'APPLE_API_ISSUER',
  'APPLE_API_KEY',
  'APPLE_API_KEY_ID',
  'APPLE_APP_SPECIFIC_PASSWORD',
  'APPLE_ID',
  'APPLE_KEYCHAIN',
  'APPLE_KEYCHAIN_PROFILE',
  'APPLE_TEAM_ID',
  'APPVEYOR_BUILD_NUMBER',
  'APPVEYOR_PULL_REQUEST_NUMBER',
  'APPVEYOR_REPO_NAME',
  'APP_BUILDER_TMP_DIR',
  'BITBUCKET_TOKEN',
  'BITRISE_PULL_REQUEST',
  'BT_TOKEN',
  'BUILD_BUILDNUMBER',
  'BUILD_NUMBER',
  'CIRCLE_BUILD_NUM',
  'CIRCLE_PROJECT_REPONAME',
  'CIRCLE_PROJECT_USERNAME',
  'CIRCLE_PULL_REQUEST',
  'CI_PIPELINE_IID',
  'CSC_FOR_PULL_REQUEST',
  'CSC_IDENTITY_AUTO_DISCOVERY',
  'CSC_INSTALLER_KEY_PASSWORD',
  'CSC_INSTALLER_LINK',
  'CSC_KEYCHAIN',
  'CSC_KEY_PASSWORD',
  'CSC_LINK',
  'CSC_NAME',
  'CUSTOM_FPM_PATH',
  'CUSTOM_NSIS_RESOURCES',
  'DYLD_FALLBACK_LIBRARY_PATH',
  'DYLD_LIBRARY_PATH',
  'ELECTRONASAR',
  'ELECTRON_BUILDER_',
  'ELECTRON_BUILDER_7ZIP_PATH',
  'ELECTRON_BUILDER_BINARIES_ALLOW_HTTP',
  'ELECTRON_BUILDER_BINARIES_CUSTOM_DIR',
  'ELECTRON_BUILDER_BINARIES_DOWNLOAD_OVERRIDE_URL',
  'ELECTRON_BUILDER_BINARIES_MIRROR',
  'ELECTRON_BUILDER_CACHE',
  'ELECTRON_BUILDER_COMPRESSION_LEVEL',
  'ELECTRON_BUILDER_DISABLE_BUILD_CACHE',
  'ELECTRON_BUILDER_ICONS_TOOLSET_DIR',
  'ELECTRON_BUILDER_NSIS_DIR',
  'ELECTRON_BUILDER_NSIS_RESOURCES_DIR',
  'ELECTRON_BUILDER_OFFLINE',
  'ELECTRON_BUILDER_OSSL_SIGNCODE_PATH',
  'ELECTRON_BUILDER_RCEDIT_PATH',
  'ELECTRON_BUILDER_REMOVE_STAGE_EVEN_IF_DEBUG',
  'ELECTRON_BUILDER_WINDOWS_KITS_PATH',
  'ELECTRON_BUILDER_WINE_TOOLSET_DIR',
  'ELECTRON_DOWNLOAD_CACHE_MODE',
  'ELECTRON_GET_NO_PROGRESS',
  'ELECTRON_GET_USE_PROXY',
  'FPM_DEBUG',
  'GH_TOKEN',
  'GITHUB_BASE_REF',
  'GITHUB_TOKEN',
  'GITLAB_TOKEN',
  'GYP_MSVS_VERSION',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'INIT_CWD',
  'JEST_WORKER_ID',
  'KEYGEN_TOKEN',
  'LANG',
  'LD_LIBRARY_PATH',
  'LINUX_TOOLS_MAC_PATH',
  'LOCALAPPDATA',
  'MKSQUASHFS_PATH',
  'NM_DEBUG_LEVEL',
  'NO_UPDATE_NOTIFIER',
  'NPM_CONFIG_ELECTRON_BUILDER_BINARIES_CUSTOM_DIR',
  'NPM_CONFIG_ELECTRON_BUILDER_BINARIES_MIRROR',
  'NPM_NO_BIN_LINKS',
  'PATH',
  'PUBLISH_FOR_PULL_REQUEST',
  'SIGNTOOL_PATH',
  'SIGNTOOL_TIMEOUT',
  'SNAPCRAFT_STORE_CREDENTIALS',
  'SNAP_DESTRUCTIVE_MODE',
  'SystemRoot',
  'TEST_SET_BABEL_PRESET',
  'TRAVIS',
  'TRAVIS_BUILD_NUMBER',
  'TRAVIS_PULL_REQUEST',
  'TRAVIS_REPO_SLUG',
  'USERNAME',
  'USE_HARD_LINKS',
  'USE_SYSTEM_FPM',
  'USE_SYSTEM_OSSLSIGNCODE',
  'USE_SYSTEM_SIGNCODE',
  'USE_SYSTEM_WINE',
  'VITEST',
  'WINDIR',
  'WIN_CSC_KEY_PASSWORD',
  'XDG_CACHE_HOME',
  'http_proxy',
  'https_proxy',
  'npm_config_electron_builder_binaries_custom_dir',
  'npm_config_electron_builder_binaries_mirror',
  'npm_config_user_agent',
  'npm_execpath',
  'npm_lifecycle_event',
  'npm_package_config_electron_builder_binaries_custom_dir',
  'npm_package_config_electron_builder_binaries_mirror',
  'npm_package_json',
].toSorted();

/**
 * The places a variable is read by a name that is held or built, not written out. Each takes its name from the lists above or, for the six template ones, from the mirror family
 * of @electron/get (artifact-utils.js: `ELECTRON_<MIRROR|CUSTOM_DIR|CUSTOM_FILENAME|CUSTOM_VERSION|NIGHTLY_MIRROR>`, `npm_config_electron_<...>` in three spellings, `NPM_CONFIG_ELECTRON_<...>`,
 * `npm_package_config_electron_<...>`), all read by the same code in the same environment as the cache check.
 */
const REVIEWED_DYNAMIC_READS = [
  'process.env[`ELECTRON_${snakeName.toUpperCase()}`]',
  'process.env[`NPM_CONFIG_ELECTRON_${snakeName.toUpperCase()}`]',
  'process.env[`npm_config_electron_${name.toLowerCase()}`]',
  'process.env[`npm_config_electron_${snakeName}`]',
  'process.env[`npm_package_config_electron_${name}`]',
  'process.env[`npm_package_config_electron_${snakeName.toLowerCase()}`]',
  'process.env[envKey]',
  'process.env[envName]',
  'process.env[envVarName]',
  'process.env[envVarName]',
  'process.env[envVarName]',
  'process.env[extraEnvName]',
  'process.env[key]',
  'process.env[key]',
  'process.env[name]',
  'process.env[name]',
  'process.env[varName]',
].toSorted();

describe('where the packager looks, from its own code', () => {
  it('is Electron\'s zip in @electron/get\'s cache under the folder its URL names, and the builder archives in electron-builder\'s cache', async () => {
    const caches = await packagerCaches({ app: APP, env: {} });
    assert.equal(path.basename(caches.electron.file), 'electron-v45.3.4-win32-x64.zip');
    assert.match(path.basename(path.dirname(caches.electron.file)), /^[0-9a-f]{64}$/, 'the folder is a SHA-256 of the URL\'s folder');
    assert.equal(caches.electron.sha256, config.ELECTRON_CHECKSUMS['electron-v45.3.4-win32-x64.zip']);
    assert.ok(path.isAbsolute(caches.builderCacheDir));
    assert.deepEqual(caches.archives, BUILDER_ARCHIVES);
  });

  it('is where an independent reading puts them: the SHA-256 of the download folder\'s URL under the electron cache, and the builder cache under the same root as the packager\'s own', async () => {
    const names = ['ELECTRON_BUILDER_CACHE', 'ELECTRON_MIRROR', 'ELECTRON_CUSTOM_DIR', 'ELECTRON_CUSTOM_FILENAME', 'ELECTRON_CUSTOM_VERSION', 'npm_config_electron_mirror', 'NPM_CONFIG_ELECTRON_MIRROR'];
    const before = Object.fromEntries(names.map((n) => [n, process.env[n]]));
    for (const n of names) delete process.env[n];
    try {
      const root = process.platform === 'win32' ? (process.env.LOCALAPPDATA ?? path.join(homedir(), 'AppData', 'Local')) : (process.env.XDG_CACHE_HOME ?? path.join(homedir(), '.cache'));
      const folder = createHash('sha256').update('https://github.com/electron/electron/releases/download/v45.3.4').digest('hex');
      const caches = await packagerCaches({ app: APP });
      assert.equal(caches.electron.file, process.platform === 'win32' ? path.join(root, 'electron', 'Cache', folder, 'electron-v45.3.4-win32-x64.zip') : path.join(root, 'electron', folder, 'electron-v45.3.4-win32-x64.zip'));
      assert.equal(caches.builderCacheDir, process.platform === 'win32' ? path.join(root, 'electron-builder', 'Cache') : path.join(root, 'electron-builder'));
    } finally {
      for (const [n, v] of Object.entries(before)) if (v !== undefined) process.env[n] = v;
    }
  });

  it('follows ELECTRON_BUILDER_CACHE the way the packager does', async () => {
    const before = process.env.ELECTRON_BUILDER_CACHE;
    process.env.ELECTRON_BUILDER_CACHE = path.join(dir, 'elsewhere');
    try {
      assert.equal((await packagerCaches({ app: APP, env: process.env })).builderCacheDir, path.join(dir, 'elsewhere'));
    } finally {
      if (before === undefined) delete process.env.ELECTRON_BUILDER_CACHE;
      else process.env.ELECTRON_BUILDER_CACHE = before;
    }
  });
});

describe('the files and hashes it expects are the packager\'s and Electron\'s own', () => {
  const libDir = path.dirname(createRequire(createRequire(path.join(APP, 'package.json')).resolve('electron-builder/package.json')).resolve('app-builder-lib/package.json'));
  const source = (...parts) => readFileSync(path.join(libDir, 'out', ...parts), 'utf8');

  it('pins Electron\'s zips (Windows x64, Linux x64, Linux arm64) to the hashes in the installed Electron package (the finding\'s table), in the configuration the packager reads', () => {
    const published = JSON.parse(readFileSync(createRequire(path.join(APP, 'package.json')).resolve('electron/checksums.json'), 'utf8'));
    assert.equal(published['electron-v45.3.4-win32-x64.zip'], 'b177908b5c48dad990612d7861fc8f03f8c06be0ca3351383a83cc11dd8e9144');
    const names = ['electron-v45.3.4-win32-x64.zip', 'electron-v45.3.4-linux-x64.zip', 'electron-v45.3.4-linux-arm64.zip'];
    assert.deepEqual(config.ELECTRON_CHECKSUMS, Object.fromEntries(names.map((name) => [name, published[name]])));
    assert.deepEqual(config.createConfig({ version: '1.0.0' }).electronDownload, { checksums: config.ELECTRON_CHECKSUMS });
  });

  it('lists the archives the packager fetches for the 7-Zip and the legacy NSIS toolset, each with its hash as the packager holds it', () => {
    assert.deepEqual(BUILDER_ARCHIVES.map((a) => [a.release, a.file]), [
      ['7zip@1.0.0', '7zip-win-x64.tar.gz'],
      ['nsis-3.0.4.1', 'nsis-3.0.4.1.7z'],
      ['nsis-resources-3.4.1', 'nsis-resources-3.4.1.7z'],
    ]);
    const held = source('toolsets', '7zip.js') + source('toolsets', 'windows.js');
    for (const a of BUILDER_ARCHIVES) assert.ok(held.includes(a.sha256), `${a.file}: ${a.sha256}`);
    assert.ok(held.includes('"nsis-3.0.4.1.7z"') && held.includes('"nsis-resources-3.4.1.7z"'));
  });

  it('keeps the packager\'s own place for an archive, `<cache>/<release>/<file>`, that it checks before it downloads', () => {
    const text = source('util', 'electronGet.js');
    assert.ok(text.includes('const archiveCachePath = path.join(getCacheDirectory({ allowEnvVarOverride: true }), releaseName, filenameWithExt);'));
    assert.ok(text.includes('archiveCachePath') && text.includes('resolveFromArchiveCache(archiveCachePath, label, expectedChecksum)'));
  });

  it('uses the variables that name a local copy: the 7-Zip file and the two NSIS folders', () => {
    for (const a of BUILDER_ARCHIVES) assert.ok((source('toolsets', '7zip.js') + source('toolsets', 'windows.js')).includes(a.env), a.env);
  });
});

// ── The Linux package (Task 231) ─────────────────────────────────────────────────────────────────────────────────────────────────────

describe('what a Linux build downloads: the files and hashes are the packager\'s own', () => {
  const libDir = path.dirname(createRequire(createRequire(path.join(APP, 'package.json')).resolve('electron-builder/package.json')).resolve('app-builder-lib/package.json'));
  const source = (...parts) => readFileSync(path.join(libDir, 'out', ...parts), 'utf8');

  it('lists, for each architecture of the host, the 7-Zip archive and fpm\'s, each with the hash the packager holds (toolsets/7zip.js and toolsets/linux.js)', () => {
    assert.deepEqual(Object.keys(LINUX_ARCHIVES).toSorted(), ['arm64', 'x64']);
    assert.deepEqual(LINUX_ARCHIVES.x64.map((a) => [a.release, a.file]), [['7zip@1.0.0', '7zip-linux-x64.tar.gz'], ['fpm@2.1.4', 'fpm-1.17.0-ruby-3.4.3-linux-amd64.7z']]);
    assert.deepEqual(LINUX_ARCHIVES.arm64.map((a) => [a.release, a.file]), [['7zip@1.0.0', '7zip-linux-arm64.tar.gz'], ['fpm@2.1.4', 'fpm-1.17.0-ruby-3.4.3-linux-arm64v8.7z']]);
    const sevenZip = source('toolsets', '7zip.js');
    const linux = source('toolsets', 'linux.js');
    for (const archive of Object.values(LINUX_ARCHIVES).flat()) {
      const held = archive.label === 'fpm' ? linux : sevenZip;
      assert.ok(held.includes(`"${archive.file}": "${archive.sha256}"`), `${archive.file}: ${archive.sha256}`);
    }
    assert.ok(linux.includes('getBinFromUrl)("fpm@2.1.4", filename, fpmChecksums[filename])'), 'fpm comes from release fpm@2.1.4');
    assert.ok(source('toolsets', '7zip.js').includes('releaseName: `7zip@1.0.0`'), 'and the 7-Zip from 7zip@1.0.0');
  });

  it('are the finding\'s hashes (§8.2)', () => {
    const finding = readFileSync(path.join(ROOT, 'docs', 'superpowers', 'specs', '2026-11-17-desktop-tools-finding.md'), 'utf8');
    for (const archive of Object.values(LINUX_ARCHIVES).flat()) assert.ok(finding.includes(archive.sha256), archive.file);
  });

  it('picks them by the HOST\'s architecture (process.arch), not by the package\'s: the packager reads no target for them', () => {
    const linux = source('toolsets', 'linux.js');
    assert.match(linux, /if \(process\.platform === "linux"\) \{\s+if \(process\.arch == "x64"\) \{\s+return "fpm-1\.17\.0-ruby-3\.4\.3-linux-amd64\.7z";\s+\}\s+else if \(process\.arch === "arm64"\) \{\s+return "fpm-1\.17\.0-ruby-3\.4\.3-linux-arm64v8\.7z";/);
    assert.match(source('toolsets', '7zip.js'), /if \(arch === "arm64"\) \{\s+return "7zip-linux-arm64\.tar\.gz";\s+\}\s+if \(arch === "ia32"\) \{\s+return "7zip-linux-ia32\.tar\.gz";\s+\}\s+return "7zip-linux-x64\.tar\.gz";/);
  });

  it('keeps fpm where the packager keeps an archive: <cache>/<release>/<file> (the release is the last folder of its URL)', () => {
    const binDownload = source('binDownload.js');
    assert.ok(binDownload.includes('const releaseName = path.basename(overrideUrl);'));
    assert.ok(binDownload.includes('url = `${baseUrl}${middleUrl}/${filenameWithExt}`;'));
  });

  it('removes from the packager every variable the packager numbers a build by, and the list is the packager\'s own: the first of these six that is set becomes the .deb\'s iteration', () => {
    const appInfo = source('appInfo.js');
    const chain = /const buildNumberEnvs = ([^;]+);/.exec(appInfo)?.[1] ?? '';
    const named = [...chain.matchAll(/process\.env\.([A-Z_]+)/g)].map((m) => m[1]);
    assert.deepEqual(BUILD_NUMBER_VARIABLES, named, 'the six, in the packager\'s own order');
    assert.ok(source('targets', 'FpmTarget.js').includes('(0, builder_util_1.use)(appInfo.buildNumber, it => args.push("--iteration",'), 'which fpm turns into the iteration');
    assert.deepEqual(
      REVIEWED_VARIABLES.filter((name) => /BUILD_?NUM|BUILDNUMBER|PIPELINE_IID/.test(name)),
      BUILD_NUMBER_VARIABLES.toSorted(),
      'no other variable of the inventory numbers a build',
    );
  });
});

describe('where the packager looks for a Linux build', () => {
  it('is Electron\'s zip for the TARGET (linux x64 or arm64) in @electron/get\'s cache, and the archives of the HOST\'s architecture', async () => {
    const x64 = await packagerCaches({ app: APP, target: 'linux', arch: 'x64', hostArch: 'x64' });
    assert.equal(path.basename(x64.electron.file), 'electron-v45.3.4-linux-x64.zip');
    assert.equal(x64.electron.label, 'Electron 45.3.4 for Linux x64');
    assert.equal(x64.electron.sha256, config.ELECTRON_CHECKSUMS['electron-v45.3.4-linux-x64.zip']);
    assert.deepEqual(x64.archives, LINUX_ARCHIVES.x64);
    const arm64 = await packagerCaches({ app: APP, target: 'linux', arch: 'arm64', hostArch: 'x64' });
    assert.equal(path.basename(arm64.electron.file), 'electron-v45.3.4-linux-arm64.zip');
    assert.equal(arm64.electron.sha256, config.ELECTRON_CHECKSUMS['electron-v45.3.4-linux-arm64.zip']);
    assert.deepEqual(arm64.archives, LINUX_ARCHIVES.x64, 'a package for arm64 made on x64 uses the x64 host\'s fpm');
    assert.equal(path.dirname(arm64.electron.file), path.dirname(x64.electron.file), 'one download folder for every file of the release');
    assert.deepEqual((await packagerCaches({ app: APP, target: 'linux', arch: 'arm64', hostArch: 'arm64' })).archives, LINUX_ARCHIVES.arm64);
    assert.equal(x64.builderCacheDir, (await packagerCaches({ app: APP })).builderCacheDir);
  });

  it('is Windows\' as it was when no target is named', async () => {
    const win = await packagerCaches({ app: APP });
    assert.equal(path.basename(win.electron.file), 'electron-v45.3.4-win32-x64.zip');
    assert.deepEqual(win.archives, BUILDER_ARCHIVES);
  });
});

describe('the check of the packager\'s caches for a .deb', () => {
  const x64 = LINUX_ARCHIVES.x64.map((a) => ({ ...a, sha256: sha(`content of ${a.file}`) }));
  const electronLinux = { label: 'Electron 45.3.4 for Linux x64', sha256: sha('electron zip') };
  /** A cache that has Electron's Linux zip and both archives of the host. */
  function fillLinux() {
    const electronFile = path.join(dir, 'electron-cache', 'abc123', 'electron-v45.3.4-linux-x64.zip');
    const builderCacheDir = path.join(dir, 'builder-cache');
    put(electronFile, 'electron zip');
    for (const a of x64) put(path.join(builderCacheDir, a.release, a.file), `content of ${a.file}`);
    return { electron: { ...electronLinux, file: electronFile }, builderCacheDir, archives: x64 };
  }

  it('finds nothing missing when Electron\'s zip, 7-Zip and fpm are there, and wants Electron\'s zip alone for --dir', async () => {
    const caches = fillLinux();
    assert.deepEqual(await missingDownloads({ ...caches, full: true, env: {}, fpm: true }), []);
    for (const a of x64) rmSync(path.join(caches.builderCacheDir, a.release), { recursive: true });
    assert.deepEqual(await missingDownloads({ ...caches, full: false, env: {}, fpm: true }), []);
    const missing = await missingDownloads({ ...caches, full: true, env: {}, fpm: true });
    assert.deepEqual(missing.map((m) => [m.label, m.file]), x64.map((a) => [a.label, path.join(caches.builderCacheDir, a.release, a.file)]));
  });

  it('names fpm at <cache>/fpm@2.1.4/<file> when it alone is missing, and a file that is there but is not the one expected', async () => {
    const caches = fillLinux();
    const fpm = x64.find((a) => a.label === 'fpm');
    rmSync(path.join(caches.builderCacheDir, fpm.release, fpm.file));
    let missing = await missingDownloads({ ...caches, full: true, env: {}, fpm: true });
    assert.deepEqual(missing.map((m) => [m.label, m.file, m.why]), [['fpm', path.join(caches.builderCacheDir, 'fpm@2.1.4', fpm.file), 'is not there']]);
    writeFileSync(path.join(caches.builderCacheDir, fpm.release, fpm.file), 'a truncated download');
    missing = await missingDownloads({ ...caches, full: true, env: {}, fpm: true });
    assert.match(missing[0].why, /is not the file expected \(its SHA-256 differs\)/);
  });

  it('stops a package build, as the redirect variables do, when a variable replaces fpm: CUSTOM_FPM_PATH (not blank) or USE_SYSTEM_FPM=true; the message says to unset it or use --fetch', async () => {
    const caches = fillLinux();
    for (const env of [{ CUSTOM_FPM_PATH: '/opt/fpm/fpm' }, { USE_SYSTEM_FPM: 'true' }]) {
      const missing = await missingDownloads({ ...caches, full: true, env, fpm: true });
      assert.equal(missing.length, 1, JSON.stringify(env));
      assert.equal(missing[0].kind, 'unjudged');
      assert.match(missing[0].why, new RegExp(`${Object.keys(env)[0]} is set: .*cannot say what it would fetch; unset it, or use --fetch`));
      assert.doesNotMatch(fetchAdvice(missing, { dirOnly: false, target: 'linux', arch: 'x64' }), /Fetch what is missing/);
    }
    for (const env of [{ CUSTOM_FPM_PATH: '' }, { CUSTOM_FPM_PATH: '   ' }, { USE_SYSTEM_FPM: 'false' }, { USE_SYSTEM_FPM: '1' }, { USE_SYSTEM_FPM: 'TRUE' }]) {
      assert.deepEqual(await missingDownloads({ ...caches, full: true, env, fpm: true }), [], `${JSON.stringify(env)} the packager reads as not set`);
    }
  });

  it('does not stop --dir for a variable that replaces fpm (no fpm runs), nor a Windows build (the variables are the Linux package\'s)', async () => {
    const caches = fillLinux();
    assert.deepEqual(await missingDownloads({ ...caches, full: false, env: { CUSTOM_FPM_PATH: '/x', USE_SYSTEM_FPM: 'true' }, fpm: true }), []);
    assert.deepEqual(redirectingVariables({ CUSTOM_FPM_PATH: '/x', USE_SYSTEM_FPM: 'true' }), []);
    assert.deepEqual(redirectingVariables({ CUSTOM_FPM_PATH: '/x', USE_SYSTEM_FPM: 'true' }, { fpm: true }), ['CUSTOM_FPM_PATH', 'USE_SYSTEM_FPM']);
  });

  it('still stops on the redirect variables for a Linux build, and honours the 7-Zip local copy the Windows build honours', async () => {
    const caches = fillLinux();
    const missing = await missingDownloads({ ...caches, full: true, env: { ELECTRON_BUILDER_BINARIES_CUSTOM_DIR: 'x' }, fpm: true });
    assert.equal(missing[0].kind, 'unjudged');
    const sevenZip = x64.find((a) => a.label === '7-Zip');
    rmSync(path.join(caches.builderCacheDir, sevenZip.release), { recursive: true });
    const local = path.join(dir, 'local-7za');
    writeFileSync(local, 'x');
    assert.deepEqual(await missingDownloads({ ...caches, full: true, env: { ELECTRON_BUILDER_7ZIP_PATH: local }, fpm: true }), []);
  });

  it('puts the target and the architecture into the command that fetches, and --from as it was given', () => {
    const missing = [{ label: 'fpm', file: '/c/fpm.7z', why: 'is not there' }];
    assert.match(fetchAdvice(missing, { dirOnly: false, target: 'linux', arch: 'x64' }), /with: corepack pnpm build:desktop --target=linux --arch=x64 --fetch \(/);
    assert.match(fetchAdvice(missing, { dirOnly: true, target: 'linux', arch: 'arm64', from: '/srv/aim-arm64' }), /with: corepack pnpm build:desktop --target=linux --arch=arm64 --dir --from=\/srv\/aim-arm64 --fetch \(/);
    assert.match(fetchAdvice(missing, { dirOnly: false }), /with: corepack pnpm build:desktop --fetch \(/, 'the Windows command is as it was');
  });
});

describe('the --fetch argument for Linux', () => {
  it('is off by default and with --from carries it on: {dirOnly, target, arch, fetch, from}', () => {
    assert.deepEqual(parseArgs(['--target=linux', '--fetch']), { dirOnly: false, target: 'linux', arch: 'x64', fetch: true });
    assert.deepEqual(parseArgs(['--target=linux', '--arch=arm64', '--from=/f']), { dirOnly: false, target: 'linux', arch: 'arm64', fetch: false, from: path.resolve('/f') });
  });
});
