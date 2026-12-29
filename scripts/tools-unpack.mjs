// What `corepack pnpm tools:fetch` does with the Linux archive kinds: a tar (gz or xz), a .deb, one bz2 file and a SET of
// Debian packages. There is NO JavaScript decoder and no new dependency: the system's tar, gzip, xz, bzip2 and dpkg-deb unpack the bytes, each started by
// its ABSOLUTE path (found once, in three fixed system folders, never by PATH) with an argument array and a clean environment (`unpackEnv`: PATH is those
// folders alone, which is where tar finds gzip and xz). The bytes are the ones whose SHA-256 the fetch checked: they are written to a copy in the command's own
// temporary folder, re-hashed right before the program starts (the way the MSI is), and only the members the manifest names are taken out.
//
//   unpackMembers      a tar.gz, tar.xz or .deb: the named members land at the manifest's paths (a tar is asked for them by exact name; a .deb is unpacked whole,
//                      by dpkg-deb -x, which runs no maintainer script)
//   unpackBz2          one compressed program: bzip2 -d, and the result lands under the manifest's output name
//   createSetUnpacker  a set of Debian packages: each .deb is unpacked by dpkg-deb -x and merged into ONE folder that keeps Debian's layout; the manifest's
//                      `drop` folders are dropped but for each package's own copyright file; a part with `keep` (the package of the common licence texts) keeps only the files under its
//                      folders and its own copyright file; a file two packages both carry is refused; a symbolic link is allowed when
//                      its target resolves inside the folder, and any other fails the step
//
// Both caps (the entry count and the unpacked bytes) are checked AFTER the program has written, as the MSI's are: a hostile package could fill the disk within the ten-minute bound before it is refused,
// and the fetch's clean-up then removes everything the run made. The inputs are hash-pinned, so this is accepted as it is.
//
// Every program here gets its modes from this module, not from the archive: a file is 0755 when the archive gave it an execute bit and 0644 otherwise (the resolver
// needs X_OK on a program, and a setuid bit is never carried). `run(file, args, { timeout, env })` is the fetch's process runner (the test seam: scripts/test-linux-fakes.mjs).
import { existsSync, statSync } from 'node:fs';
import { chmod, lstat, mkdir, readdir, readlink, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { printable } from './printable.mjs';
import { hashFile } from './tools-download.mjs';

/** Where the system's programs are looked for, in this order, and nowhere else. */
export const SYSTEM_DIRS = ['/usr/local/bin', '/usr/bin', '/bin'];
/** How long one unpack program may run. */
export const UNPACK_TIMEOUT_MS = 10 * 60_000;
/** The Debian package that holds each program, for the sentence that says what to install. */
const PACKAGES = { tar: 'tar', gzip: 'gzip', xz: 'xz-utils', bzip2: 'bzip2', 'dpkg-deb': 'dpkg' };
/** The programs each kind needs (GNU tar starts gzip or xz itself). */
const NEEDS = { 'tar.gz': ['tar', 'gzip'], 'tar.xz': ['tar', 'xz'], bz2: ['bzip2'], deb: ['dpkg-deb'], 'deb-set': ['dpkg-deb'] };
const TAR_FLAG = { 'tar.gz': '-z', 'tar.xz': '-J' };

const isFile = (p) => existsSync(p) && statSync(p).isFile();

/** The absolute path of the system program `name` in SYSTEM_DIRS, or undefined. */
export const findSystemTool = (name, exists = isFile) => SYSTEM_DIRS.map((dir) => `${dir}/${name}`).find((candidate) => exists(candidate));

/** The system programs found, `{ name: absolute path }` (found once; a name that is not installed is not there). Only Linux unpacks these kinds: elsewhere none. */
export function resolveSystemTools(platform, exists = isFile) {
  if (platform !== 'linux') return {};
  return Object.fromEntries(Object.keys(PACKAGES).map((name) => [name, findSystemTool(name, exists)]).filter(([, found]) => found !== undefined));
}

/** The sentence that says a kind cannot be unpacked because a program is missing and which Debian package to install in the image, or undefined when all are there. */
export function systemToolProblem(kind, tools) {
  const missing = (NEEDS[kind] ?? []).filter((name) => tools[name] === undefined);
  if (missing.length === 0) return undefined;
  const many = missing.length > 1;
  return `a ${kind} is unpacked with the system's ${missing.join(', ')}, which ${many ? 'are' : 'is'} not installed in ${SYSTEM_DIRS.join(', ')} (Debian package${many ? 's' : ''} ${missing.map((n) => PACKAGES[n]).join(', ')}): install ${many ? 'them' : 'it'} in the image and fetch again`;
}

/** The environment of every unpack program: the system folders alone on PATH, the C locale. Nothing of the caller's environment is passed on. */
export const unpackEnv = () => ({ PATH: SYSTEM_DIRS.join(':'), LC_ALL: 'C' });

/** The last lines of a program's error output, for a message. */
const tail = (text) => printable((text ?? '').trim().split('\n').slice(-3).join(' | '), 400);

/** Runs the system program `name` with `args` and throws what it said when it does not end with status 0. `on` names the file in the message. */
async function runChecked({ run, tools, name, args, on }) {
  const done = await run(tools[name], args, { timeout: UNPACK_TIMEOUT_MS, env: unpackEnv() });
  const where = on === undefined ? '' : ` on ${on}`;
  if (done.error) throw new Error(`${name} could not be run${where} (${done.error.message})`);
  if (done.status !== 0) throw new Error(`${name} failed (exit ${done.status})${where}: ${tail(done.stderr)}`);
}

/** Writes the verified bytes to a copy the program can read and checks the copy's hash again, right before the program starts (a copy that changed is not unpacked). */
async function copyVerified({ buffer, sha256, dir, name }) {
  const copy = path.join(dir, `verified-${name}`);
  await writeFile(copy, buffer, { flag: 'wx' });
  if ((await hashFile(copy)) !== sha256) throw new Error(`${name} changed after it was verified: it was not unpacked`);
  return copy;
}

/** 0755 for a file that has an execute bit, 0644 for the rest (never a setuid, setgid or sticky bit, never write for others). */
export const modeOf = (stats) => ((stats.mode & 0o111) === 0 ? 0o644 : 0o755);

// ── a tar or a .deb: the named members ───────────────────────────────────────────────────────────────────────────────

/** tar: unpack the exact member names, with the program's own compression flag; nothing else is written. */
const tarExtract = ({ kind, copy, files, extracted, tools, run, file }) => {
  const names = files.map((spec) => spec.from);
  const args = ['-x', TAR_FLAG[kind], '-f', copy, '-C', extracted, '--no-same-owner', '--no-same-permissions', '--no-wildcards', '--', ...names];
  return runChecked({ run, tools, name: 'tar', args, on: file });
};

/** dpkg-deb -x: the data member of the package into a folder; no maintainer script runs. */
const debExtract = ({ copy, extracted, tools, run, file }) => runChecked({ run, tools, name: 'dpkg-deb', args: ['-x', copy, extracted], on: file });

const EXTRACTORS = { 'tar.gz': tarExtract, 'tar.xz': tarExtract, deb: debExtract };

/** Moves one named member to its place in `stage` as a regular file with a sane mode: `{ to, size, sha256 }`. */
async function takeOne({ from, spec, stage }) {
  const source = path.join(from, ...spec.from.split('/'));
  let stats;
  try {
    stats = await lstat(source);
  } catch {
    throw new Error(`the archive has no member ${printable(spec.from)}`);
  }
  if (!stats.isFile()) throw new Error(`${printable(spec.from)} is not a regular file in the archive (a link or a folder): refused`);
  // lstat follows no link on the member itself, but it does follow one in a folder ABOVE it (a .deb is unpacked whole): the file must really lie inside the unpacked folder.
  const [realSource, realFrom] = await Promise.all([realpath(source), realpath(from)]);
  if (!inside(realFrom, realSource)) throw new Error(`${printable(spec.from)} is reached through a link: refused`);
  const dest = path.join(stage, ...spec.to.split('/'));
  await mkdir(path.dirname(dest), { recursive: true });
  await rename(source, dest);
  await chmod(dest, modeOf(stats));
  return { to: spec.to, size: stats.size, sha256: await hashFile(dest) };
}

/** The members the manifest names, out of the unpacked folder `from`, into `stage`, within the size cap. */
async function takeFiles({ from, files, stage, limits }) {
  const taken = [];
  let total = 0;
  for (const spec of files) {
    const one = await takeOne({ from, spec, stage }); // NOSONAR S9382: one member after the other, the size cap is checked in order
    total += one.size;
    if (total > limits.maxUnpackedBytes) throw new Error(`the members unpack to more than ${limits.maxUnpackedBytes} bytes: refused`);
    taken.push(one);
  }
  return { files: taken };
}

/**
 * The named members of a tar.gz, tar.xz or .deb (`kind`), from the verified `buffer`: written to a copy in `tmp`, unpacked by the system's tar or dpkg-deb into a folder
 * of `tmp`, and moved to the manifest's paths in `stage`. Resolves with `{ files: [{ to, size, sha256 }] }`; throws what the program said when it fails.
 */
export async function unpackMembers({ kind, buffer, sha256, file, files, limits, tmp, stage, tools, run }) {
  const extractor = EXTRACTORS[kind];
  if (extractor === undefined) throw new Error(`cannot unpack a ${kind} as an archive of named members`);
  const copy = await copyVerified({ buffer, sha256, dir: tmp, name: file });
  const extracted = path.join(tmp, 'extracted');
  await mkdir(extracted);
  await extractor({ kind, copy, files, extracted, tools, run, file });
  return takeFiles({ from: extracted, files, stage, limits });
}

// ── one compressed file ──────────────────────────────────────────────────────────────────────────────────────────────

/** One bzip2 file: the system's bzip2 unpacks the verified copy beside itself (named without `.bz2`), and the result lands as `output`, executable. */
export async function unpackBz2({ buffer, sha256, file, output, limits, tmp, stage, tools, run }) {
  const copy = await copyVerified({ buffer, sha256, dir: tmp, name: file });
  await runChecked({ run, tools, name: 'bzip2', args: ['-d', '--', copy], on: file });
  const unpacked = copy.slice(0, -'.bz2'.length);
  let stats;
  try {
    stats = await lstat(unpacked);
  } catch {
    throw new Error(`bzip2 ended without making ${path.basename(unpacked)}`);
  }
  if (!stats.isFile()) throw new Error(`${path.basename(unpacked)} is not a regular file: refused`);
  if (stats.size > limits.maxUnpackedBytes) throw new Error(`${file} unpacks to ${stats.size} bytes, over the cap of ${limits.maxUnpackedBytes}`);
  const dest = path.join(stage, ...output.split('/'));
  await mkdir(path.dirname(dest), { recursive: true });
  await rename(unpacked, dest);
  await chmod(dest, 0o755);
  return { files: [{ to: output, size: stats.size, sha256: await hashFile(dest) }] };
}

// ── a set of Debian packages ─────────────────────────────────────────────────────────────────────────────────────────

/** Why a link at `at` with `target` may not stay: it points out of the folder (absolute, or up past the top), or undefined. Resolved lexically, link by link. */
function linkProblem(at, target) {
  if (target.includes('\\') || path.posix.isAbsolute(target)) return `points at ${printable(target)}, which is outside the folder`;
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(at), target));
  return resolved === '..' || resolved.startsWith('../') ? `points at ${printable(target)}, which leaves the folder` : undefined;
}

