// The native modules of AIM's app folder on a PC that has nothing but Windows (Task w3mod, Jenkins build 22). The desktop app starts the web on a fresh Windows 11 and
// the web answered nothing: its password module, @node-rs/argon2's `.node` file, imports `VCRUNTIME140.dll` and `VCRUNTIME140_1.dll`, which Windows does not carry, and
// napi-rs hides a binding that is present but cannot load under "Cannot find native binding". Every local run had met them: the development PC has Microsoft's Visual C++
// runtime in System32. This module reads the load-time imports of EVERY `.node` file the build put into the folder (the worker's, the web's and any other; the fetched tools under
// `tools/` are read by `tools:pe-needs`) with the guard's own rule (scripts/pe-needs.mjs `addonNeeds`: an import is met by a file in the module's own folder, or is Windows' own) and
// completes what it can, so that the folder that is packed, run by the native smoke and installed is one that loads on that PC:
//
//   - Microsoft's Visual C++ runtime: an unmet import named like a file of a tool's `runtime` (the manifest: the files the fetch keeps from Hugin's installer) is COPIED
//     beside the module, from the fetched tool's folder, found where the build finds the fetched tools (`fetchedToolsDir`). Copied, never linked: the folder is packed
//     and later steps change its files' modes. The source is checked as the fetch's last pass checks its own (scripts/tools-borrow.mjs `sourceOf`): no link on the way,
//     a regular x64 PE file, the bytes its marker recorded.
//   - Next's file tracing copies the one `.node` file of a package and not the DLLs that lie beside it in the package (the web's sharp). An unmet import that the
//     worker's copy of the SAME module (same path under `worker/`, same package version) has beside it is copied from there.
//   - Anything else that is unmet is a failure of the build, in a sentence that names the module and the DLL and says what it means for a person.
//
// A file is only ever written into the folder of the module that needs it (the exclusive flag: a file that is there is never overwritten). Where the runtime files cannot
// be had (no fetched tools, or a Hugin folder that keeps none of them: a developer's checkout), the result says so and names the command that fetches them; the caller
// decides whether that ends the build (the desktop build: yes; a developer's `build:app`: it goes on).
import { constants } from 'node:fs';
import { copyFile as realCopyFile, readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { addonNeeds, fixSentence } from './pe-needs.mjs';
import { recordedOf, sourceOf } from './tools-borrow.mjs';
import { fetchedToolsDir, MARKER, platformKey, toolsOf } from './tools-manifest.mjs';

/** What a refusal says of a version that no package.json of the module's own package gives. */
const UNKNOWN_VERSION = "unknown: no package.json of the module's own package";
/** The one folder of the app folder whose `.node` files are not read here: `tools/` (the fetched programs, which `tools:pe-needs` reads). Every other `.node` file of the app folder is read. */
const TOOLS_FOLDER = 'tools';
/** How many times a module is read again after files were placed (the DLLs placed may need DLLs of their own beside them). */
const MAX_PASSES = 4;

const slash = (p) => p.split(path.sep).join('/');
const plural = (n, one, many) => (n === 1 ? one : many);

/** The entries of `dir`, or none when it is not there. */
async function entriesOf(dir) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (e?.code === 'ENOENT') return [];
    throw e;
  }
}

/** Every `.node` file under `appDir` but under its `tools/` folder (no link followed): `[{ file, rel }]`, sorted by `rel` (a path with `/`). */
export async function findNativeModules(appDir) {
  const found = [];
  const walk = async (dir) => {
    for (const entry of await entriesOf(dir)) {
      const file = path.join(dir, entry.name);
      const skipped = dir === appDir && entry.name === TOOLS_FOLDER;
      if (entry.isDirectory() && !skipped) await walk(file); // NOSONAR S9382: depth first
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.node')) found.push({ file, rel: slash(path.relative(appDir, file)) });
    }
  };
  await walk(appDir);
  return found.toSorted((a, b) => a.rel.localeCompare(b.rel));
}

// ── the files the fetch keeps ────────────────────────────────────────────────────────────────────────────────────────

/** The files of Microsoft's runtime that a tool's installer carries and the fetch keeps (`runtime` without `fromTool`): lower-case name -> `{ lender, tool, runtime, file }`. */
export function runtimeFilesOf(manifest, key) {
  const files = new Map();
  for (const [lender, tool] of Object.entries(toolsOf(manifest, key))) {
    const runtime = tool.runtime;
    if (runtime === undefined || runtime.fromTool !== undefined || !Array.isArray(runtime.files)) continue;
    for (const file of runtime.files) if (!files.has(file.toLowerCase())) files.set(file.toLowerCase(), { lender, tool, runtime, file });
  }
  return files;
}

