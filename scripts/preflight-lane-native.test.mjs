// Tests for the native real-tool gate: scripts/preflight-lane-native.mjs, and the host mode of
// scripts/assert-lane-tools.mjs that it starts with. The stage is driven through a fake world (no tool, no vitest, no process is
// started), and the tool resolution is driven through a temp folder of stand-in files resolved by the worker's own rules
// (apps/worker/src/tools.ts), for both platforms on both machines. The real run is `corepack pnpm preflight:lane:native`.
// Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import console from 'node:console';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { bundledProgramNames, checkTools, checkToolsInBundle, checkToolsOnHost, hostDeps, PROBE_TIMEOUT_MS, pinsOf, probeRunner, report } from './assert-lane-tools.mjs';
import { probesFor, probesForHost, WINDOWS_TOOL_GROUPS } from './lane-tools.mjs';
import { LANE_HOOK_TIMEOUT_MS, LANE_RUN_ENV, LANE_SUITES } from './lane-suites.mjs';
import { loadManifest, toolsOf, unavailableOnHost, vendorToolsDir } from './tools-manifest.mjs';
import { bundledFolder, bundleProblemsMessage, missingToolsMessage, REPORT, REPORT_BUNDLED, runNativeLane, vitestArgs } from './preflight-lane-native.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const { createToolResolver } = await import(pathToFileURL(path.join(ROOT, 'apps', 'worker', 'src', 'tools.ts')).href);
const { cliCommandFor } = await import(pathToFileURL(path.join(ROOT, 'apps', 'worker', 'src', 'exporters', 'immich-cli.ts')).href);

const deployText = await readFile(path.join(ROOT, 'docs', 'deploy.md'), 'utf8');
const PINS = pinsOf(await readFile(path.join(ROOT, 'Dockerfile'), 'utf8'), await readFile(path.join(ROOT, 'scripts', 'ascmhl-requirements.txt'), 'utf8'));

/** What a healthy machine answers to each probe, by tool name. */
const HEALTHY = {
  rclone: `rclone v${PINS.rclone}\n- os/version: Microsoft Windows 11`,
  restic: `restic ${PINS.restic} compiled with go on windows/amd64`,
  dnglab: `dnglab ${PINS.dnglab}`,
  immich: `${PINS.immich}\n`,
  ffmpeg: 'ffmpeg version 9.0.2-full_build',
  ffprobe: 'ffprobe version 9.0.2-full_build',
  'heif-enc': 'x265 HEVC encoder',
  align_image_stack: 'align_image_stack: align overlapping images',
  enfuse: 'enfuse 4.2',
  enblend: 'enblend 4.2',
  pto_gen: 'pto_gen: generate project file from images',
  cpfind: "Hugin's cpfind 2025.0.1",
  cpclean: 'cpclean: remove wrong control points',
  autooptimiser: 'autooptimiser: optimize image positions',
  pano_modify: 'pano_modify: change output parameters',
  hugin_executor: 'usage',
  ascmhl: `ascmhl, version ${PINS.ascmhl}`,
  'ascmhl-debug': 'usage',
};

