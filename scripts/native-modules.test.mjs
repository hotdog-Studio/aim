// Tests for scripts/native-modules.mjs (Task w3mod, Jenkins build 22): the native modules (.node files) of AIM's app folder must load on a PC that has nothing but
// Windows. Every PE here is made of bytes built in the test (scripts/test-pe.mjs) and every folder is made under the temp folder: no program is downloaded and no
// real folder of tools is an input. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { lockedPackages } from './build-app.mjs';
import { findNativeModules, modulesWord, nativeModuleProblems, nativeModules, proveNativeModules, runtimeFilesOf, unmetSentence } from './native-modules.mjs';
import { peBytes } from './test-pe.mjs';
import { loadManifest, MARKER } from './tools-manifest.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const KEY = 'win32-x64';
const manifest = loadManifest();
const RUNTIME = ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll', 'vcomp140.dll'];
const ARGON2 = 'web/node_modules/@node-rs/argon2-win32-x64-msvc/argon2.win32-x64-msvc.node';
const SQLITE = 'worker/node_modules/better-sqlite3/build/Release/better_sqlite3.node';

let dir;
let root;
let appDir;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'aim-native-modules-'));
  root = path.join(dir, 'repo');
  appDir = path.join(dir, 'app');
  mkdirSync(root, { recursive: true });
  mkdirSync(appDir, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Writes `bytes` (or a PE made of `options`) at `rel` under `base`, making its folders. */
function put(base, rel, content = {}) {
  const file = path.join(base, ...rel.split('/'));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, Buffer.isBuffer(content) ? content : peBytes(content));
  return file;
}

/** The argon2 stand-in: imports the two runtime files it needs on a PC with nothing but Windows (as the real binding does). */
const argon2 = () => put(appDir, ARGON2, { imports: ['bcryptprimitives.dll', 'KERNEL32.dll', 'VCRUNTIME140.dll', 'VCRUNTIME140_1.dll', 'api-ms-win-crt-runtime-l1-1-0.dll'] });
/** The sqlite stand-in: imports KERNEL32 only and delay-loads the host (how an addon finds node.exe). */
const sqlite = () => put(appDir, SQLITE, { imports: ['KERNEL32.dll'], delayImports: ['node.exe'] });

const toolsDir = () => path.join(root, 'vendor', 'tools', KEY);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * The fetched Hugin the way `tools:fetch` leaves it: the four runtime files in `bin` and a marker that records them (name, where from, size, sha256).
 * `runtime: false` is a folder fetched before AIM kept them: no file, no record.
 */
function fetchHugin({ runtime = true, base = toolsDir() } = {}) {
  const records = [];
  for (const name of RUNTIME) {
    const bytes = peBytes({ imports: ['KERNEL32.dll'], delayImports: [name] });
    if (runtime) put(path.join(base, 'hugin'), `bin/${name}`, bytes);
    records.push({ name, from: `System64/${name}`, size: bytes.length, sha256: sha(bytes) });
  }
  put(path.join(base, 'hugin'), 'bin/enfuse.exe', { imports: ['KERNEL32.dll'] });
  writeFileSync(path.join(base, 'hugin', MARKER), JSON.stringify({ schema: 1, tool: 'hugin', version: '2025.0.1', kind: 'msi-admin', ...(runtime ? { runtime: records } : {}) }));
}

/** Every file of `base` as `relative path -> sha256`, to see what a call changed. */
function snapshot(base) {
  const files = {};
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) walk(file);
      else files[path.relative(base, file).split(path.sep).join('/')] = sha(readFileSync(file));
    }
  };
  walk(base);
  return files;
}

const run = (options = {}) => nativeModules({ appDir, root, manifest, key: KEY, env: {}, ...options });
const fetched = (name) => readFileSync(path.join(toolsDir(), 'hugin', 'bin', name));

