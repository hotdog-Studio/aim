// Tests for scripts/build-app.mjs (Task 191): the commands it runs, the layout of the folder it assembles from a stand-in repo, that it
// copies instead of linking (a junction in Next's standalone output becomes a real folder; a link left anywhere fails the build), the
// helper only where the platform has one, and the pruning of better-sqlite3's build leftovers. The commands themselves are a fake runner:
// the real build runs in scripts/preflight-native.mjs. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
import { URL } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { assertBundledCli, assertBundledHeif, assertSafeOut, buildApp, buildCommands, checkLockedVersions, copyTools, findLinks, LINK_MIN_BYTES, flattenStore, pruneSqliteBuild, realRun, removeBinFolders, versionOf } from './build-app.mjs';

let dir;
let root;
let out;

/** Writes `text` to `file`, making its folders. */
function put(file, text = 'x') {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** Files that belong to a developer's checkout, not to a build folder. */
const SECRET_FILES = ['.env', '.env.local', '.env.production', 'next-debug.log'];

/** Writes a package folder with its package.json and an index.js that exports its name and version. */
function putPackage(folder, name, version) {
  put(path.join(folder, 'package.json'), JSON.stringify({ name, version }));
  put(path.join(folder, 'index.js'), `module.exports = '${name}@${version}';`);
}

/** A junction (a symlink off Windows) to `target`; Windows needs an absolute target, as pnpm and Next make them. */
function link(target, at) {
  mkdirSync(path.dirname(at), { recursive: true });
  symlinkSync(target, at, 'junction');
}

/**
 * What Next leaves in .next/standalone with pnpm: the server, a virtual store whose packages find their dependencies as links beside
 * them (next -> @swc/helpers), pnpm's hoisting folder, the app's own link to next and the hashed external better-sqlite3.
 */
function makeStandalone(standalone) {
  put(path.join(standalone, 'apps', 'web', 'server.js'), '// server');
  // What a developer's checkout may leave in the standalone output; none of it may reach the build folder.
  for (const name of SECRET_FILES) put(path.join(standalone, 'apps', 'web', name), 'SECRET=1');
  const store = path.join(standalone, 'node_modules', '.pnpm');
  const modulesOf = (id) => path.join(store, id, 'node_modules');
  putPackage(path.join(modulesOf('next@1'), 'next'), 'next', '1.0.0');
  putPackage(path.join(modulesOf('@swc+helpers@2'), '@swc', 'helpers'), '@swc/helpers', '2.0.0');
  putPackage(path.join(modulesOf('better-sqlite3@3'), 'better-sqlite3'), 'better-sqlite3', '3.0.0');
  link(path.join(modulesOf('@swc+helpers@2'), '@swc', 'helpers'), path.join(modulesOf('next@1'), '@swc', 'helpers'));
  link(path.join(modulesOf('next@1'), 'next'), path.join(store, 'node_modules', 'next'));
  link(path.join(modulesOf('next@1'), 'next'), path.join(standalone, 'apps', 'web', 'node_modules', 'next'));
  link(path.join(modulesOf('better-sqlite3@3'), 'better-sqlite3'), path.join(standalone, 'apps', 'web', '.next', 'node_modules', 'better-sqlite3-abc'));
}

/** A stand-in repo: what the web build and the start script leave for build-app to collect. */
function makeRepo() {
  put(path.join(root, 'package.json'), JSON.stringify({ name: 'aim', version: '9.9.9' }));
  put(path.join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\npackages:\n  'better-sqlite3@12.0.0': {}\n  '@immich/cli@3.3.5': {}\n  'libheif-js@1.23.5': {}\n");
  put(path.join(root, 'scripts', 'start.mjs'), '// supervisor');
  put(path.join(root, 'scripts', 'web-entry.mjs'), '// web entry');
  makeStandalone(path.join(root, 'apps', 'web', '.next', 'standalone'));
  put(path.join(root, 'apps', 'web', '.next', 'static', 'chunks', 'a.js'), '// chunk');
  put(path.join(root, 'apps', 'web', 'public', 'icon.svg'), '<svg/>');
}

/** The Immich CLI as a deploy leaves it: the package, its bin entry (beside package.json) and a version the lockfile lists. */
function putBundledCli(modules) {
  const folder = path.join(modules, '@immich', 'cli');
  put(path.join(folder, 'package.json'), JSON.stringify({ name: '@immich/cli', version: '3.3.5', bin: { immich: './bin/immich' } }));
  put(path.join(folder, 'bin', 'immich'), '// cli');
  return folder;
}

/** The built-in HEIC decoder as a build leaves it: the child beside main.mjs and libheif-js with its factory and its .wasm in the deployed node_modules. */
function putBundledHeif(target) {
  put(path.join(target, 'dist', 'heif-wasm-child.mjs'), '// child');
  const folder = path.join(target, 'node_modules', 'libheif-js');
  put(path.join(folder, 'package.json'), JSON.stringify({ name: 'libheif-js', version: '1.23.5', main: 'index.js' }));
  put(path.join(folder, 'libheif-wasm', 'libheif.js'), 'module.exports = function factory() {};');
  put(path.join(folder, 'libheif-wasm', 'libheif.wasm'), 'WASM');
}

/** A runner that records its commands and, for the deploy, writes what pnpm would: the bundle and a compiled better-sqlite3 with build leftovers. */
function fakeRun(calls, { afterDeploy, withoutCli, withoutHeif } = {}) {
  return async (argv, { cwd, env }) => {
    calls.push({ argv, cwd, env });
    if (argv.includes('deploy')) {
      const target = path.resolve(cwd, argv.at(-1));
      put(path.join(target, 'dist', 'main.mjs'), '// worker');
      putPackage(path.join(target, 'node_modules', 'better-sqlite3'), 'better-sqlite3', '12.0.0');
      const build = path.join(target, 'node_modules', 'better-sqlite3', 'build');
      put(path.join(build, 'Release', 'better_sqlite3.node'), 'binary');
      put(path.join(build, 'Release', 'obj', 'sqlite3.o'), 'object');
      put(path.join(build, 'Makefile'), 'makefile');
      if (!withoutCli) putBundledCli(path.join(target, 'node_modules'));
      if (!withoutHeif) putBundledHeif(target);
      afterDeploy?.(target);
    }
    return 0;
  };
}

const helperCalls = [];
const fakeHelper = (options) => {
  helperCalls.push(options);
  if (options.platform === 'win32') put(options.out, 'MZ');
  return Promise.resolve({ built: options.platform === 'win32' });
};

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'aim-build-app-'));
  root = path.join(dir, 'repo');
  out = path.join(dir, 'repo', 'dist', 'aim');
  helperCalls.length = 0;
  makeRepo();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe('buildCommands', () => {
  it('builds the web with the version, builds the worker, and deploys it with the hoisted linker', () => {
    assert.deepEqual(buildCommands({ version: '1.2.3', deployTarget: path.join('dist', 'aim', 'worker') }), [
      { argv: ['corepack', 'pnpm', '--filter', '@aim/web', 'build'], env: { NEXT_PUBLIC_APP_VERSION: '1.2.3', NEXT_TELEMETRY_DISABLED: '1' } },
      { argv: ['corepack', 'pnpm', '--filter', '@aim/worker', 'build'], env: {} },
      {
        argv: [
          'corepack',
          'pnpm',
          '--config.inject-workspace-packages=true',
          '--config.node-linker=hoisted',
          '--filter',
          '@aim/worker',
          'deploy',
          '--prod',
          path.join('dist', 'aim', 'worker'),
        ],
        env: {},
      },
    ]);
  });
});

