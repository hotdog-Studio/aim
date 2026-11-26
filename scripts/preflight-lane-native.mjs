#!/usr/bin/env node
// The native real-tool gate (Task 197, design 7, D66, D68): the worker's real-tool suites (scripts/lane-suites.mjs, the same list Jenkins'
// "Run Real-Tool Tests" stage and `preflight:lane` run in the Linux lane image) run on THIS Windows machine, against the tools `corepack pnpm tools:fetch` put in
// vendor/tools (D75; the table is docs/deploy.md, "Tools on Windows"), or that are already in AIM's tools folder or on PATH. It is part of `preflight` on Windows and on Linux:
//
//   corepack pnpm preflight:lane:native
//
// On Linux (Task 230d, design 6.10) it is the SECOND pass of the Docker lane (scripts/lane-run.mjs): the same suites on the tools `tools:fetch` put in the lane image
// (/opt/aim-tools/linux-<arch>, which the lane names with AIM_BUNDLED_TOOLS_DIR). Without the variable it reads the checkout's own `vendor/tools/linux-<arch>`, as `tools:elf-needs` does, and
// a folder that is not there fails it (the native gate never skips): run `corepack pnpm tools:fetch` first. On macOS it does nothing.
//
// ON LINUX, its steps, each failing the mode at once:
//   0. the floor: scripts/elf-needs.mjs over the folder (no program asks more of the system than glibc 2.36);
//   1. every program the manifest carries for this machine is found by the worker's resolver INSIDE the folder with PATH empty for the question, and answers its pinned version
//      (scripts/assert-lane-tools.mjs, `checkToolsInBundle`); heif-enc, the ASC MHL tools and the Immich CLI, which the lane makes or installs itself, are the machine's and said to be;
//   2. the suites run with AIM_REAL_TOOL_LANE=1 and the folder set, so a lane suite starts the fetched copies, and the report goes to `REPORT_BUNDLED`, apart from the first pass's,
//      judged by scripts/junit-skips.mjs --lane (no Windows allowance: a suite that skips for a missing program fails the mode).
//
// ON WINDOWS, what makes it a gate and not a skip, as the Linux lane is (R534):
//   0. what the bundled programs need is read first (scripts/pe-needs.mjs, `corepack pnpm tools:pe-needs`): a program whose DLLs are neither beside it nor
//      Windows' own would start only on a PC that happens to have them (Jenkins build 13: Hugin on a fresh Windows 11, 0xC0000135), and a PC that has them
//      (this one) cannot tell. It fails the stage at once, naming the program and the DLLs;
//   1. every tool is asked next (scripts/assert-lane-tools.mjs --host): found the way the product finds it (the worker's resolver: the
//      tools folder, then PATH, never a .cmd) and held to the Dockerfile's pins. A tool that is missing or wrong fails the stage AT ONCE
//      with ONE message naming every such tool and the line of docs/deploy.md to follow; no suite starts;
//   2. the suites run on the worker project with the junit reporter, and with `LANE_RUN_ENV` set: the lane is the one run of the worker project in which a
//      lane suite starts the fetched tools (apps/worker/test/hermetic-tools.ts), so a suite that lost its tools is a skip here and the check below fails it;
//   3. scripts/junit-skips.mjs --lane --allow=windows fails a skipped case that is on neither the lane's list nor WINDOWS_ALLOWED_SKIPS
//      (scripts/lane-suites.mjs: what cannot exist on Windows, each with its reason), and a suite that ran no case.
//
// The orchestration is `runNativeLane`, which takes everything that touches the system as `deps` (scripts/preflight-lane-native.test.mjs
// drives it with a fake world); `main` wires the real ones and runs only when this file is the entry point.
import { spawn } from 'node:child_process';
import console from 'node:console';
import { existsSync, statSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { bundleDeps, checkToolsInBundle, checkToolsOnHost, hostDeps, pinsOf, printLines } from './assert-lane-tools.mjs';
import { groupOfTool, probesForHost, WINDOWS_TOOLS_HEADING, windowsDocsLine } from './lane-tools.mjs';
import { LANE_HOOK_TIMEOUT_MS, LANE_RUN_ENV, LANE_SUITES } from './lane-suites.mjs';
import { fetchedToolsDir, platformKey } from './tools-manifest.mjs';

// An upper-case drive letter: vitest names its projects' files by the path it was started from, and the repo's own scripts are run from one.
const ROOT = path.join(import.meta.dirname, '..').replace(/^[a-z]:/, (drive) => drive.toUpperCase());

/** The report, relative to the repo root (the Linux lane's first pass writes results/vitest-lane/test-results.xml). */
export const REPORT = 'results/vitest-lane-native/test-results.xml';

/**
 * The folder the Linux mode runs against, as `tools:elf-needs` and the worker's resolver choose it: `AIM_BUNDLED_TOOLS_DIR` when `env` sets it, else the checkout's own
 * `vendor/tools/linux-<arch>`; undefined when the variable is set to nothing (it names no folder).
 */
export function bundledFolder({ env, root, arch }) {
  const folder = fetchedToolsDir(root, platformKey('linux', arch), env);
  return folder === undefined ? undefined : path.resolve(folder);
}

/** The report of the Linux mode (the Docker lane's second pass), apart from the first pass's and the Windows one. */
export const REPORT_BUNDLED = 'results/vitest-lane-bundled/test-results.xml';

/** The junit-skips option that lets the Hugin suites skip (scripts/lane-suites.mjs, HUGIN_SUITES). */
export const HUGIN_ALLOWANCE = '--allow=windows-no-hugin';

/**
 * The arguments of `vitest` for the lane `suites`: the worker project only, a suite list that matches nothing is an error, a JUnit report at `report` (the command line's path wins
 * over vitest.config.ts's, with CI set or not; REPORT on Windows, REPORT_BUNDLED in the Linux mode) and the lane's hook time-out (LANE_HOOK_TIMEOUT_MS: a hook here builds fixtures
 * with real programs), the same for both modes.
 */
export function vitestArgs(suites, report = REPORT) {
  return ['run', '--project', 'worker', ...suites, '--passWithNoTests=false', '--reporter=default', '--reporter=junit', `--outputFile.junit=${report}`, `--hookTimeout=${LANE_HOOK_TIMEOUT_MS}`];
}

/**
 * The one message for the programs that are not ready in the bundled folder of the Linux mode (`bad`: checkToolsInBundle results that are not ok, `total`: how many were asked):
 * each with what was found.
 */
export function bundleProblemsMessage(bad, folder, total) {
  return [
    `preflight:lane:native: ${bad.length} of ${total} tools are not ready (${bad.map((r) => r.name).join(', ')}) in the bundled folder ${folder}.`,
    `Fetch the manifest's tools there with: corepack pnpm tools:fetch --to=${folder}   (the lane image does it when it is built), then run this again:`,
    ...bad.map(({ name, problem }) => `  ${name}: ${problem}`),
    'No suite was run: the native gate never skips a missing tool, it fails.',
  ].join('\n');
}

/**
 * The one message for the tools that are missing or wrong (`bad`: checkTools results that are not ok, `total`: how many tools were
 * asked): each with what was found and the line of docs/deploy.md whose row says how to install its group.
 */
export function missingToolsMessage(bad, deployText, total) {
  const lines = bad.map(({ name, problem }) => {
    const group = groupOfTool(name);
    const at = group === undefined ? undefined : windowsDocsLine(deployText, group.label);
    const where = at === undefined ? 'no row in docs/deploy.md for it (add one to WINDOWS_TOOL_GROUPS and the table)' : `docs/deploy.md:${at} (${group.label})`;
    return `  ${name}: ${problem}\n      see: ${where}`;
  });
  return [
    `preflight:lane:native: ${bad.length} of ${total} tools are not ready (${bad.map((r) => r.name).join(', ')}).`,
    `Fetch them with: corepack pnpm tools:fetch   (what it downloads: docs/deploy.md, "${WINDOWS_TOOLS_HEADING.replace('### ', '')}"), then run this again:`,
    ...lines,
    'No suite was run: the native gate never skips a missing tool, it fails.',
  ].join('\n');
}

/**
 * The stage. `deps`: `platform`, `deployText`, `suites`; `checkTools()` resolving with `{ results, where }`; `removeReport(file)`;
 * `checkNeeds()` resolving with the exit code of `tools:pe-needs` (it prints its own lines), `runVitest(args, env)` (`env`: what the run adds to its environment, `LANE_RUN_ENV`) and `checkReport(file, extraArgs)` resolving with exit codes; `reportExists(file)`; `log(line)` and `err(line)`.
 * On Linux also `bundledDir` (`bundledFolder`, or undefined), `folderExists(dir)` and `checkFloor(dir)` (the exit code of `elf-needs`); there `checkNeeds` is not asked. Resolves with the exit code.
 */
export function runNativeLane(deps) {
  if (deps.platform === 'linux') return runBundledLane(deps);
  if (deps.platform !== 'win32') {
    deps.log('preflight:lane:native: neither Windows nor Linux, nothing to do (the real-tool lane of the Linux image is `corepack pnpm preflight:lane`)');
    return Promise.resolve(0);
  }
  return runWindowsLane(deps);
}

/**
 * The Windows mode (Task 197): the program imports, the tools, then the suites and the report. (It stays above the Linux mode in this file: the pin of scripts/pe-needs.test.mjs
 * compares where `await deps.checkNeeds()` and `await deps.checkTools()` first appear.)
 */
async function runWindowsLane(deps) {
  const { log, err } = deps;
  if ((await deps.checkNeeds()) !== 0) {
    err('preflight:lane:native: a bundled program would start only on a PC that happens to have the DLLs named above (corepack pnpm tools:pe-needs says which, from the import tables of the fetched programs; the one command for each tool is in the lines above). Run it, then run this again.');
    log('preflight:lane:native FAILED with exit 1');
    return 1;
  }
  const { results, where } = await deps.checkTools();
  const bad = results.filter((r) => !r.ok);
  printLines(results.filter((r) => r.ok), where); // what is wrong is in the one message below, not twice
  if (bad.length > 0) {
    err(missingToolsMessage(bad, deps.deployText, results.length));
    log('preflight:lane:native FAILED with exit 1');
    return 1;
  }
  // Hugin's installer did not unpack (its tools are `skipped`): its suites may skip, with that reason only; every other skip is judged as always.
  const noHugin = results.some((r) => r.skipped !== undefined);
  if (noHugin) log('preflight:lane:native: Hugin did not unpack on the last tools:fetch, so its four suites are allowed to skip (and only they, and only for that); see the skipped lines above');
  await deps.removeReport(REPORT); // the report of an earlier run must not pass for this one's
  const vitest = await deps.runVitest(vitestArgs(deps.suites), LANE_RUN_ENV);
  if (!(await deps.reportExists(REPORT))) {
    err(`preflight:lane:native: vitest ended ${vitest} and wrote no JUnit report (${REPORT})`);
    log('preflight:lane:native FAILED with exit 1');
    return 1;
  }
  const skips = await deps.checkReport(REPORT, noHugin ? [HUGIN_ALLOWANCE] : []);
  const code = vitest === 0 && skips === 0 ? 0 : 1;
  log(code === 0 ? 'preflight:lane:native PASSED' : `preflight:lane:native FAILED with exit ${code} (vitest ${vitest}, report check ${skips})`);
  return code;
}

/**
 * The Linux mode (the Docker lane's second pass, design 6.10): the floor, the programs found inside the bundled folder with PATH empty, then the suites on the fetched copies. See the
 * top of this file for the three steps; each one that fails ends the mode with exit 1 and says what is wrong.
 */
async function runBundledLane(deps) {
  const { log, err } = deps;
  const folder = deps.bundledDir;
  const fail = (message) => {
    err(message);
    log('preflight:lane:native FAILED with exit 1');
    return 1;
  };
  if (folder === undefined || folder === '') {
    return fail('preflight:lane:native on Linux runs against a bundled folder, and AIM_BUNDLED_TOOLS_DIR is set to nothing, which names no folder of fetched tools: unset it to use vendor/tools/linux-<arch> of the checkout, or name the folder (the lane image keeps its own in /opt/aim-tools/linux-<arch>).');
  }
  if (!(await deps.folderExists(folder))) {
    return fail(`preflight:lane:native: the bundled folder ${folder} is not there: fetch the Linux tools first with corepack pnpm tools:fetch (it puts them in vendor/tools/linux-<arch> of the checkout, where this looks when AIM_BUNDLED_TOOLS_DIR is not set). The native gate never skips a tool, it fails.`);
  }
  if ((await deps.checkFloor(folder)) !== 0) {
    return fail(`preflight:lane:native: a fetched program asks more of the system than the Linux floor (glibc 2.36): corepack pnpm tools:elf-needs ${folder} says which, and what it asks. The suites were not run.`);
  }
  const { results, where } = await deps.checkTools();
  const bad = results.filter((r) => !r.ok);
  printLines(results.filter((r) => r.ok), where); // what is wrong is in the one message below, not twice
  if (bad.length > 0) return fail(bundleProblemsMessage(bad, folder, results.length));
  await deps.removeReport(REPORT_BUNDLED);
  const vitest = await deps.runVitest(vitestArgs(deps.suites, REPORT_BUNDLED), { ...LANE_RUN_ENV, AIM_BUNDLED_TOOLS_DIR: folder });
  if (!(await deps.reportExists(REPORT_BUNDLED))) return fail(`preflight:lane:native: vitest ended ${vitest} and wrote no JUnit report (${REPORT_BUNDLED})`);
  const skips = await deps.checkReport(REPORT_BUNDLED, []);
  const code = vitest === 0 && skips === 0 ? 0 : 1;
  log(code === 0 ? 'preflight:lane:native PASSED' : `preflight:lane:native FAILED with exit ${code} (vitest ${vitest}, report check ${skips})`);
  return code;
}

/** Runs `file args` in the repo, with `extraEnv` added to the environment and the terminal for its output; resolves with its exit code (1 if it could not start). */
function runHere(file, args, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { cwd: ROOT, env: { ...process.env, ...extraEnv }, stdio: 'inherit' });
    child.on('error', (e) => {
      console.error(`${file} could not start: ${e.message}`);
      resolve(1);
    });
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

async function main() {
  await mkdir(path.join(ROOT, 'results'), { recursive: true });
  const dockerfile = await readFile(path.join(ROOT, 'Dockerfile'), 'utf8');
  const requirements = await readFile(path.join(ROOT, 'scripts', 'ascmhl-requirements.txt'), 'utf8');
  const linux = process.platform === 'linux';
  const bundledDir = bundledFolder({ env: process.env, root: ROOT, arch: process.arch });
  const pins = pinsOf(dockerfile, requirements);
  return runNativeLane({
    platform: process.platform,
    bundledDir,
    folderExists: (folder) => Promise.resolve(existsSync(folder) && statSync(folder).isDirectory()),
    deployText: await readFile(path.join(ROOT, 'docs', 'deploy.md'), 'utf8'),
    suites: LANE_SUITES,
    checkNeeds: () => runHere(process.execPath, [path.join(ROOT, 'scripts', 'pe-needs.mjs')]),
    checkFloor: (folder) => runHere(process.execPath, [path.join(ROOT, 'scripts', 'elf-needs.mjs'), folder]),
    checkTools: async () => (linux ? checkToolsInBundle(probesForHost(pins, process.platform), await bundleDeps(bundledDir)) : checkToolsOnHost(probesForHost(pins, process.platform), await hostDeps())),
    removeReport: (file) => rm(path.join(ROOT, file), { force: true }),
    runVitest: (args, env) => runHere(process.execPath, [path.join(ROOT, 'node_modules', 'vitest', 'vitest.mjs'), ...args], env),
    reportExists: (file) => Promise.resolve(existsSync(path.join(ROOT, file))),
    checkReport: (file, extra) => runHere(process.execPath, [path.join(ROOT, 'scripts', 'junit-skips.mjs'), '--lane', ...(linux ? [] : ['--allow=windows']), ...extra, path.join(ROOT, file)]),
    log: (line) => console.log(line),
    err: (line) => console.error(line),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main().catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  });
}
