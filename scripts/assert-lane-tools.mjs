#!/usr/bin/env node
// The real-tool lane's loud assert (Task 171, R534): asks every tool of scripts/lane-tools.mjs whether it answers, before a
// single suite starts. The suites skip themselves when a binary is missing (right on a developer's machine); on CI a missing tool is
// a red build, so the lane runs this first. It lists EVERY tool that failed, not the first, and exits 1; with all of them answering
// it exits 0.
//
//   node scripts/assert-lane-tools.mjs        # in the lane image (the repo's Dockerfile holds the pins)
//   node scripts/assert-lane-tools.mjs --host # on this machine (Windows, Task 197): each tool is found the way AIM finds it
//   AIM_BUNDLED_TOOLS_DIR=<folder> node scripts/assert-lane-tools.mjs --bundled   # Linux (Task 230d): the programs the manifest carries for this machine are found INSIDE that folder with PATH empty
//
// `--host` asks the worker's own resolver (apps/worker/src/tools.ts: the tools folder, its subfolders and their bin, then what ships with AIM (the
// Immich CLI package, and the programs `corepack pnpm tools:fetch` put in vendor/tools), then PATH; PATHEXT on Windows; never a .cmd) where every tool is, and runs it by that absolute path, so a tool the check finds is a
// tool the product finds. The Immich CLI is the one that ships with AIM (a dependency of the worker, D74): no install step, and it wins over a
// global copy on PATH; it and npm's .cmd shim of one in the tools folder are started the way the exporter starts them (AIM's Node on the
// package's entry). A line shows where each was found.
import console from 'node:console';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL, URL } from 'node:url';
import { exitWords } from './exit-words.mjs';
import { ascmhlVersion, dockerfilePin, probesFor, probesForHost } from './lane-tools.mjs';
import { runner } from './run.mjs';
import { loadManifest, platformKey, readFetchState, toolsOf, unavailableOnHost, vendorToolsDir } from './tools-manifest.mjs';

const ROOT = path.join(import.meta.dirname, '..');
/** A tool that has to answer with its help or version exits 0; hugin_executor's help exits 255 (it wants a project). */
const OK_EXITS = new Set([0, 255]);
/** How long `--host` waits for one tool's answer before ending it: a first start can be slow (an antivirus scan), a hung tool must not hang the gate. */
export const PROBE_TIMEOUT_MS = 30_000;

/** The pins the probes compare against, from the repo's Dockerfile and scripts/ascmhl-requirements.txt. */
export function pinsOf(dockerfile, requirements) {
  return {
    rclone: dockerfilePin(dockerfile, 'RCLONE_VERSION'),
    restic: dockerfilePin(dockerfile, 'RESTIC_VERSION'),
    dnglab: dockerfilePin(dockerfile, 'DNGLAB_VERSION'),
    immich: dockerfilePin(dockerfile, 'IMMICH_CLI_VERSION'),
    ascmhl: ascmhlVersion(requirements),
  };
}

/**
 * Runs every probe through `runSync(cmd, args)` (spawnSync's result shape); returns one `{ name, ok, problem }` per probe. A tool that
 * cannot start (not on PATH), exits with another code, or answers something else than its probe expects is a problem.
 */
export function checkTools(probes, runSync) {
  return probes.map(({ name, cmd, args, expect }) => {
    const res = runSync(cmd, args);
    if (res.error !== undefined && res.error !== null) {
      if (res.error.code === 'ETIMEDOUT') return { name, ok: false, problem: `did not answer in time and was ended (${PROBE_TIMEOUT_MS / 1000} s)` };
      return { name, ok: false, problem: res.error.problem ?? `not found or cannot start (${res.error.code ?? res.error.message})` };
    }
    if (!OK_EXITS.has(res.status)) {
      const how = res.status ?? 'by ' + String(res.signal);
      const words = exitWords(res.status); // 0xC0000135: the loader could not find a DLL the program needs (w3vcrt); the number stays
      return { name, ok: false, problem: words === undefined ? `exited ${how}` : `exited ${how}: ${words}` };
    }
    const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
    if (expect !== undefined && !expect(out)) {
      return { name, ok: false, problem: `answered something else than expected: ${out.trim().split('\n')[0]?.slice(0, 120) ?? ''}` };
    }
    return { name, ok: true, problem: undefined };
  });
}

/** What `--host` says of a tool that is nowhere: where it looked, and the one command that fetches it. */
const MISSING_HOST = 'not found in the tools folder, the bundled tools or on PATH (run corepack pnpm tools:fetch)';

/** A `spawnSync`-shaped failure that carries its own wording. */
const failure = (problem, code) => ({ error: Object.assign(new Error(problem), { code, problem }), status: null, stdout: '', stderr: '' });

