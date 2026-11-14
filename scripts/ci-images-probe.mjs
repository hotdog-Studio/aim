// scripts/ci-images-probe.mjs — what the start check of a platform image proves besides `/api/health` (scripts/ci-images.mjs `check`): that the programs
// the image is meant to ship start INSIDE the container, and that sharp loads there (and, report-only, the password hash). It is a start check, not a
// test lane: one `docker exec <container> node -e <script>` that asks the running worker which tools it found (GET /api/state, health.tools: found, and
// the path it resolved), starts each by that path with the flags of the real-tool lane, and hands back what each one printed.
//
// The JUDGEMENT is the lane's own (scripts/assert-lane-tools.mjs `checkTools` over `probesFor` of scripts/lane-tools.mjs: the invocation and the expected
// answer that passed for every tool on Windows on 2026-11-13 and pass on Linux in the gate), run here, outside the container, on the output the container
// returned. So the probe and the lane agree by construction and no guess about a tool's wording is made here. A tool the lane has no entry for is
// judged only by "starts, exits 0 or 255, printed something" (`generic`).
//
// The request needs no session because the check container runs with the login off (`AIM_AUTH=off`, set in scripts/ci-images.mjs `startCheck`; with the login
// on the app answers 401). With the login off and no AIM_PUBLIC_URL the app accepts any Host; the probe asks `127.0.0.1:8000`, inside the container. A 401 or
// 403 (or any other answer that is not 200 and not a 5xx) ends the probe at once, saying so, instead of being retried.
//
// The script goes through `docker exec` as one argument that holds no double quote and no backslash (a Windows command line, a POSIX shell, both safe);
// what the probe is told (tool names, flags, module paths) travels inside it as base64 of one JSON document. The pure parts are exported for
// scripts/ci-images-probe.test.mjs.
import { Buffer } from 'node:buffer';
import path from 'node:path';
import { checkTools, PROBE_TIMEOUT_MS } from './assert-lane-tools.mjs';
import { probesFor } from './lane-tools.mjs';

/** Lane probes the image does not hold (the lane installs ascmhl itself; the Immich CLI is a package the exporter starts with AIM's own Node, not a program to start by path). */
const NOT_IN_IMAGE = new Set(['ascmhl', 'ascmhl-debug', 'immich']);

/** A program the lane has no entry for: it only has to start, exit 0 or 255 and print something. */
const generic = (name, args) => ({ name, cmd: name, args, expect: (out) => out.trim().length > 0 });

/** The Linux image's programs by what ships together; a group passes only when the worker lists at least one of its programs. */
const LINUX_GROUPS = {
  ffmpeg: ['ffmpeg', 'ffprobe'],
  rclone: ['rclone'],
  restic: ['restic'],
  dnglab: ['dnglab'],
  heif: ['heif-convert', 'heif-enc'],
  hugin: ['align_image_stack', 'enfuse', 'enblend', 'pto_gen', 'cpfind', 'cpclean', 'autooptimiser', 'pano_modify', 'hugin_executor'],
  'util-linux': ['blockdev'],
};

/** Where the build is in each image: `app` is the folder that holds `worker/`, `web/` and `start.mjs`. */
const APP_DIRS = { arm64: { app: '/app', join: path.posix.join }, win: { app: String.raw`C:\aim`, join: path.win32.join } };

/**
 * What to probe for a platform. `pins` is `pinsOf(Dockerfile, requirements)` of scripts/assert-lane-tools.mjs. arm64: the lane's Linux probes less what the
 * image does not hold, plus blockdev. win: the lane's win32 probes for the programs the manifest ships for win32-x64 (`ships: true`, over `provides`).
 * `groups`: the programs that ship together. `modules`: sharp as the worker loads it (external in its bundle: from `worker/dist/main.mjs`, whose own
 * `node_modules` it is) and the password hash from where the web server runs; `hard: false` makes a failure a WARNING, not a red (the web's external
 * package is loaded through a Next alias whose path no run has proven, so a failure of it is a warning, not a red).
 */
