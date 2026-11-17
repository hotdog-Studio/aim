// scripts/ci-images.mjs — the Jenkins build agents' side of a release: the arm64 and the Windows image of the same commit and version.
//
//   node scripts/ci-images.mjs engine <arm64|win>   the Docker engine here must answer as linux/arm64 (win: windows/amd64), else exit 1
//   node scripts/ci-images.mjs stamp                put VERSION into the root package.json, so build:app (and the web bundle) carry the exact build
//   node scripts/ci-images.mjs base win             choose the Windows image's base from the candidates by what the shipped programs import (scripts/ci-images-base.mjs); with WIN_BASE set, check only that one
//   node scripts/ci-images.mjs chosen               print the base `base win` chose (dist/win-base.json), and nothing else: the Jenkinsfile hands it to the later stage as WIN_BASE
//   node scripts/ci-images.mjs build <arm64|win>    build the image; win first checks the build folder and puts Dockerfile.windows in dist/, on the base `base win` chose
//   node scripts/ci-images.mjs check <arm64|win>    run the image once, wait for GET /api/health, require a clean `docker stop -t 90` (STOP_TIMEOUT_S), remove the container (by its id, always)
//   node scripts/ci-images.mjs ready <arm64|win>    right before the release's tag: the engine answers as this platform and the image this build made is still here, else exit 1 (no version is consumed); the registry's answer is printed, never a reason to refuse
//   node scripts/ci-images.mjs push <arm64|win>     tag and push the platform tags (the release's git tag exists by then)
//   node scripts/ci-images.mjs tags <arm64|win>     print the tags the push would make
//   node scripts/ci-images.mjs clean <arm64|win>    remove this build's check container (by name, with its volumes), then its images, by name (never a prune)
//   node scripts/ci-images.mjs sweep <arm64|win>    remove check containers an earlier aborted build left (names aim-ci-<suffix>-<sha8> only)
//   node scripts/ci-images.mjs gate                 the Release stage's rule: exit 1, naming the missing image, when the platform images are on and not both built
//   node scripts/ci-images.mjs mode                 print on or off from AIM_PLATFORM_IMAGES (unset = on), or fail for any other value
//
// Inputs, from the environment the Jenkinsfile sets: BRANCH_NAME, VERSION (what scripts/ci-version.sh printed), SHA (the first 8 characters of
// the built commit), COMMIT (all 40) and TARGET (the registry path, <registry>/hotdogstudio/aim); `engine` and `stamp` need only what they name.
//
// The tags (the controller's own linux/amd64 image owns the bare ones: :<version>, :<sha8> and, on main, :latest; an agent never pushes those, and
// pushes no :<sha8> tag of its own: the owner dropped them, so a release is four tags in the registry on a sprint branch (the controller's :<sha8> and :<version>, one from each agent) and seven on main (the controller's three, two from each agent)):
//   arm64   :<version>-arm64   and on main :latest-arm64
//   win     :<version>-win     and on main :latest-win
// Which branches release is scripts/ci-release.mjs's `decide`; the tag names are its `plan`'s image tags with the platform's suffix (the tests
// compare the two). Everything that touches docker, the file system or the clock is injected, so scripts/ci-images.test.mjs drives it with
// recorded fakes; `main` wires the real ones. No shell string is built: docker gets an argument array.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import console from 'node:console';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { clearTimeout as cancelTimer, setTimeout as startTimer } from 'node:timers';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { decide } from './ci-release.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const { AbortSignal, fetch } = globalThis;
const SOURCE_URL = 'https://github.com/hotdog-Studio/aim';
const IMAGE_FILE = 'Dockerfile.windows';
const BUILD_FOLDER = path.join('dist', 'aim');

/**
 * The two platform images: the tag suffix, the engine they need, the local name, what the start check runs and how long it waits. The Windows check container
 * is given an explicit 2 GB (`--memory`, the documented way to size a Hyper-V isolated container: Docker's reference says the utility VM is made big enough for
 * the limit plus the minimal OS): neither Docker's nor Microsoft's documentation states the memory such a container gets without one, and the web (Next), the
 * worker, rclone's service and the tools the probe starts must not be left to an unknown default. The agent is a VM with 8 GB and runs one check at a time.
 */
export const PLATFORMS = {
  arm64: { suffix: 'arm64', engine: 'linux/arm64', local: 'aim-ci-arm64', node: 'node', waitMs: 180_000, runFlags: [] },
  win: { suffix: 'win', engine: 'windows/amd64', local: 'aim-ci-win', node: 'node', waitMs: 420_000, runFlags: ['--isolation=hyperv', '--memory=2g'] },
};

/** The platform named on the command line, or a thrown message. */
export function platformOf(name) {
  if (!Object.hasOwn(PLATFORMS, name ?? '')) throw new Error(`unknown platform '${name ?? ''}' (arm64 or win)`);
  return PLATFORMS[name];
}

/** The tags this platform's image gets for a build, or a thrown message when the branch does not release. Order: version, then latest (main only). No sha tag. */
export function imageTags({ branch, version, platform }) {
  const decision = decide({ branch, version });
  if (!decision.release) throw new Error(decision.reason);
  const bare = [version];
  if (branch === 'main') bare.push('latest');
  return bare.map((tag) => `${tag}-${platformOf(platform).suffix}`);
}

/** The local name a build gives its image, before any registry tag: `aim-ci-arm64:<sha8>` (the sha stays in local names; it is never a registry tag). */
export const localRef = (platform, sha) => `${platformOf(platform).local}:${sha}`;

/** Every name this build can have made on the agent: the local one and one registry reference per tag. */
export function imageRefs({ branch, version, sha, target, platform }) {
  return [localRef(platform, sha), ...imageTags({ branch, version, platform }).map((tag) => `${target}:${tag}`)];
}

const labels = ({ version, commit }) => [
  '--label', `org.opencontainers.image.revision=${commit}`,
  '--label', `org.opencontainers.image.version=${version}`,
  '--label', `org.opencontainers.image.source=${SOURCE_URL}`,
];

