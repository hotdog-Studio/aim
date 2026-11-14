// scripts/ci-images-probe.mjs — what the start check of a platform image proves besides `/api/health` (scripts/ci-images.mjs `check`): that the programs
// the image is meant to ship start INSIDE the container, and that sharp and the password hash (@node-rs/argon2) load there. It is a start check, not a
// test lane: one `docker exec <container> node -e <script>` that asks the running worker which tools it found (GET /api/state, health.tools: found,
// and the path it resolved), starts each by that path with a version or help flag, and loads the two native modules the way the worker and the web do.
//
// The script goes through `docker exec` as one argument that holds no double quote and no backslash (a Windows command line, a POSIX shell, both safe);
// what the probe is told (tool names, flags, expected words, module paths) travels inside it as base64 of one JSON document. The pure parts (what to
// probe, the script, how an answer is read) are exported for scripts/ci-images-probe.test.mjs.
import { Buffer } from 'node:buffer';
import path from 'node:path';

/** What each tool answers to a version or help flag, by the name the worker asks the resolver for (the Linux words are the image smoke's, scripts/smoke.mjs). */
const PROBES = {
  ffmpeg: { args: ['-version'], expect: 'ffmpeg version' },
  ffprobe: { args: ['-version'], expect: 'ffprobe version' },
  rclone: { args: ['version'], expect: 'rclone v' },
  restic: { args: ['version'], expect: 'restic ' },
  dnglab: { args: ['--version'], expect: 'dnglab ' },
  'heif-convert': { args: ['--list-decoders'], expect: 'libde265' },
  align_image_stack: { args: ['-h'], expect: '' },
  enfuse: { args: ['--version'], expect: 'enfuse ' },
  enblend: { args: ['--version'], expect: 'enblend ' },
  pano_modify: { args: ['-h'], expect: '' },
  pto_gen: { args: ['-h'], expect: '' },
  cpfind: { args: ['-h'], expect: '' },
  cpclean: { args: ['-h'], expect: '' },
  autooptimiser: { args: ['-h'], expect: '' },
  // hugin_executor exits 255 for its help: any answer at all proves it starts
  hugin_executor: { args: ['-h'], expect: '' },
  blockdev: { args: ['--version'], expect: 'blockdev from util-linux' },
};

/** The Linux image's tools, in the groups of what ships together; a group passes when the worker lists (and so resolves) at least one of its names. */
const LINUX_GROUPS = {
  ffmpeg: ['ffmpeg', 'ffprobe'],
  rclone: ['rclone'],
  restic: ['restic'],
  dnglab: ['dnglab'],
  heif: ['heif-convert'],
  hugin: ['align_image_stack', 'enfuse', 'pano_modify', 'enblend'],
  'util-linux': ['blockdev'],
};

/** Where the build is in each image: `app` is the folder that holds `worker/`, `web/` and `start.mjs`. */
const APP_DIRS = { arm64: { app: '/app', join: path.posix.join }, win: { app: String.raw`C:\aim`, join: path.win32.join } };

/**
 * What to probe for a platform. arm64: the Linux groups above. win: the tools the manifest ships for win32-x64 (`ships: true`), each tool a group of the
 * programs it provides (`provides`), so a tool added to the manifest is probed without a change here. Every group must have a listed program, and
 * every listed program must be found and start. `modules`: sharp from the worker's own folder, the password hash from where the web server runs.
 */
export function probeSpec({ platform, manifest }) {
  const groups = platform === 'win' ? windowsGroups(manifest) : LINUX_GROUPS;
  const { app, join } = APP_DIRS[platform];
  return {
    groups: Object.entries(groups).map(([group, names]) => ({ group, tools: names.map((name) => ({ name, ...(PROBES[name] ?? { args: ['--version'], expect: '' }) })) })),
    modules: [
      { name: 'sharp', from: join(app, 'worker', 'package.json') },
      { name: '@node-rs/argon2', from: join(app, 'web', 'apps', 'web', 'server.js') },
    ],
  };
}

function windowsGroups(manifest) {
  const tools = manifest?.platforms?.['win32-x64']?.tools ?? {};
  return Object.fromEntries(Object.entries(tools).filter(([, tool]) => tool.ships === true).map(([name, tool]) => [name, tool.provides ?? [name]]));
}

/** The probe as the argument list of `docker exec <container> ...`: `node -e <script>`. */
export function probeCommand(spec) {
  const flat = { tools: spec.groups.flatMap((g) => g.tools), modules: spec.modules };
  const encoded = Buffer.from(JSON.stringify(flat)).toString('base64');
  return ['node', '-e', SCRIPT.replace('__SPEC__', encoded)];
}