describe('which files are native modules', () => {
  it("finds every .node file under the app folder except under tools/ (their own check reads those), whatever the top-level folder", async () => {
    argon2();
    sqlite();
    put(appDir, 'tools/win32-x64/hugin/bin/ignored.node', {});
    put(appDir, 'node/other.node', {});
    put(appDir, 'extras/deep/er/x.NODE', {});
    put(appDir, 'web/apps/web/.next/node_modules/better-sqlite3-abc/build/Release/better_sqlite3.node', {});
    put(appDir, 'worker/node_modules/pkg/readme.txt.node.txt', Buffer.from('x'));
    put(appDir, 'worker/tools/inside-a-package/kept.node', {});
    const found = await findNativeModules(appDir);
    assert.deepEqual(found.map((m) => m.rel), ['extras/deep/er/x.NODE', 'node/other.node', 'web/apps/web/.next/node_modules/better-sqlite3-abc/build/Release/better_sqlite3.node', ARGON2, SQLITE, 'worker/tools/inside-a-package/kept.node'].toSorted((a, b) => a.localeCompare(b)));
  });

  it('a module outside worker/ and web/ is read and judged like any other, and one under tools/ is not read at all', async () => {
    put(appDir, 'extras/x.node', { imports: ['KERNEL32.dll', 'libzzz.dll'] });
    put(appDir, 'tools/win32-x64/hugin/bin/ignored.node', { imports: ['libzzz.dll'] });
    const done = await run();
    assert.equal(done.modules, 1);
    assert.equal(done.problems.length, 1);
    assert.ok(done.problems[0].startsWith('extras/x.node needs libzzz.dll, which is neither beside it'), done.problems[0]);
  });

  it('follows no link, and a build folder with neither part has no module', async () => {
    const outside = path.join(dir, 'outside');
    put(outside, 'x.node', {});
    mkdirSync(path.join(appDir, 'web'), { recursive: true });
    symlinkSync(outside, path.join(appDir, 'web', 'linked'), 'junction');
    assert.deepEqual(await findNativeModules(appDir), []);
    assert.deepEqual(await findNativeModules(path.join(dir, 'nowhere')), []);
  });
});

describe("Microsoft's runtime is placed beside the module that needs it", () => {
  it('copies the two files, byte for byte, beside the module and says so in one line; a module that needs nothing is untouched', async () => {
    argon2();
    sqlite();
    fetchHugin();
    const before = snapshot(appDir);
    const done = await run();
    assert.deepEqual(done.problems, []);
    assert.deepEqual(done.cannot, []);
    assert.equal(done.modules, 2);
    const beside = path.join(appDir, path.dirname(ARGON2));
    assert.deepEqual(readFileSync(path.join(beside, 'vcruntime140.dll')), fetched('vcruntime140.dll'));
    assert.deepEqual(readFileSync(path.join(beside, 'vcruntime140_1.dll')), fetched('vcruntime140_1.dll'));
    const after = snapshot(appDir);
    assert.deepEqual(Object.keys(after).filter((file) => !(file in before)).sort(), [path.dirname(ARGON2) + '/vcruntime140.dll', path.dirname(ARGON2) + '/vcruntime140_1.dll'], 'nothing else is written, anywhere in the folder');
    for (const [file, hash] of Object.entries(before)) assert.equal(after[file], hash, `${file} is unchanged`);
    assert.equal(done.lines.length, 1);
    assert.match(done.lines[0], new RegExp(`^${ARGON2.replaceAll('.', '\\.')}: placed vcruntime140\\.dll \\(${fetched('vcruntime140.dll').length} bytes\\), vcruntime140_1\\.dll \\(${fetched('vcruntime140_1.dll').length} bytes\\) beside it, from the fetched hugin \\(bin/vcruntime140\\.dll, bin/vcruntime140_1\\.dll\\): Microsoft Visual C\\+\\+ Runtime 2015-2022, which is Microsoft's, not the project's \\(licence https://`));
  });

  it('a folder that was completed reads clean afterwards, with no placing of its own', async () => {
    argon2();
    fetchHugin();
    const done = await run();
    assert.deepEqual([done.problems, done.cannot], [[], []]);
    const again = await nativeModuleProblems({ appDir, root, manifest, key: KEY, env: {} });
    assert.deepEqual(again, { modules: 1, problems: [] });
  });

  it('is idempotent: a second run over the same folder places nothing, says nothing and changes nothing', async () => {
    argon2();
    fetchHugin();
    await run();
    const first = snapshot(appDir);
    const second = await run();
    assert.deepEqual({ lines: second.lines, cannot: second.cannot, problems: second.problems }, { lines: [], cannot: [], problems: [] });
    assert.deepEqual(snapshot(appDir), first);
  });

  it('takes the files from where the build finds the fetched tools: AIM_BUNDLED_TOOLS_DIR names the platform folder itself', async () => {
    argon2();
    const elsewhere = path.join(dir, 'elsewhere', KEY);
    fetchHugin({ base: elsewhere });
    const done = await run({ env: { AIM_BUNDLED_TOOLS_DIR: elsewhere } });
    assert.deepEqual([done.problems, done.cannot], [[], []]);
    assert.ok(statSync(path.join(appDir, path.dirname(ARGON2), 'vcruntime140.dll')).isFile());
  });

  it('copies and never links: the placed file has its own bytes and the fetched file can go', async () => {
    argon2();
    fetchHugin();
    await run();
    rmSync(path.join(toolsDir(), 'hugin'), { recursive: true });
    assert.equal(statSync(path.join(appDir, path.dirname(ARGON2), 'vcruntime140_1.dll')).size, peBytes({ imports: ['KERNEL32.dll'], delayImports: ['vcruntime140_1.dll'] }).length);
  });

  it('never overwrites: the copy is made with the exclusive flag', async () => {
    argon2();
    fetchHugin();
    const flags = [];
    await run({ copyFile: async (from, to, mode) => { flags.push(mode); copyFileSync(from, to, mode); } });
    assert.deepEqual(flags, [1, 1], 'COPYFILE_EXCL for each of the two files');
  });

  it('knows the runtime files from the manifest, not from a list of module names', () => {
    assert.deepEqual([...runtimeFilesOf(manifest, KEY).keys()].sort(), [...RUNTIME].sort());
    assert.equal(runtimeFilesOf(manifest, KEY).get('vcruntime140.dll').lender, 'hugin');
    assert.equal(runtimeFilesOf(manifest, 'linux-x64').size, 0);
  });

  it('a module that needs a runtime file that is not one of the manifest\'s four fails like any other missing DLL', async () => {
    put(appDir, ARGON2, { imports: ['KERNEL32.dll', 'concrt140.dll'] });
    fetchHugin();
    const done = await run();
    assert.equal(done.problems.length, 1);
    assert.match(done.problems[0], /^web\/node_modules\/@node-rs\/argon2-win32-x64-msvc\/argon2\.win32-x64-msvc\.node needs concrt140\.dll, which is neither beside it nor among Windows' own DLLs: on a PC that does not have it the module cannot be loaded, so AIM's web would not answer and the app would show its failure page\. AIM carries no copy of it/);
  });
});