/**
 * The `docker build` arguments. arm64: the repo's own Dockerfile, exactly the build arguments of the amd64 image (no memory cap: the owner chose none), the checkout as
 * the context. win: Dockerfile.windows in `dist/`, which is the context (it holds the build folder `aim/` beside it), under Hyper-V isolation.
 */
export function buildArgs({ platform, version, sha, commit, base }) {
  const common = ['--build-arg', `APP_VERSION=${version}`, ...labels({ version, commit }), '-t', localRef(platform, sha)];
  if (platform === 'arm64') {
    return ['build', '-f', 'Dockerfile', '--build-arg', `NEXT_PUBLIC_APP_VERSION=${version}`, ...common, '.'];
  }
  if (!base) throw new Error('the Windows image has no chosen base: run `base win` before `build win`');
  // the base the stage chose by what the programs import (ARG BASE of Dockerfile.windows), also kept as the OCI label for the image's base
  return ['build', '--isolation=hyperv', '-f', path.join('dist', IMAGE_FILE), '--build-arg', `BASE=${base}`, '--label', `org.opencontainers.image.base.name=${base}`, ...common, 'dist'];
}

/**
 * The command the start check runs inside the container: GET /api/health on its own loopback, the body printed when the answer is 200. When it is not,
 * the REASON is printed (`HTTP 500`, or the connection error's code such as ECONNREFUSED) and the exit code is 1, so the poll that failed says why
 * (a poll that only said "Command failed: docker exec ..." did not say why it failed). The script ends by itself with `process.exitCode` set, never `process.exit()`, which can cut output
 * that is still being written to a pipe (a cut answer would be an unparseable one, polled until the whole bound). No double quote anywhere (Windows command lines).
 */
export function healthCommand(platform) {
  const script =
    "fetch('http://127.0.0.1:8000/api/health').then(async r=>{if(!r.ok){console.log('HTTP '+r.status);process.exitCode=1;await r.body?.cancel();return}console.log(await r.text())},e=>{console.log(String((e.cause&&e.cause.code)||e.message));process.exitCode=1})";
  return [platformOf(platform).node, '-e', script];
}

/** `docker version --format` for the engine check. */
export const ENGINE_FORMAT = '{{.Server.Os}}/{{.Server.Arch}}';

/** Fails with a message that names the agent's problem when Docker answers as another engine. `run(args)` returns stdout. */
export function checkEngine({ platform, run }) {
  const { engine, suffix } = platformOf(platform);
  let answer;
  try {
    answer = run(['version', '--format', ENGINE_FORMAT]).trim();
  } catch (error) {
    throw new Error(`docker does not answer on this agent (${error.message}); the ${suffix} image needs a running ${engine} engine (after a reboot Docker needs a minute or two)`);
  }
  if (answer !== engine) {
    const hint = platform === 'win' ? ' Never switch engines or contexts in a build (docker context use, DockerCli -Switch...): the agent default is the Windows engine; ask the owner.' : '';
    throw new Error(`the ${suffix} image needs a ${engine} Docker engine, but docker answers '${answer}'.${hint}`);
  }
  return answer;
}

/** The root package.json text with its version set (the first "version" line, as scripts/ci-version.sh reads it); everything else byte for byte. */
export function stampVersion(text, version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`'${version}' is not MAJOR.MINOR.PATCH`);
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.trimStart().startsWith('"version"') && /"\d+\.\d+\.\d+"/.test(l));
  if (at < 0) throw new Error('the root package.json has no "version": "MAJOR.MINOR.PATCH" line');
  lines[at] = lines[at].replace(/\d{1,9}\.\d{1,9}\.\d{1,9}/, version);
  return lines.join('\n');
}

/**
 * What the Windows image is built from, checked before docker is asked: the build folder from build:app with its start file, its helper, the
 * version stamp the Jenkinsfile set, and every tool the manifest ships for win32-x64 (a tools:fetch that stopped half way would otherwise make an
 * image without ffmpeg). Returns the problems, empty when it is complete. `files` is `{ exists(p), read(p) }`.
 */
export function buildFolderProblems({ version, shippedTools, files }) {
  const problems = [];
  const need = (relative, why) => {
    if (!files.exists(path.join(BUILD_FOLDER, relative))) problems.push(`${path.join(BUILD_FOLDER, relative)} is missing (${why})`);
  };
  need('start.mjs', 'build:app did not run');
  need(path.join('helper', 'aim-helper.exe'), 'the Windows helper is compiled by build:app');
  need(path.join('web', 'apps', 'web', 'server.js'), 'the web server');
  need(path.join('worker', 'dist', 'main.mjs'), 'the worker');
  for (const tool of shippedTools) need(path.join('tools', 'win32-x64', tool), 'corepack pnpm tools:fetch did not complete');
  if (files.exists(path.join(BUILD_FOLDER, 'VERSION')) && files.read(path.join(BUILD_FOLDER, 'VERSION')).trim() !== version) {
    problems.push(`${path.join(BUILD_FOLDER, 'VERSION')} is not ${version}: the version was not stamped before build:app`);
  }
  return problems;
}

/** The image's own idea of what it is: `Os/Architecture` from `docker image inspect`, which must be the platform's. */
export function checkImagePlatform({ platform, ref, run }) {
  const { engine } = platformOf(platform);
  const got = run(['image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', ref]).trim();
  if (got !== engine) throw new Error(`${ref} is ${got}, not ${engine}: it is not pushed`);
  return got;
}

/** A health answer that is 200 but is not this build's version: no use polling on. */
class Mismatch extends Error {}

const CONTAINER_ID = /^[0-9a-f]{12,64}$/;

/**
 * Waits for the container's /api/health to answer 200 with this build's version. Each poll is one `docker exec` of `node -e fetch(...)` inside the
 * container (nothing is published, so no port or loopback of the agent matters); a container that is no longer running ends the wait at once.
 * `run(args, { timeoutMs })` returns stdout and throws on a non-zero exit; `now()` and `sleep(ms)` are the clock.
 */