describe('the stage (a fake world)', () => {
  const BAD = [
    { name: 'ffmpeg', ok: false, problem: 'not found or cannot start (ENOENT)' },
    { name: 'ffprobe', ok: false, problem: 'not found or cannot start (ENOENT)' },
    { name: 'rclone', ok: false, problem: 'answered something else than expected: rclone v1.0.0' },
  ];
  const GOOD = probesFor(PINS).map(({ name }) => ({ name, ok: true, problem: undefined }));

  /** A world where `results` are what the tools check finds, vitest ends with `vitest`, and the report check with `check`. */
  function world({ platform = 'win32', results = GOOD, vitest = 0, check = 0, report = true, needs = 0 } = {}) {
    const calls = [];
    const out = [];
    const errs = [];
    return {
      calls,
      out,
      errs,
      deps: {
        platform,
        deployText,
        suites: LANE_SUITES,
        checkNeeds: async () => {
          calls.push('needs');
          return needs;
        },
        checkTools: async () => {
          calls.push('tools');
          return { results, where: new Map(results.map((r) => [r.name, `C:\\tools\\${r.name}.exe`])) };
        },
        removeReport: async () => void calls.push('remove'),
        runVitest: async (args, env) => {
          calls.push(['vitest', args, env]);
          return vitest;
        },
        reportExists: async () => report,
        checkReport: async (file, extra) => {
          calls.push(['check', file, extra]);
          return check;
        },
        log: (line) => out.push(line),
        err: (line) => errs.push(line),
      },
    };
  }

  it('is not a stage on a system that is neither Windows nor Linux: it says so, starts nothing and passes', async () => {
    const w = world({ platform: 'darwin' });
    assert.equal(await runNativeLane(w.deps), 0);
    assert.deepEqual(w.calls, []);
    assert.match(w.out.join('\n'), /neither Windows nor Linux/);
  });

  it('asks what the programs need first (tools:pe-needs), then the tools, then removes the old report, runs every lane suite on the host, then judges the report with the Windows list', async () => {
    const w = world();
    assert.equal(await runNativeLane(w.deps), 0);
    assert.equal(w.calls[0], 'needs');
    assert.equal(w.calls[1], 'tools');
    assert.equal(w.calls[2], 'remove');
    const [kind, args, env] = w.calls[3];
    assert.equal(kind, 'vitest');
    assert.deepEqual(args, vitestArgs(LANE_SUITES));
    assert.deepEqual(env, LANE_RUN_ENV, 'the lane is the one run of the worker project whose lane suites start the fetched tools (apps/worker/test/hermetic-tools.ts)');
    assert.deepEqual(w.calls[4], ['check', REPORT, []]);
    assert.equal(w.errs.length, 0);
    assert.match(w.out.join('\n'), /preflight:lane:native PASSED/);
  });

  it('stops at once when a program would start only on a PC that happens to have its DLLs (tools:pe-needs failed): no tool is asked, no suite runs, and the failure says what to do', async () => {
    const w = world({ needs: 1 });
    assert.equal(await runNativeLane(w.deps), 1);
    assert.deepEqual(w.calls, ['needs']);
    assert.equal(w.errs.length, 1);
    assert.match(w.errs[0], /would start only on a PC that happens to have the DLLs named above/);
    assert.match(w.errs[0], /corepack pnpm tools:pe-needs/);
    assert.match(w.errs[0], /the one command for each tool is in the lines above/);
    assert.match(w.out.join('\n'), /preflight:lane:native FAILED with exit 1/);
  });

  it('runs vitest on the worker project with the lane suites, the junit reporter and no pass-with-no-tests', () => {
    const args = vitestArgs(['a.test.ts', 'b.test.ts']);
    assert.deepEqual(args.slice(0, 4), ['run', '--project', 'worker', 'a.test.ts']);
    assert.ok(args.includes('b.test.ts'));
    assert.ok(args.includes('--passWithNoTests=false'));
    assert.ok(args.includes('--reporter=junit'));
    assert.ok(args.includes(`--outputFile.junit=${REPORT}`));
    assert.ok(!args.some((a) => a.includes('bail')));
  });

  it("gives a hook the time a real program needs: the suites' own 180 s bound, not vitest's 10 s default", () => {
    assert.equal(LANE_HOOK_TIMEOUT_MS, 180_000);
    assert.ok(vitestArgs(['a.test.ts']).includes(`--hookTimeout=${LANE_HOOK_TIMEOUT_MS}`));
  });

  it('stops at once, with ONE message naming every missing tool and its line of docs/deploy.md, and runs no suite', async () => {
    const w = world({ results: [...GOOD.filter((r) => !['ffmpeg', 'ffprobe', 'rclone'].includes(r.name)), ...BAD] });
    assert.equal(await runNativeLane(w.deps), 1);
    assert.deepEqual(w.calls, ['needs', 'tools']);
    assert.equal(w.errs.length, 1, 'one message, not one per tool');
    const message = w.errs[0];
    for (const bad of BAD) assert.ok(message.includes(bad.name), `${bad.name} is not named`);
    assert.match(message, /docs\/deploy\.md:\d+/);
    assert.match(message, /Tools on Windows/);
    assert.match(message, /corepack pnpm tools:fetch/);
    assert.match(message, /3 of 18 tools/);
    assert.ok(!message.includes('dnglab'), 'a tool that answers is not in the message');
    assert.match(w.out.join('\n'), /preflight:lane:native FAILED/);
  });

  it('points each missing tool at the table row of its own install group, found in the real docs/deploy.md', () => {
    const lines = deployText.split('\n');
    const message = missingToolsMessage(
      [
        { name: 'ffprobe', ok: false, problem: 'not found' },
        { name: 'pto_gen', ok: false, problem: 'not found' },
        { name: 'ascmhl-debug', ok: false, problem: 'not found' },
      ],
      deployText,
      19,
    );
    for (const [tool, label] of [['ffprobe', 'ffmpeg, ffprobe'], ['pto_gen', 'Hugin'], ['ascmhl-debug', 'ascmhl']]) {
      const group = WINDOWS_TOOL_GROUPS.find((g) => g.names.includes(tool));
      assert.ok(group.label.startsWith(label), `${tool} is in the ${group.label} group`);
      const at = lines.findIndex((l) => l.startsWith(`| ${group.label} |`)) + 1;
      assert.ok(at > 0, `no row for ${group.label}`);
      assert.ok(message.includes(`docs/deploy.md:${at}`), `${tool} should point at line ${at}: ${message}`);
    }
  });

  it('says plainly when a tool is in no install group (a new probe nobody wrote a row for) and still names it', () => {
    const message = missingToolsMessage([{ name: 'brand-new', ok: false, problem: 'not found' }], deployText, 20);
    assert.match(message, /brand-new/);
    assert.match(message, /no row in docs\/deploy\.md/);
  });

  it('still judges the report when vitest failed, and fails with both reasons; a failed report check fails a green vitest', async () => {
    const red = world({ vitest: 1 });
    assert.equal(await runNativeLane(red.deps), 1);
    assert.deepEqual(red.calls.at(-1), ['check', REPORT, []]);
    const skips = world({ check: 1 });
    assert.equal(await runNativeLane(skips.deps), 1);
    assert.match(skips.out.join('\n'), /preflight:lane:native FAILED/);
  });

  it('fails when vitest wrote no report, and does not pass the old one off as this run\u2019s', async () => {
    const w = world({ report: false });
    assert.equal(await runNativeLane(w.deps), 1);
    assert.ok(w.calls.includes('remove'));
    assert.ok(!w.calls.some((c) => Array.isArray(c) && c[0] === 'check'));
    assert.match(w.errs.join('\n'), /no JUnit report/);
  });
});

