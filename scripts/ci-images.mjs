// scripts/ci-images.mjs — the Jenkins build agent's side of a release: the arm64 image of the same commit and version (the Windows container image is gone).
//
//   node scripts/ci-images.mjs engine <arm64>   the Docker engine here must answer as linux/arm64, else exit 1
//   node scripts/ci-images.mjs build <arm64>    build the image from the repo's Dockerfile
//   node scripts/ci-images.mjs check <arm64>    run the image once, wait for GET /api/health, require a clean `docker stop -t 90` (STOP_TIMEOUT_S), remove the container (by its id, always)
//   node scripts/ci-images.mjs ready <arm64>    right before the release's tag: the engine answers as this platform and the image this build made is still here, else exit 1 (no version is consumed); the registry's answer is printed, never a reason to refuse
//   node scripts/ci-images.mjs push <arm64>     tag and push the platform tags (the release's git tag exists by then)
//   node scripts/ci-images.mjs tags <arm64>     print the tags the push would make
//   node scripts/ci-images.mjs clean <arm64>    remove this build's check container (by name, with its volumes), then its images, by name (never a prune)
//   node scripts/ci-images.mjs sweep <arm64>    remove check containers an earlier aborted build left (names aim-ci-<suffix>-<sha8> only)
//   node scripts/ci-images.mjs gate             the Release stage's rule: exit 1, naming what is missing, when the platform image is on and not built, the Windows app
//                                               (DESKTOP_APP=on) was not delivered by its lane (DESKTOP_APP_DONE=yes), or the Linux AppImages (APPIMAGES=on) were not both
//                                               delivered by their two lanes (APPIMAGES_DONE lists the architectures, x64 and arm64, comma separated)
//   node scripts/ci-images.mjs mode             print on or off from AIM_PLATFORM_IMAGES (unset = on), or fail for any other value
//
// Inputs, from the environment the Jenkinsfile sets: BRANCH_NAME, VERSION (what scripts/ci-version.sh printed), SHA (the first 8 characters of
// the built commit), COMMIT (all 40) and TARGET (the registry path, <registry>/hotdogstudio/aim); `engine` needs only what it names.
//
// The tags (the controller's own linux/amd64 image owns the bare ones: :<version>, :<sha8> and, on main, :latest; the agent never pushes those, and
// pushes no :<sha8> tag of its own: the owner dropped them, so a release is three tags in the registry on a sprint branch (the controller's :<sha8> and :<version>, the agent's one) and five on main (the controller's three, the agent's two)):
//   arm64   :<version>-arm64   and on main :latest-arm64
// Which branches release is scripts/ci-release.mjs's `decide`; the tag names are its `plan`'s image tags with the platform's suffix (the tests
// compare the two). Everything that touches docker, the file system or the clock is injected, so scripts/ci-images.test.mjs drives it with
// recorded fakes; `main` wires the real ones. No shell string is built: docker gets an argument array.
import { execFileSync, spawnSync } from 'node:child_process';
import console from 'node:console';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { decide } from './ci-release.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const { AbortSignal, fetch } = globalThis;
const SOURCE_URL = 'https://github.com/hotdog-Studio/aim';
// AIM's own licence, as an SPDX identifier; the image's THIRD-PARTY-NOTICES.md names the programs it carries and their licences.
const LICENCE = 'MIT';

/**
 * The platform image: the tag suffix, the engine it needs, the local name, what the start check runs and how long it waits. The table has one entry (the arm64 image);
 * every function takes the platform as a parameter, so a later platform is a new entry and not a new code path.
 */
export const PLATFORMS = {
  arm64: { suffix: 'arm64', engine: 'linux/arm64', local: 'aim-ci-arm64', node: 'node', waitMs: 180_000, runFlags: [] },
};

/** The platform named on the command line, or a thrown message. */
export function platformOf(name) {
  if (!Object.hasOwn(PLATFORMS, name ?? '')) throw new Error(`unknown platform '${name ?? ''}' (arm64)`);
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
  '--label', `org.opencontainers.image.licenses=${LICENCE}`,
];

/**
 * The `docker build` arguments. arm64: the repo's own Dockerfile, exactly the build arguments of the amd64 image (no memory cap, by design), the checkout as
 * the context.
 */