describe('an import nothing carries fails with a sentence that names the module, the DLL and what it means', () => {
  it('for the web and for the worker, one sentence per DLL', async () => {
    put(appDir, ARGON2, { imports: ['KERNEL32.dll', 'zlib1.dll', 'libpng16.dll'] });
    put(appDir, SQLITE, { imports: ['KERNEL32.dll', 'libfoo.dll'] });
    const done = await run();
    assert.deepEqual(done.cannot, []);
    assert.equal(done.problems.length, 3);
    assert.ok(done.problems.some((p) => p.startsWith(`${SQLITE} needs libfoo.dll, which is neither beside it nor among Windows' own DLLs: `) && p.includes("AIM's worker would not start")));
    assert.ok(done.problems.some((p) => p.includes(`${ARGON2} needs zlib1.dll`) && p.includes("AIM's web would not answer")));
  });

  it('a module that is not a PE image is a problem too, and says why', async () => {
    put(appDir, SQLITE, Buffer.from('binary'));
    const done = await run();
    assert.equal(done.problems.length, 1);
    assert.match(done.problems[0], new RegExp(`^${SQLITE.replaceAll('.', '\\.')}: better_sqlite3\\.node cannot be read as a Windows program \\(.*too short for a DOS header`));
  });

  it("an addon's delayed host import is no note, and another delayed DLL that is nowhere is said and is not a failure", async () => {
    put(appDir, SQLITE, { imports: ['KERNEL32.dll'], delayImports: ['node.exe', 'dbghelp2.dll'] });
    const done = await run();
    assert.deepEqual([done.problems, done.cannot], [[], []]);
    assert.deepEqual(done.notes, [`${SQLITE} delay-loads dbghelp2.dll, which is neither beside it nor among Windows' own DLLs (not a failure: it fails only when it calls into it)`]);
  });
});