/** Whether `at` is `folder` or inside it. */
const within = (folder, at) => at === folder || at.startsWith(`${folder}/`);

/**
 * Whether the file or link at `at` of `part` stays. A part with `keep` (the package that carries the common licence texts: Debian's `base-files`) keeps only what is under its folders, and its own
 * copyright file when the set keeps copyright files: the rest of that package is not part of any program. Any other part keeps everything outside the dropped folders, and (with keepCopyright) its
 * own copyright file in them.
 */
function staysIn(tool, part, at) {
  const copyright = tool.keepCopyright === true && at === `usr/share/doc/${part.name}/copyright`;
  if (part.keep !== undefined) return part.keep.some((folder) => within(folder, at)) || copyright;
  return !tool.drop.some((folder) => within(folder, at)) || copyright;
}

/** Counts one more entry (a folder too) against the set's cap. */
function countEntry(state, limits) {
  state.entries += 1;
  if (state.entries > limits.maxEntries) throw new Error(`the set holds more than ${limits.maxEntries} entries: refused`);
}

/**
 * Refuses to put `at` anywhere below a symbolic link that is already in the stage: every folder above it is looked at (lstat, no link followed) BEFORE anything is made or moved. A file placed
 * through a link goes where the link leads, which two links that each pass the text check can make a place OUTSIDE the folder (the final walk would refuse the set, but only after the file was
 * written), and which also hides that two packages carry one file (the owner map would record the path under the link and the file would land under another). So nothing is ever placed
 * through a link, and a step that fails leaves nothing outside the stage. (The other way, placing every link last, would also cover it; this one fails at the offending entry, and says which.)
 */
