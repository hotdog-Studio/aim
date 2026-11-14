// scripts/ci-images-probe.mjs — what the start check of a platform image proves besides `/api/health` (scripts/ci-images.mjs `check`): that the programs
// the image is meant to ship start INSIDE the container, that sharp loads there, and that a first user can be created and sign in (which proves the password hash in the web). It is a start check, not a
// test lane: one `docker exec <container> node -e <script>` that asks the running worker which tools it found (GET /api/state, health.tools: found, and
// the path it resolved), starts each by that path with the flags of the real-tool lane, and hands back what each one printed.
//
// The JUDGEMENT is the lane's own (scripts/assert-lane-tools.mjs `checkTools` over `probesFor` of scripts/lane-tools.mjs: the invocation and the expected
// answer that passed for every tool on Windows on 2026-11-13 and pass on Linux in the gate), run here, outside the container, on the output the container
// returned. So the probe and the lane agree by construction and no guess about a tool's wording is made here. A tool the lane has no entry for is
// judged only by "starts, exits 0 or 255, printed something" (`generic`).
//
// The check container runs the image AS SHIPPED, with the login ON (no AIM_AUTH, no AIM_PUBLIC_URL): the probe first proves the sign-in itself, the way a
// first visitor meets it: POST /api/auth/setup creates the first user (a throwaway name and a random password the script makes inside the container, keeps in
// one file there so a retry can sign in again, and never prints; the container and its volumes are removed afterwards), POST /api/auth/login signs in and gives
// the session cookie, and every later request of the probe (GET /api/state, GET /api/notifications) carries that cookie. That path hashes and verifies a
// password with @node-rs/argon2 inside the web server, so it is the proof that nobody is locked out of the image, on either platform. A 4xx answer ends the
// probe at once, saying which step (setup, login, state) and what; a 5xx is retried until the bound (the worker answers a moment after the web does).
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
 * `node_modules` it is) and the password hash as the web loads it (`argon2Module`); both are hard. `hard: false` would make a failure a WARNING, not a red.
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
      argon2Module(app, join),
    ],
  };
}

/**
 * The password hash as the web loads it. Next's standalone output does NOT put @node-rs/argon2 where `require('@node-rs/argon2')` finds it: the package is
 * in the output's pnpm store, and the server bundle asks for it by a hashed name, `@node-rs/argon2-<hash>`, which is a link (Linux) or a copy (the build
 * folder) in `web/apps/web/.next/node_modules/@node-rs/`, found from the bundle's own folder (`.next/server/chunks`). So the probe lists that folder for
 * `argon2-*` and requires what is there from a file in `.next/server/chunks`: the same lookup, with the hash read from the folder instead of guessed.
 */
function argon2Module(app, join) {
  const next = join(app, 'web', 'apps', 'web', '.next');
  return { name: '@node-rs/argon2', from: join(next, 'server', 'chunks', 'probe.js'), hashedIn: join(next, 'node_modules', '@node-rs'), scope: '@node-rs/', prefix: 'argon2-', hard: true };
}

function shippedByManifest(manifest) {
  const tools = Object.entries(manifest?.platforms?.['win32-x64']?.tools ?? {}).filter(([, tool]) => tool.ships === true);
  const groups = Object.fromEntries(tools.map(([name, tool]) => [name, tool.provides ?? [name]]));
  return { groups, names: new Set(Object.values(groups).flat()) };
}

/** The modules as data for the script: what to load and from where; the verdict (`hard`) stays outside. */
const flatModules = (spec) => spec.modules.map(({ name, from, hashedIn, scope, prefix }) => ({ name, from, hashedIn, scope, prefix }));

/** The probe as the argument list of `docker exec <container> ...`: `node -e <script>`. Only data goes in: the lane's expectations stay outside. */
export function probeCommand(spec) {
  const flat = {
    tools: spec.probes.map(({ name, args }) => ({ name, args })),
    modules: flatModules(spec),
    credFile: spec.credFile,
  };
  const encoded = Buffer.from(JSON.stringify(flat)).toString('base64');
  return ['node', '-e', SCRIPT.replace('__SPEC__', encoded)];
}

/** What the script prints and exits with when a step does not answer as it must: `{ httpStatus, step }` and this code. */
export const EXIT_HTTP = 3;

/** The name of the throwaway first user the probe creates in the check container (the password is random and never leaves the container). */
export const CHECK_USER = 'aim-check';

// The end of both scripts: an END thrown by `end` is the planned way out; anything else is printed and is exit code 1.
const CATCH_END = '})().catch(e=>{if(e!==END){console.log(String(e));process.exitCode=1}})';

