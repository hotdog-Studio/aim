#!/usr/bin/env node
// Proves the programs inside the Linux AppImage run on clean systems other than the one it was built on.
//
//   node scripts/appimage-anywhere.mjs --appimage <file> --arch x64|arm64
//
// The AppImage is extracted ONCE, in a container of the build image (scripts/appimage-image.mjs), into a fresh Docker volume: a volume keeps the links and modes of the tree on Windows. The
// container also writes the check program (scripts/appimage-anywhere-check.mjs, built here with the worker's own bundler options) into the extracted `worker/dist`, beside `main.mjs`, so the
// packages and the bundled tools folder resolve exactly as they do for the worker. Then, for each image of ANYWHERE_IMAGES, a container of that image (no network, an ordinary user, no
// capability, an empty HOME, the volume read-only) runs AIM's own Node from the extracted app on the check program. The check asks (Node's version, the three native modules, each
// program of `shipped-programs.txt` through the worker's resolver, ExifTool on the shipped Perl) and prints one JSON document; the VERDICT is made here, on the host, by the real-tool
// lane's own probes (`probesForBundle` of scripts/lane-tools.mjs and `checkTools` of scripts/assert-lane-tools.mjs), so the lane and this proof agree by construction.
//
// Electron itself is not run here: it needs the desktop's libraries (scripts/preflight-app.mjs runs it). Nothing is pulled (`--pull never`): an image that is not here ends the run at once,
// naming the one `docker pull` that fixes it. Every image runs even after a failure, one line each; the exit code is 1 when any failed, 2 for a bad command line. The volume and
// every container are removed in every outcome (a red run, an exception, a stop signal). Everything that touches the system is injected (`deps`), so scripts/appimage-anywhere.test.mjs
// drives it with a fake Docker.
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import console from 'node:console';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL, URL } from 'node:url';
import { checkTools, PROBE_TIMEOUT_MS, pinsOf } from './assert-lane-tools.mjs';
import { UBUNTU_IMAGE } from './appimage-image.mjs';
import { removeOnSignal } from './lane-run.mjs';
import { probesForBundle } from './lane-tools.mjs';
import { runner } from './run.mjs';
import { loadManifest, nodeOf, toolsOf } from './tools-manifest.mjs';

const ROOT = path.join(import.meta.dirname, '..');

/**
 * The images the programs must run on, by tag and digest (the multi-arch index digests, read with `docker pull` on 2026-12-23; an arm64 run adds `--platform linux/arm64`). The floor is
 * Ubuntu 22.04: every image is that old or newer. A digest changes only when someone reads and records a newer one.
 */
export const ANYWHERE_IMAGES = {
  x64: [
    UBUNTU_IMAGE,
    'ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09',
    'debian:12@sha256:b67460dbc208490b4a9bc304fbf64bdbba683ac535343686e2fe5639eeffd9e6',
    'debian:13@sha256:db311a288aef4e4e0a3c2c1de9a948150774c7a16ac449fc117c899faff8902c',
    'fedora:latest@sha256:a7d72ba2745b100a3351087472e5ee7b2450af7cf331e7673007e3817612839c',
    'archlinux:latest@sha256:ff915a70e9b20e35d4bd0b596df4d5955ad252c3df03b9fcc8f71890ea5ae334',
  ],
  arm64: [
    UBUNTU_IMAGE,
    'debian:12@sha256:b67460dbc208490b4a9bc304fbf64bdbba683ac535343686e2fe5639eeffd9e6',
    'fedora:latest@sha256:a7d72ba2745b100a3351087472e5ee7b2450af7cf331e7673007e3817612839c',
  ],
};

/** The architectures the AppImage is built for. */
const ARCHES = Object.keys(ANYWHERE_IMAGES);

/** `{ tag, digest }` of an image written `<tag>@<digest>`: the words name the tag, the verdict line also names the digest. */
export function imageWords(image) {
  const [tag, digest] = image.split('@');
  return { tag, digest };
}

/** The picture's date ExifTool writes and must read back. */
export const EXIF_DATE = '2026:10:23 14:30:12';

/** What the loader of a system says when a program needs a library the system lacks. */
export const LOADER_ERROR = 'error while loading shared libraries';