async function refuseThroughLink(ctx, at) {
  const { stage, part } = ctx;
  const folders = at.split('/').slice(0, -1);
  let current = stage;
  for (let i = 0; i < folders.length; i += 1) {
    current = path.join(current, folders[i]);
    let stats;
    try {
      stats = await lstat(current); // NOSONAR S9382: the folders above one place, top down
    } catch (e) {
      if (e?.code === 'ENOENT') return; // nothing from here down exists yet: it is made fresh
      throw e;
    }
    if (stats.isSymbolicLink()) throw new Error(`${printable(at)} of ${printable(part.name)} would be written through the link ${printable(folders.slice(0, i + 1).join('/'))}: refused`);
  }
}

/** Puts `source` (a file or a link) at `at` in the stage: refused when another package has it, or when a link lies above it; `mode` undefined for a link. */
async function settle(ctx, source, at, mode) {
  const { state, part, stage } = ctx;
  if (state.owner.has(at)) throw new Error(`${printable(at)} is in both ${printable(state.owner.get(at))} and ${printable(part.name)}: refused`);
  await refuseThroughLink(ctx, at);
  const dest = path.join(stage, ...at.split('/'));
  await mkdir(path.dirname(dest), { recursive: true });
  await rename(source, dest);
  if (mode !== undefined) await chmod(dest, mode);
  state.owner.set(at, part.name);
  state.kept += 1;
}

