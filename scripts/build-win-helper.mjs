// scripts/build-win-helper.mjs — compiles tools/win-helper/*.cs into aim-helper.exe with the C# compiler that ships inside the
// .NET Framework of Windows 10 and 11 (no SDK, no NuGet; design 5.8).
//
//   node scripts/build-win-helper.mjs [--out=<file>]    default tools/win-helper/bin/aim-helper.exe (gitignored)
//
// Off Windows it prints one line and exits 0. A compile error exits 1 with the compiler's output. The build-folder script
// (Task 191) calls `build` and copies the exe to dist/aim/helper/aim-helper.exe.
//
// `build` takes its seams (the platform, the environment, a runner, the folder listing) so the tests drive it on any machine;
// the compiler is started by its absolute path with an argument array, never through a shell.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const ROOT = path.join(import.meta.dirname, '..');
export const SOURCE_DIR = path.join(ROOT, 'tools', 'win-helper');
export const DEFAULT_OUT = path.join(SOURCE_DIR, 'bin', 'aim-helper.exe');

/** The 64-bit .NET Framework compiler under `%WINDIR%` (else `%SystemRoot%`, else `C:\Windows`). */
export function cscPathOf(env) {
  const windows = env.WINDIR || env.SystemRoot || String.raw`C:\Windows`;
  return path.win32.join(windows, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
}

/** The `.cs` files directly inside `dir` (never `bin/` or `obj/`), sorted, as absolute paths. */
export function sourcesIn(dir, readdir = (d) => readdirSync(d)) {
  return readdir(dir)
    .filter((name) => name.endsWith('.cs'))
    .toSorted((a, b) => a.localeCompare(b))
    .map((name) => path.resolve(dir, name));
}

/** The compiler's arguments: a 64-bit optimised console exe, C# 5 (what the in-box compiler speaks), warnings at level 4. */
export function cscArgs({ out, sources }) {
  return ['/nologo', '/target:exe', '/platform:x64', '/optimize+', '/langversion:5', '/warn:4', `/out:${out}`, ...sources];
}

/** Runs a program with an argument array; resolves with its exit code and its stdout and stderr together. */
function realRun(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      // A number is the program's exit code; anything else (a string code such as ENOENT) means it did not run.
      let code = 0;
      let extra = '';
      if (error !== null) {
        const exited = typeof error.code === 'number';
        code = exited ? error.code : 1;
        extra = exited ? '' : error.message;
      }
      resolve({ code, output: `${stdout}${stderr}${extra}`.trim() });
    });
  });
}

/**
 * Builds the helper. Returns `{ built: false }` off Windows, `{ built: true, out }` after a compile; throws an Error holding
 * the compiler's output when it fails, or saying so when the compiler or the sources are missing.
 */
export async function build({
  platform,
  env = process.env,
  out = DEFAULT_OUT,
  sourceDir = SOURCE_DIR,
  readdir = (d) => readdirSync(d),
  exists = (p) => existsSync(p),
  mkdir = (p) => mkdirSync(p, { recursive: true }),
  run = realRun,
  log = (line) => process.stdout.write(`${line}\n`),
}) {
  if (platform !== 'win32') {
    log('aim-helper.exe is built on Windows only; nothing to do on this system.');
    return { built: false };
  }
  const csc = cscPathOf(env);
  if (!exists(csc)) throw new Error(`The C# compiler csc.exe was not found at ${csc} (it belongs to the .NET Framework 4 that ships with Windows)`);
  const sources = sourcesIn(sourceDir, readdir);
  if (sources.length === 0) throw new Error(`There is no .cs source in ${sourceDir}`);
  mkdir(path.dirname(out));
  const result = await run(csc, cscArgs({ out, sources }));
  if (result.code !== 0) throw new Error(`csc.exe failed (exit ${result.code}):\n${result.output}`);
  log(`built ${out}`);
  return { built: true, out };
}

async function main(argv) {
  const outArg = argv.find((a) => a.startsWith('--out='));
  const out = outArg ? path.resolve(outArg.slice('--out='.length)) : DEFAULT_OUT;
  try {
    await build({ platform: process.platform, out });
    return 0;
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