describe('versionOf', () => {
  it('reads the version of the root package.json', () => {
    assert.equal(versionOf(root), '9.9.9');
  });

  it('refuses a package.json without one', () => {
    put(path.join(root, 'package.json'), '{"name":"aim"}');
    assert.throws(() => versionOf(root), /has no version/);
  });
});

describe('buildApp', () => {
  for (const platform of ['linux', 'win32']) {
    it(`assembles worker, web, start.mjs, web-entry.mjs and VERSION for ${platform}`, async () => {
      const calls = [];
      await buildApp({ root, out, platform, run: fakeRun(calls), buildHelper: fakeHelper, log: () => undefined });

      assert.deepEqual(
        calls.map((c) => c.argv.slice(1, 4)),
        [
          ['pnpm', '--filter', '@aim/web'],
          ['pnpm', '--filter', '@aim/worker'],
          ['pnpm', '--config.inject-workspace-packages=true', '--config.node-linker=hoisted'],
        ],
      );
      assert.ok(calls.every((c) => c.cwd === root));
      assert.equal(calls[0].env.NEXT_PUBLIC_APP_VERSION, '9.9.9');
      assert.equal(calls[2].argv.at(-1), path.join('dist', 'aim', 'worker'));

      assert.equal(readFileSync(path.join(out, 'worker', 'dist', 'main.mjs'), 'utf8'), '// worker');
      assert.equal(readFileSync(path.join(out, 'web', 'apps', 'web', 'server.js'), 'utf8'), '// server');
      assert.equal(readFileSync(path.join(out, 'web', 'apps', 'web', '.next', 'static', 'chunks', 'a.js'), 'utf8'), '// chunk');
      assert.equal(readFileSync(path.join(out, 'web', 'apps', 'web', 'public', 'icon.svg'), 'utf8'), '<svg/>');
      assert.equal(readFileSync(path.join(out, 'start.mjs'), 'utf8'), '// supervisor');
      assert.equal(readFileSync(path.join(out, 'web-entry.mjs'), 'utf8'), '// web entry', 'the web is started as web-entry.mjs beside start.mjs');
      assert.equal(readFileSync(path.join(out, 'VERSION'), 'utf8'), '9.9.9\n');
    });
  }

  it('asks for the helper at helper/aim-helper.exe, and has one only where the platform builds it', async () => {
    await buildApp({ root, out, platform: 'win32', run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined });
    assert.deepEqual(helperCalls, [{ platform: 'win32', out: path.join(out, 'helper', 'aim-helper.exe') }]);
    assert.ok(existsSync(path.join(out, 'helper', 'aim-helper.exe')));

    await buildApp({ root, out, platform: 'linux', run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined });
    assert.equal(helperCalls.at(-1)?.platform, 'linux');
    assert.equal(existsSync(path.join(out, 'helper')), false);
  });

  it('builds no helper off Windows when the real helper builder is used', async () => {
    await buildApp({ root, out, platform: 'linux', run: fakeRun([]), log: () => undefined });
    assert.equal(existsSync(path.join(out, 'helper')), false);
  });

  it('copies the standalone output without a link: a flat node_modules where every package finds its dependencies', async () => {
    await buildApp({ root, out, platform: 'linux', run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined });
    const web = path.join(out, 'web');
    assert.deepEqual(findLinks(out), []);
    for (const name of SECRET_FILES) assert.equal(existsSync(path.join(web, 'apps', 'web', name)), false, name);
    assert.equal(existsSync(path.join(web, 'node_modules', '.pnpm')), false);
    assert.equal(existsSync(path.join(web, 'apps', 'web', 'node_modules', 'next')), false, 'the app folder keeps no second copy of next');
    // The server finds next, and next finds its dependency, the way Node resolves them from the folders they now sit in.
    const fromServer = createRequire(path.join(web, 'apps', 'web', 'server.js'));
    assert.equal(fromServer('next'), 'next@1.0.0');
    const fromNext = createRequire(fromServer.resolve('next'));
    assert.equal(fromNext('@swc/helpers'), '@swc/helpers@2.0.0');
    // The hashed external of the server bundle is a real folder of its own.
    const external = path.join(web, 'apps', 'web', '.next', 'node_modules', 'better-sqlite3-abc');
    assert.equal(lstatSync(external).isSymbolicLink(), false);
    assert.equal(createRequire(path.join(external, 'x.js'))('./index.js'), 'better-sqlite3@3.0.0');
  });

  it('fails when a package of the standalone store has two versions', async () => {
    const store = path.join(root, 'apps', 'web', '.next', 'standalone', 'node_modules', '.pnpm');
    putPackage(path.join(store, '@swc+helpers@9', 'node_modules', '@swc', 'helpers'), '@swc/helpers', '9.0.0');
    await assert.rejects(buildApp({ root, out, platform: 'linux', run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined }), /two versions of @swc\/helpers/);
  });

  it('fails when a link of the app folder names a package the store lacks', async () => {
    link(path.join(dir, 'elsewhere'), path.join(root, 'apps', 'web', '.next', 'standalone', 'apps', 'web', 'node_modules', 'ghost'));
    await assert.rejects(buildApp({ root, out, platform: 'linux', run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined }), /ghost is not in its virtual store/);
  });

  it('keeps of better-sqlite3 only the compiled module', async () => {
    await buildApp({ root, out, platform: 'linux', run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined });
    const build = path.join(out, 'worker', 'node_modules', 'better-sqlite3', 'build');
    assert.ok(existsSync(path.join(build, 'Release', 'better_sqlite3.node')));
    assert.equal(existsSync(path.join(build, 'Makefile')), false);
    assert.equal(existsSync(path.join(build, 'Release', 'obj')), false);
  });

  it('removes what an earlier build left in the folder', async () => {
    for (const name of ['VERSION', 'start.mjs', 'stale.txt']) put(path.join(out, name));
    await buildApp({ root, out, platform: 'linux', run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined });
    assert.equal(existsSync(path.join(out, 'stale.txt')), false);
  });

  it('removes the .bin folders of the worker, whose launchers are links on Linux, instead of failing on them', async () => {
    const run = fakeRun([], {
      afterDeploy: (target) => link(path.join(target, 'dist'), path.join(target, 'node_modules', '.bin', 'tool')),
    });
    await buildApp({ root, out, platform: 'linux', run, buildHelper: fakeHelper, log: () => undefined });
    assert.equal(existsSync(path.join(out, 'worker', 'node_modules', '.bin')), false);
    assert.deepEqual(findLinks(out), []);
  });

  it('fails when the deploy leaves a link in the worker folder', async () => {
    const run = fakeRun([], {
      afterDeploy: (target) => symlinkSync(path.join(target, 'node_modules', 'better-sqlite3'), path.join(target, 'node_modules', 'linked'), 'junction'),
    });
    await assert.rejects(buildApp({ root, out, platform: 'linux', run, buildHelper: fakeHelper, log: () => undefined }), /holds 1 link\(s\).*linked/);
  });

  it('stops at the first command that fails, naming it, and does not touch the folder', async () => {
    for (const name of ['VERSION', 'start.mjs', 'old.txt']) put(path.join(out, name));
    const run = (argv) => Promise.resolve(argv.includes('@aim/worker') && !argv.includes('deploy') ? 2 : 0);
    await assert.rejects(buildApp({ root, out, platform: 'linux', run, buildHelper: fakeHelper, log: () => undefined }), /corepack pnpm --filter @aim\/worker build exited with 2/);
    assert.ok(existsSync(path.join(out, 'old.txt')));
  });

  it('refuses a folder whose path would need quoting for cmd.exe on Windows, but not on Linux', async () => {
    const spaced = path.join(root, 'my build', 'aim');
    await assert.rejects(buildApp({ root, out: spaced, platform: 'win32', run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined }), /no space or shell character/);
    await buildApp({ root, out: spaced, platform: 'linux', run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined });
    assert.ok(existsSync(path.join(spaced, 'VERSION')));
  });

  it('is not stopped by a .next/lock file that a killed build left behind (Next ignores it itself)', async () => {
    put(path.join(root, 'apps', 'web', '.next', 'lock'));
    const calls = [];
    await buildApp({ root, out, platform: 'linux', run: fakeRun(calls), buildHelper: fakeHelper, log: () => undefined });
    assert.equal(calls.length, 3);
    assert.ok(existsSync(path.join(out, 'VERSION')));
  });

  it('fails when the web build left no server', async () => {
    rmSync(path.join(root, 'apps', 'web', '.next', 'standalone', 'apps', 'web', 'server.js'));
    await assert.rejects(buildApp({ root, out, platform: 'linux', run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined }), /left no .*server\.js/);
  });
});