// The module loader, shared by the whole probe and by the module check alone (`moduleCommand`): needs `spec`, `out`, `fs`, `nl`.
const MODULES = [
  "const {createRequire}=require('module');",
  // napi-rs's loader throws one 'Cannot find native binding' whose real cause (a missing DLL, the file it tried) is in error.cause, newest attempt first; the chain is returned, each message cut before its 'Require stack'
  "const chain=(e)=>{const o=[];for(let c=e;c&&o.length<10;c=c.cause)o.push(String(c.message).split(String.fromCharCode(13)).join('').split(nl).join(' ').split(' Require stack')[0].slice(0,220));return o.join(' <- ')};",
  'for(const m of spec.modules){try{let name=m.name;',
  "if(m.hashedIn){const f=fs.readdirSync(m.hashedIn).find(n=>n.startsWith(m.prefix));if(!f)throw new Error('no '+m.prefix+'* folder in '+m.hashedIn);name=m.scope+f}",
  'const mod=createRequire(m.from)(name);',
  "if(m.name==='sharp'){await mod({create:{width:1,height:1,channels:3,background:'#ffffff'}}).jpeg().toBuffer()}else{if(!mod.verifySync(mod.hashSync('probe'),'probe'))throw new Error('the hash does not verify')}",
  "out.modules.push({name:m.name,status:'ok'})}catch(e){out.modules.push({name:m.name,status:'fails',error:chain(e)})}}",
].join('');

// One line, single quotes only, no backslash (String.fromCharCode(10) for a newline): see the header. The steps: sign in (setup, login), ask the worker's
// tools through the web with the session, start each tool, load the modules, ask the notifications.
const SCRIPT = [
  "const END={};(async()=>{const spec=JSON.parse(Buffer.from('__SPEC__','base64').toString());",
  "const out={tools:[],modules:[]};const cp=require('child_process'),fs=require('fs'),os=require('os'),pa=require('path'),cr=require('crypto');",
  "const base='http://127.0.0.1:8000';const nl=String.fromCharCode(10);",
  // the script ends by itself (a throw of END to the last catch) with process.exitCode set: process.exit() right after a console.log can cut the output on a pipe
  'const end=(o,c)=>{console.log(JSON.stringify(o));process.exitCode=c;throw END};',
  `const stop=(step,res)=>end({httpStatus:res.status,step},${EXIT_HTTP});`,
  "const file=spec.credFile||pa.join(os.tmpdir(),'aim-check-login.json');let cred;let fresh=false;",
  `try{cred=JSON.parse(fs.readFileSync(file,'utf8'))}catch(e){cred={username:'${CHECK_USER}',password:cr.randomUUID()};fs.writeFileSync(file,JSON.stringify(cred));fresh=true}`,
  "const post=(p,b)=>fetch(base+p,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)});",
  "const setup=await post('/api/auth/setup',{username:cred.username,password:cred.password,confirm:cred.password});",
  'if(setup.status!==201&&!(setup.status===409&&!fresh))stop(\'setup\',setup);',
  "const login=await post('/api/auth/login',{username:cred.username,password:cred.password});if(login.status!==200)stop('login',login);",
  "const cookie=(login.headers.getSetCookie().find(c=>c.startsWith('aim_session='))||'').split(';')[0];const csrf=(await login.json()).csrf;",
  "out.login={setup:setup.status,login:login.status,session:cookie!==''&&typeof csrf==='string'};",
  "const get=(p)=>fetch(base+p,{headers:{cookie}});",
  "const res=await get('/api/state');if(!res.ok)stop('state',res);",
  'const state=await res.json();const list=((state.health||{}).tools)||[];',
  'if(list.length===0)end({pending:true},1);',
  'for(const t of spec.tools){const e=list.find(x=>x.name===t.name);',
  "if(!e){out.tools.push({name:t.name,state:'unlisted'});continue}",
  "if(!e.found||!e.path){out.tools.push({name:t.name,state:'missing'});continue}",
  `const r=cp.spawnSync(e.path,t.args,{encoding:'utf8',timeout:${PROBE_TIMEOUT_MS},windowsHide:true,stdio:['ignore','pipe','pipe']});`,
  "out.tools.push({name:t.name,state:'answered',path:e.path,status:r.status,signal:r.signal,out:((r.stdout||'')+(r.stderr||'')).slice(0,8000),errorCode:r.error?r.error.code:undefined,errorMessage:r.error?String(r.error.message):undefined})}",
  MODULES,
  "try{const n=await get('/api/notifications');out.notifications=n.status+' '+(await n.text()).slice(0,2000)}catch(e){out.notifications='no answer: '+String(e.message)}",
  'console.log(JSON.stringify(out))',
  CATCH_END,
].join('');

const MODULE_SCRIPT = [
  "const END={};(async()=>{const spec=JSON.parse(Buffer.from('__SPEC__','base64').toString());",
  "const out={modules:[]};const fs=require('fs');const nl=String.fromCharCode(10);",
  MODULES,
  'console.log(JSON.stringify(out))',
  CATCH_END,
].join('');

/** `node -e <script>` that only loads the modules (no sign-in, no tools): what the check asks after a container that never answered /api/health, to say why. */
export function moduleCommand(spec) {
  const encoded = Buffer.from(JSON.stringify({ modules: flatModules(spec) })).toString('base64');
  return ['node', '-e', MODULE_SCRIPT.replace('__SPEC__', encoded)];
}