/** The native modules the check loads, in the order the document lists them. */
const MODULES = ['better-sqlite3', 'sharp', '@node-rs/argon2'];

/** The file name of the check program, and where the volume is mounted in each container. */
export const CHECK_FILE = 'aim-anywhere-check.mjs';
const MOUNT = '/aim';
/** The server folder of the extracted app: `Node`, the worker, the web and the tools are below it. */
export const APP_DIR = `${MOUNT}/squashfs-root/resources/aim`;

/** The most a container's output may be before the host stops reading it: far above any document of the check (spawnSync's own default is 1 MiB). */
export const MAX_BUFFER = 16 * 1024 * 1024;

const EXTRACT_TIMEOUT_MS = 900_000;
const RUN_TIMEOUT_MS = 900_000;

/** The user the images run as: an ordinary one, as a person's desktop session is. */
const USER = '1000:1000';

/**
 * What the lane has no probe for: `nona` is the program Hugin's `hugin_executor` starts (the manifest lists it beside the nine it provides), so a set that lost its libraries would pass the
 * lane's nine and fail the first panorama. It has no version command; its help only has to start and print its own name (the exit rule of the lane: 0, or 255).
 */
export const EXTRA_PROBES = [{ name: 'nona', cmd: 'nona', args: ['-h'], expect: (out) => out.includes('nona') }];

/** The probes asked of each image: the lane's own for a bundled folder of Linux programs, then the extra ones. `pins` is `pinsOf(Dockerfile, requirements)`. */
export const probesForAnywhere = (pins) => [...probesForBundle(pins, 'linux'), ...EXTRA_PROBES];

/** The spec the check program gets: what to ask, with no judgement (the `expect` functions stay here). */
export function specOf({ probes, jpeg, date = EXIF_DATE, timeoutMs = PROBE_TIMEOUT_MS }) {
  return { probes: probes.map(({ name, cmd, args }) => ({ name, cmd, args })), timeoutMs, date, jpeg: jpeg.toString('base64') };
}

/** The spec as the one argument of the check program: base64 of a JSON document (no quote or backslash for any shell to read). */
export const encodeSpec = (spec) => Buffer.from(JSON.stringify(spec)).toString('base64');

const platformArgs = (arch) => (arch === 'arm64' ? ['--platform', 'linux/arm64'] : []);

/** The names of the volume and the containers of one run: made from `id`, so a stop signal can remove them without knowing how far the run got. */
export function containerNames(arch, id, count = ANYWHERE_IMAGES[arch].length) {
  const volume = `aim-anywhere-${arch}-${id}`;
  return { volume, extract: `${volume}-extract`, runs: Array.from({ length: count }, (_, index) => `${volume}-${index}`) };
}

/** The shell script of the extraction container, run with `sh -c`: copies the AppImage in, extracts it, puts the check program beside the worker's main.mjs and opens the tree for reading. */
function extractionScript(file) {
  const dist = `${APP_DIR}/worker/dist`;
  return [
    'set -eu',
    `cd ${MOUNT}`,
    `cp /in/${file} app.AppImage`,
    'chmod 755 app.AppImage',
    './app.AppImage --appimage-extract >/dev/null',
    `test -f ${dist}/main.mjs`,
    `cp /check/${CHECK_FILE} ${dist}/${CHECK_FILE}`,
    'rm -f app.AppImage',
    `chmod -R a+rX ${MOUNT}/squashfs-root`,
    '',
  ].join('\n');
}

/**
 * The arguments of `docker run` for the extraction: one container of the build image, removed at its end, no network, nothing pulled. It mounts the fresh volume, the AppImage's own folder
 * and the folder of the check program, the last two read-only, and nothing else. The extraction needs no FUSE (`--appimage-extract` reads the file itself).
 */
export function extractionArgs({ arch, volume, name, appImage, checkDir }) {
  return [
    'run', '--rm', '--pull', 'never', '--network', 'none', '--name', name, ...platformArgs(arch),
    '--mount', `type=volume,src=${volume},dst=${MOUNT}`,
    '--mount', `type=bind,src=${path.dirname(appImage)},dst=/in,readonly`,
    '--mount', `type=bind,src=${checkDir},dst=/check,readonly`,
    UBUNTU_IMAGE, 'sh', '-c', extractionScript(path.basename(appImage)),
  ];
}