describe('findLinks', () => {
  it('lists links and walks real folders', () => {
    put(path.join(dir, 'tree', 'a', 'file.txt'));
    mkdirSync(path.join(dir, 'tree', 'b'), { recursive: true });
    symlinkSync(path.join(dir, 'tree', 'a'), path.join(dir, 'tree', 'b', 'to-a'), 'junction');
    assert.deepEqual(findLinks(path.join(dir, 'tree')), [path.join(dir, 'tree', 'b', 'to-a')]);
  });
});

describe('flattenStore', () => {
  it('places each package once by name, scoped ones under their scope, and follows the links', () => {
    const store = path.join(dir, 'store');
    putPackage(path.join(store, 'a@1', 'node_modules', 'a'), 'a', '1.0.0');
    putPackage(path.join(store, 'b@1', 'node_modules', '@s', 'b'), '@s/b', '1.0.0');
    link(path.join(store, 'b@1', 'node_modules', '@s', 'b'), path.join(store, 'a@1', 'node_modules', '@s', 'b'));
    flattenStore(store, path.join(dir, 'flat'));
    assert.equal(readFileSync(path.join(dir, 'flat', 'a', 'index.js'), 'utf8'), "module.exports = 'a@1.0.0';");
    assert.equal(readFileSync(path.join(dir, 'flat', '@s', 'b', 'index.js'), 'utf8'), "module.exports = '@s/b@1.0.0';");
    assert.deepEqual(findLinks(path.join(dir, 'flat')), []);
  });
});

