// What a built Linux image must show of the HEIC decoder (Task 209 fix round 1, D114): the decoder is a child process of the worker,
// `<worker>/dist/heif-wasm-child.mjs` (a second tsup entry beside main.mjs), started with the Node the worker runs on, and it loads
// `libheif-js` from node_modules. Every unit and lane test runs its TypeScript source, and the image takes the build and `pnpm deploy`; a change that lost the
// second entry would leave every gate green and break every HEIC import. So a built image is asked to decode one small HEIC with that very file.
//
// Two checks use this, the x64 image's smoke (scripts/smoke.mjs, `docker run`) and the platform image's start check (scripts/ci-images-probe.mjs,
// `docker exec`, also the first proof of the decoder on arm64). Both send the same command, `node -e <script>`: the script writes the HEIC the check brings
// to a temp folder, starts the child as apps/worker/src/transforms/heif-decode.ts does (`process.execPath --no-warnings <child> <file> <out> <quality>
// <max pixels> <max bytes>`) and prints one JSON line of what happened. The JUDGEMENT is here, outside the container, so each failure has its own words.
//
// The script is one line, single quotes only, no backslash (it travels as one argument through `docker exec` on any shell); the data travels in it as
// base64 of one JSON document. The caps are those of apps/worker/src/transforms/heif-wasm.ts, and scripts/heif-child-proof.test.mjs pins that.
import { Buffer } from 'node:buffer';

/** The caps the worker gives the child (heif-wasm.ts `MAX_PIXELS`, `MAX_FILE_BYTES`). */
export const MAX_PIXELS = 64_000_000;
export const MAX_FILE_BYTES = 256 * 1024 * 1024;
/** One decode of a 660-byte picture takes a second or two even on a Raspberry Pi; this is the bound on a hung start. */
export const CHILD_TIMEOUT_MS = 120_000;

const SCRIPT = [
  "const spec=JSON.parse(Buffer.from('__SPEC__','base64').toString());",
  "const fs=require('fs'),os=require('os'),pa=require('path'),cp=require('child_process');",
  'const out={childFile:fs.existsSync(spec.child)};',
  "if(out.childFile){const d=fs.mkdtempSync(pa.join(os.tmpdir(),'aim-heif-'));const src=pa.join(d,'in.heic');const dst=pa.join(d,'out.jpg');",
  "fs.writeFileSync(src,Buffer.from(spec.heic,'base64'));",
  "const r=cp.spawnSync(process.execPath,['--no-warnings',spec.child,src,dst,'90',String(spec.maxPixels),String(spec.maxBytes)],{encoding:'utf8',timeout:spec.timeoutMs});",
  "out.status=r.status;out.signal=r.signal;out.error=r.error?String(r.error.message).slice(0,200):undefined;",
  "out.stderr=String(r.stderr||'').split(String.fromCharCode(10)).map(l=>l.trim()).filter(l=>l!=='').slice(-1)[0]||'';",
  "try{const b=fs.readFileSync(dst);out.size=b.length;out.head=b.subarray(0,3).toString('hex')}catch(e){out.size=0}",
  'fs.rmSync(d,{recursive:true,force:true})}',
  'console.log(JSON.stringify(out))',
].join('');

/** The command to run in the image (`docker run --entrypoint node <image> -e ...` takes `['-e', script]`, `docker exec <id>` the whole list): `child` is the path in the image, `heic` the picture's bytes. */
export function heifChildCommand({ child, heic }) {
  const spec = { child, heic: Buffer.from(heic).toString('base64'), maxPixels: MAX_PIXELS, maxBytes: MAX_FILE_BYTES, timeoutMs: CHILD_TIMEOUT_MS };
  return ['node', '-e', SCRIPT.replace('__SPEC__', Buffer.from(JSON.stringify(spec)).toString('base64'))];
}

/** The words for a script's answer that is not a decoded JPEG, or undefined when the child is there and made one. */
export function heifChildProblem(answer, child) {
  const name = String(child).split('/').pop();
  if (answer === null || typeof answer !== 'object') return `the decoder check printed no usable answer inside the container (${name})`;
  if (answer.childFile !== true) return `${name} is not in the image (${child}): the decoder child, a second entry of apps/worker/tsup.config.ts that the worker starts beside main.mjs, was not built or not deployed, so every HEIC import would fail`;
  if (answer.error !== undefined) return `the decoder child could not be started: ${answer.error}`;
  if (answer.status === null || answer.status === undefined) return `the decoder child was ended by ${answer.signal ?? 'the system'} (a timeout or out of memory) before it made a picture`;
  const said = answer.stderr ? `: ${answer.stderr}` : ' and said nothing';
  if (answer.status !== 0) return `the decoder child exited ${answer.status}${said}`;
  if (typeof answer.size !== 'number' || Number.isNaN(answer.size) || answer.size <= 0) return 'the decoder child exited 0 but wrote no file';
  if (answer.head !== 'ffd8ff') return `the decoder child wrote ${answer.size} bytes that do not start like a JPEG (${answer.head})`;
  return undefined;
}

/**
 * Asks the image to decode `heic` with its child at `child`. `run(args)` runs the command in the image (`args` is the whole `heifChildCommand` list) and returns its stdout,
 * throwing when it cannot run (it may be asynchronous). Resolves with the problem, or undefined when the picture was decoded to a JPEG. Never throws.
 */
export async function proveHeifChild({ run, child, heic }) {
  let text;
  try {
    text = await run(heifChildCommand({ child, heic }));
  } catch (error) {
    return `the decoder check could not run in the container: ${String(error.stderr || error.message).split(/\r?\n/)[0].slice(0, 200)}`;
  }
  let answer;
  try {
    answer = JSON.parse(String(text).trim().split(/\r?\n/).at(-1));
  } catch {
    answer = undefined;
  }
  return heifChildProblem(answer, child);
}