/** The marker of a fetched tool's folder, or undefined when there is none or it is not JSON. */
async function markerOf(folder) {
  try {
    return JSON.parse(await readFile(path.join(folder, MARKER), 'utf8'));
  } catch {
    return undefined;
  }
}

/** The command that fetches the tools where this build looks for them (`--to=` when `AIM_BUNDLED_TOOLS_DIR` names the folder). */
function fetchCommand(ctx) {
  return ctx.env.AIM_BUNDLED_TOOLS_DIR ? `corepack pnpm tools:fetch --to=${slash(ctx.base)}` : 'corepack pnpm tools:fetch';
}

/** A fix that runs the fetch, with `--to=` added when `AIM_BUNDLED_TOOLS_DIR` names the folder the tools are looked for in (the fetch then needs to be told it too). */
const fixWithTo = (ctx, fix) => (ctx.env.AIM_BUNDLED_TOOLS_DIR ? `${fix} --to=${slash(ctx.base)}` : fix);

/** What can be said of one runtime file's source in the fetched tools: `{ source }` (checked), or `{ why, fix }` for a file that cannot be had. */
async function supplyOf(ctx, entry) {
  const known = ctx.supplies.get(entry.file.toLowerCase());
  if (known !== undefined) return known;
  const made = await supplyUncached(ctx, entry);
  ctx.supplies.set(entry.file.toLowerCase(), made);
  return made;
}

async function supplyUncached(ctx, entry) {
  const { lender, tool, runtime, file } = entry;
  if (ctx.base === undefined) return { why: 'AIM_BUNDLED_TOOLS_DIR is set to nothing, so no fetched tools are looked for', fix: 'unset it, or name the folder that holds the fetched tools' };
  const folder = path.join(ctx.base, lender);
  const marker = await markerOf(folder);
  if (marker === undefined) return { why: `there are no fetched tools to take them from (${lender} is not fetched: ${path.join(folder, MARKER)} is not there)`, fix: `run ${fetchCommand(ctx)}` };
  const record = recordedOf(marker).get(file.toLowerCase());
  if (record === undefined) {
    return { why: `the ${lender} folder in ${ctx.base} keeps none of the ${runtime.name} files (it was fetched before AIM kept them)`, fix: fixWithTo(ctx, fixSentence(lender, tool)) };
  }
  const source = await sourceOf({ lender, lenderFolder: folder, lenderRuntime: runtime, file, record, platformDir: ctx.base });
  if (source.refused !== undefined) return { why: `the fetched ${lender} cannot give ${file}: ${source.refused}`, fix: fixWithTo(ctx, fixSentence(lender, tool)) };
  return { source };
}

// ── the sentences ────────────────────────────────────────────────────────────────────────────────────────────────────

/** What a module that cannot load means for a person, by the part of AIM that loads it. */
const consequenceOf = (rel) => {
  if (rel.startsWith('web/')) return "AIM's web would not answer and the app would show its failure page";
  return rel.startsWith('worker/') ? "AIM's worker would not start" : 'the part of AIM that loads it would not work';
};

/** The sentence for the imports of one module that stay unmet; `tail` says what the build could or could not do about them. */
export function unmetSentence(rel, dlls, tail, label = '') {
  const [be, them] = dlls.length === 1 ? ['is', 'it'] : ['are', 'them'];
  return `${label}${rel} needs ${dlls.join(', ')}, which ${be} neither beside it nor among Windows' own DLLs: on a PC that does not have ${them} the module cannot be loaded, so ${consequenceOf(rel)}. ${tail}`;
}

/** The tail for runtime files that cannot be had. */
const cannotTail = (runtime, dlls, supply) =>
  `${dlls.length === 1 ? 'It is a file' : 'They are files'} of ${runtime.name}, which is Microsoft's and is not part of Windows, and this build cannot place ${dlls.length === 1 ? 'it' : 'them'}: ${supply.why}. To have ${dlls.length === 1 ? 'it' : 'them'}: ${supply.fix}.`;

// ── placing ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The version of the package that owns the module `file`, read from that package's own package.json and from no other: the package is the folder `node_modules/<name>`
 * (or `node_modules/@scope/<name>`) that the file lies in, the last one on its way down from `stop`, and its package.json must carry that `name`. A file that lies in no
 * such folder, a package.json that is missing, cannot be read or names another package gives '' (unknown): nothing higher up is asked.
 */
