// Tests for what scripts/build-desktop.mjs lets the packager download (Task 221, fix round 1): nothing unless the build is told (`--fetch`). Without it the script checks the
// packager's caches first and stops, before any slow step, naming what is missing and the command that fetches it. The check is a function tested against cache folders built here;
// the files and hashes it expects are pinned against the packager's own source and the installed Electron package. Nothing here downloads or runs the packager.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { BUILDER_ARCHIVES, CONFIG_FILE, buildDesktop, fetchAdvice, missingDownloads, packagerCaches, parseArgs } from './build-desktop.mjs';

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

  it('does not look for an archive its own variable names a local copy of', async () => {
    const caches = fillCaches();
    for (const a of archives) rmSync(path.join(caches.builderCacheDir, a.release), { recursive: true });
    const local = path.join(dir, 'local');
    mkdirSync(local);
    const env = { ELECTRON_BUILDER_7ZIP_PATH: local, ELECTRON_BUILDER_NSIS_DIR: local };
    const missing = await missingDownloads({ ...caches, full: true, env });
    assert.deepEqual(missing.map((m) => m.label), ['NSIS resources'], 'a variable naming nothing that exists does not count either');
    assert.deepEqual((await missingDownloads({ ...caches, full: true, env: { ...env, ELECTRON_BUILDER_7ZIP_PATH: path.join(dir, 'gone') } })).map((m) => m.label), ['7-Zip', 'NSIS resources']);
  });

  it('cannot look in the right place when the packager is pointed at another release folder or URL, and says so', async () => {
    const caches = fillCaches();
    for (const name of ['ELECTRON_BUILDER_BINARIES_CUSTOM_DIR', 'npm_config_electron_builder_binaries_custom_dir', 'ELECTRON_BUILDER_BINARIES_DOWNLOAD_OVERRIDE_URL']) {
      const missing = await missingDownloads({ ...caches, full: true, env: { [name]: 'somewhere' } });
      assert.equal(missing.length, 1, name);
      assert.match(missing[0].why, new RegExp(`${name}.*cannot check`), name);
    }
    assert.deepEqual(await missingDownloads({ ...caches, full: false, env: { ELECTRON_BUILDER_BINARIES_CUSTOM_DIR: 'x' } }), [], 'the unpacked app fetches no builder program');
  });
});

describe('the advice', () => {
  it('lists each missing file with where the packager looks, and the command that fetches (with --dir for the unpacked app)', () => {
    const missing = [{ label: 'Electron 45.3.4 for Windows x64', file: 'C:/cache/e.zip', why: 'is not there' }];
    const text = fetchAdvice(missing, { dirOnly: true });
    assert.match(text, /would have to download programs, and this build was not told it may \(no --fetch\)/);
    assert.match(text, /- Electron 45\.3\.4 for Windows x64: C:\/cache\/e\.zip is not there/);
    assert.match(text, /corepack pnpm build:desktop --dir --fetch/);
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

describe('where the packager looks, from its own code', () => {
  it('is Electron\'s zip in @electron/get\'s cache under the folder its URL names, and the builder archives in electron-builder\'s cache', async () => {
    const caches = await packagerCaches({ app: APP, env: {} });
    assert.equal(path.basename(caches.electron.file), 'electron-v45.3.4-win32-x64.zip');
    assert.match(path.basename(path.dirname(caches.electron.file)), /^[0-9a-f]{64}$/, 'the folder is a SHA-256 of the URL\'s folder');
    assert.equal(caches.electron.sha256, config.ELECTRON_CHECKSUMS['electron-v45.3.4-win32-x64.zip']);
    assert.ok(path.isAbsolute(caches.builderCacheDir));
    assert.deepEqual(caches.archives, BUILDER_ARCHIVES);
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

  it('pins Electron\'s zip to the hash in the installed Electron package (the finding\'s table), in the configuration the packager reads', () => {
    const published = JSON.parse(readFileSync(createRequire(path.join(APP, 'package.json')).resolve('electron/checksums.json'), 'utf8'));
    assert.equal(published['electron-v45.3.4-win32-x64.zip'], 'b177908b5c48dad990612d7861fc8f03f8c06be0ca3351383a83cc11dd8e9144');
    assert.deepEqual(config.ELECTRON_CHECKSUMS, { 'electron-v45.3.4-win32-x64.zip': published['electron-v45.3.4-win32-x64.zip'] });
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
