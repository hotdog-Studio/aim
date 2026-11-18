// scripts/ci-images-probe.mjs — what the start check of the platform image proves besides `/api/health` (scripts/ci-images.mjs `check`): that the programs
// the image is meant to ship start INSIDE the container, that sharp loads there, and that a first user can be created and sign in (which proves the password hash in the web). It is a start check, not a
// test lane: one `docker exec <container> node -e <script>` that asks the running worker which tools it found (GET /api/state, health.tools: found, and
// the path it resolved), starts each by that path with the flags of the real-tool lane, and hands back what each one printed.
//
// The JUDGEMENT is the lane's own (scripts/assert-lane-tools.mjs `checkTools` over `probesFor` of scripts/lane-tools.mjs: the invocation and the expected
// answer that passed for every tool on Windows on 2026-11-13 and pass on Linux in the gate; the image is Linux), run here, outside the container, on the output the container
// returned. So the probe and the lane agree by construction and no guess about a tool's wording is made here. A tool the lane has no entry for is
// judged only by "starts, exits 0 or 255, printed something" (`generic`).
//
// The check container runs the image AS SHIPPED, with the login ON (no AIM_AUTH, no AIM_PUBLIC_URL): the probe first proves the sign-in itself, the way a
// first visitor meets it: POST /api/auth/setup creates the first user (a throwaway name and a random password the script makes inside the container, keeps in
// one file there so a retry can sign in again, and never prints; the container and its volumes are removed afterwards), POST /api/auth/login signs in and gives
// the session cookie, and every later request of the probe (GET /api/state, GET /api/notifications) carries that cookie. That path hashes and verifies a
// password with @node-rs/argon2 inside the web server, so it is the proof that nobody is locked out of the image. A 4xx answer ends the
// probe at once, saying which step (setup, login, state) and what; a 5xx is retried until the bound (the worker answers a moment after the web does).
//
// The script goes through `docker exec` as one argument that holds no double quote and no backslash (a Windows command line, a POSIX shell, both safe);
// what the probe is told (tool names, flags, module paths) travels inside it as base64 of one JSON document. The pure parts are exported for
// scripts/ci-images-probe.test.mjs.
import { Buffer } from 'node:buffer';
import path from 'node:path';
import { checkTools, PROBE_TIMEOUT_MS } from './assert-lane-tools.mjs';
import { proveHeifChild } from './heif-child-proof.mjs';
import { parseLockfile } from './third-party.mjs';
import { probesFor } from './lane-tools.mjs';

/** Lane probes the image does not hold (the lane installs ascmhl and heif-enc itself; the Immich CLI is a package the exporter starts with AIM's own Node, not a program to start by path). */
const NOT_IN_IMAGE = new Set(['ascmhl', 'ascmhl-debug', 'immich', 'heif-enc']);

/** A program the lane has no entry for: it only has to start, exit 0 or 255 and print something. */
const generic = (name, args) => ({ name, cmd: name, args, expect: (out) => out.trim().length > 0 });

/** The image's programs by what ships together; a group passes only when the worker lists at least one of its programs. */
const LINUX_GROUPS = {
  ffmpeg: ['ffmpeg', 'ffprobe'],
  rclone: ['rclone'],
  restic: ['restic'],
  dnglab: ['dnglab'],
  hugin: ['align_image_stack', 'enfuse', 'enblend', 'pto_gen', 'cpfind', 'cpclean', 'autooptimiser', 'pano_modify', 'hugin_executor'],
  'util-linux': ['blockdev'],
};

/** Where the build is in each image: `app` is the folder that holds `worker/`, `web/` and `start.mjs`. */
const APP_DIRS = { arm64: { app: '/app', join: path.posix.join } };

/**
 * What to probe for a platform. `pins` is `pinsOf(Dockerfile, requirements)` of scripts/assert-lane-tools.mjs. arm64: the lane's Linux probes less what the
 * image does not hold, plus blockdev. `groups`: the programs that ship together. `modules`: sharp as the worker loads it (external in its bundle: from
 * `worker/dist/main.mjs`, whose own `node_modules` it is) and the password hash as the web loads it (`argon2Module`); both are hard. `hard: false` would make a
 * failure a WARNING, not a red.
 */
export function probeSpec({ platform, pins }) {
  const { app, join } = APP_DIRS[platform];
  const probes = [...probesFor(pins, 'linux').filter((p) => !NOT_IN_IMAGE.has(p.name)), generic('blockdev', ['--version'])];
  return {
    probes,
    groups: Object.entries(LINUX_GROUPS).map(([group, names]) => ({ group, names: names.filter((n) => probes.some((p) => p.name === n)) })),
    modules: [
      { name: 'sharp', from: join(app, 'worker', 'dist', 'main.mjs'), hard: true },
      argon2Module(app, join),
      ...workerPackages(app, join),
    ],
  };
}