/**
 * The arguments of `docker run` for one image: removed at its end, no network, nothing pulled, an ordinary user with no capability and no new privileges, an empty HOME and a /tmp of
 * their own (memory), and the extracted tree read-only: nothing else of the host. The program is AIM's own Node from the tree, running the check program with `spec`.
 */
export function imageRunArgs({ arch, image, volume, name, spec }) {
  return [
    'run', '--rm', '--pull', 'never', '--network', 'none', '--name', name, ...platformArgs(arch),
    '--user', USER, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '1024',
    '--tmpfs', '/home/aim:rw,noexec,nosuid,nodev,uid=1000,gid=1000,mode=0700,size=64m',
    '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,mode=1777,size=64m',
    '--env', 'HOME=/home/aim',
    '--mount', `type=volume,src=${volume},dst=${MOUNT},readonly`,
    image, `${APP_DIR}/node/bin/node`, `${APP_DIR}/worker/dist/${CHECK_FILE}`, spec,
  ];
}

/** The `docker` commands that remove what a run made: the containers `names`, then the volume. */
export function removalCommands({ volume, names }) {
  return [...names.map((name) => ['rm', '-f', name]), ['volume', 'rm', '-f', volume]];
}

/** The first thing wrong with the options, as a sentence naming the option, or undefined. `isFile(path)` says whether the AppImage is there. */
export function optionProblem({ arch, appimage }, isFile) {
  if (!ARCHES.includes(arch)) return `--arch must be ${ARCHES.join(' or ')} (got '${arch}')`;
  if (typeof appimage !== 'string' || !isFile(appimage)) return `--appimage ${appimage} is not a file`;
  if (path.dirname(appimage).includes(',')) return `--appimage ${appimage} is in a folder whose path holds a comma, which a docker --mount option cannot carry: copy it elsewhere`;
  if (!/^[\w.+-]+$/.test(path.basename(appimage))) return `--appimage ${appimage}: the file name may hold letters, digits and . _ + - only`;
  return undefined;
}

const OPTION_NAMES = new Set(['--appimage', '--arch']);

/** The options of a command line: `{ options: { appimage, arch } }` (`appimage` resolved against `cwd`) or `{ error }`. Nothing starts on a wrong value. */
export function parseArgs(argv, cwd = process.cwd(), isFile = (file) => existsSync(file) && statSync(file).isFile()) {
  const given = {};
  for (let at = 0; at < argv.length; at += 2) {
    const option = argv[at];
    if (!OPTION_NAMES.has(option)) return { error: `unknown option ${option}` };
    if (argv[at + 1] === undefined) return { error: `${option} needs a value` };
    if (argv[at + 1].startsWith('--')) return { error: `${option} needs a value, not the option ${argv[at + 1]}` };
    given[option.slice(2)] = argv[at + 1];
  }
  for (const required of ['appimage', 'arch']) if (given[required] === undefined) return { error: `--${required} is required` };
  const options = { appimage: path.resolve(cwd, given.appimage), arch: given.arch };
  const problem = optionProblem(options, isFile);
  return problem === undefined ? { options } : { error: problem };
}

// ── The verdict ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** The first `count` non-empty lines of `text`. */
const firstLines = (text, count = 3) => String(text ?? '').split(/\r?\n/).filter((line) => line.trim() !== '').slice(0, count).join(' / ');

/** The document the check printed (its last line), or undefined when there is none or it does not parse. */
function parseReport(stdout) {
  const last = String(stdout ?? '').trim().split('\n').at(-1) ?? '';
  try {
    const report = JSON.parse(last);
    return typeof report?.node === 'string' ? report : undefined;
  } catch {
    return undefined;
  }
}