describe('where the runtime files cannot be had, it says so and goes on (the caller decides)', () => {
  it('no fetched tools at all: one sentence per module that names the module, what a PC needs and the command that fetches', async () => {
    argon2();
    sqlite();
    const before = snapshot(appDir);
    const done = await run();
    assert.deepEqual(done.problems, []);
    assert.deepEqual(done.lines, []);
    assert.equal(done.cannot.length, 1);
    assert.equal(done.cannot[0], `${ARGON2} needs VCRUNTIME140.dll, VCRUNTIME140_1.dll, which are neither beside it nor among Windows' own DLLs: on a PC that does not have them the module cannot be loaded, so AIM's web would not answer and the app would show its failure page. They are files of Microsoft Visual C++ Runtime 2015-2022, which is Microsoft's and is not part of Windows, and this build cannot place them: there are no fetched tools to take them from (hugin is not fetched: ${path.join(toolsDir(), 'hugin', MARKER)} is not there). To have them: run corepack pnpm tools:fetch.`);
    assert.deepEqual(snapshot(appDir), before, 'nothing is written');
  });

  it('a Hugin folder that keeps no runtime files (fetched before AIM kept them): the sentence says to delete it and fetch again', async () => {
    argon2();
    fetchHugin({ runtime: false });
    const done = await run();
    assert.deepEqual(done.problems, []);
    assert.equal(done.cannot.length, 1);
    assert.match(done.cannot[0], /this build cannot place them: the hugin folder in .+ keeps none of the Microsoft Visual C\+\+ Runtime 2015-2022 files \(it was fetched before AIM kept them\)\. To have them: delete the folder of hugin under the tools folder, then run corepack pnpm tools:fetch --only=hugin\.$/);
  });

  it('a fetched file that is not the one the marker recorded is refused, never copied', async () => {
    argon2();
    fetchHugin();
    writeFileSync(path.join(toolsDir(), 'hugin', 'bin', 'vcruntime140.dll'), peBytes({ imports: ['KERNEL32.dll', 'evil.dll'] }));
    const done = await run();
    assert.equal(done.cannot.length, 1);
    assert.match(done.cannot[0], /the fetched hugin cannot give vcruntime140\.dll: hugin\/vcruntime140\.dll changed since hugin was fetched/);
    assert.equal(statSync(path.join(appDir, path.dirname(ARGON2))).isDirectory(), true);
    assert.deepEqual(readdirSync(path.join(appDir, path.dirname(ARGON2))), ['argon2.win32-x64-msvc.node'], 'the runtime files go together or not at all: the good one is not placed either');
  });

  it('AIM_BUNDLED_TOOLS_DIR set to nothing names no tools: said, with what to do', async () => {
    argon2();
    const done = await run({ env: { AIM_BUNDLED_TOOLS_DIR: '' } });
    assert.match(done.cannot[0], /AIM_BUNDLED_TOOLS_DIR is set to nothing, so no fetched tools are looked for\. To have them: unset it, or name the folder that holds the fetched tools\.$/);
  });

  it('a Hugin folder without the files, found through AIM_BUNDLED_TOOLS_DIR: the fix names that folder for the fetch too', async () => {
    argon2();
    const elsewhere = path.join(dir, 'else', KEY);
    fetchHugin({ runtime: false, base: elsewhere });
    const done = await run({ env: { AIM_BUNDLED_TOOLS_DIR: elsewhere } });
    assert.ok(done.cannot[0].endsWith(`then run corepack pnpm tools:fetch --only=hugin --to=${elsewhere.split(path.sep).join('/')}.`), done.cannot[0]);
  });

  it('with AIM_BUNDLED_TOOLS_DIR naming a folder with no Hugin, the command names that folder', async () => {
    argon2();
    const elsewhere = path.join(dir, 'else', KEY);
    mkdirSync(elsewhere, { recursive: true });
    const done = await run({ env: { AIM_BUNDLED_TOOLS_DIR: elsewhere } });
    assert.ok(done.cannot[0].endsWith(`run corepack pnpm tools:fetch --to=${elsewhere.split(path.sep).join('/')}.`));
  });

  it('the read of a finished folder (no placing) fails on the same sentence, and says to build again when Hugin has the files', async () => {
    argon2();
    const none = await nativeModuleProblems({ appDir, root, manifest, key: KEY, env: {} });
    assert.equal(none.modules, 1);
    assert.match(none.problems[0], /this build cannot place them: there are no fetched tools to take them from/);
    fetchHugin();
    const some = await nativeModuleProblems({ appDir, root, manifest, key: KEY, env: {} });
    assert.match(some.problems[0], /The fetched hugin has them: build again and the build places them beside the module\.$/);
    assert.equal(readdirSync(path.join(appDir, path.dirname(ARGON2))).length, 1, 'the read placed nothing');
  });
});

describe('small helpers', () => {
  it('says how many modules', () => {
    assert.equal(modulesWord(1), '1 native module');
    assert.equal(modulesWord(0), '0 native modules');
    assert.equal(modulesWord(3), '3 native modules');
  });

  it('the sentence is singular for one DLL and plural for several', () => {
    assert.match(unmetSentence('worker/a.node', ['x.dll'], 'T'), /needs x\.dll, which is neither .* does not have it the module/);
    assert.match(unmetSentence('worker/a.node', ['x.dll', 'y.dll'], 'T'), /needs x\.dll, y\.dll, which are neither .* does not have them the module/);
  });
});