describe('the Linux mode: the fetched tools in a bundled folder (a fake world)', () => {
  const DIR = '/opt/aim-tools/linux-x64';
  const GOOD = probesFor(PINS).map(({ name }) => ({ name, ok: true, problem: undefined, source: bundledProgramNames(loadManifest(), 'linux-x64').has(name) ? 'bundled' : 'machine' }));

  function world({ bundledDir = DIR, folderThere = true, results = GOOD, floor = 0, vitest = 0, check = 0, report = true } = {}) {
    const calls = [];
    const out = [];
    const errs = [];
    return {
      calls,
      out,
      errs,
      deps: {
        platform: 'linux',
        bundledDir,
        folderExists: async () => folderThere,
        deployText,
        suites: LANE_SUITES,
        checkNeeds: async () => {
          calls.push('pe-needs');
          return 0;
        },
        checkFloor: async (dir) => {
          calls.push(['floor', dir]);
          return floor;
        },
        checkTools: async () => {
          calls.push('tools');
          return { results, where: new Map(results.map((r) => [r.name, `${DIR}/${r.name}`])) };
        },
        removeReport: async (file) => void calls.push(['remove', file]),
        runVitest: async (args, env) => {
          calls.push(['vitest', args, env]);
          return vitest;
        },
        reportExists: async () => report,
        checkReport: async (file, extra) => {
          calls.push(['check', file, extra]);
          return check;
        },
        log: (line) => out.push(line),
        err: (line) => errs.push(line),
      },
    };
  }

  it('runs the floor check first (step 0), then the tools in the folder (step 1), then the suites with the lane environment and the folder (step 2), then judges the report with the lane\'s own list, and never asks pe-needs', async () => {
    const w = world();
    assert.equal(await runNativeLane(w.deps), 0);
    assert.deepEqual(w.calls[0], ['floor', DIR]);
    assert.equal(w.calls[1], 'tools');
    assert.deepEqual(w.calls[2], ['remove', REPORT_BUNDLED]);
    const [kind, args, env] = w.calls[3];
    assert.equal(kind, 'vitest');
    assert.deepEqual(args, vitestArgs(LANE_SUITES, REPORT_BUNDLED));
    assert.deepEqual(env, { ...LANE_RUN_ENV, AIM_BUNDLED_TOOLS_DIR: DIR }, 'the suites run on the fetched copies: the lane run and the folder');
    assert.deepEqual(w.calls[4], ['check', REPORT_BUNDLED, []], 'no --allow=windows, no Hugin allowance: nothing may skip on Linux but the lane\'s own list');
    assert.ok(!w.calls.includes('pe-needs'));
    assert.equal(w.errs.length, 0);
    assert.match(w.out.join('\n'), /preflight:lane:native PASSED/);
  });

  it('keeps its report apart from the Windows one and from the Docker lane\'s own first pass', () => {
    assert.equal(REPORT_BUNDLED, 'results/vitest-lane-bundled/test-results.xml');
    assert.notEqual(REPORT_BUNDLED, REPORT);
    assert.ok(vitestArgs(['a.test.ts'], REPORT_BUNDLED).includes(`--outputFile.junit=${REPORT_BUNDLED}`));
    assert.ok(vitestArgs(['a.test.ts']).includes(`--outputFile.junit=${REPORT}`), 'the Windows mode\'s report is as it was');
    for (const report of [REPORT, REPORT_BUNDLED]) {
      assert.ok(vitestArgs(['a.test.ts'], report).includes(`--hookTimeout=${LANE_HOOK_TIMEOUT_MS}`), `the hook bound is on the run that reports to ${report}`);
    }
  });

  it('defaults the folder as tools:elf-needs does: AIM_BUNDLED_TOOLS_DIR, else vendor/tools/linux-<arch> of the checkout; set to nothing it names none', () => {
    const root = path.join(tmpdir(), 'a-checkout');
    assert.equal(bundledFolder({ env: {}, root, arch: 'x64' }), vendorToolsDir(root, 'linux-x64'));
    assert.equal(bundledFolder({ env: {}, root, arch: 'arm64' }), vendorToolsDir(root, 'linux-arm64'));
    assert.equal(bundledFolder({ env: { AIM_BUNDLED_TOOLS_DIR: '/opt/aim-tools/linux-x64' }, root, arch: 'x64' }), path.resolve('/opt/aim-tools/linux-x64'));
    assert.equal(bundledFolder({ env: { AIM_BUNDLED_TOOLS_DIR: '' }, root, arch: 'x64' }), undefined);
  });

  it('fails with the sentence that says what to run when the folder is not there (the native gate never skips), before the floor or any tool is asked', async () => {
    const w = world({ folderThere: false });
    assert.equal(await runNativeLane(w.deps), 1);
    assert.deepEqual(w.calls, []);
    const message = w.errs.join('\n');
    assert.ok(message.includes(`the bundled folder ${DIR} is not there`), message);
    assert.match(message, /corepack pnpm tools:fetch/);
    assert.match(message, /vendor\/tools\/linux-<arch>/);
    assert.match(message, /never skips/);
    assert.match(w.out.join('\n'), /preflight:lane:native FAILED with exit 1/);
  });

  it('says what the folder is for when AIM_BUNDLED_TOOLS_DIR is set to nothing, and starts nothing', async () => {
    for (const bundledDir of [undefined, '']) {
      const w = world();
      w.deps.bundledDir = bundledDir;
      assert.equal(await runNativeLane(w.deps), 1);
      assert.deepEqual(w.calls, []);
      assert.match(w.errs.join('\n'), /AIM_BUNDLED_TOOLS_DIR is set to nothing, which names no folder of fetched tools/);
      assert.match(w.out.join('\n'), /preflight:lane:native FAILED with exit 1/);
    }
  });

  it('stops at the floor: a program that asks more of the system than glibc 2.35 fails the mode before any tool is asked', async () => {
    const w = world({ floor: 1 });
    assert.equal(await runNativeLane(w.deps), 1);
    assert.deepEqual(w.calls, [['floor', DIR]]);
    assert.match(w.errs.join('\n'), /asks more of the system than the Linux floor \(glibc 2\.35\)/);
    assert.match(w.errs.join('\n'), /corepack pnpm tools:elf-needs/);
  });

  it('stops at once with ONE message naming every program that is not found in the folder, resolves outside it or answers wrongly, and runs no suite', async () => {
    const bad = [
      { name: 'ffmpeg', ok: false, problem: 'not found or cannot start (ENOENT)', source: 'bundled' },
      { name: 'rclone', ok: false, problem: `resolved to /usr/bin/rclone, outside ${DIR}`, source: 'bundled' },
      { name: 'heif-enc', ok: false, problem: 'not found in the tools folder, the bundled tools or on PATH (run corepack pnpm tools:fetch)', source: 'machine' },
    ];
    const w = world({ results: [...GOOD.filter((r) => !['ffmpeg', 'rclone', 'heif-enc'].includes(r.name)), ...bad] });
    assert.equal(await runNativeLane(w.deps), 1);
    assert.deepEqual(w.calls, [['floor', DIR], 'tools']);
    assert.equal(w.errs.length, 1, 'one message, not one per tool');
    const message = w.errs[0];
    for (const one of bad) assert.ok(message.includes(one.name), `${one.name} is not named`);
    assert.match(message, /3 of 18 tools are not ready/);
    assert.ok(message.includes(DIR));
    assert.match(message, /No suite was run/);
    assert.ok(!message.includes('restic'), 'a tool that answers is not in the message');
    assert.match(w.out.join('\n'), /preflight:lane:native FAILED with exit 1/);
  });

  it('says for each tool that answers whether it is the bundled copy or the machine\'s (the programs the manifest does not carry for this key)', async () => {
    const lines = [];
    const log = console.log;
    console.log = (line) => lines.push(line);
    try {
      await runNativeLane(world().deps);
    } finally {
      console.log = log;
    }
    assert.ok(lines.some((l) => /^ok {7}ffmpeg {2}\/opt\/aim-tools\/linux-x64\/ffmpeg$/.test(l)), lines.join('\n'));
    assert.ok(lines.some((l) => /^ok {7}heif-enc .*the machine's/.test(l)), lines.join('\n'));
    for (const name of ['immich', 'ascmhl', 'ascmhl-debug']) assert.ok(lines.some((l) => l.startsWith(`ok       ${name} `) && l.includes("the machine's")), name);
  });

  it('fails when vitest fails (and judges the report all the same), when the report check fails a green vitest, and when no report was written', async () => {
    const red = world({ vitest: 1 });
    assert.equal(await runNativeLane(red.deps), 1);
    assert.deepEqual(red.calls.at(-1), ['check', REPORT_BUNDLED, []]);
    assert.match(red.out.join('\n'), /preflight:lane:native FAILED with exit 1 \(vitest 1, report check 0\)/);
    const skips = world({ check: 1 });
    assert.equal(await runNativeLane(skips.deps), 1);
    assert.match(skips.out.join('\n'), /\(vitest 0, report check 1\)/);
    const none = world({ report: false });
    assert.equal(await runNativeLane(none.deps), 1);
    assert.ok(!none.calls.some((c) => Array.isArray(c) && c[0] === 'check'));
    assert.match(none.errs.join('\n'), /no JUnit report/);
  });

  it('words what is wrong with a program the way a person can act on: the folder, and what to run', () => {
    const message = bundleProblemsMessage([{ name: 'pto_gen', problem: 'not found' }], DIR, 18);
    assert.match(message, /1 of 18 tools are not ready \(pto_gen\)/);
    assert.match(message, /pto_gen: not found/);
    assert.match(message, /corepack pnpm tools:fetch --to=/);
    assert.match(message, /\/opt\/aim-tools\/linux-x64/);
  });
});

describe('the tools check in a bundled folder, with PATH empty for the question (stand-in programs, the worker\'s own resolver)', () => {
  let root;
  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'aim-lane-bundle-'));
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const manifest = loadManifest();
  const provided = bundledProgramNames(manifest, 'linux-x64');
  const probes = probesFor(PINS);
  /** Programs the manifest carries that no probe asks for yet: the lane image has no gphoto2 of its own for a probe to start. */
  const UNPROBED = ['gphoto2'];
  const resolverIn = (dir) => createToolResolver({ platform: 'linux', env: { PATH: '' }, toolsDir: undefined, bundledDir: () => dir });

  /** A stand-in file for each program the manifest carries, laid out like the fetched tools (a folder per tool, the set's programs in usr/bin), and a marker for the set. */
  async function fetched(name, leave = []) {
    const dir = path.join(root, name);
    for (const [tool, entry] of Object.entries(toolsOf(manifest, 'linux-x64'))) {
      const where = entry.run === undefined ? path.join(dir, tool, 'bin') : path.join(dir, tool, ...entry.run.path[0].split('/'));
      await mkdir(where, { recursive: true });
      for (const program of entry.provides.filter((p) => !leave.includes(p))) {
        await writeFile(path.join(where, program), '');
        await chmod(path.join(where, program), 0o755);
      }
      if (entry.run !== undefined) await writeFile(path.join(dir, tool, '.aim-tool.json'), JSON.stringify({ schema: 1, tool, kind: 'deb-set', run: entry.run }));
    }
    return dir;
  }

  /** The answers of a healthy machine, by the program's name, and a record of what was asked. */
  function answering(asked) {
    return (file, args, env) => {
      asked.push({ file, args, env });
      return { status: 0, stdout: HEALTHY[path.basename(file)] ?? '', stderr: '' };
    };
  }

  const deps = (dir, asked, over = {}) => ({
    folder: dir,
    provided,
    resolveBundled: resolverIn(dir).resolve,
    resolveMachine: async (name) => (name === 'heif-enc' || name === 'immich' || name.startsWith('ascmhl') ? { name, path: `/usr/bin/${name}`, via: 'path', runnable: true } : undefined),
    cliCommandFor,
    runSync: answering(asked),
    ...over,
  });

  it('knows which programs the manifest carries for a Linux key: the 15 of its tools, and not the four the lane makes or installs itself', () => {
    assert.deepEqual([...provided].toSorted((a, b) => a.localeCompare(b)), ['align_image_stack', 'autooptimiser', 'cpclean', 'cpfind', 'dnglab', 'enblend', 'enfuse', 'ffmpeg', 'ffprobe', 'gphoto2', 'hugin_executor', 'pano_modify', 'pto_gen', 'rclone', 'restic'].toSorted((a, b) => a.localeCompare(b)));
    for (const name of ['heif-enc', 'ascmhl', 'ascmhl-debug', 'immich']) assert.equal(provided.has(name), false, name);
    for (const key of ['linux-x64', 'linux-arm64']) {
      for (const program of bundledProgramNames(manifest, key)) assert.ok(UNPROBED.includes(program) || probes.some((p) => p.cmd === program), `the manifest carries ${program} for ${key} and no probe asks for it`);
    }
  });

  it('finds every program the manifest carries inside the folder with PATH empty, answers each one\'s version, and says the others are the machine\'s', async () => {
    const dir = await fetched('all');
    const asked = [];
    const { results, where } = await checkToolsInBundle(probes, deps(dir, asked));
    assert.deepEqual(results.filter((r) => !r.ok), []);
    assert.equal(results.length, probes.length);
    for (const r of results) assert.equal(r.source, provided.has(r.name) ? 'bundled' : 'machine', r.name);
    for (const name of [...provided].filter((program) => !UNPROBED.includes(program))) assert.ok(where.get(name).startsWith(dir), `${name} was found at ${where.get(name)}`);
    assert.equal(where.get('heif-enc'), '/usr/bin/heif-enc');
    for (const { file } of asked) assert.ok(path.isAbsolute(file));
  });

  it('runs a set\'s program with the set\'s own library and program folders (the run settings of its marker), and another tool\'s with none', async () => {
    const dir = await fetched('run');
    const asked = [];
    const seen = [];
    const envFor = (tool) => {
      seen.push([tool.name, tool.run]);
      return tool.run === undefined ? undefined : { LD_LIBRARY_PATH: tool.run.libraryPath.join(':') };
    };
    await checkToolsInBundle(probes, deps(dir, asked, { envFor }));
    const huginRun = seen.find(([name]) => name === 'pto_gen')[1];
    assert.deepEqual(huginRun.path, [path.join(dir, 'hugin', 'usr', 'bin')]);
    assert.equal(seen.find(([name]) => name === 'ffmpeg')[1], undefined);
    assert.equal(asked.find(({ file }) => path.basename(file) === 'pto_gen').env.LD_LIBRARY_PATH.includes(path.join(dir, 'hugin', 'usr', 'lib')), true);
    assert.equal(asked.find(({ file }) => path.basename(file) === 'ffmpeg').env, undefined);
  });

  it('fails a program the manifest carries that is not in the folder, though the machine has it on PATH: the question is asked with PATH empty', async () => {
    const dir = await fetched('lacks', ['ffprobe', 'enblend']);
    const { results } = await checkToolsInBundle(probes, deps(dir, [], { resolveMachine: async (name) => ({ name, path: `/usr/bin/${name}`, via: 'path', runnable: true }) }));
    const bad = results.filter((r) => !r.ok);
    assert.deepEqual(bad.map((r) => r.name), ['ffprobe', 'enblend']);
    for (const r of bad) assert.match(r.problem, new RegExp(`not found in ${dir.replaceAll('\\', '\\\\')}.*PATH empty`));
  });

  it('fails a program that resolves outside the folder (a tools folder or a bundled copy of another place won the search)', async () => {
    const dir = await fetched('outside');
    const real = resolverIn(dir).resolve;
    const { results } = await checkToolsInBundle(probes, deps(dir, [], { resolveBundled: async (name) => (name === 'rclone' ? { name, path: '/usr/local/bin/rclone', via: 'path', runnable: true } : real(name)) }));
    const bad = results.filter((r) => !r.ok);
    assert.deepEqual(bad.map((r) => r.name), ['rclone']);
    assert.match(bad[0].problem, /resolved to \/usr\/local\/bin\/rclone, outside /);
  });

  it('judges where a program REALLY is: a folder inside the bundled one that is a link to another place (so its programs are the machine\'s) is refused, saying where they really are', async () => {
    const dir = await fetched('linked');
    const elsewhere = path.join(root, 'linked-elsewhere');
    await mkdir(elsewhere, { recursive: true });
    for (const program of ['ffmpeg', 'ffprobe']) {
      await writeFile(path.join(elsewhere, program), '');
      await chmod(path.join(elsewhere, program), 0o755);
    }
    await rm(path.join(dir, 'ffmpeg', 'bin'), { recursive: true });
    await symlink(elsewhere, path.join(dir, 'ffmpeg', 'bin'), 'junction'); // a junction on Windows, a folder link on Linux: the resolver's stat follows it
    const { results } = await checkToolsInBundle(probes, deps(dir, []));
    const bad = results.filter((r) => !r.ok);
    assert.deepEqual(bad.map((r) => r.name), ['ffmpeg', 'ffprobe']);
    for (const r of bad) {
      assert.match(r.problem, /^resolved to .*, which really is .*, outside /, r.problem);
      assert.ok(r.problem.includes(path.join(elsewhere, r.name).replaceAll('\\', '/')) || r.problem.includes(path.join(elsewhere, r.name)), `says where it really is: ${r.problem}`);
    }
  });

  it('does not refuse a bundled folder that is itself reached through a link: what is really inside its real folder is inside', async () => {
    const dir = await fetched('real-target');
    const through = path.join(root, 'through-a-link');
    await symlink(dir, through, 'junction');
    const asked = [];
    const { results } = await checkToolsInBundle(probes, deps(through, asked, { resolveBundled: resolverIn(through).resolve }));
    assert.deepEqual(results.filter((r) => !r.ok), []);
  });

  it('holds a bundled program to its pin: the wrong release is a problem even though it is in the folder', async () => {
    const dir = await fetched('pin');
    const { results } = await checkToolsInBundle(probes, deps(dir, [], { runSync: (file, args) => (path.basename(file) === 'restic' ? { status: 0, stdout: 'restic 0.1.0 compiled', stderr: '' } : answering([])(file, args)) }));
    assert.deepEqual(results.filter((r) => !r.ok).map((r) => r.name), ['restic']);
  });
});

