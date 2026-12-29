// The last pass of `tools:fetch`: a tool that BORROWS a runtime file from another (the manifest's `runtime` with `fromTool`; dnglab and the Visual C++ runtime file Hugin's
// installer carries). A release build showed that a PC with nothing but Windows lacks Microsoft's Visual C++ runtime; Hugin's installer carries the files and
// the fetch keeps them (scripts/tools-runtime.mjs), and dnglab.exe needs one of them too, so once both are in place the SAME file is copied beside dnglab's program.
//
// The pass runs after every tool was handled, on every run (also when everything was in place, also with --only or --skip), for every tool of the platform that is in
// place and borrows, and is idempotent. For a borrower T from a lender S it decides everything before it writes anything:
//   - the source is S's own file, `<S>/<S's runtime.into>/<file>`, taken only when S is in place and current and its marker records the file; it must be a regular file
//     on a way with no link, an x64 PE image, and its bytes must hash to what S's marker recorded when S was fetched (that is what is checked: a change to the file alone is caught; the marker itself is the user's own file);
//   - the destination is `<T>/<into>/<file>`, every component lstat-ed (a link is refused): absent is copied with the exclusive flag, present with the same bytes is left
//     alone, present with other bytes is refused and NEVER overwritten;
//   - then T's marker gains (or keeps) `runtime: [{ name, from: S, size, sha256 }]`, written atomically and only when it changes, and T's programs are read by the guard
//     STRICTLY (scripts/pe-needs.mjs): a need that is still unmet makes T not ready.
// S not in place (not fetched, did not unpack, a folder that is not current) leaves T as it is, and the pass says in plain words what T lacks, that it comes from S's
// installer, what that means and the command to run. A recorded file that is gone is copied again. `--dry-run` runs the same decisions and writes nothing.
import { constants } from 'node:fs';
import { lstat, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fixSentence, machineOf, toolNeeds, toolNeedsMessage, withFileSource } from './pe-needs.mjs';
import { printable } from './printable.mjs';
import { hashFile } from './tools-download.mjs';
import { MARKER } from './tools-manifest.mjs';
import { firstLink } from './tools-runtime.mjs';

const short = (sha256) => sha256.slice(0, 12);
const slash = (p) => p.split(path.sep).join('/');

/** The folder the files of `runtime` go to or come from, inside the tool's folder `folder`. */
const intoOf = (folder, runtime) => (runtime.into === '.' ? folder : path.join(folder, ...runtime.into.split('/')));

/** The platform's tools that borrow, as `[name, tool]` pairs. */
export const borrowersOf = (tools) => Object.entries(tools).filter(([, tool]) => tool.runtime?.fromTool !== undefined);

/** The marker's `runtime` records by lower-case name. */
export const recordedOf = (marker) => new Map((Array.isArray(marker?.runtime) ? marker.runtime : []).map((r) => [String(r?.name).toLowerCase(), r]));

/** The lstat of `file`, or undefined when it is not there. */
async function lstatOf(file) {
  try {
    return await lstat(file);
  } catch (e) {
    if (e?.code === 'ENOENT') return undefined;
    throw e;
  }
}

/**
 * Whether a folder's state counts as in place for this pass: `in-place`, or `texts` (the program and its checks are fine and only a downloaded licence text is missing; the borrow reads
 * only the program and its runtime, the texts are added by a run that includes the tool, and the builds refuse a folder without them).
 */
const isPlaced = (view) => view.state === 'in-place' || view.state === 'texts';

/** How a lender that is not in place is said: not fetched, did not unpack (with the state file's reason), or a folder that is not current (with why). */
function lenderWhy(lender, state, fetchState) {
  const entry = fetchState[lender];
  if (entry?.status === 'not-unpacked') return `${lender} did not unpack: ${entry.reason}`;
  if (state.state === 'absent') return `${lender} is not fetched`;
  return `${lender} ${state.why}`;
}

/** The sentence for a borrower that has to wait for its lender. */
const waitSentence = ({ name, files, lender, why, fix }) => {
  const head = `lacks ${files.join(', ')}, which comes from ${lender}'s installer (${why}); ${name} starts only on a PC that has Microsoft's Visual C++ runtime until then.`;
  // A lender that is a folder that is not current is left alone by a plain fetch: its own fix goes first, and the same run completes this tool.
  if (fix !== undefined) return `${head} To put ${lender} in place: ${fix} (that run completes ${name} too)`;
  return `${head} When ${lender} is in place, run: corepack pnpm tools:fetch`;
};

/**
 * The source of `file` in the lender's folder, checked: `{ file, size, sha256 }` or `{ refused }`. The way down to it holds no link, it is a regular file and an x64 PE
 * image, and its bytes hash to what the lender's marker recorded (`record`).
 */