async function packageVersionOf(file, stop) {
  const parts = path.relative(stop, path.dirname(file)).split(path.sep);
  const at = parts.lastIndexOf('node_modules');
  if (at < 0 || at + 1 >= parts.length) return '';
  const scoped = parts[at + 1].startsWith('@');
  const names = parts.slice(at + 1, at + (scoped ? 3 : 2));
  if (names.length !== (scoped ? 2 : 1)) return '';
  try {
    const info = JSON.parse(await readFile(path.join(stop, ...parts.slice(0, at + 1), ...names, 'package.json'), 'utf8'));
    return info?.name === names.join('/') && typeof info.version === 'string' ? info.version : '';
  } catch {
    return '';
  }
}

/** The regular file named `name` (any case) in `dir`: its name, or undefined. */
async function fileNamed(dir, name) {
  const lower = name.toLowerCase();
  return (await entriesOf(dir)).find((entry) => entry.isFile() && entry.name.toLowerCase() === lower)?.name;
}

/** The supplies of the runtime files among `unmet`, in the manifest's order: `[{ entry, supply }]`. */
function suppliesOf(ctx, unmet) {
  const order = [...ctx.lenders.keys()];
  const entries = unmet.map((u) => ctx.lenders.get(u.dll.toLowerCase())).filter((entry) => entry !== undefined).toSorted((a, b) => order.indexOf(a.file.toLowerCase()) - order.indexOf(b.file.toLowerCase()));
  return Promise.all(entries.map(async (entry) => ({ entry, supply: await supplyOf(ctx, entry) })));
}

/**
 * Copies `from` to `to` (beside `mod`, with the exclusive flag). A copy that fails is a failure of the build in a sentence that names the module, the file and the
 * error's code; the caller takes back what it had placed before (`settleModule`), so the module is never left with part of what it needs.
 */
async function copyBeside(ctx, mod, from, to) {
  try {
    await ctx.copyFile(from, to, constants.COPYFILE_EXCL);
  } catch (error) {
    const why = error?.code ?? (error instanceof Error ? error.message : String(error));
    throw new Error(`${ctx.label}${mod.rel}: could not place ${path.basename(to)} beside it (${why}); what was placed beside it before is removed, so the module is as it was`, { cause: error });
  }
}

/** Copies one runtime file beside `mod`; the record of what was placed. */
async function placeRuntimeFile(ctx, mod, { entry, supply }) {
  const to = path.join(path.dirname(mod.file), path.basename(entry.file));
  await copyBeside(ctx, mod, supply.source.file, to);
  return { kind: 'runtime', name: entry.file, to, size: supply.source.size, entry, from: supply.source.rel };
}

/**
 * Copies the file `dll` from the worker's copy of the web module `mod` (the same path under `worker/`, the same package version) beside it; the record, or undefined
 * (a worker's module has no other copy to take from). A copy of another version is refused, with the reason kept for the failure sentence.
 */
async function placeTwinFile(ctx, mod, dll) {
  if (!mod.rel.startsWith('web/')) return undefined;
  const twin = path.join(ctx.appDir, 'worker', ...mod.rel.slice('web/'.length).split('/'));
  const name = await fileNamed(path.dirname(twin), dll);
  if (name === undefined) return undefined;
  const mine = await packageVersionOf(mod.file, path.join(ctx.appDir, 'web'));
  const theirs = await packageVersionOf(twin, path.join(ctx.appDir, 'worker'));
  if (mine === '' || mine !== theirs) {
    ctx.refusals.set(`${mod.rel}|${dll.toLowerCase()}`, `The worker has a ${dll} beside its copy of the module, but its version (${theirs === '' ? UNKNOWN_VERSION : theirs}) is not the web's (${mine === '' ? UNKNOWN_VERSION : mine}), so it is not taken.`);
    return undefined;
  }
  const from = path.join(path.dirname(twin), name);
  const to = path.join(path.dirname(mod.file), name);
  await copyBeside(ctx, mod, from, to);
  return { kind: 'twin', name, to, size: (await stat(to)).size, version: mine };
}

/**
 * Places what can be placed for the unmet imports of `mod`, adding the record of each file copied to `placed` as it is copied (so that a failure can take them back).
 * The runtime files go together or not at all (a module is never left with half of what it needs when the other half cannot be had); a file that is not one of them
 * is looked for in the worker's copy of the module.
 */
