// Tests for scripts/tools-fetch.mjs: `corepack pnpm tools:fetch` against stand-in archives served from a listener on
// 127.0.0.1 that each test starts and closes, with a fake msiexec and a fake Python/pip (the injected `run`). Every safety property of the
// command has its test: a good fetch, a hash mismatch, a truncated download, a redirect to http, hostile archives (a `..`, an absolute and a
// drive-qualified name, a symlink, a junction, 100 000 entries, an entry past the cap), a killed run (a real child process that ends itself),
// a second run, a tool that is there but different, `--from`, `--only`, `--dry-run`, Hugin not unpacking, no Python, the real resolver finding
// the result, nothing left running or listening. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setImmediate } from 'node:timers';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { loopbackRequest, startLoopback } from './test-loopback.mjs';
import { peBytes } from './test-pe.mjs';
import { makeZip } from './test-zip.mjs';
import { downloadFile } from './tools-download.mjs';
import { buildingMarker, cleanLeftovers, fetchTools, findPython, main, measureTree, parseArgs, renameInto, STALE_MS, TEMP_SENTINEL, writeJson } from './tools-fetch.mjs';
import { fakeMsiexec, fakePython } from './test-fake-tools.mjs';
import { LICENCE_MAX_BYTES, MARKER, readFetchState, STATE_FILE, vendorToolsDir } from './tools-manifest.mjs';

const HERE = import.meta.dirname;
const execFileAsync = promisify(execFile);
const sha = (buffer) => createHash('sha256').update(buffer).digest('hex');
const sorted = (list) => list.toSorted((a, b) => a.localeCompare(b));

let root;
let server;
let served;
let clock;

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'aim-fetch-test-'));
  mkdirSync(path.join(root, 'scripts'), { recursive: true });
  writeFileSync(path.join(root, 'scripts', 'delta-requirements.txt'), 'delta==1.0 \\\n    --hash=sha256:abc\n');
  served = new Map();
  clock = Date.now();
  server = await startLoopback((req, res) => {
    const entry = served.get(req.url);
    if (typeof entry === 'function') return entry(req, res);
    if (entry === undefined) return res.writeHead(404).end('no');
    return res.end(entry);
  });
});

afterEach(async () => {
  // Asked BEFORE close(), which destroys what is open: the code under test must have closed every connection by itself (the bound is the machine's slowness, never a pass for a leak).
  const settled = await server.settled();
  const open = server.openSockets();
  await server.close();
  assert.equal(server.isListening(), false, 'the listener must be closed');
  assert.equal(settled, true, `no connection may stay open: ${open} still open 5 s after the run ended`);
  assert.equal(server.openSockets(), 0, 'no connection may stay open');
  rmSync(root, { recursive: true, force: true });
});

const ALPHA = makeZip([{ name: 'alpha-1.0/alpha.exe', data: 'ALPHA-EXE' }, { name: 'alpha-1.0/README.txt', data: 'readme' }]);
const BETA = makeZip([{ name: 'beta/bin/beta.exe', data: 'BETA-EXE' }, { name: 'beta/bin/beta.dll', data: 'BETA-DLL' }, { name: 'beta/doc/x.txt', data: 'x' }]);
const GAMMA_MSI = Buffer.from('FAKE MSI INSTALLER BYTES');

/** The manifest fields every tool has, around `own`. */
const common = (provides, own) => ({
  provides,
  version: '1.0',
  ships: true,
  licence: 'MIT',
  sourceUrl: 'https://example.org/src',
  builtBy: { name: 'the project', thirdParty: false, url: 'https://example.org/build' },
  builtByNote: 'a stand-in for a test',
  readOn: '2026-11-13',
  sources: ['https://example.org/source'],
  ...own,
});
const LIMITS = { maxEntries: 1000, maxUnpackedBytes: 10_000_000 };

/** A manifest of four stand-in tools (a zip by name, a zip by find+beside, an MSI, a pip environment) served by the test's listener. */
function manifestFor({ key = 'win32-x64', exe = '.exe', alpha = ALPHA, beta = BETA, msi = GAMMA_MSI } = {}) {
  const zip = (name, buffer, files) => common([name], { kind: 'zip', url: server.url(`/${name}.zip`), file: `${name}-1.0.zip`, sha256: sha(buffer), size: buffer.length, maxBytes: 50_000_000, files, limits: LIMITS, licenceFiles: [{ kept: files[0].to }] });
  return {
    schema: 1,
    allowedHosts: ['127.0.0.1'],
    redirectHosts: ['127.0.0.1'],
    platforms: {
      [key]: {
        tools: {
          alpha: zip('alpha', alpha, [{ from: `alpha-1.0/alpha${exe}`, to: `alpha${exe}` }]),
          beta: zip('beta', beta, [{ find: `beta${exe}`, to: `bin/beta${exe}`, beside: true }]),
          gamma: common(['gamma'], { kind: 'msi-admin', url: server.url('/gamma.msi'), file: 'gamma-1.0.msi', sha256: sha(msi), size: null, maxBytes: 1_000_000, root: { containing: 'bin/gamma' + exe }, alsoChecks: ['nona'], limits: LIMITS, licenceFiles: [{ kept: 'bin/gamma' + exe }] }),
          delta: common(['delta', 'delta-debug'], { kind: 'pip-venv', requirements: 'scripts/delta-requirements.txt', pythonMinimum: '3.11', ships: false }),
        },
      },
    },
  };
}

function serveGood(manifest = manifestFor()) {
  served.set('/alpha.zip', ALPHA);
  served.set('/beta.zip', BETA);
  served.set('/gamma.msi', GAMMA_MSI);
  return manifest;
}

/**
 * The fake of everything that starts a process: Windows' installer through `runInstaller` (async, as the real one), the system Python through
 * `run` (version check, `-m venv --clear`, `-m pip install`). Records every call in `calls`.
 */
function fakeRun({ platform = 'win32', msi = 'ok', pip = 'ok', python = 'ok', hook, image } = {}) {
  const calls = [];
  const exe = platform === 'win32' ? '.exe' : '';
  const run = (file, args, options = {}) => {
    calls.push({ file, args, options });
    return fakePython({ pip, python, hook }, file, args, platform);
  };
  const runInstaller = async (file, args, options = {}) => {
    calls.push({ file, args, options });
    return fakeMsiexec(msi, args, exe, image);
  };
  return { run, runInstaller, calls };
}

/** A PATH holding a (stand-in) python in a folder of its own. */
function pythonOnPath(platform = 'win32') {
  const dir = path.join(root, 'pybin');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, platform === 'win32' ? 'python.exe' : 'python3'), 'stand-in');
  return { PATH: dir, SystemRoot: String.raw`C:\Windows` };
}

/** What every run in these tests shares: the real downloader over the loopback seam, a clock, no waiting, the Windows directory and a process identity that knows only this process. */
const harnessDeps = () => ({
  download: downloadFile,
  request: loopbackRequest,
  now: () => clock,
  sleep: () => Promise.resolve(),
  systemDirectory: () => String.raw`C:\Windows\System32`,
  identityOf: async (pid) => (pid === process.pid ? 'self' : undefined),
  // The stand-in programs of most tests are a few letters, not PE images: the guard (scripts/pe-needs.mjs) is stood in for, and the tests of the guard in the fetch
  // ("what a program needs") put it back with `deps: { programNeeds: undefined }` and PE bytes built in the test.
  programNeeds: async (file) => ({ program: file, unmet: [], delayed: [], unreadable: [], read: 1 }),
});

/** The result lines of a run (one per tool), without the summary and the notices. */
const toolLines = (lines) => lines.filter((l) => /^(?:fetched|skipped|refused|failed|not-unpacked|not-fetched|completed|not-ready)\s/.test(l));

/** Runs the command with the stand-in world; returns the exit code, the printed lines (stdout), the progress lines and what was run. */
async function runFetch(manifest, options = {}, over = {}) {
  const platform = options.platform ?? 'win32';
  const lines = [];
  const progress = [];
  const runner = over.runner ?? fakeRun({ platform });
  const { exitCode, results } = await fetchTools(
    { root, platform, arch: 'x64', ...options },
    { ...harnessDeps(), manifest, run: runner.run, runInstaller: runner.runInstaller, env: pythonOnPath(platform), log: (l) => lines.push(l), progress: (l) => progress.push(l), ...over.deps },
  );
  return { exitCode, results, lines, progress, calls: runner.calls };
}

/** Runs the child that fetches `only` and ends ITSELF at the stage `killAt`; returns its exit code. */
async function killedChild(manifest, killAt, only = ['alpha']) {
  try {
    // Asynchronous: this process serves the child's download, so its event loop must stay free.
    await execFileAsync(process.execPath, [path.join(HERE, 'test-fetch-child.mjs')], {
      env: { ...process.env, AIM_TEST_FETCH: JSON.stringify({ root, manifest, platform: 'win32', arch: 'x64', only, killAt, pyDir: pythonOnPath().PATH }) },
      encoding: 'utf8',
      timeout: 60_000,
    });
    return 0;
  } catch (e) {
    return e.code;
  }
}

const platformDir = (key = 'win32-x64') => vendorToolsDir(root, key);
const statuses = (results) => Object.fromEntries(results.map((r) => [r.name, r.status]));

describe('a good fetch', () => {
  it('puts every tool in its own folder with a marker, prints one line per tool and a summary, and exits 0', async () => {
    const manifest = serveGood();
    const { exitCode, lines, results, progress } = await runFetch(manifest);
    assert.equal(exitCode, 0, lines.join('\n'));
    assert.deepEqual(statuses(results), { alpha: 'fetched', beta: 'fetched', gamma: 'fetched', delta: 'fetched' });
    assert.equal(toolLines(lines).length, 4, lines.join('\n'));
    assert.equal(lines.at(-1).startsWith('tools:fetch done'), true);
    assert.match(lines.at(-1), /done: 4 fetched/);
    assert.ok(progress.some((l) => /downloading alpha-1\.0\.zip/.test(l)), 'progress goes to stderr, not into the result lines');
    const dir = platformDir();
    assert.equal(readFileSync(path.join(dir, 'alpha', 'alpha.exe'), 'utf8'), 'ALPHA-EXE');
    assert.equal(existsSync(path.join(dir, 'alpha', 'README.txt')), false, 'only the files the manifest names');
    assert.equal(readFileSync(path.join(dir, 'beta', 'bin', 'beta.dll'), 'utf8'), 'BETA-DLL');
    assert.equal(existsSync(path.join(dir, 'beta', 'doc')), false);
    assert.equal(readFileSync(path.join(dir, 'gamma', 'bin', 'gamma.exe'), 'utf8'), 'GAMMA');
    assert.equal(readFileSync(path.join(dir, 'gamma', 'share', 'data.txt'), 'utf8'), 'data');
    assert.equal(existsSync(path.join(dir, 'gamma', 'gamma-1.0.msi')), false, 'the administrative image sits above the product folder');
    assert.deepEqual(sorted(readdirSync(path.join(dir, 'delta', 'bin'))), ['delta-debug.exe', 'delta.exe']);
    const marker = JSON.parse(readFileSync(path.join(dir, 'alpha', MARKER), 'utf8'));
    assert.equal(marker.sha256, sha(ALPHA));
    assert.equal(marker.version, '1.0');
    assert.deepEqual(sorted(readdirSync(dir)).filter((n) => n.startsWith('.tmp-')), [], 'no temporary folder is left');
    assert.equal(existsSync(path.join(dir, STATE_FILE)), false, 'no state file when nothing failed');
  });

  it('is found by the real resolver of the worker through the bundled folder (the way AIM finds it), and by nothing before it is complete', async () => {
    const { createToolResolver } = await import(pathToFileURL(path.join(HERE, '..', 'apps', 'worker', 'src', 'tools.ts')).href);
    const resolver = () => createToolResolver({ platform: 'win32', env: { PATH: '' }, toolsDir: undefined, bundledDir: () => platformDir(), now: () => 0 });
    assert.equal(await resolver().resolve('alpha'), undefined);
    await runFetch(serveGood());
    for (const [name, relative] of [['alpha', 'alpha/alpha.exe'], ['beta', 'beta/bin/beta.exe'], ['gamma', 'gamma/bin/gamma.exe'], ['delta', 'delta/bin/delta.exe'], ['delta-debug', 'delta/bin/delta-debug.exe']]) {
      const found = await resolver().resolve(name);
      assert.deepEqual(found, { name, path: path.join(platformDir(), ...relative.split('/')), via: 'bundled', runnable: true });
    }
  });

  it('starts only msiexec, python and the environment python, each by an absolute path, and never a file it fetched', async () => {
    const runner = fakeRun();
    await runFetch(serveGood(), {}, { runner });
    const files = runner.calls.map((c) => c.file);
    assert.ok(files.every((f) => path.win32.isAbsolute(f) || path.isAbsolute(f)), files.join(', '));
    const unpacked = ['alpha', 'beta', 'gamma'].map((n) => path.join(platformDir(), n));
    for (const file of files) for (const dir of unpacked) assert.ok(!file.startsWith(dir), `${file} is inside a fetched tool`);
    const msiexec = runner.calls.find((c) => /msiexec\.exe$/i.test(c.file));
    assert.equal(msiexec.file, String.raw`C:\Windows\System32\msiexec.exe`);
    assert.deepEqual(msiexec.args.slice(0, 3), ['/a', msiexec.args[1], '/qn']);
    assert.match(msiexec.args[3], /^TARGETDIR=.*msi-stage$/);
    assert.ok(msiexec.options.timeout > 0, 'msiexec has a timeout');
    const pip = runner.calls.find((c) => c.args.includes('pip'));
    for (const flag of ['--require-hashes', '--only-binary=:all:', '--disable-pip-version-check', '-r']) assert.ok(pip.args.includes(flag), flag);
    assert.equal(pip.args.at(-1), path.join(root, 'scripts', 'delta-requirements.txt'));
    assert.ok(pip.options.timeout > 0);
    const venvPython = path.join(platformDir(), 'delta-env', 'Scripts', 'python.exe');
    assert.equal(pip.file, venvPython);
    assert.ok(runner.calls.every((c) => c.args.includes('-I') || /msiexec/i.test(c.file) || c.file === venvPython), 'python runs isolated');
  });

  it('takes the Linux shape too (another key, no .exe, bin/python): the manifest and the code need no redesign', async () => {
    const alpha = makeZip([{ name: 'alpha-1.0/alpha', data: 'ALPHA', unixMode: 0o100755 }]);
    const beta = makeZip([{ name: 'beta/bin/beta', data: 'BETA', unixMode: 0o100755 }, { name: 'beta/bin/libbeta.so', data: 'SO' }]);
    const manifest = serveGood(manifestFor({ key: 'linux-x64', exe: '', alpha, beta }));
    served.set('/alpha.zip', alpha);
    served.set('/beta.zip', beta);
    const runner = fakeRun({ platform: 'linux' });
    const { exitCode, lines, results } = await runFetch(manifest, { platform: 'linux' }, { runner, deps: { findPython: () => '/opt/py/python3' } });
    assert.equal(exitCode, 1, 'gamma (an msi) cannot be unpacked off Windows: it is reported, the others are in place');
    assert.deepEqual(statuses(results), { alpha: 'fetched', beta: 'fetched', gamma: 'not-unpacked', delta: 'fetched' });
    assert.match(toolLines(lines).find((l) => l.includes('gamma')), /can only be unpacked on Windows/);
    assert.ok(runner.calls.every((c) => !/msiexec/.test(c.file)), 'msiexec is never started off Windows');
    assert.ok(existsSync(path.join(platformDir('linux-x64'), 'alpha', 'alpha')), lines.join('\n'));
    assert.ok(existsSync(path.join(platformDir('linux-x64'), 'delta', 'bin', 'delta')));
    assert.ok(existsSync(path.join(platformDir('linux-x64'), 'delta-env', 'bin', 'python')));
  });
});