describe("the web's sharp has the module's file alone: it is completed from the worker's copy of the same version", () => {
  const SHARP = 'node_modules/@img/sharp-win32-x64/lib/sharp-win32-x64-0.35.5.node';
  const LIBVIPS = ['libvips-42.dll', 'libvips-cpp-8.18.7.dll'];

  /** The worker's complete copy: the binding, libvips (which needs the C++ part beside it and DNSAPI of Windows) and the package's own package.json. */
  function workerSharp(version = '0.35.5') {
    put(appDir, `worker/${SHARP}`, { imports: ['KERNEL32.dll', 'libvips-42.dll'] });
    put(appDir, 'worker/node_modules/@img/sharp-win32-x64/lib/libvips-42.dll', { imports: ['KERNEL32.dll', 'DNSAPI.dll', 'libvips-cpp-8.18.7.dll'] });
    put(appDir, 'worker/node_modules/@img/sharp-win32-x64/lib/libvips-cpp-8.18.7.dll', { imports: ['KERNEL32.dll'], delayImports: ['x.dll'] });
    put(appDir, 'worker/node_modules/@img/sharp-win32-x64/package.json', Buffer.from(JSON.stringify({ name: '@img/sharp-win32-x64', version })));
  }
  /** The web's copy as Next's file tracing leaves it: the .node file and package.json, none of the DLLs. */
  function webSharp(version = '0.35.5') {
    put(appDir, `web/${SHARP}`, { imports: ['KERNEL32.dll', 'libvips-42.dll'] });
    put(appDir, 'web/node_modules/@img/sharp-win32-x64/package.json', Buffer.from(JSON.stringify({ name: '@img/sharp-win32-x64', version })));
  }
  const webLib = () => path.join(appDir, 'web', 'node_modules', '@img', 'sharp-win32-x64', 'lib');
  const workerLib = () => path.join(appDir, 'worker', 'node_modules', '@img', 'sharp-win32-x64', 'lib');

  it('copies libvips and what libvips needs beside it, byte for byte, in one line, and writes nothing else', async () => {
    workerSharp();
    webSharp();
    const before = snapshot(appDir);
    const done = await run();
    assert.deepEqual([done.problems, done.cannot], [[], []]);
    for (const name of LIBVIPS) assert.deepEqual(readFileSync(path.join(webLib(), name)), readFileSync(path.join(workerLib(), name)));
    assert.deepEqual(Object.keys(snapshot(appDir)).filter((file) => !(file in before)).sort(), LIBVIPS.map((name) => `web/node_modules/@img/sharp-win32-x64/lib/${name}`));
    assert.equal(done.lines.length, 1);
    assert.equal(done.lines[0], `web/${SHARP}: placed libvips-42.dll (${statSync(path.join(webLib(), 'libvips-42.dll')).size} bytes), libvips-cpp-8.18.7.dll (${statSync(path.join(webLib(), 'libvips-cpp-8.18.7.dll')).size} bytes) beside it, from the worker's copy of the same module (version 0.35.5); the web's copy had the module's file alone`);
    assert.deepEqual(done.notes.map((note) => note.split(' delay-loads ')[0]), [`web/${SHARP}`, `worker/${SHARP}`], 'what libvips delay-loads is said for each module that reaches it, and is no failure');
  });

  it('is idempotent', async () => {
    workerSharp();
    webSharp();
    await run();
    const first = snapshot(appDir);
    const again = await run();
    assert.deepEqual([again.lines, again.cannot, again.problems], [[], [], []]);
    assert.deepEqual(snapshot(appDir), first);
  });

  it("refuses a copy of another version, names both, and copies nothing", async () => {
    workerSharp('0.35.4');
    webSharp('0.35.5');
    const done = await run();
    assert.equal(done.problems.length, 1);
    assert.ok(done.problems[0].startsWith(`web/${SHARP} needs libvips-42.dll, which is neither beside it nor among Windows' own DLLs: `), done.problems[0]);
    assert.ok(done.problems[0].endsWith("The worker has a libvips-42.dll beside its copy of the module, but its version (0.35.4) is not the web's (0.35.5), so it is not taken."), done.problems[0]);
    assert.deepEqual(readdirSync(webLib()), [path.basename(SHARP)]);
  });

  it('a worker module has no other copy to take from: what it lacks fails the build', async () => {
    put(appDir, `worker/${SHARP}`, { imports: ['KERNEL32.dll', 'libvips-42.dll'] });
    const done = await run();
    assert.equal(done.problems.length, 1);
    assert.match(done.problems[0], /^worker\/node_modules\/@img\/sharp-win32-x64\/lib\/sharp-win32-x64-0\.35\.5\.node needs libvips-42\.dll, .*AIM's worker would not start\. AIM carries no copy of it/);
  });

  it('a web module whose worker copy does not have the file either fails, and the web module without any package.json is not completed', async () => {
    put(appDir, `web/${SHARP}`, { imports: ['KERNEL32.dll', 'libvips-42.dll'] });
    put(appDir, `worker/${SHARP}`, { imports: ['KERNEL32.dll'] });
    assert.equal((await run()).problems.length, 1);
    workerSharp();
    const noVersion = await run();
    assert.equal(noVersion.problems.length, 1, 'no package.json beside the web module: its version is not known, so nothing is taken');
    assert.match(noVersion.problems[0], /its version \(0\.35\.5\) is not the web's \(unknown: no package\.json of the module's own package\)/);
  });

  it("only the module's own package gives its version: a package.json higher up (the web's root) is not asked, and the refusal says there is none", async () => {
    workerSharp();
    put(appDir, `web/${SHARP}`, { imports: ['KERNEL32.dll', 'libvips-42.dll'] });
    put(appDir, 'web/package.json', Buffer.from(JSON.stringify({ name: 'web', version: '0.35.5' })));
    const done = await run();
    assert.equal(done.problems.length, 1);
    assert.ok(done.problems[0].endsWith("is not the web's (unknown: no package.json of the module's own package), so it is not taken."), done.problems[0]);
    assert.deepEqual(readdirSync(webLib()), [path.basename(SHARP)]);
  });

  it('a package.json that is not the package\'s own (another name), or that cannot be read, is not climbed past: nothing is taken', async () => {
    workerSharp();
    webSharp();
    put(appDir, 'web/node_modules/@img/sharp-win32-x64/package.json', Buffer.from(JSON.stringify({ name: 'something-else', version: '0.35.5' })));
    assert.match((await run()).problems[0], /not the web's \(unknown: no package\.json of the module's own package\)/);
    put(appDir, 'web/node_modules/@img/sharp-win32-x64/package.json', Buffer.from('{ not json'));
    put(appDir, 'web/node_modules/package.json', Buffer.from(JSON.stringify({ name: '@img/sharp-win32-x64', version: '0.35.5' })));
    assert.match((await run()).problems[0], /not the web's \(unknown: no package\.json of the module's own package\)/);
    assert.deepEqual(readdirSync(webLib()), [path.basename(SHARP)]);
  });

  it('a copy that fails in a later pass takes back what an earlier pass placed beside the module', async () => {
    workerSharp();
    webSharp();
    mkdirSync(path.join(webLib(), 'libvips-cpp-8.18.7.dll'));
    await assert.rejects(run(), /^Error: web\/node_modules\/@img\/sharp-win32-x64\/lib\/sharp-win32-x64-0\.35\.5\.node: could not place libvips-cpp-8\.18\.7\.dll beside it \((EPERM|EEXIST)\)/);
    assert.deepEqual(readdirSync(webLib()).toSorted(), ['libvips-cpp-8.18.7.dll', path.basename(SHARP)], 'libvips-42.dll, placed in the first pass, is removed again');
  });

  it('a take-back that cannot remove a file says so beside the error that ended the placing, and still tries the others', async () => {
    workerSharp();
    webSharp();
    mkdirSync(path.join(webLib(), 'libvips-cpp-8.18.7.dll'));
    const tried = [];
    const remove = async (file, options) => {
      tried.push(path.basename(file));
      if (path.basename(file) === 'libvips-42.dll') throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      rmSync(file, options);
    };
    await assert.rejects(run({ remove }), (error) => {
      assert.ok(error.message.startsWith('web/node_modules/@img/sharp-win32-x64/lib/sharp-win32-x64-0.35.5.node: could not place libvips-cpp-8.18.7.dll beside it'), error.message);
      assert.ok(error.message.endsWith('; and could not remove web/node_modules/@img/sharp-win32-x64/lib/libvips-42.dll (EBUSY) again, so the module is NOT as it was'), error.message);
      assert.ok(error.cause.message.includes('could not place libvips-cpp-8.18.7.dll'));
      return true;
    });
    assert.deepEqual(tried, ['libvips-42.dll']);
  });

  it("the lockfile holds one version of sharp's Windows binding, so the web's copy and the worker's cannot differ", () => {
    const lock = lockedPackages(readFileSync(path.join(ROOT, 'pnpm-lock.yaml'), 'utf8'));
    for (const name of ['@img/sharp-win32-x64', 'sharp']) {
      const versions = [...lock].filter((key) => key.startsWith(`${name}@`));
      assert.equal(versions.length, 1, `${name}: ${versions.join(', ')}`);
    }
  });
});

