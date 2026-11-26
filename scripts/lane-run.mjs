// The docker side of the real-tool lane (Task 171), apart from scripts/preflight-lane.mjs so it can be driven by an injected runner:
// what runs in the container, how the JUnit report comes back, and the run itself.
//
// The report comes back on the container's stdout, base64 between two marker lines, and the container is started with `--rm`: no
// stopped container is left to fetch it from, so another build's `docker system prune` (the push job's Cleanup stage) cannot take the
// report away, and a lane that dies leaves nothing behind. The block is not echoed to the build log.
//
// The lane runs TWO passes in one container (Task 230d, design 6.10), each with a report of its own: the FIRST on the image's own tools, found on PATH (installed from apt and the
// projects' releases; what the lane always proved), the SECOND on the tools `tools:fetch` put into the image (/opt/aim-tools/linux-<arch>): `preflight:lane:native` in its Linux mode,
// with the floor check, the resolver asked with PATH empty and the suites on the fetched copies. The container prints one line with both exit codes, so a failure says which pass it was.
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { LANE_HOOK_TIMEOUT_MS, LANE_SUITES } from './lane-suites.mjs';

export const REPORT = 'results/vitest-lane/test-results.xml';
/** The second pass's report (scripts/preflight-lane-native.mjs, REPORT_BUNDLED), apart from the first pass's. */
export const REPORT_BUNDLED = 'results/vitest-lane-bundled/test-results.xml';
export const BEGIN = '<<<AIM-LANE-JUNIT-BEGIN>>>';
export const END = '<<<AIM-LANE-JUNIT-END>>>';
export const BEGIN_BUNDLED = '<<<AIM-LANE-BUNDLED-JUNIT-BEGIN>>>';
export const END_BUNDLED = '<<<AIM-LANE-BUNDLED-JUNIT-END>>>';
/** The report blocks, in the order the container prints them. */
const BLOCKS = [[BEGIN, END], [BEGIN_BUNDLED, END_BUNDLED]];
/** The line the container prints when both passes ran: `<<<AIM-LANE-PASSES first=<code> bundled=<code>>>>`. */
const PASSES_LINE = /<<<AIM-LANE-PASSES first=(\d+) bundled=(\d+)>>>/;
/** What a pass is called in what the lane says about a failure. */
export const PASS_NAMES = { first: "the first pass (the image's own tools, found on PATH)", bundled: 'the second pass (the tools fetched into the image)' };
/** `docker run` itself failed (daemon error, image gone): nothing of the lane ran. */
export const DOCKER_FAILED = 125;

/**
 * The shell the container runs in /w (the lane image's workspace, dependencies installed): extract the tree from stdin, ask the tools,
 * run the suites (the first pass: the image's own tools on PATH), print the report whatever the suites' outcome, then the second pass (the tools fetched into the
 * image, `preflight:lane:native` in its Linux mode: whatever the first pass did, so one run shows both), print its report, give both exit codes on one line and exit
 * with the first pass's code when it failed, else the second's. The explicit --passWithNoTests=false: a suite list that matched nothing must fail the run (vitest reads the root
 * config's value only).
 */
export function inContainer(suites = LANE_SUITES) {
  const printReport = (file, begin, end) => `if [ -f ${file} ]; then echo; echo '${begin}'; base64 -w0 ${file}; echo; echo '${end}'; fi`;
  return [
    'set -u',
    'cd /w && tar -xf - || exit 1',
    'node scripts/assert-lane-tools.mjs || exit 1',
    `pnpm exec vitest run --project worker ${suites.join(' ')} --passWithNoTests=false --reporter=default --reporter=junit --outputFile.junit=${REPORT} --hookTimeout=${LANE_HOOK_TIMEOUT_MS}`,
    'code=$?',
    printReport(REPORT, BEGIN, END),
    "echo 'preflight:lane: the second pass: the tools fetched into the image, asked with PATH empty (AIM_BUNDLED_TOOLS_DIR=/opt/aim-tools/linux-<arch>)'",
    'AIM_BUNDLED_TOOLS_DIR=/opt/aim-tools/linux-$(node -p process.arch) node scripts/preflight-lane-native.mjs',
    'bundled=$?',
    printReport(REPORT_BUNDLED, BEGIN_BUNDLED, END_BUNDLED),
    'echo "<<<AIM-LANE-PASSES first=$code bundled=$bundled>>>"',
    'if [ $code -ne 0 ]; then exit $code; fi',
    'exit $bundled',
  ].join('\n');
}

/** The report text in the container's stdout (the first pass's, or the block between `begin` and `end`), or undefined when the block is missing or damaged. */
export function extractReport(output, begin = BEGIN, end = END) {
  const from = output.indexOf(begin);
  const to = output.indexOf(end);
  if (from === -1 || to === -1 || to < from) return undefined;
  const encoded = output.slice(from + begin.length, to).trim();
  return encoded === '' ? undefined : Buffer.from(encoded, 'base64').toString('utf8');
}

/** The exit codes of the two passes the container printed (`{ first, bundled }`), or undefined when it ended before it got so far. */
export function passCodes(output) {
  const found = PASSES_LINE.exec(output);
  return found === null ? undefined : { first: Number(found[1]), bundled: Number(found[2]) };
}

/**
 * Echoes the container's output to `write` as it arrives, except the report blocks, each of which starts at its BEGIN marker and ends after its END marker (the text between
 * the blocks, the second pass's own log, is echoed). A marker split across two chunks is held back until it can be told. `finish()` echoes what was held (and nothing of a block
 * that never ended); `text` is everything received.
 */