async function placeUnmet(ctx, mod, unmet, placed) {
  const supplies = await suppliesOf(ctx, unmet);
  if (supplies.every((s) => s.supply.source !== undefined)) {
    for (const one of supplies) placed.push(await placeRuntimeFile(ctx, mod, one)); // NOSONAR S9382: a handful of files, one after the other
  }
  for (const { dll } of unmet.filter((u) => !ctx.lenders.has(u.dll.toLowerCase()))) {
    const twin = await placeTwinFile(ctx, mod, dll); // NOSONAR S9382: see above
    if (twin !== undefined) placed.push(twin);
  }
}

/** The lines that say what was placed beside `mod`: one for the runtime files (which, from where), one for the files taken from the worker's copy. */
function placedLines(rel, placed) {
  const lines = [];
  const runtime = placed.filter((p) => p.kind === 'runtime');
  if (runtime.length > 0) {
    const { entry } = runtime[0];
    const files = runtime.map((p) => `${p.name} (${p.size} bytes)`).join(', ');
    const from = [...new Set(runtime.map((p) => p.from))].join(', ');
    lines.push(`${rel}: placed ${files} beside it, from the fetched ${entry.lender} (${from}): ${entry.runtime.name}, which is Microsoft's, not the project's (licence ${entry.runtime.licenceUrl})`);
  }
  const twin = placed.filter((p) => p.kind === 'twin');
  if (twin.length > 0) {
    const files = twin.map((p) => `${p.name} (${p.size} bytes)`).join(', ');
    lines.push(`${rel}: placed ${files} beside it, from the worker's copy of the same module (version ${twin[0].version}); the web's copy had the module's file alone`);
  }
  return lines;
}

// ── one module, and the folder ───────────────────────────────────────────────────────────────────────────────────────

/** The sentences for what is still unmet after the placing of `mod`: `{ cannot, problems }`. */
async function judge(ctx, mod, result) {
  const cannot = [];
  const problems = result.unreadable.map((u) => `${ctx.label}${mod.rel}: ${u.file} cannot be read as a Windows program (${u.reason})`);
  const kept = result.unmet.map((u) => u.dll);
  const order = [...ctx.lenders.keys()];
  const runtime = kept.filter((dll) => ctx.lenders.has(dll.toLowerCase())).toSorted((a, b) => order.indexOf(a.toLowerCase()) - order.indexOf(b.toLowerCase()));
  for (const dll of kept.filter((name) => !ctx.lenders.has(name.toLowerCase()))) {
    problems.push(unmetSentence(mod.rel, [dll], ctx.refusals.get(`${mod.rel}|${dll.toLowerCase()}`) ?? 'AIM carries no copy of it, and this build has none to place.', ctx.label));
  }
  if (runtime.length === 0) return { cannot, problems };
  const supplies = await suppliesOf(ctx, result.unmet.filter((u) => ctx.lenders.has(u.dll.toLowerCase())));
  const lacking = supplies.find((s) => s.supply.source === undefined);
  if (lacking !== undefined) cannot.push(unmetSentence(mod.rel, runtime, cannotTail(lacking.entry.runtime, runtime, lacking.supply), ctx.label));
  else problems.push(unmetSentence(mod.rel, runtime, `The fetched ${supplies[0].entry.lender} has ${runtime.length === 1 ? 'it' : 'them'}: build again and the build places ${runtime.length === 1 ? 'it' : 'them'} beside the module.`, ctx.label));
  return { cannot, problems };
}

/** Reads `mod`, places what it lacks (when `ctx.place`), and judges what is left: `{ lines, cannot, problems }`. */
async function settleModule(ctx, mod) {
  const placed = [];
  let result = await ctx.programNeeds(mod.file);
  try {
    for (let pass = 0; pass < MAX_PASSES && ctx.place && result.unmet.length > 0; pass += 1) {
      const before = placed.length;
      await placeUnmet(ctx, mod, result.unmet, placed); // NOSONAR S9382: a pass reads and places, then reads again
      if (placed.length === before) break;
      result = await ctx.programNeeds(mod.file); // NOSONAR S9382: see above
    }
  } catch (error) {
    // Only what THIS call placed is taken back (a file that was there before is never touched), so the module is as it was.
    // Every removal is tried, and one that fails is said beside the error that ended the placing (it would otherwise replace it).
    const outcomes = await Promise.allSettled(placed.map((one) => ctx.remove(one.to, { force: true })));
    const nameOf = (file) => path.relative(ctx.appDir, file).split(path.sep).join('/');
    const stuck = placed.flatMap((one, at) => (outcomes[at].status === 'rejected' ? [`${nameOf(one.to)} (${outcomes[at].reason?.code ?? outcomes[at].reason})`] : []));
    if (stuck.length === 0) throw error;
    // The sentence of the failed placing says the module is as it was: here it is not, and the sentence says so instead.
    const said = error instanceof Error ? error.message : String(error);
    throw new Error(`${said.replace('; what was placed beside it before is removed, so the module is as it was', '')}; and could not remove ${stuck.join(', ')} again, so the module is NOT as it was`, { cause: error });
  }
  return { lines: placedLines(ctx.label + mod.rel, placed), ...(await judge(ctx, mod, result)), delayed: result.delayed };
}