// One line, single quotes only, no backslash (String.fromCharCode(10) for the newline): see the header.
const SCRIPT = [
  "(async()=>{const spec=JSON.parse(Buffer.from('__SPEC__','base64').toString());",
  'const out={tools:[],modules:[]};const cp=require(\'child_process\');',
  "const state=await (await fetch('http://127.0.0.1:8000/api/state')).json();",
  'const list=((state.health||{}).tools)||[];',
  "if(list.length===0){console.log(JSON.stringify({pending:true}));process.exit(1)}",
  'for(const t of spec.tools){const e=list.find(x=>x.name===t.name);',
  "if(!e){out.tools.push({name:t.name,status:'unlisted'});continue}",
  "if(!e.found||!e.path){out.tools.push({name:t.name,status:'missing'});continue}",
  "const r=cp.spawnSync(e.path,t.args,{encoding:'utf8',timeout:30000,windowsHide:true});",
  "const text=(r.stdout||'')+(r.stderr||'');",
  "const ok=!r.error&&text.length>0&&(t.expect===''||text.includes(t.expect));",
  "out.tools.push({name:t.name,status:ok?'ok':'fails',path:e.path,first:text.split(String.fromCharCode(10))[0].slice(0,120),error:r.error?String(r.error.message):undefined,code:r.status})}",
  "const {createRequire}=require('module');",
  'for(const m of spec.modules){try{const mod=createRequire(m.from)(m.name);',
  "if(m.name==='sharp'){await mod({create:{width:1,height:1,channels:3,background:'#ffffff'}}).jpeg().toBuffer()}else{mod.hashSync('probe')}",
  "out.modules.push({name:m.name,status:'ok'})}catch(e){out.modules.push({name:m.name,status:'fails',error:String(e.message).slice(0,200)})}}",
  'console.log(JSON.stringify(out))})().catch(e=>{console.log(String(e));process.exit(1)})',
].join('');

/** One tool's problem, naming it, or undefined when it is fine. */
function toolProblem(t) {
  if (t.status === 'missing') return `${t.name}: the worker did not find it (it is meant to ship in the image)`;
  if (t.status !== 'fails') return undefined;
  const why = t.error ? `, ${t.error}` : '';
  return `${t.name}: ${t.path} did not start properly (exit ${t.code ?? 'none'}${why}, first line '${t.first ?? ''}')`;
}

/** The problems in a probe's answer (the JSON it printed), each naming the tool or module; empty when every group has a program and everything starts. */
export function probeProblems(report, spec) {
  const byName = new Map((report.tools ?? []).map((t) => [t.name, t]));
  const silent = spec.groups.filter(({ tools }) => tools.every((t) => (byName.get(t.name)?.status ?? 'unlisted') === 'unlisted'));
  const problems = silent.map(({ group, tools }) => `${group}: the worker lists none of ${tools.map((t) => t.name).join(', ')} (the image is meant to ship it)`);
  problems.push(...(report.tools ?? []).map((t) => toolProblem(t)).filter((p) => p !== undefined));
  const loaded = report.modules ?? [];
  problems.push(...loaded.filter((m) => m.status !== 'ok').map((m) => `${m.name}: does not load in the container (${m.error ?? 'no answer'})`));
  problems.push(...spec.modules.filter((m) => !loaded.some((a) => a.name === m.name)).map((m) => `${m.name}: the probe did not report it`));
  return problems;
}

/**
 * Runs the probe in the container until the worker has a tools list (it is taken a moment after start) or `timeoutMs` passes, then returns the list
 * of problems (empty: all good). `exec(args, { timeoutMs })` is `docker exec <container> ...` returning stdout, throwing on a non-zero exit.
 */
export async function proveImage({ spec, exec, now, sleep, timeoutMs = 90_000, intervalMs = 3000, log }) {
  const started = now();
  let last = 'no answer';
  for (;;) {
    try {
      const report = JSON.parse(exec(probeCommand(spec), { timeoutMs: 180_000 }));
      const problems = probeProblems(report, spec);
      const ok = report.tools.filter((t) => t.status === 'ok').length;
      const trouble = problems.length > 0 ? `, ${problems.length} problem(s)` : '';
      log(`start check: probe: ${ok} program(s) started, ${report.modules.length} module(s) loaded${trouble}`);
      for (const t of report.tools.filter((x) => x.status === 'ok')) log(`start check: probe: ${t.name} ok (${t.first})`);
      return problems;
    } catch (error) {
      last = String(error.message).split('\n')[0];
    }
    if (now() - started >= timeoutMs) return [`the probe inside the container never answered (last: ${last})`];
    await sleep(intervalMs);
  }
}
