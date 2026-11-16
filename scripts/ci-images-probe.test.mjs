// Tests for scripts/ci-images-probe.mjs, the part of a platform image's start check that proves the image's programs and native modules start inside the
// container. The probe script itself is RUN here in a vm against a stand-in app that behaves like the web server's setup, login and session rules (so a probe
// that forgets the cookie gets the 401 the real one would), with the real node binary as the "tool"; the judgement is the real-tool lane's own
// `checkTools`/`probesFor`, so what is tested is what the lane accepts. Only the `docker exec` around the script is not. `corepack pnpm test:scripts` runs it.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { URL } from 'node:url';
import vm from 'node:vm';
import { after, describe, it } from 'node:test';

import { pinsOf } from './assert-lane-tools.mjs';
import { checkImageLock, CHECK_USER, diagnoseImports, diagnoseModules, dllCommand, dllLines, EXIT_HTTP, httpProblem, installedCommand, moduleCommand, ntstatusWords, probeCommand, probeProblems, probeSpec, proveImage } from './ci-images-probe.mjs';
import { probesFor } from './lane-tools.mjs';
import { fakePe } from './pe-fixture.mjs';
import { loadManifest } from './tools-manifest.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const NODE = process.execPath;
const pins = pinsOf(readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8'), readFileSync(path.join(ROOT, 'scripts', 'ascmhl-requirements.txt'), 'utf8'));
const realManifest = loadManifest();
const fakeManifest = { platforms: { 'win32-x64': { tools: { ffmpeg: { ships: true, provides: ['ffmpeg', 'ffprobe'] }, hugin: { ships: true, provides: ['pano_modify', 'enblend'] }, ascmhl: { ships: false, provides: ['ascmhl'] } } } } };

/**
 * The web server as far as the probe can meet it, with the rules of apps/web (auth.ts, setup and login routes): POST /api/auth/setup creates the first user
 * (201; 409 once there is one; `setupStatus` forces another answer), POST /api/auth/login answers 200 with a session cookie and a CSRF token for that user
 * and 401 for another (`loginStatus` forces one), and GET /api/state and /api/notifications answer 401 without the session cookie. `requests` records what
 * the probe asked, so a test can see that no request but the two posts went without the cookie.
 */
function fakeApp({ tools, setupStatus, loginStatus, stateStatus, notifications = { items: [], total: 0 } } = {}) {
  const requests = [];
  let user;
  const reply = (status, body = {}, headers = {}) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { getSetCookie: () => (headers.cookie ? [`aim_session=${headers.cookie}; Path=/; HttpOnly`] : []) },
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
  const setup = (body) => {
    if (setupStatus !== undefined) return reply(setupStatus);
    if (user !== undefined) return reply(409, { error: 'Setup is already complete' });
    user = { username: body.username, password: body.password };
    return reply(201, { csrf: 'c' }, { cookie: 'setup-session' });
  };
  const login = (body) => {
    if (loginStatus !== undefined) return reply(loginStatus);
    if (user?.username !== body.username || user.password !== body.password) return reply(401, { error: 'Invalid username or password' });
    return reply(200, { csrf: 'csrf-token', username: user.username }, { cookie: 'the-session' });
  };
  const withSession = (pathname) => {
    if (pathname === '/api/state') return stateStatus === undefined ? reply(200, { health: { tools } }) : reply(stateStatus);
    return pathname === '/api/notifications' ? reply(200, notifications) : reply(404);
  };
  const fetch = async (url, init = {}) => {
    const { pathname } = new URL(url);
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    const cookie = init.headers?.cookie;
    requests.push({ pathname, method: init.method ?? 'GET', cookie, body });
    if (pathname === '/api/auth/setup') return setup(body);
    if (pathname === '/api/auth/login') return login(body);
    return cookie === 'aim_session=the-session' ? withSession(pathname) : reply(401, { error: 'Unauthorized' });
  };
  return { fetch, requests, user: () => user };
}

/** A spec of the probe's own shape for the vm tests: `node` is the tool. */
const nodeSpec = (modules = []) => ({ probes: [{ name: 'node', cmd: 'node', args: ['--version'], expect: (out) => /^v\d/.test(out) }], groups: [], modules });

/** Runs the probe's script against `fetch`; returns what it printed and the exit code it asked for (`process.exitCode`: the script never calls `process.exit`, which can cut a pipe's output). */
async function runProbe(spec, fetch) {
  const [, , script] = probeCommand(spec);
  const printed = [];
  const stub = noExit();
  await vm.runInNewContext(script, { fetch, Buffer, require: createRequire(import.meta.url), console: { log: (line) => printed.push(line) }, process: stub });
  const first = printed[0];
  return { printed, exit: stub.exitCode, report: first?.startsWith('{') ? JSON.parse(first) : undefined };
}

/** A stand-in `process` whose `exit` fails the test: the scripts end by themselves with `exitCode` set. */
function noExit() {
  return {
    exitCode: undefined,
    exit: () => {
      throw new Error('process.exit was called: it can drop output that is still being written to a pipe');
    },
  };
}

describe('what is probed', () => {
  it('arm64: the lane\'s Linux probes (by the lane\'s own invocation) less what the image does not hold, plus blockdev as a generic probe', () => {
    const spec = probeSpec({ platform: 'arm64', manifest: undefined, pins });
    const lane = probesFor(pins, 'linux');
    const names = spec.probes.map((p) => p.name);
    assert.deepEqual(names, [...lane.map((p) => p.name).filter((n) => !['ascmhl', 'ascmhl-debug', 'immich'].includes(n)), 'blockdev']);
    for (const p of spec.probes.filter((x) => x.name !== 'blockdev')) {
      const l = lane.find((x) => x.name === p.name);
      assert.deepEqual([p.cmd, p.args], [l.cmd, l.args], p.name);
      // the same verdict as the lane's own function on a few answers
      for (const out of ['', 'ffmpeg version 7', `rclone v${pins.rclone}\n`, 'pto_gen: generate project file from images', `restic ${pins.restic} compiled`]) assert.equal(p.expect?.(out), l.expect?.(out), `${p.name} on ${JSON.stringify(out)}`);
    }
    assert.equal(spec.probes.at(-1).expect(''), false, 'a generic probe wants something printed');
    assert.equal(spec.probes.at(-1).expect('blockdev from util-linux 2.38'), true);
  });

  it('win: the lane\'s win32 probes for the programs the manifest ships, nothing else (no heif tools, no ascmhl)', () => {
    const spec = probeSpec({ platform: 'win', manifest: fakeManifest, pins });
    assert.deepEqual(spec.probes.map((p) => p.name), ['ffmpeg', 'ffprobe', 'enblend', 'pano_modify']);
    assert.deepEqual(spec.groups, [{ group: 'ffmpeg', names: ['ffmpeg', 'ffprobe'] }, { group: 'hugin', names: ['pano_modify', 'enblend'] }]);
  });

  it('win from the real manifest: every program every shipped tool provides has a lane probe, and Hugin\'s banner is accepted with .exe, as the lane\'s win32 rule says', () => {
    const spec = probeSpec({ platform: 'win', manifest: realManifest, pins });
    const provided = Object.values(realManifest.platforms['win32-x64'].tools).filter((t) => t.ships === true).flatMap((t) => t.provides);
    assert.deepEqual(spec.probes.map((p) => p.name).sort(), [...provided].sort());
    const pto = spec.probes.find((p) => p.name === 'pto_gen');
    assert.equal(pto.expect('pto_gen.exe: generate project file from images'), true);
    assert.equal(pto.expect('cpfind.exe: generate project file from images'), false);
  });

  it('modules: sharp from the worker bundle\'s own folder, the password hash as the web loads it (the hashed folder in .next/node_modules, from .next/server/chunks), the HEIC decoder libheif-js and the Immich CLI package as the worker finds them; all hard, per platform (M6, ledger 838)', () => {
    assert.deepEqual(probeSpec({ platform: 'arm64', manifest: undefined, pins }).modules, [
      { name: 'sharp', from: '/app/worker/dist/main.mjs', hard: true },
      {
        name: '@node-rs/argon2',
        from: '/app/web/apps/web/.next/server/chunks/probe.js',
        hashedIn: '/app/web/apps/web/.next/node_modules/@node-rs',
        scope: '@node-rs/',
        prefix: 'argon2-',
        hard: true,
      },
      { name: 'libheif-js', from: '/app/worker/dist/main.mjs', factory: 'libheif-js/libheif-wasm/libheif.js', wasm: 'libheif-js/libheif-wasm/libheif.wasm', hard: true },
      { name: '@immich/cli', from: '/app/worker/dist/main.mjs', folder: '@immich/cli', hard: true },
    ]);
    assert.deepEqual(probeSpec({ platform: 'win', manifest: fakeManifest, pins }).modules, [
      { name: 'sharp', from: String.raw`C:\aim\worker\dist\main.mjs`, hard: true },
      {
        name: '@node-rs/argon2',
        from: String.raw`C:\aim\web\apps\web\.next\server\chunks\probe.js`,
        hashedIn: String.raw`C:\aim\web\apps\web\.next\node_modules\@node-rs`,
        scope: '@node-rs/',
        prefix: 'argon2-',
        hard: true,
      },
      { name: 'libheif-js', from: String.raw`C:\aim\worker\dist\main.mjs`, factory: 'libheif-js/libheif-wasm/libheif.js', wasm: 'libheif-js/libheif-wasm/libheif.wasm', hard: true },
      { name: '@immich/cli', from: String.raw`C:\aim\worker\dist\main.mjs`, folder: '@immich/cli', hard: true },
    ]);
  });

  it('neither script calls process.exit (it can cut output that is still being written to a pipe): both end by themselves with process.exitCode set', () => {
    const spec = probeSpec({ platform: 'win', manifest: realManifest, pins });
    for (const [, , script] of [probeCommand(spec), moduleCommand(spec)]) {
      assert.ok(!script.includes('process.exit('));
      assert.ok(script.includes('process.exitCode'));
    }
  });

  it('the command is `node -e <one script>` with no double quote and no backslash, valid JavaScript, and carries data only (names, flags, module paths)', () => {
    for (const platform of ['arm64', 'win']) {
      const command = probeCommand(probeSpec({ platform, manifest: realManifest, pins }));
      assert.deepEqual(command.slice(0, 2), ['node', '-e']);
      assert.ok(!command[2].includes('"') && !command[2].includes('\\'), 'safe for a Windows command line and a POSIX shell');
      assert.ok(command[2].length < 7000, 'under the Windows command-line limit with room to spare');
      assert.doesNotThrow(() => new vm.Script(command[2]));
      assert.match(command[2], /127\.0\.0\.1:8000/);
      assert.match(command[2], /\/api\/auth\/setup[\s\S]*\/api\/auth\/login[\s\S]*\/api\/state/);
      assert.ok(!/AIM_AUTH/.test(command[2]), 'the probe does not depend on the login being off');
      const encoded = /Buffer\.from\('([^']+)','base64'\)/.exec(command[2])[1];
      const data = JSON.parse(Buffer.from(encoded, 'base64').toString());
      assert.deepEqual(Object.keys(data).sort(), ['modules', 'tools'], 'the cred file path is only there when a test gives one');
      assert.ok(data.tools.every((t) => Object.keys(t).sort().join() === 'args,name'), 'no expectation travels into the container');
      assert.deepEqual(data.modules.map((m) => Object.keys(m).sort().join()), ['from,name', 'from,hashedIn,name,prefix,scope', 'factory,from,name,wasm', 'folder,from,name'], 'no verdict (hard) travels into the container');
    }
  });
});