/**
 * checkTools for this machine: every probe's tool is looked up with `resolve(name)` (the worker's resolveTool, or a resolver of the
 * tests), then run by the path it was found at through `runSync(file, args)`. A `.cmd` shim is never run, except npm's shim of the Immich
 * CLI, which `cliCommandFor` (the exporter's own decision) turns into AIM's Node on the package's entry. Resolves with the results and
 * `where`: tool name to the path it was found at. `unavailable` maps the programs of a tool that did not unpack (Hugin) to the reason: such a program
 * that is NOT found is skipped (`{ ok: true, skipped: <reason> }`, never run) and one that is found is checked like any other. `envFor(tool)` (optional) is the environment to start that
 * tool in (a fetched set's own library and program folders, `withRunSettings`), or undefined for the process's own; it is `runSync`'s third argument.
 */
export async function checkToolsOnHost(probes, { resolve, cliCommandFor, runSync, envFor, unavailable = new Map() }) {
  const found = new Map(await Promise.all(probes.map(async ({ cmd }) => [cmd, await resolve(cmd)])));
  const skipped = new Map(probes.filter(({ cmd }) => found.get(cmd) === undefined && unavailable.has(cmd)).map(({ name, cmd }) => [name, unavailable.get(cmd)]));
  const asked = checkTools(probes.filter(({ name }) => !skipped.has(name)), (cmd, args) => {
    const tool = found.get(cmd);
    if (tool === undefined) return failure(MISSING_HOST, 'ENOENT');
    // The Immich CLI that ships with AIM is a package, not a program: its path is the JavaScript entry (the exporter starts AIM's Node on it).
    if (tool.runnable && tool.entry !== true) return runSync(tool.path, args, envFor?.(tool));
    const command = tool.name === 'immich' ? cliCommandFor(tool) : undefined;
    if (command === undefined) return failure(`${tool.path} is a .cmd shim AIM cannot run: install the program itself or put its .exe in the tools folder`, 'EACCES');
    if ('problem' in command) return failure(command.problem, 'EACCES');
    return runSync(command.cmd, [...command.lead, ...args]);
  });
  const results = probes.map(({ name }) => (skipped.has(name) ? { name, ok: true, problem: undefined, skipped: skipped.get(name) } : asked.find((r) => r.name === name)));
  return { results, where: new Map([...found].flatMap(([name, tool]) => (tool === undefined ? [] : [[name, tool.path]]))) };
}

/** `runSync` (scripts/run.mjs) as the probes use it: output piped, no input, ended after PROBE_TIMEOUT_MS. */
export const probeRunner = (runSync) => (file, args, env) => runSync(file, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: PROBE_TIMEOUT_MS, ...(env === undefined ? {} : { env }) });

/** The seams of `--host`, loaded when it is asked for only: the worker's resolver and the Immich exporter's command decision (type-stripped .ts). */
export async function hostDeps(env = process.env, makeRunner = runner) {
  const tools = await import(new URL('../apps/worker/src/tools.ts', import.meta.url).href);
  const immich = await import(new URL('../apps/worker/src/exporters/immich-cli.ts', import.meta.url).href);
  const { runSync } = makeRunner(ROOT, env);
  const manifest = loadManifest();
  const key = platformKey(process.platform, process.arch);
  const unavailable = unavailableOnHost(readFetchState(vendorToolsDir(ROOT, key)), manifest, key);
  return { resolve: tools.resolveTool, cliCommandFor: immich.cliCommandFor, runSync: probeRunner(runSync), envFor: (tool) => (tool.run === undefined ? undefined : tools.withRunSettings(env, tool.run)), unavailable };
}

/** The programs the manifest carries for `key` (the names its tools provide): what a bundled folder of that key must hold. */
export function bundledProgramNames(manifest, key) {
  return new Set(Object.values(toolsOf(manifest, key)).flatMap((tool) => tool.provides));
}

