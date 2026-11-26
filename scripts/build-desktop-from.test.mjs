// Tests for `build:desktop --from=<folder>` (Task 231, design 6.10, 6.11): the server folder of an arm64 package is made on an arm64 machine (`build:app --with-node`) and handed to an x64 one,
// which CHECKS it before the packager sees it and never runs anything in it: its VERSION is the release's, its tools key is linux-arm64 and no other, its Node is an arm64 ELF program (the
// header is read), every bundled tool has its marker and its programs, its links pass the build folder's rule, its programs kept their execute bits. The folder is then copied to where the
// packager copies the server folder from, with its relative links and its modes. The cases that need a real symbolic link or a real execute bit run on Linux (scripts/platform-skips.json);
// the rest run over made-up folders on every machine, with the execute bit's test as a seam. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { makeElf } from './elf-fixture.mjs';
import { BUILD_NUMBER_VARIABLES, LINUX_CONFIG_FILE, REQUIRED_FILES_LINUX, SERVER_PARTS, buildDesktop, copyServerFolder, fromFolderProblems } from './build-desktop.mjs';
import { MARKER } from './tools-manifest.mjs';

const VERSION = '1.19.3';
const KEY = 'linux-arm64';
const ARM64 = 0xb7;
const X86_64 = 0x3e;

let dir;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'aim-from-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A manifest of two tools for the architecture: one that keeps its programs at the top or in `bin`, one (a set) whose programs are in `usr/bin`. */
const manifest = {
  platforms: {
    [KEY]: {
      tools: {
        rclone: { provides: ['rclone'], version: '1', kind: 'zip', ships: true },
        hugin: { provides: ['pto_gen', 'enfuse'], version: '1', kind: 'deb-set', ships: true, run: { path: ['usr/bin'] } },
        tiny: { provides: ['tiny'], version: '1', kind: 'zip', ships: false },
      },
    },
  },
};

/** Writes `bytes` to `file`, making its folders. */
function put(file, bytes = 'x') {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, bytes);
}

/** A server folder made on an arm64 machine that is right: VERSION, Node as an arm64 ELF file, both shipped tools with their markers and programs. */
function makeFrom(folder, { version = VERSION, machine = ARM64, key = KEY } = {}) {
  put(path.join(folder, 'VERSION'), `${version}\n`);
  for (const part of ['start.mjs', 'web-entry.mjs', 'lan-door.mjs', 'worker/dist/main.mjs', 'web/apps/web/server.js']) put(path.join(folder, ...part.split('/')), '// part');
  put(path.join(folder, 'node', 'bin', 'node'), makeElf({ machine }));
  put(path.join(folder, 'node', 'LICENSE'), 'MIT');
  put(path.join(folder, 'tools', key, 'rclone', MARKER), '{}');
  put(path.join(folder, 'tools', key, 'rclone', 'rclone'), 'program');
  put(path.join(folder, 'tools', key, 'hugin', MARKER), '{}');
  put(path.join(folder, 'tools', key, 'hugin', 'usr', 'bin', 'pto_gen'), 'program');
  put(path.join(folder, 'tools', key, 'hugin', 'usr', 'bin', 'enfuse'), 'program');
}

const check = (folder, extra = {}) => fromFolderProblems({ folder, version: VERSION, arch: 'arm64', manifest, out: path.join(dir, 'repo', 'dist', 'desktop-aim'), access: () => undefined, writable: () => [], ...extra });