export function buildArgs({ platform, version, sha, commit }) {
  return ['build', '-f', 'Dockerfile', '--build-arg', `NEXT_PUBLIC_APP_VERSION=${version}`, '--build-arg', `APP_VERSION=${version}`, ...labels({ version, commit }), '-t', localRef(platform, sha), '.'];
}

/**
 * The command the start check runs inside the container: GET /api/health on its own loopback, the body printed when the answer is 200. When it is not,
 * the REASON is printed (`HTTP 500`, or the connection error's code such as ECONNREFUSED) and the exit code is 1, so the poll that failed says why
 * (a poll that only said "Command failed: docker exec ..." did not say why it failed). The script ends by itself with `process.exitCode` set, never `process.exit()`, which can cut output
 * that is still being written to a pipe (a cut answer would be an unparseable one, polled until the whole bound). No double quote anywhere (one argument for `docker exec`, safe in any shell).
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
    throw new Error(`the ${suffix} image needs a ${engine} Docker engine, but docker answers '${answer}'.`);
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
 * A monitoring rule for a container that has gone needs this pattern: `aim-ci-arm64-[0-9a-f]{8}`.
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
 * A run that failed on argon2 wrote the same ten-line error six times and the check showed none of it as the container's log.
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

/** The daemon's own sentence out of a failed `docker run` (its stderr, read because the call is quiet), else the error's first line. */
function daemonWords(error) {
  const stderr = typeof error.stderr === 'string' ? error.stderr : String(error.stderr ?? '');
  const lines = stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.find((line) => /Error response from daemon/i.test(line)) ?? lines[0] ?? String(error.message).split(/\r?\n/)[0];
}

/** `docker run` failed: said in one line with the daemon's words. */
function sayRunFailure({ error, log }) {
  log(`start check: docker run failed: "${daemonWords(error)}"`);
}

/** A container log line that tells the stop: the supervisor's, the worker's own "<what> received; shutting down". */
const tellsTheStop = (line) => line.startsWith('start: ') || line.includes(' received; shutting down') || line.startsWith('shutdown failed');

/**
 * The `-t` of the start check's `docker stop`. The Linux image stops in at most the supervisor's 38 s kill delay,
 * so 90 s leaves room for the engine's own answer.
 */
export const STOP_TIMEOUT_S = 90;
const STOP = `docker stop -t ${STOP_TIMEOUT_S}`;

/** Docker's timestamp in front of a line of `docker logs --timestamps` (RFC 3339 with nanoseconds, fixed width, so the text sorts by time). */
const STAMPED = /^(\d{4}-\d{2}-\d{2}T\S+Z) (.*)$/;

/**
 * The lines of `docker logs --timestamps` in time order: docker hands each stream apart (stdout, then stderr, when both are read), so the worker's stdout
 * and the supervisor's stderr are sorted by docker's own timestamps. `text` is the line without its stamp.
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
 * A check that passed ends with the stop the image will get in use, and REQUIRES it to be clean: `docker stop -t 90`, then the container's exit code
 * and its last 40 log lines. Exit 0, which the Linux supervisor gives only when every child stopped cleanly after the signal (a SIGKILL after the
 * grace is 137); it says no last line (exit 0 and only the worker's "SIGTERM received; shutting down"). The stop's own lines and how long it took are
 * printed either way; a stop that is not clean prints the last 40 lines and throws, so the check fails before the release is tagged (no version is consumed). The
 * caller's `finally` removes the container whatever happens.
 */