/** Whether `file` is a file inside `folder` (both as given: the comparison is of text). */
function isInside(folder, file) {
  const relative = path.relative(folder, file);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** `file` with every link followed (`realpathSync`); a path that is not there is returned as it is (the resolver only answers with files that are). */
function realPathOf(file) {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}

/**
 * checkTools for the Linux mode of the native gate (Task 230d, design 6.10): every program the manifest carries for this machine (`provided`) is asked of the worker's resolver
 * `resolveBundled` (built with `PATH` empty and `folder` as the bundled folder, so the machine's own copies cannot answer), must be found INSIDE `folder` (where the file REALLY is:
 * a fetched link to `/usr/bin/nona` is the image's own copy and is refused, saying where it really is), and is run by that path (with its own run settings, `envFor`) and held to its pin.
 * `realPath(file)` is the seam for the real path (default `realpathSync`). The other probes (heif-enc, the ASC MHL tools and the Immich CLI: the lane makes or installs them itself) are
 * asked of `resolveMachine` as on any host. Resolves with `{ results, where }` as `checkToolsOnHost` does, each result also saying its `source`: `bundled` or `machine`.
 */
export async function checkToolsInBundle(probes, { folder, provided, resolveBundled, resolveMachine, cliCommandFor, runSync, envFor, realPath = realPathOf }) {
  const own = probes.filter(({ cmd }) => provided.has(cmd));
  const bundled = await checkToolsOnHost(own, { resolve: resolveBundled, cliCommandFor, runSync, envFor });
  const machine = await checkToolsOnHost(probes.filter(({ cmd }) => !provided.has(cmd)), { resolve: resolveMachine, cliCommandFor, runSync, envFor });
  const judged = (probe) => {
    const result = bundled.results.find((r) => r.name === probe.name);
    const at = bundled.where.get(probe.cmd);
    if (at === undefined) return { name: probe.name, ok: false, problem: `not found in ${folder} with PATH empty (the manifest carries it for this machine; fetch it there)`, source: 'bundled' };
    const really = realPath(at);
    if (!isInside(realPath(folder), really)) {
      const where = really === at ? '' : `, which really is ${really}`;
      return { name: probe.name, ok: false, problem: `resolved to ${at}${where}, outside ${folder}`, source: 'bundled' };
    }
    return { ...result, source: 'bundled' };
  };
  const results = probes.map((probe) => (provided.has(probe.cmd) ? judged(probe) : { ...machine.results.find((r) => r.name === probe.name), source: 'machine' }));
  return { results, where: new Map([...bundled.where, ...machine.where]) };
}

/**
 * The seams of `--bundled` and of the Linux mode: the worker's resolver built with `PATH` empty and `folder` as its bundled folder (the question the mode asks), the machine's own
 * resolver for the programs the manifest does not carry, the Immich exporter's command decision and a runner that starts a fetched set's program with its run settings.
 */
export async function bundleDeps(folder, platform = process.platform, arch = process.arch, env = process.env, makeRunner = runner) {
  const tools = await import(new URL('../apps/worker/src/tools.ts', import.meta.url).href);
  const immich = await import(new URL('../apps/worker/src/exporters/immich-cli.ts', import.meta.url).href);
  const { runSync } = makeRunner(ROOT, env);
  const resolver = tools.createToolResolver({ platform: 'linux', env: { PATH: '' }, toolsDir: undefined, bundledDir: () => folder });
  return {
    folder,
    provided: bundledProgramNames(loadManifest(), platformKey(platform, arch)),
    resolveBundled: resolver.resolve,
    resolveMachine: tools.resolveTool,
    cliCommandFor: immich.cliCommandFor,
    runSync: probeRunner(runSync),
    envFor: (tool) => (tool.run === undefined ? undefined : tools.withRunSettings(env, tool.run)),
  };
}

/** Prints one line per tool: where it was found (`--host`), or what is wrong with it. */
export function printLines(results, where) {
  for (const r of results) {
    const found = where?.get(r.name);
    const at = found === undefined ? '' : `  ${found}`;
    const note = r.source === 'machine' ? "  (the machine's: the manifest does not carry it for this key)" : '';
    if (r.skipped !== undefined) console.log(`skipped  ${r.name}: ${r.skipped}`);
    else console.log(r.ok ? `ok       ${r.name}${at}${note}` : `MISSING  ${r.name}: ${r.problem}`);
  }
}

/** Prints the lines and the summary; returns the exit code. */
export function report(results, where) {
  printLines(results, where);
  const bad = results.filter((r) => !r.ok);
  if (bad.length > 0) {
    console.error(
      `assert-lane-tools: ${bad.length} of ${results.length} tools failed (${bad.map((r) => r.name).join(', ')}): the real-tool lane never skips a tool, it fails`,
    );
    return 1;
  }
  const skipped = results.filter((r) => r.skipped !== undefined);
  const answering = results.length - skipped.length;
  console.log(skipped.length === 0 ? `assert-lane-tools: all ${results.length} tools answer` : `assert-lane-tools: ${answering} tools answer, ${skipped.length} skipped (${skipped.map((r) => r.name).join(', ')}): the last tools:fetch could not unpack them`);
  return 0;
}

async function main(argv) {
  const dockerfile = readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  const requirements = readFileSync(path.join(ROOT, 'scripts', 'ascmhl-requirements.txt'), 'utf8');
  const pins = pinsOf(dockerfile, requirements);
  if (argv.includes('--bundled')) {
    const folder = process.env.AIM_BUNDLED_TOOLS_DIR;
    if (folder === undefined || folder === '') {
      console.error('assert-lane-tools --bundled: AIM_BUNDLED_TOOLS_DIR names the folder of fetched tools to ask, and it is not set');
      return 2;
    }
    const { results, where } = await checkToolsInBundle(probesForHost(pins, process.platform), await bundleDeps(path.resolve(folder)));
    return report(results, where);
  }
  if (argv.includes('--host')) {
    const { results, where } = await checkToolsOnHost(probesForHost(pins, process.platform), await hostDeps());
    return report(results, where);
  }
  const { runSync } = runner(ROOT, process.env);
  return report(checkTools(probesFor(pins), (cmd, args) => runSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