export class ReportFilter {
  text = '';
  #echoed = 0;
  #block;
  constructor(write) {
    this.write = write;
  }

  push(chunk) {
    this.text += chunk;
    while (this.#advance());
  }

  /** One step: leaves a block whose end has arrived, or enters one whose start has; false when there is nothing more to do until more text comes. */
  #advance() {
    if (this.#block !== undefined) {
      const end = this.text.indexOf(this.#block[1], this.#echoed);
      if (end === -1) return false;
      this.#echoed = end + this.#block[1].length;
      this.#block = undefined;
      return true;
    }
    const starts = BLOCKS.map((pair) => [pair, this.text.indexOf(pair[0], this.#echoed)]).filter(([, at]) => at !== -1);
    if (starts.length > 0) {
      const [pair, at] = starts.reduce((first, one) => (one[1] < first[1] ? one : first));
      this.write(this.text.slice(this.#echoed, at));
      this.#echoed = at;
      this.#block = pair;
      return true;
    }
    const safe = Math.max(this.#echoed, this.text.length - (Math.max(...BLOCKS.map(([begin]) => begin.length)) - 1));
    this.write(this.text.slice(this.#echoed, safe));
    this.#echoed = safe;
    return false;
  }

  finish() {
    if (this.#block === undefined) this.write(this.text.slice(this.#echoed));
    this.#echoed = this.text.length;
  }
}

/**
 * One container run on `tree` (a git tree id): the tree goes in on stdin, the exit code and the whole stdout come out. `start` is
 * scripts/run.mjs's; `gateLabel` (the gate's AIM_GATE_LABEL, or none) becomes the container's `aim-gate` label. A write error on the container's stdin (it died before reading the archive: the image pruned, a daemon error) is
 * not an exception: the container's own exit code says what happened.
 */
export function runContainer({ start, tag, tree, name, suites = LANE_SUITES, gateLabel, write = (text) => process.stdout.write(text) }) {
  return new Promise((resolve) => {
    const archive = start('git', ['archive', '--format=tar', tree], { stdio: ['ignore', 'pipe', 'inherit'] });
    // scripts/sdd/gate.mjs labels what a gate starts (AIM_GATE_LABEL) so that it can remove the container of a gate it stops or times out.
    const label = gateLabel === undefined || gateLabel === '' ? [] : ['--label', `aim-gate=${gateLabel}`];
    const docker = start('docker', ['run', '--rm', '-i', '--name', name, ...label, '--user', 'node', tag, 'sh', '-c', inContainer(suites)], {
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

/** The sentences that say how each pass ended, from the exit codes the container gave (`passes`) or, without them, from its own exit code `code`. */
function failureLines(passes, code) {
  if (passes === undefined) return [`preflight:lane: the container ended with exit ${code} before the passes reported: the first pass's tool check failed, or the container died`];
  return Object.entries(PASS_NAMES).filter(([pass]) => passes[pass] !== 0).map(([pass, name]) => `preflight:lane: ${name} failed with exit ${passes[pass]}`);
}

/**
 * The whole lane: finds or builds the image for `tree` (`ensureImage()` resolves with its tag), runs the container (once more when
 * `docker run` itself failed, e.g. the image was removed between the check and the start), writes the two passes' reports under `results` (the first pass's) and
 * `resultsBundled` (the second's), and, when both passed, has `check(reportFile)` judge the skips of each (resolves with an exit code). A failure says which pass it was.
 * Resolves with the lane's exit code.
 */
export async function runLane({ ensureImage, start, tree, name, results, resultsBundled, check, write, gateLabel }) {
  const files = { first: path.join(results, 'test-results.xml'), bundled: path.join(resultsBundled, 'test-results.xml') };
  await Promise.all(Object.values(files).map((file) => rm(file, { force: true }))); // the reports of an earlier run must not pass for this one's
  let tag = await ensureImage();
  let ran = await runContainer({ start, tag, tree, name, write, gateLabel });
  if (ran.code === DOCKER_FAILED) {
    console.error('preflight:lane: docker could not run the container; checking the image and trying once more');
    tag = await ensureImage();
    ran = await runContainer({ start, tag, tree, name, write, gateLabel });
  }
  const reports = { first: extractReport(ran.output), bundled: extractReport(ran.output, BEGIN_BUNDLED, END_BUNDLED) };
  await Promise.all([mkdir(results, { recursive: true }), mkdir(resultsBundled, { recursive: true })]);
  await Promise.all(Object.entries(reports).filter(([, report]) => report !== undefined).map(([pass, report]) => writeFile(files[pass], report)));
  if (ran.code !== 0) {
    for (const line of failureLines(passCodes(ran.output), ran.code)) console.error(line);
    return ran.code;
  }
  const missing = Object.keys(reports).filter((pass) => reports[pass] === undefined);
  for (const pass of missing) console.error(`preflight:lane: the ${pass === 'first' ? 'first' : 'second'} pass sent no JUnit report (the container ended 0)`);
  if (missing.length > 0) return 1;
  const codes = { first: await check(files.first), bundled: await check(files.bundled) };
  for (const [pass, name] of Object.entries(PASS_NAMES)) if (codes[pass] !== 0) console.error(`preflight:lane: ${name} skipped a case it should have run, or ran no case (exit ${codes[pass]})`);
  return codes.first === 0 ? codes.bundled : codes.first;
}
