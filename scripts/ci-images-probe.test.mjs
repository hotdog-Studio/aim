// Tests for scripts/ci-images-probe.mjs, the part of a platform image's start check that proves the image's programs and native modules start inside the
// container. The probe script itself is RUN here in a vm with a stand-in `fetch` (the worker's /api/state) and the real node binary as the "tool", so
// what the container will run is what is tested; only the `docker exec` around it is not. `corepack pnpm test:scripts` runs it.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import vm from 'node:vm';
import { describe, it } from 'node:test';

import { probeCommand, probeProblems, probeSpec, proveImage } from './ci-images-probe.mjs';
import { loadManifest } from './tools-manifest.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const NODE = process.execPath;

const fakeManifest = { platforms: { 'win32-x64': { tools: { ffmpeg: { ships: true, provides: ['ffmpeg', 'ffprobe'] }, hugin: { ships: true, provides: ['pano_modify', 'enblend'] }, ascmhl: { ships: false, provides: ['ascmhl'] } } } } };

/** The probe's script with its spec replaced by `spec`, run against a fake worker: `tools` is what /api/state lists. Returns what it printed and how it ended. */
async function runProbe(spec, tools) {
  const [, , script] = probeCommand({ groups: [{ group: 'g', tools: spec.tools }], modules: spec.modules });
  const printed = [];
  let exit;
  const context = {
    fetch: async () => ({ json: async () => ({ health: { tools } }) }),
    Buffer,
    require: createRequire(import.meta.url),
    console: { log: (line) => printed.push(line) },
    process: {
      exit: (code) => {
        exit = code;
        throw new Error(`exit ${code}`);
      },
    },
  };
  try {
    await vm.runInNewContext(script, context);
  } catch (error) {
    // the stand-in process.exit throws to stop the script, as the real one ends it: that is the end, not a failure of the test
    if (!String(error.message).startsWith('exit ')) throw error;
  }
  return { printed, exit, report: printed.length > 0 && printed[0].startsWith('{') ? JSON.parse(printed[0]) : undefined };
}

describe('what is probed', () => {
  it('arm64: the Linux image\'s groups, and sharp from the worker, the password hash from where the web server runs, under /app', () => {
    const spec = probeSpec({ platform: 'arm64', manifest: undefined });
    assert.deepEqual(spec.groups.map((g) => g.group), ['ffmpeg', 'rclone', 'restic', 'dnglab', 'heif', 'hugin', 'util-linux']);
    assert.deepEqual(spec.modules, [
      { name: 'sharp', from: '/app/worker/package.json' },
      { name: '@node-rs/argon2', from: '/app/web/apps/web/server.js' },
    ]);
    const ffmpeg = spec.groups[0].tools[0];
    assert.deepEqual([ffmpeg.name, ffmpeg.args, ffmpeg.expect], ['ffmpeg', ['-version'], 'ffmpeg version']);
  });

  it('win: one group per tool the manifest ships (not ascmhl), each over the programs it provides, and the modules under C:\\aim', () => {
    const spec = probeSpec({ platform: 'win', manifest: fakeManifest });
    assert.deepEqual(spec.groups.map((g) => [g.group, g.tools.map((t) => t.name)]), [['ffmpeg', ['ffmpeg', 'ffprobe']], ['hugin', ['pano_modify', 'enblend']]]);
    assert.deepEqual(spec.modules.map((m) => m.from), [String.raw`C:\aim\worker\package.json`, String.raw`C:\aim\web\apps\web\server.js`]);
  });

  it('win from the real manifest: every shipped tool is a group, and every program of every group has a probe entry that is not the blind default', () => {
    const manifest = loadManifest();
    const shipped = Object.entries(manifest.platforms['win32-x64'].tools).filter(([, t]) => t.ships === true).map(([name]) => name);
    const spec = probeSpec({ platform: 'win', manifest });
    assert.deepEqual(spec.groups.map((g) => g.group), shipped);
    for (const { tools } of spec.groups) for (const t of tools) assert.ok(t.args.length > 0, t.name);
  });

  it('the command is `node -e <one script>` with no double quote and no backslash, and the script is valid JavaScript', () => {
    for (const platform of ['arm64', 'win']) {
      const command = probeCommand(probeSpec({ platform, manifest: fakeManifest }));
      assert.deepEqual(command.slice(0, 2), ['node', '-e']);
      assert.ok(!command[2].includes('"') && !command[2].includes('\\'), 'safe for a Windows command line and a POSIX shell');
      assert.ok(command[2].length < 7000, 'under the Windows command-line limit with room to spare');
      assert.doesNotThrow(() => new vm.Script(command[2]));
      assert.match(command[2], /127\.0\.0\.1:8000\/api\/state/);
    }
  });
});

