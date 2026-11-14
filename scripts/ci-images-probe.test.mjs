// Tests for scripts/ci-images-probe.mjs, the part of a platform image's start check that proves the image's programs and native modules start inside the
// container. The probe script itself is RUN here in a vm against a stand-in app that behaves like the web server's session and Host rules (so a probe
// that forgets the login-off setting gets the 401 the real one would), with the real node binary as the "tool"; the judgement is the real-tool lane's own
// `checkTools`/`probesFor`, so what is tested is what the lane accepts. Only the `docker exec` around the script is not. `corepack pnpm test:scripts` runs it.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { URL } from 'node:url';
import vm from 'node:vm';
import { describe, it } from 'node:test';

import { pinsOf } from './assert-lane-tools.mjs';
import { EXIT_HTTP, httpProblem, probeCommand, probeProblems, probeSpec, proveImage } from './ci-images-probe.mjs';
import { probesFor } from './lane-tools.mjs';
import { loadManifest } from './tools-manifest.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const NODE = process.execPath;
const pins = pinsOf(readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8'), readFileSync(path.join(ROOT, 'scripts', 'ascmhl-requirements.txt'), 'utf8'));
const realManifest = loadManifest();
const fakeManifest = { platforms: { 'win32-x64': { tools: { ffmpeg: { ships: true, provides: ['ffmpeg', 'ffprobe'] }, hugin: { ships: true, provides: ['pano_modify', 'enblend'] }, ascmhl: { ships: false, provides: ['ascmhl'] } } } } };

/**
 * The web server's answer to `GET /api/state` as far as the probe can meet it: 401 unless the login is off (`AIM_AUTH=off`), 403 when the login is off and
 * AIM_PUBLIC_URL is set to another host than the request's, else the tools. (apps/web/src/server/auth.ts requireSession, env.ts, host-guard.ts.)
 */
function fakeApp({ authOff, publicUrl, tools }) {
  return async (url) => {
    const host = new URL(url).host;
    if (!authOff) return { ok: false, status: 401, json: async () => ({ error: 'Unauthorized' }) };
    if (publicUrl !== undefined && new URL(publicUrl).host !== host) return { ok: false, status: 403, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ health: { tools } }) };
  };
}

/** A spec of the probe's own shape for the vm tests: `node` is the tool. */
const nodeSpec = (modules = []) => ({ probes: [{ name: 'node', cmd: 'node', args: ['--version'], expect: (out) => /^v\d/.test(out) }], groups: [], modules });

/** Runs the probe's script against `fetch`; returns what it printed and the exit code it asked for. */
async function runProbe(spec, fetch) {
  const [, , script] = probeCommand(spec);
  const printed = [];
  let exit;
  const context = {
    fetch,
    Buffer,
    require: createRequire(import.meta.url),
    console: { log: (line) => printed.push(line) },
    process: {
      exit: (code) => {
        exit = exit ?? code;
        throw new Error(`exit ${code}`);
      },
    },
  };
  try {
    await vm.runInNewContext(script, context);
  } catch (error) {
    // the stand-in process.exit throws to stop the script, as the real one ends it
    if (!String(error.message).startsWith('exit ')) throw error;
  }
  const first = printed[0];
  return { printed, exit, report: first?.startsWith('{') ? JSON.parse(first) : undefined };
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

  it('modules: sharp from the worker bundle\'s own folder (a hard check), the password hash from the web server (report-only), per platform', () => {
    assert.deepEqual(probeSpec({ platform: 'arm64', manifest: undefined, pins }).modules, [
      { name: 'sharp', from: '/app/worker/dist/main.mjs', hard: true },
      { name: '@node-rs/argon2', from: '/app/web/apps/web/server.js', hard: false },
    ]);
    assert.deepEqual(probeSpec({ platform: 'win', manifest: fakeManifest, pins }).modules, [
      { name: 'sharp', from: String.raw`C:\aim\worker\dist\main.mjs`, hard: true },
      { name: '@node-rs/argon2', from: String.raw`C:\aim\web\apps\web\server.js`, hard: false },
    ]);
  });

  it('the command is `node -e <one script>` with no double quote and no backslash, valid JavaScript, and carries data only (names, flags, module paths)', () => {
    for (const platform of ['arm64', 'win']) {
      const command = probeCommand(probeSpec({ platform, manifest: realManifest, pins }));
      assert.deepEqual(command.slice(0, 2), ['node', '-e']);
      assert.ok(!command[2].includes('"') && !command[2].includes('\\'), 'safe for a Windows command line and a POSIX shell');
      assert.ok(command[2].length < 7000, 'under the Windows command-line limit with room to spare');
      assert.doesNotThrow(() => new vm.Script(command[2]));
      assert.match(command[2], /127\.0\.0\.1:8000\/api\/state/);
      const encoded = /Buffer\.from\('([^']+)','base64'\)/.exec(command[2])[1];
      const data = JSON.parse(Buffer.from(encoded, 'base64').toString());
      assert.deepEqual(Object.keys(data).sort(), ['modules', 'tools']);
      assert.ok(data.tools.every((t) => Object.keys(t).sort().join() === 'args,name'), 'no expectation travels into the container');
      assert.ok(data.modules.every((m) => Object.keys(m).sort().join() === 'from,name'));
    }
  });
});

