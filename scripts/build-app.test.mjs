// Tests for scripts/build-app.mjs: the commands it runs, the layout of the folder it assembles from a stand-in repo, that it
// copies instead of linking (a junction in Next's standalone output becomes a real folder; a link left anywhere fails the build), the
// helper only where the platform has one, and the pruning of better-sqlite3's build leftovers. The commands themselves are a fake runner:
// the real build runs in scripts/preflight-native.mjs. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
import { URL } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { assertBundledCli, assertBundledHeif, assertSafeOut, buildApp, buildCommands, checkLockedVersions, copyTools, copyWebServer, findFetchedNode, findFetchedTools, clearGroupOtherWrite, findForbiddenLinks, findGroupOtherWritable, findLinks, LINK_MIN_BYTES, flattenStore, pasteable, pruneSqliteBuild, realRun, removeBinFolders, SHIPPED_FILE, versionOf } from './build-app.mjs';
import { removeWaiting } from './remove-waiting.mjs';
import { peBytes } from './test-pe.mjs';
import { loadManifest } from './tools-manifest.mjs';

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
  put(path.join(root, 'scripts', 'lan-door.mjs'), '// door');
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
      put(path.join(build, 'Release', 'better_sqlite3.node'), peBytes({ imports: ['KERNEL32.dll'], delayImports: ['node.exe'] })); // a module that meets its imports, as the real one does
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
afterEach(async () => {
  await removeWaiting(dir);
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
    it(`assembles worker, web, start.mjs, web-entry.mjs, lan-door.mjs and VERSION for ${platform}`, async () => {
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
      assert.equal(readFileSync(path.join(out, 'lan-door.mjs'), 'utf8'), '// door', 'the door is started as lan-door.mjs beside start.mjs');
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

  describe('two versions of one name: a dependency against pnpm\'s hoisted fallback', () => {
    const modulesOf = (store, id) => path.join(store, id, 'node_modules');

    /** A package of the store with all its files, as `<id>/node_modules/<name>`. */
    function putEntry(store, id, name, version) {
      const folder = path.join(modulesOf(store, id), ...name.split('/'));
      putPackage(folder, name, version);
      return folder;
    }

    /** The entry pnpm's hoisting leaves for a version Next's trace reached only through the hoisting folder: its package.json alone. */
    function putFallbackEntry(store, id, name, version) {
      const folder = path.join(modulesOf(store, id), ...name.split('/'));
      put(path.join(folder, 'package.json'), JSON.stringify({ name, version }));
      return folder;
    }

    /** pnpm's hoisting folder, `.pnpm/node_modules/<name>`, linking to the entry. */
    function hoist(store, name, target) {
      link(target, path.join(store, 'node_modules', ...name.split('/')));
    }

    const messages = () => {
      const said = [];
      return { said, log: (line) => said.push(line) };
    };

    for (const name of ['semver', '@scope/semver']) {
      it(`${name}: keeps the version a package depends on, complete, and leaves out the fallback, saying so in one line`, () => {
        const store = path.join(dir, 'store');
        const kept = putEntry(store, 'semver@7.8.5', name, '7.8.5');
        const fallback = putFallbackEntry(store, 'semver@7.7.4', name, '7.7.4');
        putEntry(store, 'sharp@1', 'sharp', '1.0.0');
        link(kept, path.join(modulesOf(store, 'sharp@1'), ...name.split('/')));
        hoist(store, name, fallback);
        const { said, log } = messages();

        flattenStore(store, path.join(dir, 'flat'), { log });

        const flat = path.join(dir, 'flat', ...name.split('/'));
        assert.equal(readFileSync(path.join(flat, 'index.js'), 'utf8'), `module.exports = '${name}@7.8.5';`);
        assert.equal(JSON.parse(readFileSync(path.join(flat, 'package.json'), 'utf8')).version, '7.8.5');
        assert.equal(said.length, 1);
        assert.match(said[0], new RegExp(`${name}.*7\\.8\\.5.*7\\.7\\.4`));
        assert.match(said[0], /hoist/);
        assert.deepEqual(findLinks(path.join(dir, 'flat')), []);
      });
    }

    it('keeps the dependency whichever comes first in the store', () => {
      const store = path.join(dir, 'store');
      const fallback = putFallbackEntry(store, 'a-low@1', 'x', '1.0.0');
      const kept = putEntry(store, 'z-high@1', 'x', '2.0.0');
      putEntry(store, 'user@1', 'user', '1.0.0');
      link(kept, path.join(modulesOf(store, 'user@1'), 'x'));
      hoist(store, 'x', fallback);

      flattenStore(store, path.join(dir, 'flat'));

      assert.equal(readFileSync(path.join(dir, 'flat', 'x', 'index.js'), 'utf8'), "module.exports = 'x@2.0.0';");
    });

    it("counts a link of the app's own node_modules as a dependency, even to the version pnpm hoisted: the other version, a package's, then fails the build", () => {
      const store = path.join(dir, 'store');
      const hoisted = putEntry(store, 'x@1', 'x', '1.0.0');
      const other = putEntry(store, 'x@2', 'x', '2.0.0');
      hoist(store, 'x', hoisted);
      putEntry(store, 'a@1', 'a', '1.0.0');
      link(other, path.join(modulesOf(store, 'a@1'), 'x'));
      const appLink = path.join(dir, 'app', 'node_modules', 'x');
      link(hoisted, appLink);

      assert.throws(() => flattenStore(store, path.join(dir, 'flat'), { externalLinks: [appLink] }), /^Error: the web output holds two versions of x \((1\.0\.0 and 2\.0\.0|2\.0\.0 and 1\.0\.0)\); a flat node_modules cannot hold both$/);
    });

    it("without the app's link the same hoisted version is only a fallback and is left out", () => {
      const store = path.join(dir, 'store');
      const hoisted = putEntry(store, 'x@1', 'x', '1.0.0');
      const other = putEntry(store, 'x@2', 'x', '2.0.0');
      hoist(store, 'x', hoisted);
      putEntry(store, 'a@1', 'a', '1.0.0');
      link(other, path.join(modulesOf(store, 'a@1'), 'x'));

      flattenStore(store, path.join(dir, 'flat'));

      assert.equal(JSON.parse(readFileSync(path.join(dir, 'flat', 'x', 'package.json'), 'utf8')).version, '2.0.0');
    });

    it('does not count the hoisting folder as a dependency', () => {
      const store = path.join(dir, 'store');
      const kept = putEntry(store, 'x@2', 'x', '2.0.0');
      const fallback = putFallbackEntry(store, 'x@1', 'x', '1.0.0');
      hoist(store, 'x', fallback);
      putEntry(store, 'user@1', 'user', '1.0.0');
      link(kept, path.join(modulesOf(store, 'user@1'), 'x'));

      flattenStore(store, path.join(dir, 'flat'));

      assert.equal(JSON.parse(readFileSync(path.join(dir, 'flat', 'x', 'package.json'), 'utf8')).version, '2.0.0');
    });

    it('fails, with the message it always had, when two versions are both depended on', () => {
      const store = path.join(dir, 'store');
      const one = putEntry(store, 'x@1', 'x', '1.0.0');
      const two = putEntry(store, 'x@2', 'x', '2.0.0');
      putEntry(store, 'a@1', 'a', '1.0.0');
      putEntry(store, 'b@1', 'b', '1.0.0');
      link(one, path.join(modulesOf(store, 'a@1'), 'x'));
      link(two, path.join(modulesOf(store, 'b@1'), 'x'));
      hoist(store, 'x', two);

      assert.throws(() => flattenStore(store, path.join(dir, 'flat')), /^Error: the web output holds two versions of x \(1\.0\.0 and 2\.0\.0\); a flat node_modules cannot hold both$/);
    });

    it('fails when one version is depended on by a package and the other by the app', () => {
      const store = path.join(dir, 'store');
      const one = putEntry(store, 'x@1', 'x', '1.0.0');
      const two = putEntry(store, 'x@2', 'x', '2.0.0');
      putEntry(store, 'a@1', 'a', '1.0.0');
      link(one, path.join(modulesOf(store, 'a@1'), 'x'));
      const appLink = path.join(dir, 'app', 'node_modules', 'x');
      link(two, appLink);
      hoist(store, 'x', two);

      assert.throws(() => flattenStore(store, path.join(dir, 'flat'), { externalLinks: [appLink] }), /two versions of x \(1\.0\.0 and 2\.0\.0\)/);
    });

    it('names the two versions that are depended on, not a fallback met before them', () => {
      const store = path.join(dir, 'store');
      // The ids sort so that the fallback is met first (the walk is in id order).
      const fallback = putFallbackEntry(store, '0-x@1', 'x', '1.0.0');
      const two = putEntry(store, '1-x@2', 'x', '2.0.0');
      const three = putEntry(store, '2-x@3', 'x', '3.0.0');
      hoist(store, 'x', fallback);
      putEntry(store, 'a@1', 'a', '1.0.0');
      putEntry(store, 'b@1', 'b', '1.0.0');
      link(two, path.join(modulesOf(store, 'a@1'), 'x'));
      link(three, path.join(modulesOf(store, 'b@1'), 'x'));

      assert.throws(() => flattenStore(store, path.join(dir, 'flat')), /two versions of x \(2\.0\.0 and 3\.0\.0\);/);
    });

    it('fails when two versions are both orphans (nothing leads to either): nothing says which to keep', () => {
      const store = path.join(dir, 'store');
      putFallbackEntry(store, 'x@1', 'x', '1.0.0');
      putFallbackEntry(store, 'x@2', 'x', '2.0.0');

      assert.throws(() => flattenStore(store, path.join(dir, 'flat')), /two versions of x/);
    });

    it('places an entry only the hoisting folder leads to when its name has no other version', () => {
      const store = path.join(dir, 'store');
      const alone = putEntry(store, 'alone@1', 'alone', '1.0.0');
      hoist(store, 'alone', alone);
      const { said, log } = messages();

      flattenStore(store, path.join(dir, 'flat'), { log });

      assert.equal(readFileSync(path.join(dir, 'flat', 'alone', 'index.js'), 'utf8'), "module.exports = 'alone@1.0.0';");
      assert.deepEqual(said, []);
    });

    it('places the same version once when two store entries hold it', () => {
      const store = path.join(dir, 'store');
      putEntry(store, 'x@1_a', 'x', '1.0.0');
      putEntry(store, 'x@1_b', 'x', '1.0.0');
      const { said, log } = messages();

      flattenStore(store, path.join(dir, 'flat'), { log });

      assert.equal(readFileSync(path.join(dir, 'flat', 'x', 'index.js'), 'utf8'), "module.exports = 'x@1.0.0';");
      assert.deepEqual(said, []);
    });
  });
});

describe('copyWebServer, two versions of a name in the standalone output', () => {
  it('keeps the version the web depends on and leaves out the one only the hoisting folder reached, links gone', () => {
    const standalone = path.join(dir, 'standalone');
    makeStandalone(standalone);
    const store = path.join(standalone, 'node_modules', '.pnpm');
    const modulesOf = (id) => path.join(store, id, 'node_modules');
    putPackage(path.join(modulesOf('semver@7.8.5'), 'semver'), 'semver', '7.8.5');
    put(path.join(modulesOf('semver@7.7.4'), 'semver', 'package.json'), JSON.stringify({ name: 'semver', version: '7.7.4' }));
    link(path.join(modulesOf('semver@7.8.5'), 'semver'), path.join(modulesOf('next@1'), 'semver'));
    link(path.join(modulesOf('semver@7.7.4'), 'semver'), path.join(store, 'node_modules', 'semver'));
    const said = [];

    copyWebServer(standalone, path.join(dir, 'web'), (line) => said.push(line));

    assert.equal(readFileSync(path.join(dir, 'web', 'node_modules', 'semver', 'index.js'), 'utf8'), "module.exports = 'semver@7.8.5';");
    assert.equal(said.length, 1);
    assert.match(said[0], /semver/);
    assert.deepEqual(findLinks(path.join(dir, 'web')), []);
  });

  it("counts a link of the app's own node_modules as a dependency, even to the version pnpm hoisted: next's version then fails the build", () => {
    const standalone = path.join(dir, 'standalone');
    makeStandalone(standalone);
    const store = path.join(standalone, 'node_modules', '.pnpm');
    const modulesOf = (id) => path.join(store, id, 'node_modules');
    putPackage(path.join(modulesOf('semver@7.8.5'), 'semver'), 'semver', '7.8.5');
    put(path.join(modulesOf('semver@7.7.4'), 'semver', 'package.json'), JSON.stringify({ name: 'semver', version: '7.7.4' }));
    link(path.join(modulesOf('semver@7.7.4'), 'semver'), path.join(store, 'node_modules', 'semver'));
    link(path.join(modulesOf('semver@7.7.4'), 'semver'), path.join(standalone, 'apps', 'web', 'node_modules', 'semver'));
    link(path.join(modulesOf('semver@7.8.5'), 'semver'), path.join(modulesOf('next@1'), 'semver'));

    assert.throws(() => copyWebServer(standalone, path.join(dir, 'web'), () => undefined), /^Error: the web output holds two versions of semver \((7\.7\.4 and 7\.8\.5|7\.8\.5 and 7\.7\.4)\); a flat node_modules cannot hold both$/);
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

describe('the Immich CLI in the build folder', () => {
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

describe('the built-in HEIC decoder in the build folder', () => {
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

describe('the fetched tools in the build folder', () => {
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
    await buildApp({ root, out, platform: 'win32', arch: 'x64', manifest, programNeeds: passing, run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined });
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
    await buildApp({ root, out, platform: 'win32', arch: 'x64', manifest, programNeeds: passing, run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined });
    assert.equal(existsSync(path.join(out, 'tools')), false, 'no tools folder when nothing shipped was fetched');
  });

  it('says what it placed, or that nothing was fetched and the app will look on PATH and in the tools folder', async () => {
    const lines = [];
    await buildApp({ root, out, platform: 'win32', arch: 'x64', manifest, programNeeds: passing, run: fakeRun([]), buildHelper: fakeHelper, log: (l) => lines.push(l) });
    assert.ok(lines.some((l) => /no fetched tools.*corepack pnpm tools:fetch/.test(l)), lines.join('\n'));
    fetched('rclone', { 'rclone.exe': 'RCLONE' });
    lines.length = 0;
    await buildApp({ root, out, platform: 'win32', arch: 'x64', manifest, programNeeds: passing, run: fakeRun([]), buildHelper: fakeHelper, log: (l) => lines.push(l) });
    assert.ok(lines.some((l) => /tools: rclone \(\d+ files, \d+ linked, \d+ copied\)/.test(l)), lines.join('\n'));
  });

  it('on a platform whose manifest lists no tools it does not tell the reader to run tools:fetch (a command that refuses that platform), and it names AIM_BUNDLED_TOOLS_DIR when that stands in for the folder\u2019s own tools', () => {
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

describe('the list of the programs a build ships (tools/<platform>-<arch>/shipped-programs.txt)', () => {
  const KEY = 'win32-x64';
  const tool = (over = {}) => ({ provides: ['p'], version: '1', kind: 'zip', ships: true, ...over });
  const manifest = {
    platforms: {
      [KEY]: {
        tools: {
          ffmpeg: tool({ provides: ['ffmpeg', 'ffprobe'] }),
          rclone: tool({ provides: ['rclone'] }),
          ascmhl: tool({ provides: ['ascmhl', 'ascmhl-debug'], ships: false, kind: 'pip-venv' }),
          hugin: tool({ provides: ['pto_gen', 'enfuse'], alsoChecks: ['nona'], kind: 'msi-admin' }),
        },
      },
    },
  };
  const vendor = () => path.join(root, 'vendor', 'tools', KEY);
  const fetched = (name) => put(path.join(vendor(), name, '.aim-tool.json'), '{}');
  const listOf = (made, key = KEY) => readFileSync(path.join(made, 'tools', key, SHIPPED_FILE), 'utf8');

  it('is named like the file the worker reads', async () => {
    const { SHIPPED_FILE: workers } = await import(new URL('../apps/worker/src/tools.ts', import.meta.url).href);
    assert.equal(SHIPPED_FILE, workers);
    assert.equal(SHIPPED_FILE, 'shipped-programs.txt');
  });

  it('lists the programs of every tool it placed, the ones it only checks too, once each, sorted, one a line in LF, ending in a newline', () => {
    fetched('ffmpeg');
    fetched('hugin');
    fetched('rclone');
    copyTools({ root, out: path.join(dir, 'a'), platform: 'win32', arch: 'x64', manifest, log: () => undefined });
    assert.equal(listOf(path.join(dir, 'a')), 'enfuse\nffmpeg\nffprobe\nnona\npto_gen\nrclone\n');
  });

  it('lists nothing of a tool it did not place: one not fetched, one with no marker, one a build does not ship', () => {
    fetched('rclone');
    fetched('ascmhl');
    put(path.join(vendor(), 'hugin', 'bin', 'enfuse.exe'), 'half');
    copyTools({ root, out: path.join(dir, 'b'), platform: 'win32', arch: 'x64', manifest, log: () => undefined });
    assert.equal(listOf(path.join(dir, 'b')), 'rclone\n');
  });

  it('writes no list where it placed no tool (there is no tools folder then, and a run from such a folder has none)', () => {
    copyTools({ root, out: path.join(dir, 'c'), platform: 'win32', arch: 'x64', manifest, log: () => undefined });
    assert.equal(existsSync(path.join(dir, 'c', 'tools')), false);
  });

  it('is part of a whole build, beside the tools, and the build still passes its own guards', async () => {
    fetched('rclone');
    await buildApp({ root, out, platform: 'win32', arch: 'x64', manifest, programNeeds: passing, run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined });
    assert.equal(listOf(out), 'rclone\n');
  });

  it('holds, for each key of today\'s manifest, exactly the programs of the tools the build ships (gphoto2 and perl on the Linux keys only)', () => {
    const real = loadManifest();
    const everywhere = ['align_image_stack', 'autooptimiser', 'cpclean', 'cpfind', 'dnglab', 'enblend', 'enfuse', 'ffmpeg', 'ffprobe'];
    const rest = ['hugin_executor', 'nona', 'pano_modify'];
    const last = ['pto_gen', 'rclone', 'restic'];
    const expected = {
      'win32-x64': [...everywhere, ...rest, ...last],
      'linux-x64': [...everywhere, 'gphoto2', ...rest, 'perl', ...last],
      'linux-arm64': [...everywhere, 'gphoto2', ...rest, 'perl', ...last],
    };
    assert.deepEqual(Object.keys(real.platforms), Object.keys(expected));
    for (const key of Object.keys(expected)) {
      const [platform, arch] = key.split('-');
      for (const [name, entry] of Object.entries(real.platforms[key].tools)) if (entry.ships === true) put(path.join(root, 'vendor', 'tools', key, name, '.aim-tool.json'), '{}');
      const made = path.join(dir, `real-${key}`);
      copyTools({ root, out: made, platform, arch, manifest: real, log: () => undefined });
      assert.equal(listOf(made, key), `${expected[key].join('\n')}\n`, key);
    }
  });
});

describe("AIM's own Node in the build folder", () => {
  const KEY = 'win32-x64';
  const SHA = 'ab'.repeat(32);
  const FETCH = 'corepack pnpm tools:fetch --only=node';
  const node = () => ({ provides: ['node'], version: '24.9.9', kind: 'zip', sha256: SHA, files: [{ from: 'node-v24.9.9-win-x64/node.exe', to: 'node.exe' }, { from: 'node-v24.9.9-win-x64/LICENSE', to: 'LICENSE' }] });
  const rclone = { provides: ['rclone'], version: '1', kind: 'zip', ships: true };
  const manifest = { platforms: { [KEY]: { node: node(), tools: { rclone } } } };
  const vendor = () => path.join(root, 'vendor', 'tools', KEY);

  /** Node as `tools:fetch --only=node` leaves it: the program, the licence and the marker that says it is complete (and a file the manifest does not keep, which it never leaves). */
  function fetchedNode(base = vendor(), over = {}) {
    put(path.join(base, 'node', 'node.exe'), 'NODE-EXE');
    put(path.join(base, 'node', 'LICENSE'), 'Node.js is licensed for use as follows');
    put(path.join(base, 'node', '.aim-tool.json'), JSON.stringify({ tool: 'node', version: '24.9.9', sha256: SHA, ...over }));
  }
  const build = (options = {}) => buildApp({ root, out, platform: 'win32', arch: 'x64', manifest, run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined, env: {}, programNeeds: passing, ...options });
  /** Every file of the folder with its size, by relative path. */
  const listing = (folder) => readdirSync(folder, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => `${path.relative(folder, path.join(e.parentPath, e.name))}:${statSync(path.join(e.parentPath, e.name)).size}`).toSorted((a, b) => a.localeCompare(b));

  it('--with-node puts the program and the licence in <out>/node/, and nothing else of the fetch folder, and leaves tools/ without it', async () => {
    fetchedNode();
    put(path.join(vendor(), 'node', 'npm.cmd'), 'not kept by the fetch, and not copied if it were there');
    put(path.join(vendor(), 'rclone', 'rclone.exe'), 'RCLONE');
    put(path.join(vendor(), 'rclone', '.aim-tool.json'), '{}');
    const lines = [];
    await build({ withNode: true, log: (l) => lines.push(l) });
    assert.deepEqual(readdirSync(path.join(out, 'node')).toSorted((a, b) => a.localeCompare(b)), ['LICENSE', 'node.exe']);
    assert.equal(readFileSync(path.join(out, 'node', 'node.exe'), 'utf8'), 'NODE-EXE');
    assert.match(readFileSync(path.join(out, 'node', 'LICENSE'), 'utf8'), /licensed for use/);
    assert.deepEqual(readdirSync(path.join(out, 'tools', KEY)).toSorted((a, b) => a.localeCompare(b)), ['rclone', SHIPPED_FILE], 'Node is not a tool: tools/ never holds it');
    assert.ok(lines.some((l) => /node: 24\.9\.9 \(2 files, \d+ bytes\) -> .*node/.test(l)), lines.join('\n'));
    assert.equal(statSync(path.join(vendor(), 'node', 'node.exe')).nlink, 1, 'a copy, not a link to the fetched file');
  });

  it('without the flag the folder is what it was before: no node/, and the same files as the build with the flag, bar node/', async () => {
    fetchedNode();
    await build();
    const plain = listing(out);
    assert.equal(existsSync(path.join(out, 'node')), false);
    await build({ withNode: true });
    assert.deepEqual(listing(out).filter((l) => !l.startsWith(`node${path.sep}`)), plain);
    assert.deepEqual(listing(out).filter((l) => l.startsWith(`node${path.sep}`)).map((l) => l.split(':')[0]), [`node${path.sep}LICENSE`, `node${path.sep}node.exe`]);
  });

  it('with the flag and no fetched Node it fails before it builds anything, and the message holds the command that fetches it', async () => {
    const calls = [];
    await assert.rejects(build({ withNode: true, run: fakeRun(calls) }), (e) => {
      assert.ok(e.message.includes(FETCH), e.message);
      assert.match(e.message, /Node 24\.9\.9 is not fetched/);
      assert.doesNotMatch(e.message, /--to=/, 'no variable set: the default folder, no --to');
      return true;
    });
    assert.deepEqual(calls, [], 'no build step ran');
    assert.equal(existsSync(out), false, 'the build folder was not touched');
  });

  it('finds the fetched Node where the bundled tools are found: AIM_BUNDLED_TOOLS_DIR names the platform folder, and the failure says --to for it', async () => {
    const elsewhere = path.join(dir, 'other-checkout', 'vendor', 'tools', KEY);
    await assert.rejects(build({ withNode: true, env: { AIM_BUNDLED_TOOLS_DIR: elsewhere } }), (e) => {
      assert.ok(e.message.includes(FETCH + ' ' + pasteable('--to=' + elsewhere.replaceAll('\\', '/'))), e.message);
      return true;
    });
    fetchedNode(elsewhere);
    await build({ withNode: true, env: { AIM_BUNDLED_TOOLS_DIR: elsewhere } });
    assert.equal(readFileSync(path.join(out, 'node', 'node.exe'), 'utf8'), 'NODE-EXE');
    fetchedNode(vendor());
    await assert.rejects(build({ withNode: true, env: { AIM_BUNDLED_TOOLS_DIR: '' } }), /AIM_BUNDLED_TOOLS_DIR is set to nothing/);
  });

  it('refuses a fetched Node that is not the one the manifest pins, one that lacks a file, one that is not marked complete and one with a link in it, naming what is wrong', async () => {
    fetchedNode(vendor(), { version: '24.0.1' });
    await assert.rejects(build({ withNode: true }), (e) => /holds Node 24\.0\.1, not 24\.9\.9/.test(e.message) && e.message.includes(FETCH));
    rmSync(path.join(vendor(), 'node'), { recursive: true });
    fetchedNode(vendor(), { sha256: 'cd'.repeat(32) });
    await assert.rejects(build({ withNode: true }), /another archive than the manifest pins/);
    rmSync(path.join(vendor(), 'node'), { recursive: true });
    fetchedNode();
    rmSync(path.join(vendor(), 'node', 'LICENSE'));
    await assert.rejects(build({ withNode: true }), /lacks LICENSE/);
    rmSync(path.join(vendor(), 'node'), { recursive: true });
    put(path.join(vendor(), 'node', 'node.exe'), 'half');
    await assert.rejects(build({ withNode: true }), /not complete \(no \.aim-tool\.json\)/);
    rmSync(path.join(vendor(), 'node'), { recursive: true });
    fetchedNode();
    rmSync(path.join(vendor(), 'node', 'node.exe'));
    link(path.join(root, 'apps'), path.join(vendor(), 'node', 'node.exe'));
    await assert.rejects(build({ withNode: true }), /node\.exe is a link/);
  });

  it('says it plainly when the manifest pins no Node for the platform (no fetch command is offered for what cannot be fetched)', async () => {
    await assert.rejects(build({ withNode: true, platform: 'linux', arch: 'x64' }), (e) => /pins no Node for linux-x64/.test(e.message) && !e.message.includes('tools:fetch'));
  });

  it('words the fetch hint so that PowerShell and Git Bash both paste it as written: forward slashes, one quoting both read alike, and a plain message when none can be right', async () => {
    const spaced = path.join(dir, 'José Müller', 'other checkout', 'vendor', 'tools', KEY);
    const slashed = spaced.replaceAll('\\', '/');
    await assert.rejects(build({ withNode: true, env: { AIM_BUNDLED_TOOLS_DIR: spaced } }), (e) => {
      assert.ok(e.message.endsWith(`${FETCH} '--to=${slashed}'`), e.message);
      return true;
    });
    const both = { platforms: { [KEY]: manifest.platforms[KEY], 'linux-x64': { node: node() } } };
    const hint = (folder, platform = 'win32') => findFetchedNode({ root, platform, arch: 'x64', manifest: both, env: { AIM_BUNDLED_TOOLS_DIR: folder } });
    // The cases: a plain Windows path with backslashes (Git Bash would eat them), a trailing backslash (`\"` is an escaped quote), `!`, `$`, a backtick, a space.
    assert.equal(hint('C:\\Users\\x\\vendor\\tools\\win32-x64').command, `${FETCH} --to=C:/Users/x/vendor/tools/win32-x64`);
    assert.equal(hint('C:\\a b\\').command, `${FETCH} '--to=C:/a b/'`);
    assert.equal(hint('C:\\a!b').command, `${FETCH} '--to=C:/a!b'`);
    assert.equal(hint('/home/a b/$HOME', 'linux').command, `${FETCH} '--to=/home/a b/$HOME'`);
    assert.equal(hint('/home/a`b', 'linux').command, `${FETCH} '--to=/home/a\`b'`);
    assert.equal(hint('/home/a"b', 'linux').command, `${FETCH} '--to=/home/a"b'`);
    assert.equal(hint("/home/it's", 'linux').command, `${FETCH} "--to=/home/it's"`);
    // A single quote with a character that double quotes still expand: no form pastes into both shells, and the message says so instead of printing one.
    const stuck = hint("/home/it's $HOME", 'linux');
    assert.equal(stuck.command, `${FETCH} --to=<folder>`);
    assert.match(stuck.reason, /holds a single quote together with a character the two shells read differently, so no one form of it pastes into both PowerShell and Git Bash/);
    assert.equal(hint('C:\\plain').command.includes('<folder>'), false);
    // Without the variable no --to is added.
    assert.equal(findFetchedNode({ root, platform: 'win32', arch: 'x64', manifest, env: {} }).command, FETCH);
    for (const [argument, wanted] of [
      ['--to=C:/plain/win32-x64', '--to=C:/plain/win32-x64'],
      ['--to=C:/a b/c', "'--to=C:/a b/c'"],
      ['--to=/home/a b/$HOME', "'--to=/home/a b/$HOME'"],
      ['--to=/home/a\\b', "'--to=/home/a\\b'"],
      ["--to=/it's", '"--to=/it\'s"'],
      ["--to=/it's\\", undefined],
      ['--to=/it\'s"', undefined],
    ]) {
      assert.equal(pasteable(argument, 'linux'), wanted, argument);
      assert.equal(pasteable(argument, 'win32'), wanted, argument);
    }
    // On Windows the .cmd shims of corepack and pnpm are read by cmd.exe first: % is expanded and & ^ | < > split or redirect whatever the quotes, so there is no form; on Linux single quotes protect them.
    for (const special of ['&', '%', '^', '|', '<', '>']) {
      const argument = `--to=C:/a${special}b`;
      assert.equal(pasteable(argument, 'win32'), undefined, special);
      assert.equal(pasteable(`--to=C:/a ${special} b`, 'win32'), undefined, special);
      assert.equal(pasteable(argument, 'linux'), `'${argument}'`, special);
    }
    const shown = findFetchedNode({ root, platform: 'win32', arch: 'x64', manifest, env: { AIM_BUNDLED_TOOLS_DIR: 'C:\\a&b\\tools' } });
    assert.equal(shown.command, `${FETCH} --to=<folder>`);
    assert.match(shown.reason, /holds a character \(one of & % \^ \| < >\) that the Windows command shims split or expand/);
  });

  it('is asked for by --with-node on the command line, and by nothing else', () => {
    const script = readFileSync(path.join(import.meta.dirname, 'build-app.mjs'), 'utf8');
    assert.match(script, /process\.argv\.slice\(2\)\.includes\('--with-node'\)/);
    assert.equal(JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8')).scripts['build:app'], 'node scripts/build-app.mjs', 'the Docker image and the plain native folder keep the plain command');
  });

  it('finds the real manifest’s pin, and asks for the fetch when the checkout holds none', () => {
    const real = loadManifest();
    const found = findFetchedNode({ root, platform: 'win32', arch: 'x64', manifest: real, env: {} });
    assert.equal(found.ok, false);
    assert.equal(found.command, FETCH);
    assert.match(found.reason, /Node 24\.22\.3 is not fetched/);
  });
});

describe('the tools of the desktop build come from where Node comes from', () => {
  const KEY = 'win32-x64';
  const tool = (over = {}) => ({ provides: ['p'], version: '1', kind: 'zip', ships: true, ...over });
  const manifest = { platforms: { [KEY]: { tools: { ffmpeg: tool({ provides: ['ffmpeg'] }), rclone: tool({ provides: ['rclone'] }), ascmhl: tool({ ships: false, kind: 'pip-venv' }) } } } };
  const vendor = () => path.join(root, 'vendor', 'tools', KEY);
  const elsewhere = () => path.join(dir, 'main-checkout', 'vendor', 'tools', KEY);

  /** A fetched tool in `base` as the command leaves it: its files and the marker that says it is complete. */
  function fetchedIn(base, name, files) {
    for (const [relative, text] of Object.entries(files)) put(path.join(base, name, ...relative.split('/')), text);
    put(path.join(base, name, '.aim-tool.json'), '{}');
  }
  const fetchBoth = (base) => {
    fetchedIn(base, 'ffmpeg', { 'bin/ffmpeg.exe': 'FFMPEG' });
    fetchedIn(base, 'rclone', { 'rclone.exe': 'RCLONE', 'sub/x.dll': 'DLL' });
  };
  const build = (options = {}) => buildApp({ root, out, platform: 'win32', arch: 'x64', manifest, run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined, env: {}, programNeeds: passing, ...options });

  it('takes the tools from the folder AIM_BUNDLED_TOOLS_DIR names, outside the checkout, when the option is on', async () => {
    fetchBoth(elsewhere());
    const lines = [];
    await build({ toolsFromFetchedDir: true, env: { AIM_BUNDLED_TOOLS_DIR: elsewhere() }, log: (l) => lines.push(l) });
    assert.equal(readFileSync(path.join(out, 'tools', KEY, 'ffmpeg', 'bin', 'ffmpeg.exe'), 'utf8'), 'FFMPEG');
    assert.equal(readFileSync(path.join(out, 'tools', KEY, 'rclone', 'sub', 'x.dll'), 'utf8'), 'DLL');
    assert.ok(existsSync(path.join(out, 'tools', KEY, 'rclone', '.aim-tool.json')), 'the marker comes along');
    assert.equal(existsSync(path.join(out, 'tools', KEY, 'ascmhl')), false, 'what a build does not ship stays out');
    assert.equal(existsSync(path.join(root, 'vendor')), false, 'the checkout has no vendor folder of its own');
    assert.ok(lines.some((l) => /tools: ffmpeg \(2 files.*rclone \(3 files/.test(l)), lines.join('\n'));
  });

  it('takes them from the checkout\'s own vendor/tools when the variable is not set', async () => {
    fetchBoth(vendor());
    await build({ toolsFromFetchedDir: true });
    assert.equal(readFileSync(path.join(out, 'tools', KEY, 'rclone', 'rclone.exe'), 'utf8'), 'RCLONE');
  });

  it('keeps the build\'s rules: a link inside a fetched tool fails the build, and a copy is plain files', async () => {
    fetchBoth(elsewhere());
    await build({ toolsFromFetchedDir: true, env: { AIM_BUNDLED_TOOLS_DIR: elsewhere() } });
    assert.equal(statSync(path.join(out, 'tools', KEY, 'rclone', 'sub', 'x.dll')).nlink, 1);
    link(path.join(root, 'apps'), path.join(elsewhere(), 'rclone', 'junction'));
    await assert.rejects(build({ toolsFromFetchedDir: true, env: { AIM_BUNDLED_TOOLS_DIR: elsewhere() } }), /is a link/);
  });

  it('stops in its first second, before the web build and the worker deploy, when a tool it ships is not fetched, saying which folder it looked in', async () => {
    fetchedIn(elsewhere(), 'ffmpeg', { 'bin/ffmpeg.exe': 'FFMPEG' });
    put(path.join(elsewhere(), 'rclone', 'half.exe'), 'no marker: not complete');
    const calls = [];
    await assert.rejects(build({ toolsFromFetchedDir: true, run: fakeRun(calls), env: { AIM_BUNDLED_TOOLS_DIR: elsewhere() } }), (e) => {
      assert.ok(e.message.includes(`in ${elsewhere()}`), e.message);
      assert.match(e.message, /rclone/);
      assert.doesNotMatch(e.message, /ffmpeg/, 'only what is missing is named');
      assert.match(e.message, /which AIM_BUNDLED_TOOLS_DIR names/);
      assert.match(e.message, /corepack pnpm tools:fetch '?--to=/);
      return true;
    });
    assert.deepEqual(calls, [], 'no build step ran');
    assert.equal(existsSync(out), false, 'the build folder was not touched');
  });

  it('says, without the variable, that the checkout has none and that AIM_BUNDLED_TOOLS_DIR can name another folder; and what a variable set to nothing means', async () => {
    const calls = [];
    await assert.rejects(build({ toolsFromFetchedDir: true, run: fakeRun(calls) }), (e) => {
      assert.ok(e.message.includes(path.join('vendor', 'tools', KEY)), e.message);
      assert.match(e.message, /ffmpeg, rclone/);
      assert.match(e.message, /set AIM_BUNDLED_TOOLS_DIR to the folder that holds them/);
      return true;
    });
    await assert.rejects(build({ toolsFromFetchedDir: true, run: fakeRun(calls), env: { AIM_BUNDLED_TOOLS_DIR: '' } }), /AIM_BUNDLED_TOOLS_DIR is set to nothing/);
    assert.deepEqual(calls, []);
  });

  it('leaves a plain build as it is: tools only from the checkout\'s own vendor/tools, the variable named in the log line, and nothing stops it', async () => {
    fetchBoth(elsewhere());
    const lines = [];
    await build({ env: { AIM_BUNDLED_TOOLS_DIR: elsewhere() }, log: (l) => lines.push(l) });
    assert.equal(existsSync(path.join(out, 'tools')), false);
    assert.ok(lines.some((l) => /^build-app: no fetched tools in .*corepack pnpm tools:fetch\)/.test(l)), lines.join('\n'));
  });

  it('findFetchedTools says what is missing without starting anything: ok when every shipped tool is complete', () => {
    fetchBoth(vendor());
    assert.deepEqual(findFetchedTools({ root, platform: 'win32', arch: 'x64', manifest, env: {} }), { ok: true, key: KEY, base: vendor() });
    const none = findFetchedTools({ root: path.join(dir, 'empty'), platform: 'win32', arch: 'x64', manifest, env: {} });
    assert.equal(none.ok, false);
    assert.deepEqual(none.missing, ['ffmpeg', 'rclone']);
    assert.equal(findFetchedTools({ root, platform: 'linux', arch: 'x64', manifest, env: {} }).ok, true, 'a platform whose manifest lists none has nothing to be missing');
  });
});

/** A guard that finds nothing wrong: the programs of the tests above are a few letters, not PE images. */
const passing = async (file) => ({ program: file, unmet: [], delayed: [], unreadable: [], read: 1 });

describe('a build never places a Windows program the guard refuses (build:app runs scripts/pe-needs.mjs on the build folder)', () => {
  const KEY = 'win32-x64';
  const tool = (over = {}) => ({ provides: ['p'], version: '1', kind: 'zip', ships: true, ...over });
  const RUNTIME = { into: 'bin', files: ['vcruntime140.dll'], name: 'Stand-in runtime', licenceUrl: 'https://example.org/licence', note: 'x' };
  const manifest = {
    platforms: {
      [KEY]: {
        tools: {
          ffmpeg: tool({ provides: ['ffmpeg'] }),
          hugin: tool({ provides: ['enfuse'], kind: 'msi-admin', runtime: RUNTIME }),
          dnglab: tool({ provides: ['dnglab'], runtime: { ...RUNTIME, into: '.', fromTool: 'hugin' } }),
        },
      },
    },
  };
  const vendor = () => path.join(root, 'vendor', 'tools', KEY);
  const lay = (name, relative, imports) => {
    writeFileSync(path.join(vendor(), name, ...relative.split('/')), peBytes({ imports }));
  };
  const fetched = (name, files) => {
    for (const [relative, imports] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(vendor(), name, ...relative.split('/'))), { recursive: true });
      lay(name, relative, imports);
    }
    writeFileSync(path.join(vendor(), name, '.aim-tool.json'), '{}');
  };
  const build = (options = {}) => buildApp({ root, out, platform: 'win32', arch: 'x64', manifest, run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined, env: {}, ...options });

  it('passes, and says so, when every program it placed meets its imports (a runtime DLL beside it counts)', async () => {
    fetched('ffmpeg', { 'bin/ffmpeg.exe': ['kernel32.dll'] });
    fetched('hugin', { 'bin/enfuse.exe': ['kernel32.dll', 'vcruntime140.dll'], 'bin/vcruntime140.dll': ['kernel32.dll'] });
    const lines = [];
    await build({ log: (l) => lines.push(l) });
    assert.ok(lines.some((l) => /^build-app: the programs of the tools it placed meet their imports \(2 tools checked in the build folder\)$/.test(l)), lines.join('\n'));
  });

  it('fails the build with the guard\'s own lines and the one command that fixes it for an old Hugin without its runtime files', async () => {
    fetched('ffmpeg', { 'bin/ffmpeg.exe': ['kernel32.dll'] });
    fetched('hugin', { 'bin/enfuse.exe': ['kernel32.dll', 'MSVCP140.dll', 'vcruntime140.dll'] });
    await assert.rejects(build(), (e) => {
      assert.match(e.message, /^build-app: the build folder .* would carry a program that starts only on a PC that happens to have DLLs it does not carry:\nNEEDS +hugin\/enfuse needs MSVCP140\.dll, vcruntime140\.dll, which are neither beside it nor among Windows' own DLLs/);
      assert.match(e.message, /hugin: delete the folder of hugin under the tools folder, then run corepack pnpm tools:fetch --only=hugin/);
      assert.doesNotMatch(e.message, /ffmpeg/, 'a tool that meets its imports is not named');
      return true;
    });
  });

  it('says a borrowing tool is completed by a plain tools:fetch (its last pass), not by deleting anything', async () => {
    fetched('hugin', { 'bin/enfuse.exe': ['kernel32.dll'] });
    fetched('dnglab', { 'dnglab.exe': ['kernel32.dll', 'VCRUNTIME140.dll'] });
    await assert.rejects(build(), (e) => {
      assert.match(e.message, /NEEDS +dnglab\/dnglab needs VCRUNTIME140\.dll/);
      assert.match(e.message, /dnglab: run corepack pnpm tools:fetch \(its last pass copies the runtime file from hugin once hugin is in place\)/);
      assert.doesNotMatch(e.message, /delete the folder of dnglab/);
      return true;
    });
  });

  it('checks the files IN THE BUILD FOLDER (what a person installs), not the ones it copied from', async () => {
    fetched('ffmpeg', { 'bin/ffmpeg.exe': ['kernel32.dll'] });
    const copy = (from, to) => writeFileSync(to, peBytes({ imports: ['kernel32.dll', 'only-in-the-copy.dll'] }));
    await assert.rejects(build({ toolsIo: { link: () => { throw new Error('no links'); }, copy } }), /ffmpeg\/ffmpeg needs only-in-the-copy\.dll/);
  });

  it('checks AIM\'s own Node too (it is placed at <out>/node, not under tools): its program is read in the build folder with the same function', async () => {
    const SHA = 'ab'.repeat(32);
    const withNode = { platforms: { [KEY]: { node: { provides: ['node'], version: '24.9.9', kind: 'zip', sha256: SHA, files: [{ from: 'node.exe', to: 'node.exe' }, { from: 'LICENSE', to: 'LICENSE' }] }, tools: { ffmpeg: tool({ provides: ['ffmpeg'] }) } } } };
    fetched('ffmpeg', { 'bin/ffmpeg.exe': ['kernel32.dll'] });
    mkdirSync(path.join(vendor(), 'node'), { recursive: true });
    writeFileSync(path.join(vendor(), 'node', 'node.exe'), peBytes({ imports: ['kernel32.dll', 'zzz.dll'] }));
    writeFileSync(path.join(vendor(), 'node', 'LICENSE'), 'Node.js is licensed for use as follows');
    writeFileSync(path.join(vendor(), 'node', '.aim-tool.json'), JSON.stringify({ tool: 'node', version: '24.9.9', sha256: SHA }));
    await assert.rejects(build({ manifest: withNode, withNode: true }), (e) => {
      assert.match(e.message, /NEEDS +node\/node needs zzz\.dll/);
      assert.match(e.message, /node: delete the folder of node under the tools folder, then run corepack pnpm tools:fetch --only=node/);
      return true;
    });
    writeFileSync(path.join(vendor(), 'node', 'node.exe'), peBytes({ imports: ['kernel32.dll'] }));
    const lines = [];
    await build({ manifest: withNode, withNode: true, log: (l) => lines.push(l) });
    assert.ok(lines.some((l) => /meet their imports \(2 tools checked in the build folder\)/.test(l)), lines.join('\n'));
  });

  it('is for Windows: another platform places no Windows program and the guard is not run', async () => {
    fetched('ffmpeg', { 'bin/ffmpeg.exe': ['nothing-of-windows.dll'] });
    const lines = [];
    await build({ platform: 'linux', log: (l) => lines.push(l) });
    assert.ok(!lines.some((l) => /meet their imports/.test(l)));
  });

  it('runs on the tools of the desktop build too (it goes through buildApp), from where tools:fetch put them', async () => {
    const elsewhere = path.join(dir, 'main-checkout', 'vendor', 'tools', KEY);
    mkdirSync(path.join(elsewhere, 'ffmpeg', 'bin'), { recursive: true });
    writeFileSync(path.join(elsewhere, 'ffmpeg', 'bin', 'ffmpeg.exe'), peBytes({ imports: ['kernel32.dll', 'zzz.dll'] }));
    writeFileSync(path.join(elsewhere, 'ffmpeg', '.aim-tool.json'), '{}');
    const only = { platforms: { [KEY]: { tools: { ffmpeg: tool({ provides: ['ffmpeg'] }) } } } };
    await assert.rejects(build({ manifest: only, toolsFromFetchedDir: true, env: { AIM_BUNDLED_TOOLS_DIR: elsewhere } }), /NEEDS +ffmpeg\/ffmpeg needs zzz\.dll/);
  });
});

describe("the native modules of the build folder load on a PC with nothing but Windows", () => {
  const KEY = 'win32-x64';
  const RUNTIME_FILES = ['vcruntime140.dll', 'vcruntime140_1.dll'];
  const runtime = { into: 'bin', files: RUNTIME_FILES, name: 'Microsoft Visual C++ Runtime 2015-2022', licenceUrl: 'https://visualstudio.microsoft.com/license-terms/vs2022-cruntime/', note: 'Microsoft\'s' };
  const manifest = { platforms: { [KEY]: { tools: { hugin: { provides: ['enfuse'], version: '1', kind: 'msi-admin', ships: false, runtime } } } } };
  const ARGON2_REL = path.join('apps', 'web', 'modules', 'argon2.node');
  const vendor = () => path.join(root, 'vendor', 'tools', KEY);
  const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

  /** The web's password module in the standalone output, as it imports VCRUNTIME140 and VCRUNTIME140_1 on the real one. */
  function putArgon2(imports = ['KERNEL32.dll', 'VCRUNTIME140.dll', 'VCRUNTIME140_1.dll']) {
    put(path.join(root, 'apps', 'web', '.next', 'standalone', ARGON2_REL), peBytes({ imports }));
  }

  /** A fetched Hugin with the runtime files its marker records, as `tools:fetch` leaves it. */
  function fetchHugin() {
    const records = RUNTIME_FILES.map((name) => {
      const bytes = peBytes({ imports: ['KERNEL32.dll'], delayImports: [name] });
      put(path.join(vendor(), 'hugin', 'bin', name), bytes);
      return { name, from: `System64/${name}`, size: bytes.length, sha256: sha(bytes) };
    });
    put(path.join(vendor(), 'hugin', '.aim-tool.json'), JSON.stringify({ tool: 'hugin', runtime: records }));
  }

  const build = (options = {}) => buildApp({ root, out, platform: 'win32', arch: 'x64', manifest, run: fakeRun([]), buildHelper: fakeHelper, env: {}, ...options });

  it('places the two runtime files beside the web password module and says so, in the build\'s own output', async () => {
    putArgon2();
    fetchHugin();
    const lines = [];
    await build({ log: (l) => lines.push(l) });
    const beside = path.join(out, 'web', ARGON2_REL, '..');
    assert.deepEqual(readdirSync(beside).toSorted((a, b) => a.localeCompare(b)), ['argon2.node', ...RUNTIME_FILES].toSorted((a, b) => a.localeCompare(b)));
    assert.ok(lines.some((l) => l.startsWith('build-app: web/apps/web/modules/argon2.node: placed vcruntime140.dll (')), lines.join('\n'));
    assert.ok(lines.includes('build-app: the 2 native modules of the worker and the web meet their imports'), lines.join('\n'));
  });

  it('a developer\'s build with no fetched tools says what a PC then needs and the command that fetches, and goes on', async () => {
    putArgon2();
    const lines = [];
    await build({ log: (l) => lines.push(l) });
    assert.ok(existsSync(path.join(out, 'VERSION')));
    assert.deepEqual(readdirSync(path.join(out, 'web', ARGON2_REL, '..')), ['argon2.node'], 'nothing was placed');
    const said = lines.filter((l) => l.includes('argon2.node needs VCRUNTIME140.dll'));
    assert.equal(said.length, 1, lines.join('\n'));
    assert.match(said[0], /Microsoft Visual C\+\+ Runtime 2015-2022, which is Microsoft's and is not part of Windows, and this build cannot place them: there are no fetched tools to take them from .* To have them: run corepack pnpm tools:fetch\.$/);
    assert.ok(lines.some((l) => /build-app: 2 native modules read; 1 cannot meet their imports on a PC that has nothing but Windows \(above\)/.test(l)), lines.join('\n'));
  });

  it('the desktop build (the tools from the fetched folder) refuses the same folder: no installer is made from modules that do not load', async () => {
    putArgon2();
    await assert.rejects(build({ toolsFromFetchedDir: true }), (e) => {
      assert.match(e.message, /^build-app: the build folder .+ holds native modules that would not load on a PC that has nothing but Windows:\n {2}- web\/apps\/web\/modules\/argon2\.node needs VCRUNTIME140\.dll, VCRUNTIME140_1\.dll, which are neither beside it nor among Windows' own DLLs: /);
      assert.match(e.message, /To have them: run corepack pnpm tools:fetch\.\nNothing is packaged from this build folder\.$/);
      return true;
    });
  });

  it('and the desktop build with the files to place completes the folder', async () => {
    putArgon2();
    fetchHugin();
    await build({ toolsFromFetchedDir: true, log: () => undefined });
    assert.ok(existsSync(path.join(out, 'web', ARGON2_REL, '..', 'vcruntime140_1.dll')));
  });

  it('an import that nothing carries fails the build in either mode, naming the module and the DLL', async () => {
    putArgon2(['KERNEL32.dll', 'libzzz.dll']);
    for (const toolsFromFetchedDir of [false, true]) {
      await assert.rejects(build({ toolsFromFetchedDir }), /web\/apps\/web\/modules\/argon2\.node needs libzzz\.dll, which is neither beside it nor among Windows' own DLLs: on a PC that does not have it the module cannot be loaded/);
    }
  });

  it('reads nothing on a platform that is not Windows (a PE image is what it reads)', async () => {
    put(path.join(root, 'apps', 'web', '.next', 'standalone', ARGON2_REL), 'not a PE image');
    const lines = [];
    await build({ platform: 'linux', arch: 'x64', log: (l) => lines.push(l) });
    assert.equal(lines.some((l) => l.includes('native module')), false);
  });
});

// ── Linux: a bundled tool's links in the build folder, and AIM's Linux Node ─────────────────────────────────────────────────────────────────────
// Hugin's Debian libraries are full of links. The rule (scripts/tool-links.mjs, proven over a made-up tree on every machine in tool-links.test.mjs): a link INSIDE a tool's folder is carried as the
// same RELATIVE link when it leads inside that folder; any other link fails the build. The cases that make a real relative link need a privilege on Windows, so they run on Linux
// (scripts/platform-skips.json: `posix-fs`); the rules that hold everywhere (a Windows build folder holds copies only, a junction is never a relative link) are the cases first below.

describe('a link in a tool folder, on every machine', () => {
  const tool = { provides: ['enfuse'], version: '1', kind: 'deb-set', ships: true };

  it('a Windows build folder holds copies only: a link in a tool is refused as it always was, with the words it always had', () => {
    const base = path.join(root, 'vendor', 'tools', 'win32-x64', 'hugin');
    put(path.join(base, 'enfuse.exe'), 'E');
    put(path.join(base, '.aim-tool.json'), '{}');
    link(path.join(root, 'apps'), path.join(base, 'junction'));
    const manifest = { platforms: { 'win32-x64': { tools: { hugin: tool } } } };
    assert.throws(() => copyTools({ root, out: path.join(dir, 'w'), platform: 'win32', arch: 'x64', manifest, log: () => undefined }), (e) => e.message === `${path.join(base, 'junction')} is a link: a build folder holds copies only`);
  });

  it('a Linux build folder refuses a link that is not relative (a junction or an absolute link leads to an absolute place), naming the link and making no link', () => {
    const base = path.join(root, 'vendor', 'tools', 'linux-x64', 'hugin');
    put(path.join(base, 'usr', 'bin', 'enfuse'), 'E');
    put(path.join(base, '.aim-tool.json'), '{}');
    link(path.join(root, 'apps'), path.join(base, 'usr', 'abs'));
    const manifest = { platforms: { 'linux-x64': { tools: { hugin: tool } } } };
    const made = path.join(dir, 'l');
    assert.throws(() => copyTools({ root, out: made, platform: 'linux', arch: 'x64', manifest, log: () => undefined }), (e) => e.message.startsWith(`${path.join(base, 'usr', 'abs')} is a link to `) && /absolute path|backslash/.test(e.message));
    assert.deepEqual(findLinks(made), [], 'no link was made');
  });

  it('only Linux has a tool link: macOS, like Windows, holds copies only', () => {
    const base = path.join(root, 'vendor', 'tools', 'darwin-arm64', 'hugin');
    put(path.join(base, 'enfuse'), 'E');
    put(path.join(base, '.aim-tool.json'), '{}');
    link(path.join(root, 'apps'), path.join(base, 'junction'));
    const manifest = { platforms: { 'darwin-arm64': { tools: { hugin: tool } } } };
    assert.throws(() => copyTools({ root, out: path.join(dir, 'm'), platform: 'darwin', arch: 'arm64', manifest, log: () => undefined }), /is a link: a build folder holds copies only/);
  });

  it('the final check refuses every link under a build folder that is not a tool link (the stray ones are counted, the tool names are what was placed)', () => {
    const made = path.join(dir, 'f');
    put(path.join(made, 'worker', 'x'), 'x');
    link(path.join(root, 'apps'), path.join(made, 'worker', 'link'));
    put(path.join(made, 'tools', 'linux-x64', 'hugin', 'x'), 'x');
    link(path.join(root, 'apps'), path.join(made, 'tools', 'linux-x64', 'hugin', 'abs'));
    link(path.join(root, 'apps'), path.join(made, 'tools', 'linux-x64', 'unknown'));
    const found = findForbiddenLinks(made, { platform: 'linux', key: 'linux-x64', tools: ['hugin'] });
    assert.deepEqual(found.stray, [path.join(made, 'tools', 'linux-x64', 'unknown'), path.join(made, 'worker', 'link')]);
    assert.equal(found.broken.length, 1);
    assert.ok(found.broken[0].startsWith(`${path.join(made, 'tools', 'linux-x64', 'hugin', 'abs')} is a link to `), found.broken[0]);
    const windows = findForbiddenLinks(made, { platform: 'win32', key: 'win32-x64', tools: ['hugin'] });
    assert.equal(windows.stray.length, 3, 'on Windows every link is a stray one');
    assert.deepEqual(windows.broken, []);
  });
});

const NOT_LINUX = process.platform !== 'linux' && 'Linux only: a relative symbolic link needs a privilege on Windows, and an execute bit has no meaning there (the rule runs over a made-up tree in tool-links.test.mjs on every machine)';

describe('a Linux tool with its links in the build folder', { skip: NOT_LINUX }, () => {
  const KEY = 'linux-x64';
  const tool = (over = {}) => ({ provides: ['p'], version: '1', kind: 'deb-set', ships: true, ...over });
  const manifest = { platforms: { [KEY]: { tools: { hugin: tool({ provides: ['enfuse'] }), ffmpeg: tool({ provides: ['ffmpeg'], kind: 'tar.xz' }) } } } };
  const vendor = () => path.join(dir, 'vendor', 'tools', KEY);
  const BIG = 'B'.repeat(LINK_MIN_BYTES);
  const MARKER_TEXT = JSON.stringify({ schema: 1, tool: 'hugin', run: { libraryPath: ['usr/lib/x86_64-linux-gnu'], path: ['usr/bin'] } });
  const byName = (a, b) => a.localeCompare(b);

  /** A relative link `target` at `at`, made with its folder. */
  const sym = (target, at) => {
    mkdirSync(path.dirname(at), { recursive: true });
    symlinkSync(target, at);
  };
  /** A file with the exact mode (the umask does not touch a chmod). */
  const file = (at, text, mode) => {
    put(at, text);
    chmodSync(at, mode);
  };

  /** What the set of Debian packages leaves: the library chain, a merged /lib, a folder link, a dangling one, a link up and over, and one that sorts before the folders it leads to. */
  const LINKS = {
    'usr/lib/x86_64-linux-gnu/libfoo.so.1': 'libfoo.so.1.2.3',
    'usr/lib/x86_64-linux-gnu/libfoo.so': 'libfoo.so.1',
    'usr/lib/hugin': 'x86_64-linux-gnu',
    lib: 'usr/lib',
    'usr/lib/gone': 'missing/target',
    'usr/share/doc/foo': '../../lib/x86_64-linux-gnu',
    'a-first': 'usr/lib/x86_64-linux-gnu',
  };
  const LINK_PATHS = Object.keys(LINKS).map((l) => `hugin/${l}`).toSorted(byName);
  function fakeHugin(base) {
    const hugin = path.join(base, 'hugin');
    file(path.join(hugin, 'usr', 'bin', 'enfuse'), 'ENFUSE', 0o755);
    file(path.join(hugin, 'usr', 'bin', 'notes.txt'), 'NOTES', 0o644);
    file(path.join(hugin, 'usr', 'lib', 'x86_64-linux-gnu', 'libfoo.so.1.2.3'), 'LIBFOO', 0o644);
    file(path.join(hugin, 'usr', 'lib', 'x86_64-linux-gnu', 'libbig.so'), BIG, 0o644);
    for (const [at, target] of Object.entries(LINKS)) sym(target, path.join(hugin, ...at.split('/')));
    put(path.join(hugin, '.aim-tool.json'), MARKER_TEXT);
    return hugin;
  }
  const placedBase = (made) => path.join(made, 'tools', KEY);
  const copy = (base, made, options = {}) => copyTools({ root, out: made, platform: 'linux', arch: 'x64', manifest, log: () => undefined, env: { AIM_BUNDLED_TOOLS_DIR: base }, fromFetched: true, ...options });
  /** Every entry of a folder, by relative path with `/`. */
  const entries = (folder) => readdirSync(folder, { recursive: true }).map((n) => n.replaceAll('\\', '/')).toSorted(byName);

  it('carries the links as the very same relative links, never as copies: nothing is resolved or made absolute, no file is doubled, a dangling one stays dangling', () => {
    const base = vendor();
    const hugin = fakeHugin(base);
    const made = path.join(dir, 'a');
    const result = copy(base, made);
    for (const [at, target] of Object.entries(LINKS)) {
      const placed = path.join(placedBase(made), 'hugin', ...at.split('/'));
      assert.equal(lstatSync(placed).isSymbolicLink(), true, at);
      assert.equal(readlinkSync(placed), target, `${at} keeps its text`);
    }
    const lib = path.join(placedBase(made), 'hugin', 'usr', 'lib');
    assert.equal(readFileSync(path.join(lib, 'x86_64-linux-gnu', 'libfoo.so.1.2.3'), 'utf8'), 'LIBFOO');
    assert.equal(existsSync(path.join(lib, 'gone')), false, 'the dangling link leads to nothing');
    assert.equal(readFileSync(path.join(placedBase(made), 'hugin', 'lib', 'x86_64-linux-gnu', 'libfoo.so'), 'utf8'), 'LIBFOO', 'a chain through a folder link reads the library');
    assert.deepEqual(entries(path.join(placedBase(made), 'hugin')), entries(hugin), 'the same names as the fetched folder');
    assert.deepEqual(findLinks(path.join(placedBase(made), 'hugin')).map((l) => path.relative(placedBase(made), l).replaceAll('\\', '/')).toSorted(byName), LINK_PATHS);
    const bytes = 'ENFUSE'.length + 'NOTES'.length + 'LIBFOO'.length + BIG.length + MARKER_TEXT.length;
    assert.deepEqual(result.placed, [{ name: 'hugin', files: 5, linked: 1, copied: 4, bytes }], 'the links are no files and no bytes');
    assert.deepEqual(result.links.map((l) => l.at).toSorted(byName), LINK_PATHS);
  });

  it('keeps the execute bit of a program and the marker of the tool (what the worker reads to run it)', () => {
    const base = vendor();
    fakeHugin(base);
    const made = path.join(dir, 'b');
    copy(base, made);
    const placed = path.join(placedBase(made), 'hugin');
    assert.equal(statSync(path.join(placed, 'usr', 'bin', 'enfuse')).mode & 0o111, 0o111);
    assert.equal(statSync(path.join(placed, 'usr', 'bin', 'notes.txt')).mode & 0o111, 0, 'a plain file has none');
    assert.equal(readFileSync(path.join(placed, '.aim-tool.json'), 'utf8'), MARKER_TEXT, 'the marker is copied as it is');
  });

  it('writes every folder and file before the first link, never into a place that exists, and never through a link: a spy sees each write, links named to sort first', () => {
    const base = vendor();
    fakeHugin(base);
    const made = path.join(dir, 'c');
    const events = [];
    /** What must hold at each write: nothing is at `target` yet, and no folder from the tool's own down to its folder is a link. */
    const guard = (kind, target) => {
      assert.throws(() => lstatSync(target), { code: 'ENOENT' }, `${kind} ${target}: the place is free`);
      let current = path.join(placedBase(made), 'hugin');
      for (const part of path.relative(current, path.dirname(target)).split(path.sep).filter((p) => p !== '')) {
        current = path.join(current, part);
        assert.equal(lstatSync(current).isSymbolicLink(), false, `${kind} ${target}: ${current} is no link`);
      }
      events.push(kind);
    };
    const io = {
      link: (s, t) => {
        guard('link', t);
        linkSync(s, t);
      },
      copy: (s, t, flag) => {
        guard('copy', t);
        copyFileSync(s, t, flag);
      },
      symlink: (target, at) => {
        guard('symlink', at);
        symlinkSync(target, at);
      },
    };
    copy(base, made, io);
    assert.equal(events.filter((e) => e === 'symlink').length, Object.keys(LINKS).length);
    assert.equal(events.includes('link'), true, 'the big file went by hard link');
    assert.equal(events.lastIndexOf('copy') < events.indexOf('symlink') && events.lastIndexOf('link') < events.indexOf('symlink'), true, `links last: ${events.join(' ')}`);
  });

  it('never reuses a place that exists: a tool folder that is already a link to somewhere is not written into, and the build stops', () => {
    const base = vendor();
    fakeHugin(base);
    const made = path.join(dir, 'd');
    const outside = path.join(dir, 'outside');
    put(path.join(outside, 'sentinel'), 'S');
    sym(outside, path.join(placedBase(made), 'hugin'));
    assert.throws(() => copy(base, made), { code: 'EEXIST' });
    assert.deepEqual(readdirSync(outside), ['sentinel'], 'nothing was written through the link');
  });

  /** One link added to the fetched folder that the rule refuses, and the words the build says about it. */
  const refusals = [
    ['a link to another tool (inside the tools folder, not inside its own tool)', (hugin) => sym('../../../ffmpeg/bin/ffmpeg', path.join(hugin, 'usr', 'lib', 'sibling')), "leads outside its tool's folder"],
    ['an absolute link', (hugin) => sym('/usr/lib/libx.so.1', path.join(hugin, 'usr', 'lib', 'absolute')), 'an absolute path'],
    ['a link up past the top of the tool', (hugin) => sym('../../../../elsewhere', path.join(hugin, 'usr', 'lib', 'above')), "leads outside its tool's folder"],
    [
      'two links that each stay inside as text and together leave (up -> .., esc -> up/..)',
      (hugin) => {
        sym('..', path.join(hugin, 'a', 'up'));
        sym('up/..', path.join(hugin, 'a', 'esc'));
      },
      "leads outside its tool's folder",
    ],
  ];
  for (const [title, add, words] of refusals) {
    it(`refuses ${title}, naming it, with nothing written outside the tool's folder and no link made`, () => {
      const base = vendor();
      const hugin = fakeHugin(base);
      put(path.join(base, 'ffmpeg', 'bin', 'ffmpeg'), 'F');
      put(path.join(base, 'ffmpeg', '.aim-tool.json'), '{}');
      add(hugin);
      const made = path.join(dir, 'e');
      assert.throws(() => copy(base, made), (e) => e.message.includes(words) && e.message.includes(path.join(base, 'hugin')) && e.message.includes('relative'), title);
      assert.deepEqual(findLinks(made), [], 'no link was made');
      assert.deepEqual(readdirSync(placedBase(made)), ['hugin'], 'only the tool folder it was placing');
      assert.equal(existsSync(path.join(dir, 'elsewhere')), false);
    });
  }

  it('the build ends with exactly those links: a link left in the worker by the deploy is still refused, counted alone', async () => {
    const base = vendor();
    fakeHugin(base);
    put(path.join(base, 'ffmpeg', 'bin', 'ffmpeg'), 'F');
    put(path.join(base, 'ffmpeg', '.aim-tool.json'), '{}');
    const build = (options = {}) => buildApp({ root, out, platform: 'linux', arch: 'x64', manifest, run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined, env: { AIM_BUNDLED_TOOLS_DIR: base }, toolsFromFetchedDir: true, ...options });
    const lines = [];
    await build({ log: (l) => lines.push(l) });
    assert.deepEqual(findLinks(out).map((l) => path.relative(out, l).replaceAll('\\', '/')).toSorted(byName), LINK_PATHS.map((l) => `tools/${KEY}/${l}`).toSorted(byName));
    assert.ok(lines.some((l) => /tools: hugin \(5 files, 1 linked, 4 copied, 7 links\), ffmpeg \(2 files, 0 linked, 2 copied\)/.test(l)), lines.join('\n'));
    const stray = fakeRun([], { afterDeploy: (target) => sym('better-sqlite3', path.join(target, 'node_modules', 'linked')) });
    await assert.rejects(build({ run: stray }), /the build folder holds 1 link\(s\), for example .*linked: it must hold copies only/);
  });

  it('a link that leaves its tool, seen by the final check (made after the copy): refused with the same words', () => {
    const base = vendor();
    fakeHugin(base);
    const made = path.join(dir, 'g');
    copy(base, made);
    sym('../../../worker', path.join(placedBase(made), 'hugin', 'usr', 'bin', 'later'));
    const found = findForbiddenLinks(made, { platform: 'linux', key: KEY, tools: ['hugin'] });
    assert.deepEqual(found.stray, []);
    assert.equal(found.broken.length, 1);
    assert.ok(found.broken[0].startsWith(`${path.join(placedBase(made), 'hugin', 'usr', 'bin', 'later')} is a link that leads outside its tool's folder`), found.broken[0]);
  });
});

describe("AIM's own Node on Linux: node/bin/node", { skip: NOT_LINUX }, () => {
  const KEY = 'linux-x64';
  const SHA = 'ab'.repeat(32);
  const node = () => ({ provides: ['node'], version: '24.9.9', kind: 'tar.gz', sha256: SHA, files: [{ from: 'node-v24.9.9-linux-x64/bin/node', to: 'bin/node' }, { from: 'node-v24.9.9-linux-x64/LICENSE', to: 'LICENSE' }] });
  const manifest = { platforms: { [KEY]: { node: node(), tools: {} } } };
  const vendor = () => path.join(root, 'vendor', 'tools', KEY);

  /** Node as `tools:fetch --only=node` leaves it on Linux: bin/node with its execute bit, the licence and the marker. */
  function fetchedNode(mode = 0o755) {
    const program = path.join(vendor(), 'node', 'bin', 'node');
    put(program, 'NODE-ELF');
    chmodSync(program, mode);
    put(path.join(vendor(), 'node', 'LICENSE'), 'Node.js is licensed for use as follows');
    put(path.join(vendor(), 'node', '.aim-tool.json'), JSON.stringify({ tool: 'node', version: '24.9.9', sha256: SHA }));
  }
  const build = (options = {}) => buildApp({ root, out, platform: 'linux', arch: 'x64', manifest, run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined, env: {}, ...options });

  it('--with-node puts bin/node (executable) and the licence in <out>/node/, and not a node/node', async () => {
    fetchedNode();
    await build({ withNode: true });
    assert.deepEqual(readdirSync(path.join(out, 'node'), { recursive: true }).map((n) => n.replaceAll('\\', '/')).toSorted((a, b) => a.localeCompare(b)), ['bin', 'bin/node', 'LICENSE']);
    assert.equal(readFileSync(path.join(out, 'node', 'bin', 'node'), 'utf8'), 'NODE-ELF');
    assert.equal(statSync(path.join(out, 'node', 'bin', 'node')).mode & 0o111, 0o111, 'the copy keeps the execute bit');
    assert.equal(statSync(path.join(out, 'node', 'bin', 'node')).nlink, 1, 'a copy, not a link to the fetched file');
  });

  it('refuses a fetched Node whose program has no execute bit, one that lacks its licence and one whose program is a link, naming what is wrong', async () => {
    fetchedNode(0o644);
    await assert.rejects(build({ withNode: true }), (e) => e.message.includes(path.join(vendor(), 'node', 'bin', 'node')) && /is not executable/.test(e.message) && /delete that folder, then fetch/.test(e.message));
    rmSync(path.join(vendor(), 'node'), { recursive: true });
    fetchedNode();
    rmSync(path.join(vendor(), 'node', 'LICENSE'));
    await assert.rejects(build({ withNode: true }), /lacks LICENSE/);
    rmSync(path.join(vendor(), 'node'), { recursive: true });
    fetchedNode();
    rmSync(path.join(vendor(), 'node', 'bin', 'node'));
    symlinkSync('/usr/bin/node', path.join(vendor(), 'node', 'bin', 'node'));
    await assert.rejects(build({ withNode: true }), /bin[\\/]node is a link: a build folder holds copies only/);
  });
});

// ── Linux: nothing in a build folder is writable by its group or by others ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Next's bundler (Turbopack) writes its output with the fixed mode 0664 whatever the umask (measured in the lane image: with umask 077 the files its JavaScript wrote were 600 and the 23 of 26 files of
// .next/static and the 810 of 838 of .next/server that its native writer made were 664), and every copy keeps a mode; a package must not hold what its group or others may write. The Linux build clears
// those two bits as its last step and then refuses any entry that still has one.

describe('the write bits of the group and of others in a Linux build folder', () => {
  /** A made tree: a 664 file, a 666 file, a 775 folder, a 775 program, and a link to a file OUTSIDE the tree whose mode is 666. */
  function madeTree() {
    const tree = path.join(dir, 'tree');
    put(path.join(tree, 'a', 'chunk.js'));
    put(path.join(tree, 'a', 'wide.txt'));
    put(path.join(tree, 'prog'));
    mkdirSync(path.join(tree, 'open'), { recursive: true });
    put(path.join(tree, 'open', 'inner.txt'));
    const outside = path.join(dir, 'outside.txt');
    put(outside);
    chmodSync(outside, 0o666);
    symlinkSync(outside, path.join(tree, 'link-out'));
    chmodSync(path.join(tree, 'a', 'chunk.js'), 0o664);
    chmodSync(path.join(tree, 'a', 'wide.txt'), 0o666);
    chmodSync(path.join(tree, 'prog'), 0o775);
    chmodSync(path.join(tree, 'open', 'inner.txt'), 0o644);
    chmodSync(path.join(tree, 'open'), 0o775);
    return { tree, outside };
  }
  const modeOf = (file) => lstatSync(file).mode & 0o7777;

  it('are cleared on everything under the folder, the execute bits and the other bits kept, a link left alone and nothing followed out of the folder', { skip: NOT_LINUX }, () => {
    const { tree, outside } = madeTree();
    assert.deepEqual(findGroupOtherWritable(tree).map((e) => path.relative(tree, e.path)).toSorted(), [path.join('a', 'chunk.js'), path.join('a', 'wide.txt'), 'open', 'prog']);
    assert.equal(clearGroupOtherWrite(tree), 4);
    assert.deepEqual(findGroupOtherWritable(tree), []);
    assert.deepEqual([modeOf(path.join(tree, 'a', 'chunk.js')), modeOf(path.join(tree, 'a', 'wide.txt')), modeOf(path.join(tree, 'open')), modeOf(path.join(tree, 'prog')), modeOf(path.join(tree, 'open', 'inner.txt'))], [0o644, 0o644, 0o755, 0o755, 0o644]);
    assert.equal(modeOf(outside), 0o666, 'the file a link points to, outside the folder, is not touched');
    assert.equal(readlinkSync(path.join(tree, 'link-out')), outside, 'the link itself is as it was');
    assert.equal(clearGroupOtherWrite(tree), 0, 'a second pass finds nothing to clear');
  });

  it('are found by name and mode (a link has none of its own and is never judged), the folder itself included', { skip: NOT_LINUX }, () => {
    const { tree } = madeTree();
    chmodSync(tree, 0o775);
    const found = findGroupOtherWritable(tree);
    assert.equal(found.length, 5);
    assert.deepEqual(found.find((e) => e.path === path.join(tree, 'a', 'chunk.js')), { path: path.join(tree, 'a', 'chunk.js'), mode: 0o664 });
    assert.ok(found.some((e) => e.path === tree && e.mode === 0o775));
    assert.ok(!found.some((e) => e.path.endsWith('link-out')));
  });

  it('a link to a FOLDER is neither followed nor changed: the folder it points to (outside the tree) and what is in it keep their modes, and nothing under the link is listed or cleared', { skip: NOT_LINUX }, () => {
    const { tree } = madeTree();
    const aside = path.join(dir, 'aside');
    put(path.join(aside, 'inner.txt'));
    chmodSync(path.join(aside, 'inner.txt'), 0o666);
    chmodSync(aside, 0o777);
    symlinkSync(aside, path.join(tree, 'link-dir'));
    assert.ok(!findGroupOtherWritable(tree).some((e) => e.path.includes('link-dir') || e.path.includes('aside')));
    clearGroupOtherWrite(tree);
    assert.deepEqual([modeOf(aside), modeOf(path.join(aside, 'inner.txt'))], [0o777, 0o666]);
    assert.equal(readlinkSync(path.join(tree, 'link-dir')), aside);
  });

  it('a set-uid file, a set-gid file and a sticky folder keep those bits: only the two write bits go', { skip: NOT_LINUX }, () => {
    const tree = path.join(dir, 'bits');
    put(path.join(tree, 'suid'));
    put(path.join(tree, 'sgid'));
    mkdirSync(path.join(tree, 'sticky'), { recursive: true });
    chmodSync(path.join(tree, 'suid'), 0o4775);
    chmodSync(path.join(tree, 'sgid'), 0o2775);
    chmodSync(path.join(tree, 'sticky'), 0o1777);
    assert.deepEqual([modeOf(path.join(tree, 'suid')), modeOf(path.join(tree, 'sgid')), modeOf(path.join(tree, 'sticky'))], [0o4775, 0o2775, 0o1777]);
    assert.equal(clearGroupOtherWrite(tree), 3);
    assert.deepEqual([modeOf(path.join(tree, 'suid')), modeOf(path.join(tree, 'sgid')), modeOf(path.join(tree, 'sticky'))], [0o4755, 0o2755, 0o1755]);
    assert.deepEqual(findGroupOtherWritable(tree), []);
  });

  it('are asked about by a fake file system on every machine: the walk uses lstat and the clear changes only what the mask says (links skipped)', () => {
    const entries = new Map([
      ['/f', { mode: 0o40775, kind: 'dir' }], ['/f/a', { mode: 0o100664, kind: 'file' }], ['/f/b', { mode: 0o100644, kind: 'file' }], ['/f/l', { mode: 0o120777, kind: 'link' }],
    ]);
    const at = (file) => entries.get(file.replaceAll('\\', '/'));
    const lstat = (file) => ({ mode: at(file).mode, isSymbolicLink: () => at(file).kind === 'link', isDirectory: () => at(file).kind === 'dir' });
    const readdir = (dirName) => (dirName.replaceAll('\\', '/') === '/f' ? ['a', 'b', 'l'] : []);
    const chmods = [];
    const joined = { lstat, readdir };
    assert.deepEqual(findGroupOtherWritable('/f', joined).map((e) => [e.path.replaceAll('\\', '/'), e.mode]), [['/f', 0o775], ['/f/a', 0o664]]);
    assert.equal(clearGroupOtherWrite('/f', { ...joined, chmod: (file, mode) => chmods.push([file.replaceAll('\\', '/'), mode]) }), 2);
    assert.deepEqual(chmods, [['/f', 0o755], ['/f/a', 0o644]]);
  });
});

describe('an entry the build may not change', () => {
  it('ends the clearing with a sentence that names the entry and its mode, not a bare error number, and keeps the error as its cause', () => {
    const entries = new Map([['/f', { mode: 0o40755 }], ['/f/shared.bin', { mode: 0o100664 }]]);
    const at = (file) => entries.get(file.replaceAll('\\', '/'));
    const lstat = (file) => ({ mode: at(file).mode, isSymbolicLink: () => false, isDirectory: () => file.replaceAll('\\', '/') === '/f' });
    const refused = Object.assign(new Error("EPERM: operation not permitted, chmod '/f/shared.bin'"), { code: 'EPERM' });
    const chmod = () => {
      throw refused;
    };
    assert.throws(
      () => clearGroupOtherWrite('/f', { lstat, readdir: () => ['shared.bin'], chmod }),
      (error) => error.message.includes('a Linux build folder may not hold an entry its group or others can write, and the build may not change') && error.message.includes('shared.bin (mode 664)')
        && error.message.includes('EPERM: operation not permitted') && error.cause === refused,
    );
  });
});

describe('the last step of a Linux build', () => {
  const linuxBuild = (extra = {}) => buildApp({ root, out, platform: 'linux', run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined, modes: true, ...extra });

  it('clears the write bits of the group and of others once everything is in the build folder, before the links are judged, and says how many it cleared', async () => {
    const seen = [];
    const lines = [];
    await linuxBuild({
      log: (line) => lines.push(line),
      findWritable: () => [],
      clearWritable: (folder) => {
        seen.push([folder, existsSync(path.join(folder, 'VERSION')), existsSync(path.join(folder, 'web')), existsSync(path.join(folder, 'worker'))]);
        return 7;
      },
    });
    assert.deepEqual(seen, [[out, true, true, true]]);
    assert.ok(lines.includes(`build-app: the group and others may no longer write 7 entries of ${out}`), lines.join('\n'));
  });

  it('refuses an entry that still has one, naming it, its mode and how many there are, and says what the folder must hold', async () => {
    const left = [{ path: path.join(out, 'web', 'apps', 'web', '.next', 'static', 'chunk.js'), mode: 0o664 }, { path: path.join(out, 'x'), mode: 0o666 }];
    await assert.rejects(linuxBuild({ clearWritable: () => 0, findWritable: () => left }), (e) => e.message.includes('the build folder holds 2 entries that its group or others may write, for example')
      && e.message.includes(path.join('web', 'apps', 'web', '.next', 'static', 'chunk.js')) && e.message.includes('(mode 664)'));
  });

  it('does nothing for a Windows build, and nothing for a machine whose file system keeps no modes (the same build run elsewhere)', async () => {
    let asked = 0;
    const count = { clearWritable: () => (asked += 1), findWritable: () => (asked += 1, [{ path: 'x', mode: 0o666 }]) };
    await buildApp({ root, out, platform: 'win32', run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined, modes: true, ...count });
    await buildApp({ root, out, platform: 'linux', run: fakeRun([]), buildHelper: fakeHelper, log: () => undefined, modes: false, ...count });
    assert.equal(asked, 0);
  });
});

// Node's rmSync ignores its retry options on Windows (it fails with EPERM after no time at all), so the build's own folder, emptied before a build, goes through the waiting removal (scripts/remove-waiting.mjs), which is tried.
describe('build-app.mjs: its removals wait for a lock', () => {
  it('imports removeWaiting and gives no rmSync retry options', () => {
    const source = readFileSync(path.join(import.meta.dirname, 'build-app.mjs'), 'utf8');
    assert.match(source, /import \{ removeWaiting \} from '\.\/remove-waiting\.mjs';/);
    assert.ok(!/maxRetries|retryDelay/.test(source), 'no removal of the script is given retry options');
  });
});