describe('the probe script, run against a stand-in worker', () => {
  const node = { name: 'node', args: ['--version'], expect: 'v' };
  const modules = [
    { name: 'sharp', from: path.join(ROOT, 'apps', 'worker', 'package.json') },
    { name: '@node-rs/argon2', from: path.join(ROOT, 'apps', 'web', 'package.json') },
  ];

  it('starts a found tool by the path the worker gave, checks its words, and loads sharp and the password hash for real', async () => {
    const { report } = await runProbe({ tools: [node], modules }, [{ name: 'node', found: true, path: NODE }]);
    assert.equal(report.tools[0].status, 'ok');
    assert.match(report.tools[0].first, /^v\d+/);
    assert.deepEqual(report.modules, [{ name: 'sharp', status: 'ok' }, { name: '@node-rs/argon2', status: 'ok' }]);
  });

  it('reports a tool the worker lists as missing, one it does not list, one whose answer lacks the words, and one that cannot start', async () => {
    const tools = [
      { name: 'a', args: [], expect: '' },
      { name: 'b', args: [], expect: '' },
      { name: 'node', args: ['--version'], expect: 'no such words' },
      { name: 'ghost', args: [], expect: '' },
    ];
    const listed = [
      { name: 'a', found: false },
      { name: 'node', found: true, path: NODE },
      { name: 'ghost', found: true, path: path.join(ROOT, 'no', 'such', 'program.exe') },
    ];
    const { report } = await runProbe({ tools, modules: [] }, listed);
    assert.deepEqual(report.tools.map((t) => [t.name, t.status]), [['a', 'missing'], ['b', 'unlisted'], ['node', 'fails'], ['ghost', 'fails']]);
    assert.ok(report.tools[3].error, 'the spawn error is reported');
  });

  it('reports a module that does not load, by name', async () => {
    const { report } = await runProbe({ tools: [], modules: [{ name: 'sharp', from: path.join(ROOT, 'no-such-folder', 'package.json') }] }, [{ name: 'x', found: true, path: NODE }]);
    assert.equal(report.modules[0].status, 'fails');
    assert.match(report.modules[0].error, /sharp|find module/i);
  });

  it('exits 1 with "pending" while the worker has no tools list yet', async () => {
    const { printed, exit } = await runProbe({ tools: [node], modules: [] }, []);
    assert.equal(exit, 1);
    assert.deepEqual(JSON.parse(printed[0]), { pending: true });
  });
});

describe('reading an answer', () => {
  const spec = {
    groups: [
      { group: 'ffmpeg', tools: [{ name: 'ffmpeg' }, { name: 'ffprobe' }] },
      { group: 'hugin', tools: [{ name: 'pano_modify' }, { name: 'enblend' }] },
    ],
    modules: [{ name: 'sharp' }],
  };
  const good = { tools: [{ name: 'ffmpeg', status: 'ok' }, { name: 'ffprobe', status: 'ok' }, { name: 'pano_modify', status: 'ok' }, { name: 'enblend', status: 'unlisted' }], modules: [{ name: 'sharp', status: 'ok' }] };

  it('has no problem when every group has a program that started and the modules load (an unlisted program is fine)', () => {
    assert.deepEqual(probeProblems(good, spec), []);
  });

  it('names a missing tool, a tool that does not start, a group the worker lists none of, and a module', () => {
    const report = {
      tools: [{ name: 'ffmpeg', status: 'missing' }, { name: 'ffprobe', status: 'fails', path: 'C:\\x\\ffprobe.exe', code: 3221225781, first: '' }, { name: 'pano_modify', status: 'unlisted' }, { name: 'enblend', status: 'unlisted' }],
      modules: [{ name: 'sharp', status: 'fails', error: 'The specified module could not be found' }],
    };
    const problems = probeProblems(report, spec).join('\n');
    assert.match(problems, /ffmpeg: the worker did not find it/);
    assert.match(problems, /ffprobe: C:\\x\\ffprobe\.exe did not start properly \(exit 3221225781/);
    assert.match(problems, /hugin: the worker lists none of pano_modify, enblend/);
    assert.match(problems, /sharp: does not load in the container \(The specified module could not be found\)/);
  });

  it('names a module the probe did not report', () => {
    assert.match(probeProblems({ ...good, modules: [] }, spec).join('\n'), /sharp: the probe did not report it/);
  });
});

describe('proveImage', () => {
  const spec = probeSpec({ platform: 'arm64', manifest: undefined });
  const report = { tools: spec.groups.flatMap((g) => g.tools.map((t) => ({ name: t.name, status: 'ok', first: 'x' }))), modules: spec.modules.map((m) => ({ name: m.name, status: 'ok' })) };
  const clock = () => {
    let t = 0;
    return { now: () => t, sleep: async (ms) => void (t += ms) };
  };

  it('retries while the worker has no tools list, then returns the problems (none here) and logs what started', async () => {
    let calls = 0;
    const said = [];
    const problems = await proveImage({
      spec,
      exec: () => {
        calls += 1;
        if (calls < 3) throw new Error('exit 1');
        return JSON.stringify(report);
      },
      ...clock(),
      log: (l) => said.push(l),
    });
    assert.deepEqual(problems, []);
    assert.equal(calls, 3);
    assert.ok(said.some((l) => /probe: \d+ program\(s\) started, 2 module\(s\) loaded$/.test(l)));
  });

  it('gives up after the bound with one problem that says the probe never answered', async () => {
    const c = clock();
    const problems = await proveImage({ spec, exec: () => { throw new Error('no such container'); }, ...c, timeoutMs: 9000, log: () => undefined });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /never answered \(last: no such container\)/);
    assert.ok(c.now() >= 9000);
  });

  it('returns the problems of a bad answer at once (no retry: the answer is the answer)', async () => {
    let calls = 0;
    const bad = { ...report, tools: report.tools.map((t) => (t.name === 'ffmpeg' ? { ...t, status: 'fails', path: '/usr/bin/ffmpeg', code: 127, first: '' } : t)) };
    const problems = await proveImage({ spec, exec: () => { calls += 1; return JSON.stringify(bad); }, ...clock(), log: () => undefined });
    assert.equal(calls, 1);
    assert.match(problems.join('\n'), /ffmpeg: \/usr\/bin\/ffmpeg did not start properly/);
  });
});