/** One link of a package: refused when its target leaves the folder, kept like a file when it stays. */
async function placeLink(ctx, source, at) {
  const stays = staysIn(ctx.tool, ctx.part, at);
  if (!stays) return;
  const problem = linkProblem(at, await readlink(source));
  if (problem !== undefined) throw new Error(`${printable(at)} of ${printable(ctx.part.name)} is a link that ${problem}: refused`);
  await settle(ctx, source, at);
  ctx.state.links.push(at);
}

/** One regular file of a package: counted, and kept or dropped. */
async function placeFile(ctx, source, at) {
  const stats = await lstat(source);
  ctx.state.bytes += stats.size;
  if (ctx.state.bytes > ctx.tool.limits.maxUnpackedBytes) throw new Error(`the set unpacks to more than ${ctx.tool.limits.maxUnpackedBytes} bytes: refused`);
  if (!staysIn(ctx.tool, ctx.part, at)) return;
  await settle(ctx, source, at, modeOf(stats));
  ctx.state.keptBytes += stats.size;
  if (at === `usr/share/doc/${ctx.part.name}/copyright`) ctx.copyright = true;
}

/** The entries of one unpacked package, folder by folder: files and links are placed, anything else (a device, a pipe) is refused. */
async function mergeFolder(ctx, dir, rel) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const at = rel === '' ? entry.name : `${rel}/${entry.name}`;
    const source = path.join(dir, entry.name);
    countEntry(ctx.state, ctx.tool.limits);
    if (entry.isDirectory()) await mergeFolder(ctx, source, at); // NOSONAR S9382: depth first, the caps are checked in order
    else if (entry.isSymbolicLink()) await placeLink(ctx, source, at); // NOSONAR S9382: see above
    else if (entry.isFile()) await placeFile(ctx, source, at); // NOSONAR S9382: see above
    else throw new Error(`${printable(at)} of ${printable(ctx.part.name)} is neither a file, a folder nor a link: refused`);
  }
}