export function probeSpec({ platform, manifest, pins }) {
  const { app, join } = APP_DIRS[platform];
  const shipped = shippedByManifest(manifest);
  const probes =
    platform === 'win'
      ? probesFor(pins, 'win32').filter((p) => shipped.names.has(p.name))
      : [...probesFor(pins, 'linux').filter((p) => !NOT_IN_IMAGE.has(p.name)), generic('blockdev', ['--version'])];
  const groups = platform === 'win' ? shipped.groups : LINUX_GROUPS;
  return {
    probes,
    groups: Object.entries(groups).map(([group, names]) => ({ group, names: names.filter((n) => probes.some((p) => p.name === n)) })),
    modules: [
      { name: 'sharp', from: join(app, 'worker', 'dist', 'main.mjs'), hard: true },
      { name: '@node-rs/argon2', from: join(app, 'web', 'apps', 'web', 'server.js'), hard: false },
    ],
  };
}

function shippedByManifest(manifest) {
  const tools = Object.entries(manifest?.platforms?.['win32-x64']?.tools ?? {}).filter(([, tool]) => tool.ships === true);
  const groups = Object.fromEntries(tools.map(([name, tool]) => [name, tool.provides ?? [name]]));
  return { groups, names: new Set(Object.values(groups).flat()) };
}

/** The probe as the argument list of `docker exec <container> ...`: `node -e <script>`. Only data goes in: the lane's expectations stay outside. */
export function probeCommand(spec) {
  const flat = { tools: spec.probes.map(({ name, args }) => ({ name, args })), modules: spec.modules.map(({ name, from }) => ({ name, from })) };
  const encoded = Buffer.from(JSON.stringify(flat)).toString('base64');
  return ['node', '-e', SCRIPT.replace('__SPEC__', encoded)];
}

/** What the script prints and exits with when the app does not answer 200: `{ httpStatus }` and this code. */
export const EXIT_HTTP = 3;

// One line, single quotes only, no backslash (String.fromCharCode(10) for a newline): see the header.
const SCRIPT = [
  "(async()=>{const spec=JSON.parse(Buffer.from('__SPEC__','base64').toString());",
  'const out={tools:[],modules:[]};const cp=require(\'child_process\');',
  "const res=await fetch('http://127.0.0.1:8000/api/state');",
  `if(!res.ok){console.log(JSON.stringify({httpStatus:res.status}));process.exit(${EXIT_HTTP})}`,
  'const state=await res.json();const list=((state.health||{}).tools)||[];',
  "if(list.length===0){console.log(JSON.stringify({pending:true}));process.exit(1)}",
  'for(const t of spec.tools){const e=list.find(x=>x.name===t.name);',
  "if(!e){out.tools.push({name:t.name,state:'unlisted'});continue}",
  "if(!e.found||!e.path){out.tools.push({name:t.name,state:'missing'});continue}",
  `const r=cp.spawnSync(e.path,t.args,{encoding:'utf8',timeout:${PROBE_TIMEOUT_MS},windowsHide:true,stdio:['ignore','pipe','pipe']});`,
  "out.tools.push({name:t.name,state:'answered',path:e.path,status:r.status,signal:r.signal,out:((r.stdout||'')+(r.stderr||'')).slice(0,8000),errorCode:r.error?r.error.code:undefined,errorMessage:r.error?String(r.error.message):undefined})}",
  "const {createRequire}=require('module');",
  'for(const m of spec.modules){try{const mod=createRequire(m.from)(m.name);',
  "if(m.name==='sharp'){await mod({create:{width:1,height:1,channels:3,background:'#ffffff'}}).jpeg().toBuffer()}else{mod.hashSync('probe')}",
  "out.modules.push({name:m.name,status:'ok'})}catch(e){out.modules.push({name:m.name,status:'fails',error:String(e.message).slice(0,200)})}}",
  'console.log(JSON.stringify(out))})().catch(e=>{console.log(String(e));process.exit(1)})',
].join('');

/** What a container's answer for one program looks like to the lane's `checkTools`: spawnSync's result shape. */
const spawnShape = (r) => ({
  status: r.status,
  signal: r.signal,
  stdout: r.out ?? '',
  stderr: '',
  error: r.errorCode || r.errorMessage ? Object.assign(new Error(r.errorMessage ?? r.errorCode), { code: r.errorCode }) : undefined,
});

/** The words for an app that did not answer 200 to the probe. */
export function httpProblem(status) {
  if (status === 401 || status === 403) return `the app asked for a login (HTTP ${status}): the check container must run with the login off (AIM_AUTH=off)`;
  return `GET /api/state answered HTTP ${status} inside the container, not 200`;
}