/** The one problem of a container that printed no document: docker's own failure, the loader's words about AIM's Node, or the first lines of what it did print. */
function noDocument({ status, stdout, stderr, error }) {
  if (error?.code === 'ENOBUFS') return `node: printed more than ${MAX_BUFFER / 1024 / 1024} MiB, which no document of the check is, so the output was cut and not read`;
  if (error?.code === 'ETIMEDOUT') return `node: the container did not finish in time and was ended (${error.code}: ${error.message})`;
  if (error !== undefined && error !== null) return `node: docker could not start (${error.code ?? 'error'}: ${error.message})`;
  const everything = `${stdout ?? ''}\n${stderr ?? ''}`;
  const loader = everything.split(/\r?\n/).find((line) => line.includes(LOADER_ERROR));
  if (loader !== undefined) return `node: AIM's own Node could not start: ${loader.trim().slice(0, 300)}`;
  const said = [['stdout', stdout], ['stderr', stderr]].map(([stream, text]) => (firstLines(text) === '' ? '' : ` ${stream}: ${firstLines(text)}`)).join('');
  const after = said === '' ? '' : `:${said}`;
  return `node: printed no document (exit ${status})${after}`;
}

/** What the module checks found wrong: each module of MODULES must be reported and ok (SQLite also answers 1). */
function moduleProblems(report) {
  return MODULES.flatMap((name) => {
    const found = (report.modules ?? []).find((module) => module.name === name);
    if (found === undefined) return [`${name}: the check did not report it`];
    if (found.status !== 'ok') return [`${name}: does not load (${found.error ?? 'no reason given'})`];
    if (name === 'better-sqlite3' && found.answer !== 1) return [`${name}: opened a database, which answered ${found.answer} to SELECT 1`];
    return [];
  });
}

/** `checkTools`' verdict for what one program did, in the shape of `spawnSync`. */
function laneVerdict(probe, entry) {
  const error = entry.errorCode || entry.errorMessage ? Object.assign(new Error(entry.errorMessage ?? entry.errorCode), { code: entry.errorCode }) : undefined;
  const [verdict] = checkTools([probe], () => ({ status: entry.status, signal: entry.signal, stdout: entry.out ?? '', stderr: '', error }));
  return verdict.ok ? undefined : verdict.problem;
}

/** The problems of one probe's program: not found, found elsewhere than in the bundled folder, the loader's error, or the lane's own verdict. */
function programProblems(probe, entry) {
  if (entry === undefined) return [`${probe.name}: the check did not report it`];
  if (entry.state === 'missing') return [`${probe.name}: was not found in the bundled tools folder (it is listed as shipped, so PATH is never searched)`];
  if (entry.state !== 'answered') return [`${probe.name}: was found at ${entry.path} but cannot be started`];
  const problems = [];
  if (entry.via !== 'bundled') problems.push(`${probe.name}: was found via ${entry.via} at ${entry.path}, not in the bundled tools folder`);
  const loader = String(entry.out ?? '').split(/\r?\n/).find((line) => line.includes(LOADER_ERROR));
  const lane = loader === undefined ? laneVerdict(probe, entry) : undefined;
  if (loader !== undefined) problems.push(`${probe.name}: ${loader.trim().slice(0, 300)}`);
  if (lane !== undefined) problems.push(`${probe.name}: ${lane}`);
  return problems;
}

/** The problems of the programs the app lists as shipped: each needs a probe, and each probe is judged. */
function listedProblems(report, probes) {
  const shipped = report.shipped ?? [];
  if (report.folder === null || report.folder === undefined) return ['tools folder: none was found beside the worker (tools/linux-<arch> of the extracted app)'];
  if (shipped.length === 0) return ['shipped-programs.txt: lists no program (the file is missing or empty)'];
  return shipped.flatMap((name) => {
    const own = probes.filter((probe) => probe.cmd === name);
    if (own.length === 0) return [`${name}: is listed in shipped-programs.txt and has no probe to judge it by`];
    return own.flatMap((probe) => programProblems(probe, (report.programs ?? []).find((entry) => entry.name === probe.name)));
  });
}

/**
 * The app's own list against the manifest's: the programs the manifest ships for the key that the list does not name, and the names in the list the manifest does not ship (a list cut
 * short would otherwise be judged only on what it still holds). Said only when the app has a list at all (an empty one is already a problem of its own).
 */
function manifestProblems(report, expected) {
  const shipped = report.shipped ?? [];
  if (shipped.length === 0 || report.folder === null || report.folder === undefined) return [];
  return [
    ...expected.filter((name) => !shipped.includes(name)).map((name) => `${name}: the tools manifest ships it for this key and the app's shipped-programs.txt does not list it`),
    ...shipped.filter((name) => !expected.includes(name)).map((name) => `${name}: is listed in the app's shipped-programs.txt and the tools manifest does not ship it for this key`),
  ];
}