describe('assertSafeOut', () => {
  it('accepts a missing folder, an empty one and one an earlier build of this script left', () => {
    assert.doesNotThrow(() => assertSafeOut(root, path.join(dir, 'nowhere')));
    mkdirSync(path.join(dir, 'empty'));
    assert.doesNotThrow(() => assertSafeOut(root, path.join(dir, 'empty')));
    put(path.join(dir, 'earlier', 'VERSION'), '1.0.0\n');
    put(path.join(dir, 'earlier', 'start.mjs'), '// supervisor');
    put(path.join(dir, 'earlier', 'worker', 'dist', 'main.mjs'));
    assert.doesNotThrow(() => assertSafeOut(root, path.join(dir, 'earlier')));
  });

  it('refuses the repository root and a folder that holds it', () => {
    assert.throws(() => assertSafeOut(root, root), /repository/);
    assert.throws(() => assertSafeOut(root, path.join(root, 'dist', '..')), /repository/);
    assert.throws(() => assertSafeOut(root, dir), /repository/);
  });

  it('refuses a drive or filesystem root', () => {
    assert.throws(() => assertSafeOut(root, path.parse(root).root), /root of a drive/);
  });

  it('refuses a folder that has files and is not an earlier build, and a file', () => {
    put(path.join(dir, 'mine', 'notes.txt'));
    assert.throws(() => assertSafeOut(root, path.join(dir, 'mine')), /not empty/);
    put(path.join(dir, 'half', 'VERSION'), '1\n');
    assert.throws(() => assertSafeOut(root, path.join(dir, 'half')), /not empty/);
    put(path.join(dir, 'a-file'));
    assert.throws(() => assertSafeOut(root, path.join(dir, 'a-file')), /not a folder/);
  });

  it('is checked before anything is built', async () => {
    put(path.join(dir, 'mine', 'notes.txt'));
    const calls = [];
    await assert.rejects(buildApp({ root, out: path.join(dir, 'mine'), platform: 'linux', run: fakeRun(calls), buildHelper: fakeHelper, log: () => undefined }), /not empty/);
    assert.deepEqual(calls, []);
    assert.ok(existsSync(path.join(dir, 'mine', 'notes.txt')));
  });
});