describe('the tools check on the host (stand-in tools resolved by the worker\u2019s rules)', () => {
  let root;
  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'aim-lane-native-'));
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** A stand-in file for `name` in `dir`: `.exe` when the platform is win32. */
  async function standIn(dir, name, platform) {
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, platform === 'win32' ? `${name}.exe` : name);
    await writeFile(file, '');
    await chmod(file, 0o755);
    return file;
  }

  /** The Immich CLI the way npm lays it out beside its shim: the shim, and the package with its `bin` entry. */
  async function npmImmich(dir, platform) {
    await mkdir(path.join(dir, 'node_modules', '@immich', 'cli', 'bin'), { recursive: true });
    await writeFile(path.join(dir, 'node_modules', '@immich', 'cli', 'package.json'), JSON.stringify({ name: '@immich/cli', bin: { immich: './bin/immich' } }));
    await writeFile(path.join(dir, 'node_modules', '@immich', 'cli', 'bin', 'immich'), '');
    if (platform !== 'win32') return standIn(dir, 'immich', platform);
    const shim = path.join(dir, 'immich.cmd');
    await writeFile(shim, '@ECHO off\r\n');
    return shim;
  }

  /** A fake `spawnSync` answering by the tool's file name, recording the file and arguments it was asked to run. */
  function fakeRun(asked) {
    return (file, args) => {
      asked.push({ file, args });
      const wanted = path.basename(file).replace(/\.exe$/i, '');
      const own = wanted === path.basename(process.execPath).replace(/\.exe$/i, '');
      const key = own ? 'immich' : wanted;
      return { status: 0, stdout: HEALTHY[key] ?? '', stderr: '' };
    };
  }

  for (const platform of ['win32', 'linux']) {
    describe(`as ${platform}`, () => {
      const probes = probesFor(PINS);
      const env = { PATH: '', PATHEXT: '.EXE;.CMD;.BAT;.COM' };

      /** A tools folder holding every tool, spread the ways the resolver reads: in the folder, in a subfolder, in a subfolder's bin. */
      async function toolsFolder(name, leave = []) {
        const tools = path.join(root, `${platform}-${name}`);
        for (const [i, { cmd }] of probes.entries()) {
          if (leave.includes(cmd)) continue;
          if (cmd === 'immich') {
            await npmImmich(tools, platform);
            continue;
          }
          const place = [tools, path.join(tools, 'a-folder'), path.join(tools, 'b-folder', 'bin')][i % 3];
          await standIn(place, cmd, platform);
        }
        return tools;
      }

      const check = (tools, asked) =>
        checkToolsOnHost(probes, {
          resolve: createToolResolver({ platform, env, toolsDir: tools }).resolve,
          cliCommandFor,
          runSync: fakeRun(asked),
        });

      it('finds every tool wherever the tools folder keeps it, runs it by its absolute path, and reports where', async () => {
        const tools = await toolsFolder('all');
        const asked = [];
        const { results, where } = await check(tools, asked);
        assert.deepEqual(results.filter((r) => !r.ok), []);
        assert.equal(results.length, probes.length);
        for (const { file } of asked) assert.ok(path.isAbsolute(file), `${file} is not an absolute path`);
        assert.ok(asked.every(({ file }) => file.startsWith(tools) || file === process.execPath));
        assert.ok(where.get('ffmpeg').startsWith(tools));
      });

      it('starts the Immich CLI the way the exporter does: AIM\u2019s own Node on the package entry when only npm\u2019s .cmd shim is there', async () => {
        const tools = await toolsFolder('immich');
        const asked = [];
        await check(tools, asked);
        const immich = asked.find(({ args }) => args.includes('--version') && (args[0] ?? '').includes('immich'));
        if (platform === 'win32') {
          assert.equal(immich.file, process.execPath);
          assert.equal(immich.args[0], path.join(tools, 'node_modules', '@immich', 'cli', 'bin', 'immich'));
        } else {
          assert.equal(immich, undefined);
          assert.ok(asked.some(({ file, args }) => path.basename(file) === 'immich' && args[0] === '--version'));
        }
      });

      it('prefers an Immich CLI installed under the tools folder (npm install -g --prefix <tools>\\immich) to the global one on PATH, and starts that one', async () => {
        const tools = await toolsFolder('immich-prefix', ['immich']);
        const own = path.join(tools, 'immich');
        await npmImmich(own, platform);
        const global = path.join(root, `${platform}-global-npm`);
        await npmImmich(global, platform);
        const asked = [];
        const { results, where } = await checkToolsOnHost(probes, {
          resolve: createToolResolver({ platform, env: { ...env, PATH: global }, toolsDir: tools }).resolve,
          cliCommandFor,
          runSync: fakeRun(asked),
        });
        assert.deepEqual(results.filter((r) => !r.ok), []);
        if (platform === 'win32') {
          // npm's Windows layout: the shim and node_modules side by side in the prefix; AIM's own Node runs the package entry
          assert.equal(where.get('immich'), path.join(own, 'immich.cmd'));
          const immich = asked.find(({ file }) => file === process.execPath);
          assert.equal(immich.args[0], path.join(own, 'node_modules', '@immich', 'cli', 'bin', 'immich'));
        } else {
          // elsewhere the executable itself is the CLI: the one under the tools folder is found and started, not the one on PATH
          assert.equal(where.get('immich'), path.join(own, 'immich'));
          assert.ok(asked.some(({ file, args }) => file === path.join(own, 'immich') && args[0] === '--version'));
          assert.ok(!asked.some(({ file }) => file === path.join(global, 'immich')));
        }
      });

      describe('the Immich CLI that ships with AIM', () => {
        /** The bundled package the way a deployed worker lays it out: `<app>/worker/node_modules/@immich/cli`, its entry beside its package.json. */
        async function bundledImmich(name) {
          const dir = path.join(root, `${platform}-${name}`);
          await mkdir(path.join(dir, 'node_modules', '@immich', 'cli', 'bin'), { recursive: true });
          const entry = path.join(dir, 'node_modules', '@immich', 'cli', 'bin', 'immich');
          await writeFile(entry, '');
          return entry;
        }

        const withBundled = (entry, { tools, onPath }, asked) =>
          checkToolsOnHost(probes, {
            resolve: createToolResolver({ platform, env: { ...env, PATH: onPath ?? '' }, toolsDir: tools, bundled: (n) => (n === 'immich' ? entry : undefined) }).resolve,
            cliCommandFor,
            runSync: fakeRun(asked),
          });

        it('is found with no install step, started as AIM’s own Node on its entry, and held to the pin', async () => {
          const entry = await bundledImmich('bundled-only');
          const tools = await toolsFolder('bundled-only', ['immich']);
          const asked = [];
          const { results, where } = await withBundled(entry, { tools }, asked);
          assert.deepEqual(results.filter((r) => !r.ok), []);
          assert.equal(where.get('immich'), entry);
          const immich = asked.find(({ file }) => file === process.execPath);
          assert.deepEqual(immich.args, [entry, '--version']);
        });

        it('wins over a global copy on PATH, so an older global install never decides the gate', async () => {
          const entry = await bundledImmich('bundled-wins');
          const tools = await toolsFolder('bundled-wins', ['immich']);
          const global = path.join(root, `${platform}-bundled-wins-global`);
          const globalFile = await npmImmich(global, platform);
          const asked = [];
          const { where } = await withBundled(entry, { tools, onPath: global }, asked);
          assert.equal(where.get('immich'), entry);
          assert.ok(!asked.some(({ file }) => file === globalFile));
        });

        it('loses to a copy the user put in the tools folder', async () => {
          const entry = await bundledImmich('bundled-loses');
          const tools = await toolsFolder('bundled-loses', ['immich']);
          const own = path.join(tools, 'immich');
          const ownFile = await npmImmich(own, platform);
          const asked = [];
          const { where } = await withBundled(entry, { tools }, asked);
          assert.equal(where.get('immich'), ownFile);
          assert.ok(!asked.some(({ args }) => args[0] === entry));
        });

        it('is reported missing, with the tools check’s own wording, when the package is absent and nothing else has it', async () => {
          const tools = await toolsFolder('bundled-none', ['immich']);
          const { results } = await withBundled(undefined, { tools }, []);
          const immich = results.find((r) => r.name === 'immich');
          assert.equal(immich.ok, false);
          assert.match(immich.problem, /not found/);
        });
      });

      it('names each tool that is missing, and only those, with a problem that says it was not found', async () => {
        const tools = await toolsFolder('missing', ['ffprobe', 'cpfind', 'ascmhl-debug']);
        const { results } = await check(tools, []);
        const bad = results.filter((r) => !r.ok);
        assert.deepEqual(bad.map((r) => r.name), ['ffprobe', 'cpfind', 'ascmhl-debug']);
        for (const r of bad) assert.match(r.problem, /not found/);
      });

      it('does not run a .cmd shim that is not the Immich CLI, and says so (a false green: the product would refuse it too)', async () => {
        const tools = await toolsFolder('shim', ['rclone']);
        await mkdir(tools, { recursive: true });
        await writeFile(path.join(tools, 'rclone.cmd'), '@echo off\r\n');
        await chmod(path.join(tools, 'rclone.cmd'), 0o755);
        const asked = [];
        const { results } = await check(tools, asked);
        const rclone = results.find((r) => r.name === 'rclone');
        if (platform === 'win32') {
          assert.equal(rclone.ok, false);
          assert.match(rclone.problem, /\.cmd shim/);
          assert.ok(!asked.some(({ file }) => file.endsWith('rclone.cmd')));
        } else {
          assert.equal(rclone.ok, false, 'off Windows a .cmd file is no rclone');
        }
      });

      it('holds a tool of the wrong release to its pin even when it is found', async () => {
        const tools = await toolsFolder('wrong');
        const asked = [];
        const { results } = await checkToolsOnHost(probes, {
          resolve: createToolResolver({ platform, env, toolsDir: tools }).resolve,
          cliCommandFor,
          runSync: (file, args) => {
            const answer = fakeRun(asked)(file, args);
            return path.basename(file).startsWith('restic') ? { ...answer, stdout: 'restic 0.1.0 compiled' } : answer;
          },
        });
        assert.deepEqual(results.filter((r) => !r.ok).map((r) => r.name), ['restic']);
      });
    });
  }
});