/** The programs the manifest ships for `key` (the provides and alsoChecks of every tool with `ships`, which the build writes into shipped-programs.txt) and the worker's fetched list `fetched`, once each, by code point. */
export function expectedShipped(manifest, key, fetched) {
  const names = Object.values(toolsOf(manifest, key)).filter((tool) => tool.ships === true).flatMap((tool) => [...tool.provides, ...(tool.alsoChecks ?? [])]);
  return [...new Set([...names, ...fetched])].toSorted((a, b) => (a < b ? -1 : Number(a > b)));
}

/** The problems of ExifTool's answer: it started, read back the date it wrote, and every one of its processes is the shipped Perl. */
function exiftoolProblems(report, date) {
  const answer = report.exiftool;
  if (answer === undefined) return ['exiftool: the check did not report it'];
  if (answer.state !== 'read') return [`exiftool: cannot start (${answer.error ?? 'no reason given'})`];
  const problems = [];
  if (answer.readBack !== date) problems.push(`exiftool: read back ${answer.readBack}, not the ${date} it wrote`);
  if ((answer.processes ?? []).length === 0) problems.push('exiftool: no ExifTool process was seen to ask which program it runs on');
  for (const { pid, exe } of answer.processes ?? []) {
    if (exe !== answer.perlReal) problems.push(`exiftool: process ${pid} runs ${exe}, not the shipped perl ${answer.perlReal}`);
  }
  return problems;
}

/**
 * The verdict on what one image's container gave (`result`: `{ status, stdout, stderr, error }`, spawnSync's shape): `{ problems, summary }`. Each problem is a sentence that starts with the program
 * or module it is about; none means the image passed, and `summary` says in words what was seen. `ctx`: `probes` (the lane's, with their `expect`), `expectedNode` (the manifest's version), `expectedShipped` (what the manifest ships for the key: `expectedShipped`), `date`.
 */
export function judgeImage(result, { probes, expectedNode, expectedShipped, date = EXIF_DATE }) {
  const report = parseReport(result.stdout);
  if (report === undefined) return { problems: [noDocument(result)], summary: '' };
  const problems = [
    ...(report.node === `v${expectedNode}` ? [] : [`node: is ${report.node}, not the v${expectedNode} the tools manifest pins`]),
    ...moduleProblems(report),
    ...listedProblems(report, probes),
    ...manifestProblems(report, expectedShipped),
    ...exiftoolProblems(report, date),
  ];
  const loaded = (report.modules ?? []).filter((module) => module.status === 'ok').length;
  const summary = `node ${report.node}, ${loaded} modules, ${(report.shipped ?? []).length} programs, ExifTool read ${report.exiftool?.readBack}`;
  return { problems, summary };
}

/** The one line an image prints: `ok` or `FAILED`, the image by tag and digest, and what was seen or every problem. */
export function imageLine(image, problems, summary) {
  return problems.length === 0 ? `ok      ${image}  ${summary}` : `FAILED  ${image}  ${problems.join('; ')}`;
}

// ── The check program's build ────────────────────────────────────────────────────────────────────────────────────────

/** The options of the worker's bundler that belong to the worker's own build, not to this one. */
const WORKER_ONLY = new Set(['entry', 'outDir', 'clean', 'onSuccess']);

/**
 * The bundler options of the check program: the worker's own (`config`: ES module, Node 24, `@aim/core` bundled in, the natives and ExifTool left external, the `require` banner) with this
 * program as the entry, its own folder, nothing cleaned, nothing copied afterwards, and no configuration file read.
 */
export function checkBuildOptions(config, { entry, outDir }) {
  const kept = Object.fromEntries(Object.entries(config).filter(([key]) => !WORKER_ONLY.has(key)));
  return { ...kept, entry: { [path.parse(CHECK_FILE).name]: entry }, outDir, clean: false, config: false, silent: true };
}