describe('the probe script, run against a stand-in app that applies the web server\'s rules', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'aim-probe-test-'));
  after(() => rmSync(tmp, { recursive: true, force: true }));
  const credFile = () => path.join(tmp, `cred-${randomUUID()}.json`);
  const spec = (extra = {}, modules = []) => ({ ...nodeSpec(modules), credFile: credFile(), ...extra });
  const listed = [{ name: 'node', found: true, path: NODE }];

  /** A stand-in for the web's `.next` folder: the hashed external where Next puts it, and a package that loads or throws as the test says. */
  function nextFolder(indexJs) {
    const next = path.join(tmp, `next-${randomUUID()}`);
    mkdirSync(path.join(next, 'node_modules', '@node-rs', 'argon2-0123456789abcdef'), { recursive: true });
    mkdirSync(path.join(next, 'server', 'chunks'), { recursive: true });
    writeFileSync(path.join(next, 'node_modules', '@node-rs', 'argon2-0123456789abcdef', 'index.js'), indexJs);
    return {
      name: '@node-rs/argon2',
      from: path.join(next, 'server', 'chunks', 'probe.js'),
      hashedIn: path.join(next, 'node_modules', '@node-rs'),
      scope: '@node-rs/',
      prefix: 'argon2-',
    };
  }
  const working = "exports.hashSync = (p) => 'hash:' + p; exports.verifySync = (h, p) => h === 'hash:' + p;";

  it('signs in as a throwaway first user (setup 201, login 200), asks everything after it with the session cookie, starts a found tool by the path the worker gave, and loads sharp for real', async () => {
    const app = fakeApp({ tools: listed });
    const { report, exit } = await runProbe(spec({}, [{ name: 'sharp', from: path.join(ROOT, 'apps', 'worker', 'package.json') }]), app.fetch);
    assert.equal(exit, undefined);
    assert.deepEqual(report.login, { setup: 201, login: 200, session: true });
    assert.deepEqual(report.tools.map((t) => [t.name, t.state, t.status]), [['node', 'answered', 0]]);
    assert.match(report.tools[0].out, /^v\d+/);
    assert.deepEqual(report.modules, [{ name: 'sharp', status: 'ok' }]);
    assert.match(report.notifications, /^200 /);
    assert.deepEqual(app.requests.map((r) => `${r.method} ${r.pathname}`), ['POST /api/auth/setup', 'POST /api/auth/login', 'GET /api/state', 'GET /api/notifications']);
    assert.ok(app.requests.slice(2).every((r) => r.cookie === 'aim_session=the-session'), 'the state and the notifications go with the cookie the login gave');
  });

  it('prints neither the password nor the session: the report holds statuses only, and the password is a random UUID the container keeps in one file', async () => {
    const file = credFile();
    const app = fakeApp({ tools: listed });
    const { printed } = await runProbe({ ...nodeSpec(), credFile: file }, app.fetch);
    const { username, password } = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(username, CHECK_USER);
    assert.match(password, /^[0-9a-f-]{36}$/);
    assert.ok(!printed.join('\n').includes(password) && !printed.join('\n').includes('the-session') && !printed.join('\n').includes('csrf-token'));
    assert.equal(app.user().password, password);
  });

  it('a second round (the worker had no tools list yet) signs in again with the saved credentials: setup answers 409 and that is fine, login still 200', async () => {
    const file = credFile();
    const app = fakeApp({ tools: [] });
    const first = await runProbe({ ...nodeSpec(), credFile: file }, app.fetch);
    assert.deepEqual(first.report, { pending: true });
    assert.equal(first.exit, 1);
    const again = fakeApp({ tools: listed });
    const second = await runProbe({ ...nodeSpec(), credFile: file }, async (url, init) => {
      const answer = await again.fetch(url, init);
      return new URL(url).pathname === '/api/auth/setup' && init.method === 'POST' ? { ...answer, status: 409, ok: false } : answer;
    });
    assert.equal(second.exit, undefined);
    assert.equal(second.report.login.setup, 409);
  });

  it('a 409 on the FIRST attempt (a user exists that the check did not make) and a login that answers 401 each end it with the step and the status, exit code 3', async () => {
    const occupied = fakeApp({ tools: listed, setupStatus: 409 });
    const a = await runProbe(spec(), occupied.fetch);
    assert.deepEqual(a.report, { httpStatus: 409, step: 'setup' });
    assert.equal(a.exit, EXIT_HTTP);
    const refused = fakeApp({ tools: listed, loginStatus: 401 });
    const b = await runProbe(spec(), refused.fetch);
    assert.deepEqual(b.report, { httpStatus: 401, step: 'login' });
    assert.equal(b.exit, EXIT_HTTP);
  });

  it('a 500 at setup or login (what a broken password hash gives) is printed with its step, for the retry to see', async () => {
    const { report, exit } = await runProbe(spec(), fakeApp({ tools: listed, setupStatus: 500 }).fetch);
    assert.deepEqual(report, { httpStatus: 500, step: 'setup' });
    assert.equal(exit, EXIT_HTTP);
    const login = await runProbe(spec(), fakeApp({ tools: listed, loginStatus: 500 }).fetch);
    assert.deepEqual(login.report, { httpStatus: 500, step: 'login' });
  });

  it('a state request the session does not satisfy is reported as the state step', async () => {
    const { report, exit } = await runProbe(spec(), fakeApp({ tools: listed, stateStatus: 401 }).fetch);
    assert.deepEqual(report, { httpStatus: 401, step: 'state' });
    assert.equal(exit, EXIT_HTTP);
  });

  it('reports a tool the worker lists as missing, one it does not list, and one that cannot start, each in its own state', async () => {
    const probes = { probes: ['a', 'b', 'ghost'].map((name) => ({ name, cmd: name, args: [], expect: undefined })), groups: [], modules: [], credFile: credFile() };
    const tools = [{ name: 'a', found: false }, { name: 'ghost', found: true, path: path.join(ROOT, 'no', 'such', 'program.exe') }];
    const { report } = await runProbe(probes, fakeApp({ tools }).fetch);
    assert.deepEqual(report.tools.map((t) => [t.name, t.state]), [['a', 'missing'], ['b', 'unlisted'], ['ghost', 'answered']]);
    assert.ok(report.tools[2].errorCode, 'the spawn failure travels as data');
  });

  it('exits 1 with "pending" while the worker has no tools list yet', async () => {
    const { report, exit } = await runProbe(spec(), fakeApp({ tools: [] }).fetch);
    assert.equal(exit, 1);
    assert.deepEqual(report, { pending: true });
  });

  it('loads the password hash the way the web does: the hashed folder Next put in .next/node_modules, found by its prefix, required from the bundle\'s own folder, hashed and verified', async () => {
    const { report } = await runProbe(spec({}, [nextFolder(working)]), fakeApp({ tools: listed }).fetch);
    assert.deepEqual(report.modules, [{ name: '@node-rs/argon2', status: 'ok' }]);
  });

  it('a plain require of the package name is NOT what the web does (it fails on Linux and Windows alike): a layout with no hashed folder is a failure naming the folder', async () => {
    const empty = nextFolder(working);
    rmSync(path.join(empty.hashedIn, 'argon2-0123456789abcdef'), { recursive: true });
    const { report } = await runProbe(spec({}, [empty]), fakeApp({ tools: listed }).fetch);
    assert.equal(report.modules[0].status, 'fails');
    assert.match(report.modules[0].error, /^no argon2-\* folder in /);
  });

  it('reports the whole cause chain of a binding that cannot load (napi-rs hides the missing DLL under "Cannot find native binding"), newest attempt first, each message on one line', async () => {
    const throwing = [
      'const first = new Error("The specified module could not be found.\\n\\\\\\\\?\\\\C:\\\\aim\\\\argon2.win32-x64-msvc.node");',
      'const top = new Error("Cannot find native binding. npm has a bug");',
      'top.cause = first;',
      'throw top;',
    ].join('\n');
    const { report } = await runProbe(spec({}, [nextFolder(throwing)]), fakeApp({ tools: listed }).fetch);
    const [m] = report.modules;
    assert.equal(m.status, 'fails');
    assert.match(m.error, /^Cannot find native binding\. npm has a bug <- The specified module could not be found\. .*argon2\.win32-x64-msvc\.node$/);
    assert.ok(!m.error.includes('\n'));
  });

  it('a hash that does not verify is a failure, and a module that does not load is reported by name', async () => {
    const wrong = await runProbe(spec({}, [nextFolder("exports.hashSync = () => 'x'; exports.verifySync = () => false;")]), fakeApp({ tools: listed }).fetch);
    assert.match(wrong.report.modules[0].error, /the hash does not verify/);
    const missing = await runProbe(spec({}, [{ name: 'sharp', from: path.join(ROOT, 'no-such-folder', 'package.json') }]), fakeApp({ tools: listed }).fetch);
    assert.equal(missing.report.modules[0].status, 'fails');
  });

  it('loads the HEIC decoder the way the child process does (the factory of libheif-js and its .wasm file, from the bundle\'s own folder) and finds the Immich CLI package the way the worker does (node_modules/@immich/cli, from the bundle\'s folder upwards): both for real, from this checkout\'s worker', async () => {
    const from = path.join(ROOT, 'apps', 'worker', 'dist', 'main.mjs');
    const packages = [
      { name: 'libheif-js', from, factory: 'libheif-js/libheif-wasm/libheif.js', wasm: 'libheif-js/libheif-wasm/libheif.wasm' },
      { name: '@immich/cli', from, folder: '@immich/cli' },
    ];
    const { report } = await runProbe(spec({}, packages), fakeApp({ tools: listed }).fetch);
    assert.deepEqual(report.modules, [{ name: 'libheif-js', status: 'ok' }, { name: '@immich/cli', status: 'ok' }]);
  });

  it('a build folder without the decoder or without the CLI is a named failure: a package that is not there, a package folder that is not above the bundle, a .wasm file that is empty', async () => {
    const bare = mkdtempSync(path.join(os.tmpdir(), 'aim-no-packages-'));
    const from = path.join(bare, 'worker', 'dist', 'main.mjs');
    const packages = [
      { name: 'libheif-js', from, factory: 'libheif-js/libheif-wasm/libheif.js', wasm: 'libheif-js/libheif-wasm/libheif.wasm' },
      { name: '@immich/cli', from, folder: '@immich/cli' },
    ];
    const { report } = await runProbe(spec({}, packages), fakeApp({ tools: listed }).fetch);
    assert.deepEqual(report.modules.map((m) => m.status), ['fails', 'fails']);
    assert.match(report.modules[0].error, /libheif-js/);
    assert.match(report.modules[1].error, /^no node_modules\/@immich\/cli in or above /);
    // an empty .wasm is a failure too, not a file that merely exists
    const pkg = path.join(bare, 'node_modules', 'libheif-js', 'libheif-wasm');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(path.join(pkg, 'libheif.js'), 'module.exports = function factory() {};');
    writeFileSync(path.join(pkg, 'libheif.wasm'), '');
    const empty = await runProbe(spec({}, [packages[0]]), fakeApp({ tools: listed }).fetch);
    assert.match(empty.report.modules[0].error, /the \.wasm file is empty/);
    rmSync(bare, { recursive: true, force: true });
  });

  it('the module check alone (what runs after a container whose web never answered) loads the same modules without a sign-in and prints them', async () => {
    const [, , script] = moduleCommand(spec({}, [nextFolder(working), { name: 'sharp', from: path.join(ROOT, 'no-such-folder', 'package.json') }]));
    const printed = [];
    await vm.runInNewContext(script, { Buffer, require: createRequire(import.meta.url), console: { log: (l) => printed.push(l) }, process: noExit() });
    assert.deepEqual(JSON.parse(printed[0]).modules.map((m) => [m.name, m.status]), [['@node-rs/argon2', 'ok'], ['sharp', 'fails']]);
    assert.ok(!script.includes('"') && !script.includes('\\'));
  });
});