describe('what the stage does not touch', () => {
  it('is a package.json script, and the Windows preflight runs it after the native smoke', async () => {
    const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.scripts['preflight:lane:native'], 'node scripts/preflight-lane-native.mjs');
    const steps = pkg.scripts.preflight.split(' && ');
    const at = steps.indexOf('corepack pnpm preflight:lane:native');
    assert.ok(at > 0, 'preflight does not run preflight:lane:native');
    assert.equal(steps[at - 1], 'corepack pnpm preflight:native');
  });

  it('keeps the Docker lane\'s first pass as it was (the image\'s own tools, found on PATH: no host mode, no Windows allowance) and never names the Windows allowance in the lane scripts', async () => {
    const { inContainer } = await import('./lane-run.mjs');
    const script = inContainer();
    const lines = script.split('\n');
    assert.ok(lines.includes('node scripts/assert-lane-tools.mjs || exit 1'), 'the first pass asks the image\'s own tools on PATH');
    assert.ok(!script.includes('--host') && !script.includes('--allow'));
    for (const file of ['preflight-lane.mjs', 'lane-image.mjs']) {
      const text = await readFile(path.join(ROOT, 'scripts', file), 'utf8');
      assert.ok(!text.includes('--allow=windows'), `${file} names the Windows allowance`);
    }
    const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.scripts['preflight:lane'], 'node scripts/preflight-lane.mjs');
    assert.equal(pkg.scripts['preflight:linux'], 'node scripts/preflight-linux.mjs');
  });
});