describe('a copy that fails leaves the module as it was, and says which file and why', () => {
  it('a folder in the way of the second runtime file: the first is not beside the module afterwards, and the sentence names the module, the file and the error\'s code', async () => {
    argon2();
    fetchHugin();
    const beside = path.join(appDir, path.dirname(ARGON2));
    mkdirSync(path.join(beside, 'vcruntime140_1.dll'));
    await assert.rejects(run(), (error) => {
      assert.match(error.message, /^web\/node_modules\/@node-rs\/argon2-win32-x64-msvc\/argon2\.win32-x64-msvc\.node: could not place vcruntime140_1\.dll beside it \((EPERM|EEXIST)\); what was placed beside it before is removed, so the module is as it was$/);
      return true;
    });
    assert.deepEqual(readdirSync(beside).toSorted(), ['argon2.win32-x64-msvc.node', 'vcruntime140_1.dll'], 'vcruntime140.dll is not left beside it; the folder that was in the way is not touched');
    assert.equal(statSync(path.join(beside, 'vcruntime140_1.dll')).isDirectory(), true);
  });
});

describe("the source of a runtime file is checked as the fetch's own last pass checks it (through this seam), and a refused source places nothing", () => {
  const beside = () => path.join(appDir, path.dirname(ARGON2));
  const marker = () => JSON.parse(readFileSync(path.join(toolsDir(), 'hugin', MARKER), 'utf8'));
  const writeMarker = (value) => writeFileSync(path.join(toolsDir(), 'hugin', MARKER), JSON.stringify(value));

  it('a marker whose record has no hash: the file is not taken', async () => {
    argon2();
    fetchHugin();
    const recorded = marker();
    writeMarker({ ...recorded, runtime: recorded.runtime.map((r) => ({ name: r.name, from: r.from, size: r.size })) });
    const done = await run();
    assert.deepEqual(done.problems, []);
    assert.equal(done.cannot.length, 1);
    assert.match(done.cannot[0], /the fetched hugin cannot give vcruntime140\.dll: hugin\/vcruntime140\.dll changed since hugin was fetched \(its marker records sha256 none, the file hashes to [0-9a-f]{12}\)/);
    assert.deepEqual(readdirSync(beside()), ['argon2.win32-x64-msvc.node']);
  });

  it('a junction on the way to the source (hugin/bin leading elsewhere): refused, and nothing is copied through it', async () => {
    argon2();
    fetchHugin();
    const elsewhere = path.join(dir, 'elsewhere-bin');
    renameSync(path.join(toolsDir(), 'hugin', 'bin'), elsewhere);
    symlinkSync(elsewhere, path.join(toolsDir(), 'hugin', 'bin'), 'junction');
    const done = await run();
    assert.equal(done.cannot.length, 1);
    assert.match(done.cannot[0], /the fetched hugin cannot give vcruntime140\.dll: hugin\/bin is a link \(a junction or a symbolic link\): refused, hugin\/vcruntime140\.dll is not taken through it/);
    assert.deepEqual(readdirSync(beside()), ['argon2.win32-x64-msvc.node']);
  });

  it('a source that is not an x64 PE image (an x86 one, and a text file): refused with what it is', async () => {
    argon2();
    fetchHugin();
    const x86 = peBytes({ machine: 'x86', imports: ['KERNEL32.dll'] });
    put(path.join(toolsDir(), 'hugin'), 'bin/vcruntime140.dll', x86);
    const recorded = marker();
    writeMarker({ ...recorded, runtime: recorded.runtime.map((r) => (r.name === 'vcruntime140.dll' ? { ...r, size: x86.length, sha256: sha(x86) } : r)) });
    const first = await run();
    assert.match(first.cannot[0], /the fetched hugin cannot give vcruntime140\.dll: hugin\/vcruntime140\.dll is x86, not x64: refused/);
    put(path.join(toolsDir(), 'hugin'), 'bin/vcruntime140.dll', Buffer.from('MZ but text'));
    writeMarker({ ...recorded, runtime: recorded.runtime.map((r) => (r.name === 'vcruntime140.dll' ? { ...r, sha256: sha(Buffer.from('MZ but text')) } : r)) });
    const second = await run();
    assert.match(second.cannot[0], /hugin\/vcruntime140\.dll is not a PE image, not x64: refused/);
    assert.deepEqual(readdirSync(beside()), ['argon2.win32-x64-msvc.node']);
  });
});