describe('checkLockedVersions', () => {
  const lock = ["lockfileVersion: '9.0'", 'packages:', "  'a@1.0.0': {}", "  '@s/b@2.0.0': {}", '  c@3.0.0: {}', ''].join('\n');

  it('accepts packages the lockfile lists, scoped and nested ones included, and skips the workspace package', () => {
    const worker = path.join(dir, 'worker');
    putPackage(path.join(worker, 'node_modules', 'a'), 'a', '1.0.0');
    putPackage(path.join(worker, 'node_modules', '@s', 'b'), '@s/b', '2.0.0');
    putPackage(path.join(worker, 'node_modules', 'a', 'node_modules', 'c'), 'c', '3.0.0');
    putPackage(path.join(worker, 'node_modules', '@aim', 'core'), '@aim/core', '1.18.0');
    assert.doesNotThrow(() => checkLockedVersions(worker, lock));
  });

  it('fails naming a package at a version the lockfile does not list', () => {
    const worker = path.join(dir, 'worker');
    putPackage(path.join(worker, 'node_modules', 'a'), 'a', '1.0.1');
    assert.throws(() => checkLockedVersions(worker, lock), /a@1\.0\.1/);
  });

  it('fails for a nested package at an unlocked version', () => {
    const worker = path.join(dir, 'worker');
    putPackage(path.join(worker, 'node_modules', 'a'), 'a', '1.0.0');
    putPackage(path.join(worker, 'node_modules', 'a', 'node_modules', 'c'), 'c', '3.1.0');
    assert.throws(() => checkLockedVersions(worker, lock), /c@3\.1\.0/);
  });

  it('fails closed on a package folder without a readable package.json, naming it, and on one without a name or version', () => {
    const worker = path.join(dir, 'worker');
    putPackage(path.join(worker, 'node_modules', 'a'), 'a', '1.0.0');
    put(path.join(worker, 'node_modules', 'broken', 'package.json'), '{ not json');
    assert.throws(() => checkLockedVersions(worker, lock), /broken/);
    rmSync(path.join(worker, 'node_modules', 'broken'), { recursive: true });
    mkdirSync(path.join(worker, 'node_modules', 'empty'), { recursive: true });
    assert.throws(() => checkLockedVersions(worker, lock), /empty/);
    rmSync(path.join(worker, 'node_modules', 'empty'), { recursive: true });
    put(path.join(worker, 'node_modules', 'noname', 'package.json'), '{"main":"x.js"}');
    assert.throws(() => checkLockedVersions(worker, lock), /noname/);
  });

  it('fails closed on a nested folder without a readable package.json too', () => {
    const worker = path.join(dir, 'worker');
    putPackage(path.join(worker, 'node_modules', 'a'), 'a', '1.0.0');
    put(path.join(worker, 'node_modules', 'a', 'node_modules', 'deep', 'index.js'));
    assert.throws(() => checkLockedVersions(worker, lock), /deep/);
  });

  it('is part of the build, read from the root lockfile through an injected reader', async () => {
    const run = fakeRun([], { afterDeploy: (target) => putPackage(path.join(target, 'node_modules', 'zzz'), 'zzz', '2.0.0') });
    const base = { root, out, platform: 'linux', run, buildHelper: fakeHelper, log: () => undefined };
    const lockWith = (zzz) => `lockfileVersion: '9.0'\npackages:\n  'better-sqlite3@12.0.0': {}\n  '@immich/cli@3.3.5': {}\n  'libheif-js@1.23.5': {}\n  'zzz@${zzz}': {}\n`;
    await assert.rejects(buildApp({ ...base, readLock: () => lockWith('1.0.0') }), /zzz@2\.0\.0/);
    await buildApp({ ...base, readLock: () => lockWith('2.0.0') });
    assert.ok(existsSync(path.join(out, 'VERSION')));
  });
});

