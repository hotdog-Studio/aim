#!/usr/bin/env node
// The native real-tool gate (Task 197, design 7, D66, D68): the worker's real-tool suites (scripts/lane-suites.mjs, the same list Jenkins'
// "Run Real-Tool Tests" stage and `preflight:lane` run in the Linux lane image) run on THIS Windows machine, against the tools `corepack pnpm tools:fetch` put in
// vendor/tools (D75; the table is docs/deploy.md, "Tools on Windows"), or that are already in AIM's tools folder or on PATH. It is part of `preflight` on Windows and does nothing elsewhere:
//
//   corepack pnpm preflight:lane:native
//
// What makes it a gate and not a skip, as the Linux lane is (R534):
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
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { checkToolsOnHost, hostDeps, pinsOf, printLines } from './assert-lane-tools.mjs';
import { groupOfTool, probesForHost, WINDOWS_TOOLS_HEADING, windowsDocsLine } from './lane-tools.mjs';
import { LANE_HOOK_TIMEOUT_MS, LANE_RUN_ENV, LANE_SUITES } from './lane-suites.mjs';

// An upper-case drive letter: vitest names its projects' files by the path it was started from, and the repo's own scripts are run from one.
const ROOT = path.join(import.meta.dirname, '..').replace(/^[a-z]:/, (drive) => drive.toUpperCase());

/** The report, relative to the repo root (the Linux lane's is results/vitest-lane/test-results.xml). */
export const REPORT = 'results/vitest-lane-native/test-results.xml';

/** The junit-skips option that lets the Hugin suites skip (scripts/lane-suites.mjs, HUGIN_SUITES). */
export const HUGIN_ALLOWANCE = '--allow=windows-no-hugin';

/**
 * The arguments of `vitest` for the lane `suites`: the worker project only, a suite list that matches nothing is an error, a JUnit report at REPORT (the command line's path wins
 * over vitest.config.ts's, with CI set or not) and the lane's hook time-out (LANE_HOOK_TIMEOUT_MS: a hook here builds fixtures with real programs).
 */
export function vitestArgs(suites) {
  return ['run', '--project', 'worker', ...suites, '--passWithNoTests=false', '--reporter=default', '--reporter=junit', `--outputFile.junit=${REPORT}`, `--hookTimeout=${LANE_HOOK_TIMEOUT_MS}`];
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
 * `checkNeeds()` resolving with the exit code of `tools:pe-needs` (it prints its own lines), `runVitest(args, env)` (`env`: what the run adds to its environment, `LANE_RUN_ENV`) and `checkReport(file, extraArgs)` resolving with exit codes; `reportExists(file)`; `log(line)` and `err(line)`. Resolves with
 * the exit code.
 */
export async function runNativeLane(deps) {
  const { log, err } = deps;
  if (deps.platform !== 'win32') {
    log('preflight:lane:native: not Windows, nothing to do (the real-tool lane of the Linux image is `corepack pnpm preflight:lane`)');
    return 0;
  }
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
  return runNativeLane({
    platform: process.platform,
    deployText: await readFile(path.join(ROOT, 'docs', 'deploy.md'), 'utf8'),
    suites: LANE_SUITES,
    checkNeeds: () => runHere(process.execPath, [path.join(ROOT, 'scripts', 'pe-needs.mjs')]),
    checkTools: async () => checkToolsOnHost(probesForHost(pinsOf(dockerfile, requirements), process.platform), await hostDeps()),
    removeReport: (file) => rm(path.join(ROOT, file), { force: true }),
    runVitest: (args, env) => runHere(process.execPath, [path.join(ROOT, 'node_modules', 'vitest', 'vitest.mjs'), ...args], env),
    reportExists: (file) => Promise.resolve(existsSync(path.join(ROOT, file))),
    checkReport: (file, extra) => runHere(process.execPath, [path.join(ROOT, 'scripts', 'junit-skips.mjs'), '--lane', '--allow=windows', ...extra, path.join(ROOT, file)]),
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