describe('what a bad download does', () => {
  const noTemp = () => assert.deepEqual(readdirSync(platformDir()).filter((n) => n.startsWith('.tmp-')), []);

  it('a hash mismatch deletes the download, unpacks nothing, says both hashes and goes on with the next tool', async () => {
    const manifest = serveGood();
    served.set('/alpha.zip', Buffer.concat([ALPHA.subarray(0, ALPHA.length - 1), Buffer.from('X')])); // same size, other bytes
    const { exitCode, lines, results } = await runFetch(manifest);
    assert.equal(exitCode, 1);
    assert.equal(statuses(results).alpha, 'failed');
    assert.equal(statuses(results).beta, 'fetched');
    const line = lines.find((l) => l.includes('alpha'));
    assert.ok(line.includes(sha(ALPHA)) && /hashes to [0-9a-f]{64}/.test(line) && /deleted/.test(line), line);
    assert.equal(existsSync(path.join(platformDir(), 'alpha')), false);
    noTemp();
  });

  it('a truncated download (the connection drops) leaves nothing', async () => {
    const manifest = serveGood();
    served.set('/alpha.zip', (req, res) => {
      res.writeHead(200, { 'content-length': String(ALPHA.length) });
      res.write(ALPHA.subarray(0, 40));
      setImmediate(() => req.socket.destroy());
    });
    const { results, lines } = await runFetch(manifest, { only: ['alpha'] });
    assert.equal(statuses(results).alpha, 'failed');
    assert.match(lines[0], /ended early|aborted/i);
    assert.equal(existsSync(path.join(platformDir(), 'alpha')), false);
    noTemp();
  });

  it('a complete but shorter body than the manifest says is refused as a truncated download', async () => {
    const manifest = serveGood();
    served.set('/alpha.zip', ALPHA.subarray(0, ALPHA.length - 10));
    const { results, lines } = await runFetch(manifest, { only: ['alpha'] });
    assert.equal(statuses(results).alpha, 'failed');
    assert.match(lines[0], new RegExp(`received ${ALPHA.length - 10} bytes, expected ${ALPHA.length}`));
    noTemp();
  });

  it('a redirect to http, or to a host off the list, is refused and never followed', async () => {
    const manifest = serveGood();
    for (const location of ['http://127.0.0.1:9/alpha.zip', 'https://downloads.example.net/alpha.zip']) {
      served.set('/alpha.zip', (_req, res) => res.writeHead(302, { location }).end());
      const before = server.requests.length;
      const { results, lines } = await runFetch(manifest, { only: ['alpha'] });
      assert.equal(statuses(results).alpha, 'failed', location);
      assert.match(lines[0], /refused a redirect/);
      assert.equal(server.requests.length - before, 1, 'only the first URL was asked');
    }
  });

  it('tries a download again when the server is busy (a 503, then a 429), waiting 5 s and then 20 s on the injected sleep, and says each retry in one line', async () => {
    const manifest = serveGood();
    const statusOf = [503, 429];
    served.set('/alpha.zip', (_req, res) => {
      const status = statusOf.shift();
      return status === undefined ? res.end(ALPHA) : res.writeHead(status).end('busy');
    });
    const slept = [];
    const { exitCode, results, progress } = await runFetch(manifest, { only: ['alpha'] }, { deps: { sleep: (ms) => Promise.resolve(slept.push(ms)) } });
    assert.equal(exitCode, 0);
    assert.equal(statuses(results).alpha, 'fetched');
    assert.equal(server.requests.filter((r) => r === '/alpha.zip').length, 3);
    assert.deepEqual(slept, [5000, 20_000]);
    const retries = progress.filter((l) => /attempt \d of 3/.test(l));
    assert.equal(retries.length, 2, progress.join('\n'));
    assert.match(retries[0], /alpha-1\.0\.zip: attempt 1 of 3 failed \(HTTP 503 from .*\/alpha\.zip\); trying again in 5 s/);
    assert.match(retries[1], /attempt 2 of 3 failed \(HTTP 429 .*trying again in 20 s/);
    noTemp();
  });

  it('tries again after a connection that drops mid-body, and after three failures the tool fails as before with the attempts said', async () => {
    const manifest = serveGood();
    let cuts = 1;
    served.set('/alpha.zip', (req, res) => {
      if (cuts <= 0) return res.end(ALPHA);
      cuts -= 1;
      res.writeHead(200, { 'content-length': String(ALPHA.length) });
      res.write(ALPHA.subarray(0, 40));
      return setImmediate(() => req.socket.destroy());
    });
    const slept = [];
    const sleep = (ms) => Promise.resolve(slept.push(ms));
    const first = await runFetch(manifest, { only: ['alpha'] }, { deps: { sleep } });
    assert.equal(statuses(first.results).alpha, 'fetched');
    assert.deepEqual(slept, [5000]);
    rmSync(path.join(platformDir(), 'alpha'), { recursive: true });
    served.set('/alpha.zip', (_req, res) => res.writeHead(503).end('busy'));
    const before = server.requests.length;
    const failed = await runFetch(manifest, { only: ['alpha'] }, { deps: { sleep } });
    assert.equal(failed.exitCode, 1);
    assert.equal(statuses(failed.results).alpha, 'failed');
    assert.match(failed.lines[0], /HTTP 503 .*\(tried 3 times\)/);
    assert.equal(server.requests.length - before, 3);
    assert.deepEqual(slept, [5000, 5000, 20_000]);
    noTemp();
  });

  it('never tries again for a 404, a hash that does not match, a cap or a refused redirect: one request, no wait', async () => {
    const manifest = serveGood();
    const slept = [];
    const deps = { sleep: (ms) => Promise.resolve(slept.push(ms)) };
    const cases = [
      ['a 404', (_req, res) => res.writeHead(404).end('no')],
      ['a wrong hash', (_req, res) => res.end(Buffer.concat([ALPHA.subarray(0, ALPHA.length - 1), Buffer.from('X')]))],
      ['a body over the cap', (_req, res) => res.end(Buffer.alloc(60_000_000, 1))],
      ['a body over the cap that never ends', (_req, res) => res.writeHead(200, { 'content-length': '60000000' }).write(Buffer.alloc(1000, 1))],
      ['a refused redirect', (_req, res) => res.writeHead(302, { location: 'https://downloads.example.net/alpha.zip' }).end()],
    ];
    for (const [what, handler] of cases) {
      served.set('/alpha.zip', handler);
      const before = server.requests.length;
      const { results } = await runFetch(manifest, { only: ['alpha'] }, { deps }); // NOSONAR S9382: one case after the other on the one listener
      assert.equal(statuses(results).alpha, 'failed', what);
      assert.equal(server.requests.length - before, 1, what);
    }
    assert.deepEqual(slept, []);
  });

  it('a manifest that breaks a rule (an http URL) is refused before the network is touched', async () => {
    const manifest = serveGood();
    manifest.platforms['win32-x64'].tools.alpha.url = manifest.platforms['win32-x64'].tools.alpha.url.replace('https:', 'http:');
    const { exitCode, lines } = await runFetch(manifest);
    assert.equal(exitCode, 1);
    assert.match(lines.join('\n'), /manifest: .*https/);
    assert.deepEqual(server.requests, []);
    assert.equal(existsSync(platformDir()), false);
  });
});

describe('a hostile archive (its hash is right: the publisher, or someone in the middle of an update, sent it) writes nothing', () => {
  /** Each archive is the tool alpha's, served and hashed as the manifest says, so only the unpacking decides. */
  const cases = [
    ['a .. entry', [{ name: '../../escape.txt', data: 'x' }, { name: 'alpha-1.0/alpha.exe', data: 'A' }], /outside|\.\./],
    ['an absolute entry', [{ name: '/escape.txt', data: 'x' }, { name: 'alpha-1.0/alpha.exe', data: 'A' }], /absolute/],
    ['a drive-qualified entry', [{ name: 'C:/escape.txt', data: 'x' }, { name: 'alpha-1.0/alpha.exe', data: 'A' }], /colon|drive/],
    ['a symlink entry', [{ name: 'alpha-1.0/link', data: '../../x', unixMode: 0o120777 }, { name: 'alpha-1.0/alpha.exe', data: 'A' }], /symbolic link/],
    ['a junction (reparse point) entry', [{ name: 'alpha-1.0/junction', data: '', dosAttrs: 0x400 }, { name: 'alpha-1.0/alpha.exe', data: 'A' }], /reparse/],
    ['an entry that unpacks to more than the cap', [{ name: 'alpha-1.0/alpha.exe', data: Buffer.alloc(200_000) }], /cap of 100000/],
    ['a size that lies', [{ name: 'alpha-1.0/alpha.exe', data: Buffer.alloc(200_000), declaredSize: 5 }], /more than the 5 bytes/],
  ];
  for (const [what, entries, pattern] of cases) {
    it(`refuses ${what}: the tool is not there, no temp is left, nothing is written outside`, async () => {
      const zip = makeZip(entries);
      const manifest = serveGood(manifestFor({ alpha: zip }));
      manifest.platforms['win32-x64'].tools.alpha.limits = { maxEntries: 1000, maxUnpackedBytes: 100_000 };
      served.set('/alpha.zip', zip);
      const { results, lines } = await runFetch(manifest, { only: ['alpha'] });
      assert.equal(statuses(results).alpha, 'failed', lines.join('\n'));
      assert.match(lines[0], pattern);
      assert.deepEqual(readdirSync(platformDir()), [], 'the tools folder is empty: no tool, no temporary folder');
      assert.equal(existsSync(path.join(root, 'escape.txt')) || existsSync(path.join(root, 'vendor', 'escape.txt')) || existsSync(path.join(platformDir(), '..', 'escape.txt')), false);
    });
  }

  it('refuses 100 000 entries (a zip64 archive) under the cap, before unpacking any', async () => {
    const many = Array.from({ length: 100_000 }, (_, i) => ({ name: `d/${i}`, data: '', method: 'store' }));
    const zip = makeZip(many, { zip64Eocd: true });
    const manifest = serveGood(manifestFor({ alpha: zip }));
    served.set('/alpha.zip', zip);
    const { results, lines } = await runFetch(manifest, { only: ['alpha'] });
    assert.equal(statuses(results).alpha, 'failed');
    assert.match(lines[0], /100000 entries, over the cap of 1000/);
    assert.deepEqual(readdirSync(platformDir()), []);
  });

  it('refuses an archive that lacks the entry the manifest names, saying what it holds', async () => {
    const zip = makeZip([{ name: 'something/else.exe', data: 'x' }]);
    const manifest = serveGood(manifestFor({ alpha: zip }));
    served.set('/alpha.zip', zip);
    const { results, lines } = await runFetch(manifest, { only: ['alpha'] });
    assert.equal(statuses(results).alpha, 'failed');
    assert.match(lines[0], /no entry "alpha-1\.0\/alpha\.exe".*something\/else\.exe/);
  });
});

describe('a killed run, a second run, and a tool that is already there', () => {
  it('a killed run leaves a temporary folder that the lookup does not see and no tool; the next run completes, and the leftover goes when it is an hour old', async () => {
    const manifest = serveGood();
    assert.equal(await killedChild(manifest, 'beforeRename'), 137, 'the child ended itself before the rename');
    const dir = platformDir();
    const left = readdirSync(dir).filter((n) => n.startsWith('.tmp-'));
    assert.equal(left.length, 1, left.join(', '));
    assert.match(left[0], /^\.tmp-alpha-[0-9a-f]{8}$/);
    assert.ok(existsSync(path.join(dir, left[0], TEMP_SENTINEL)));
    assert.ok(existsSync(path.join(dir, left[0], 'stage', 'alpha.exe')), 'the unpacked files were there, one folder down');
    const { createToolResolver } = await import(pathToFileURL(path.join(HERE, '..', 'apps', 'worker', 'src', 'tools.ts')).href);
    const resolver = createToolResolver({ platform: 'win32', env: { PATH: '' }, toolsDir: undefined, bundledDir: () => dir, now: () => 0 });
    assert.equal(await resolver.resolve('alpha'), undefined, 'a half tool is never found');
    // The command judges a leftover by the injected clock against the folder's REAL modification time, so both clocks below are stated from that
    // time (the child's speed decides when the folder was made), never from the clock this test started with.
    const madeAt = statSync(path.join(dir, left[0])).mtimeMs;
    // The next run: the leftover is younger than an hour, so it stays (and is reported); the tool is fetched whole.
    clock = madeAt + 5000;
    const second = await runFetch(manifest, { only: ['alpha'] });
    assert.equal(second.exitCode, 0);
    assert.ok(second.progress.some((l) => l.includes(left[0]) && /left by a run that ended less than an hour ago; it goes on a later run/.test(l)));
    assert.ok(existsSync(path.join(dir, left[0])));
    // An hour on, the leftover (which carries the sentinel and is a real folder) is removed.
    clock = madeAt + STALE_MS + 1000;
    const third = await runFetch(manifest, { only: ['alpha'] });
    assert.ok(third.progress.some((l) => l.startsWith('removed ') && l.includes(left[0])), third.progress.join('\n'));
    assert.equal(existsSync(path.join(dir, left[0])), false);
  });

  it('cleanLeftovers removes only a real folder with the sentinel and the age; a folder without it, a file and a link are left', async () => {
    const dir = platformDir();
    mkdirSync(path.join(root, 'elsewhere'), { recursive: true });
    writeFileSync(path.join(root, 'elsewhere', TEMP_SENTINEL), 's');
    writeFileSync(path.join(root, 'elsewhere', 'precious.txt'), 'mine');
    mkdirSync(dir, { recursive: true });
    symlinkSync(path.join(root, 'elsewhere'), path.join(dir, '.tmp-link-dddd0004'), 'junction'); // a real link entry, whose target carries the sentinel
    mkdirSync(path.join(dir, '.tmp-ours-aaaa0001'), { recursive: true });
    writeFileSync(path.join(dir, '.tmp-ours-aaaa0001', TEMP_SENTINEL), 's');
    mkdirSync(path.join(dir, '.tmp-notours-bbbb0002'), { recursive: true });
    writeFileSync(path.join(dir, '.tmp-notours-bbbb0002', 'precious.txt'), 'mine');
    writeFileSync(path.join(dir, '.tmp-afile-cccc0003'), 'a file');
    const old = new Date(Date.now() - 2 * STALE_MS);
    for (const name of ['.tmp-ours-aaaa0001', '.tmp-notours-bbbb0002']) utimesSync(path.join(dir, name), old, old);
    const removed = [];
    const lines = await cleanLeftovers(dir, () => Date.now(), (d) => removed.push(path.basename(d)));
    assert.deepEqual(removed, ['.tmp-ours-aaaa0001']);
    assert.equal(lines.length, 1);
    assert.ok(existsSync(path.join(dir, '.tmp-notours-bbbb0002', 'precious.txt')));
    assert.ok(existsSync(path.join(root, 'elsewhere', 'precious.txt')), 'what a link points to is never removed');
    assert.ok(existsSync(path.join(dir, '.tmp-link-dddd0004')), 'the link itself is left');
  });

  it('a second run skips every tool without a request and leaves the files and markers as they were', async () => {
    const manifest = serveGood();
    await runFetch(manifest);
    const before = server.requests.length;
    const markerBefore = readFileSync(path.join(platformDir(), 'alpha', MARKER), 'utf8');
    clock += 5000;
    const second = await runFetch(manifest);
    assert.equal(second.exitCode, 0);
    assert.deepEqual(statuses(second.results), { alpha: 'skipped', beta: 'skipped', gamma: 'skipped', delta: 'skipped' });
    assert.equal(server.requests.length, before, 'no request for a tool that is in place');
    assert.equal(readFileSync(path.join(platformDir(), 'alpha', MARKER), 'utf8'), markerBefore);
    assert.match(second.lines.at(-1), /done: 4 already in place/);
  });

  it('refuses a folder that is there but is not what the manifest says (no marker, another version, a missing program), never touching it, with no request', async () => {
    const manifest = serveGood();
    const dir = platformDir();
    // alpha: a folder of the user's own, no marker
    mkdirSync(path.join(dir, 'alpha'), { recursive: true });
    writeFileSync(path.join(dir, 'alpha', 'mine.txt'), 'my own build');
    // beta: a marker of another version
    mkdirSync(path.join(dir, 'beta', 'bin'), { recursive: true });
    writeFileSync(path.join(dir, 'beta', MARKER), JSON.stringify({ tool: 'beta', version: '0.9', sha256: 'f'.repeat(64) }));
    writeFileSync(path.join(dir, 'beta', 'bin', 'beta.exe'), 'old beta');
    // gamma: the right marker but a program removed since
    const first = await runFetch(manifest, { only: ['gamma'] });
    assert.equal(first.exitCode, 0);
    rmSync(path.join(dir, 'gamma', 'bin', 'gamma.exe'));
    const before = server.requests.length;
    const snapshot = () => sorted(readdirSync(dir, { recursive: true })).map((p) => `${p}:${statSync(path.join(dir, p)).isFile() ? readFileSync(path.join(dir, p), 'utf8') : 'dir'}`);
    const was = snapshot();
    const { exitCode, results, lines } = await runFetch(manifest, { only: ['alpha', 'beta', 'gamma'] });
    assert.equal(exitCode, 1);
    assert.deepEqual(statuses(results), { alpha: 'refused', beta: 'refused', gamma: 'refused' });
    assert.match(lines[0], /has no marker/);
    assert.match(lines[1], /holds beta 0\.9/);
    assert.match(lines[2], /lacks gamma/);
    for (const line of lines.slice(0, 3)) assert.match(line, /left alone/);
    assert.deepEqual(snapshot(), was, 'not one byte of what was there changed');
    assert.equal(server.requests.length, before);
  });
});

describe('--from, --only and --dry-run', () => {
  it('--from uses the files in a folder, with the same hash check, with no request, and never deletes a file of the user', async () => {
    const manifest = serveGood();
    const from = path.join(root, 'downloads');
    mkdirSync(from);
    writeFileSync(path.join(from, 'alpha-1.0.zip'), ALPHA);
    writeFileSync(path.join(from, 'beta-1.0.zip'), Buffer.concat([BETA.subarray(0, BETA.length - 1), Buffer.from('Z')]));
    writeFileSync(path.join(from, 'gamma-1.0.msi'), GAMMA_MSI);
    const { results, lines } = await runFetch(manifest, { from, only: ['alpha', 'beta', 'gamma'] });
    assert.deepEqual(statuses(results), { alpha: 'fetched', beta: 'failed', gamma: 'fetched' });
    assert.deepEqual(server.requests, [], 'nothing was downloaded');
    assert.match(lines.find((l) => l.includes('beta')), /SHA-256 mismatch.*left where it is/s);
    assert.equal(existsSync(path.join(from, 'beta-1.0.zip')), true, 'a file given with --from is never deleted');
    assert.equal(existsSync(path.join(from, 'alpha-1.0.zip')), true);
    assert.deepEqual(readFileSync(path.join(from, 'alpha-1.0.zip')), ALPHA, 'the user\u2019s bytes are as they were');
    assert.equal(readFileSync(path.join(platformDir(), 'alpha', 'alpha.exe'), 'utf8'), 'ALPHA-EXE');
  });

  it('--from says which file name it wants when one is not in the folder', async () => {
    const from = path.join(root, 'downloads');
    mkdirSync(from);
    const { results, lines } = await runFetch(serveGood(), { from, only: ['alpha'] });
    assert.equal(statuses(results).alpha, 'failed');
    assert.match(lines[0], /alpha-1\.0\.zip is not in .*downloads.*comes from https:\/\/127\.0\.0\.1/);
  });

  it('--only fetches the named tools and nothing else; an unknown name is a usage error that lists the real ones', async () => {
    const manifest = serveGood();
    const { exitCode, results } = await runFetch(manifest, { only: ['beta'] });
    assert.equal(exitCode, 0);
    assert.deepEqual(results.map((r) => r.name), ['beta']);
    assert.deepEqual(readdirSync(platformDir()), ['beta']);
    assert.deepEqual(server.requests, ['/beta.zip']);
    const bad = await runFetch(manifest, { only: ['nope'] });
    assert.equal(bad.exitCode, 2);
    assert.match(bad.lines[0], /--only names nope.*alpha, beta, gamma, delta/);
  });

  it('--dry-run asks nothing of the network and writes nothing, and says what, from where, how large and what is already there', async () => {
    const manifest = serveGood();
    await runFetch(manifest, { only: ['alpha'] });
    const before = server.requests.length;
    const was = sorted(readdirSync(platformDir(), { recursive: true }));
    const { exitCode, lines, calls } = await runFetch(manifest, { dryRun: true });
    assert.equal(exitCode, 0);
    assert.equal(server.requests.length, before);
    assert.deepEqual(calls, []);
    assert.deepEqual(sorted(readdirSync(platformDir(), { recursive: true })), was);
    const text = lines.join('\n');
    assert.match(text, /nothing is downloaded or written/);
    assert.match(text, new RegExp(`alpha 1\\.0: ${server.url('/alpha.zip').replaceAll('.', '\\.')} \\(${(ALPHA.length / 1e6).toFixed(1)} MB, unzip.*already in place: would skip`));
    assert.match(text, /beta 1\.0: .*to fetch/);
    assert.match(text, /gamma 1\.0: .*up to 1\.0 MB, msiexec \/a/);
    assert.doesNotMatch(text, /registers? nothing|no registration/i, 'what an installer writes is not known, and the plan does not say it is nothing');
    assert.match(text, /its own steps with your rights/);
    assert.match(text, /delta 1\.0: pip \(PyPI/);
    assert.match(text, /total download: up to/);
  });

  it('--dry-run on a fresh checkout does not even make the folder', async () => {
    await runFetch(serveGood(), { dryRun: true });
    assert.equal(existsSync(path.join(root, 'vendor')), false);
  });

  it('a platform with no tools in the manifest is said plainly, with the platforms it has, and exits 1', async () => {
    const { exitCode, lines } = await runFetch(serveGood(), { platform: 'darwin', arch: 'arm64' });
    assert.equal(exitCode, 1);
    assert.match(lines[0], /lists no tools for darwin-arm64 \(it lists win32-x64\)/);
  });
});

describe("Hugin's installer not unpacking is a supported state: the others are fetched, the exit code says it, the state is recorded", () => {
  const reasons = [
    ['admin', /code 1925 \(it needs administrator rights\)/],
    ['policy', /code 1625 \(a policy of this machine forbids it\)/],
    ['other', /code 1603/],
    ['timeout', /did not finish within 10 minutes: the installer process the command started and its children were ended.*Windows Installer service.*not touched.*unpack folder was removed/s],
    ['no-nona', /lacks nona/],
    ['cannot-start', /could not be started/],
    ['empty', /no folder holds bin\/gamma\.exe; the installer holds: /],
  ];
  for (const [scenario, pattern] of reasons) {
    it(`when msiexec ${scenario}: gamma is "did not unpack" with the reason, nothing of it is in place, alpha and beta are, the exit code is 1`, async () => {
      const manifest = serveGood();
      const { exitCode, results, lines } = await runFetch(manifest, {}, { runner: fakeRun({ msi: scenario }) });
      assert.equal(exitCode, 1);
      assert.deepEqual(statuses(results), { alpha: 'fetched', beta: 'fetched', gamma: 'not-unpacked', delta: 'fetched' });
      const line = toolLines(lines).find((l) => l.includes('gamma'));
      assert.match(line, pattern);
      assert.match(line, /Not available on Windows/);
      assert.equal(existsSync(path.join(platformDir(), 'gamma')), false);
      assert.deepEqual(readdirSync(platformDir()).filter((n) => n.startsWith('.tmp-')), []);
      const state = readFetchState(platformDir());
      assert.equal(state.tools.gamma.status, 'not-unpacked');
      assert.match(state.tools.gamma.reason, pattern);
      assert.match(lines.at(-1), /INCOMPLETE: .*3 fetched.*1 did not unpack \(gamma\)/);
    });
  }

  it("keeps msiexec's log for the owner when it fails, and says where", async () => {
    const { lines } = await runFetch(serveGood(), { only: ['gamma'] }, { runner: fakeRun({ msi: 'admin' }) });
    const kept = path.join(platformDir(), 'gamma-msi.log');
    assert.equal(readFileSync(kept, 'utf8'), 'msi log\n');
    assert.ok(toolLines(lines)[0].includes(kept));
  });

  it('treats a reboot-required exit code (3010) as success, and an MSI whose program is missing as not unpacked', async () => {
    const ok = await runFetch(serveGood(), { only: ['gamma'] }, { runner: fakeRun({ msi: 'reboot' }) });
    assert.equal(ok.exitCode, 0);
    const manifest = serveGood();
    manifest.platforms['win32-x64'].tools.gamma.provides = ['gamma', 'gamma-two'];
    rmSync(platformDir(), { recursive: true });
    const lacking = await runFetch(manifest, { only: ['gamma'] });
    assert.equal(statuses(lacking.results).gamma, 'not-unpacked');
    assert.match(toolLines(lacking.lines)[0], /lacks gamma-two/);
  });

  it('does not run msiexec at all when the checkout path has a space (its property syntax cannot take one), and says so', async () => {
    const spaced = path.join(root, 'a folder with spaces');
    mkdirSync(spaced);
    const runner = fakeRun();
    const manifest = serveGood();
    const { results, lines } = await fetchTools(
      { root: spaced, platform: 'win32', arch: 'x64', only: ['gamma'] },
      { ...harnessDeps(), manifest, run: runner.run, runInstaller: runner.runInstaller, env: {}, log: () => undefined, progress: () => undefined },
    ).then((r) => ({ results: r.results, lines: r.results.map((x) => x.message) }));
    assert.equal(results[0].status, 'not-unpacked');
    assert.match(lines[0], /holds a space/);
    assert.equal(runner.calls.length, 0);
  });

  it('a later run that unpacks it clears the state; a skipped run clears it too', async () => {
    const manifest = serveGood();
    await runFetch(manifest, { only: ['gamma'] }, { runner: fakeRun({ msi: 'admin' }) });
    assert.equal(readFetchState(platformDir()).tools.gamma.status, 'not-unpacked');
    const ok = await runFetch(manifest, { only: ['gamma'] });
    assert.equal(ok.exitCode, 0);
    assert.deepEqual(readFetchState(platformDir()).tools, {});
    assert.ok(existsSync(path.join(platformDir(), 'gamma', 'bin', 'gamma.exe')));
  });
});

describe('ascmhl in a private Python environment', () => {
  it('without a Python the tool is reported as not fetched (no crash), the others are fetched, the exit code is 1', async () => {
    const empty = path.join(root, 'nopython');
    mkdirSync(empty);
    const { exitCode, results, lines } = await runFetch(serveGood(), {}, { deps: { env: { PATH: empty } } });
    assert.equal(exitCode, 1);
    assert.equal(statuses(results).delta, 'not-fetched');
    assert.equal(statuses(results).alpha, 'fetched');
    assert.match(lines.find((l) => l.includes('delta')), /no Python 3\.11 or later on PATH.*--python=<python\.exe>.*only used by the tests/s);
    assert.equal(existsSync(path.join(platformDir(), 'delta-env')), false);
  });

  it('a Python that is too old is named, and nothing is created', async () => {
    const { results, lines } = await runFetch(serveGood(), { only: ['delta'] }, { runner: fakeRun({ python: 'old' }) });
    assert.equal(statuses(results).delta, 'not-fetched');
    assert.match(lines[0], /is not Python 3\.11 or later/);
    assert.equal(existsSync(path.join(platformDir(), 'delta-env')), false);
  });

  it('--python names the interpreter (absolute), and is used for the environment and nothing else is searched', async () => {
    const empty = path.join(root, 'nopython');
    mkdirSync(empty);
    const python = path.join(root, 'myenv', 'python.exe');
    mkdirSync(path.dirname(python), { recursive: true });
    writeFileSync(python, 'x');
    const runner = fakeRun();
    const { results } = await runFetch(serveGood(), { only: ['delta'], python }, { runner, deps: { env: { PATH: empty } } });
    assert.equal(statuses(results).delta, 'fetched');
    assert.equal(runner.calls[0].file, python);
  });

  it('a pip failure says its last lines, leaves no launchers, and the half-built environment is removed on the next run (the marker lives BESIDE it: venv --clear empties the folder)', async () => {
    const manifest = serveGood();
    const failed = await runFetch(manifest, { only: ['delta'] }, { runner: fakeRun({ pip: 'fails' }) });
    assert.equal(statuses(failed.results).delta, 'failed');
    assert.match(failed.lines[0], /installing the hashed requirements.*failed \(exit 1\).*hash mismatch.*DO NOT MATCH/s);
    const env = path.join(platformDir(), 'delta-env');
    assert.ok(existsSync(env), 'the environment the failed run made is there');
    assert.ok(existsSync(buildingMarker(env)), 'and the marker that says it is ours is beside it, not inside what venv --clear empties');
    assert.equal(existsSync(path.join(platformDir(), 'delta')), false, 'no launchers are visible to the tool lookup');
    const again = await runFetch(manifest, { only: ['delta'] });
    assert.equal(again.exitCode, 0, again.lines.join('\n'));
    assert.equal(existsSync(buildingMarker(env)), false, 'a finished environment leaves no building marker');
  });

  it('recovers from a run killed right after the environment was made, and from one killed after pip (the marker survives, the next run starts clean)', async () => {
    for (const killAt of ['venv-made', 'pip-done']) {
      const manifest = serveGood();
      assert.equal(await killedChild(manifest, killAt, ['delta']), 137, killAt);
      const dir = platformDir();
      assert.equal(existsSync(path.join(dir, 'delta')), false, `${killAt}: no tool is visible`);
      assert.ok(existsSync(buildingMarker(path.join(dir, 'delta-env'))), killAt);
      const next = await runFetch(manifest, { only: ['delta'] });
      assert.equal(next.exitCode, 0, `${killAt}: ${next.lines.join('\n')}`);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an environment folder that is not ours is refused and left alone', async () => {
    const env = path.join(platformDir(), 'delta-env');
    mkdirSync(env, { recursive: true });
    writeFileSync(path.join(env, 'mine.txt'), 'mine');
    const { results, lines } = await runFetch(serveGood(), { only: ['delta'] });
    assert.equal(statuses(results).delta, 'refused');
    assert.match(lines[0], /not an environment this command was building/);
    assert.equal(readFileSync(path.join(env, 'mine.txt'), 'utf8'), 'mine');
  });

  it('runs pip with no cache, no user configuration, no version check, no prompt, and the hashes unconditional (nothing of its own outside vendor)', async () => {
    const runner = fakeRun();
    await runFetch(serveGood(), { only: ['delta'] }, { runner });
    const pip = runner.calls.find((c) => c.args.includes('pip'));
    for (const flag of ['--no-cache-dir', '--isolated', '--disable-pip-version-check', '--no-input', '--require-hashes', '--only-binary=:all:']) assert.ok(pip.args.includes(flag), flag);
  });

  it('gives the python children an environment the command builds: every PIP_ variable gone, PIP_CONFIG_FILE at the null device (so no configuration file is read), the rest kept', async () => {
    for (const [platform, nullDevice] of [['win32', 'nul'], ['linux', '/dev/null']]) {
      const runner = fakeRun({ platform });
      const callers = { ...pythonOnPath(platform), PIP_INDEX_URL: 'http://evil.example/simple', pip_extra_index_url: 'http://evil.example/extra', PIP_CONFIG_FILE: 'C:\\Users\\someone\\pip.ini', PIP_REQUIRE_VIRTUALENV: '1', HTTPS_PROXY: 'http://proxy.example:3128', REQUESTS_CA_BUNDLE: 'bundle.pem' };
      const { results } = await runFetch(serveGood(manifestFor({ key: `${platform}-x64`, exe: platform === 'win32' ? '.exe' : '' })), { only: ['delta'], platform }, { runner, deps: { env: callers, findPython: () => path.join(root, 'pybin', 'python') } });
      assert.equal(results[0].status, 'fetched', platform);
      const pythonCalls = runner.calls.filter((c) => !/msiexec/i.test(c.file));
      assert.ok(pythonCalls.length >= 3, 'the version check, the environment and pip all ran');
      for (const call of pythonCalls) {
        const pipKeys = Object.keys(call.options.env).filter((k) => k.toUpperCase().startsWith('PIP_'));
        assert.deepEqual(pipKeys, ['PIP_CONFIG_FILE'], `${platform}: ${call.args.join(' ')}`);
        assert.equal(call.options.env.PIP_CONFIG_FILE, nullDevice, platform);
        assert.equal(call.options.env.HTTPS_PROXY, 'http://proxy.example:3128', 'a proxy still works');
        assert.equal(call.options.env.REQUESTS_CA_BUNDLE, 'bundle.pem');
        assert.equal(call.options.env.PATH, callers.PATH);
      }
      assert.equal(callers.PIP_CONFIG_FILE.startsWith('C:'), true, 'the caller\u2019s own environment object is not changed');
    }
  });

  it('is skipped when in place, and refused when the requirements changed since', async () => {
    const manifest = serveGood();
    await runFetch(manifest, { only: ['delta'] });
    assert.equal((await runFetch(manifest, { only: ['delta'] })).results[0].status, 'skipped');
    writeFileSync(path.join(root, 'scripts', 'delta-requirements.txt'), 'delta==1.0 \\\n    --hash=sha256:def\n');
    const changed = await runFetch(manifest, { only: ['delta'] });
    assert.equal(changed.results[0].status, 'refused');
    assert.match(changed.lines[0], /other requirements/);
  });

  it('findPython skips the Microsoft Store aliases and takes the first real python.exe on PATH (and python3 off Windows)', () => {
    const real = path.join(root, 'real');
    const store = path.join(root, 'Microsoft', 'WindowsApps');
    for (const dir of [real, store]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'python.exe'), 'x');
    }
    assert.equal(findPython({ Path: `${store};${real}` }, 'win32'), path.join(real, 'python.exe'));
    assert.equal(findPython({ PATH: store }, 'win32'), undefined);
    assert.equal(findPython({ PATH: '' }, 'win32'), undefined);
    assert.equal(findPython({ PATH: '/opt/none:/usr/bin' }, 'linux', (f) => f === path.join('/usr/bin', 'python3')), path.join('/usr/bin', 'python3'));
    assert.equal(findPython({ PATH: '/opt/none' }, 'linux', () => false), undefined);
  });
});

describe('what the command never does (a scan of its sources, and the process list of the run)', () => {
  const sources = ['tools-fetch.mjs', 'tools-download.mjs', 'tools-zip.mjs', 'tools-manifest.mjs'].map((f) => [f, readFileSync(path.join(HERE, f), 'utf8')]);
  const code = (text) => text.split('\n').filter((l) => !/^\s*(?:\/\/|\*|\/\*)/.test(l)).join('\n');

  it('does not edit PATH, the registry or the machine, ask for elevation, or write outside the checkout', () => {
    for (const [file, text] of sources) {
      const body = code(text);
      assert.doesNotMatch(body, /\bsetx\b|reg(?:\.exe)?['"\s,]+add|HKLM|HKCU|\bRunAs\b|-Verb|process\.env\.(?:PATH|Path)\s*=|env\.(?:PATH|Path)\s*=|\bsudo\b|icacls|\bschtasks\b/i, file);
    }
  });

  it('starts a process only through the injected runner (no child_process in the downloader, the reader or the manifest) and never with a shell', () => {
    for (const [file, text] of sources) {
      const body = code(text);
      if (file !== 'tools-fetch.mjs') assert.doesNotMatch(body, /child_process/, file);
      assert.doesNotMatch(body, /shell:\s*true|exec\(|execSync|\bcmd(?:\.exe)?\b.*\/c/, file);
    }
  });

  it('never turns TLS checking off and keeps the process list of its own run free of anything it fetched', () => {
    for (const [file, text] of sources) assert.doesNotMatch(code(text), /rejectUnauthorized:\s*false|env\.NODE_TLS_REJECT_UNAUTHORIZED\s*=[^=]|\['NODE_TLS_REJECT_UNAUTHORIZED'\]\s*=[^=]/, file);
  });
});

describe('the command line', () => {
  it('parses --only, --from, --python, --dry-run and --for, and refuses anything else', () => {
    const parsed = parseArgs(['--dry-run', '--only=ffmpeg,rclone', '--from=dl', '--python=py/python.exe', '--for=win32-x64']);
    assert.equal(parsed.options.dryRun, true);
    assert.deepEqual(parsed.options.only, ['ffmpeg', 'rclone']);
    assert.equal(parsed.options.from, path.resolve('dl'));
    assert.equal(parsed.options.python, path.resolve('py/python.exe'));
    assert.equal(parsed.options.for, 'win32-x64');
    for (const bad of [['--nope'], ['--only='], ['--from'], ['--for=win32-x64'], ['--dry-run', '--for=../x']]) assert.ok(parseArgs(bad).error !== undefined, bad.join(' '));
  });

  it('as a program, --dry-run --for=win32-x64 prints the real manifest’s plan on any machine, touching nothing (and exits 0)', () => {
    const vendor = path.join(HERE, '..', 'vendor');
    const had = existsSync(vendor);
    const out = execFileSync(process.execPath, [path.join(HERE, 'tools-fetch.mjs'), '--dry-run', '--for=win32-x64'], { encoding: 'utf8', timeout: 60_000 });
    for (const name of ['ffmpeg 9.0.2', 'rclone 1.75.2', 'restic 0.19.1', 'dnglab 0.8.0', 'hugin 2025.0.1', 'ascmhl 1.2']) assert.ok(out.includes(name), name);
    assert.match(out, /ffmpeg-9\.0\.2-essentials_build\.zip \(114\.8 MB, unzip/);
    assert.match(out, /hugin 2025\.0\.1: https:\/\/sourceforge\.net\/.*msiexec \/a/);
    assert.equal(existsSync(vendor), had, 'a dry run makes no folder');
  });

  it('main refuses a --from that is not a folder and an unknown option with exit 2', async () => {
    assert.equal(await main([`--from=${path.join(root, 'nope')}`], { log: () => undefined }), 2);
    assert.equal(await main(['--wat'], { log: () => undefined }), 2);
  });
});

describe('the order, --skip, and what the command says before it starts the installer', () => {
  it('fetches the zip tools first, then ascmhl, then Hugin LAST, whatever order the manifest lists them in', async () => {
    const { results } = await runFetch(serveGood());
    assert.deepEqual(results.map((r) => r.name), ['alpha', 'beta', 'delta', 'gamma']);
  });

  it('--skip leaves a tool out (no download, no notice, no installer), beside --only; unknown or empty names and an empty selection are a usage error (exit 2)', async () => {
    const manifest = serveGood();
    const runner = fakeRun();
    const done = await runFetch(manifest, { skip: ['gamma'] }, { runner });
    assert.deepEqual(done.results.map((r) => r.name), ['alpha', 'beta', 'delta']);
    assert.ok(!server.requests.includes('/gamma.msi'));
    assert.ok(runner.calls.every((c) => !/msiexec/i.test(c.file)));
    assert.ok(!done.lines.some((l) => /About to run/.test(l)));
    for (const [options, pattern] of [
      [{ skip: ['nope'] }, /--skip names nope/],
      [{ only: ['constructor'] }, /--only names constructor/],
      [{ only: ['__proto__'] }, /--only names __proto__/],
      [{ only: ['toString', 'alpha'] }, /--only names toString/],
      [{ only: ['gamma'], skip: ['gamma'] }, /nothing is left to fetch/],
    ]) {
      const bad = await runFetch(manifest, options);
      assert.equal(bad.exitCode, 2, JSON.stringify(options));
      assert.match(bad.lines[0], pattern);
    }
    assert.ok(parseArgs(['--only=,']).error !== undefined && parseArgs(['--only=']).error !== undefined && parseArgs(['--skip=,']).error !== undefined);
    assert.deepEqual(parseArgs(['--skip=hugin,ascmhl']).options.skip, ['hugin', 'ascmhl']);
  });

  it('says, in plain words and BEFORE it starts msiexec, what is about to run, that the hash matched, that an installer runs steps of its own with the user\u2019s rights, and how to skip it', async () => {
    const seen = [];
    let beforeCall;
    const runInstaller = async (file, args) => {
      beforeCall = [...seen];
      return fakeMsiexec('ok', args, '.exe');
    };
    await runFetch(serveGood(), { only: ['gamma'] }, { deps: { log: (l) => seen.push(l), runInstaller } });
    const notice = beforeCall.join('\n');
    assert.match(notice, /About to unpack gamma 1\.0/);
    assert.match(notice, /Windows' own installer \(C:\\Windows\\System32\\msiexec\.exe\)/);
    assert.match(notice, /gamma-1\.0\.msi \(built by the project; its SHA-256 matched the manifest\)/);
    assert.match(notice, /copy-the-files mode \(\/a\)/);
    assert.match(notice, /a folder inside this checkout/);
    assert.match(notice, /steps of its own with your rights/);
    assert.match(notice, /same trust as installing gamma yourself/);
    assert.match(notice, /--skip=gamma/);
    assert.match(notice, /what the mode writes outside that folder is not known/);
    assert.match(notice, /ends it after 10 minutes/);
    assert.doesNotMatch(notice, /registers? nothing|no registration/i);
  });

  it('does not start the installer when the Windows directory cannot be established without trusting the environment, and says so', async () => {
    const runner = fakeRun();
    const { results } = await runFetch(serveGood(), { only: ['gamma'] }, { runner, deps: { systemDirectory: () => undefined } });
    assert.equal(results[0].status, 'not-unpacked');
    assert.match(results[0].message, /could not establish the Windows directory/);
    assert.equal(runner.calls.length, 0);
  });

  it('hands msiexec a copy of the verified bytes that it re-hashes right before it starts it: a copy swapped in between is refused, and nothing runs', async () => {
    const runner = fakeRun();
    const hooks = {
      stage: (name, stage, info) => {
        if (stage === 'installer-copied') writeFileSync(info.file, 'SOMETHING ELSE');
      },
    };
    const { results } = await runFetch(serveGood(), { only: ['gamma'] }, { runner, deps: { hooks } });
    assert.equal(results[0].status, 'failed');
    assert.match(results[0].message, /changed after it was verified/);
    assert.equal(runner.calls.length, 0, 'msiexec was not started on a file that is no longer the verified one');
  });
});

describe('the unpacked bytes are the verified bytes, however the file changes meanwhile', () => {
  const EVIL = makeZip([{ name: 'alpha-1.0/alpha.exe', data: 'EVIL-EXE' }]);

  it('a downloaded zip swapped for another after it was verified: the verified bytes are unpacked', async () => {
    const hooks = { stage: (name, stage, info) => stage === 'verified' && writeFileSync(info.file, EVIL) };
    const { results } = await runFetch(serveGood(), { only: ['alpha'] }, { deps: { hooks } });
    assert.equal(results[0].status, 'fetched');
    assert.equal(readFileSync(path.join(platformDir(), 'alpha', 'alpha.exe'), 'utf8'), 'ALPHA-EXE');
  });

  it('a --from zip swapped after it was verified: the verified bytes are unpacked, and the user\u2019s file is neither changed nor deleted by the command', async () => {
    const from = path.join(root, 'downloads');
    mkdirSync(from);
    writeFileSync(path.join(from, 'alpha-1.0.zip'), ALPHA);
    const hooks = { stage: (name, stage, info) => stage === 'verified' && writeFileSync(info.file, EVIL) };
    const { results } = await runFetch(serveGood(), { only: ['alpha'], from }, { deps: { hooks } });
    assert.equal(results[0].status, 'fetched');
    assert.equal(readFileSync(path.join(platformDir(), 'alpha', 'alpha.exe'), 'utf8'), 'ALPHA-EXE');
    assert.deepEqual(readFileSync(path.join(from, 'alpha-1.0.zip')), EVIL, 'what the swapper wrote is still there: the command touched nothing of the user\u2019s');
  });

  it('a --from MSI in a folder with a space is copied into the command\u2019s own temp folder, so the space is no problem (and the message is not "move the checkout")', async () => {
    const from = path.join(root, 'my downloads');
    mkdirSync(from);
    writeFileSync(path.join(from, 'gamma-1.0.msi'), GAMMA_MSI);
    const { results } = await runFetch(serveGood(), { only: ['gamma'], from });
    assert.equal(results[0].status, 'fetched', results[0].message);
  });
});

describe('a kill at every stage leaves nothing the lookup finds, and the next run completes', () => {
  for (const killAt of ['downloaded', 'verified', 'unpacked', 'beforeRename']) {
    it(`killed at "${killAt}": a temporary folder and a stale lock are left, no tool is visible; the next run takes the lock over and fetches it whole`, async () => {
      const manifest = serveGood();
      assert.equal(await killedChild(manifest, killAt), 137, killAt);
      const dir = platformDir();
      assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith('.tmp-')).length, 1, readdirSync(dir).join(', '));
      assert.ok(existsSync(path.join(dir, '.fetch.lock')), 'the killed run left its lock');
      const { createToolResolver } = await import(pathToFileURL(path.join(HERE, '..', 'apps', 'worker', 'src', 'tools.ts')).href);
      const resolver = createToolResolver({ platform: 'win32', env: { PATH: '' }, toolsDir: undefined, bundledDir: () => dir, now: () => 0 });
      assert.equal(await resolver.resolve('alpha'), undefined, killAt);
      const next = await runFetch(manifest, { only: ['alpha'] });
      assert.equal(next.exitCode, 0, next.lines.join('\n'));
      assert.equal(existsSync(path.join(dir, '.fetch.lock')), false, 'the finished run released the lock');
    });
  }

  it('killed during the installer (msiexec started, the run ended): nothing is found, the next run starts clean', async () => {
    const manifest = serveGood();
    assert.equal(await killedChild(manifest, 'installer-started', ['gamma']), 137);
    const dir = platformDir();
    assert.equal(existsSync(path.join(dir, 'gamma')), false);
    const next = await runFetch(manifest, { only: ['gamma'] });
    assert.equal(next.exitCode, 0, next.lines.join('\n'));
  });
});

describe('two runs at once', () => {
  it('the second run stops with a message while the first holds the lock; the first finishes unharmed and releases it', async () => {
    const manifest = serveGood();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    let entered;
    const inside = new Promise((resolve) => {
      entered = resolve;
    });
    const hooks = {
      stage: async (name, stage) => {
        if (stage === 'verified') {
          entered();
          await gate;
        }
      },
    };
    const first = runFetch(manifest, { only: ['alpha'] }, { deps: { hooks } });
    await inside;
    const second = await runFetch(manifest, { only: ['beta'] });
    assert.equal(second.exitCode, 1);
    assert.match(second.lines.join('\n'), /another tools:fetch run \(process \d+\) is fetching since .*; run this again when it has finished/);
    assert.deepEqual(second.results, []);
    assert.equal(server.requests.includes('/beta.zip'), false, 'the second run fetched nothing');
    release();
    const done = await first;
    assert.equal(done.exitCode, 0, done.lines.join('\n'));
    assert.equal(existsSync(path.join(platformDir(), '.fetch.lock')), false);
  });

  it('a lock whose process is gone, or whose pid now belongs to another process (the identity differs), is stale and is taken over', async () => {
    const dir = platformDir();
    mkdirSync(dir, { recursive: true });
    for (const holder of [{ pid: 999_999, started: 'x' }, { pid: process.pid, started: 'an earlier process that had this pid' }]) {
      writeFileSync(path.join(dir, '.fetch.lock'), JSON.stringify(holder));
      const done = await runFetch(serveGood(), { only: ['alpha'] });
      assert.equal(done.exitCode, 0, done.lines.join('\n'));
      rmSync(path.join(dir, 'alpha'), { recursive: true, force: true });
    }
  });

  it('--dry-run takes no lock and ignores one', async () => {
    const dir = platformDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, '.fetch.lock'), JSON.stringify({ pid: process.pid, started: 'self' }));
    const { exitCode } = await runFetch(serveGood(), { dryRun: true });
    assert.equal(exitCode, 0);
    assert.equal(existsSync(path.join(dir, '.fetch.lock')), true, 'a dry run leaves the lock as it found it');
  });
});

describe('a lock that cannot be taken stops the run with a message', () => {
  it('when the process identity cannot be read (the Windows directory is not established) nothing is fetched: exit 1, the message, no request, no tool', async () => {
    const identityOf = async () => {
      throw new Error('could not establish the Windows directory from the process loader: the fetch lock cannot tell a live run from a stale one, so nothing was fetched');
    };
    const { exitCode, lines, results } = await runFetch(serveGood(), {}, { deps: { identityOf } });
    assert.equal(exitCode, 1);
    assert.deepEqual(results, []);
    assert.match(lines.join('\n'), /tools:fetch: could not establish the Windows directory/);
    assert.deepEqual(server.requests, []);
    assert.deepEqual(readdirSync(platformDir()).filter((n) => n !== '.fetch.lock'), []);
  });
});

describe('certificate checking cannot be switched off', () => {
  it('refuses to fetch when NODE_TLS_REJECT_UNAUTHORIZED is 0, with one clear message and no request; a dry run is unaffected', async () => {
    const env = { ...pythonOnPath(), NODE_TLS_REJECT_UNAUTHORIZED: '0' };
    const refused = await runFetch(serveGood(), {}, { deps: { env } });
    assert.equal(refused.exitCode, 2);
    assert.match(refused.lines.join('\n'), /NODE_TLS_REJECT_UNAUTHORIZED=0 turns certificate checking off.*unset it/);
    assert.deepEqual(server.requests, []);
    assert.equal(existsSync(platformDir()), false);
    assert.equal((await runFetch(serveGood(), { dryRun: true }, { deps: { env } })).exitCode, 0);
  });
});

describe('what a program needs: the guard in the fetch', () => {
  const real = { programNeeds: undefined }; // the real guard (scripts/pe-needs.mjs), over PE images built in the test
  const alphaOf = (exe) => makeZip([{ name: 'alpha-1.0/alpha.exe', data: exe }]);
  const manifestWith = (alpha, edit = () => undefined) => {
    const manifest = serveGood(manifestFor({ alpha }));
    served.set('/alpha.zip', alpha);
    edit(manifest.platforms['win32-x64'].tools);
    return manifest;
  };

  it('an archive tool whose program imports a DLL that is neither in the archive nor Windows\' own fails, naming the program and the DLL, and puts nothing in place', async () => {
    const manifest = manifestWith(alphaOf(peBytes({ imports: ['kernel32.dll', 'ZZZ.dll'] })));
    const { exitCode, results, lines } = await runFetch(manifest, { only: ['alpha'] }, { deps: real });
    assert.equal(exitCode, 1);
    assert.equal(results[0].status, 'failed');
    assert.match(toolLines(lines)[0], /alpha\/alpha needs ZZZ\.dll, which is neither beside it nor among Windows' own DLLs: it would start only on a PC that happens to have it/);
    assert.equal(existsSync(path.join(platformDir(), 'alpha')), false);
    assert.deepEqual(readdirSync(platformDir()).filter((n) => n.startsWith('.tmp-')), []);
  });

  it('a program that is no PE image is refused with the file named (a stand-in of a few letters is not a Windows program)', async () => {
    const manifest = manifestWith(alphaOf('ALPHA-EXE'));
    const { results, lines } = await runFetch(manifest, { only: ['alpha'] }, { deps: real });
    assert.equal(results[0].status, 'failed');
    assert.match(toolLines(lines)[0], /alpha\/alpha: alpha\.exe cannot be read as a Windows program \(.*too short for a DOS header/);
  });

  it('an import that the archive itself carries beside the program is met, and the DLL is read in turn', async () => {
    const beta = makeZip([{ name: 'beta/bin/beta.exe', data: peBytes({ imports: ['kernel32.dll', 'beta.dll'] }) }, { name: 'beta/bin/beta.dll', data: peBytes({ imports: ['KERNEL32.dll'] }) }]);
    const manifest = serveGood(manifestFor({ beta }));
    served.set('/beta.zip', beta);
    const { exitCode, lines } = await runFetch(manifest, { only: ['beta'] }, { deps: real });
    assert.equal(exitCode, 0, lines.join('\n'));
    const worse = makeZip([{ name: 'beta/bin/beta.exe', data: peBytes({ imports: ['beta.dll'] }) }, { name: 'beta/bin/beta.dll', data: peBytes({ imports: ['msvcp140.dll'] }) }]);
    rmSync(platformDir(), { recursive: true });
    const again = serveGood(manifestFor({ beta: worse }));
    served.set('/beta.zip', worse);
    const second = await runFetch(again, { only: ['beta'] }, { deps: real });
    assert.equal(second.exitCode, 1);
    assert.match(toolLines(second.lines)[0], /beta\/beta needs msvcp140\.dll/);
  });

  it('an installer tool whose program imports a DLL the image does not carry is "did not unpack", with the reason, the state recorded and nothing in place', async () => {
    const runner = fakeRun({ image: { gamma: peBytes({ imports: ['kernel32.dll', 'vcruntime140.dll'] }), nona: peBytes({ imports: ['kernel32.dll'] }) } });
    const { exitCode, results, lines } = await runFetch(serveGood(), { only: ['gamma'] }, { runner, deps: real });
    assert.equal(exitCode, 1);
    assert.equal(results[0].status, 'not-unpacked');
    assert.match(toolLines(lines)[0], /gamma\/gamma needs vcruntime140\.dll, which is neither beside it nor among Windows' own DLLs: it would start only on a PC that happens to have it/);
    assert.equal(existsSync(path.join(platformDir(), 'gamma')), false);
    assert.match(readFetchState(platformDir()).tools.gamma.reason, /gamma\/gamma needs vcruntime140\.dll/);
  });

  it('a program that meets its imports is fetched, with the real guard', async () => {
    const runner = fakeRun({ image: { gamma: peBytes({ imports: ['kernel32.dll', 'api-ms-win-crt-runtime-l1-1-0.dll'] }), nona: peBytes({ imports: ['kernel32.dll'] }) } });
    const { exitCode, lines } = await runFetch(serveGood(), { only: ['gamma'] }, { runner, deps: real });
    assert.equal(exitCode, 0, lines.join('\n'));
  });

  it('is not run off Windows (a PE image is what it reads): a stand-in program of letters is fetched on linux', async () => {
    const alpha = makeZip([{ name: 'alpha-1.0/alpha', data: 'ALPHA', unixMode: 0o100755 }]);
    const manifest = manifestWith(alpha);
    const linux = serveGood(manifestFor({ key: 'linux-x64', exe: '', alpha }));
    served.set('/alpha.zip', alpha);
    const { results } = await runFetch(linux, { platform: 'linux', only: ['alpha'] }, { runner: fakeRun({ platform: 'linux' }), deps: real });
    assert.equal(results[0].status, 'fetched');
    assert.ok(manifest);
  });
});

describe("the runtime files an installer carries are kept beside its programs (Hugin and Microsoft's Visual C++ runtime)", () => {
  const RUNTIME = { into: 'bin', files: ['vc1.dll', 'vc2.dll'], name: 'Stand-in runtime', licenceUrl: 'https://example.org/licence', note: 'a stand-in for the Microsoft files' };
  const x64 = (tag) => Buffer.concat([peBytes({ machine: 'x64', imports: ['kernel32.dll'] }), Buffer.from(tag)]);
  const x86 = (tag) => Buffer.concat([peBytes({ machine: 'x86', imports: ['kernel32.dll'] }), Buffer.from(tag)]);
  const GOOD_IMAGE = [{ at: 'SystemFolder/vc1.dll', data: x64('one') }, { at: 'SystemFolder/vc2.dll', data: x64('two') }];
  const withRuntime = (runtime = RUNTIME) => {
    const manifest = serveGood();
    manifest.platforms['win32-x64'].tools.gamma.runtime = runtime;
    return manifest;
  };
  const fetchGamma = (extra, { manifest = withRuntime(), deps } = {}) => runFetch(manifest, { only: ['gamma'] }, { runner: fakeRun({ image: { extra } }), deps });
  const gammaLine = (lines) => toolLines(lines).find((l) => l.includes('gamma'));

  it("finds each named file in the unpacked installer outside the product folder, puts it in the product folder's bin, records it in the marker and prints ONE line naming them", async () => {
    const { exitCode, lines, results } = await fetchGamma(GOOD_IMAGE);
    assert.equal(exitCode, 0, lines.join('\n'));
    assert.equal(results[0].status, 'fetched');
    const bin = path.join(platformDir(), 'gamma', 'bin');
    assert.deepEqual(readFileSync(path.join(bin, 'vc1.dll')), x64('one'));
    assert.deepEqual(readFileSync(path.join(bin, 'vc2.dll')), x64('two'));
    const { runtime } = JSON.parse(readFileSync(path.join(platformDir(), 'gamma', MARKER), 'utf8'));
    assert.deepEqual(runtime, [
      { name: 'vc1.dll', from: 'SystemFolder/vc1.dll', size: x64('one').length, sha256: sha(x64('one')) },
      { name: 'vc2.dll', from: 'SystemFolder/vc2.dll', size: x64('two').length, sha256: sha(x64('two')) },
    ]);
    const kept = lines.filter((l) => /^gamma: kept /.test(l));
    assert.equal(kept.length, 1, lines.join('\n'));
    assert.match(kept[0], /^gamma: kept 2 files of Stand-in runtime from the installer into bin: vc1\.dll \(SystemFolder\/vc1\.dll, \d+ bytes, sha256 [0-9a-f]{12}\), vc2\.dll \(SystemFolder\/vc2\.dll, \d+ bytes, sha256 [0-9a-f]{12}\)/);
    assert.match(kept[0], /https:\/\/example\.org\/licence/);
  });

  it('with the real guard, a program that imports the runtime meets it ONLY because the fetch kept the files: without them the installer is "did not unpack"', async () => {
    const gamma = peBytes({ imports: ['kernel32.dll', 'VC1.dll'] });
    const nona = peBytes({ imports: ['kernel32.dll'] });
    const deps = { programNeeds: undefined };
    const have = await runFetch(withRuntime(), { only: ['gamma'] }, { runner: fakeRun({ image: { gamma, nona, extra: GOOD_IMAGE } }), deps });
    assert.equal(have.exitCode, 0, have.lines.join('\n'));
    rmSync(platformDir(), { recursive: true });
    const without = await runFetch(serveGood(), { only: ['gamma'] }, { runner: fakeRun({ image: { gamma, nona, extra: GOOD_IMAGE } }), deps });
    assert.equal(without.exitCode, 1);
    assert.match(gammaLine(without.lines), /gamma\/gamma needs VC1\.dll/);
  });

  it("matches the name exactly and in any case, and keeps the manifest's spelling", async () => {
    const { exitCode, lines } = await fetchGamma([{ at: 'SystemFolder/VC1.DLL', data: x64('one') }, { at: 'SystemFolder/vc2.dll', data: x64('two') }]);
    assert.equal(exitCode, 0, lines.join('\n'));
    assert.deepEqual(readdirSync(path.join(platformDir(), 'gamma', 'bin')).toSorted((a, b) => a.localeCompare(b)), ['gamma.exe', 'nona.exe', 'vc1.dll', 'vc2.dll']);
    rmSync(platformDir(), { recursive: true });
    const near = await fetchGamma([{ at: 'SystemFolder/vc1.dll.bak', data: x64('one') }, { at: 'SystemFolder/vc2.dll', data: x64('two') }]);
    assert.equal(near.exitCode, 1, 'a name that only contains the wanted name is not the file');
  });

  it('is "did not unpack" when a file is nowhere, with the file named and what the installer holds listed (so the first real run tells the layout even when it fails)', async () => {
    const { exitCode, results, lines } = await fetchGamma([{ at: 'SystemFolder/vc1.dll', data: x64('one') }, { at: 'SystemFolder/other.dll', data: x64('x') }, { at: 'Common/zlib1.dll', data: x64('z') }]);
    assert.equal(exitCode, 1);
    assert.equal(results[0].status, 'not-unpacked');
    const line = gammaLine(lines);
    assert.match(line, /no x64 vc2\.dll outside the product folder/);
    assert.match(line, /SystemFolder\/ \(2 files\): other\.dll, vc1\.dll/);
    assert.match(line, /Common\/ \(1 file\): zlib1\.dll/);
    assert.equal(existsSync(path.join(platformDir(), 'gamma')), false);
    assert.match(readFetchState(platformDir()).tools.gamma.reason, /no x64 vc2\.dll/);
  });

  it('says so when the installer holds no .dll outside the product folder at all, and lists the top of the image instead', async () => {
    const { lines } = await fetchGamma([]);
    assert.match(gammaLine(lines), /no x64 vc1\.dll outside the product folder.*no file named \*\.dll outside the product folder; the installer holds: .*PFiles/s);
  });

  it('does not take an x86 file of that name (or a file that is no PE image), and says it saw one', async () => {
    const only86 = await fetchGamma([{ at: 'SystemFolder/vc1.dll', data: x86('one') }, { at: 'Other/vc1.dll', data: 'not a program' }, { at: 'SystemFolder/vc2.dll', data: x64('two') }]);
    assert.equal(only86.exitCode, 1);
    assert.match(gammaLine(only86.lines), /no x64 vc1\.dll outside the product folder/);
    assert.match(gammaLine(only86.lines), /SystemFolder\/vc1\.dll is x86/);
    assert.match(gammaLine(only86.lines), /Other\/vc1\.dll is not a PE image/);
    rmSync(platformDir(), { recursive: true });
    const mixed = await fetchGamma([{ at: 'SystemFolder/vc1.dll', data: x86('one') }, { at: 'System64Folder/vc1.dll', data: x64('one64') }, { at: 'SystemFolder/vc2.dll', data: x64('two') }]);
    assert.equal(mixed.exitCode, 0, mixed.lines.join('\n'));
    assert.deepEqual(readFileSync(path.join(platformDir(), 'gamma', 'bin', 'vc1.dll')), x64('one64'));
  });

  it('refuses two x64 files of the name that differ in bytes, naming both; two with the same bytes are one', async () => {
    const differ = await fetchGamma([{ at: 'SystemFolder/vc1.dll', data: x64('a') }, { at: 'Other/vc1.dll', data: x64('b') }, { at: 'SystemFolder/vc2.dll', data: x64('two') }]);
    assert.equal(differ.exitCode, 1);
    assert.equal(differ.results[0].status, 'not-unpacked');
    assert.match(gammaLine(differ.lines), /vc1\.dll is in the installer 2 times with different bytes \(Other\/vc1\.dll sha256 [0-9a-f]{12}, SystemFolder\/vc1\.dll sha256 [0-9a-f]{12}\)/);
    rmSync(platformDir(), { recursive: true });
    const same = await fetchGamma([{ at: 'SystemFolder/vc1.dll', data: x64('a') }, { at: 'Other/vc1.dll', data: x64('a') }, { at: 'SystemFolder/vc2.dll', data: x64('two') }]);
    assert.equal(same.exitCode, 0, same.lines.join('\n'));
    assert.match(JSON.parse(readFileSync(path.join(platformDir(), 'gamma', MARKER), 'utf8')).runtime[0].from, /^(Other|SystemFolder)\/vc1\.dll$/);
  });

  it('leaves a file that is already beside the programs alone, and says so (in the line and in the marker)', async () => {
    const own = x64('shipped with the product');
    const { exitCode, lines } = await fetchGamma([{ at: 'PFiles/Gamma/bin/vc1.dll', data: own }, { at: 'SystemFolder/vc1.dll', data: x64('merge module') }, { at: 'SystemFolder/vc2.dll', data: x64('two') }]);
    assert.equal(exitCode, 0, lines.join('\n'));
    assert.deepEqual(readFileSync(path.join(platformDir(), 'gamma', 'bin', 'vc1.dll')), own);
    const marker = JSON.parse(readFileSync(path.join(platformDir(), 'gamma', MARKER), 'utf8'));
    assert.deepEqual(marker.runtime[0], { name: 'vc1.dll', from: 'beside the programs already (left alone)', size: own.length, sha256: sha(own) });
    assert.match(lines.find((l) => /^gamma: kept /.test(l)), /kept 1 file of Stand-in runtime from the installer into bin: vc2\.dll .*; left alone because the product folder already holds it: vc1\.dll/);
  });

  it('a tool with no runtime entry is unpacked exactly as before: nothing is searched, the marker has no runtime field', async () => {
    const { exitCode } = await runFetch(serveGood(), { only: ['gamma'] }, { runner: fakeRun({ image: { extra: GOOD_IMAGE } }) });
    assert.equal(exitCode, 0);
    assert.equal(JSON.parse(readFileSync(path.join(platformDir(), 'gamma', MARKER), 'utf8')).runtime, undefined);
    assert.equal(existsSync(path.join(platformDir(), 'gamma', 'bin', 'vc1.dll')), false);
  });

  it('a hostile name in the manifest (a path, a parent, another extension) stops the run before anything is fetched', async () => {
    for (const hostile of ['../vc1.dll', 'sub/vc1.dll', 'vc1.exe', 'C:vc1.dll']) {
      const { exitCode, lines, calls } = await fetchGamma(GOOD_IMAGE, { manifest: withRuntime({ ...RUNTIME, files: [hostile] }) });
      assert.equal(exitCode, 1, hostile);
      assert.match(lines.join('\n'), /manifest: .*runtime\.files/, hostile);
      assert.equal(calls.length, 0, 'msiexec was not started');
    }
  });

  it('a Hugin folder fetched before this task (no runtime files in its marker) is not current: tools:fetch refuses it, says why and how to fetch it again, and --dry-run says it would refuse', async () => {
    await runFetch(serveGood(), { only: ['gamma'] }); // the folder as an earlier command left it: a marker of the same version and hash, no runtime
    const before = server.requests.length;
    const manifest = withRuntime();
    const { exitCode, results, lines } = await runFetch(manifest, { only: ['gamma'] });
    assert.equal(exitCode, 1);
    assert.equal(results[0].status, 'refused');
    assert.match(gammaLine(lines), /was fetched before AIM kept the Stand-in runtime files: its marker names none of vc1\.dll, vc2\.dll.*left alone \(delete that folder yourself to fetch again\)/);
    assert.equal(server.requests.length, before, 'nothing is downloaded for a folder that is refused');
    const dry = await runFetch(manifest, { only: ['gamma'], dryRun: true });
    assert.match(dry.lines.join('\n'), /there but .*was fetched before AIM kept the Stand-in runtime files.*would refuse/s);
  });

  it('a folder whose marker names the runtime files but which lost one is not current either, and a folder that has them all is skipped', async () => {
    await fetchGamma(GOOD_IMAGE);
    const again = await runFetch(withRuntime(), { only: ['gamma'] });
    assert.equal(again.results[0].status, 'skipped');
    rmSync(path.join(platformDir(), 'gamma', 'bin', 'vc2.dll'));
    const lost = await runFetch(withRuntime(), { only: ['gamma'] });
    assert.equal(lost.results[0].status, 'refused');
    assert.match(gammaLine(lost.lines), /lacks vc2\.dll beside its programs although its marker says it kept it/);
  });
});

describe('a tool that borrows a runtime file from another: the last pass of tools:fetch (alpha borrows vc1.dll from gamma, whose installer carries it)', () => {
  const RUNTIME = { into: 'bin', files: ['vc1.dll', 'vc2.dll'], name: 'Stand-in runtime', licenceUrl: 'https://example.org/licence', note: 'a stand-in for the Microsoft files' };
  const x64 = (tag) => Buffer.concat([peBytes({ machine: 'x64', imports: ['kernel32.dll'] }), Buffer.from(tag)]);
  const IMAGE = [{ at: 'SystemFolder/vc1.dll', data: x64('one') }, { at: 'SystemFolder/vc2.dll', data: x64('two') }];
  const ALPHA_EXE = peBytes({ imports: ['kernel32.dll', 'VC1.dll'] });
  const alphaZip = makeZip([{ name: 'alpha-1.0/alpha.exe', data: ALPHA_EXE }]);
  const SHA_ONE = sha(x64('one'));

  /** The manifest: gamma (the installer) keeps vc1 and vc2; alpha (a zip) borrows vc1 from it, into `into`. `borrow: false` is a manifest from before. */
  function manifestOf({ into = '.', borrow = true } = {}) {
    const manifest = serveGood(manifestFor({ alpha: alphaZip }));
    served.set('/alpha.zip', alphaZip);
    const { tools } = manifest.platforms['win32-x64'];
    if (borrow) {
      tools.gamma.runtime = RUNTIME;
      tools.alpha.runtime = { ...RUNTIME, into, files: ['vc1.dll'], fromTool: 'gamma' };
    }
    return manifest;
  }
  const PROGRAM = peBytes({ imports: ['kernel32.dll'] });
  const image = (extra = IMAGE) => ({ gamma: PROGRAM, nona: PROGRAM, extra });
  /** Run with the harness's stand-in guard (alpha's own step would refuse an exe that imports a DLL which is not beside it yet, as a manifest from before could not know). */
  const OLD = { deps: {} };
  const runIt = (manifest, options = {}, { extra = IMAGE, deps = { programNeeds: undefined }, runner = fakeRun({ image: image(extra) }) } = {}) => runFetch(manifest, { only: ['alpha', 'gamma'], ...options }, { runner, deps });
  const alphaDir = () => path.join(platformDir(), 'alpha');
  const alphaLine = (lines) => lines.filter((l) => /^(?:fetched|skipped|refused|failed|completed|not-ready)\s+alpha:/.test(l));
  const markerOf = (name) => JSON.parse(readFileSync(path.join(platformDir(), name, MARKER), 'utf8'));

  it('a whole fetch: both are in place, alpha holds the file with the hash gamma\'s marker records, its marker has the record, one line says so, and the strict guard passes', async () => {
    const { exitCode, lines, progress, results } = await runIt(manifestOf());
    assert.equal(exitCode, 0, lines.join('\n'));
    assert.equal(readFileSync(path.join(alphaDir(), 'vc1.dll')).length, x64('one').length);
    assert.equal(sha(readFileSync(path.join(alphaDir(), 'vc1.dll'))), SHA_ONE);
    assert.equal(markerOf('gamma').runtime.find((r) => r.name === 'vc1.dll').sha256, SHA_ONE);
    assert.deepEqual(markerOf('alpha').runtime, [{ name: 'vc1.dll', from: 'gamma', size: x64('one').length, sha256: SHA_ONE }]);
    assert.equal(existsSync(path.join(alphaDir(), 'vc2.dll')), false, 'only the files alpha names');
    assert.ok(progress.some((l) => /^alpha: vc1\.dll comes with gamma and is placed at the end of the command; until then alpha starts only on a PC that has Microsoft's Visual C\+\+ runtime$/.test(l)), progress.join('\n'));
    const kept = lines.filter((l) => /^alpha: kept /.test(l));
    assert.equal(kept.length, 1, lines.join('\n'));
    assert.match(kept[0], /^alpha: kept vc1\.dll of Stand-in runtime from gamma \(bin\/vc1\.dll, \d+ bytes, sha256 [0-9a-f]{12}\); it is Microsoft's, not the project's: licence https:\/\/example\.org\/licence$/);
    assert.match(alphaLine(lines).join('\n'), /completed\s+alpha: vc1\.dll beside it \(from gamma\); every program meets its imports/);
    assert.match(lines.at(-1), /done: .*completed/);
    assert.deepEqual(statuses(results.filter((r) => r.name === 'gamma')), { gamma: 'fetched' });
  });

  it('alpha already in place with an old marker, gamma fetched in this run: alpha is completed, and alpha\'s archive is NOT downloaded again', async () => {
    const first = await runIt(manifestOf({ borrow: false }), { only: ['alpha'] }, OLD);
    assert.equal(first.exitCode, 0);
    assert.equal(markerOf('alpha').runtime, undefined);
    const before = server.requests.filter((r) => r === '/alpha.zip').length;
    const second = await runIt(manifestOf(), { only: ['gamma'] });
    assert.equal(second.exitCode, 0, second.lines.join('\n'));
    assert.equal(server.requests.filter((r) => r === '/alpha.zip').length, before, 'no download of alpha');
    assert.equal(sha(readFileSync(path.join(alphaDir(), 'vc1.dll'))), SHA_ONE);
    assert.equal(markerOf('alpha').runtime[0].from, 'gamma');
    assert.match(alphaLine(second.lines).join('\n'), /completed\s+alpha: /);
  });

  /** `manifest` with each of `names` (alpha, gamma) naming a licence text it downloads (`/<name>-LICENSE`), as a manifest does after the texts were added to it. */
  function withTexts(manifest, names) {
    const { tools } = manifest.platforms['win32-x64'];
    for (const name of names) {
      const text = Buffer.from(`THE LICENCE TEXT OF ${name}\n`);
      tools[name].licenceFiles = [{ url: server.url(`/${name}-LICENSE`), sha256: sha(text), size: text.length, to: 'LICENSE', readOn: '2026-12-29' }];
      served.set(`/${name}-LICENSE`, text);
    }
    return manifest;
  }

  it('a borrower that only lacks its licence text is completed all the same (the last pass reads its program, not its texts), keeps every field of its marker, and is topped up by a run that includes it', async () => {
    await runIt(manifestOf({ borrow: false }), { only: ['alpha'] }, OLD);
    const before = markerOf('alpha');
    const manifest = withTexts(manifestOf(), ['alpha', 'gamma']);
    const second = await runIt(manifest, { only: ['gamma'] });
    assert.equal(second.exitCode, 0, second.lines.join('\n'));
    assert.match(alphaLine(second.lines).join('\n'), /completed\s+alpha: vc1\.dll beside it \(from gamma\)/);
    assert.equal(sha(readFileSync(path.join(alphaDir(), 'vc1.dll'))), SHA_ONE);
    assert.equal(existsSync(path.join(alphaDir(), 'LICENSE')), false, 'the pass adds no text: a run that includes the tool does');
    assert.ok(!server.requests.includes('/alpha-LICENSE'));
    const completed = markerOf('alpha');
    assert.deepEqual({ ...completed, runtime: undefined }, { ...before, runtime: undefined }, 'every other field of the marker stays');
    assert.equal(completed.runtime[0].from, 'gamma');
    const topped = await runIt(manifest, { only: ['alpha'] });
    assert.equal(topped.exitCode, 0, topped.lines.join('\n'));
    assert.match(topped.lines.join('\n'), /alpha: 1\.0: already in place .*; its licence texts were added/);
    assert.equal(readFileSync(path.join(alphaDir(), 'LICENSE'), 'utf8'), 'THE LICENCE TEXT OF alpha\n');
    assert.deepEqual(markerOf('alpha').runtime, completed.runtime, 'the record of the borrowed file survives the top-up');
    assert.equal(sha(readFileSync(path.join(alphaDir(), 'vc1.dll'))), SHA_ONE);
  });

  it('a lender that only lacks its licence text lends: no wait line, and the borrower is completed', async () => {
    await runIt(manifestOf(), { only: ['gamma'] });
    await runIt(manifestOf({ borrow: false }), { only: ['alpha'] }, OLD);
    const { exitCode, lines } = await runIt(withTexts(manifestOf(), ['gamma']), { only: ['alpha'] });
    assert.equal(exitCode, 0, lines.join('\n'));
    assert.match(alphaLine(lines).join('\n'), /completed\s+alpha: vc1\.dll beside it \(from gamma\)/);
    assert.ok(!lines.some((l) => /not-ready|lacks its licence text|comes from gamma's installer/.test(l)), lines.join('\n'));
    assert.equal(sha(readFileSync(path.join(alphaDir(), 'vc1.dll'))), SHA_ONE);
    assert.equal(existsSync(path.join(platformDir(), 'gamma', 'LICENSE')), false, 'gamma is not topped up by a run that leaves it out');
  });

  it('a second run copies nothing and rewrites nothing (the file and the marker are as they were), and says nothing of kept files', async () => {
    await runIt(manifestOf());
    const marker = readFileSync(path.join(alphaDir(), MARKER), 'utf8');
    const dll = statSync(path.join(alphaDir(), 'vc1.dll')).mtimeMs;
    clock += 5000;
    const again = await runIt(manifestOf());
    assert.equal(again.exitCode, 0, again.lines.join('\n'));
    assert.equal(readFileSync(path.join(alphaDir(), MARKER), 'utf8'), marker);
    assert.equal(statSync(path.join(alphaDir(), 'vc1.dll')).mtimeMs, dll);
    assert.ok(!again.lines.some((l) => /kept /.test(l)), again.lines.join('\n'));
    assert.match(alphaLine(again.lines).join('\n'), /skipped\s+alpha: .*already beside it/);
  });

  it('a recorded file that is gone is copied again', async () => {
    await runIt(manifestOf());
    rmSync(path.join(alphaDir(), 'vc1.dll'));
    const again = await runIt(manifestOf());
    assert.equal(again.exitCode, 0, again.lines.join('\n'));
    assert.equal(sha(readFileSync(path.join(alphaDir(), 'vc1.dll'))), SHA_ONE);
  });

  it('gamma left out (--only=alpha, never fetched): alpha stays as it is, the pass says what it lacks, where it comes from, what that means and the command, and the result is not ready', async () => {
    const { exitCode, lines, results } = await runIt(manifestOf(), { only: ['alpha'] });
    assert.equal(exitCode, 1);
    assert.equal(existsSync(path.join(alphaDir(), 'vc1.dll')), false);
    assert.equal(statuses(results).alpha, 'not-ready');
    const line = alphaLine(lines).find((l) => l.startsWith('not-ready'));
    assert.match(line, /alpha: lacks vc1\.dll, which comes from gamma's installer \(gamma is not fetched\); alpha starts only on a PC that has Microsoft's Visual C\+\+ runtime until then\. When gamma is in place, run: corepack pnpm tools:fetch/);
    assert.match(lines.at(-1), /INCOMPLETE: .*not ready \(alpha\)/);
  });

  it('gamma that did not unpack (msiexec failed): the same, with the reason; the others go on', async () => {
    const { exitCode, lines } = await runIt(manifestOf(), {}, { runner: fakeRun({ msi: 'admin' }) });
    assert.equal(exitCode, 1);
    assert.match(alphaLine(lines).join('\n'), /not-ready\s+alpha: lacks vc1\.dll, which comes from gamma's installer \(gamma did not unpack: msiexec ended with code 1925/);
    assert.ok(existsSync(path.join(alphaDir(), 'alpha.exe')), 'alpha itself is in place');
  });

  it('gamma in place but not current (a folder of an older fetch, refused): the same, naming why', async () => {
    await runIt(manifestOf({ borrow: false }), { only: ['gamma'] }, OLD);
    const { exitCode, lines } = await runIt(manifestOf(), { only: ['alpha'] }, OLD);
    assert.equal(exitCode, 1);
    assert.match(alphaLine(lines).join('\n'), /not-ready\s+alpha: lacks vc1\.dll, which comes from gamma's installer \(gamma was fetched before AIM kept the Stand-in runtime files/);
    assert.match(alphaLine(lines).join('\n'), /until then\. To put gamma in place: delete the folder of gamma under the tools folder, then run corepack pnpm tools:fetch --only=gamma \(that run completes alpha too\)$/m);
    assert.doesNotMatch(alphaLine(lines).join('\n'), /When gamma is in place, run/, 'a plain fetch would refuse the old folder again');
  });

  it('refuses a source whose bytes changed after gamma was fetched (its marker records another hash), copies nothing', async () => {
    await runIt(manifestOf(), { only: ['gamma'] });
    writeFileSync(path.join(platformDir(), 'gamma', 'bin', 'vc1.dll'), x64('changed'));
    const { exitCode, lines } = await runIt(manifestOf(), { only: ['alpha'] });
    assert.equal(exitCode, 1);
    assert.match(alphaLine(lines).join('\n'), /refused\s+alpha: gamma\/vc1\.dll changed since gamma was fetched \(its marker records sha256 [0-9a-f]{12}, the file hashes to [0-9a-f]{12}\): not copied; the bytes must be those gamma's marker recorded when gamma was fetched/);
    assert.equal(existsSync(path.join(alphaDir(), 'vc1.dll')), false);
  });

  it('refuses a source that is not an x64 PE image, and one whose folder on the way is a link', async () => {
    await runIt(manifestOf(), { only: ['gamma'] });
    const record = markerOf('gamma');
    const source = path.join(platformDir(), 'gamma', 'bin', 'vc1.dll');
    writeFileSync(source, x64('x'));
    const x86 = Buffer.concat([peBytes({ machine: 'x86', imports: [] }), Buffer.from('x')]);
    writeFileSync(source, x86);
    for (const r of record.runtime) if (r.name === 'vc1.dll') r.sha256 = sha(x86);
    writeFileSync(path.join(platformDir(), 'gamma', MARKER), JSON.stringify(record));
    const first = await runIt(manifestOf(), { only: ['alpha'] });
    assert.match(alphaLine(first.lines).join('\n'), /refused\s+alpha: gamma\/vc1\.dll is x86, not x64/);
    // a junction in place of gamma's bin
    const real = path.join(root, 'real-bin');
    renameSync(path.join(platformDir(), 'gamma', 'bin'), real);
    symlinkSync(real, path.join(platformDir(), 'gamma', 'bin'), 'junction');
    const second = await runIt(manifestOf(), { only: ['alpha'] });
    assert.match(alphaLine(second.lines).join('\n'), /refused\s+alpha: .*gamma.*bin is a link \(a junction or a symbolic link\): refused/);
    assert.equal(existsSync(path.join(alphaDir(), 'vc1.dll')), false);
  });

  it('refuses a destination that is there with other bytes, naming both hashes, and never overwrites it', async () => {
    await runIt(manifestOf(), { only: ['alpha', 'gamma'] });
    rmSync(path.join(alphaDir(), 'vc1.dll'));
    writeFileSync(path.join(alphaDir(), 'vc1.dll'), 'somebody else\'s file');
    const marker = readFileSync(path.join(alphaDir(), MARKER), 'utf8');
    const { exitCode, lines } = await runIt(manifestOf(), { only: ['alpha'] });
    assert.equal(exitCode, 1);
    assert.match(alphaLine(lines).join('\n'), /refused\s+alpha: alpha\/vc1\.dll is already there with other bytes \(sha256 [0-9a-f]{12}, gamma's is [0-9a-f]{12}\): refused, never overwritten/);
    assert.equal(readFileSync(path.join(alphaDir(), 'vc1.dll'), 'utf8'), 'somebody else\'s file');
    assert.equal(readFileSync(path.join(alphaDir(), MARKER), 'utf8'), marker, 'the marker is not touched either');
  });

  it('a destination file that is already there with the same bytes is recorded in the marker and left as it is', async () => {
    await runIt(manifestOf(), { only: ['alpha', 'gamma'] });
    const dll = statSync(path.join(alphaDir(), 'vc1.dll')).mtimeMs;
    const marker = markerOf('alpha');
    delete marker.runtime;
    writeFileSync(path.join(alphaDir(), MARKER), JSON.stringify(marker));
    const again = await runIt(manifestOf(), { only: ['alpha'] });
    assert.equal(again.exitCode, 0, again.lines.join('\n'));
    assert.equal(statSync(path.join(alphaDir(), 'vc1.dll')).mtimeMs, dll);
    assert.equal(markerOf('alpha').runtime[0].sha256, SHA_ONE);
  });

  it('refuses a destination folder that is a junction, and copies nothing through it', async () => {
    const outside = path.join(root, 'outside');
    mkdirSync(outside);
    const manifest = manifestOf({ into: 'sub' });
    await runIt(manifest, { only: ['gamma'] });
    await runIt(manifestOf({ borrow: false }), { only: ['alpha'] }, OLD);
    symlinkSync(outside, path.join(alphaDir(), 'sub'), 'junction');
    const { exitCode, lines } = await runIt(manifest, { only: ['alpha'] });
    assert.equal(exitCode, 1);
    assert.match(alphaLine(lines).join('\n'), /refused\s+alpha: .*sub is a link \(a junction or a symbolic link\): refused, nothing is copied through it/);
    assert.deepEqual(readdirSync(outside), []);
  });

  it('then runs the guard on alpha STRICTLY: a program that needs something else is not ready, with the guard\'s words, and no DLL is waived', async () => {
    const bad = makeZip([{ name: 'alpha-1.0/alpha.exe', data: peBytes({ imports: ['kernel32.dll', 'VC1.dll', 'other.dll'] }) }]);
    const manifest = serveGood(manifestFor({ alpha: bad }));
    served.set('/alpha.zip', bad);
    manifest.platforms['win32-x64'].tools.gamma.runtime = RUNTIME;
    manifest.platforms['win32-x64'].tools.alpha.runtime = { ...RUNTIME, into: '.', files: ['vc1.dll'], fromTool: 'gamma' };
    const { exitCode, results, lines, progress } = await runIt(manifest);
    assert.equal(exitCode, 1);
    assert.equal(statuses(results).alpha, 'failed', 'alpha\'s own step: the guard does not waive other.dll');
    assert.match(toolLines(lines).join('\n'), /alpha\/alpha needs other\.dll/);
    assert.ok(progress.some((l) => /vc1\.dll comes with gamma/.test(l)), 'only the borrowed name is said to come later');
  });

  it('is not ready when the strict guard still finds a need after the file was placed (the pass keeps the file and says what is missing)', async () => {
    const wants = peBytes({ imports: ['kernel32.dll', 'VC1.dll', 'VC2.dll'] });
    const zip = makeZip([{ name: 'alpha-1.0/alpha.exe', data: wants }]);
    const manifest = serveGood(manifestFor({ alpha: zip }));
    served.set('/alpha.zip', zip);
    manifest.platforms['win32-x64'].tools.gamma.runtime = RUNTIME;
    const old = globalThis.structuredClone(manifest); // a folder of alpha fetched before anything was known of the runtime
    manifest.platforms['win32-x64'].tools.alpha.runtime = { ...RUNTIME, into: '.', files: ['vc1.dll'], fromTool: 'gamma' };
    await runIt(old, { only: ['alpha'] }, OLD);
    const { exitCode, lines } = await runIt(manifest, { only: ['gamma'] });
    assert.equal(exitCode, 1);
    assert.match(alphaLine(lines).join('\n'), /not-ready\s+alpha: alpha\/alpha needs VC2\.dll/);
    assert.ok(existsSync(path.join(alphaDir(), 'vc1.dll')), 'the file that was borrowed stays');
  });

  it('--dry-run says what the pass would do and changes nothing', async () => {
    await runIt(manifestOf(), { only: ['alpha', 'gamma'] });
    rmSync(path.join(alphaDir(), 'vc1.dll'));
    const snapshot = () => readdirSync(platformDir(), { recursive: true }).toSorted((a, b) => a.localeCompare(b)).map((p) => `${p}:${statSync(path.join(platformDir(), p)).isFile() ? statSync(path.join(platformDir(), p)).size : 'dir'}`);
    const before = snapshot();
    const dry = await runIt(manifestOf(), { only: ['alpha'], dryRun: true });
    assert.match(dry.lines.join('\n'), /alpha: the last pass would copy vc1\.dll \(\d+ bytes\) from gamma's bin\/vc1\.dll into alpha's folder/);
    assert.deepEqual(snapshot(), before);
    assert.equal(existsSync(path.join(alphaDir(), 'vc1.dll')), false);
  });

  it('runs on every run for a tool that is in place, also with --skip, and leaves a tool that is not in place to its own result', async () => {
    await runIt(manifestOf(), { only: ['gamma'] });
    await runIt(manifestOf({ borrow: false }), { only: ['alpha'] }, OLD);
    const skipped = await runIt(manifestOf(), { only: undefined, skip: ['gamma', 'delta', 'beta'] });
    assert.equal(skipped.exitCode, 0, skipped.lines.join('\n'));
    assert.equal(sha(readFileSync(path.join(alphaDir(), 'vc1.dll'))), SHA_ONE);
    rmSync(alphaDir(), { recursive: true });
    const none = await runIt(manifestOf(), { only: ['gamma'] });
    assert.equal(alphaLine(none.lines).length, 0, 'alpha is not in place: the pass says nothing of it');
  });

  /** Every file of a folder with the hash of its bytes: what a test compares before and after to show that nothing was written there. */
  const listing = (folder) => readdirSync(folder).toSorted((a, b) => a.localeCompare(b)).map((n) => `${n}:${sha(readFileSync(path.join(folder, n)))}`);
  const gammaDir = () => path.join(platformDir(), 'gamma');

  it('refuses a borrower whose own folder is a junction (the tool folder is the first step of the way), and nothing lands outside the tools folder', async () => {
    await runIt(manifestOf(), { only: ['gamma'] });
    await runIt(manifestOf({ borrow: false }), { only: ['alpha'] }, OLD);
    const outside = path.join(root, 'moved-alpha');
    renameSync(alphaDir(), outside);
    symlinkSync(outside, alphaDir(), 'junction');
    const before = listing(outside);
    const { exitCode, lines } = await runIt(manifestOf(), { only: ['gamma'] });
    assert.equal(exitCode, 1, lines.join('\n'));
    assert.match(alphaLine(lines).join('\n'), /refused\s+alpha: alpha is a link \(a junction or a symbolic link\): refused, nothing is copied through it/);
    assert.deepEqual(listing(outside), before, 'the DLL, the marker and a .part would have landed here');
  });

  it('refuses a borrower whose folder is a junction also when the files go into a subfolder', async () => {
    const manifest = manifestOf({ into: 'sub' });
    await runIt(manifest, { only: ['gamma'] });
    await runIt(manifestOf({ borrow: false }), { only: ['alpha'] }, OLD);
    const outside = path.join(root, 'moved-alpha');
    renameSync(alphaDir(), outside);
    symlinkSync(outside, alphaDir(), 'junction');
    const before = listing(outside);
    const { lines } = await runIt(manifest, { only: ['gamma'] });
    assert.match(alphaLine(lines).join('\n'), /refused\s+alpha: alpha is a link/);
    assert.deepEqual(listing(outside), before);
  });

  it('refuses a lender whose own folder is a junction: nothing is copied from outside the tools folder', async () => {
    await runIt(manifestOf(), { only: ['gamma'] });
    await runIt(manifestOf({ borrow: false }), { only: ['alpha'] }, OLD);
    const moved = path.join(root, 'moved-gamma');
    renameSync(gammaDir(), moved);
    symlinkSync(moved, gammaDir(), 'junction');
    const { exitCode, lines } = await runIt(manifestOf(), { only: ['alpha'] });
    assert.equal(exitCode, 1, lines.join('\n'));
    assert.match(alphaLine(lines).join('\n'), /refused\s+alpha: gamma is a link \(a junction or a symbolic link\): refused, gamma\/vc1\.dll is not taken through it/);
    assert.equal(existsSync(path.join(alphaDir(), 'vc1.dll')), false);
  });

  describe('an error in the pass is a failed tool, not a crash (and a failed write leaves nothing behind)', () => {
    const busy = () => Object.assign(new Error('EBUSY: resource busy or locked, copyfile'), { code: 'EBUSY' });
    const seams = (more) => ({ deps: { programNeeds: undefined, ...more } });

    it('a copy that throws: alpha is "failed" with the error named, the others and the summary are there, the exit code is 1, nothing is left in alpha', async () => {
      await runIt(manifestOf({ borrow: false }), { only: ['alpha'] }, OLD);
      const before = listing(alphaDir());
      const { exitCode, results, lines } = await runIt(manifestOf(), { only: ['gamma'] }, seams({ copyFile: () => Promise.reject(busy()) }));
      assert.equal(exitCode, 1, lines.join('\n'));
      assert.ok(results.some((r) => r.name === 'gamma' && r.status === 'fetched'), 'the other tool\'s result is kept');
      assert.ok(results.some((r) => r.name === 'alpha' && r.status === 'failed'));
      assert.match(alphaLine(lines).join('\n'), /failed\s+alpha: the last pass failed: EBUSY: resource busy or locked, copyfile/);
      assert.match(lines.at(-1), /INCOMPLETE: .*failed \(alpha\)/);
      assert.deepEqual(listing(alphaDir()), before);
    });

    it('a marker write that throws after the file was copied: the file this run copied is removed, the folder is exactly as it was, and alpha is "failed"', async () => {
      await runIt(manifestOf({ borrow: false }), { only: ['alpha'] }, OLD);
      const before = listing(alphaDir());
      const failing = (file) => (file.endsWith(MARKER) ? Promise.reject(Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })) : writeJson(file, {}));
      const { exitCode, lines } = await runIt(manifestOf(), { only: ['gamma'] }, seams({ writeJson: failing }));
      assert.equal(exitCode, 1);
      assert.match(alphaLine(lines).join('\n'), /failed\s+alpha: the last pass failed: EPERM: operation not permitted, rename/);
      assert.deepEqual(listing(alphaDir()), before, 'the DLL it copied is gone again');
    });

    it('a raw file-system error that holds a name from an archive is printed on one line, with no control character in it (a fetched tool and the last pass alike)', async () => {
      const hostile = (file) => Promise.reject(Object.assign(new Error(`ENOTDIR: not a directory, mkdir 'top/evil\nfetched     alpha: all in place\u001b[2K${path.basename(file)}'`), { code: 'ENOTDIR' }));
      const first = await runIt(manifestOf({ borrow: false }), { only: ['alpha'] }, { deps: { hooks: { stage: (name, stage) => (stage === 'unpacked' ? hostile(name) : undefined) } } });
      const shown = first.lines.join('\n');
      assert.match(shown, /failed\s+alpha: .*ENOTDIR: not a directory, mkdir 'top\/evil\\x0afetched {5}alpha: all in place\\x1b\[2K/);
      assert.equal(shown.includes(String.fromCodePoint(0x1b)), false, 'no escape character reaches the console');
      assert.equal(first.lines.filter((l) => /^fetched\s+alpha:/.test(l)).length, 0, 'no forged line of its own');
      await runIt(manifestOf({ borrow: false }), { only: ['alpha'] }, OLD);
      const second = await runIt(manifestOf(), { only: ['gamma'] }, seams({ writeJson: (file) => (file.endsWith(MARKER) ? hostile(file) : writeJson(file, {})) }));
      assert.match(alphaLine(second.lines).join('\n'), /failed\s+alpha: the last pass failed: ENOTDIR.*top\/evil\\x0afetched/);
      assert.equal(second.lines.filter((l) => /^fetched\s+alpha:/.test(l)).length, 0);
    });

    it('a file that was there before is never removed by that clean-up (the pass only undoes what it copied in this run)', async () => {
      await runIt(manifestOf(), { only: ['alpha', 'gamma'] });
      const marker = markerOf('alpha');
      delete marker.runtime;
      writeFileSync(path.join(alphaDir(), MARKER), JSON.stringify(marker));
      const before = listing(alphaDir());
      const failing = (file) => Promise.reject(new Error(`cannot write ${path.basename(file)}`));
      const { lines } = await runIt(manifestOf(), { only: ['alpha'] }, seams({ writeJson: failing }));
      assert.match(alphaLine(lines).join('\n'), /failed\s+alpha: the last pass failed: cannot write \.aim-tool\.json/);
      assert.deepEqual(listing(alphaDir()), before, 'vc1.dll was there before and stays');
    });
  });
});

describe("the last pass is for Windows (the files it moves are Windows programs' DLLs)", () => {
  it('has nothing to do on another platform: the manifest refuses a runtime entry on a key that is not win32-*, before anything is fetched', async () => {
    const alpha = makeZip([{ name: 'alpha-1.0/alpha', data: 'ALPHA', unixMode: 0o100755 }]);
    const manifest = serveGood(manifestFor({ key: 'linux-x64', exe: '', alpha }));
    served.set('/alpha.zip', alpha);
    const { tools } = manifest.platforms['linux-x64'];
    tools.gamma.runtime = { into: 'bin', files: ['vc1.dll'], name: 'x', licenceUrl: 'https://example.org/l', note: 'x' };
    tools.alpha.runtime = { into: '.', files: ['vc1.dll'], fromTool: 'gamma', name: 'x', licenceUrl: 'https://example.org/l', note: 'x' };
    const { exitCode, lines, results } = await runFetch(manifest, { platform: 'linux', only: ['alpha'] }, { runner: fakeRun({ platform: 'linux' }), deps: { programNeeds: undefined } });
    assert.equal(exitCode, 1);
    assert.deepEqual(results, []);
    assert.match(lines.join('\n'), /manifest: linux-x64\/alpha\.runtime is only for a win32 key/);
    assert.deepEqual(server.requests, []);
    assert.equal(existsSync(platformDir('linux-x64')), false);
  });
});

describe('writeJson leaves no half-written file behind', () => {
  it('removes its .part when the WRITE fails half way (a full disk), and says why it failed', async () => {
    const target = path.join(root, 'full.json');
    const halfWritten = (part) => {
      writeFileSync(part, '{"a"');
      return Promise.reject(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }));
    };
    await assert.rejects(writeJson(target, { a: 1 }, halfWritten), /ENOSPC/);
    assert.deepEqual(readdirSync(root).filter((n) => n.endsWith('.part')), []);
    assert.equal(existsSync(target), false);
  });

  it('removes its .part when the rename fails (the target is a folder that is not empty), for every caller, and says why it failed', async () => {
    const target = path.join(root, 'target.json');
    mkdirSync(target);
    writeFileSync(path.join(target, 'inside'), 'x');
    await assert.rejects(writeJson(target, { a: 1 }), (e) => typeof e.code === 'string');
    assert.deepEqual(readdirSync(root).filter((n) => n.endsWith('.part')), []);
    assert.deepEqual(readdirSync(target), ['inside']);
  });

  it('writes a file whole when nothing is in the way', async () => {
    const file = path.join(root, 'ok.json');
    await writeJson(file, { a: 1 });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { a: 1 });
    assert.deepEqual(readdirSync(root).filter((n) => n.endsWith('.part')), []);
  });
});

describe('the pieces a retry, a link and a cap need', () => {
  const busy = (code, times) => {
    let calls = 0;
    return {
      calls: () => calls,
      rename: async () => {
        calls += 1;
        if (calls <= times) throw Object.assign(new Error(code), { code });
      },
    };
  };

  it('renameInto tries again for a busy file (a scanner holds a freshly written executable) with a longer budget, and not for any other error', async () => {
    const delays = [];
    const sleep = async (ms) => delays.push(ms);
    const eight = busy('EPERM', 8);
    await renameInto(path.join(root, 'nothing-a'), path.join(root, 'nowhere-a'), sleep, eight.rename);
    assert.equal(eight.calls(), 9);
    assert.ok(delays.length === 8 && delays.at(-1) > delays[0], 'the wait grows');
    assert.ok(delays.reduce((a, b) => a + b, 0) >= 5000, 'a budget of seconds, not a blink');
    const never = busy('EBUSY', 99);
    await assert.rejects(renameInto(path.join(root, 'nothing-b'), path.join(root, 'nowhere-b'), sleep, never.rename), /EBUSY/);
    assert.ok(never.calls() <= 12);
    const other = busy('ENOENT', 99);
    await assert.rejects(renameInto(path.join(root, 'nothing-c'), path.join(root, 'nowhere-c'), sleep, other.rename), /ENOENT/);
    assert.equal(other.calls(), 1);
  });

  it('measureTree refuses a link or junction inside what an installer unpacked, and a tree over either cap', async () => {
    const tree = path.join(root, 'tree');
    mkdirSync(path.join(tree, 'a'), { recursive: true });
    writeFileSync(path.join(tree, 'a', 'x.bin'), Buffer.alloc(100));
    assert.deepEqual(await measureTree(tree, { maxEntries: 10, maxUnpackedBytes: 1000 }), { entries: 2, bytes: 100 });
    await assert.rejects(measureTree(tree, { maxEntries: 1, maxUnpackedBytes: 1000 }), /more than 1 entries/);
    await assert.rejects(measureTree(tree, { maxEntries: 10, maxUnpackedBytes: 50 }), /more than 50 bytes/);
    mkdirSync(path.join(root, 'outside'), { recursive: true });
    symlinkSync(path.join(root, 'outside'), path.join(tree, 'a', 'junction'), 'junction');
    await assert.rejects(measureTree(tree, { maxEntries: 10, maxUnpackedBytes: 1000 }), /is a link: refused/);
  });
});

describe("AIM's own Node: fetched with the others, never a tool", () => {
  const NODE = makeZip([
    { name: 'node-v1.0-win-x64/node.exe', data: 'NODE-EXE' },
    { name: 'node-v1.0-win-x64/LICENSE', data: 'Node.js is licensed for use as follows' },
    { name: 'node-v1.0-win-x64/npm.cmd', data: 'npm' },
    { name: 'node-v1.0-win-x64/node_modules/npm/package.json', data: '{}' },
    { name: 'node-v1.0-win-x64/node_modules/corepack/package.json', data: '{}' },
  ]);

  /** The four stand-in tools and a Node entry as the real manifest shapes it: beside `tools`, from nodejs.org, without a `ships` field. */
  function withNode(manifest = manifestFor(), change = () => undefined) {
    const node = common(['node'], {
      kind: 'zip',
      url: 'https://nodejs.org/dist/v1.0/node-v1.0-win-x64.zip',
      file: 'node-v1.0-win-x64.zip',
      sha256: sha(NODE),
      size: NODE.length,
      maxBytes: 50_000_000,
      files: [{ from: 'node-v1.0-win-x64/node.exe', to: 'node.exe' }, { from: 'node-v1.0-win-x64/LICENSE', to: 'LICENSE' }],
      limits: LIMITS,
    });
    delete node.ships;
    const key = Object.keys(manifest.platforms)[0];
    manifest.allowedHosts.push('nodejs.org');
    manifest.platforms[key].node = node;
    change(node, manifest);
    return manifest;
  }

  /** A folder of already downloaded archives, as `--from` takes them. */
  function downloads(files = { 'node-v1.0-win-x64.zip': NODE, 'alpha-1.0.zip': ALPHA }) {
    const from = path.join(root, 'downloads');
    mkdirSync(from, { recursive: true });
    for (const [name, bytes] of Object.entries(files)) writeFileSync(path.join(from, name), bytes);
    return from;
  }

  it('--only=node unpacks the program and the licence into node/ with a marker, and leaves npm, corepack and the rest of the archive out', async () => {
    const { exitCode, results, lines } = await runFetch(withNode(), { from: downloads(), only: ['node'] });
    assert.equal(exitCode, 0, lines.join('\n'));
    assert.deepEqual(statuses(results), { node: 'fetched' });
    const folder = path.join(platformDir(), 'node');
    assert.deepEqual(sorted(readdirSync(folder)), [MARKER, 'LICENSE', 'node.exe']);
    assert.equal(readFileSync(path.join(folder, 'node.exe'), 'utf8'), 'NODE-EXE');
    const marker = JSON.parse(readFileSync(path.join(folder, MARKER), 'utf8'));
    assert.deepEqual([marker.tool, marker.version, marker.sha256], ['node', '1.0', sha(NODE)]);
    assert.deepEqual(sorted(readdirSync(platformDir())), ['node'], 'no other tool, no temporary folder');
  });

  it('is fetched with the others when nothing is asked for, and a second run says it is in place', async () => {
    const manifest = withNode(serveGood());
    served.set('/node.zip', NODE);
    const first = await runFetch(manifest, { from: downloads({ 'node-v1.0-win-x64.zip': NODE, 'alpha-1.0.zip': ALPHA, 'beta-1.0.zip': BETA, 'gamma-1.0.msi': GAMMA_MSI }) });
    assert.equal(first.exitCode, 0, first.lines.join('\n'));
    assert.deepEqual(statuses(first.results), { alpha: 'fetched', beta: 'fetched', node: 'fetched', delta: 'fetched', gamma: 'fetched' });
    assert.deepEqual(first.results.map((r) => r.name), ['alpha', 'beta', 'node', 'delta', 'gamma'], 'the zips first (Node among them), then pip, then the installer');
    const again = await runFetch(manifest, { from: downloads(), only: ['node'] });
    assert.deepEqual(statuses(again.results), { node: 'skipped' });
    assert.match(again.lines[0], /already in place/);
  });

  it('refuses a Node whose bytes do not match the hash, before it unpacks anything, and a node folder that holds something else', async () => {
    const bad = await runFetch(withNode(), { from: downloads({ 'node-v1.0-win-x64.zip': Buffer.concat([NODE.subarray(0, NODE.length - 1), Buffer.from('Z')]) }), only: ['node'] });
    assert.equal(bad.exitCode, 1);
    assert.match(bad.lines[0], /SHA-256 mismatch/);
    assert.equal(existsSync(path.join(platformDir(), 'node')), false);
    mkdirSync(path.join(platformDir(), 'node'), { recursive: true });
    writeFileSync(path.join(platformDir(), 'node', 'node.exe'), 'somebody else');
    const other = await runFetch(withNode(), { from: downloads(), only: ['node'] });
    assert.deepEqual(statuses(other.results), { node: 'refused' });
    assert.equal(readFileSync(path.join(platformDir(), 'node', 'node.exe'), 'utf8'), 'somebody else', 'left alone');
  });

  it('refuses a manifest whose Node names another host, before it touches the disk or the network', async () => {
    const manifest = withNode(serveGood(), (node, m) => {
      node.url = server.url('/node.zip');
      m.allowedHosts.push('127.0.0.1');
    });
    const { exitCode, lines } = await runFetch(manifest, { from: downloads(), only: ['node'] });
    assert.equal(exitCode, 1);
    assert.match(lines.join('\n'), /manifest: .*node\.url: Node is fetched from nodejs\.org only, not 127\.0\.0\.1/);
    assert.equal(existsSync(platformDir()), false);
    assert.deepEqual(server.requests, []);
  });

  it('--to puts the folder of fetched tools where it says (the folder AIM_BUNDLED_TOOLS_DIR names), and nothing under the checkout', async () => {
    const to = path.join(root, 'elsewhere', 'win32-x64');
    const { exitCode, lines } = await runFetch(withNode(), { from: downloads(), only: ['node'], to });
    assert.equal(exitCode, 0, lines.join('\n'));
    assert.equal(readFileSync(path.join(to, 'node', 'node.exe'), 'utf8'), 'NODE-EXE');
    assert.ok(lines.at(-1).endsWith(`Tools folder: ${to}`), lines.at(-1));
    assert.equal(existsSync(path.join(root, 'vendor')), false);
    const plan = await runFetch(withNode(), { dryRun: true, only: ['node'], to });
    assert.match(plan.lines.join('\n'), /node 1\.0: https:\/\/nodejs\.org\/dist\/v1\.0\/node-v1\.0-win-x64.zip .*already in place: would skip/);
  });

  it('--dry-run plans it with its host and size, and --only names it among the real ones in a usage error', async () => {
    const manifest = withNode();
    const { lines } = await runFetch(manifest, { dryRun: true });
    assert.match(lines.join('\n'), new RegExp(`node 1\\.0: https://nodejs\\.org/dist/v1\\.0/node-v1\\.0-win-x64.zip \\(${(NODE.length / 1e6).toFixed(1)} MB, unzip.*to fetch`));
    const unknown = await runFetch(manifest, { only: ['nope'] });
    assert.match(unknown.lines[0], /alpha, beta, gamma, delta, node/);
  });

  it("is found by nothing that looks for a tool: the worker's resolver offers none of the tool programs from a folder that holds only Node", async () => {
    await runFetch(withNode(), { from: downloads(), only: ['node'] });
    const { createToolResolver } = await import(pathToFileURL(path.join(HERE, '..', 'apps', 'worker', 'src', 'tools.ts')).href);
    const resolver = createToolResolver({ platform: 'win32', env: { PATH: '' }, toolsDir: undefined, bundledDir: () => platformDir(), now: () => 0 });
    for (const name of ['ffmpeg', 'rclone', 'restic', 'dnglab', 'enfuse']) assert.equal(await resolver.resolve(name), undefined, name);
  });

  it("parses --to as a path, and the real manifest's dry run lists Node among the programs it would fetch", () => {
    assert.equal(parseArgs(['--to=somewhere/win32-x64']).options.to, path.resolve('somewhere/win32-x64'));
    assert.ok(parseArgs(['--to']).error !== undefined);
    const out = execFileSync(process.execPath, [path.join(HERE, 'tools-fetch.mjs'), '--dry-run', '--for=win32-x64'], { encoding: 'utf8', timeout: 60_000 });
    assert.match(out, /node 24\.22\.3: https:\/\/nodejs\.org\/dist\/v24\.22\.3\/node-v24\.22\.3-win-x64.zip \(37\.8 MB, unzip, SHA-256 e612af99f626/);
  });
});

// ── the licence texts ────────────────────────────────────────────────────────────────────────────────────────────────

describe('the licence texts of a tool', () => {
  const TEXT = Buffer.from('THE LICENCE TEXT\n');
  const OTHER_TEXT = Buffer.from('THE LICENCE TEXZ\n');
  const markerOf = (name) => JSON.parse(readFileSync(path.join(platformDir(), name, MARKER), 'utf8'));
  /** Everything under the platform folder with its content, as a snapshot a test compares before and after. */
  const snapshot = () => sorted(readdirSync(platformDir(), { recursive: true })).map((p) => `${p}:${statSync(path.join(platformDir(), p)).isFile() ? readFileSync(path.join(platformDir(), p), 'utf8') : 'dir'}`);

  /** `manifest` with alpha naming its kept program and a text it downloads (`/alpha-LICENSE`), as one file in its folder. */
  function withText(manifest, over = {}) {
    manifest.platforms['win32-x64'].tools.alpha.licenceFiles = [
      { kept: 'alpha.exe' },
      { url: server.url('/alpha-LICENSE'), sha256: sha(TEXT), size: TEXT.length, to: 'LICENSE', readOn: '2026-12-29', ...over },
    ];
    served.set('/alpha-LICENSE', TEXT);
    return manifest;
  }

  describe('a fetch', () => {
    it('writes a text it downloads beside the program, lists it and the kept ones in the marker, and asks the downloader for it with the text\'s own cap, size and the manifest\'s hosts', async () => {
      const asked = [];
      const download = (options) => {
        asked.push(options);
        return downloadFile(options);
      };
      const manifest = withText(serveGood());
      const { exitCode, lines, results } = await runFetch(manifest, { only: ['alpha'] }, { deps: { download } });
      assert.equal(exitCode, 0, lines.join('\n'));
      assert.deepEqual(statuses(results), { alpha: 'fetched' });
      assert.deepEqual(server.requests, ['/alpha.zip', '/alpha-LICENSE']);
      assert.deepEqual(readFileSync(path.join(platformDir(), 'alpha', 'LICENSE')), TEXT);
      assert.deepEqual(markerOf('alpha').licenceFiles, [{ path: 'alpha.exe', sha256: sha('ALPHA-EXE') }, { path: 'LICENSE', sha256: sha(TEXT) }]);
      const [, textRequest] = asked;
      assert.equal(textRequest.url, server.url('/alpha-LICENSE'));
      assert.equal(textRequest.maxBytes, LICENCE_MAX_BYTES);
      assert.equal(textRequest.expectedSize, TEXT.length);
      assert.deepEqual(textRequest.allowedHosts, manifest.allowedHosts);
      assert.deepEqual(textRequest.redirectHosts, manifest.redirectHosts);
      assert.deepEqual(readdirSync(platformDir()).filter((n) => n.startsWith('.tmp-')), [], 'no temporary folder is left');
    });

    it('writes a text into a folder of its own below the tool\'s folder', async () => {
      const manifest = withText(serveGood(), { to: 'doc/licences/LICENSE-ALPHA' });
      const done = await runFetch(manifest, { only: ['alpha'] });
      assert.equal(done.exitCode, 0, done.lines.join('\n'));
      assert.deepEqual(readFileSync(path.join(platformDir(), 'alpha', 'doc', 'licences', 'LICENSE-ALPHA')), TEXT);
      assert.deepEqual(markerOf('alpha').licenceFiles.map((entry) => entry.path), ['alpha.exe', 'doc/licences/LICENSE-ALPHA']);
    });

    it('fails the tool as a program mismatch does when the text\'s hash differs, and leaves no folder, no marker and no temporary folder', async () => {
      const manifest = withText(serveGood());
      served.set('/alpha-LICENSE', OTHER_TEXT);
      const { exitCode, results, lines } = await runFetch(manifest, { only: ['alpha'] });
      assert.equal(exitCode, 1);
      assert.deepEqual(statuses(results), { alpha: 'failed' });
      assert.match(lines[0], /SHA-256 mismatch: the manifest says [0-9a-f]{64}, the file hashes to [0-9a-f]{64}/);
      assert.equal(existsSync(path.join(platformDir(), 'alpha')), false);
      assert.deepEqual(readdirSync(platformDir()).filter((n) => n.startsWith('.tmp-')), []);
    });

    it('fails the tool when the text\'s size is not the manifest\'s, and leaves no folder', async () => {
      const wrongSize = await runFetch(withText(serveGood(), { size: TEXT.length + 1 }), { only: ['alpha'] });
      assert.equal(wrongSize.results[0].status, 'failed');
      assert.equal(existsSync(path.join(platformDir(), 'alpha')), false);
    });

    it('fails the tool, with the sentence, when a text its folder should keep is not in what its download holds (a missing file, a folder), and is not told as "did not unpack"', async () => {
      for (const kept of ['doc/NOPE.txt', 'share']) {
        const manifest = serveGood();
        manifest.platforms['win32-x64'].tools.gamma.licenceFiles = [{ kept }];
        const { exitCode, results, lines } = await runFetch(manifest, { only: ['gamma'] }); // NOSONAR S9382: one case after the other over the one folder
        assert.equal(exitCode, 1, kept);
        assert.deepEqual(statuses(results), { gamma: 'failed' }, kept);
        assert.match(lines.find((line) => line.startsWith('failed')), new RegExp(`gamma: its licence text ${kept} is not in what its download holds`), kept);
        assert.equal(existsSync(path.join(platformDir(), 'gamma')), false, kept);
        assert.equal(existsSync(path.join(platformDir(), STATE_FILE)), false, 'a missing text is no "did not unpack" state');
      }
    });

    it('reads a text from <folder>/<tool>-<file name of its path> with --from, checks it like an archive, and never deletes the user\'s file', async () => {
      const from = path.join(root, 'downloads');
      mkdirSync(from);
      writeFileSync(path.join(from, 'alpha-1.0.zip'), ALPHA);
      writeFileSync(path.join(from, 'alpha-LICENSE'), TEXT);
      const { exitCode, lines } = await runFetch(withText(serveGood(), { to: 'doc/LICENSE' }), { from, only: ['alpha'] });
      assert.equal(exitCode, 0, lines.join('\n'));
      assert.deepEqual(server.requests, [], 'nothing was downloaded');
      assert.deepEqual(readFileSync(path.join(platformDir(), 'alpha', 'doc', 'LICENSE')), TEXT);
      assert.equal(existsSync(path.join(from, 'alpha-LICENSE')), true);
    });

    it('says which file --from lacks, and refuses a text of --from whose hash differs', async () => {
      const from = path.join(root, 'downloads');
      mkdirSync(from);
      writeFileSync(path.join(from, 'alpha-1.0.zip'), ALPHA);
      const missing = await runFetch(withText(serveGood()), { from, only: ['alpha'] });
      assert.equal(missing.results[0].status, 'failed');
      assert.match(missing.lines[0], /alpha-LICENSE is not in .*downloads.*comes from https:\/\/127\.0\.0\.1/);
      writeFileSync(path.join(from, 'alpha-LICENSE'), OTHER_TEXT);
      const wrong = await runFetch(withText(serveGood()), { from, only: ['alpha'] });
      assert.equal(wrong.results[0].status, 'failed');
      assert.match(wrong.lines[0], /SHA-256 mismatch.*left where it is/s);
      assert.equal(existsSync(path.join(from, 'alpha-LICENSE')), true, 'a file given with --from is never deleted');
      assert.equal(existsSync(path.join(platformDir(), 'alpha')), false);
    });
  });

  describe('a folder fetched before the texts', () => {
    /** Fetches alpha as an older run did (no text in the manifest), and returns the manifest that now names a text. */
    async function fetchedBefore() {
      const old = serveGood();
      await runFetch(old, { only: ['alpha'] });
      clock += 60_000;
      server.requests.length = 0;
      return withText(serveGood());
    }

    it('gets its text without the program being downloaded again, rewrites its marker with the list and keeps the rest of the marker, and prints one line for it', async () => {
      const manifest = await fetchedBefore();
      const before = markerOf('alpha');
      const { exitCode, results, lines } = await runFetch(manifest, { only: ['alpha'] });
      assert.equal(exitCode, 0, lines.join('\n'));
      assert.deepEqual(statuses(results), { alpha: 'skipped' }, 'the summary counts it as in place');
      assert.deepEqual(server.requests, ['/alpha-LICENSE'], 'the archive is not requested again');
      assert.equal(lines[0], `skipped      alpha: 1.0: already in place (${path.join(platformDir(), 'alpha')}); its licence texts were added`);
      assert.equal(toolLines(lines).length, 1);
      assert.match(lines.at(-1), /done: 1 already in place/);
      assert.deepEqual(readFileSync(path.join(platformDir(), 'alpha', 'LICENSE')), TEXT);
      const after = markerOf('alpha');
      assert.deepEqual(after.licenceFiles, [{ path: 'alpha.exe', sha256: sha('ALPHA-EXE') }, { path: 'LICENSE', sha256: sha(TEXT) }]);
      assert.deepEqual({ ...after, licenceFiles: undefined }, { ...before, licenceFiles: undefined }, 'every other field stays as it was, fetchedAt too');
      assert.deepEqual(readdirSync(platformDir()).filter((n) => n.startsWith('.tmp-')), []);
    });

    it('reads the text of the top-up from <folder>/<tool>-<file name of its path> with --from, asks the network for nothing, and keeps the user\'s file', async () => {
      await runFetch(serveGood(), { only: ['alpha'] });
      clock += 60_000;
      server.requests.length = 0;
      const from = path.join(root, 'downloads');
      mkdirSync(from);
      writeFileSync(path.join(from, 'alpha-LICENSE'), TEXT);
      const { exitCode, results, lines } = await runFetch(withText(serveGood(), { to: 'doc/LICENSE' }), { from, only: ['alpha'] });
      assert.equal(exitCode, 0, lines.join('\n'));
      assert.deepEqual(statuses(results), { alpha: 'skipped' });
      assert.match(lines[0], /its licence texts were added/);
      assert.deepEqual(server.requests, [], 'neither the archive nor the text was requested');
      assert.deepEqual(readFileSync(path.join(platformDir(), 'alpha', 'doc', 'LICENSE')), TEXT);
      assert.deepEqual(readFileSync(path.join(from, 'alpha-LICENSE')), TEXT, 'a file given with --from is never deleted');
    });

    it('is topped up, not removed, with --replace: the texts are added, a file of the user\'s in the folder stays, and the archive is not requested again', async () => {
      const manifest = await fetchedBefore();
      writeFileSync(path.join(platformDir(), 'alpha', 'mine.txt'), 'my own file');
      const { exitCode, results, lines } = await runFetch(manifest, { only: ['alpha'], replace: true });
      assert.equal(exitCode, 0, lines.join('\n'));
      assert.deepEqual(statuses(results), { alpha: 'skipped' });
      assert.match(lines[0], /already in place .*; its licence texts were added$/);
      assert.deepEqual(server.requests, ['/alpha-LICENSE'], 'the archive is not requested again');
      assert.equal(readFileSync(path.join(platformDir(), 'alpha', 'mine.txt'), 'utf8'), 'my own file', 'the folder was not removed');
      assert.deepEqual(readFileSync(path.join(platformDir(), 'alpha', 'LICENSE')), TEXT);
    });

    it('is in place on the next run: no request, no line about texts', async () => {
      const manifest = await fetchedBefore();
      await runFetch(manifest, { only: ['alpha'] });
      server.requests.length = 0;
      const again = await runFetch(manifest, { only: ['alpha'] });
      assert.deepEqual(server.requests, []);
      assert.equal(again.lines[0], `skipped      alpha: 1.0: already in place (${path.join(platformDir(), 'alpha')})`);
    });

    it('replaces a text that differs from the manifest\'s, replaces a link where a text goes (what it leads to is not touched), and refuses a folder there', async () => {
      const manifest = await fetchedBefore();
      await runFetch(manifest, { only: ['alpha'] });
      const file = path.join(platformDir(), 'alpha', 'LICENSE');
      writeFileSync(file, 'somebody edited this');
      const fixed = await runFetch(manifest, { only: ['alpha'] });
      assert.match(fixed.lines[0], /its licence texts were added/);
      assert.deepEqual(readFileSync(file), TEXT);
      const outside = path.join(root, 'outside');
      mkdirSync(outside);
      writeFileSync(path.join(outside, 'mine.txt'), 'not a licence text');
      rmSync(file);
      symlinkSync(outside, file, 'junction');
      const linked = await runFetch(manifest, { only: ['alpha'] });
      assert.match(linked.lines[0], /its licence texts were added/);
      assert.equal(lstatSync(file).isFile(), true, 'the link is gone and a plain file is there');
      assert.deepEqual(readFileSync(file), TEXT);
      assert.equal(readFileSync(path.join(outside, 'mine.txt'), 'utf8'), 'not a licence text', 'what the link led to is left as it was');
      rmSync(file);
      mkdirSync(file);
      const folder = await runFetch(manifest, { only: ['alpha'] });
      assert.equal(folder.results[0].status, 'failed', 'a folder where the text goes is not removed');
      assert.match(folder.lines[0], /LICENSE is a folder/);
      assert.equal(statSync(file).isDirectory(), true);
    });

    it('fails the tool and leaves the folder exactly as it was when the text cannot be fetched or does not match', async () => {
      const manifest = await fetchedBefore();
      const was = snapshot();
      served.set('/alpha-LICENSE', OTHER_TEXT);
      const wrong = await runFetch(manifest, { only: ['alpha'] });
      assert.equal(wrong.exitCode, 1);
      assert.deepEqual(statuses(wrong.results), { alpha: 'failed' });
      assert.match(wrong.lines[0], /SHA-256 mismatch/);
      served.delete('/alpha-LICENSE');
      const gone = await runFetch(manifest, { only: ['alpha'] });
      assert.equal(gone.results[0].status, 'failed');
      assert.deepEqual(snapshot(), was, 'not one byte of the folder changed');
    });

    it('is "different" when a text its own download held is gone: refused and left alone, like a missing program', async () => {
      const manifest = serveGood();
      manifest.platforms['win32-x64'].tools.alpha.files.push({ from: 'alpha-1.0/README.txt', to: 'README.txt' });
      manifest.platforms['win32-x64'].tools.alpha.licenceFiles = [{ kept: 'README.txt' }];
      assert.equal((await runFetch(manifest, { only: ['alpha'] })).exitCode, 0);
      rmSync(path.join(platformDir(), 'alpha', 'README.txt'));
      const was = snapshot();
      server.requests.length = 0;
      const { exitCode, results, lines } = await runFetch(manifest, { only: ['alpha'] });
      assert.equal(exitCode, 1);
      assert.deepEqual(statuses(results), { alpha: 'refused' });
      assert.match(lines[0], /lacks its licence text README\.txt although its marker says it is complete.*left alone/);
      assert.deepEqual(snapshot(), was);
      assert.deepEqual(server.requests, []);
    });

    it('says in a dry run that it would add the texts, and writes nothing', async () => {
      const manifest = await fetchedBefore();
      const was = snapshot();
      const { lines } = await runFetch(manifest, { only: ['alpha'], dryRun: true });
      assert.match(lines.join('\n'), /alpha 1\.0: .*already in place: would add its licence texts/);
      assert.deepEqual(snapshot(), was);
      assert.deepEqual(server.requests, []);
    });
  });

  describe('a folder that is there and different', () => {
    /** A folder of the user's own at alpha's place, no marker, holding a file of theirs. */
    function userFolder() {
      mkdirSync(path.join(platformDir(), 'alpha'), { recursive: true });
      writeFileSync(path.join(platformDir(), 'alpha', 'mine.txt'), 'my own build');
    }

    it('is left alone without --replace', async () => {
      userFolder();
      const { exitCode, results, lines } = await runFetch(serveGood(), { only: ['alpha'] });
      assert.equal(exitCode, 1);
      assert.deepEqual(statuses(results), { alpha: 'refused' });
      assert.match(lines[0], /has no marker.*left alone \(delete that folder yourself to fetch again\)/);
      assert.equal(readFileSync(path.join(platformDir(), 'alpha', 'mine.txt'), 'utf8'), 'my own build');
      assert.deepEqual(server.requests, []);
    });

    it('is removed and fetched again with --replace, and the line says what was found and what was done', async () => {
      userFolder();
      const { exitCode, results, lines } = await runFetch(withText(serveGood()), { only: ['alpha'], replace: true });
      assert.equal(exitCode, 0, lines.join('\n'));
      assert.deepEqual(statuses(results), { alpha: 'fetched' });
      assert.match(lines[0], new RegExp(`^fetched      alpha: 1\\.0: ${path.join(platformDir(), 'alpha').replaceAll('\\', '\\\\')} was there and has no marker of this command.*; it was removed and fetched again: fetched \\(`));
      assert.equal(existsSync(path.join(platformDir(), 'alpha', 'mine.txt')), false);
      assert.equal(readFileSync(path.join(platformDir(), 'alpha', 'alpha.exe'), 'utf8'), 'ALPHA-EXE');
      assert.deepEqual(readFileSync(path.join(platformDir(), 'alpha', 'LICENSE')), TEXT);
    });

    it('never removes a folder that is in place, or one the manifest does not name, and removes only the folder of the tool it is fetching', async () => {
      const manifest = serveGood();
      await runFetch(manifest, { only: ['alpha', 'beta'] });
      server.requests.length = 0;
      mkdirSync(path.join(platformDir(), 'stranger'));
      writeFileSync(path.join(platformDir(), 'stranger', 'keep.txt'), 'not a tool of the manifest');
      rmSync(path.join(platformDir(), 'beta', 'bin', 'beta.exe'));
      const { results, lines } = await runFetch(manifest, { only: ['alpha', 'beta'], replace: true });
      assert.deepEqual(statuses(results), { alpha: 'skipped', beta: 'fetched' });
      assert.match(lines.join('\n'), /beta: 1\.0: .* was there and lacks beta although its marker says it is complete; it was removed and fetched again/);
      assert.deepEqual(server.requests, ['/beta.zip'], 'alpha, which was in place, was not fetched again');
      assert.equal(readFileSync(path.join(platformDir(), 'stranger', 'keep.txt'), 'utf8'), 'not a tool of the manifest');
    });

    it('never removes the launchers folder of a pip environment, whatever --replace says: it is refused and left as it was', async () => {
      mkdirSync(path.join(platformDir(), 'delta'), { recursive: true });
      writeFileSync(path.join(platformDir(), 'delta', 'mine.txt'), 'my own launcher');
      const was = snapshot();
      const { exitCode, results, lines } = await runFetch(serveGood(), { only: ['delta'], replace: true });
      assert.equal(exitCode, 1);
      assert.deepEqual(statuses(results), { delta: 'refused' });
      assert.match(lines[0], /has no marker.*left alone/);
      assert.deepEqual(snapshot(), was);
    });

    it('says the fetch that follows the removal failed, with the removal said first', async () => {
      userFolder();
      const manifest = withText(serveGood());
      served.delete('/alpha.zip');
      const { exitCode, results, lines } = await runFetch(manifest, { only: ['alpha'], replace: true });
      assert.equal(exitCode, 1);
      assert.deepEqual(statuses(results), { alpha: 'failed' });
      assert.match(lines[0], /was there and has no marker.*; it was removed, and fetching it again did not work: /);
      assert.equal(existsSync(path.join(platformDir(), 'alpha', 'mine.txt')), false);
    });

    it('says in a dry run that it would replace it (and would refuse without the flag), and writes nothing', async () => {
      userFolder();
      const was = snapshot();
      const replace = await runFetch(serveGood(), { only: ['alpha'], dryRun: true, replace: true });
      assert.match(replace.lines.join('\n'), /alpha 1\.0: .*there but has no marker of this command.*: would replace/);
      const plain = await runFetch(serveGood(), { only: ['alpha'], dryRun: true });
      assert.match(plain.lines.join('\n'), /there but has no marker of this command.*: would refuse/);
      assert.deepEqual(snapshot(), was);
    });

    it('is a flag of the command line, and nothing else', () => {
      assert.equal(parseArgs(['--replace']).options.replace, true);
      assert.equal(parseArgs(['--replace', '--to=somewhere']).options.to, path.resolve('somewhere'));
      assert.ok(parseArgs(['--replace=yes']).error !== undefined);
    });
  });
});