describe('diagnoseModules', () => {
  it('logs, per module, that it loads or the chain of why not; a diagnosis that cannot run says so and does not throw', () => {
    const said = [];
    const spec = { probes: [], groups: [], modules: [{ name: 'sharp', from: 'x' }, { name: '@node-rs/argon2', from: 'y' }] };
    diagnoseModules({
      spec,
      exec: () => JSON.stringify({ modules: [{ name: 'sharp', status: 'ok' }, { name: '@node-rs/argon2', status: 'fails', error: 'Cannot find native binding <- The specified module could not be found' }] }),
      log: (l) => said.push(l),
    });
    assert.deepEqual(said, ['start check: diagnosis: sharp loads', 'start check: diagnosis: @node-rs/argon2 does not load: Cannot find native binding <- The specified module could not be found']);
    const failed = [];
    diagnoseModules({ spec, exec: () => { throw new Error('no such container\nmore'); }, log: (l) => failed.push(l) });
    assert.deepEqual(failed, ['start check: diagnosis: the module check could not run (no such container)']);
  });
});

/** Runs the import walk's script in a vm against a Windows folder in a temp directory (its System32 holds the given DLLs); returns what it printed. */
async function runWalk(programs, systemFiles) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aim-walk-'));
  try {
    const sys = path.join(root, 'Windows', 'System32');
    mkdirSync(sys, { recursive: true });
    for (const [name, pe] of Object.entries(systemFiles)) writeFileSync(path.join(sys, name), pe);
    const printed = [];
    const stub = noExit();
    stub.env = { SystemRoot: path.join(root, 'Windows') };
    const [, , script] = dllCommand(programs(root));
    await vm.runInNewContext(script, { Buffer, require: createRequire(import.meta.url), console: { log: (line) => printed.push(line) }, process: stub });
    return { printed, exitCode: stub.exitCode, answer: printed[0]?.startsWith('{') ? JSON.parse(printed[0]) : undefined };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('an exit status of the loader is told in words', () => {
  it('names the NTSTATUS codes a program ends with when a DLL, an entry point or an image is wrong, and says nothing for an ordinary exit code', () => {
    assert.equal(ntstatusWords(3221225781), ' (0xC0000135 STATUS_DLL_NOT_FOUND: a DLL the program (or a DLL it loads) needs was not found)');
    assert.match(ntstatusWords(0xc0000139), /^ \(0xC0000139 STATUS_ENTRYPOINT_NOT_FOUND: /);
    assert.match(ntstatusWords(0xc000007b), /^ \(0xC000007B STATUS_INVALID_IMAGE_FORMAT: /);
    assert.match(ntstatusWords(0xc0001234), /^ \(0xC0001234 an NTSTATUS error code: look it up in ntstatus\.h\)$/);
    for (const plain of [0, 1, 255, null, undefined, 'x', 0x80000003]) assert.equal(ntstatusWords(plain), '', String(plain));
  });
});

describe('the import walk (which DLL a program that ended 0xC0000135 is missing)', () => {
  const program = (root) => [path.join(root, 'app', 'tool.exe')];
  const put = (root, name, pe) => {
    mkdirSync(path.join(root, 'app'), { recursive: true });
    writeFileSync(path.join(root, 'app', name), pe);
  };

  it('the command is one argument with no double quote and no backslash, whatever the paths hold (a Windows command line and a POSIX shell are both safe)', () => {
    const [node, flag, script] = dllCommand([String.raw`C:\aim\tools\win32-x64\ffmpeg\bin\ffmpeg.exe`]);
    assert.deepEqual([node, flag], ['node', '-e']);
    assert.ok(!script.includes('"') && !script.includes('\\'));
    assert.ok(!script.includes('__SPEC__'));
  });

  it("names a DLL that is next to nothing, with the DLL that imports it, and reads on into DLLs it finds (system ones too); a delay-load import is not a missing DLL (it is only listed, for the program's own files)", async () => {
    const run = await runWalk(
      (root) => {
        put(root, 'tool.exe', fakePe({ imports: ['kernel32.dll', 'shipped.dll', 'api-ms-win-crt-runtime-l1-1-0.dll', 'gdi32.dll'], delay: ['late.dll'] }));
        put(root, 'shipped.dll', fakePe({ imports: ['kernel32.dll', 'glu32.dll'] }));
        return program(root);
      },
      { 'kernel32.dll': fakePe({ delay: ['neverneeded.dll'] }), 'glu32.dll': fakePe({ imports: ['opengl32.dll'] }) },
    );
    assert.equal(run.exitCode, undefined);
    const [entry] = run.answer.programs;
    assert.deepEqual(entry.missing.map((m) => [m.dll, m.by]).sort(), [
      ['gdi32.dll', ['tool.exe']],
      ['opengl32.dll', ['glu32.dll']],
    ]);
    assert.deepEqual(entry.later, ['late.dll']);
    assert.equal(entry.virtual, 1);
    assert.deepEqual(dllLines(entry).slice(-1), ['start check: diagnosis: tool.exe: also names late.dll as delay-loaded (not needed to start, only when a function from it is called)']);
  });

  it('says nothing is missing when every name is next to the program or in System32', async () => {
    const run = await runWalk(
      (root) => {
        put(root, 'tool.exe', fakePe({ imports: ['kernel32.dll', 'shipped.dll'] }));
        put(root, 'shipped.dll', fakePe({ imports: ['kernel32.dll'] }));
        return program(root);
      },
      { 'kernel32.dll': fakePe() },
    );
    assert.deepEqual(run.answer.programs[0].missing, []);
    assert.equal(run.answer.programs[0].walked, 3);
  });

  it('a program that cannot be read is an empty answer for it, not a crash of the walk; file names are compared without regard to case', async () => {
    const run = await runWalk(
      (root) => {
        put(root, 'tool.exe', fakePe({ imports: ['KERNEL32.DLL'] }));
        return [...program(root), path.join(root, 'app', 'absent.exe')];
      },
      { 'Kernel32.dll': fakePe() },
    );
    assert.deepEqual(run.answer.programs.map((p) => p.missing), [[], []]);
  });

  it('a damaged program (a name that runs to the end of the file) ends the walk in the container instead of looping, and a base that lacks many DLLs is shown capped', async () => {
    const whole = fakePe({ imports: ['kernel32.dll'] });
    const cut = Buffer.from(whole.subarray(0, whole.indexOf('kernel32.dll') + 'kernel32.dll'.length));
    const run = await runWalk(
      (root) => {
        put(root, 'tool.exe', cut);
        return program(root);
      },
      {},
    );
    assert.deepEqual(run.answer.programs[0].missing.map((m) => m.dll), ['kernel32.dll']);
    const many = Array.from({ length: 14 }, (_, i) => ({ dll: `d${i}.dll`, by: ['tool.exe'] }));
    const lines = dllLines({ program: 'tool.exe', missing: many, later: [], virtual: 0, walked: 1 });
    assert.equal(lines.length, 11);
    assert.equal(lines.at(-1), 'start check: diagnosis: tool.exe: 4 more DLL(s) are missing (the first 10 are shown)');
  });

  it('diagnoseImports asks only for the programs the loader stopped (0xC0000135, 0xC0000139, 0xC000007B), once, and logs a line per missing DLL', () => {
    const said = [];
    const asked = [];
    const answer = (name, status) => ({ name, state: 'answered', path: `C:\\aim\\tools\\${name}.exe`, status, out: '' });
    const report = { tools: [answer('ffmpeg', 3221225781), answer('cpfind', 3221225781), answer('restic', 0), answer('enfuse', 1), answer('pto_gen', 0xc000007b), { name: 'x', state: 'missing' }] };
    diagnoseImports({
      report,
      exec: (args) => {
        asked.push(args);
        return JSON.stringify({
          programs: [
            { program: String.raw`C:\aim\tools\ffmpeg.exe`, missing: [{ dll: 'gdi32.dll', by: ['ffmpeg.exe'] }], virtual: 3, walked: 9 },
            { program: String.raw`C:\aim\tools\cpfind.exe`, missing: [], virtual: 5, walked: 31 },
          ],
        });
      },
      log: (l) => said.push(l),
    });
    assert.equal(asked.length, 1);
    const spec = JSON.parse(Buffer.from(/'([A-Za-z0-9+/=]+)','base64'/.exec(asked[0][2])[1], 'base64').toString());
    assert.deepEqual(spec.programs, [String.raw`C:\aim\tools\ffmpeg.exe`, String.raw`C:\aim\tools\cpfind.exe`, String.raw`C:\aim\tools\pto_gen.exe`]);
    assert.equal(said[0], 'start check: diagnosis: ffmpeg.exe: needs gdi32.dll (imported by ffmpeg.exe), which is neither next to it nor in System32');
    assert.match(said[1], /^start check: diagnosis: cpfind\.exe: every DLL its import tables name at load time \(30 DLL\(s\) read after it, 5 api-ms-win-\*\/ext-ms-win-\* name\(s\) the loader resolves itself\) is next to it or in System32; the cause is not a missing file by name/);
  });

  it('diagnoseImports runs nothing when no program ended with a loader status, and a walk that cannot run says so without throwing', () => {
    let calls = 0;
    diagnoseImports({ report: { tools: [{ name: 'a', state: 'answered', path: 'p', status: 1 }] }, exec: () => { calls += 1; return '{}'; }, log: () => undefined });
    assert.equal(calls, 0);
    const said = [];
    diagnoseImports({
      report: { tools: [{ name: 'a', state: 'answered', path: 'p', status: 3221225781 }] },
      exec: () => { throw new Error('no such container\nmore'); },
      log: (l) => said.push(l),
    });
    assert.deepEqual(said, ['start check: diagnosis: the import walk could not run (no such container)']);
  });
});

describe('judging an answer with the lane\'s own rules', () => {
  const win = probeSpec({ platform: 'win', manifest: realManifest, pins });
  const answer = (name, out, status = 0, extra = {}) => ({ name, state: 'answered', path: `C:\\aim\\tools\\${name}.exe`, status, signal: null, out, ...extra });
  /** What each Windows program prints on the lane's own invocation, as the lane's expectations have it (pins from the Dockerfile). */
  const outputs = {
    ffmpeg: 'ffmpeg version 9.0.2-essentials_build',
    ffprobe: 'ffprobe version 9.0.2-essentials_build',
    rclone: `rclone v${pins.rclone}\n- os/version: windows`,
    restic: `restic ${pins.restic} compiled with go1`,
    dnglab: `dnglab ${pins.dnglab}`,
    align_image_stack: 'align_image_stack.exe: align overlapping images',
    enfuse: 'enfuse 4.2',
    enblend: 'enblend 4.2',
    pto_gen: 'pto_gen.exe: generate project file from images',
    cpfind: 'cpfind 2025.0.1',
    cpclean: 'cpclean.exe: remove wrong control points',
    autooptimiser: 'autooptimiser.exe: optimize image positions',
    pano_modify: 'pano_modify.exe: change output parameters',
    hugin_executor: 'usage',
  };
  const good = () => ({ tools: win.probes.map((p) => answer(p.name, outputs[p.name], p.name === 'hugin_executor' ? 255 : 0)), modules: [{ name: 'sharp', status: 'ok' }, { name: '@node-rs/argon2', status: 'ok' }, { name: 'libheif-js', status: 'ok' }, { name: '@immich/cli', status: 'ok' }], login: { setup: 201, login: 200, session: true } });

  it('has no problem when every program answers as the lane expects on Windows (the .exe banners, hugin_executor exiting 255)', () => {
    assert.deepEqual(probeProblems(good(), win), { problems: [], warnings: [] });
  });

  it('judges by the lane: another word, a pin that differs, a Windows start failure and a timeout each name the tool, in the lane\'s wording', () => {
    const report = good();
    report.tools = report.tools.map((t) => {
      if (t.name === 'ffmpeg') return { ...t, out: 'hello' };
      if (t.name === 'rclone') return { ...t, out: 'rclone v0.0.1' };
      if (t.name === 'restic') return { ...t, out: '', status: 3221225781 };
      if (t.name === 'dnglab') return { ...t, out: '', status: null, errorCode: 'ETIMEDOUT', errorMessage: 'spawnSync ETIMEDOUT' };
      return t;
    });
    const text = probeProblems(report, win).problems.join('\n');
    assert.match(text, /ffmpeg: C:\\aim\\tools\\ffmpeg\.exe answered something else than expected: hello/);
    assert.match(text, /rclone: .* answered something else than expected: rclone v0\.0\.1/);
    assert.match(text, /restic: .* exited 3221225781/);
    assert.match(text, /dnglab: .* did not answer in time and was ended \(30 s\)/);
  });

  it('a program the worker does not list is not asked (no problem), unless a whole group is unlisted; a listed-but-missing program is a problem', () => {
    const report = good();
    report.tools = report.tools.map((t) => (t.name === 'enblend' ? { name: 'enblend', state: 'unlisted' } : t));
    assert.deepEqual(probeProblems(report, win).problems, []);
    report.tools = report.tools.map((t) => (['ffmpeg', 'ffprobe'].includes(t.name) ? { name: t.name, state: 'unlisted' } : t));
    assert.deepEqual(probeProblems(report, win).problems, ['ffmpeg: the worker lists none of ffmpeg, ffprobe (the image is meant to ship it)']);
    const missing = good();
    missing.tools[missing.tools.findIndex((x) => x.name === 'ffmpeg')] = { name: 'ffmpeg', state: 'missing' };
    assert.deepEqual(probeProblems(missing, win).problems, ['ffmpeg: the worker did not find it (it is meant to ship in the image)']);
  });

  it('sharp and the password hash that do not load are both problems (the hash is hard: nobody could sign in), each naming the module and the path it was loaded from', () => {
    const report = good();
    report.modules = [{ name: 'sharp', status: 'fails', error: 'The specified module could not be found' }, { name: '@node-rs/argon2', status: 'fails', error: 'Cannot find native binding <- The specified module could not be found' }, { name: 'libheif-js', status: 'ok' }, { name: '@immich/cli', status: 'ok' }];
    const { problems, warnings } = probeProblems(report, win);
    assert.deepEqual(problems, [
      'sharp: does not load in the container (The specified module could not be found), loaded from C:\\aim\\worker\\dist\\main.mjs',
      '@node-rs/argon2: does not load in the container (Cannot find native binding <- The specified module could not be found), loaded from C:\\aim\\web\\apps\\web\\.next\\server\\chunks\\probe.js',
    ]);
    assert.deepEqual(warnings, []);
  });

  it('a module marked hard: false is only a warning (the mechanism stays, nothing uses it now)', () => {
    const soft = { ...win, modules: [{ name: 'extra', from: 'x', hard: false }] };
    const { problems, warnings } = probeProblems({ ...good(), modules: [{ name: 'extra', status: 'fails', error: 'nope' }] }, soft);
    assert.deepEqual(problems, []);
    assert.deepEqual(warnings, ['extra: does not load in the container (nope), loaded from x']);
  });

  it('a sign-in that did not happen, or that gave no session, is a problem; one that did is silent', () => {
    const missing = good();
    delete missing.login;
    assert.deepEqual(probeProblems(missing, win).problems, ['sign-in: the probe did not report it']);
    const noSession = { ...good(), login: { setup: 201, login: 200, session: false } };
    assert.match(probeProblems(noSession, win).problems[0], /^sign-in: the login answered but gave no session cookie or no CSRF token$/);
    assert.deepEqual(probeProblems(good(), win).problems, []);
  });

  it('a generic probe (blockdev, no lane entry) only has to start, exit 0 or 255 and print something', () => {
    const arm = probeSpec({ platform: 'arm64', manifest: undefined, pins });
    const only = { probes: arm.probes.filter((p) => p.name === 'blockdev'), groups: [], modules: [] };
    const run = (out, status = 0) => probeProblems({ tools: [answer('blockdev', out, status)], modules: [], login: { session: true } }, only).problems;
    assert.deepEqual(run('blockdev from util-linux 2.38'), []);
    assert.match(run('')[0], /blockdev: .* answered something else than expected/);
    assert.match(run('x', 1)[0], /blockdev: .* exited 1/);
  });
});

describe('proveImage', () => {
  const spec = probeSpec({ platform: 'arm64', manifest: undefined, pins });
  const outputs = {
    ffmpeg: 'ffmpeg version 7', ffprobe: 'ffprobe version 7', rclone: `rclone v${pins.rclone}`, restic: `restic ${pins.restic} compiled`, dnglab: `dnglab ${pins.dnglab}`,
    'heif-convert': 'libde265', 'heif-enc': 'x265', align_image_stack: 'align_image_stack: align overlapping images', enfuse: 'enfuse 4', enblend: 'enblend 4',
    pto_gen: 'pto_gen: generate project file from images', cpfind: 'cpfind 2', cpclean: 'cpclean: remove wrong control points', autooptimiser: 'autooptimiser: optimize image positions',
    pano_modify: 'pano_modify: change output parameters', hugin_executor: 'x', blockdev: 'blockdev from util-linux',
  };
  const report = (moduleStatus = 'ok') => ({
    login: { setup: 201, login: 200, session: true },
    tools: spec.probes.map((p) => ({ name: p.name, state: 'answered', path: `/usr/bin/${p.name}`, status: p.name === 'hugin_executor' ? 255 : 0, signal: null, out: outputs[p.name] })),
    modules: spec.modules.map((m) => ({ name: m.name, status: moduleStatus, error: 'x' })),
  });
  const clock = () => {
    let t = 0;
    return { now: () => t, sleep: async (ms) => void (t += ms) };
  };
  const printedBy = (obj) => Object.assign(new Error('Command failed: docker exec'), { stdout: `${JSON.stringify(obj)}\n` });

  it('retries while the worker has no tools list, then judges and logs what was asked, the sign-in and the notifications', async () => {
    let calls = 0;
    const said = [];
    const problems = await proveImage({
      spec,
      exec: () => {
        calls += 1;
        if (calls < 3) throw printedBy({ pending: true });
        return JSON.stringify({ ...report(), notifications: '200 {"items":[],"total":0}' });
      },
      ...clock(),
      log: (l) => said.push(l),
    });
    assert.deepEqual(problems, []);
    assert.equal(calls, 3);
    assert.ok(said.some((l) => /probe: \d+ program\(s\) asked, 4 module\(s\) loaded, 0 problem\(s\), 0 warning\(s\)$/.test(l)));
    assert.ok(said.includes('start check: probe: signed in as a throwaway first user (setup HTTP 201, login HTTP 200): the password hash works in the web'));
    assert.ok(said.includes('start check: notifications: 200 {"items":[],"total":0}'));
    assert.ok(!said.some((l) => /WARNING/.test(l)));
  });

  it('warns, without failing, when the notifications mention the Windows helper', async () => {
    const said = [];
    const problems = await proveImage({ spec, exec: () => JSON.stringify({ ...report(), notifications: '200 {"items":[{"message":"The Windows helper could not be started (nested job)"}]}' }), ...clock(), log: (l) => said.push(l) });
    assert.deepEqual(problems, []);
    assert.ok(said.some((l) => /WARNING the worker reports a problem with the Windows helper/.test(l)));
  });

  it('a 4xx at a step ends it at once with that step in the words (one call, no 90 s of retries): setup, login and state each', async () => {
    for (const [step, status, words] of [
      ['setup', 409, /^first-run setup \(POST \/api\/auth\/setup\) answered HTTP 409 inside the container$/],
      ['login', 401, /^sign-in \(POST \/api\/auth\/login\) answered HTTP 401 inside the container$/],
      ['state', 401, /^GET \/api\/state \(with the session the sign-in gave\) answered HTTP 401 inside the container, not 200$/],
    ]) {
      let calls = 0;
      const c = clock();
      const problems = await proveImage({ spec, exec: () => { calls += 1; throw printedBy({ httpStatus: status, step }); }, ...c, log: () => undefined });
      assert.equal(calls, 1, step);
      assert.equal(c.now(), 0, step);
      assert.match(problems[0], words);
    }
    assert.equal(httpProblem(404), 'GET /api/state (with the session the sign-in gave) answered HTTP 404 inside the container, not 200');
  });

  it('a 5xx is retried (the worker a moment before its API answers); if it stays, the last status AND the step are in the message (a broken password hash gives 500 at setup)', async () => {
    const c = clock();
    const problems = await proveImage({ spec, exec: () => { throw printedBy({ httpStatus: 500, step: 'setup' }); }, ...c, timeoutMs: 9000, log: () => undefined });
    assert.ok(c.now() >= 9000);
    assert.match(problems[0], /never got a tools list within 9 s \(last: HTTP 500 at setup\)/);
    const old = await proveImage({ spec, exec: () => { throw printedBy({ httpStatus: 503 }); }, ...clock(), timeoutMs: 3000, log: () => undefined });
    assert.match(old[0], /\(last: HTTP 503 at state\)/);
  });

  it('gives up after the bound when docker exec itself keeps failing, with its message', async () => {
    const c = clock();
    const problems = await proveImage({ spec, exec: () => { throw new Error('no such container'); }, ...c, timeoutMs: 9000, log: () => undefined });
    assert.match(problems[0], /last: no such container\)/);
  });

  it('a program the loader stopped is told in words, the import walk runs once after the judgement and its lines are logged, and the problems stay the same', async () => {
    const stopped = report();
    const at = stopped.tools.findIndex((x) => x.name === 'ffmpeg');
    stopped.tools[at] = { ...stopped.tools[at], out: '', status: 3221225781 };
    const execs = [];
    const said = [];
    const problems = await proveImage({
      spec,
      exec: (args) => {
        execs.push(args);
        return execs.length === 1 ? JSON.stringify(stopped) : JSON.stringify({ programs: [{ program: '/usr/bin/ffmpeg', missing: [{ dll: 'gdi32.dll', by: ['ffmpeg'] }], virtual: 0, walked: 1 }] });
      },
      ...clock(),
      log: (l) => said.push(l),
    });
    assert.equal(execs.length, 2);
    assert.match(problems.join('\n'), /ffmpeg: \/usr\/bin\/ffmpeg exited 3221225781 \(0xC0000135 STATUS_DLL_NOT_FOUND: a DLL the program \(or a DLL it loads\) needs was not found\)/);
    assert.ok(said.includes('start check: diagnosis: ffmpeg: needs gdi32.dll (imported by ffmpeg), which is neither next to it nor in System32'));
  });

  it('returns the problems of a bad answer at once (the answer is the answer), the password hash failing among them', async () => {
    let calls = 0;
    const bad = report();
    const at = bad.tools.findIndex((x) => x.name === 'ffmpeg');
    bad.tools[at] = { ...bad.tools[at], out: 'hello' };
    bad.modules[1] = { name: '@node-rs/argon2', status: 'fails', error: 'Cannot find native binding <- x' };
    const problems = await proveImage({ spec, exec: () => { calls += 1; return JSON.stringify(bad); }, ...clock(), log: () => undefined });
    assert.equal(calls, 1);
    assert.match(problems.join('\n'), /ffmpeg: \/usr\/bin\/ffmpeg answered something else than expected: hello/);
    assert.match(problems.join('\n'), /@node-rs\/argon2: does not load in the container \(Cannot find native binding <- x\), loaded from \/app\/web\/apps\/web\/\.next\/server\/chunks\/probe\.js/);
  });

  /** An error shaped like `execFileSync`'s on a non-zero exit: the message starts with the whole command line (the script is several KB), `status` and `stdout` are properties. */
  const execFailure = (props = {}) => Object.assign(new Error(`Command failed: docker exec ${ID_LIKE} ${probeCommand(spec).join(' ')}`), { status: 1, stdout: '', ...props });
  const ID_LIKE = 'f'.repeat(64);

  it('a failed round that printed nothing says so in a short line, never the docker exec command with the script in it (an execFileSync-shaped error)', async () => {
    const problems = await proveImage({ spec, exec: () => { throw execFailure(); }, ...clock(), timeoutMs: 3000, log: () => undefined });
    assert.match(problems[0], /\(last: docker exec exited 1 and printed nothing\)$/);
    assert.ok(problems[0].length < 200, 'a short message');
    assert.ok(!problems[0].includes('node -e') && !problems[0].includes('base64'));
  });

  it('{pending:true} is told as "the worker lists no tools yet"; what the script\'s own catch printed is the reason of a crash, cut to one short line', async () => {
    const pending = await proveImage({ spec, exec: () => { throw execFailure({ stdout: '{"pending":true}\n' }); }, ...clock(), timeoutMs: 3000, log: () => undefined });
    assert.match(pending[0], /\(last: the worker lists no tools yet\)$/);
    const crashed = await proveImage({ spec, exec: () => { throw execFailure({ stdout: `TypeError: fetch failed ${'x'.repeat(500)}\nmore` }); }, ...clock(), timeoutMs: 3000, log: () => undefined });
    assert.match(crashed[0], /\(last: TypeError: fetch failed x+\)$/);
    assert.ok(crashed[0].length < 330);
  });

  it('a docker-level error (not a failed command) keeps its first line, clipped', async () => {
    const problems = await proveImage({ spec, exec: () => { throw new Error(`Error response from daemon: ${'y'.repeat(400)}\nsecond line`); }, ...clock(), timeoutMs: 3000, log: () => undefined });
    assert.match(problems[0], /\(last: Error response from daemon: y+\)$/);
    assert.ok(problems[0].length < 330);
  });
});


describe('the image\'s worker against the lockfile (M11)', () => {
  const lockText = "lockfileVersion: '9.0'\npackages:\n  'sharp@0.34.1': {}\n  '@immich/cli@3.3.5': {}\n  'libheif-js@1.23.5': {}\n";

  /** The isolated layout of `pnpm deploy --legacy`: links at the top, the packages in node_modules/.pnpm/<id>/node_modules. */
  function isolatedWorker() {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'aim-worker-'));
    const put = (folder, name, version) => {
      mkdirSync(folder, { recursive: true });
      writeFileSync(path.join(folder, 'package.json'), JSON.stringify({ name, version }));
    };
    const store = path.join(dir, 'node_modules', '.pnpm');
    put(path.join(store, 'sharp@0.34.1', 'node_modules', 'sharp'), 'sharp', '0.34.1');
    put(path.join(store, '@immich+cli@3.3.5', 'node_modules', '@immich', 'cli'), '@immich/cli', '3.3.5');
    put(path.join(dir, 'node_modules', '@aim', 'core'), '@aim/core', '0.0.0');
    return { dir, put, store };
  }

  it('lists what a pnpm store holds: the top-level packages and the store\'s, scoped names included', () => {
    const { dir } = isolatedWorker();
    try {
      const [file, flag, script] = installedCommand(dir);
      assert.deepEqual([file, flag], ['node', '-e']);
      assert.ok(!script.includes('"') && !script.includes('\\'), 'one line, single quotes, no backslash');
      const printed = [];
      vm.runInNewContext(script, { Buffer, require: createRequire(import.meta.url), console: { log: (l) => printed.push(l) } });
      assert.deepEqual(JSON.parse(printed[0]), ['@aim/core@0.0.0', '@immich/cli@3.3.5', 'sharp@0.34.1']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says in one line that every version is locked (the workspace package is exempt), or WARNS, naming the versions the lockfile does not list', () => {
    const run = (installed) => {
      const said = [];
      checkImageLock({ exec: () => JSON.stringify(installed), dir: '/app/worker', lockText, log: (l) => said.push(l) });
      return said;
    };
    assert.match(run(['@aim/core@0.0.0', 'sharp@0.34.1', '@immich/cli@3.3.5'])[0], /holds 3 package version\(s\), every one the root pnpm-lock\.yaml lists/);
    const drift = run(['sharp@0.34.2', 'zzz@1.0.0', 'libheif-js@1.23.5']);
    assert.equal(drift.length, 1);
    assert.match(drift[0], /^start check: WARNING the worker in the image \(\/app\/worker\) holds 2 package version\(s\) the root pnpm-lock\.yaml does not list, for example sharp@0\.34\.2, zzz@1\.0\.0: /);
  });

  it('a check that cannot run says so in the log and never throws or fails the start check', () => {
    const said = [];
    checkImageLock({ exec: () => { throw new Error('docker exec exited 1\nmore'); }, dir: '/app/worker', lockText, log: (l) => said.push(l) });
    assert.deepEqual(said, ['start check: the lockfile check of the image\'s worker could not run (docker exec exited 1)']);
    const bad = [];
    checkImageLock({ exec: () => 'not json', dir: '/app/worker', lockText, log: (l) => bad.push(l) });
    assert.match(bad[0], /could not run/);
  });
});

describe('the probe runs on an agent that has not installed the repo\'s packages (the arm64 stage makes no `pnpm install`)', () => {
  /** Every module the file imports statically, followed through the relative ones: the bare (package) specifiers found, by file. */
  function barePackages(file, seen = new Set()) {
    if (seen.has(file)) return [];
    seen.add(file);
    const found = [];
    for (const [, from] of readFileSync(file, 'utf8').matchAll(/^(?:import|export)\s[^;]*?from\s+'([^']+)';/gms)) {
      if (from.startsWith('.')) found.push(...barePackages(path.join(path.dirname(file), from), seen));
      else if (!from.startsWith('node:')) found.push(`${path.basename(file)} imports ${from}`);
    }
    return found;
  }

  it('imports nothing but node: modules and the repo\'s own scripts, all the way down (M11 once imported build-app.mjs, which needs `yaml`)', () => {
    assert.deepEqual(barePackages(path.join(ROOT, 'scripts', 'ci-images-probe.mjs')), []);
  });
});