describe("proveNativeModules: the folder's own Node starts a web that can answer (Jenkins build 22)", () => {
  const sentence = 'web/node_modules/@node-rs/argon2-win32-x64-msvc/argon2.win32-x64-msvc.node needs VCRUNTIME140.dll, VCRUNTIME140_1.dll, which are neither beside it nor among Windows\' own DLLs: on a PC that does not have them the module cannot be loaded, so AIM\'s web would not answer and the app would show its failure page. To have them: run corepack pnpm tools:fetch.';
  const input = (over = {}) => ({ platform: 'win32', arch: 'x64', withNode: true, appDir: 'C:\\aim', root: 'C:\\repo', manifest: {}, env: {}, ...over });

  it('on Windows, under the folder\'s own Node, fails with the sentence of the build instead of starting a web that cannot answer', async () => {
    const seen = [];
    const check = async (options) => (seen.push(options), { modules: 2, problems: [sentence] });
    await assert.rejects(proveNativeModules({ ...input(), check }), (error) => {
      assert.equal(error.message, `the build folder's native modules would not load on a PC that has nothing but Windows, so the web would never answer:\n  - ${sentence}`);
      return true;
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].appDir, 'C:\\aim');
    assert.equal(seen[0].key, 'win32-x64');
  });

  it('says how many modules it read when they all meet their imports', async () => {
    const check = async () => ({ modules: 6, problems: [] });
    assert.equal(await proveNativeModules({ ...input(), check }), "the native modules of the build folder meet their imports (6 native modules read): a PC with nothing but Windows loads them");
  });

  it('reads nothing without the folder\'s own Node, or off Windows (the folder is then run by this machine\'s Node, or is no PE)', async () => {
    const check = async () => { throw new Error('read'); };
    assert.equal(await proveNativeModules({ ...input({ withNode: false }), check }), undefined);
    assert.equal(await proveNativeModules({ ...input({ platform: 'linux' }), check }), undefined);
  });
});

