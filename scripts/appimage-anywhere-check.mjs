// The program that runs INSIDE each clean image, started by AIM's own Node from the extracted AppImage (scripts/appimage-anywhere.mjs builds it into one ES module with the
// worker's own bundler options and puts it beside the worker's main.mjs, so every package and the bundled tools folder resolve exactly as they do for the worker).
//
// It asks questions and judges none of them: it prints ONE JSON document on stdout, and the verdict is made outside the container (`judgeImage` of appimage-anywhere.mjs), by the
// real-tool lane's own probes. The spec arrives as the one argument, base64 of a JSON document: the probes by name, command and arguments, the time one program may take, the
// date ExifTool writes and the picture it writes it into.
//
// The document: Node's version; each native module's answer (better-sqlite3 opens an in-memory database and answers SELECT 1, sharp makes a 1x1 JPEG, @node-rs/argon2 hashes and
// verifies from where the web loads it); the folder of the bundled tools and the programs its shipped-programs.txt lists; each listed program that has a probe, found by the worker's own
// resolver (`via`, `path`), started by that path in the environment its marker gives, with its exit code and everything it printed; and ExifTool's answer on the app's own Perl.
//
// The resolver is the worker's (apps/worker/src/tools.ts) over the folder `bundledToolsDir` finds from this file's own folder, with the image's own PATH and no tools folder of a person's.
// ExifTool's options are the worker's (apps/worker/src/exiftool-options.ts), so a Perl of the machine can never stand in for the app's own.
import { spawnSync } from 'node:child_process';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { mkdtemp, readdir, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { ExifTool, exiftoolPath } from 'exiftool-vendored';
import { exiftoolOptionsFor } from '../apps/worker/src/exiftool-options.ts';
import { bundledToolsDir, createToolResolver, shippedPrograms, withRunSettings } from '../apps/worker/src/tools.ts';

/** How much of one program's output goes into the document: far above the longest answer a probe reads (gphoto2's list of cameras), and the whole document must stay under a pipe reader's one megabyte. */
const MAX_OUTPUT = 200_000;

/** How many causes of an error are followed (napi-rs's loader hides the real reason, a missing library, under "Cannot find native binding"). */
const MAX_CAUSES = 10;

const load = createRequire(import.meta.url);

/** An error and its causes, newest first, each message cut before its "Require stack" and to one line. */
function chain(error) {
  const messages = [];
  for (let cause = error; cause && messages.length < MAX_CAUSES; cause = cause.cause) {
    messages.push(String(cause.message).replaceAll(/\s+/g, ' ').split(' Require stack')[0].slice(0, 220));
  }
  return messages.join(' <- ');
}

/** The answer of one module check: the fields of `answer` when `check` ends well, else the chain of messages of why not. */
async function moduleAnswer(name, check) {
  try {
    return { name, status: 'ok', ...(await check()) };
  } catch (error) {
    return { name, status: 'fails', error: chain(error) };
  }
}

/** The password hash as the web loads it: Next's standalone output names it `@node-rs/argon2-<hash>` in `.next/node_modules`, found from a file of `.next/server/chunks`. */
async function argon2Answer(appDir) {
  const next = path.join(appDir, 'web', 'apps', 'web', '.next');
  const scope = path.join(next, 'node_modules', '@node-rs');
  const found = (await readdir(scope)).find((entry) => entry.startsWith('argon2-'));
  if (found === undefined) throw new Error(`no argon2-* folder in ${scope}`);
  const argon2 = createRequire(path.join(next, 'server', 'chunks', 'probe.js'))(`@node-rs/${found}`);
  if (!argon2.verifySync(argon2.hashSync('probe'), 'probe')) throw new Error('the hash does not verify');
  return {};
}

/** The three native modules, loaded from where the worker (and the web) load them. */
function checkModules(appDir) {
  return Promise.all([
    moduleAnswer('better-sqlite3', () => {
      const Database = load('better-sqlite3');
      const db = new Database(':memory:');
      try {
        return { answer: db.prepare('SELECT 1 AS one').get().one };
      } finally {
        db.close();
      }
    }),
    moduleAnswer('sharp', async () => {
      const jpeg = await load('sharp')({ create: { width: 1, height: 1, channels: 3, background: '#ffffff' } }).jpeg().toBuffer();
      return { bytes: jpeg.length };
    }),
    moduleAnswer('@node-rs/argon2', () => argon2Answer(appDir)),
  ]);
}

/** What one probe's program did: found by the resolver or not, and when found, started by the path it was found at in the environment of its own marker. */
async function askProgram(probe, { resolver, timeoutMs }) {
  const base = { name: probe.name, cmd: probe.cmd };
  const tool = await resolver.resolve(probe.cmd);
  if (tool === undefined) return { ...base, state: 'missing' };
  if (!tool.runnable) return { ...base, state: 'refused', via: tool.via, path: tool.path };
  const result = spawnSync(tool.path, probe.args, { encoding: 'utf8', timeout: timeoutMs, env: withRunSettings(process.env, tool.run), stdio: ['ignore', 'pipe', 'pipe'] });
  return {
    ...base,
    state: 'answered',
    via: tool.via,
    path: tool.path,
    status: result.status,
    signal: result.signal,
    out: `${result.stdout ?? ''}${result.stderr ?? ''}`.slice(0, MAX_OUTPUT),
    errorCode: result.error?.code,
    errorMessage: result.error === undefined ? undefined : String(result.error.message),
  };
}

/** An ExifTool date as `YYYY:MM:DD HH:MM:SS`, or undefined for anything that is not a parsed date and time. */
function exifString(value) {
  if (typeof value !== 'object' || value === null) return undefined;
  const { year, month, day, hour, minute, second } = value;
  if (![year, month, day, hour, minute].every((part) => Number.isFinite(part))) return undefined;
  const two = (n) => String(n ?? 0).padStart(2, '0');
  return `${String(year).padStart(4, '0')}:${two(month)}:${two(day)} ${two(hour)}:${two(minute)}:${two(second)}`;
}

/** The ExifTool of the worker's own options: writes `spec.date` into the picture, reads it back, notes the executable of every ExifTool process, then ends them. */
async function checkExiftool({ spec, resolver }) {
  const perl = await resolver.resolve('perl');
  const options = exiftoolOptionsFor({ platform: 'linux', desktop: true, resolve: () => perl, script: await exiftoolPath() });
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aim-anywhere-'));
  const exiftool = new ExifTool({ maxProcs: 1, ...options });
  try {
    const file = path.join(dir, 'a.jpg');
    await writeFile(file, Buffer.from(spec.jpeg, 'base64'));
    await exiftool.write(file, { DateTimeOriginal: spec.date }, { writeArgs: ['-overwrite_original'] });
    const tags = await exiftool.read(file, { readArgs: ['-fast'] });
    const processes = await Promise.all(exiftool.pids.map(async (pid) => ({ pid, exe: await readlink(`/proc/${pid}/exe`) })));
    return { state: 'read', perl: perl.path, perlReal: await realpath(perl.path), written: spec.date, readBack: exifString(tags.DateTimeOriginal) ?? `not a date: ${String(tags.DateTimeOriginal)}`, processes };
  } catch (error) {
    return { state: 'fails', error: chain(error) };
  } finally {
    await exiftool.end();
    await rm(dir, { recursive: true, force: true });
  }
}

/** The ExifTool answer; a Perl that is not the app's own (`exiftoolOptionsFor` throws) is an answer of its own, not a crash. */
async function exiftoolAnswer(context) {
  try {
    return await checkExiftool(context);
  } catch (error) {
    return { state: 'fails', error: chain(error) };
  }
}

/** The whole document for `spec`. `appDir` is the server folder (the one that holds `worker/`, `web/` and `tools/`). */
async function document(spec, appDir) {
  const folder = bundledToolsDir(import.meta.dirname, 'linux', process.arch);
  const shipped = [...shippedPrograms(folder)].toSorted((a, b) => a.localeCompare(b, 'en'));
  const resolver = createToolResolver({ platform: 'linux', env: process.env, toolsDir: undefined, bundledDir: () => folder });
  const asked = spec.probes.filter((probe) => shipped.includes(probe.cmd));
  const [modules, programs, exiftool] = await Promise.all([
    checkModules(appDir),
    Promise.all(asked.map((probe) => askProgram(probe, { resolver, timeoutMs: spec.timeoutMs }))),
    exiftoolAnswer({ spec, resolver }),
  ]);
  return { node: process.version, arch: process.arch, folder: folder ?? null, shipped, modules, programs, exiftool };
}

const request = JSON.parse(Buffer.from(process.argv[2] ?? '', 'base64').toString());
console.log(JSON.stringify(await document(request, path.join(import.meta.dirname, '..', '..'))));