describe('the check of a server folder made on another machine', () => {
  it('finds nothing wrong with an arm64 folder that has everything (the tools\' programs are looked for where the resolver looks: the folder, bin, a set\'s usr/bin)', () => {
    const folder = path.join(dir, 'from');
    makeFrom(folder);
    assert.deepEqual(check(folder), []);
    put(path.join(folder, 'tools', KEY, 'rclone', 'bin', 'rclone'), 'program');
    rmSync(path.join(folder, 'tools', KEY, 'rclone', 'rclone'));
    assert.deepEqual(check(folder), [], 'a program in bin is found too');
  });

  it('says so when the folder is not there, is a file, or is, holds or lies inside the folder the build empties', () => {
    assert.match(check(path.join(dir, 'nothing'))[0], /--from .*nothing does not exist/);
    put(path.join(dir, 'a-file'), 'x');
    assert.match(check(path.join(dir, 'a-file'))[0], /is not a folder/);
    const out = path.join(dir, 'repo', 'dist', 'desktop-aim');
    for (const folder of [out, path.join(out, 'inner'), path.join(dir, 'repo', 'dist'), path.join(dir, 'repo')]) {
      mkdirSync(folder, { recursive: true });
      assert.match(check(folder, { out })[0], /is, holds or lies inside .*desktop-aim, which the build empties before it copies the folder there: name a folder of its own/, folder);
    }
  });

  it('needs the VERSION to be the release\'s, and says what it found', () => {
    const old = path.join(dir, 'old');
    makeFrom(old, { version: '1.18.6' });
    assert.deepEqual(check(old), [`--from ${old}: its VERSION says 1.18.6, not 1.19.3, the release being built`]);
    rmSync(path.join(old, 'VERSION'));
    assert.deepEqual(check(old), [`--from ${old}: it has no VERSION (the release being built is 1.19.3)`]);
  });

  it('needs the server folder\'s own parts, the start script, the worker and the web, as the layout check does after the packager\'s slow step: each missing one is named at once', () => {
    assert.deepEqual(SERVER_PARTS, ['start.mjs', 'web-entry.mjs', 'lan-door.mjs', 'worker/dist/main.mjs', 'web/apps/web/server.js']);
    for (const part of SERVER_PARTS) assert.ok(REQUIRED_FILES_LINUX.includes(`resources/aim/${part}`), `${part} is one of the files the layout check asks of the app`);
    for (const part of SERVER_PARTS) {
      const folder = path.join(dir, part.replaceAll('/', '_'));
      makeFrom(folder);
      rmSync(path.join(folder, ...part.split('/')));
      assert.deepEqual(check(folder), [`--from ${folder}: ${part} is missing: it is not a build:app --with-node folder`], part);
    }
    const folder = path.join(dir, 'a-folder-for-a-part');
    makeFrom(folder);
    rmSync(path.join(folder, 'worker'), { recursive: true });
    mkdirSync(path.join(folder, 'worker', 'dist', 'main.mjs'), { recursive: true });
    assert.match(check(folder)[0], /worker\/dist\/main\.mjs is missing/, 'a folder where the file belongs is no file');
  });

  it('needs the tools folder to be for linux-arm64 and no other: a folder made on an x64 machine is refused, and so is one that holds both', () => {
    const x64 = path.join(dir, 'x64-folder');
    makeFrom(x64, { key: 'linux-x64' });
    const problems = check(x64);
    assert.ok(problems.some((p) => /it has no tools folder for linux-arm64 \(tools\/linux-arm64\) and holds tools\/linux-x64, made for another architecture/.test(p)), problems.join('\n'));
    const both = path.join(dir, 'both');
    makeFrom(both);
    put(path.join(both, 'tools', 'linux-x64', 'rclone', MARKER), '{}');
    assert.deepEqual(check(both), [`--from ${both}: tools/linux-x64 stands beside tools/linux-arm64: a folder is made for one architecture`]);
  });

  it('needs Node at node/bin/node to be an ELF program of the architecture: its header is read (a program for x86-64 is refused, and so is a file that is no program)', () => {
    const wrong = path.join(dir, 'wrong-machine');
    makeFrom(wrong, { machine: X86_64 });
    assert.deepEqual(check(wrong), [`--from ${wrong}: node/bin/node is an x86-64 program, not an AArch64 one: the folder was made for another architecture`]);
    const text = path.join(dir, 'a-script');
    makeFrom(text);
    writeFileSync(path.join(text, 'node', 'bin', 'node'), '#!/bin/sh\necho not a program of the architecture\n');
    assert.match(check(text)[0], /node\/bin\/node is not a program the check can read \(not an ELF file\)/);
    const none = path.join(dir, 'no-node');
    makeFrom(none);
    rmSync(path.join(none, 'node'), { recursive: true });
    assert.deepEqual(check(none), [`--from ${none}: node/bin/node is not there (or is not a plain file)`]);
  });

  it('needs each shipped tool to have its marker and its programs, and a tool the build does not ship is not asked for', () => {
    const folder = path.join(dir, 'tools');
    makeFrom(folder);
    rmSync(path.join(folder, 'tools', KEY, 'rclone', MARKER));
    rmSync(path.join(folder, 'tools', KEY, 'hugin', 'usr', 'bin', 'enfuse'));
    assert.deepEqual(check(folder), [
      `--from ${folder}: tools/linux-arm64/rclone has no ${MARKER}: it is not a fetched tool, or not a complete one`,
      `--from ${folder}: tools/linux-arm64/hugin has no enfuse`,
    ]);
  });

  it('needs the programs to have kept their execute bits (the test of the bit is a seam here): Node and the tools\' programs, each named', () => {
    const folder = path.join(dir, 'modes');
    makeFrom(folder);
    const refuses = (names) => (file) => {
      if (names.some((name) => file.endsWith(name))) throw new Error('EACCES');
    };
    assert.deepEqual(check(folder, { access: refuses([path.join('node', 'bin', 'node'), 'pto_gen']) }), [
      `--from ${folder}: node/bin/node has no execute bit`,
      `--from ${folder}: pto_gen of tools/linux-arm64/hugin has no execute bit`,
    ]);
  });

  it('runs nothing in the folder, and imports nothing that could: the check reads files and headers (its source starts no process)', () => {
    const source = readFileSync(path.join(import.meta.dirname, 'build-desktop.mjs'), 'utf8');
    const from = source.slice(source.indexOf('function nodeProblems('), source.indexOf('export function copyServerFolder('));
    assert.doesNotMatch(from, /spawn|exec(?:File)?Sync|\brun\(|child_process|realRun|import\(/);
    assert.ok(from.includes('parseElf(source)'));
  });
});

describe('the check of a server folder made on another machine: links and real execute bits (Linux only)', { skip: process.platform !== 'linux' && 'Linux only: relative symbolic links need a privilege on Windows, and an execute bit has no meaning there (the rest of the check runs on every machine over made-up folders)' }, () => {
  /** The folder with real execute bits on its programs and a tool's relative library link, checked with the real test of the bit. */
  function realFrom(folder) {
    makeFrom(folder);
    for (const file of ['node/bin/node', `tools/${KEY}/rclone/rclone`, `tools/${KEY}/hugin/usr/bin/pto_gen`, `tools/${KEY}/hugin/usr/bin/enfuse`]) chmodSync(path.join(folder, ...file.split('/')), 0o755);
    const lib = path.join(folder, 'tools', KEY, 'hugin', 'usr', 'lib');
    put(path.join(lib, 'libfoo.so.1.2.3'));
    symlinkSync('libfoo.so.1.2.3', path.join(lib, 'libfoo.so.1'));
    return folder;
  }
  const real = (folder) => fromFolderProblems({ folder, version: VERSION, arch: 'arm64', manifest, out: path.join(dir, 'repo', 'dist', 'desktop-aim') });

  it('finds nothing wrong with real execute bits and a tool\'s own relative link (Hugin\'s libraries)', () => {
    assert.deepEqual(real(realFrom(path.join(dir, 'ok'))), []);
  });

  it('refuses a program without its execute bit, as the build\'s own resolver would (the real X_OK test)', () => {
    const folder = realFrom(path.join(dir, 'no-bit'));
    chmodSync(path.join(folder, 'node', 'bin', 'node'), 0o644);
    chmodSync(path.join(folder, 'tools', KEY, 'rclone', 'rclone'), 0o644);
    assert.deepEqual(real(folder), [`--from ${folder}: node/bin/node has no execute bit`, `--from ${folder}: rclone of tools/linux-arm64/rclone has no execute bit`]);
  });

  it('refuses a tool\'s link that leaves the tool or is absolute, and a link anywhere else, by the build folder\'s rule', () => {
    const folder = realFrom(path.join(dir, 'links'));
    const lib = path.join(folder, 'tools', KEY, 'hugin', 'usr', 'lib');
    symlinkSync('../../../rclone/rclone', path.join(lib, 'libout.so'));
    symlinkSync('/usr/lib/libc.so.6', path.join(lib, 'libabs.so'));
    symlinkSync('start.mjs', path.join(folder, 'start-link.mjs'));
    symlinkSync('../..', path.join(folder, 'tools', KEY, 'hugin', 'up'));
    const problems = real(folder);
    assert.equal(problems.length, 4, problems.join('\n'));
    for (const name of ['libout.so', 'libabs.so', 'start-link.mjs', 'hugin/up']) assert.ok(problems.some((p) => p.includes(name)), name);
  });

  it('runs nothing in the folder: a Node that would write a file when run is not run', () => {
    const folder = realFrom(path.join(dir, 'trap'));
    const marker = path.join(dir, 'RAN');
    writeFileSync(path.join(folder, 'node', 'bin', 'node'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    assert.match(real(folder)[0], /not a program the check can read/);
    assert.equal(existsSync(marker), false);
  });
});

describe('the folder copied to where the packager reads the server folder from', () => {
  it('copies every file, empties the old build folder first, and leaves the source as it was', () => {
    const from = path.join(dir, 'from');
    makeFrom(from);
    const root = path.join(dir, 'repo');
    const out = path.join(root, 'dist', 'desktop-aim');
    put(path.join(out, 'VERSION'), '1.18.0\n');
    put(path.join(out, 'start.mjs'), 'old');
    put(path.join(out, 'old-leftover.txt'), 'old');
    copyServerFolder({ from, out, root });
    assert.equal(existsSync(path.join(out, 'old-leftover.txt')), false);
    assert.equal(readFileSync(path.join(out, 'VERSION'), 'utf8'), `${VERSION}\n`);
    assert.deepEqual(readFileSync(path.join(out, 'node', 'bin', 'node')), readFileSync(path.join(from, 'node', 'bin', 'node')));
    assert.equal(existsSync(path.join(out, 'tools', KEY, 'hugin', 'usr', 'bin', 'pto_gen')), true);
    assert.equal(existsSync(path.join(from, 'VERSION')), true, 'the source is untouched');
  });

  it('refuses to empty a folder that is not an earlier build folder', () => {
    const from = path.join(dir, 'from');
    makeFrom(from);
    const root = path.join(dir, 'repo');
    const out = path.join(root, 'dist', 'desktop-aim');
    put(path.join(out, 'precious.txt'), 'mine');
    assert.throws(() => copyServerFolder({ from, out, root }), /is not empty and is not an earlier build folder/);
    assert.equal(existsSync(path.join(out, 'precious.txt')), true);
  });

  it('keeps a relative link as the same relative link and a program\'s mode (Linux only: it needs real links and bits)', { skip: process.platform !== 'linux' && 'Linux only: relative symbolic links need a privilege on Windows, and an execute bit has no meaning there' }, () => {
    const from = path.join(dir, 'from');
    makeFrom(from);
    const lib = path.join(from, 'tools', KEY, 'hugin', 'usr', 'lib');
    put(path.join(lib, 'libfoo.so.1.2.3'));
    symlinkSync('libfoo.so.1.2.3', path.join(lib, 'libfoo.so.1'));
    chmodSync(path.join(from, 'node', 'bin', 'node'), 0o755);
    const root = path.join(dir, 'repo');
    const out = path.join(root, 'dist', 'desktop-aim');
    copyServerFolder({ from, out, root });
    const copy = path.join(out, 'tools', KEY, 'hugin', 'usr', 'lib', 'libfoo.so.1');
    assert.equal(lstatSync(copy).isSymbolicLink(), true);
    assert.equal(readlinkSync(copy), 'libfoo.so.1.2.3', 'the same relative text, not an absolute path into the source');
    assert.equal(lstatSync(path.join(out, 'node', 'bin', 'node')).mode & 0o777, 0o755);
  });
});

describe('a Linux build from --from, with fake steps', () => {
  /** A stand-in repo, a right arm64 folder and a fake packager that makes the unpacked arm64 app when its command line is run. */
  function world() {
    const root = path.join(dir, 'repo');
    put(path.join(root, 'package.json'), JSON.stringify({ name: 'aim', version: VERSION }));
    const from = path.join(dir, 'from');
    makeFrom(from);
    const steps = [];
    const calls = [];
    const input = {
      root,
      app: path.join(root, 'apps', 'desktop'),
      cli: path.join(root, 'cli.js'),
      outDir: path.join(root, 'dist', 'desktop'),
      serverDir: path.join(root, 'dist', 'desktop-aim'),
      modes: false,
      makeIcons: async () => steps.push('icons'),
      checkDownloads: async () => [],
      checkSystem: () => [],
      log: () => undefined,
      run: async (argv, { cwd, env }) => {
        calls.push({ argv, cwd, env });
        if (argv[0] === process.execPath) {
          const app = path.join(root, 'dist', 'desktop', 'linux-arm64-unpacked');
          for (const file of REQUIRED_FILES_LINUX) put(path.join(app, ...file.split('/')));
          writeFileSync(path.join(app, 'resources', 'app.asar'), asar());
          cpSyncServer(path.join(root, 'dist', 'desktop-aim'), path.join(app, 'resources', 'aim'));
        }
        return 0;
      },
    };
    return { input, from, steps, calls, root };
  }
  /** What the fake packager does with the server folder: puts the tools folder into the app (the layout check needs it there). */
  function cpSyncServer(serverDir, target) {
    put(path.join(target, 'tools', KEY, 'rclone', 'rclone'), 'program');
    assert.equal(existsSync(path.join(serverDir, 'tools', KEY, 'rclone', 'rclone')), true, 'the packager copies from the folder the build made: the --from folder is there');
    writeFileSync(path.join(target, 'VERSION'), `${VERSION}\n`);
  }
  /** An archive header the layout check reads: the shell's five files. */
  function asar() {
    const files = Object.fromEntries(['package.json', 'dist/main.cjs', 'dist/preload.cjs', 'static/starting.html', 'static/failed.html'].map((name) => [name, { size: 0, offset: '0' }]));
    const tree = { files: { 'package.json': files['package.json'], dist: { files: { 'main.cjs': files['dist/main.cjs'], 'preload.cjs': files['dist/preload.cjs'] } }, static: { files: { 'starting.html': files['static/starting.html'], 'failed.html': files['static/failed.html'] } } } };
    const json = Buffer.from(JSON.stringify(tree), 'utf8');
    const padded = Math.ceil(json.length / 4) * 4;
    const head = Buffer.alloc(16);
    head.writeUInt32LE(4, 0);
    head.writeUInt32LE(8 + padded, 4);
    head.writeUInt32LE(4 + padded, 8);
    head.writeUInt32LE(json.length, 12);
    return Buffer.concat([head, json, Buffer.alloc(padded - json.length)]);
  }

  it('checks the folder before anything is built, copies it to dist/desktop-aim, and runs the packager for arm64 on it', async () => {
    const { input, from, steps, calls, root } = world();
    const made = await buildDesktop({
      ...input,
      checkInputs: ({ version }) => fromFolderProblems({ folder: from, version, arch: 'arm64', manifest, out: input.serverDir, access: () => undefined, writable: () => [] }),
      options: { dirOnly: true, target: 'linux', arch: 'arm64', fetch: true, from },
    });
    assert.deepEqual(steps, ['icons']);
    assert.deepEqual(calls.map((c) => c.argv.slice(0, 5)), [['corepack', 'pnpm', '--filter', '@aim/desktop', 'build'], [process.execPath, path.join(root, 'cli.js'), '--config', LINUX_CONFIG_FILE, '--linux']]);
    assert.deepEqual(calls[1].argv.slice(5), ['--arm64', '--publish', 'never', '--dir']);
    assert.ok(BUILD_NUMBER_VARIABLES.every((name) => name in calls[1].env && calls[1].env[name] === undefined));
    assert.equal(readFileSync(path.join(root, 'dist', 'desktop-aim', 'VERSION'), 'utf8'), `${VERSION}\n`, 'the folder was copied where the packager reads it');
    assert.equal(path.basename(made.unpacked), 'linux-arm64-unpacked');
  });

  it('stops before the icons and the shell when the folder is wrong, naming each problem, with the default check', async () => {
    const { input, steps, calls } = world();
    const wrong = path.join(dir, 'wrong');
    makeFrom(wrong, { machine: X86_64, version: '1.18.6' });
    await assert.rejects(
      buildDesktop({ ...input, options: { dirOnly: true, target: 'linux', arch: 'arm64', fetch: true, from: wrong } }),
      (error) => error.message.startsWith('the server folder cannot be made, so nothing is built:\n  --from ') && error.message.includes('its VERSION says 1.18.6, not 1.19.3') && error.message.includes('node/bin/node is an x86-64 program, not an AArch64 one'),
    );
    assert.deepEqual(steps, []);
    assert.deepEqual(calls, []);
    await assert.rejects(buildDesktop({ ...input, options: { dirOnly: true, target: 'linux', arch: 'arm64', fetch: true, from: path.join(dir, 'nowhere') } }), /--from .*nowhere does not exist/);
  });
});

describe('the check of a server folder: nothing its group or others may write (Task 231)', () => {
  it('refuses every entry of the folder that has such a bit, naming it and its mode (the folder is the user\'s: nothing is cleared), at most ten of them and a count of the rest', () => {
    const folder = path.join(dir, 'from-writable');
    makeFrom(folder);
    const found = Array.from({ length: 12 }, (_, n) => ({ path: path.join(folder, 'web', `f${n}.js`), mode: 0o664 }));
    const problems = check(folder, { writable: () => found });
    assert.equal(problems.length, 11);
    assert.equal(problems[0], `--from ${folder}: ${path.join('web', 'f0.js')} is writable by its group or by others (mode 664)`);
    assert.equal(problems.at(-1), `--from ${folder}: and 2 more entries are writable by their group or by others`);
    assert.deepEqual(check(folder), []);
  });

  it('refuses a real 664 file of a real folder, and accepts the same folder cleared (the real walk)', { skip: process.platform !== 'linux' && 'Linux only: it needs real modes' }, () => {
    const folder = path.join(dir, 'from-real-writable');
    makeFrom(folder);
    for (const file of ['node/bin/node', `tools/${KEY}/rclone/rclone`, `tools/${KEY}/hugin/usr/bin/pto_gen`, `tools/${KEY}/hugin/usr/bin/enfuse`]) chmodSync(path.join(folder, ...file.split('/')), 0o755);
    const real = () => fromFolderProblems({ folder, version: VERSION, arch: 'arm64', manifest, out: path.join(dir, 'repo', 'dist', 'desktop-aim') });
    chmodSync(path.join(folder, 'web', 'apps', 'web', 'server.js'), 0o664);
    assert.deepEqual(real(), [`--from ${folder}: ${path.join('web', 'apps', 'web', 'server.js')} is writable by its group or by others (mode 664)`]);
    chmodSync(path.join(folder, 'web', 'apps', 'web', 'server.js'), 0o644);
    assert.deepEqual(real(), []);
  });

  it('copies a server folder with the modes it has (an execute bit stays, a read-only file stays read-only, nothing is widened or cleared)', { skip: process.platform !== 'linux' && 'Linux only: it needs real modes' }, () => {
    const from = path.join(dir, 'modes-from');
    put(path.join(from, 'prog'));
    put(path.join(from, 'readonly.txt'));
    put(path.join(from, 'plain.txt'));
    chmodSync(path.join(from, 'prog'), 0o755);
    chmodSync(path.join(from, 'readonly.txt'), 0o444);
    chmodSync(path.join(from, 'plain.txt'), 0o640);
    const root = path.join(dir, 'repo');
    const out = path.join(root, 'dist', 'desktop-aim');
    copyServerFolder({ from, out, root });
    assert.deepEqual(['prog', 'readonly.txt', 'plain.txt'].map((name) => lstatSync(path.join(out, name)).mode & 0o7777), [0o755, 0o444, 0o640]);
  });
});