describe('what native-modules.mjs imports (it is reached from the native smoke, which runs without the desktop app\'s sources)', () => {
  const SCRIPTS = import.meta.dirname;
  const relativeImports = (file) => [...readFileSync(file, 'utf8').matchAll(/\bfrom '(\.[^']*)'/g)].map((m) => path.resolve(path.dirname(file), m[1]));

  it('imports nothing, directly or through the scripts it imports, from apps/desktop', () => {
    const seen = new Set();
    const queue = [path.join(SCRIPTS, 'native-modules.mjs')];
    while (queue.length > 0) {
      const file = queue.pop();
      if (seen.has(file)) continue;
      seen.add(file);
      for (const resolved of relativeImports(file)) {
        assert.equal(resolved.split(path.sep).join('/').includes('/apps/desktop/'), false, `${path.basename(file)} imports ${path.relative(SCRIPTS, resolved)}: the desktop app's sources`);
        if (resolved.endsWith('.mjs')) queue.push(resolved);
      }
    }
    assert.ok(seen.has(path.join(SCRIPTS, 'pe-needs.mjs')) && seen.has(path.join(SCRIPTS, 'tools-borrow.mjs')), 'the walk read the import lines');
  });
});

describe('proveNativeModules tells the line it resolves with', () => {
  it('to the log it is given, when every module meets its imports, and to none when it reads nothing', async () => {
    const told = [];
    const line = await proveNativeModules({ platform: 'win32', arch: 'x64', withNode: true, appDir: 'a', root: 'r', manifest: {}, env: {}, log: (l) => told.push(l), check: async () => ({ modules: 1, problems: [] }) });
    assert.deepEqual(told, [line]);
    assert.equal(line, 'the native modules of the build folder meet their imports (1 native module read): a PC with nothing but Windows loads them');
    await proveNativeModules({ platform: 'linux', arch: 'x64', withNode: true, appDir: 'a', root: 'r', manifest: {}, env: {}, log: (l) => told.push(l) });
    assert.equal(told.length, 1);
  });
});