describe('assert-lane-tools --host as a program, on a machine with none of the tools', () => {
  let empty;
  before(async () => {
    empty = await mkdtemp(path.join(tmpdir(), 'aim-lane-host-'));
  });
  after(async () => {
    await rm(empty, { recursive: true, force: true });
  });

  it('exits 1 and lists every tool but the Immich CLI, which ships with AIM and answers at its pin; it looks only in the tools folder it is given, the bundled copy and PATH', { timeout: 60_000 }, async () => {
    const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !['PATH', 'AIM_TOOLS_DIR', 'AIM_CONFIG_DIR'].includes(name.toUpperCase())));
    const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'assert-lane-tools.mjs'), '--host'], {
      env: { ...base, PATH: empty, AIM_TOOLS_DIR: empty, AIM_CONFIG_DIR: empty, AIM_BUNDLED_TOOLS_DIR: '' }, // (no fetched tools either: a machine that ran tools:fetch must not change this)
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (c) => (stdout += c));
    child.stderr.setEncoding('utf8').on('data', (c) => (stderr += c));
    const code = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', resolve);
    });
    assert.equal(code, 1, stderr);
    // Every tool this machine is asked for: not heif-enc off Linux, where nothing makes HEICs.
    for (const { name } of probesForHost(PINS, process.platform).filter((p) => p.name !== 'immich')) assert.ok(stdout.includes(`MISSING  ${name}:`), `${name} not reported: ${stdout}`);
    // The bundled copy of the worker (apps/worker/node_modules/@immich/cli), run for real by AIM’s own Node: no install step, and its version is the pin.
    const bundled = path.join('apps', 'worker', 'node_modules', '@immich', 'cli', 'bin', 'immich');
    const line = stdout.split(/\r?\n/).find((l) => l.startsWith('ok       immich'));
    assert.ok(line?.endsWith(bundled), `immich is not read ok from the bundled copy: ${stdout}`);
    assert.match(stdout, /MISSING {2}ffmpeg: not found in the tools folder, the bundled tools or on PATH \(run corepack pnpm tools:fetch\)/);
  });
});