/** One program's problem: not found, or what the lane's `checkTools` says of what it printed; undefined when it is fine or not asked. */
function programProblem(p, r) {
  if (r?.state === 'missing') return `${p.name}: the worker did not find it (it is meant to ship in the image)`;
  if (r?.state !== 'answered') return undefined;
  const [verdict] = checkTools([p], () => spawnShape(r));
  return verdict.ok ? undefined : `${p.name}: ${r.path} ${verdict.problem}`;
}

/** One module's finding: undefined when it loaded, else the line to report (a problem for a hard module, a warning for the others). */
function moduleFinding(m, loaded) {
  const a = loaded.find((x) => x.name === m.name);
  if (a === undefined) return `${m.name}: the probe did not report it`;
  if (a.status === 'ok') return undefined;
  return `${m.name}: does not load in the container (${a.error ?? 'no answer'}), loaded from ${m.from}`;
}

/**
 * The judgement of a probe's answer: `{ problems, warnings }`, each line naming the tool or module. Every program the worker lists goes through the
 * lane's `checkTools`; a program it does not list is not asked (the group rule still needs at least one listed program per group).
 */
export function probeProblems(report, spec) {
  const byName = new Map((report.tools ?? []).map((t) => [t.name, t]));
  const problems = spec.probes.map((p) => programProblem(p, byName.get(p.name))).filter((line) => line !== undefined);
  for (const { group, names } of spec.groups) {
    if (names.every((n) => (byName.get(n)?.state ?? 'unlisted') === 'unlisted')) problems.push(`${group}: the worker lists none of ${names.join(', ')} (the image is meant to ship it)`);
  }
  const warnings = [];
  for (const m of spec.modules) {
    const line = moduleFinding(m, report.modules ?? []);
    if (line !== undefined) (m.hard ? problems : warnings).push(line);
  }
  return { problems, warnings };
}

/** The JSON a failed `docker exec` printed (`error.stdout`), or undefined. */
function printedBy(error) {
  try {
    return JSON.parse(String(error.stdout ?? ''));
  } catch {
    return undefined;
  }
}

/**
 * Runs the probe in the container until the worker has a tools list (it is taken a moment after start) or `timeoutMs` passes, and returns the problems
 * (empty: all good); warnings are logged. An app that answers 401/403 or another non-200 (not a 5xx, which can be the worker a moment before its API
 * answers) ends it at once with that status. `exec(args, { timeoutMs })` is `docker exec <container> ...` returning stdout, throwing on a non-zero exit.
 */
export function proveImage({ spec, exec, now, sleep, timeoutMs = 90_000, intervalMs = 3000, log }) {
  const started = now();
  let last = 'no answer';
  // One round per call, the next one after the wait: sequential and bounded by `timeoutMs`, with no loop around an await.
  const round = async () => {
    let report;
    try {
      report = JSON.parse(exec(probeCommand(spec), { timeoutMs: 180_000 }));
    } catch (error) {
      const status = printedBy(error)?.httpStatus;
      if (status !== undefined && status < 500) return [httpProblem(status)];
      last = status === undefined ? String(error.message).split('\n')[0] : `HTTP ${status}`;
    }
    if (report !== undefined) return judge(report, spec, log);
    if (now() - started >= timeoutMs) return [`the probe inside the container never got a tools list within ${Math.round(timeoutMs / 1000)} s (last: ${last})`];
    await sleep(intervalMs);
    return round();
  };
  return round();
}

function judge(report, spec, log) {
  const { problems, warnings } = probeProblems(report, spec);
  const answered = report.tools.filter((t) => t.state === 'answered').length;
  const loaded = (report.modules ?? []).filter((m) => m.status === 'ok').length;
  const unlisted = report.tools.filter((t) => t.state === 'unlisted').map((t) => t.name);
  log(`start check: probe: ${answered} program(s) asked, ${loaded} module(s) loaded, ${problems.length} problem(s), ${warnings.length} warning(s)`);
  if (unlisted.length > 0) log(`start check: probe: not asked (the worker does not list them): ${unlisted.join(', ')}`);
  for (const w of warnings) log(`start check: WARNING ${w} (report-only on this first run)`);
  return problems;
}