/** The bundler (tsup's `build`) of the worker's own installation: resolved from the worker's folder, where it is a dependency. */
export async function loadWorkerBuild(root) {
  const file = createRequire(path.join(root, 'apps', 'worker', 'package.json')).resolve('tsup');
  const tsup = await import(pathToFileURL(file).href);
  const build = tsup.build ?? tsup.default?.build;
  if (typeof build !== 'function') throw new Error(`${file} exports no build function`);
  return build;
}

/** The worker's bundler configuration (apps/worker/tsup.config.ts), as an object. */
export async function loadWorkerConfig(root) {
  const file = path.join(root, 'apps', 'worker', 'tsup.config.ts');
  const config = (await import(pathToFileURL(file).href)).default;
  if (typeof config !== 'object' || config === null || Array.isArray(config)) throw new Error(`${file} does not export one options object`);
  return config;
}

/** Builds the check program into `outDir` with the worker's bundler: resolves with `{ dir, file }`; throws when the bundler fails or makes no file. */
export async function buildCheckProgram({ root, outDir }, deps = {}) {
  const { loadBuild = loadWorkerBuild, loadConfig = loadWorkerConfig, exists = existsSync } = deps;
  const [build, config] = await Promise.all([loadBuild(root), loadConfig(root)]);
  await build(checkBuildOptions(config, { entry: path.join(root, 'scripts', 'appimage-anywhere-check.mjs'), outDir }));
  const file = path.join(outDir, CHECK_FILE);
  if (!exists(file)) throw new Error(`the bundler made no ${CHECK_FILE} in ${outDir}`);
  return { dir: outDir, file };
}

// ── The run ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The sentences, one per image that is not here, with the one command that fixes each. */
function missingImages(arch, runSync) {
  const images = [...new Set([UBUNTU_IMAGE, ...ANYWHERE_IMAGES[arch]])];
  const pull = arch === 'arm64' ? 'docker pull --platform linux/arm64' : 'docker pull';
  return images.filter((image) => runSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status !== 0).map((image) => `${pull} ${image}`);
}

/**
 * Proves the programs of the AppImage `o.appimage` run on every image of `ANYWHERE_IMAGES[o.arch]`. Resolves with `{ ok, results }`, one `{ image, problems, summary, line }` per image, in
 * order; throws (nothing judged) when an image is not here, the check program cannot be built or the extraction fails. The volume, every container and the check program's folder are removed
 * in every outcome. `deps`: `runSync(command, args, options)` (spawnSync's result shape), `log(line)`, `id` (names the volume), `probes`, `expectedNode`, `jpeg` (a Buffer),
 * `expectedShipped` (what the manifest ships for the key), `makeDir()` (makes the folder the check program is built in: resolves its path), `buildCheck(dir)` (resolves `{ dir, file }`) and `removeDir(dir)`, which runs in every outcome, a failed build included.
 */
export async function proveAnywhere(o, deps) {
  const images = ANYWHERE_IMAGES[o.arch];
  const missing = missingImages(o.arch, deps.runSync);
  if (missing.length > 0) throw new Error(`these images are not here, and this script never pulls: run ${missing.join(' ; ')}`);
  const names = containerNames(o.arch, deps.id);
  const dir = await deps.makeDir();
  const started = [];
  try {
    const built = await deps.buildCheck(dir);
    // runImages is synchronous (every docker call is a blocking runSync), so this return ends it inside the try: the clean-up below cannot start before it has.
    return runImages({ o, images, names, built, started, deps });
  } finally {
    // The folder is removed whatever happened, its build failing included; the containers and the volume only when a container was started.
    if (started.length > 0) for (const args of removalCommands({ volume: names.volume, names: started })) deps.runSync('docker', args, { stdio: 'ignore' });
    await deps.removeDir(dir);
  }
}

