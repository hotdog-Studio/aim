// Tests for scripts/tools-fetch.mjs (Task W3-fetch, D75): `corepack pnpm tools:fetch` against stand-in archives served from a listener on
// 127.0.0.1 that each test starts and closes, with a fake msiexec and a fake Python/pip (the injected `run`). Every safety property of the
// command has its test: a good fetch, a hash mismatch, a truncated download, a redirect to http, hostile archives (a `..`, an absolute and a
// drive-qualified name, a symlink, a junction, 100 000 entries, an entry past the cap), a killed run (a real child process that ends itself),
// a second run, a tool that is there but different, `--from`, `--only`, `--dry-run`, Hugin not unpacking, no Python, the real resolver finding
// the result, nothing left running or listening. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setImmediate } from 'node:timers';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { loopbackRequest, startLoopback } from './test-loopback.mjs';
import { makeZip } from './test-zip.mjs';
import { downloadFile } from './tools-download.mjs';
import { BUILDING_SENTINEL, cleanLeftovers, fetchTools, findPython, main, parseArgs, STALE_MS, TEMP_SENTINEL } from './tools-fetch.mjs';
import { MARKER, readFetchState, STATE_FILE, vendorToolsDir } from './tools-manifest.mjs';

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
  await server.close();
  assert.equal(server.isListening(), false, 'the listener must be closed');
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
  const zip = (name, buffer, files) => common([name], { kind: 'zip', url: server.url(`/${name}.zip`), file: `${name}-1.0.zip`, sha256: sha(buffer), size: buffer.length, maxBytes: 50_000_000, files, limits: LIMITS });
  return {
    schema: 1,
    allowedHosts: ['127.0.0.1'],
    redirectHosts: ['127.0.0.1'],
    platforms: {
      [key]: {
        tools: {
          alpha: zip('alpha', alpha, [{ from: `alpha-1.0/alpha${exe}`, to: `alpha${exe}` }]),
          beta: zip('beta', beta, [{ find: `beta${exe}`, to: `bin/beta${exe}`, beside: true }]),
          gamma: common(['gamma'], { kind: 'msi-admin', url: server.url('/gamma.msi'), file: 'gamma-1.0.msi', sha256: sha(msi), size: null, maxBytes: 1_000_000, root: { containing: 'bin/gamma' + exe }, limits: LIMITS }),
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

const MSI_STATUSES = { admin: 1925, policy: 1625, other: 1603, empty: 0 };

/** The fake msiexec: writes `PFiles/Gamma/bin/gamma(.exe)` into TARGETDIR, or fails as `scenario` says. */
function fakeMsiexec(scenario, args, exe) {
  const target = args.find((a) => a.startsWith('TARGETDIR=')).slice('TARGETDIR='.length);
  writeFileSync(args[args.indexOf('/L*V') + 1], 'msi log\n');
  if (scenario === 'timeout') return { error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }), status: null };
  if (scenario === 'cannot-start') return { error: Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' }), status: null };
  if (scenario in MSI_STATUSES) return { status: MSI_STATUSES[scenario] };
  mkdirSync(path.join(target, 'PFiles', 'Gamma', 'bin'), { recursive: true });
  mkdirSync(path.join(target, 'PFiles', 'Gamma', 'share'), { recursive: true });
  writeFileSync(path.join(target, 'PFiles', 'Gamma', 'bin', `gamma${exe}`), 'GAMMA');
  writeFileSync(path.join(target, 'PFiles', 'Gamma', 'share', 'data.txt'), 'data');
  writeFileSync(path.join(target, 'gamma-1.0.msi'), 'a copy of the installer, as an administrative image keeps');
  return { status: scenario === 'reboot' ? 3010 : 0 };
}

/** The fake Python: the version check, `-m venv` (makes the environment's python) and `-m pip install` (makes the launchers). */
function fakePython({ pip, python }, file, args, platform) {
  const exe = platform === 'win32' ? '.exe' : '';
  if (args.includes('-c')) return { status: python === 'old' ? 1 : 0 };
  if (args.includes('venv')) {
    const scripts = path.join(args.at(-1), platform === 'win32' ? 'Scripts' : 'bin');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(path.join(scripts, `python${exe}`), 'python');
    return { status: 0 };
  }
  if (!args.includes('pip')) return { status: 1 };
  if (pip === 'fails') return { status: 1, stderr: 'line one\nERROR: hash mismatch\nTHESE PACKAGES DO NOT MATCH THE HASHES' };
  writeFileSync(path.join(path.dirname(file), `delta${exe}`), 'launcher');
  writeFileSync(path.join(path.dirname(file), `delta-debug${exe}`), 'launcher');
  return { status: 0 };
}

/**
 * The fake of everything that starts a process: msiexec, the system Python (version check, `-m venv`, `-m pip install` that makes the
 * launchers). Records every call in `calls`.
 */
function fakeRun({ platform = 'win32', msi = 'ok', pip = 'ok', python = 'ok' } = {}) {
  const calls = [];
  const exe = platform === 'win32' ? '.exe' : '';
  const run = (file, args, options = {}) => {
    calls.push({ file, args, options });
    return /msiexec\.exe$/i.test(file) ? fakeMsiexec(msi, args, exe) : fakePython({ pip, python }, file, args, platform);
  };
  return { run, calls };
}

/** A PATH holding a (stand-in) python in a folder of its own. */
function pythonOnPath(platform = 'win32') {
  const dir = path.join(root, 'pybin');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, platform === 'win32' ? 'python.exe' : 'python3'), 'stand-in');
  return { PATH: dir, SystemRoot: String.raw`C:\Windows` };
}

/** Runs the command with the stand-in world; returns the exit code, the printed lines (stdout), the progress lines and what was run. */
async function runFetch(manifest, options = {}, over = {}) {
  const platform = options.platform ?? 'win32';
  const lines = [];
  const progress = [];
  const runner = over.runner ?? fakeRun({ platform });
  const { exitCode, results } = await fetchTools(
    { root, platform, arch: 'x64', ...options },
    { manifest, download: downloadFile, request: loopbackRequest, run: runner.run, now: () => clock, sleep: () => Promise.resolve(), env: pythonOnPath(platform), log: (l) => lines.push(l), progress: (l) => progress.push(l), ...over.deps },
  );
  return { exitCode, results, lines, progress, calls: runner.calls };
}

const platformDir = (key = 'win32-x64') => vendorToolsDir(root, key);
const statuses = (results) => Object.fromEntries(results.map((r) => [r.name, r.status]));

describe('a good fetch', () => {
  it('puts every tool in its own folder with a marker, prints one line per tool and a summary, and exits 0', async () => {
    const manifest = serveGood();
    const { exitCode, lines, results, progress } = await runFetch(manifest);
    assert.equal(exitCode, 0, lines.join('\n'));
    assert.deepEqual(statuses(results), { alpha: 'fetched', beta: 'fetched', gamma: 'fetched', delta: 'fetched' });
    assert.equal(lines.length, 5, lines.join('\n'));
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
    const alpha = makeZip([{ name: 'alpha-1.0/alpha', data: 'ALPHA' }]);
    const beta = makeZip([{ name: 'beta/bin/beta', data: 'BETA' }, { name: 'beta/bin/libbeta.so', data: 'SO' }]);
    const manifest = serveGood(manifestFor({ key: 'linux-x64', exe: '', alpha, beta }));
    served.set('/alpha.zip', alpha);
    served.set('/beta.zip', beta);
    const runner = fakeRun({ platform: 'linux' });
    const { exitCode, lines, results } = await runFetch(manifest, { platform: 'linux' }, { runner, deps: { findPython: () => '/opt/py/python3' } });
    assert.equal(exitCode, 1, 'gamma (an msi) cannot be unpacked off Windows: it is reported, the others are in place');
    assert.deepEqual(statuses(results), { alpha: 'fetched', beta: 'fetched', gamma: 'not-unpacked', delta: 'fetched' });
    assert.match(lines.find((l) => l.includes('gamma')), /can only be unpacked on Windows/);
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
  /** Runs the child that fetches `alpha` and ends itself before the move into place; returns its exit code. */
  async function killedChild(manifest) {
    try {
      // Asynchronous: this process serves the child's download, so its event loop must stay free.
      await execFileAsync(process.execPath, [path.join(HERE, 'test-fetch-child.mjs')], {
        env: { ...process.env, AIM_TEST_FETCH: JSON.stringify({ root, manifest, platform: 'win32', arch: 'x64', only: ['alpha'] }) },
        encoding: 'utf8',
        timeout: 60_000,
      });
      return 0;
    } catch (e) {
      return e.code;
    }
  }

  it('a killed run leaves a temporary folder that the lookup does not see and no tool; the next run completes, and the leftover goes when it is an hour old', async () => {
    const manifest = serveGood();
    assert.equal(await killedChild(manifest), 137, 'the child ended itself before the rename');
    const dir = platformDir();
    const left = readdirSync(dir);
    assert.equal(left.length, 1, left.join(', '));
    assert.match(left[0], /^\.tmp-alpha-[0-9a-f]{8}$/);
    assert.ok(existsSync(path.join(dir, left[0], TEMP_SENTINEL)));
    assert.ok(existsSync(path.join(dir, left[0], 'stage', 'alpha.exe')), 'the unpacked files were there, one folder down');
    const { createToolResolver } = await import(pathToFileURL(path.join(HERE, '..', 'apps', 'worker', 'src', 'tools.ts')).href);
    const resolver = createToolResolver({ platform: 'win32', env: { PATH: '' }, toolsDir: undefined, bundledDir: () => dir, now: () => 0 });
    assert.equal(await resolver.resolve('alpha'), undefined, 'a half tool is never found');
    // The next run: the leftover is younger than an hour, so it stays (and is reported); the tool is fetched whole.
    const second = await runFetch(manifest, { only: ['alpha'] });
    assert.equal(second.exitCode, 0);
    assert.ok(second.progress.some((l) => l.includes(left[0]) && /less than an hour old/.test(l)));
    assert.ok(existsSync(path.join(dir, left[0])));
    // An hour on, the leftover (which carries the sentinel and is a real folder) is removed.
    clock += STALE_MS + 1000;
    const third = await runFetch(manifest, { only: ['alpha'] });
    assert.ok(third.progress.some((l) => l.startsWith('removed ') && l.includes(left[0])), third.progress.join('\n'));
    assert.equal(existsSync(path.join(dir, left[0])), false);
  });

  it('cleanLeftovers removes only a real folder with the sentinel and the age; a folder without it, a file and a link are left', async () => {
    const dir = platformDir();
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
    ['timeout', /did not finish within 10 minutes and was ended/],
    ['cannot-start', /could not be started/],
    ['empty', /no folder holds bin\/gamma\.exe; the installer holds: /],
  ];
  for (const [scenario, pattern] of reasons) {
    it(`when msiexec ${scenario}: gamma is "did not unpack" with the reason, nothing of it is in place, alpha and beta are, the exit code is 1`, async () => {
      const manifest = serveGood();
      const { exitCode, results, lines } = await runFetch(manifest, {}, { runner: fakeRun({ msi: scenario }) });
      assert.equal(exitCode, 1);
      assert.deepEqual(statuses(results), { alpha: 'fetched', beta: 'fetched', gamma: 'not-unpacked', delta: 'fetched' });
      const line = lines.find((l) => l.includes('gamma'));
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
    assert.ok(lines[0].includes(kept));
  });

  it('treats a reboot-required exit code (3010) as success, and an MSI whose program is missing as not unpacked', async () => {
    const ok = await runFetch(serveGood(), { only: ['gamma'] }, { runner: fakeRun({ msi: 'reboot' }) });
    assert.equal(ok.exitCode, 0);
    const manifest = serveGood();
    manifest.platforms['win32-x64'].tools.gamma.provides = ['gamma', 'gamma-two'];
    rmSync(platformDir(), { recursive: true });
    const lacking = await runFetch(manifest, { only: ['gamma'] });
    assert.equal(statuses(lacking.results).gamma, 'not-unpacked');
    assert.match(lacking.lines[0], /lacks gamma-two/);
  });

  it('does not run msiexec at all when the checkout path has a space (its property syntax cannot take one), and says so', async () => {
    const spaced = path.join(root, 'a folder with spaces');
    mkdirSync(spaced);
    const runner = fakeRun();
    const manifest = serveGood();
    const { results, lines } = await fetchTools(
      { root: spaced, platform: 'win32', arch: 'x64', only: ['gamma'] },
      { manifest, download: downloadFile, request: loopbackRequest, run: runner.run, now: () => clock, sleep: () => Promise.resolve(), env: {}, log: () => undefined, progress: () => undefined },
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

  it('a pip failure says its last lines, leaves no launchers, and the half-built environment is removed on the next run (it carries our sentinel)', async () => {
    const manifest = serveGood();
    const failed = await runFetch(manifest, { only: ['delta'] }, { runner: fakeRun({ pip: 'fails' }) });
    assert.equal(statuses(failed.results).delta, 'failed');
    assert.match(failed.lines[0], /installing the hashed requirements.*failed \(exit 1\).*hash mismatch.*DO NOT MATCH/s);
    const env = path.join(platformDir(), 'delta-env');
    assert.ok(existsSync(path.join(env, BUILDING_SENTINEL)));
    assert.equal(existsSync(path.join(platformDir(), 'delta')), false, 'no launchers are visible to the tool lookup');
    const again = await runFetch(manifest, { only: ['delta'] });
    assert.equal(again.exitCode, 0);
    assert.equal(existsSync(path.join(env, BUILDING_SENTINEL)), false, 'a finished environment carries no building sentinel');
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
    for (const [file, text] of sources) assert.doesNotMatch(code(text), /rejectUnauthorized|NODE_TLS_REJECT_UNAUTHORIZED/, file);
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