function requireCleanStop({ platform, run, id, log, now }) {
  const began = now();
  // docker's own wait is STOP_TIMEOUT_S; the bound on the command adds the terminate and the engine's answer
  const stopped = tryRun(run, ['stop', '-t', String(STOP_TIMEOUT_S), id], { timeoutMs: (STOP_TIMEOUT_S + 90) * 1000 }) !== undefined;
  const took = Math.round((now() - began) / 1000);
  const image = `the ${platform} image`;
  if (!stopped) {
    log(`start check: ${STOP} failed or took too long`);
    throw new Error(`${image} did not stop cleanly on ${STOP}: ${STOP} failed or took too long`);
  }
  const code = tryRun(run, ['inspect', '--format', '{{.State.ExitCode}}', id], { quiet: true })?.trim() || 'unknown';
  const lines = inTimeOrder(tryRun(run, ['logs', '--timestamps', '--tail', '40', id], { both: true }) ?? '');
  const story = lines.filter(({ text }) => tellsTheStop(text)).map(({ line }) => line);
  const clean = code === '0';
  log(`start check: ${STOP} took ${took} s: the container exited with ${code}${clean ? ': a clean stop' : ''}`);
  if (story.length > 0) log(`start check: the stop, as the container told it (by docker's timestamps):\n${story.join('\n')}`);
  if (clean) return;
  log(`start check: the container's last 40 lines, by docker's timestamps (the stop failed):\n${lines.length > 0 ? lines.map(({ line }) => line).join('\n') : '(none)'}`);
  throw new Error(`${image} did not stop cleanly on ${STOP}: it exited with ${code}`);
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
    sayRunFailure({ error, log });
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
      // the web never answered, so the probe cannot run: say whether the native modules load (a cause the web's own log can hide)
      tryDiagnose(diagnose, exec, log);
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

/** Tags and pushes each platform tag, in order. */
export function pushImages({ branch, version, sha, target, platform, run, log = () => undefined }) {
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

/** The platform image a release needs, by the key the stages use, and what it is called in a message. */
const IMAGE_LABELS = { arm64: 'linux/arm64 (:<version>-arm64)' };

/** The Windows app the lane on the windows-desktop agent delivers, as a release's gate names it. */
const DESKTOP_LABEL = 'the Windows app (the installer and the zip, from the windows-desktop lane)';

/** The architectures an AppImage is delivered for, one lane each, as a release's gate asks for them. */
export const APPIMAGE_ARCHES = ['x64', 'arm64'];

/**
 * The Release stage's rule, as a decision: with the platform image on, no tag is made for a release unless the image was built and started (`done`
 * lists the platforms whose start check passed), so a platform that cannot build consumes no version. Off: never refuses. The same rule for the Windows app:
 * with `desktop.mode` on, no tag unless `desktop.done` (the lane made the installer and the zip, and the controller checked them against the lane's
 * record); it is asked for only by a caller that passes `desktop`, so the platform image's rule above is the same without it. The same for the two Linux AppImages: with
 * `appImages.mode` on, no tag unless `appImages.done` lists both architectures (each lane recorded its AppImage, and the controller checked both against the records). Returns
 * `{ ok: true }` or `{ ok: false, message }` naming each thing that is missing.
 */
export function releaseGate({ mode, done, desktop = {}, appImages = {} }) {
  const { mode: desktopOn = 'off', done: desktopDone = false } = desktop;
  const { mode: appImagesOn = 'off', done: appImagesDone = [] } = appImages;
  const refusals = [];
  const missing = mode === 'off' ? [] : Object.keys(IMAGE_LABELS).filter((key) => !done.includes(key));
  if (missing.length > 0) {
    refusals.push(`the ${missing.map((key) => IMAGE_LABELS[key]).join(' and ')} image was not built and started for this release (AIM_PLATFORM_IMAGES is on): not tagging, no version is consumed`);
  }
  if (desktopOn === 'on' && !desktopDone) {
    refusals.push(`${DESKTOP_LABEL} was not delivered for this release (DESKTOP_APP is on): not tagging, no version is consumed`);
  }
  const lacking = appImagesOn === 'on' ? APPIMAGE_ARCHES.filter((arch) => !appImagesDone.includes(arch)) : [];
  if (lacking.length > 0) {
    refusals.push(`the Linux AppImages (${APPIMAGE_ARCHES.join(' and ')}, from their two lanes) were not both delivered for this release (APPIMAGES is on; missing: ${lacking.join(' and ')}): not tagging, no version is consumed`);
  }
  return refusals.length === 0 ? { ok: true } : { ok: false, message: refusals.join('; ') };
}

/** The Jenkins global `AIM_PLATFORM_IMAGES`: unset, empty or `on` = the platform image is required; `off` = the build is linux/amd64 only. Anything else is refused. */
export function platformImagesMode(value) {
  if (value === undefined || value === '' || value === 'on') return 'on';
  if (value === 'off') return 'off';
  throw new Error(`AIM_PLATFORM_IMAGES is '${value}': it must be unset, 'on' (the platform image required) or 'off' (linux/amd64 only)`);
}

/** The build's `DESKTOP_APP`: unset or empty = off (no Windows app is asked for), `on` = the release needs it; anything else is refused. */
export function desktopAppMode(value) {
  if (value === undefined || value === '' || value === 'off') return 'off';
  if (value === 'on') return 'on';
  throw new Error(`DESKTOP_APP is '${value}': it must be unset, 'on' (the Windows app required) or 'off'`);
}

/** The build's `APPIMAGES`: unset, empty or off = no AppImage is asked for, `on` = the release needs both; anything else is refused. */
export function appImagesMode(value) {
  if (value === undefined || value === '' || value === 'off') return 'off';
  if (value === 'on') return 'on';
  throw new Error(`APPIMAGES is '${value}': it must be unset, 'on' (both AppImages required) or 'off'`);
}

const VARS = {
  engine: [],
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
    log(`usage: ci-images.mjs ${Object.keys(VARS).join('|')} [<arm64>] (mode and gate take no platform)`);
    return 2;
  }
  const missing = VARS[command].filter((key) => !env[key]);
  if (missing.length > 0) {
    log(`ci-images: ${command} needs ${missing.join(', ')}`);
    return 2;
  }
  try {
    const platform = ['mode', 'gate'].includes(command) ? undefined : name;
    if (platform !== undefined) platformOf(platform);
    const input = { branch: env.BRANCH_NAME, version: env.VERSION, sha: env.SHA, commit: env.COMMIT, target: env.TARGET, platform };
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
    case 'build': {
      run(buildArgs(input), { show: true });
      const os = checkImagePlatform({ platform, ref: localRef(platform, input.sha), run });
      log(`built ${localRef(platform, input.sha)} (${os})`);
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
      // DESKTOP_APP (on/off, the Version stage's answer for the Windows app) and DESKTOP_APP_DONE (`yes` once the controller checked what the lane delivered)
      const desktop = { mode: desktopAppMode(deps.desktopMode ?? process.env.DESKTOP_APP), done: (deps.desktopDone ?? process.env.DESKTOP_APP_DONE ?? '') === 'yes' };
      // APPIMAGES (on/off, the Version stage's answer for the Linux AppImages) and APPIMAGES_DONE (the architectures whose AppImage the controller checked, comma separated, may be empty)
      const appImages = { mode: appImagesMode(deps.appImagesMode ?? process.env.APPIMAGES), done: (deps.appImagesDone ?? process.env.APPIMAGES_DONE ?? '').split(',').filter(Boolean) };
      const verdict = releaseGate({ mode: platformImagesMode(deps.gateMode ?? process.env.PLATFORM_IMAGES), done, desktop, appImages });
      if (!verdict.ok) throw new Error(verdict.message);
      log('platform images: nothing stops the tag');
      if (desktop.mode === 'on') log('the Windows app: delivered and checked, nothing stops the tag');
      if (appImages.mode === 'on') log('the Linux AppImages: both delivered and checked, nothing stops the tag');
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
  const { pinsOf } = await import('./assert-lane-tools.mjs');
  const pins = deps.pins ?? pinsOf(readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8'), readFileSync(path.join(ROOT, 'scripts', 'ascmhl-requirements.txt'), 'utf8'));
  const spec = probe.probeSpec({ platform, pins });
  const prove = async (exec) => {
    const problems = await probe.proveImage({ spec, exec, now, sleep, log, heic: (deps.readFile ?? readFileSync)(path.join(ROOT, 'test', 'fixtures', 'heic', 'scene-320.heic')) });
    // the image's own deploy is asked here, as a warning (the build folder's is proved at build time: build-app's checkLockedVersions)
    probe.checkImageLock({ exec, dir: '/app/worker', lockText: (deps.readFile ?? readFileSync)(path.join(ROOT, 'pnpm-lock.yaml'), 'utf8'), log });
    return problems;
  };
  return { prove, diagnose: (exec) => probe.diagnoseModules({ spec, exec, log }) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCommand(process.argv.slice(2), process.env);
}