export async function sourceOf({ lender, lenderFolder, lenderRuntime, file, record, platformDir }) {
  const into = intoOf(lenderFolder, lenderRuntime);
  const label = `${lender}/${file}`;
  // From the platform folder down, so the lender's own folder is the first step of the way (a lender that is a link would be read from outside the tools folder).
  const link = await firstLink(platformDir, lenderFolder, into);
  if (link !== undefined) return { refused: `${slash(path.relative(platformDir, link))} is a link (a junction or a symbolic link): refused, ${label} is not taken through it` };
  const source = path.join(into, file);
  const info = await lstatOf(source);
  // A source that is a hard link is taken as the regular file it is: it is only read, and whoever could make one could write the destination directly.
  if (!info?.isFile()) return { refused: `${label} is not a regular file in ${lender}'s folder: refused` };
  const machine = await withFileSource(source, machineOf).catch(() => 'not a PE image');
  if (machine !== 'x64') return { refused: `${label} is ${machine}, not x64: refused` };
  const sha256 = await hashFile(source);
  if (record?.sha256 !== sha256) {
    return { refused: `${label} changed since ${lender} was fetched (its marker records sha256 ${record?.sha256 === undefined ? 'none' : short(record.sha256)}, the file hashes to ${short(sha256)}): not copied; the bytes must be those ${lender}'s marker recorded when ${lender} was fetched` };
  }
  return { file: source, rel: slash(path.relative(lenderFolder, source)), size: info.size, sha256 };
}

/**
 * What to do about one file of the borrower: `{ file, action }` with action `have` (it is there and the marker records the same bytes), `record` (there with the
 * lender's bytes, the marker does not say so), `copy`, `wait` (the lender is not ready) or `refuse` (with `why`); `source` for the ones that have one.
 */
async function decide(ctx, { name, tool, folder, file, recorded }) {
  const lender = tool.runtime.fromTool;
  const into = intoOf(folder, tool.runtime);
  const dest = path.join(into, file);
  const info = await lstatOf(dest);
  if (info?.isFile() === false) return { file, action: 'refuse', why: `${name}/${file} is not a regular file (a link or a folder): refused` };
  const destSha = info === undefined ? undefined : await hashFile(dest);
  const mine = recorded.get(file.toLowerCase());
  if (destSha !== undefined && mine?.sha256 === destSha) return { file, action: 'have', record: { name: file, from: mine.from, size: info.size, sha256: destSha } };
  const state = await ctx.stateOf(lender);
  if (!isPlaced(state)) return { file, action: 'wait', why: lenderWhy(lender, state, ctx.fetchState), fix: state.state === 'different' ? fixSentence(lender, ctx.tools[lender]) : undefined };
  const lenderTool = ctx.tools[lender];
  const record = recordedOf(state.marker).get(file.toLowerCase());
  const source = await sourceOf({ lender, lenderFolder: path.join(ctx.platformDir, lender), lenderRuntime: lenderTool.runtime, file, record, platformDir: ctx.platformDir });
  if (source.refused !== undefined) return { file, action: 'refuse', why: source.refused };
  const wanted = { name: file, from: lender, size: source.size, sha256: source.sha256 };
  if (destSha === undefined) return { file, action: 'copy', source, record: wanted };
  if (destSha === source.sha256) return { file, action: 'record', record: wanted };
  return { file, action: 'refuse', why: `${name}/${file} is already there with other bytes (sha256 ${short(destSha)}, ${lender}'s is ${short(source.sha256)}): refused, never overwritten` };
}

/** The outcome of a borrower whose decisions are made: a refusal, a wait, or `undefined` (go on). */
function blockedBy(name, tool, decisions) {
  const refused = decisions.filter((d) => d.action === 'refuse');
  if (refused.length > 0) return { name, status: 'refused', message: refused.map((d) => d.why).join('; ') };
  const waiting = decisions.filter((d) => d.action === 'wait');
  if (waiting.length === 0) return undefined;
  return { name, status: 'not-ready', message: waitSentence({ name, files: waiting.map((d) => d.file), lender: tool.runtime.fromTool, why: waiting[0].why, fix: waiting[0].fix }) };
}

/** What `--dry-run` says of the decisions: one sentence, nothing written. */
function planSentence(name, tool, decisions) {
  const lender = tool.runtime.fromTool;
  const parts = decisions.map((d) => {
    if (d.action === 'copy') return `copy ${d.file} (${d.source.size} bytes) from ${lender}'s ${d.source.rel} into ${name}'s folder`;
    if (d.action === 'record') return `record ${d.file}, which is already beside it with ${lender}'s bytes, in its marker`;
    return `leave ${d.file}, which is already beside it`;
  });
  return `${name}: the last pass would ${parts.join('; ')}`;
}

/** The line for a file that was placed: where from, how big, whose, and where the licence is. */
function keptLine(name, tool, d) {
  const { runtime } = tool;
  return `${name}: kept ${d.file} of ${runtime.name} from ${runtime.fromTool} (${d.source.rel}, ${d.record.size} bytes, sha256 ${short(d.record.sha256)}); it is Microsoft's, not the project's: licence ${runtime.licenceUrl}`;
}