/**
 * The password hash as the web loads it. Next's standalone output does NOT put @node-rs/argon2 where `require('@node-rs/argon2')` finds it: the package is
 * in the output's pnpm store, and the server bundle asks for it by a hashed name, `@node-rs/argon2-<hash>`, which is a link
 * in `web/apps/web/.next/node_modules/@node-rs/`, found from the bundle's own folder (`.next/server/chunks`). So the probe lists that folder for
 * `argon2-*` and requires what is there from a file in `.next/server/chunks`: the same lookup, with the hash read from the folder instead of guessed.
 */
function argon2Module(app, join) {
  const next = join(app, 'web', 'apps', 'web', '.next');
  return { name: '@node-rs/argon2', from: join(next, 'server', 'chunks', 'probe.js'), hashedIn: join(next, 'node_modules', '@node-rs'), scope: '@node-rs/', prefix: 'argon2-', hard: true };
}

/**
 * What the worker finds BESIDE its bundle as packages, which no unit test or lane test starts from a build: the built-in HEIC decoder (libheif-js: its factory must
 * load and its .wasm file be there, as heif-wasm.ts loads them from the child process, which sits next to main.mjs and finds the package the same way) and the Immich
 * CLI (the package folder the worker finds first, `bundledImmichEntry`, from `worker/dist` upwards). Both are hard: the decoder is the only HEIC path there is,
 * and the exporter has no other copy of the CLI. A tsup or deploy change that dropped either would leave every gate green and break an import or an export.
 */
function workerPackages(app, join) {
  const from = join(app, 'worker', 'dist', 'main.mjs');
  return [
    { name: 'libheif-js', from, factory: 'libheif-js/libheif-wasm/libheif.js', wasm: 'libheif-js/libheif-wasm/libheif.wasm', hard: true },
    { name: '@immich/cli', from, folder: '@immich/cli', hard: true },
  ];
}

/** The modules as data for the script: what to load and from where; the verdict (`hard`) stays outside. */
const flatModules = (spec) => spec.modules.map(({ name, from, hashedIn, scope, prefix, factory, wasm, folder }) => ({ name, from, hashedIn, scope, prefix, factory, wasm, folder }));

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

// The module loader, shared by the whole probe and by the module check alone (`moduleCommand`): needs `spec`, `out`, `fs`, `pa` (path), `nl`.
const MODULES = [
  "const {createRequire}=require('module');",
  // napi-rs's loader throws one 'Cannot find native binding' whose real cause (a missing DLL, the file it tried) is in error.cause, newest attempt first; the chain is returned, each message cut before its 'Require stack'
  "const chain=(e)=>{const o=[];for(let c=e;c&&o.length<10;c=c.cause)o.push(String(c.message).split(String.fromCharCode(13)).join('').split(nl).join(' ').split(' Require stack')[0].slice(0,220));return o.join(' <- ')};",
  'for(const m of spec.modules){try{let name=m.name;',
  "if(m.hashedIn){const f=fs.readdirSync(m.hashedIn).find(n=>n.startsWith(m.prefix));if(!f)throw new Error('no '+m.prefix+'* folder in '+m.hashedIn);name=m.scope+f}",
  'const rq=createRequire(m.from);',
  // libheif-js: its factory loads and the .wasm file it reads is there and not empty (nothing is decoded: the committed picture is decoded by the native smoke, from the folder a user gets)
  "if(m.wasm){if(typeof rq(m.factory)!=='function')throw new Error('libheif.js of the package is not a factory');if(!(fs.statSync(rq.resolve(m.wasm)).size>0))throw new Error('the .wasm file is empty');out.modules.push({name:m.name,status:'ok'});continue}",
  // a package folder found the way the worker finds it: node_modules/<folder>/package.json in the module's folder or above, and it parses
  "if(m.folder){let d=pa.dirname(m.from);for(;;){const p=pa.join(d,'node_modules',m.folder,'package.json');if(fs.existsSync(p)){JSON.parse(fs.readFileSync(p,'utf8'));break}const up=pa.dirname(d);if(up===d)throw new Error('no node_modules/'+m.folder+' in or above '+pa.dirname(m.from));d=up}out.modules.push({name:m.name,status:'ok'});continue}",
  'const mod=rq(name);',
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
  "const out={modules:[]};const fs=require('fs'),pa=require('path');const nl=String.fromCharCode(10);",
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
    log(`start check: diagnosis: the module check could not run (${String(error.message).split(/\r?\n/)[0]})`);
  }
}

