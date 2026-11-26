// The docker side of the real-tool lane (Task 171), apart from scripts/preflight-lane.mjs so it can be driven by an injected runner:
// what runs in the container, how the JUnit report comes back, and the run itself.
//
// The report comes back on the container's stdout, base64 between two marker lines, and the container is started with `--rm`: no
// stopped container is left to fetch it from, so another build's `docker system prune` (the push job's Cleanup stage) cannot take the
// report away, and a lane that dies leaves nothing behind. The block is not echoed to the build log.
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { LANE_HOOK_TIMEOUT_MS, LANE_SUITES } from './lane-suites.mjs';

export const REPORT = 'results/vitest-lane/test-results.xml';
export const BEGIN = '<<<AIM-LANE-JUNIT-BEGIN>>>';
export const END = '<<<AIM-LANE-JUNIT-END>>>';
/** `docker run` itself failed (daemon error, image gone): nothing of the lane ran. */
export const DOCKER_FAILED = 125;

/**
 * The shell the container runs in /w (the lane image's workspace, dependencies installed): extract the tree from stdin, ask the tools,
 * run the suites, then print the report whatever the suites' outcome and exit with it. The explicit --passWithNoTests=false: a suite
 * list that matched nothing must fail the run (vitest reads the root config's value only).
 */
export function inContainer(suites = LANE_SUITES) {
  return [
    'set -u',
    'cd /w && tar -xf - || exit 1',
    'node scripts/assert-lane-tools.mjs || exit 1',
    `pnpm exec vitest run --project worker ${suites.join(' ')} --passWithNoTests=false --reporter=default --reporter=junit --outputFile.junit=${REPORT} --hookTimeout=${LANE_HOOK_TIMEOUT_MS}`,
    'code=$?',
    `if [ -f ${REPORT} ]; then echo; echo '${BEGIN}'; base64 -w0 ${REPORT}; echo; echo '${END}'; fi`,
    'exit $code',
  ].join('\n');
}

/** The report text in the container's stdout, or undefined when the block is missing or damaged. */
export function extractReport(output) {
  const from = output.indexOf(BEGIN);
  const to = output.indexOf(END);
  if (from === -1 || to === -1 || to < from) return undefined;
  const encoded = output.slice(from + BEGIN.length, to).trim();
  return encoded === '' ? undefined : Buffer.from(encoded, 'base64').toString('utf8');
}

/**
 * Echoes the container's output to `write` as it arrives, except the report block, which starts at BEGIN. A marker split across two
 * chunks is held back until it can be told. `finish()` echoes what was held; `text` is everything received.
 */
export class ReportFilter {
  text = '';
  #echoed = 0;
  #inBlock = false;
  constructor(write) {
    this.write = write;
  }

  push(chunk) {
    this.text += chunk;
    if (this.#inBlock) return;
    const at = this.text.indexOf(BEGIN, this.#echoed);
    if (at !== -1) {
      this.#inBlock = true;
      this.write(this.text.slice(this.#echoed, at));
      this.#echoed = this.text.length;
      return;
    }
    const safe = Math.max(this.#echoed, this.text.length - (BEGIN.length - 1));
    this.write(this.text.slice(this.#echoed, safe));
    this.#echoed = safe;
  }

  finish() {
    if (!this.#inBlock) this.write(this.text.slice(this.#echoed));
    this.#echoed = this.text.length;
  }
}

/**
 * One container run on `tree` (a git tree id): the tree goes in on stdin, the exit code and the whole stdout come out. `start` is
 * scripts/run.mjs's. A write error on the container's stdin (it died before reading the archive: the image pruned, a daemon error) is
 * not an exception: the container's own exit code says what happened.
 */
export function runContainer({ start, tag, tree, name, suites = LANE_SUITES, write = (text) => process.stdout.write(text) }) {
  return new Promise((resolve) => {
    const archive = start('git', ['archive', '--format=tar', tree], { stdio: ['ignore', 'pipe', 'inherit'] });
    const docker = start('docker', ['run', '--rm', '-i', '--name', name, '--user', 'node', tag, 'sh', '-c', inContainer(suites)], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const filter = new ReportFilter(write);
    docker.stdin.on('error', () => undefined);
    archive.stdout.pipe(docker.stdin);
    docker.stdout.setEncoding('utf8');
    docker.stdout.on('data', (chunk) => filter.push(chunk));
    archive.on('exit', (code) => {
      if (code !== 0) {
        console.error(`git archive exited with ${code}`);
        docker.kill();
      }
    });
    docker.on('error', (err) => {
      console.error(`docker could not start: ${err.message}`);
      resolve({ code: 1, output: filter.text });
    });
    // 'close', not 'exit': the report block is the last and largest thing the container writes, and the pipe can still hold part of it
    // when the process has exited. 'close' follows the end of its stdio. (A promise settles once, so an 'error' before it stands.)
    docker.on('close', (code) => {
      filter.finish();
      resolve({ code: code ?? 1, output: filter.text });
    });
  });
}

/**
 * A stop (Jenkins' abort sends SIGTERM) removes the container first: `docker run` would otherwise leave it running, and the process
 * ends with the conventional 128 + signal. `proc` is the process (an emitter in the tests), `remove` removes the container, `exit` ends
 * the process.
 */
export function removeOnSignal({ proc, remove, exit }) {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    proc.on(signal, () => {
      remove();
      exit(code);
    });
  }
}

/**
 * The whole lane: finds or builds the image for `tree` (`ensureImage()` resolves with its tag), runs the container (once more when
 * `docker run` itself failed, e.g. the image was removed between the check and the start), writes the report under `results`, and, when
 * the suites passed, has `check(reportFile)` judge the skips (resolves with an exit code). Resolves with the lane's exit code.
 */
export async function runLane({ ensureImage, start, tree, name, results, check, write }) {
  const file = path.join(results, 'test-results.xml');
  await rm(file, { force: true }); // a report of an earlier run must not pass for this one's
  let tag = await ensureImage();
  let ran = await runContainer({ start, tag, tree, name, write });
  if (ran.code === DOCKER_FAILED) {
    console.error('preflight:lane: docker could not run the container; checking the image and trying once more');
    tag = await ensureImage();
    ran = await runContainer({ start, tag, tree, name, write });
  }
  const report = extractReport(ran.output);
  await mkdir(results, { recursive: true });
  if (report !== undefined) await writeFile(file, report);
  if (ran.code !== 0) return ran.code;
  if (report === undefined) {
    console.error('preflight:lane: the suites ended 0 but sent no JUnit report');
    return 1;
  }
  return check(file);
}