export function waitHealthy({ platform, id, version, run, now, sleep, timeoutMs, intervalMs = 3000, log }) {
  const started = now();
  let last = 'no answer yet';
  // One poll per call, the next one after the wait: sequential and bounded by `timeoutMs`, with no loop around an await.
  const poll = async () => {
    try {
      const body = run(['exec', id, ...healthCommand(platform)], { timeoutMs: 60_000 });
      const reported = JSON.parse(body).version;
      if (reported !== version) throw new Mismatch(`the container reports version '${reported}' at /api/health, not ${version}`);
      log(`start check: /api/health answered 200 with version ${reported} after ${Math.round((now() - started) / 1000)} s`);
      return reported;
    } catch (error) {
      if (error instanceof Mismatch) throw error;
      last = failureOf(error);
    }
    const running = tryRun(run, ['inspect', '--format', '{{.State.Running}}', id], { quiet: true });
    if (running !== undefined && running.trim() === 'false') {
      throw new Error(`the container stopped before /api/health answered (last poll: ${last})`);
    }
    if (now() - started >= timeoutMs) {
      throw new Error(`/api/health did not answer 200 within ${Math.round(timeoutMs / 1000)} s (last poll: ${last})`);
    }
    await sleep(intervalMs);
    return poll();
  };
  return poll();
}

/** What a failed poll said: the reason `healthCommand` printed, else the first line of the error (docker's own words, when docker itself failed). */
function failureOf(error) {
  const printed = typeof error.stdout === 'string' ? error.stdout.trim().split(/\r?\n/)[0].slice(0, 200) : '';
  if (printed !== '') return printed;
  const first = String(error.message).split(/\r?\n/)[0];
  return first.startsWith('Command failed:') ? `the command exited ${error.status ?? 'abnormally'} and printed nothing` : first.slice(0, 200);
}

/** Runs the diagnosis when there is one; it only adds lines to the log, and whatever it throws must not take the place of the failure it explains. */
function tryDiagnose(diagnose, exec, log) {
  if (diagnose === undefined) return;
  try {
    diagnose(exec);
  } catch (error) {
    log(`start check: diagnosis failed: ${String(error.message).split(/\r?\n/)[0]}`);
  }
}

function tryRun(run, args, opts = {}) {
  try {
    return run(args, { timeoutMs: 60_000, ...opts });
  } catch {
    return undefined;
  }
}

/**
 * The name of a platform's start-check container, `aim-ci-<suffix>-<sha8>`. A name, not only the id `docker run` prints, so a cleanup that runs
 * after the stage was killed (the `finally` of the check never ran) can still find and remove the container. One executor per agent means two
 * builds cannot hold the same name at once; a leftover of an earlier, aborted build of the same commit is removed before the new container starts.
 * the-arm64-agent's Grafana "Container gone" rule needs this pattern: `aim-ci-(arm64|win)-[0-9a-f]{8}`.
 */
export function containerName(platform, sha) {
  if (!/^[0-9a-f]{8}$/.test(sha)) throw new Error(`'${sha}' is not the 8 hex characters of a commit (SHA)`);
  return `aim-ci-${platformOf(platform).suffix}-${sha}`;
}

/** The names this pipeline makes for a platform's check containers: the only ones a sweep may remove. */
export const containerPattern = (platform) => new RegExp(`^aim-ci-${platformOf(platform).suffix}-[0-9a-f]{8}$`);

/** What `removeContainer` did with one container: 'removed', 'absent', or the text of why it could not be removed. */
function removeContainer({ run, name }) {
  try {
    run(['container', 'inspect', '--format', '{{.Id}}', name], { timeoutMs: 60_000, quiet: true });
  } catch {
    return 'absent';
  }
  try {
    run(['rm', '-f', '-v', name], { timeoutMs: 120_000 });
    return 'removed';
  } catch (error) {
    return `could not be removed: ${String(error.message).split(/\r?\n/)[0]}`;
  }
}

/** Says what happened to one container in the log; a failed removal is a WARNING (the container may still be running), never "not here". */
function reportContainer(log, name, outcome) {
  if (outcome === 'removed') log(`removed container ${name}`);
  else if (outcome === 'absent') log(`container ${name} is not here`);
  else log(`WARNING container ${name} ${outcome} (it may still be running)`);
}

/**
 * Removes the check containers an earlier, aborted build of this pipeline left on the agent: the containers whose names match
 * `aim-ci-<suffix>-<sha8>` for this platform, and only those (never a prune, never another name), each with its anonymous volumes (`rm -f -v`).
 */
export function sweepLeftovers({ platform, run, log }) {
  const prefix = `aim-ci-${platformOf(platform).suffix}-`;
  let listed;
  try {
    listed = run(['ps', '-a', '--filter', `name=${prefix}`, '--format', '{{.Names}}'], { timeoutMs: 60_000 });
  } catch (error) {
    log(`sweep: could not list containers (${String(error.message).split(/\r?\n/)[0]}); nothing removed`);
    return;
  }
  const names = listed.split(/\r?\n/).map((n) => n.trim()).filter((n) => containerPattern(platform).test(n));
  if (names.length === 0) log(`sweep: no leftover ${prefix}* container`);
  for (const name of names) reportContainer(log, name, removeContainer({ run, name }));
}

/**
 * What the start check prints of a container's log, in one screen: the first lines (how it started) and the last (how it ended), the blocks that repeat
 * collapsed to one with a count. A line that starts with white space belongs to the entry above it (a stack trace), so a repeated error is one block.
 * The Windows run that failed on argon2 wrote the same ten-line error six times and the check showed none of it as the container's log.
 */
export function summariseLog(text, { head = 15, tail = 25, width = 300 } = {}) {
  const lines = text.split(/\r?\n/);
  while (lines.length > 0 && lines.at(-1).trim() === '') lines.pop();
  if (lines.length === 0) return '(the container wrote nothing)';
  const entries = [];
  for (const line of lines) {
    if (entries.length > 0 && /^\s/.test(line)) entries.at(-1).lines.push(line);
    else entries.push({ lines: [line], count: 1 });
  }
  const collapsed = [];
  for (const entry of entries) {
    const before = collapsed.at(-1);
    if (before?.lines.join('\n') === entry.lines.join('\n')) before.count += 1;
    else collapsed.push(entry);
  }
  const clip = (line) => (line.length > width ? `${line.slice(0, width)}...` : line);
  const flat = collapsed.flatMap((e) => (e.count === 1 ? e.lines : [...e.lines, `(the same ${e.lines.length > 1 ? 'block' : 'line'} again ${e.count - 1} more time(s))`])).map((l) => clip(l));
  if (flat.length <= head + tail) return flat.join('\n');
  return [...flat.slice(0, head), `... ${flat.length - head - tail} line(s) left out ...`, ...flat.slice(-tail)].join('\n');
}