// Every package version the deployed worker holds: the packages of node_modules (links followed) and, in pnpm's isolated layout (the Linux image's deploy), those of
// the store beside them (node_modules/.pnpm/<id>/node_modules/<name>). One line, single quotes only, no backslash (see the header); the directory travels as base64.
const INSTALLED_SCRIPT = [
  "const fs=require('fs'),pa=require('path');const dir=Buffer.from('__SPEC__','base64').toString();const root=pa.join(dir,'node_modules');const found=new Set();",
  "const pk=(d)=>{try{const j=JSON.parse(fs.readFileSync(pa.join(d,'package.json'),'utf8'));if(typeof j.name==='string'&&typeof j.version==='string')found.add(j.name+'@'+j.version)}catch(e){}};",
  "const scan=(modules)=>{let names=[];try{names=fs.readdirSync(modules)}catch(e){}for(const n of names){if(n.startsWith('.'))continue;if(n.startsWith('@')){let subs=[];try{subs=fs.readdirSync(pa.join(modules,n))}catch(e){}for(const s of subs)pk(pa.join(modules,n,s))}else pk(pa.join(modules,n))}};",
  "scan(root);let ids=[];try{ids=fs.readdirSync(pa.join(root,'.pnpm'))}catch(e){}",
  "for(const id of ids)if(!id.startsWith('.')&&id!=='node_modules')scan(pa.join(root,'.pnpm',id,'node_modules'));",
  'console.log(JSON.stringify([...found].sort()))',
].join('');

/** `node -e <script>` that prints the `name@version` of every package the worker folder `dir` holds, as a JSON list. */
export function installedCommand(dir) {
  return ['node', '-e', INSTALLED_SCRIPT.replace('__SPEC__', Buffer.from(dir).toString('base64'))];
}

/**
 * The Linux image deploys the worker with `pnpm deploy --prod --legacy` and the build folder with the shared-lockfile deploy, which scripts/build-app.mjs
 * proves installs only locked versions (`checkLockedVersions`); nothing proved it of the image. This asks the running container which versions its worker holds and
 * compares them with the root pnpm-lock.yaml (`@aim/core`, the workspace package, is exempt). A finding is a WARNING in the log, never a refusal: the check had not run
 * against a real image when it was written, and a drift is the owner's to judge (the version the tests ran is the one the lockfile names). Never throws.
 */
export function checkImageLock({ exec, dir, lockText, log }) {
  try {
    const installed = JSON.parse(exec(installedCommand(dir), { timeoutMs: 120_000 }));
    const locked = new Set(Object.keys(parseLockfile(lockText).packages ?? {}));
    const unlocked = installed.filter((key) => !key.startsWith('@aim/core@') && !locked.has(key));
    if (unlocked.length === 0) log(`start check: the worker in the image (${dir}) holds ${installed.length} package version(s), every one the root pnpm-lock.yaml lists`);
    else log(`start check: WARNING the worker in the image (${dir}) holds ${unlocked.length} package version(s) the root pnpm-lock.yaml does not list, for example ${unlocked.slice(0, 5).join(', ')}: the image's deploy did not install the locked set`);
  } catch (error) {
    log(`start check: the lockfile check of the image's worker could not run (${String(error.message).split(/\r?\n/)[0].slice(0, 200)})`);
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
  if (verdict.ok) return undefined;
  return `${p.name}: ${r.path} ${verdict.problem}`;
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
  const out = typeof error.stdout === 'string' ? error.stdout.trim().split(/\r?\n/)[0].slice(0, 200) : '';
  if (out !== '') return out;
  const first = String(error.message).split(/\r?\n/)[0];
  return first.startsWith('Command failed:') ? `docker exec exited ${error.status ?? 'abnormally'} and printed nothing` : first.slice(0, 200);
}

/**
 * Runs the probe in the container until the worker has a tools list (it is taken a moment after start) or `timeoutMs` passes, and returns the problems
 * (empty: all good); warnings are logged. An app that answers 401/403 or another non-200 (not a 5xx, which can be the worker a moment before its API
 * answers) ends it at once with that status. `exec(args, { timeoutMs })` is `docker exec <container> ...` returning stdout, throwing on a non-zero exit.
 */
export function proveImage({ spec, exec, now, sleep, timeoutMs = 90_000, intervalMs = 3000, log, heic }) {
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
    if (report !== undefined) return [...judge(report, spec, log), ...(heic === undefined ? [] : await proveDecoder({ spec, exec, heic, log }))];
    if (now() - started >= timeoutMs) return [`the probe inside the container never got a tools list within ${Math.round(timeoutMs / 1000)} s (last: ${last})`];
    await sleep(intervalMs);
    return round();
  };
  return round();
}

/**
 * The built-in HEIC decoder's child in the container decodes `heic` (the bytes of a small picture) to a JPEG, started with the very file the worker starts, beside its `main.mjs`
 * (scripts/heif-child-proof.mjs): the check that a build lost neither the child's entry nor its way to `libheif-js`. Resolves with the problems (none, or the one line that says which step failed).
 */
export async function proveDecoder({ spec, exec, heic, log }) {
  const from = spec.modules.find((m) => m.name === 'libheif-js')?.from ?? '';
  const child = from.replace(/main\.mjs$/, 'heif-wasm-child.mjs');
  const problem = await proveHeifChild({ run: (args) => exec(args, { timeoutMs: 180_000 }), child, heic });
  if (problem === undefined) log('start check: probe: the HEIC decoder child decodes a picture to a JPEG in the container');
  return problem === undefined ? [] : [problem];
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
  }
  for (const w of warnings) log(`start check: WARNING ${w}`);
  return problems;
}