/**
 * Said after a start check that failed before the probe could run (the web never answered): loads the native modules inside the container and logs, per
 * module, that it loads or the chain of messages of why not (napi-rs's loader hides a missing DLL under "Cannot find native binding"; the cause is in it).
 * Never throws: a diagnosis that cannot run says so.
 */
export function diagnoseModules({ spec, exec, log }) {
  try {
    const { modules } = JSON.parse(exec(moduleCommand(spec), { timeoutMs: 120_000 }));
    for (const m of modules) log(m.status === 'ok' ? `start check: diagnosis: ${m.name} loads` : `start check: diagnosis: ${m.name} does not load: ${m.error}`);
  } catch (error) {
    log(`start check: diagnosis: the module check could not run (${String(error.message).split('\n')[0]})`);
  }
}

/** What a container's answer for one program looks like to the lane's `checkTools`: spawnSync's result shape. */
const spawnShape = (r) => ({
  status: r.status,
  signal: r.signal,
  stdout: r.out ?? '',
  stderr: '',
  error: r.errorCode || r.errorMessage ? Object.assign(new Error(r.errorMessage ?? r.errorCode), { code: r.errorCode }) : undefined,
});

/** What each step of the probe is, in words. */
const STEPS = { setup: 'first-run setup (POST /api/auth/setup)', login: 'sign-in (POST /api/auth/login)', state: 'GET /api/state (with the session the sign-in gave)' };

/** The words for a step that did not answer as it must: nobody can sign in to an image whose setup or login fails. */
export function httpProblem(status, step = 'state') {
  return `${STEPS[step] ?? step} answered HTTP ${status} inside the container${step === 'state' ? ', not 200' : ''}`;
}

/** One program's problem: not found, or what the lane's `checkTools` says of what it printed; undefined when it is fine or not asked. */
function programProblem(p, r) {
  if (r?.state === 'missing') return `${p.name}: the worker did not find it (it is meant to ship in the image)`;
  if (r?.state !== 'answered') return undefined;
  const [verdict] = checkTools([p], () => spawnShape(r));
  return verdict.ok ? undefined : `${p.name}: ${r.path} ${verdict.problem}`;
}

/** The sign-in's finding: the first user was created (201, or 409 on a retry) and the login gave a session cookie and a CSRF token. */
function loginProblem(login) {
  if (login === undefined) return 'sign-in: the probe did not report it';
  if (login.session !== true) return 'sign-in: the login answered but gave no session cookie or no CSRF token';
  return undefined;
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
 * lane's `checkTools`; a program it does not list is not asked (the group rule still needs at least one listed program per group). The sign-in and
 * every hard module (sharp, the password hash) are problems.
 */
export function probeProblems(report, spec) {
  const byName = new Map((report.tools ?? []).map((t) => [t.name, t]));
  const problems = spec.probes.map((p) => programProblem(p, byName.get(p.name))).filter((line) => line !== undefined);
  for (const { group, names } of spec.groups) {
    if (names.every((n) => (byName.get(n)?.state ?? 'unlisted') === 'unlisted')) problems.push(`${group}: the worker lists none of ${names.join(', ')} (the image is meant to ship it)`);
  }
  const signIn = loginProblem(report.login);
  if (signIn !== undefined) problems.push(signIn);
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
 * What one failed round says, in a short line: what the script printed (the worker has no tools yet; the HTTP status of a step; the error its own catch printed),
 * else the error's first line. `execFileSync` starts its message with the whole command (`Command failed: docker exec <id> node -e <the script>`, several KB),
 * which is never the reason.
 */
function failureWords(error, printed) {
  if (printed?.pending === true) return 'the worker lists no tools yet';
  if (printed?.httpStatus !== undefined) return `HTTP ${printed.httpStatus} at ${printed.step ?? 'state'}`;
  const out = typeof error.stdout === 'string' ? error.stdout.trim().split('\n')[0].slice(0, 200) : '';
  if (out !== '') return out;
  const first = String(error.message).split('\n')[0];
  return first.startsWith('Command failed:') ? `docker exec exited ${error.status ?? 'abnormally'} and printed nothing` : first.slice(0, 200);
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
      const printed = printedBy(error);
      const status = printed?.httpStatus;
      if (status !== undefined && status < 500) return [httpProblem(status, printed.step)];
      last = failureWords(error, printed);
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
  if (report.login?.session === true) log(`start check: probe: signed in as a throwaway first user (setup HTTP ${report.login.setup}, login HTTP ${report.login.login}): the password hash works in the web`);
  if (report.notifications !== undefined) {
    log(`start check: notifications: ${String(report.notifications).trim().slice(0, 2000)}`);
    if (/Windows helper/.test(report.notifications)) log('start check: WARNING the worker reports a problem with the Windows helper (a container may not allow its job object); see the log above');
  }
  for (const w of warnings) log(`start check: WARNING ${w}`);
  return problems;
}