/** How every line of the Windows image's entry (tools/win-helper/Entry.cs) begins. */
const ENTRY_PREFIX = 'aim-helper entry: ';

/**
 * The entry's own lines, read from the START of the container's log: `docker logs` without `--tail` (docker has no "head"), so a noisy log (a web crash loop)
 * cannot push the entry's first lines out of what is read. The read is bounded by the runner's 64 MB buffer (`runTool`); a log that is larger, or that cannot
 * be read, gives undefined, and the callers then say nothing about the entry rather than something false.
 */
function entryLines({ run, id }) {
  const text = tryRun(run, ['logs', id], { both: true });
  return text?.split(/\r?\n/).filter((line) => line.startsWith(ENTRY_PREFIX));
}

/**
 * The Windows image REQUIRES its entry (`aim-helper.exe entry`, the CMD): an exec-form CMD has no fallback, and a shell in front of it would itself be ended by
 * the shutdown it is meant to survive. A MISSING exe makes `docker run` itself fail (`sayRunFailure`). The entry's first line (`aim-helper entry: +0.0 s: ...`)
 * is written before AIM starts, so a Windows container that never answered and whose WHOLE log has no such line ran the exe and it ended at once: said in
 * one line. (The base check refuses a base without the CLR it needs.)
 */
function sayEntryMissing({ platform, run, id, log }) {
  if (platform !== 'win') return;
  const lines = entryLines({ run, id });
  if (lines === undefined || lines.length > 0) return;
  log('start check: the image\'s entry did not start: no "aim-helper entry:" line anywhere in what the container wrote (aim-helper.exe ended at once: a base without the .NET Framework 4 CLR, or a broken exe)');
}

/** The Windows image's entry lines, in full and apart from the summary (which keeps only the first and last lines of a long log): S1-S4 and the stop's own. */
function printEntryLines({ platform, run, id, log }) {
  if (platform !== 'win') return;
  const lines = entryLines({ run, id });
  if (lines !== undefined && lines.length > 0) log(`start check: the image's entry said (every "aim-helper entry:" line, from the start of the log):\n${lines.join('\n')}`);
}

/** The daemon's own sentence out of a failed `docker run` (its stderr, read because the call is quiet), else the error's first line. */
function daemonWords(error) {
  const stderr = typeof error.stderr === 'string' ? error.stderr : String(error.stderr ?? '');
  const lines = stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.find((line) => /Error response from daemon/i.test(line)) ?? lines[0] ?? String(error.message).split(/\r?\n/)[0];
}

/**
 * `docker run` failed: said in one line with the daemon's words. For the Windows image a "cannot find the file specified" is its entry missing from the image
 * (an exec-form CMD whose file is absent fails at the daemon, before any log exists).
 */
function sayRunFailure({ platform, error, log }) {
  const words = daemonWords(error);
  if (platform === 'win' && /cannot find the file specified/i.test(words)) log(String.raw`start check: docker run could not start the image's entry (C:\aim\helper\aim-helper.exe, its CMD): "${words}"`);
  else log(`start check: docker run failed: "${words}"`);
}

/** The Windows supervisor's last line after an orderly stop (scripts/start.mjs, once the job is let go). The Linux supervisor has no job and never says it. */
export const STOPPED_LINE = 'start: stopped, exit 0';

/** A container log line that tells the stop: the image entry's, the supervisor's, the worker's own "<what> received; shutting down". */
const tellsTheStop = (line) => line.startsWith('aim-helper entry: ') || line.startsWith('start: ') || line.includes(' received; shutting down') || line.startsWith('shutdown failed');

/**
 * The `-t` of the start check's `docker stop`, and what the docs tell users to pass: over the image entry's 60 s budget (tools/win-helper/Entry.cs DefaultBudgetMs,
 * where the arithmetic is: the supervisor's worst stop that ends by itself is about 51 s) by 30 s for the compute system's shutdown to reach the entry and for
 * its exit, and under the 120 s Windows waits in the image (Dockerfile.windows). The Linux image stops in at most the supervisor's 38 s kill delay.
 */
export const STOP_TIMEOUT_S = 90;
const STOP = `docker stop -t ${STOP_TIMEOUT_S}`;

/** Docker's timestamp in front of a line of `docker logs --timestamps` (RFC 3339 with nanoseconds, fixed width, so the text sorts by time). */
const STAMPED = /^(\d{4}-\d{2}-\d{2}T\S+Z) (.*)$/;

/**
 * The lines of `docker logs --timestamps` in time order: docker hands each stream apart (stdout, then stderr, when both are read), so the worker's stdout
 * and the entry's and the supervisor's stderr are sorted by docker's own timestamps. `text` is the line without its stamp.
 */
export function inTimeOrder(output) {
  return output
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line, index) => {
      const stamped = STAMPED.exec(line);
      return { line, index, time: stamped === null ? '' : stamped[1], text: stamped === null ? line : stamped[2] };
    })
    .toSorted((a, b) => a.time.localeCompare(b.time) || a.index - b.index);
}

/**
 * A check that passed ends with the stop the image will get in use, and REQUIRES it to be clean (Task WINSTOP): `docker stop -t 90`, then the container's exit code
 * and its last 40 log lines. Windows: exit 0 and `start: stopped, exit 0` (the image's entry, tools/win-helper/Entry.cs, hands docker stop's CTRL_SHUTDOWN_EVENT to the
 * supervisor and exits with its code). Linux (arm64): exit 0, which the supervisor gives only when every child stopped cleanly after the signal (a SIGKILL after the
 * grace is 137); it says no last line there (build 11: exit 0 and only the worker's "SIGTERM received; shutting down"). The stop's own lines and how long it took are
 * printed either way; a stop that is not clean prints the last 40 lines and throws, so the check fails before the release is tagged (no version is consumed). The
 * caller's `finally` removes the container whatever happens.
 */