/** Whether `resolved` is inside `root` (both real paths). */
const inside = (root, resolved) => {
  const relative = path.relative(root, resolved);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

/** One step of a link's target from `current` (a real path): `..` goes to the parent of where it is, a name that is a link is followed to where it really is, anything else (also a name that is not there) just is. */
async function stepOf(current, name) {
  if (name === '..') return path.dirname(current);
  const next = path.join(current, name);
  try {
    return (await lstat(next)).isSymbolicLink() ? await realpath(next) : next;
  } catch (e) {
    if (e?.code === 'ENOENT' || e?.code === 'ELOOP') return next;
    throw e;
  }
}

/**
 * Where the link at `at` leads, walked name by name from the folder it is in (so that `b/../x` goes through where `b` really is, which a lexical reading does not): an error as soon as a step
 * is outside the folder. A name that is not there is not followed. Resolves with whether the link leads to nothing (dangling): such a link is left, and listed by `finish`.
 */
async function checkLink(stage, root, at) {
  const target = await readlink(path.join(stage, ...at.split('/')));
  let current = await realpath(path.dirname(path.join(stage, ...at.split('/'))));
  for (const name of target.split('/').filter((part) => part !== '' && part !== '.')) {
    current = await stepOf(current, name); // NOSONAR S9382: the steps of one link, in order
    if (!inside(root, current)) throw new Error(`${printable(at)} is a link that really leads outside the folder (to ${printable(current)}): refused`);
  }
  try {
    await lstat(current);
    return false;
  } catch (e) {
    if (e?.code === 'ENOENT') return true;
    throw e;
  }
}

/** After the last package: every link that was kept, and where it really leads (through another link, or a folder that is a link): inside the folder, or not at all. Resolves with the links that lead to nothing, `[{ at, part }]`. */
async function checkLinks(stage, links, owner) {
  const root = await realpath(stage);
  const dangling = [];
  for (const at of links) {
    if (await checkLink(stage, root, at)) dangling.push({ at, part: owner.get(at) }); // NOSONAR S9382: a few hundred links, one after the other
  }
  return dangling;
}

/**
 * The unpacker of a set: `add(part, buffer)` for each package in turn (the verified bytes), then `finish()`. `tool` is the manifest entry (`limits` for the whole set,
 * `drop`, `keepCopyright`); `stage` is the folder the set is merged into. `add` resolves with `{ name, version, file, sha256, bytes, copyright }` (`copyright`: whether the
 * package's own copyright file stayed); `finish` with `{ entries, bytes, kept, keptBytes, dangling }`: every entry and byte the packages held (dropped ones included, which is what the caps bound),
 * the files and links that stayed, the bytes of those files and the links that lead to nothing (`[{ at, part }]`: left, and said, so the first real fetch shows which packages have one).
 */
export function createSetUnpacker({ tool, tmp, stage, tools, run }) {
  const state = { entries: 0, bytes: 0, kept: 0, keptBytes: 0, index: 0, owner: new Map(), links: [] };
  return {
    async add(part, buffer) {
      state.index += 1;
      const dir = path.join(tmp, `set-${state.index}`);
      const root = path.join(dir, 'root');
      await mkdir(root, { recursive: true });
      await mkdir(stage, { recursive: true });
      const copy = await copyVerified({ buffer, sha256: part.sha256, dir, name: part.file });
      await runChecked({ run, tools, name: 'dpkg-deb', args: ['-x', copy, root], on: part.file });
      const ctx = { tool, part, stage, state, copyright: false };
      await mergeFolder(ctx, root, '');
      await rm(dir, { recursive: true, force: true });
      return { name: part.name, version: part.version, file: part.file, sha256: part.sha256, bytes: buffer.length, copyright: ctx.copyright };
    },
    async finish() {
      await mkdir(stage, { recursive: true });
      const dangling = await checkLinks(stage, state.links, state.owner);
      return { entries: state.entries, bytes: state.bytes, kept: state.kept, keptBytes: state.keptBytes, dangling };
    },
  };
}