describe('the Immich CLI in the build folder (D74)', () => {
  it('is in the deployed worker where the worker finds it: worker/node_modules/@immich/cli, from the folder the bundle sits in', async () => {
    await buildApp({ root, out, platform: 'linux', run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined });
    const entry = path.join(out, 'worker', 'node_modules', '@immich', 'cli', 'bin', 'immich');
    assert.equal(readFileSync(entry, 'utf8'), '// cli');
    assert.equal(await assertBundledCli(path.join(out, 'worker')), entry);
  });

  it('fails the build, naming the folder, when the deploy leaves no Immich CLI', async () => {
    const run = fakeRun([], { withoutCli: true });
    await assert.rejects(buildApp({ root, out, platform: 'linux', run, buildHelper: fakeHelper, log: () => undefined }), /holds no Immich CLI/);
  });

  it('fails when the package is there without the entry its package.json names', async () => {
    const run = fakeRun([], { afterDeploy: (target) => rmSync(path.join(target, 'node_modules', '@immich', 'cli', 'bin'), { recursive: true }) });
    await assert.rejects(buildApp({ root, out, platform: 'linux', run, buildHelper: fakeHelper, log: () => undefined }), /holds no Immich CLI/);
  });

  it('does not take a copy from above the worker folder for the deployed one', async () => {
    putBundledCli(path.join(dir, 'node_modules'));
    const worker = path.join(dir, 'aim', 'worker');
    put(path.join(worker, 'dist', 'main.mjs'));
    await assert.rejects(assertBundledCli(worker), /holds no Immich CLI/);
  });
});

describe('the built-in HEIC decoder in the build folder (M6, worker2 m1)', () => {
  it('is in the deployed worker: the child beside main.mjs, libheif-js\'s factory and .wasm resolved from the folder the bundle sits in', async () => {
    await buildApp({ root, out, platform: 'win32', run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined });
    assert.equal(assertBundledHeif(path.join(out, 'worker')), path.join(out, 'worker', 'dist', 'heif-wasm-child.mjs'));
  });

  it('fails the build, naming the folder, when the worker build has no child (a tsup entry lost)', async () => {
    const run = fakeRun([], { afterDeploy: (target) => rmSync(path.join(target, 'dist', 'heif-wasm-child.mjs')) });
    await assert.rejects(buildApp({ root, out, platform: 'win32', run, buildHelper: fakeHelper, log: () => undefined }), /holds no heif-wasm-child\.mjs/);
  });

  it('fails when the deploy left no libheif-js, or left it without its .wasm', async () => {
    await assert.rejects(buildApp({ root, out, platform: 'win32', run: fakeRun([], { withoutHeif: true, afterDeploy: (target) => put(path.join(target, 'dist', 'heif-wasm-child.mjs'), '// child') }), buildHelper: fakeHelper, log: () => undefined }), /holds no libheif-js\/libheif-wasm\/libheif\.js/);
    const noWasm = fakeRun([], { afterDeploy: (target) => rmSync(path.join(target, 'node_modules', 'libheif-js', 'libheif-wasm', 'libheif.wasm')) });
    await assert.rejects(buildApp({ root, out, platform: 'win32', run: noWasm, buildHelper: fakeHelper, log: () => undefined }), /holds no libheif-js\/libheif-wasm\/libheif\.wasm/);
  });

  it('does not take a libheif-js from above the worker folder for the deployed one', () => {
    putBundledHeif(dir);
    const worker = path.join(dir, 'aim', 'worker');
    put(path.join(worker, 'dist', 'heif-wasm-child.mjs'));
    put(path.join(worker, 'dist', 'main.mjs'));
    assert.throws(() => assertBundledHeif(worker), /holds no libheif-js/);
  });
});