function requireCleanStop({ platform, run, id, log, now }) {
  const began = now();
  // docker's own wait is STOP_TIMEOUT_S; the bound on the command adds the terminate and the engine's answer
  const stopped = tryRun(run, ['stop', '-t', String(STOP_TIMEOUT_S), id], { timeoutMs: (STOP_TIMEOUT_S + 90) * 1000 }) !== undefined;
  const took = Math.round((now() - began) / 1000);
  const image = platform === 'win' ? 'the Windows image' : `the ${platform} image`;
  if (!stopped) {
    log(`start check: ${STOP} failed or took too long`);
    throw new Error(`${image} did not stop cleanly on ${STOP}: ${STOP} failed or took too long`);
  }
  const code = tryRun(run, ['inspect', '--format', '{{.State.ExitCode}}', id], { quiet: true })?.trim() || 'unknown';
  const lines = inTimeOrder(tryRun(run, ['logs', '--timestamps', '--tail', '40', id], { both: true }) ?? '');
  const said = lines.some(({ text }) => text.includes(STOPPED_LINE));
  const story = lines.filter(({ text }) => tellsTheStop(text)).map(({ line }) => line);
  const clean = code === '0' && (platform !== 'win' || said);
  const verdict = clean ? ': a clean stop' : '';
  const saying = said ? 'said' : 'did NOT say';
  const supervisor = platform === 'win' ? `, and the supervisor ${saying} "${STOPPED_LINE}"` : '';
  log(`start check: ${STOP} took ${took} s: the container exited with ${code}${supervisor}${verdict}`);
  if (story.length > 0) log(`start check: the stop, as the container told it (by docker's timestamps):\n${story.join('\n')}`);
  if (clean) return;
  log(`start check: the container's last 40 lines, by docker's timestamps (the stop failed):\n${lines.length > 0 ? lines.map(({ line }) => line).join('\n') : '(none)'}`);
  const missing = platform === 'win' && !said ? ` and "${STOPPED_LINE}" is not in its last 40 lines` : '';
  throw new Error(`${image} did not stop cleanly on ${STOP}: it exited with ${code}${missing}`);
}

/**
 * The start check: one container from `ref` named `name`, started detached (the image as shipped: the login ON, no setting of ours), polled, the sign-in,
 * the image's programs and native modules proven inside it, stopped with `docker stop -t 90` (which must be clean: `requireCleanStop`), and removed whatever happens (by the id `docker run` printed, with its volumes; by name when
 * `docker run` itself failed). A container of that name left by an earlier run is removed first. The container's log (both of its streams, summarised) is
 * printed, and the probe prints the notifications, so the run shows what the worker said about the helper and the tools. `prove` is `async (exec) => problems` (scripts/ci-images-probe.mjs), run after /api/health
 * answered; any problem fails the check with the tool or module named. `diagnose(exec)` runs when /api/health never answered, and logs whether the modules load.
 */
export async function startCheck({ platform, ref, name, version, run, now, sleep, log, intervalMs, prove, diagnose }) {
  const { runFlags, waitMs } = platformOf(platform);
  const leftover = removeContainer({ run, name });
  if (leftover !== 'absent') reportContainer(log, name, leftover);
  let id;
  try {
    // quiet: the daemon's stderr is kept in the error, so a failure is quoted in one line (sayRunFailure) rather than only "Command failed"
    id = run(['run', '-d', '--name', name, ...runFlags, ref], { timeoutMs: 180_000, quiet: true }).trim();
  } catch (error) {
    sayRunFailure({ platform, error, log });
    reportContainer(log, name, removeContainer({ run, name }));
    throw error;
  }
  if (!CONTAINER_ID.test(id)) {
    reportContainer(log, name, removeContainer({ run, name }));
    throw new Error(`docker run did not print a container id (it printed '${id.slice(0, 80)}')`);
  }
  log(`start check: container ${name} (${id.slice(0, 12)}) from ${ref}`);
  try {
    const exec = (args, opts) => run(['exec', id, ...args], opts);
    try {
      await waitHealthy({ platform, id, version, run, now, sleep, timeoutMs: waitMs, intervalMs, log });
    } catch (error) {
      // the web never answered, so the probe cannot run: say whether the native modules load (the cause of the first Windows failure, which the web's own log hides)
      tryDiagnose(diagnose, exec, log);
      sayEntryMissing({ platform, run, id, log });
      throw error;
    }
    if (prove !== undefined) {
      const problems = await prove(exec);
      // health answered but the proof failed (a sign-in 500, a module that does not load): the cause chain of the native modules is in no log, so say it too
      if (problems.length > 0) tryDiagnose(diagnose, exec, log);
      if (problems.length > 0) throw new Error(`the image does not hold what it is meant to ship:\n- ${problems.join('\n- ')}`);
    }
    requireCleanStop({ platform, run, id, log, now });
  } finally {
    printEntryLines({ platform, run, id, log });
    const logs = tryRun(run, ['logs', '--tail', '500', id], { both: true });
    if (logs !== undefined) log(`start check: the container's log (its first and last lines, repeated blocks once):\n${summariseLog(logs)}`);
    try {
      run(['rm', '-f', '-v', id], { timeoutMs: 120_000 });
      log(`start check: container ${name} removed (with its volumes)`);
    } catch (error) {
      log(`WARNING start check: could not remove container ${name}: ${error.message}; the next run on this agent sweeps it`);
    }
  }
}

/** The registry host of a push target (`<host>/hotdogstudio/aim`): what comes before the first slash. */
const registryHost = (target) => target.split('/')[0];

/** One look at the registry: `GET /v2/` over https (http for a loopback registry), and the status line of whatever answers (401 is an answer). Rejects when nothing does. */
async function registryAnswer(host) {
  const scheme = /^(localhost|127\.|\[::1\])/.test(host) ? 'http' : 'https';
  const response = await fetch(`${scheme}://${host}/v2/`, { signal: AbortSignal.timeout(15_000) });
  await response.body?.cancel();
  return `HTTP ${response.status}`;
}