describe('a tool that does not answer (the probes are bounded)', () => {
  it('asks every probe through a runner with a timeout, and the default is long enough for a tool\u2019s first start but not forever', () => {
    assert.ok(PROBE_TIMEOUT_MS >= 10_000 && PROBE_TIMEOUT_MS <= 120_000);
    const seen = [];
    const run = probeRunner((file, args, options) => (seen.push({ file, args, options }), { status: 0, stdout: '', stderr: '' }));
    run(process.execPath, ['-h']);
    assert.deepEqual(seen[0].options.stdio, ['ignore', 'pipe', 'pipe']);
    assert.equal(seen[0].options.timeout, PROBE_TIMEOUT_MS);
  });

  it('names a timeout for what it is, not as "not found or cannot start"', () => {
    const timedOut = { error: Object.assign(new Error('spawnSync x ETIMEDOUT'), { code: 'ETIMEDOUT' }), status: null, stdout: '', stderr: '' };
    const [result] = checkTools([{ name: 'hugin_executor', cmd: 'hugin_executor', args: ['--help'], expect: undefined }], () => timedOut);
    assert.equal(result.ok, false);
    assert.match(result.problem, /did not answer in time and was ended/);
    assert.ok(!result.problem.includes('cannot start'));
  });
});

describe('the host seams', () => {
  it('runs every probe of --host through the bounded runner: hostDeps hands the repo runner’s runSync to probeRunner', async () => {
    const seen = [];
    const deps = await hostDeps({}, () => ({ runSync: (file, args, options) => (seen.push({ file, args, options }), { status: 0, stdout: '', stderr: '' }) }));
    deps.runSync('some-tool', ['--version']);
    assert.deepEqual(seen[0].options, { stdio: ['ignore', 'pipe', 'pipe'], timeout: PROBE_TIMEOUT_MS });
    assert.equal(typeof deps.resolve, 'function');
    assert.equal(typeof deps.cliCommandFor, 'function');
  });
});