/**
 * Reads the native modules of the app folder `appDir` and, with `place` (the default), completes them. Resolves with `{ modules, lines, cannot, problems, notes }`:
 * `lines` say what was placed; `cannot` are sentences for modules that need Microsoft's runtime files that this build cannot place (the caller says them, and for the
 * desktop build they end it); `problems` are what no build step can mend (an import nothing carries, a module that is not a PE image); `notes`: delay-loaded DLLs that
 * are nowhere (not failures). `label` goes in front of each module's path in what is said (`resources/aim/` for the folder inside the installed app). `programNeeds` is the reader (`addonNeeds`; the tests' seam), `copyFile` the copier (the exclusive flag is always passed), `remove` the remover of what a failed placing takes back (`rm`; the tests' seam).
 */
export async function nativeModules({ appDir, root, manifest, key, env = {}, place = true, label = '', programNeeds = addonNeeds, copyFile = realCopyFile, remove = rm }) {
  const ctx = {
    appDir,
    env,
    place,
    label,
    programNeeds,
    copyFile,
    remove,
    base: fetchedToolsDir(root, key, env),
    lenders: runtimeFilesOf(manifest, key),
    supplies: new Map(),
    refusals: new Map(),
  };
  const modules = await findNativeModules(appDir);
  const done = { modules: modules.length, lines: [], cannot: [], problems: [], notes: [] };
  for (const mod of modules) {
    const one = await settleModule(ctx, mod); // NOSONAR S9382: one module after the other, so the lines come in order
    done.lines.push(...one.lines);
    done.cannot.push(...one.cannot);
    done.problems.push(...one.problems);
    for (const dll of one.delayed) done.notes.push(`${ctx.label}${mod.rel} delay-loads ${dll}, which is neither beside it nor among Windows' own DLLs (not a failure: it fails only when it calls into it)`);
  }
  return done;
}

/**
 * The sentences that say a folder's native modules would not load on a PC that has nothing but Windows (empty when all meet their imports): `nativeModules` without
 * placing, for a folder that is already made (the layout check of the desktop build, and the native smoke's own folder). `cannot` and `problems` both end a run here.
 */
export async function nativeModuleProblems(options) {
  const done = await nativeModules({ ...options, place: false });
  return { modules: done.modules, problems: [...done.problems, ...done.cannot] };
}

/** The word for how many modules were read, for a line. */
export const modulesWord = (n) => `${n} native ${plural(n, 'module', 'modules')}`;

/**
 * The folder that is about to be run under its own Node (the app's way) must be one whose native modules load on a PC that has nothing but Windows: this PC has
 * Microsoft's Visual C++ runtime, so a web whose password module needs it answers here and nowhere else (Jenkins build 22: the web never answered there). The modules are
 * read with the build's own reader and, when one cannot load, the run stops with the build's sentences instead of starting a web that cannot answer. Only on Windows and
 * only with the folder's own Node. `log` is told the line that says all met their imports (also resolved); `check` is the reader (the tests' seam).
 */
export async function proveNativeModules({ platform, arch, withNode, appDir, root, manifest, env, log = () => undefined, check = nativeModuleProblems }) {
  if (platform !== 'win32' || !withNode) return undefined;
  const { modules, problems } = await check({ appDir, root, manifest, key: platformKey(platform, arch), env });
  if (problems.length > 0) throw new Error(`the build folder's native modules would not load on a PC that has nothing but Windows, so the web would never answer:\n  - ${problems.join('\n  - ')}`);
  const line = `the native modules of the build folder meet their imports (${modulesWord(modules)} read): a PC with nothing but Windows loads them`;
  log(line);
  return line;
}