/**
 * The last look at an agent before the release is tagged (the images are PUSHED only after the tag, so an agent that went away in between would leave a tagged
 * release without its image): Docker must answer as this platform's engine and the image this build made must still be here, or this throws and no version is
 * consumed. The registry's answer is only reported: a registry that refuses a plain GET may still take a push, and the push is the proof. `ping(host)` resolves
 * with a status text or rejects.
 */
export async function readyToPush({ platform, sha, target, run, log, ping = registryAnswer }) {
  const engine = checkEngine({ platform, run });
  const ref = localRef(platform, sha);
  let os;
  try {
    os = checkImagePlatform({ platform, ref, run });
  } catch (error) {
    throw new Error(`${ref} cannot be pushed: ${String(error.message).split(/\r?\n/)[0]} (the image this build made is gone from this agent; no version is consumed)`);
  }
  log(`ready: docker answers as ${engine} and ${ref} is here (${os})`);
  const host = registryHost(target);
  try {
    log(`ready: the registry ${host} answered ${await ping(host)}`);
  } catch (error) {
    log(`WARNING ready: the registry ${host} did not answer a plain GET /v2/ (${String(error.message).split(/\r?\n/)[0]}): the push may fail; the build goes on`);
  }
}

/** Tags and pushes each platform tag, in order; `log` says before the first push of a Windows image that it uploads the base layers too. */
export function pushImages({ branch, version, sha, target, platform, run, log = () => undefined }) {
  if (platform === 'win') log('pushing the Windows image: its base layers (about 6.7 GB compressed) are uploaded too, so the first push of a base image version is large and slow; later pushes find the layers already there');
  for (const tag of imageTags({ branch, version, platform })) {
    const ref = `${target}:${tag}`;
    run(['tag', localRef(platform, sha), ref]);
    log(`pushing ${ref}`);
    run(['push', ref], { show: true });
  }
}

/** How long a push waits before its one retry: a registry that refused or stalled a moment ago gets a moment. */
export const PUSH_RETRY_WAIT_MS = 30_000;

/**
 * `pushImages`, and once more when it fails: the tag and the linux/amd64 image exist by now, so a transient refusal or stall of the registry on a first push would
 * otherwise cost a rebuild of the whole release (about three hours). Re-tagging and re-pushing are idempotent, and layers already uploaded are not sent again. A second failure
 * throws THAT error, so the Jenkinsfile's "release is incomplete" line and its repair stand for a push that really cannot be had. `sleep(ms)` is the test seam.
 */
export async function pushWithRetry({ sleep = sleepMs, ...input }) {
  const log = input.log ?? (() => undefined);
  const firstLine = (error) => String(error.message).split(/\r?\n/)[0].slice(0, 200);
  try {
    pushImages(input);
    return;
  } catch (error) {
    log(`push failed (${firstLine(error)}); trying once more in ${PUSH_RETRY_WAIT_MS / 1000} s`);
  }
  await sleep(PUSH_RETRY_WAIT_MS);
  pushImages(input);
}

/**
 * Removes what this build made on the agent: FIRST its check container (by name, with its volumes: an image a container uses cannot be removed),
 * THEN the images (the local name and each registry reference), each by exact name. "Not here" and "could not be removed" are told apart: a
 * removal that failed (an image still in use) is a WARNING with the reason, not a quiet "not here". Returns the references that were not removed.
 * A build of a branch that does not release (its platform images were built on request, never pushed) has only its local image to remove.
 */
export function cleanImages({ branch, version, sha, target, platform, run, log }) {
  reportContainer(log, containerName(platform, sha), removeContainer({ run, name: containerName(platform, sha) }));
  // a branch build that asked for the platform images but does not release has no registry tags (imageTags throws for it): only the local image exists
  const refs = decide({ branch, version }).release ? imageRefs({ branch, version, sha, target, platform }) : [localRef(platform, sha)];
  const stuck = [];
  for (const ref of refs) {
    try {
      run(['image', 'inspect', '--format', '{{.Id}}', ref], { timeoutMs: 60_000, quiet: true });
    } catch {
      log(`${ref} is not here`);
      continue;
    }
    try {
      run(['image', 'rm', ref]);
      log(`removed ${ref}`);
    } catch (error) {
      stuck.push(ref);
      log(`WARNING ${ref} was not removed (in use by a container, or the engine refused): ${String(error.message).split(/\r?\n/)[0]}`);
    }
  }
  return stuck;
}

/** The two platform images a release needs, by the key the stages use, and what each is called in a message. */
const IMAGE_LABELS = { arm64: 'linux/arm64 (:<version>-arm64)', win: 'windows/amd64 (:<version>-win)' };

/**
 * The Release stage's rule, as a decision: with the platform images on, no tag is made for a release unless both images were built and started (`done`
 * lists the platforms whose start check passed), so a platform that cannot build consumes no version. Off: never refuses. Returns `{ ok: true }` or
 * `{ ok: false, message }` naming each missing image.
 */
export function releaseGate({ mode, done }) {
  if (mode === 'off') return { ok: true };
  const missing = Object.keys(IMAGE_LABELS).filter((key) => !done.includes(key));
  if (missing.length === 0) return { ok: true };
  return { ok: false, message: `the ${missing.map((key) => IMAGE_LABELS[key]).join(' and ')} image was not built and started for this release (AIM_PLATFORM_IMAGES is on): not tagging, no version is consumed` };
}

/** The Jenkins global `AIM_PLATFORM_IMAGES`: unset, empty or `on` = both platform images are required; `off` = the build is linux/amd64 only. Anything else is refused. */
export function platformImagesMode(value) {
  if (value === undefined || value === '' || value === 'on') return 'on';
  if (value === 'off') return 'off';
  throw new Error(`AIM_PLATFORM_IMAGES is '${value}': it must be unset, 'on' (both platform images required) or 'off' (linux/amd64 only)`);
}