/** Writes what the decisions say: the copies (exclusive), then the marker when it changes. Returns whether anything was written. */
async function apply(ctx, { name, tool, folder, marker, decisions }) {
  const into = intoOf(folder, tool.runtime);
  const copied = [];
  try {
    for (const d of decisions.filter((x) => x.action === 'copy')) {
      await mkdir(into, { recursive: true }); // NOSONAR S9382: a handful of files, one after the other
      await ctx.copyFile(d.source.file, path.join(into, d.file), constants.COPYFILE_EXCL); // NOSONAR S9382: see above
      copied.push({ decision: d, file: path.join(into, d.file) });
    }
    const records = decisions.map((d) => d.record);
    const write = JSON.stringify(marker.runtime) !== JSON.stringify(records);
    if (write) await ctx.writeJson(path.join(folder, MARKER), { ...marker, runtime: records });
    for (const { decision } of copied) ctx.log(keptLine(name, tool, decision)); // said once it is whole: the marker names what is there
    return copied.length > 0 || write;
  } catch (e) {
    // Only what THIS run copied is undone (a file that was there before is never touched), so the folder is as it was and the next run starts clean.
    for (const { file } of copied) await rm(file, { force: true }); // NOSONAR S9382: a handful of files, one after the other
    throw e;
  }
}

/** One borrower: the result of the pass for it, or undefined when it is not in place (its own step said why). */
async function completeOne(ctx, name, tool) {
  const own = await ctx.stateOf(name);
  if (!isPlaced(own)) return undefined;
  const folder = path.join(ctx.platformDir, name);
  // From the platform folder down: the borrower's own folder is the first step (a borrower that is a link would have the file and its marker written outside the tools
  // folder). The fetch's general view of a tool folder that is a link is not changed here: only this pass refuses it.
  const link = await firstLink(ctx.platformDir, folder, intoOf(folder, tool.runtime));
  if (link !== undefined) return { name, status: 'refused', message: `${slash(path.relative(ctx.platformDir, link))} is a link (a junction or a symbolic link): refused, nothing is copied through it` };
  const recorded = recordedOf(own.marker);
  const decisions = [];
  for (const file of tool.runtime.files) decisions.push(await decide(ctx, { name, tool, folder, file, recorded })); // NOSONAR S9382: a handful of files, one after the other
  const blocked = blockedBy(name, tool, decisions);
  if (blocked !== undefined) return blocked;
  if (ctx.dryRun) return { name, status: 'plan', message: planSentence(name, tool, decisions) };
  const changed = await apply(ctx, { name, tool, folder, marker: own.marker, decisions });
  const { failing } = await toolNeeds(folder, tool, ctx.check);
  if (failing.length > 0) return { name, status: 'not-ready', message: toolNeedsMessage(name, failing) };
  const files = tool.runtime.files.join(', ');
  const from = tool.runtime.fromTool;
  return { name, status: changed ? 'completed' : 'skipped', message: `${files} ${changed ? 'beside it' : 'already beside it'} (from ${from}); every program meets its imports` };
}

/**
 * The pass. `ctx`: `tools` (the platform's tools), `platformDir`, `stateOf(name)` (`{ state: 'in-place' | 'texts' | 'different' | 'absent', why?, marker? }`; `texts` counts as in place), `fetchState` (the
 * state file's tools), `writeJson(file, value)`, `check` (the guard's reader), `log(line)`, `dryRun`. Resolves with the results (`{ name, status, message }`) of the
 * borrowers that are in place; the statuses are completed, skipped, not-ready, refused and (a dry run) plan.
 */
export async function borrowPass(ctx) {
  const results = [];
  for (const [name, tool] of borrowersOf(ctx.tools)) {
    try {
      const done = await completeOne(ctx, name, tool); // NOSONAR S9382: one tool after the other, so the lines come in the manifest's order
      if (done !== undefined) results.push(done);
    } catch (e) {
      // As every other step does: a tool's exception is its result, never the end of the command (the summary and the other tools' results stay).
      results.push({ name, status: 'failed', message: `the last pass failed: ${printable(e instanceof Error ? e.message : String(e), 4000)}` });
    }
  }
  return results;
}

/** How a borrower's own step treats its borrowed names: the lower-case names the guard does not count while the tool is fetched (they are placed at the end), or none. */
export const borrowedNames = (tool) => (tool.runtime?.fromTool === undefined ? [] : tool.runtime.files.map((f) => f.toLowerCase()));

/** The progress line of a borrower's own step that says a file comes later. */
export const comesLaterLine = (name, tool, waived) =>
  `${name}: ${waived.join(', ')} comes with ${tool.runtime.fromTool} and is placed at the end of the command; until then ${name} starts only on a PC that has Microsoft's Visual C++ runtime`;