describe('removeBinFolders', () => {
  it('removes .bin folders at any depth and keeps everything else', () => {
    put(path.join(dir, 'm', 'node_modules', '.bin', 'tool'));
    put(path.join(dir, 'm', 'node_modules', 'a', 'node_modules', '.bin', 'other'));
    put(path.join(dir, 'm', 'node_modules', 'a', 'index.js'));
    removeBinFolders(path.join(dir, 'm'));
    assert.equal(existsSync(path.join(dir, 'm', 'node_modules', '.bin')), false);
    assert.equal(existsSync(path.join(dir, 'm', 'node_modules', 'a', 'node_modules', '.bin')), false);
    assert.ok(existsSync(path.join(dir, 'm', 'node_modules', 'a', 'index.js')));
  });
});

describe('pruneSqliteBuild', () => {
  it('does nothing when there is no build folder', () => {
    assert.doesNotThrow(() => pruneSqliteBuild(path.join(dir, 'nowhere')));
  });

  it('leaves a build folder without a Release folder empty', () => {
    const worker = path.join(dir, 'worker');
    put(path.join(worker, 'node_modules', 'better-sqlite3', 'build', 'Makefile'));
    pruneSqliteBuild(worker);
    assert.equal(existsSync(path.join(worker, 'node_modules', 'better-sqlite3', 'build', 'Makefile')), false);
  });
});

describe('realRun', () => {
  it('resolves with the exit code of the command, started from an argument array', async () => {
    assert.equal(await realRun([process.execPath, '-e', 'process.exit(3)'], { cwd: dir, env: {} }), 3);
    assert.equal(await realRun([process.execPath, '-e', 'process.exit(process.env.AIM_X === "1" ? 0 : 4)'], { cwd: dir, env: { AIM_X: '1' } }), 0);
  });
});