const VARS = {
  engine: [],
  stamp: ['VERSION'],
  base: ['SHA'],
  chosen: [],
  build: ['VERSION', 'SHA', 'COMMIT'],
  check: ['VERSION', 'SHA'],
  ready: ['SHA', 'TARGET'],
  push: ['BRANCH_NAME', 'VERSION', 'SHA', 'TARGET'],
  tags: ['BRANCH_NAME', 'VERSION'],
  clean: ['BRANCH_NAME', 'VERSION', 'SHA', 'TARGET'],
  sweep: ['SHA'],
  mode: [],
  gate: [],
};

/** The real docker: an argument array, no shell. `show` lets docker write to the build log as it goes (a build, a push), and returns nothing. */
export function realDocker(args, opts = {}) {
  return runTool('docker', args, opts);
}

/**
 * One program started from an argument array (as scripts/ci-release.mjs's runner does): no shell, the command found as the agent's Docker is installed.
 * `show`: docker writes to the build log as it goes (a build, a push). `quiet`: its error text is not printed to the build log (an `inspect` that finds
 * nothing is an answer, not an error; the error object still carries it). `both`: the result is stdout then stderr (`docker logs` hands a container's
 * stderr to its own stderr, and the container's errors are what a failed check needs to show).
 */
function runTool(command, args, { show = false, quiet = false, both = false, timeoutMs } = {}) {
  if (show) {
    execFileSync(command, args, { stdio: ['ignore', 'inherit', 'inherit'], timeout: timeoutMs });
    return '';
  }
  const maxBuffer = 64 * 1024 * 1024;
  if (both) {
    const result = spawnSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer, timeout: timeoutMs });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${command} ${args[0]} exited ${result.status}: ${String(result.stderr).split('\n')[0]}`);
    return [result.stdout, result.stderr].filter((part) => part !== '').join('\n');
  }
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', quiet ? 'pipe' : 'inherit'], maxBuffer, timeout: timeoutMs });
}

/** Runs one command with the real environment; returns the exit code. Deps are injectable for the tests. */
export async function runCommand(argv, env, deps = {}) {
  const log = deps.log ?? ((line) => console.log(line));
  const run = deps.run ?? realDocker;
  const [command, name] = argv;
  if (!Object.hasOwn(VARS, command ?? '')) {
    log(`usage: ci-images.mjs ${Object.keys(VARS).join('|')} [<arm64|win>] (stamp, mode and chosen take no platform)`);
    return 2;
  }
  const missing = VARS[command].filter((key) => !env[key]);
  if (missing.length > 0) {
    log(`ci-images: ${command} needs ${missing.join(', ')}`);
    return 2;
  }
  try {
    const platform = ['stamp', 'mode', 'chosen'].includes(command) ? undefined : name;
    if (platform !== undefined) platformOf(platform);
    const input = { branch: env.BRANCH_NAME, version: env.VERSION, sha: env.SHA, commit: env.COMMIT, target: env.TARGET, platform, prepared: env.WIN_BASE };
    await dispatch(command, input, { run, log, ...deps });
    return 0;
  } catch (error) {
    const named = name ? `${command} ${name}` : command;
    log(`ci-images: ${named} failed: ${error.message}`);
    return 1;
  }
}

async function dispatch(command, input, deps) {
  const { run, log } = deps;
  const { platform } = input;
  switch (command) {
    case 'engine':
      log(`docker engine: ${checkEngine({ platform, run })}`);
      break;
    case 'stamp': {
      const file = deps.packageFile ?? path.join(ROOT, 'package.json');
      const write = deps.writeFile ?? writeFileSync;
      write(file, stampVersion((deps.readFile ?? readFileSync)(file, 'utf8'), input.version));
      log(`package.json version is now ${input.version}`);
      break;
    }
    case 'base':
      await chooseWindowsBase(input, deps);
      break;
    case 'chosen':
      log(await chosenBase(deps));
      break;
    case 'build': {
      const base = platform === 'win' ? await chosenBase(deps) : undefined;
      if (platform === 'win') await prepareWindowsContext(input, deps);
      run(buildArgs({ ...input, base }), { show: true });
      const os = checkImagePlatform({ platform, ref: localRef(platform, input.sha), run });
      const described = [os, base && `on ${base}`].filter(Boolean).join(', ');
      log(`built ${localRef(platform, input.sha)} (${described})`);
      break;
    }
    case 'check': {
      const now = deps.now ?? (() => Date.now());
      const sleep = deps.sleep ?? sleepMs;
      const name = containerName(platform, input.sha);
      const proof = deps.prove === undefined ? await provingOf({ platform, now, sleep, log, deps }) : { prove: deps.prove, diagnose: deps.diagnose };
      await startCheck({ platform, ref: localRef(platform, input.sha), name, version: input.version, run, now, sleep, log, intervalMs: deps.intervalMs, ...proof });
      break;
    }
    case 'sweep':
      sweepLeftovers({ platform, run, log });
      break;
    case 'gate': {
      // PLATFORM_IMAGES (on/off, the Version stage's answer) and PLATFORM_IMAGES_DONE (the platforms whose check passed, comma separated, may be empty)
      const done = (deps.doneValue ?? process.env.PLATFORM_IMAGES_DONE ?? '').split(',').filter(Boolean);
      const verdict = releaseGate({ mode: platformImagesMode(deps.gateMode ?? process.env.PLATFORM_IMAGES), done });
      if (!verdict.ok) throw new Error(verdict.message);
      log('platform images: nothing stops the tag');
      break;
    }
    case 'mode':
      log(platformImagesMode(Object.hasOwn(deps, 'modeValue') ? deps.modeValue : process.env.AIM_PLATFORM_IMAGES));
      break;
    case 'ready':
      await readyToPush({ platform, sha: input.sha, target: input.target, run, log, ping: deps.ping });
      break;
    case 'push':
      checkImagePlatform({ platform, ref: localRef(platform, input.sha), run });
      await pushWithRetry({ ...input, run, log, sleep: deps.sleep });
      log(`pushed ${imageRefs(input).slice(1).join(', ')}`);
      break;
    case 'tags':
      for (const tag of imageTags(input)) log(tag);
      break;
    default:
      cleanImages({ ...input, run, log });
  }
}

/** The proof the check runs inside the container (scripts/ci-images-probe.mjs, loaded here: only a checkout has it), for this platform's tools. */
async function provingOf({ platform, now, sleep, log, deps }) {
  const probe = await import('./ci-images-probe.mjs');
  const { loadManifest } = await import('./tools-manifest.mjs');
  const { pinsOf } = await import('./assert-lane-tools.mjs');
  const pins = deps.pins ?? pinsOf(readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8'), readFileSync(path.join(ROOT, 'scripts', 'ascmhl-requirements.txt'), 'utf8'));
  const spec = probe.probeSpec({ platform, manifest: deps.manifest ?? loadManifest(), pins });
  const prove = async (exec) => {
    const problems = await probe.proveImage({ spec, exec, now, sleep, log });
    // the Linux image only: the build folder's deploy is proved at build time (build-app's checkLockedVersions); the image's own is asked here, as a warning
    if (platform === 'arm64') probe.checkImageLock({ exec, dir: '/app/worker', lockText: (deps.readFile ?? readFileSync)(path.join(ROOT, 'pnpm-lock.yaml'), 'utf8'), log });
    return problems;
  };
  return { prove, diagnose: (exec) => probe.diagnoseModules({ spec, exec, log }) };
}

/** The base `base win` chose (dist/win-base.json), for `build win`. */
async function chosenBase(deps) {
  if (deps.baseRef !== undefined) return deps.baseRef;
  const { readChosenBase } = await import('./ci-images-base.mjs');
  const read = deps.readFile ?? readFileSync;
  return readChosenBase((f) => read(path.join(ROOT, f), 'utf8'));
}

/**
 * WIN_BASE (the base the `Windows base` stage prepared at the start of the build, handed on by the Jenkinsfile): only that candidate is checked, so a base that stage
 * rejected and removed is not pulled again. A value that is not one of the candidates is refused.
 */
function onlyPrepared(bases, prepared, log) {
  const kept = bases.candidates.filter((c) => c.ref === prepared);
  if (kept.length === 0) throw new Error(`WIN_BASE is '${prepared}', which is not one of the candidate bases (${bases.candidates.map((c) => c.ref).join(', ')})`);
  log(`base check: the base was prepared at the start of the build: only ${prepared} is checked (it is on the agent already, so this is the listing)`);
  return { ...bases, candidates: kept };
}

/** The record of the choice, for `build win` and for whoever reads the workspace. */
function writeChoice(chosen, deps) {
  const write = deps.writeFile ?? writeFileSync;
  const file = path.join(ROOT, 'dist', 'win-base.json');
  if (deps.writeFile === undefined) mkdirSync(path.dirname(file), { recursive: true });
  const tried = chosen.results.map(({ ref, ok, listed, missingNeeded, reason }) => ({ ref, ok, listed, missingNeeded, reason }));
  write(file, `${JSON.stringify({ ref: chosen.ref, tried }, null, 2)}\n`);
}

/**
 * `base win`: the Windows image's base, chosen by evidence (scripts/ci-images-base.mjs): the system DLLs the shipped programs import, from their PE
 * import tables on this host, against each candidate base in order (disk first, a pull, one short container that lists System32).
 */
async function chooseWindowsBase({ platform, sha, prepared }, deps) {
  if (platform !== 'win') throw new Error('only the Windows image has a base to choose: base win');
  const base = await import('./ci-images-base.mjs');
  const { loadManifest, platformKey, VENDOR_TOOLS } = await import('./tools-manifest.mjs');
  const toolsDir = deps.toolsDir ?? path.join(ROOT, VENDOR_TOOLS, platformKey('win32', 'x64'));
  const loaded = deps.bases ?? base.loadBases();
  const bases = prepared ? onlyPrepared(loaded, prepared, deps.log) : loaded;
  const needs = deps.needs ?? base.shippedNeeds({ manifest: deps.manifest ?? loadManifest(), toolsDir, installedByDockerfile: bases.installedByDockerfile });
  deps.log(base.needsLine(needs));
  for (const problem of needs.problems ?? []) deps.log(`WARNING base check: could not read ${problem}`);
  const chosen = await base.chooseBase({
    ...bases,
    ...needs,
    run: deps.run,
    statfs: deps.statfs ?? statfsSync,
    log: deps.log,
    name: containerName(platform, sha),
    runFlags: PLATFORMS.win.runFlags,
    removeContainer,
    spawn: deps.spawn,
    timers: deps.timers,
    workspace: deps.workspace,
  });
  writeChoice(chosen, deps);
  deps.log(`base check: the base for this build is ${chosen.ref}`);
}

/** The Windows context: the build folder checked, then Dockerfile.windows beside it in dist/. */
async function prepareWindowsContext({ version }, deps) {
  const files = deps.files ?? { exists: (p) => existsSync(path.join(ROOT, p)), read: (p) => readFileSync(path.join(ROOT, p), 'utf8') };
  const { loadManifest, platformKey, toolsOf } = await import('./tools-manifest.mjs');
  const manifest = deps.manifest ?? loadManifest();
  const shippedTools = Object.entries(toolsOf(manifest, platformKey('win32', 'x64'))).filter(([, tool]) => tool.ships === true).map(([tool]) => tool);
  const problems = buildFolderProblems({ version, shippedTools, files });
  if (problems.length > 0) throw new Error(`the Windows build folder is not complete:\n- ${problems.join('\n- ')}`);
  (deps.copyFile ?? copyFileSync)(path.join(ROOT, IMAGE_FILE), path.join(ROOT, 'dist', IMAGE_FILE));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // the real docker pull, the real clock and the workspace's own drive are wired HERE and nowhere else: the base check's library has no default for them
  const real = {
    spawn: (command, args) => spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }),
    timers: { now: () => Date.now(), setTimeout: startTimer, clearTimeout: cancelTimer },
    workspace: process.cwd(),
  };
  process.exitCode = await runCommand(process.argv.slice(2), process.env, real);
}