/** The extraction and the runs of each image, in order; `started` collects the names of the containers made, so the caller removes them whatever happens here. */
function runImages({ o, images, names, built, started, deps }) {
  const volumeMade = deps.runSync('docker', ['volume', 'create', names.volume]);
  if (volumeMade.status !== 0) throw new Error(`docker volume create ${names.volume} ended with exit ${volumeMade.status}: ${firstLines(volumeMade.stderr)}`);
  deps.log(`extracting ${path.basename(o.appimage)} once into the volume ${names.volume}`);
  started.push(names.extract);
  const extracted = deps.runSync('docker', extractionArgs({ arch: o.arch, volume: names.volume, name: names.extract, appImage: o.appimage, checkDir: built.dir }), { timeout: EXTRACT_TIMEOUT_MS });
  if (extracted.status !== 0) throw new Error(`the extraction of ${o.appimage} ended with exit ${extracted.status}: ${firstLines(extracted.stderr)}`);
  const spec = encodeSpec(specOf({ probes: deps.probes, jpeg: deps.jpeg }));
  const results = images.map((image, index) => {
    started.push(names.runs[index]);
    const ran = deps.runSync('docker', imageRunArgs({ arch: o.arch, image, volume: names.volume, name: names.runs[index], spec }), { timeout: RUN_TIMEOUT_MS, maxBuffer: MAX_BUFFER });
    const { problems, summary } = judgeImage(ran, { probes: deps.probes, expectedNode: deps.expectedNode, expectedShipped: deps.expectedShipped });
    const line = imageLine(image, problems, summary);
    deps.log(line);
    return { image, problems, summary, line };
  });
  return { ok: results.every((entry) => entry.problems.length === 0), results };
}

/** `spawnSync` that gives every call the buffer of MAX_BUFFER (the repo's runner passes none on: node's default is 1 MiB, and a document past it would end the call with ENOBUFS). */
export const bufferedSpawnSync = (spawn) => (command, args, options) => spawn(command, args, { ...options, maxBuffer: MAX_BUFFER });

/** Makes the folder the check program is built in, and remembers it in `tracked` for a stop signal; the run itself removes it in every outcome. */
export async function makeCheckFolder(tracked) {
  tracked.dir = await mkdtemp(path.join(os.tmpdir(), 'aim-anywhere-check-'));
  return tracked.dir;
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error !== undefined) {
    console.error(`appimage-anywhere: ${parsed.error}`);
    console.error('usage: appimage-anywhere.mjs --appimage <file> --arch x64|arm64');
    return 2;
  }
  const { appimage, arch } = parsed.options;
  const { runSync } = runner(ROOT, process.env, { spawnSync: bufferedSpawnSync(spawnSync) });
  const id = randomBytes(4).toString('hex');
  const tracked = { dir: undefined };
  const names = containerNames(arch, id);
  // A stop signal removes everything a run may have made, whichever step it was in.
  removeOnSignal({
    proc: process,
    remove: () => {
      for (const args of removalCommands({ volume: names.volume, names: [names.extract, ...names.runs] })) runSync('docker', args, { stdio: 'ignore' });
      if (tracked.dir !== undefined) rmSync(tracked.dir, { recursive: true, force: true });
    },
    exit: (code) => process.exit(code),
  });
  try {
    const manifest = loadManifest();
    const pins = pinsOf(readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8'), readFileSync(path.join(ROOT, 'scripts', 'ascmhl-requirements.txt'), 'utf8'));
    const { TINY_JPEG } = await import(new URL('../test/helpers/media.ts', import.meta.url).href);
    const { fetchedToolsFor } = await import(new URL('../apps/worker/src/tool-needs.ts', import.meta.url).href);
    const outcome = await proveAnywhere(
      { appimage, arch },
      {
        runSync,
        log: console.log,
        id,
        probes: probesForAnywhere(pins),
        expectedNode: nodeOf(manifest, `linux-${arch}`).version,
        jpeg: TINY_JPEG,
        expectedShipped: expectedShipped(manifest, `linux-${arch}`, fetchedToolsFor(`linux-${arch}`)),
        makeDir: () => makeCheckFolder(tracked),
        buildCheck: (dir) => buildCheckProgram({ root: ROOT, outDir: dir }),
        removeDir: (dir) => rm(dir, { recursive: true, force: true }),
      },
    );
    const failed = outcome.results.filter((entry) => entry.problems.length > 0);
    const failedTags = failed.map((entry) => imageWords(entry.image).tag).join(', ');
    const tail = failed.length === 0 ? '' : `; failed: ${failedTags}`;
    console.log(`appimage-anywhere: ${outcome.results.length - failed.length} of ${outcome.results.length} images passed${tail}`);
    return outcome.ok ? 0 : 1;
  } catch (error) {
    console.error(`appimage-anywhere: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