describe('the gate finds the fetched tools with no other step, and says to fetch them when they are missing', () => {
  it('names the one command in the message of a missing tool, still naming each tool and its docs row', () => {
    const message = missingToolsMessage([{ name: 'ffprobe', ok: false, problem: 'not found' }], deployText, 19);
    assert.match(message, /corepack pnpm tools:fetch/);
    assert.match(message, /ffprobe/);
    assert.match(message, /docs\/deploy\.md:\d+/);
    assert.ok(!/Install them/.test(message), 'the install checklist is gone');
  });

  it('finds a tool of the bundled folder (the fetched one) after the tools folder and before PATH, and says where it was found', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'aim-lane-fetched-'));
    try {
      const bundled = path.join(dir, 'vendor', 'ffmpeg', 'bin');
      await mkdir(bundled, { recursive: true });
      await writeFile(path.join(bundled, 'ffmpeg.exe'), '');
      const probes = probesFor(PINS).filter((p) => p.name === 'ffmpeg');
      const resolver = createToolResolver({ platform: 'win32', env: { PATH: '' }, toolsDir: path.join(dir, 'tools'), bundledDir: () => path.join(dir, 'vendor') });
      const asked = [];
      const { results, where } = await checkToolsOnHost(probes, { resolve: resolver.resolve, cliCommandFor, runSync: (file, args) => (asked.push({ file, args }), { status: 0, stdout: HEALTHY.ffmpeg, stderr: '' }) });
      assert.deepEqual(results, [{ name: 'ffmpeg', ok: true, problem: undefined }]);
      assert.equal(where.get('ffmpeg'), path.join(bundled, 'ffmpeg.exe'));
      assert.equal(asked[0].file, path.join(bundled, 'ffmpeg.exe'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('a tool that is nowhere is MISSING with the way out in the line itself', async () => {
    const resolver = createToolResolver({ platform: 'win32', env: { PATH: '' }, toolsDir: undefined });
    const { results } = await checkToolsOnHost(probesFor(PINS).filter((p) => p.name === 'restic'), { resolve: resolver.resolve, cliCommandFor, runSync: () => assert.fail('nothing to run') });
    assert.match(results[0].problem, /not found in the tools folder, the bundled tools or on PATH.*corepack pnpm tools:fetch/);
  });
});

describe("Hugin's installer did not unpack (a supported state: the gate skips Hugin's suites for that reason only)", () => {
  const manifest = { platforms: { 'win32-x64': { tools: { hugin: { provides: ['enfuse', 'pto_gen'] }, rclone: { provides: ['rclone'] } } } } };
  const state = { tools: { hugin: { status: 'not-unpacked', reason: 'msiexec ended with code 1925 (it needs administrator rights)', at: '2026-11-13T00:00:00.000Z' } } };
  const hugin = probesFor(PINS).filter((p) => ['enfuse', 'pto_gen', 'rclone'].includes(p.name));
  const none = createToolResolver({ platform: 'win32', env: { PATH: '' }, toolsDir: undefined });

  it('unavailableOnHost maps each program of a tool that did not unpack to the reason, and nothing else', () => {
    const map = unavailableOnHost(state, manifest, 'win32-x64');
    assert.deepEqual([...map.keys()].toSorted((a, b) => a.localeCompare(b)), ['enfuse', 'pto_gen']);
    assert.match(map.get('enfuse'), /hugin did not unpack: msiexec ended with code 1925/);
    assert.equal(unavailableOnHost({ tools: {} }, manifest, 'win32-x64').size, 0);
    assert.equal(unavailableOnHost({ tools: { rclone: { status: 'not-fetched' } } }, manifest, 'win32-x64').size, 0, 'only a tool that did not unpack');
    assert.equal(unavailableOnHost(state, manifest, 'linux-x64').size, 0);
  });

  it('skips a Hugin program that is not found (ok, with the reason), still fails rclone that is not found, and never runs what it skipped', async () => {
    const { results } = await checkToolsOnHost(hugin, { resolve: none.resolve, cliCommandFor, runSync: () => assert.fail('nothing is found, so nothing runs'), unavailable: unavailableOnHost(state, manifest, 'win32-x64') });
    const by = Object.fromEntries(results.map((r) => [r.name, r]));
    assert.equal(by.enfuse.ok, true);
    assert.match(by.enfuse.skipped, /hugin did not unpack.*administrator/);
    assert.equal(by.rclone.ok, false);
    assert.equal(by.rclone.skipped, undefined);
  });

  it('checks a Hugin program that IS there (the owner put one in the tools folder) like any other: the state skips only what is missing', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'aim-lane-hugin-'));
    try {
      await writeFile(path.join(dir, 'enfuse.exe'), '');
      const resolver = createToolResolver({ platform: 'win32', env: { PATH: '' }, toolsDir: dir });
      const { results } = await checkToolsOnHost(hugin, { resolve: resolver.resolve, cliCommandFor, runSync: () => ({ status: 0, stdout: 'enfuse 4.2', stderr: '' }), unavailable: unavailableOnHost(state, manifest, 'win32-x64') });
      assert.equal(results.find((r) => r.name === 'enfuse').skipped, undefined);
      assert.equal(results.find((r) => r.name === 'enfuse').ok, true);
      assert.ok(results.find((r) => r.name === 'pto_gen').skipped !== undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('report prints a skipped line, passes when nothing else is wrong, and says how many were skipped', () => {
    const lines = [];
    const original = console.log;
    console.log = (line) => lines.push(line);
    try {
      const code = report([{ name: 'rclone', ok: true }, { name: 'enfuse', ok: true, skipped: 'hugin did not unpack: because' }], new Map([['rclone', 'C:\\x\\rclone.exe']]));
      assert.equal(code, 0);
    } finally {
      console.log = original;
    }
    assert.ok(lines.some((l) => l.startsWith('skipped  enfuse: hugin did not unpack: because')), lines.join('\n'));
    assert.match(lines.at(-1), /1 tools answer, 1 skipped/);
  });

  it('the stage runs the suites when the only trouble is the skipped Hugin, and allows exactly the four Hugin suites to skip, with that reason, nothing else', async () => {
    const results = [...probesFor(PINS).map(({ name }) => ({ name, ok: true, problem: undefined })).filter((r) => !['enfuse', 'enblend'].includes(r.name)), { name: 'enfuse', ok: true, skipped: 'hugin did not unpack: x' }, { name: 'enblend', ok: true, skipped: 'hugin did not unpack: x' }];
    const calls = [];
    const out = [];
    const deps = {
      platform: 'win32',
      deployText,
      suites: LANE_SUITES,
      checkNeeds: async () => 0,
      checkTools: async () => ({ results, where: new Map() }),
      removeReport: async () => undefined,
      runVitest: async () => 0,
      reportExists: async () => true,
      checkReport: async (file, extra) => (calls.push([file, extra]), 0),
      log: (l) => out.push(l),
      err: () => assert.fail('no error message expected'),
    };
    assert.equal(await runNativeLane(deps), 0);
    assert.deepEqual(calls, [[REPORT, ['--allow=windows-no-hugin']]]);
    assert.match(out.join('\n'), /Hugin did not unpack.*skip/s);
    calls.length = 0;
    assert.equal(await runNativeLane({ ...deps, checkTools: async () => ({ results: results.map((r) => ({ name: r.name, ok: true })), where: new Map() }) }), 0);
    assert.deepEqual(calls, [[REPORT, []]], 'with every tool there the suites get no extra allowance');
  });
});