describe('the fetched tools in the build folder (W3-fetch, D75)', () => {
  const KEY = 'win32-x64';
  const tool = (over = {}) => ({ provides: ['p'], version: '1', kind: 'zip', ships: true, ...over });
  const manifest = { platforms: { [KEY]: { tools: { ffmpeg: tool({ provides: ['ffmpeg'] }), rclone: tool({ provides: ['rclone'] }), ascmhl: tool({ ships: false, kind: 'pip-venv' }), hugin: tool({ provides: ['enfuse'], kind: 'msi-admin' }) } } } };
  const vendor = () => path.join(root, 'vendor', 'tools', KEY);

  /** A fetched tool as the command leaves it: its files and the marker that says it is complete. */
  function fetched(name, files) {
    for (const [relative, text] of Object.entries(files)) put(path.join(vendor(), name, ...relative.split('/')), text);
    put(path.join(vendor(), name, '.aim-tool.json'), '{}');
  }

  it('places the tools a build ships under tools/<platform>-<arch>, where the worker finds them from its own module folder', async () => {
    fetched('ffmpeg', { 'bin/ffmpeg.exe': 'FFMPEG', 'bin/ffprobe.exe': 'FFPROBE' });
    fetched('rclone', { 'rclone.exe': 'RCLONE' });
    await buildApp({ root, out, platform: 'win32', arch: 'x64', manifest, run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined });
    const base = path.join(out, 'tools', KEY);
    assert.equal(readFileSync(path.join(base, 'ffmpeg', 'bin', 'ffmpeg.exe'), 'utf8'), 'FFMPEG');
    assert.equal(readFileSync(path.join(base, 'rclone', 'rclone.exe'), 'utf8'), 'RCLONE');
    const { bundledToolsDir, createToolResolver } = await import(new URL('../apps/worker/src/tools.ts', import.meta.url).href);
    const dir = bundledToolsDir(path.join(out, 'worker', 'dist'), 'win32', 'x64');
    assert.equal(dir, base);
    const resolver = createToolResolver({ platform: 'win32', env: { PATH: '' }, toolsDir: undefined, bundledDir: () => dir, now: () => 0 });
    assert.deepEqual(await resolver.resolve('ffprobe'), { name: 'ffprobe', path: path.join(base, 'ffmpeg', 'bin', 'ffprobe.exe'), via: 'bundled', runnable: true });
  });

  it('leaves out what a build does not ship (the test-only ascmhl), what is not fetched, and what has no marker (not complete)', async () => {
    fetched('ascmhl', { 'bin/ascmhl.exe': 'X' });
    put(path.join(vendor(), 'hugin', 'bin', 'enfuse.exe'), 'half'); // no marker
    await buildApp({ root, out, platform: 'win32', arch: 'x64', manifest, run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined });
    assert.equal(existsSync(path.join(out, 'tools')), false, 'no tools folder when nothing shipped was fetched');
  });

  it('says what it placed, or that nothing was fetched and the app will look on PATH and in the tools folder', async () => {
    const lines = [];
    await buildApp({ root, out, platform: 'win32', arch: 'x64', manifest, run: fakeRun([]), buildHelper: fakeHelper, log: (l) => lines.push(l) });
    assert.ok(lines.some((l) => /no fetched tools.*corepack pnpm tools:fetch/.test(l)), lines.join('\n'));
    fetched('rclone', { 'rclone.exe': 'RCLONE' });
    lines.length = 0;
    await buildApp({ root, out, platform: 'win32', arch: 'x64', manifest, run: fakeRun([]), buildHelper: fakeHelper, log: (l) => lines.push(l) });
    assert.ok(lines.some((l) => /tools: rclone \(\d+ files, \d+ linked, \d+ copied\)/.test(l)), lines.join('\n'));
  });

  it('on a platform whose manifest lists no tools it does not tell the reader to run tools:fetch (a command that refuses that platform), and it names AIM_BUNDLED_TOOLS_DIR when that stands in for the folder\u2019s own tools (M5)', () => {
    const lines = [];
    const none = copyTools({ root, out: path.join(dir, 'none'), platform: 'linux', arch: 'x64', manifest, log: (l) => lines.push(l), env: {} });
    assert.deepEqual(none.placed, []);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /the manifest lists no fetched tools for linux-x64/);
    assert.doesNotMatch(lines[0], /tools:fetch/);

    lines.length = 0;
    copyTools({ root, out: path.join(dir, 'unset'), platform: 'win32', arch: 'x64', manifest, log: (l) => lines.push(l), env: {} });
    assert.match(lines[0], /no fetched tools in .*corepack pnpm tools:fetch/);
    assert.doesNotMatch(lines[0], /AIM_BUNDLED_TOOLS_DIR/);

    lines.length = 0;
    copyTools({ root, out: path.join(dir, 'set'), platform: 'win32', arch: 'x64', manifest, log: (l) => lines.push(l), env: { AIM_BUNDLED_TOOLS_DIR: 'D:\\other\\tools' } });
    assert.match(lines[0], /no fetched tools in .*AIM_BUNDLED_TOOLS_DIR is set \(D:\\other\\tools\).*carries none of its own/);
  });

  it('hard-links a big file where the volume allows (no copy of hundreds of MB), copies the small ones, and copies the big one where it cannot link', () => {
    const big = 'B'.repeat(LINK_MIN_BYTES);
    fetched('rclone', { 'rclone.exe': big, 'sub/x.dll': 'DLL' });
    const linked = copyTools({ root, out: path.join(dir, 'a'), platform: 'win32', arch: 'x64', manifest, log: () => undefined });
    assert.deepEqual(linked.placed, [{ name: 'rclone', files: 3, linked: 1, copied: 2, bytes: big.length + 'DLL'.length + 2 }]);
    assert.equal(statSync(path.join(vendor(), 'rclone', 'rclone.exe')).nlink, 2, 'the big file: one file, two names');
    assert.equal(statSync(path.join(vendor(), 'rclone', 'sub', 'x.dll')).nlink, 1, 'a small file is copied, not linked');
    const refuse = (code) => () => {
      throw Object.assign(new Error(code), { code });
    };
    for (const code of ['EXDEV', 'EPERM', 'ENOTSUP', 'EMLINK', 'EISDIR']) {
      const copied = copyTools({ root, out: path.join(dir, `b-${code}`), platform: 'win32', arch: 'x64', manifest, link: refuse(code), log: () => undefined });
      assert.deepEqual([copied.placed[0].linked, copied.placed[0].copied], [0, 3], code);
      assert.equal(readFileSync(path.join(dir, `b-${code}`, 'tools', KEY, 'rclone', 'sub', 'x.dll'), 'utf8'), 'DLL');
      assert.equal(readFileSync(path.join(dir, `b-${code}`, 'tools', KEY, 'rclone', 'rclone.exe'), 'utf8').length, big.length);
    }
    assert.throws(() => copyTools({ root, out: path.join(dir, 'c'), platform: 'win32', arch: 'x64', manifest, link: refuse('EACCES'), log: () => undefined }), /EACCES/);
  });

  it('refuses a link inside a fetched tool (the build folder holds copies only), and asks for this platform and architecture only', () => {
    fetched('rclone', { 'rclone.exe': 'RCLONE' });
    link(path.join(root, 'apps'), path.join(vendor(), 'rclone', 'junction'));
    assert.throws(() => copyTools({ root, out: path.join(dir, 'd'), platform: 'win32', arch: 'x64', manifest, log: () => undefined }), /is a link/);
    assert.deepEqual(copyTools({ root, out: path.join(dir, 'e'), platform: 'linux', arch: 'x64', manifest, log: () => undefined }).placed, []);
  });
});