describe('the probe script, run against a stand-in app that applies the web server\'s rules', () => {
  const modules = [
    { name: 'sharp', from: path.join(ROOT, 'apps', 'worker', 'package.json') },
    { name: '@node-rs/argon2', from: path.join(ROOT, 'apps', 'web', 'package.json') },
  ];
  const listed = [{ name: 'node', found: true, path: NODE }];

  it('with the login off it starts a found tool by the path the worker gave, returns what it printed, and loads sharp and the password hash for real', async () => {
    const { report, exit } = await runProbe(nodeSpec(modules), fakeApp({ authOff: true, tools: listed }));
    assert.equal(exit, undefined);
    assert.deepEqual(report.tools.map((t) => [t.name, t.state, t.status]), [['node', 'answered', 0]]);
    assert.match(report.tools[0].out, /^v\d+/);
    assert.deepEqual(report.modules, [{ name: 'sharp', status: 'ok' }, { name: '@node-rs/argon2', status: 'ok' }]);
  });

  it('with the login ON the app answers 401: the script says so and exits with the HTTP code, not "pending" (the mistake of a check container started without AIM_AUTH=off)', async () => {
    const { report, exit } = await runProbe(nodeSpec(), fakeApp({ authOff: false, tools: listed }));
    assert.deepEqual(report, { httpStatus: 401 });
    assert.equal(exit, EXIT_HTTP);
  });

  it('with the login off and AIM_PUBLIC_URL naming another host the app answers 403 (the Host rule); naming the probe\'s own host it answers 200', async () => {
    const other = await runProbe(nodeSpec(), fakeApp({ authOff: true, publicUrl: 'http://aim.example:8000', tools: listed }));
    assert.deepEqual(other.report, { httpStatus: 403 });
    const own = await runProbe(nodeSpec(), fakeApp({ authOff: true, publicUrl: 'http://127.0.0.1:8000', tools: listed }));
    assert.equal(own.report.tools[0].state, 'answered');
  });

  it('reports a tool the worker lists as missing, one it does not list, and one that cannot start, each in its own state', async () => {
    const spec = { probes: ['a', 'b', 'ghost'].map((name) => ({ name, cmd: name, args: [], expect: undefined })), groups: [], modules: [] };
    const tools = [{ name: 'a', found: false }, { name: 'ghost', found: true, path: path.join(ROOT, 'no', 'such', 'program.exe') }];
    const { report } = await runProbe(spec, fakeApp({ authOff: true, tools }));
    assert.deepEqual(report.tools.map((t) => [t.name, t.state]), [['a', 'missing'], ['b', 'unlisted'], ['ghost', 'answered']]);
    assert.ok(report.tools[2].errorCode, 'the spawn failure travels as data');
  });

  it('reports a module that does not load, by name', async () => {
    const { report } = await runProbe(nodeSpec([{ name: 'sharp', from: path.join(ROOT, 'no-such-folder', 'package.json') }]), fakeApp({ authOff: true, tools: listed }));
    assert.equal(report.modules[0].status, 'fails');
  });

  it('exits 1 with "pending" while the worker has no tools list yet', async () => {
    const { report, exit } = await runProbe(nodeSpec(), fakeApp({ authOff: true, tools: [] }));
    assert.equal(exit, 1);
    assert.deepEqual(report, { pending: true });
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
  const good = () => ({ tools: win.probes.map((p) => answer(p.name, outputs[p.name], p.name === 'hugin_executor' ? 255 : 0)), modules: [{ name: 'sharp', status: 'ok' }, { name: '@node-rs/argon2', status: 'ok' }] });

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

  it('sharp that does not load is a problem; the password hash that does not load is only a warning naming the module and the path it was loaded from', () => {
    const report = good();
    report.modules = [{ name: 'sharp', status: 'fails', error: 'The specified module could not be found' }, { name: '@node-rs/argon2', status: 'fails', error: 'Cannot find module' }];
    const { problems, warnings } = probeProblems(report, win);
    assert.deepEqual(problems, ['sharp: does not load in the container (The specified module could not be found), loaded from C:\\aim\\worker\\dist\\main.mjs']);
    assert.deepEqual(warnings, ['@node-rs/argon2: does not load in the container (Cannot find module), loaded from C:\\aim\\web\\apps\\web\\server.js']);
  });

  it('a generic probe (blockdev, no lane entry) only has to start, exit 0 or 255 and print something', () => {
    const arm = probeSpec({ platform: 'arm64', manifest: undefined, pins });
    const only = { probes: arm.probes.filter((p) => p.name === 'blockdev'), groups: [], modules: [] };
    const run = (out, status = 0) => probeProblems({ tools: [answer('blockdev', out, status)], modules: [] }, only).problems;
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
    tools: spec.probes.map((p) => ({ name: p.name, state: 'answered', path: `/usr/bin/${p.name}`, status: p.name === 'hugin_executor' ? 255 : 0, signal: null, out: outputs[p.name] })),
    modules: spec.modules.map((m) => ({ name: m.name, status: moduleStatus, error: 'x' })),
  });
  const clock = () => {
    let t = 0;
    return { now: () => t, sleep: async (ms) => void (t += ms) };
  };
  const printedBy = (obj) => Object.assign(new Error('Command failed: docker exec'), { stdout: `${JSON.stringify(obj)}\n` });

  it('retries while the worker has no tools list, then judges and logs what was asked', async () => {
    let calls = 0;
    const said = [];
    const problems = await proveImage({
      spec,
      exec: () => {
        calls += 1;
        if (calls < 3) throw printedBy({ pending: true });
        return JSON.stringify(report());
      },
      ...clock(),
      log: (l) => said.push(l),
    });
    assert.deepEqual(problems, []);
    assert.equal(calls, 3);
    assert.ok(said.some((l) => /probe: \d+ program\(s\) asked, 2 module\(s\) loaded, 0 problem\(s\), 0 warning\(s\)$/.test(l)));
  });

  it('a 401 ends it at once with the login-off message (one call, no 90 s of retries, not "never answered")', async () => {
    let calls = 0;
    const c = clock();
    const problems = await proveImage({ spec, exec: () => { calls += 1; throw printedBy({ httpStatus: 401 }); }, ...c, log: () => undefined });
    assert.equal(calls, 1);
    assert.equal(c.now(), 0);
    assert.deepEqual(problems, ['the app asked for a login (HTTP 401): the check container must run with the login off (AIM_AUTH=off)']);
  });

  it('a 403 and any other non-200 that is not a 5xx end it at once, printing the status', async () => {
    for (const status of [403, 404, 302]) {
      let calls = 0;
      const problems = await proveImage({ spec, exec: () => { calls += 1; throw printedBy({ httpStatus: status }); }, ...clock(), log: () => undefined });
      assert.equal(calls, 1, String(status));
      assert.equal(problems.length, 1);
      assert.match(problems[0], status === 403 ? /HTTP 403.*login off/ : new RegExp(`answered HTTP ${status}`));
    }
    assert.equal(httpProblem(404), 'GET /api/state answered HTTP 404 inside the container, not 200');
  });

  it('a 5xx is retried (the worker a moment before its API answers) and, if it stays, the last status is in the message', async () => {
    const c = clock();
    const problems = await proveImage({ spec, exec: () => { throw printedBy({ httpStatus: 503 }); }, ...c, timeoutMs: 9000, log: () => undefined });
    assert.ok(c.now() >= 9000);
    assert.match(problems[0], /never got a tools list within 9 s \(last: HTTP 503\)/);
  });

  it('gives up after the bound when docker exec itself keeps failing, with its message', async () => {
    const c = clock();
    const problems = await proveImage({ spec, exec: () => { throw new Error('no such container'); }, ...c, timeoutMs: 9000, log: () => undefined });
    assert.match(problems[0], /last: no such container\)/);
  });

  it('returns the problems of a bad answer at once (the answer is the answer), and logs a report-only module as a WARNING without failing', async () => {
    let calls = 0;
    const bad = report();
    const at = bad.tools.findIndex((x) => x.name === 'ffmpeg');
    bad.tools[at] = { ...bad.tools[at], out: 'hello' };
    const said = [];
    const problems = await proveImage({ spec, exec: () => { calls += 1; return JSON.stringify(bad); }, ...clock(), log: (l) => said.push(l) });
    assert.equal(calls, 1);
    assert.match(problems.join('\n'), /ffmpeg: \/usr\/bin\/ffmpeg answered something else than expected: hello/);

    const warned = report();
    warned.modules[1].status = 'fails';
    const quiet = await proveImage({ spec, exec: () => JSON.stringify(warned), ...clock(), log: (l) => said.push(l) });
    assert.deepEqual(quiet, []);
    assert.ok(said.some((l) => /WARNING @node-rs\/argon2: does not load in the container \(x\), loaded from \/app\/web\/apps\/web\/server\.js \(report-only on this first run\)/.test(l)));
  });
});
