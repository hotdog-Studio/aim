// The optional tools of the Windows installer, as archives of their own.
//
// The installer's status line says what it is doing, one line for each tool it unpacks, so each optional tool (ffmpeg, rclone, restic, dnglab, Hugin) is carried apart from the app: the packager's
// archive of the app leaves the five folders out (the `filter` of the server folder in apps/desktop/electron-builder.config.mjs), `corepack pnpm build:desktop` makes one 7z archive for each of them
// here, and apps/desktop/build/installer.nsh unpacks the archive of each tool that is ticked, with the plugin the packager unpacks its own archive with (an unticked tool is never unpacked).
// What follows the packager puts back: the zip is a copy of the whole app and must hold the tools, so they are added to it after the packager wrote it (and copied back into the unpacked app, which the
// layout check and the app smoke read).
//
// Everything is made with the 7-Zip the packager itself uses (its `toolsets/7zip`: the same program and, for an archive the installer unpacks, the same switches as its own archive of the app,
// `installTimeDecodable`: the installer's plugin reads only plain LZMA2 with the one branch filter BCJ, and silently skips the files of an archive made with another one). Nothing here downloads a
// program: the packager's 7-Zip is in its cache before the build starts (scripts/build-desktop.mjs checks that), and `--fetch` is the one way it is fetched.
//
// What the installer checks after it unpacked a tool is the LAST file the archive holds, in the order the archive lists (and 7-Zip's engine, which the installer's plugin is made of, unpacks) its
// files: it is written at the end, so a unpacking that stopped on the way (a full disk, a write error) has not made it. `lastFileOf` reads it from the archive's own listing. (The tool's marker,
// `.aim-tool.json`, is not that file: 7-Zip lists and unpacks it first.) A finished unpacking always has the file, whatever the order, so the check can fail a good install never.
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import { removeWaiting } from './remove-waiting.mjs';
import { missingTexts } from './tools-licence.mjs';
import { MARKER, toolsOf } from './tools-manifest.mjs';

const run = promisify(execFile);

/** The folder (inside `dist/`) the archives are made in: outside `dist/desktop`, which the build empties before the packager runs. */
export const ARCHIVES_FOLDER = 'desktop-tools';

/** The archive of a tool: `<id>.7z`. */
export const archiveNameOf = (id) => `${id}.7z`;

/** The ids of the tools the platform `key` ships, in the manifest's order (the installer's optional lines). */
export const shippedToolIds = (manifest, key) =>
  Object.entries(toolsOf(manifest, key))
    .filter(([, tool]) => tool.ships !== false)
    .map(([id]) => id);

/** The place of a tool inside a server folder or an unpacked app's `resources/aim`: `tools/<key>/<id>`. */
const toolPath = (key, id) => path.join('tools', key, id);

/**
 * The packager's own archiver, loaded from where pnpm installed it (the desktop app depends on it): `{ archive, compressArgs, sevenZip }`. `archive(format, outFile, dir, options)` is its
 * `archive` (7-Zip over a folder), `compressArgs(format, options)` its `compute7zCompressArgs` (the switches), `sevenZip()` its `getPath7za` (the path of its 7-Zip, fetched only when the packager's cache
 * does not hold it). Nothing is run here.
 */
export function packagerArchiver(app = path.join(import.meta.dirname, '..', 'apps', 'desktop')) {
  const fromApp = createRequire(path.join(app, 'package.json'));
  const libDir = path.dirname(createRequire(fromApp.resolve('electron-builder/package.json')).resolve('app-builder-lib/package.json'));
  const fromLib = createRequire(path.join(libDir, 'package.json'));
  const { archive, compute7zCompressArgs } = fromLib(path.join(libDir, 'out', 'targets', 'archive.js'));
  const { getPath7za } = fromLib(path.join(libDir, 'out', 'toolsets', '7zip.js'));
  return { archive, compressArgs: compute7zCompressArgs, sevenZip: getPath7za };
}

/** Runs the packager's 7-Zip with `args` in `cwd` (a computed absolute path, never a bare name); rejects with its own words when it fails. A test's archiver gives its own `exec` in place of running a program. */
export async function runSevenZip(archiver, args, cwd) {
  const program = await archiver.sevenZip();
  try {
    const { stdout } = await (archiver.exec ?? run)(program, args, { cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    const said = [error.stdout, error.stderr].filter((text) => typeof text === 'string' && text.trim() !== '').join(' ').trim();
    const detail = said === '' ? '' : `: ${said.slice(0, 400)}`;
    throw new Error(`7-Zip (${args[0]}) failed in ${cwd}${detail}`, { cause: error });
  }
}

/** The options of the archive of a tool: as the packager makes its own archive of the app (a plain 7z the installer's plugin can read), for the folder's contents with no folder name before them. */
export const toolArchiveOptions = Object.freeze({ withoutDir: true, compression: 'normal', installTimeDecodable: true });

/**
 * The last file (not a folder) of an archive's listing: `text` is the output of 7-Zip's `l -slt -ba`, blocks of `Name = value` lines separated by an empty line, in the archive's order. Its path
 * is written as 7-Zip lists it (with backslashes). A file of zero bytes is passed over for the last one that has content (the unpacking plugin may not create an empty file), unless every file is empty.
 * Throws when the archive holds no file.
 */
export function lastFileOf(text) {
  let last;
  let lastWithContent;
  for (const block of String(text).split(/\r?\n\r?\n/)) {
    const fields = new Map();
    for (const line of block.split(/\r?\n/)) {
      const at = line.indexOf(' = ');
      if (at > 0) fields.set(line.slice(0, at), line.slice(at + 3));
    }
    const name = fields.get('Path');
    if (name === undefined || (fields.get('Attributes') ?? '').includes('D')) continue;
    last = name;
    if (fields.get('Size') !== '0') lastWithContent = name;
  }
  if (last === undefined) throw new Error('the archive holds no file');
  return lastWithContent ?? last;
}

/** Stops the build, with the sentence that names the text and the folder, when the folder of tool `id` lacks a licence text its manifest entry names (a tool the manifest does not list is no tool to archive). */
function refuseWithoutTexts({ folder, id, tool, key }) {
  if (tool === undefined) throw new Error(`the manifest has no tool ${id} for ${key}: nothing is known of its licence text, so it is not archived`);
  if (!existsSync(path.join(folder, MARKER))) throw new Error(`the server folder has no complete ${id} (${path.join(folder, MARKER)} is missing): the installer would carry no program for it; run corepack pnpm tools:fetch, then build again`);
  const [first] = missingTexts(folder, tool);
  if (first !== undefined) throw new Error(`${id}: its licence text ${first.path} is not in ${folder}; run corepack pnpm tools:fetch`);
}

/**
 * Makes one archive for each of `ids` from `<serverDir>/tools/<key>/<id>` in `outDir` (emptied first), the folder's contents with no folder name before them (the installer unpacks them into the tool's
 * folder). Returns `{ <id>: { file, last } }`: the archive's absolute path and the last file it holds (`lastFileOf`). A tool whose folder or marker is missing stops the build: the installer would
 * carry nothing for it. So does a tool whose folder lacks a licence text the manifest names (`tools`, the manifest's tools of `key`): a program the installer carries has its text, and no archive
 * is made before every tool is looked at. `archiver` is the packager's (`packagerArchiver()`), `say` gets one line for each archive.
 */
export async function makeToolArchives({ serverDir, key, ids, tools, outDir, archiver = packagerArchiver(), say = () => undefined }) {
  for (const id of ids) refuseWithoutTexts({ folder: path.join(serverDir, toolPath(key, id)), id, tool: tools?.[id], key });
  await removeWaiting(outDir);
  mkdirSync(outDir, { recursive: true });
  const made = {};
  for (const id of ids) {
    const folder = path.join(serverDir, toolPath(key, id));
    const file = path.join(outDir, archiveNameOf(id));
    // in order: each archive is a whole 7-Zip run over a folder of up to a few hundred megabytes, and one at a time keeps the build's memory and its disk reads in check
    await archiver.archive('7z', file, folder, { ...toolArchiveOptions }); // NOSONAR S9382: in order (one 7-Zip run at a time)
    const last = lastFileOf(await runSevenZip(archiver, ['l', '-slt', '-ba', '-sccUTF-8', file], folder)); // NOSONAR S9382: in order
    say(`build-desktop: ${id}: ${path.basename(file)} (${(statSync(file).size / 1_048_576).toFixed(1)} MB), its last file is ${last}`);
    made[id] = { file, last };
  }
  return made;
}

/**
 * Puts the tools back where the packager left them out of: each tool's folder is copied from the server folder into the unpacked app (`<unpackedDir>/resources/aim/tools/<key>/<id>`, which the
 * layout check and the app smoke read) and, given a zip, added to it under the same paths (relative to the unpacked app, as the packager's own zip holds every other file). A tool is added to the
 * zip only after it is in the unpacked app, so the zip is a copy of the whole folder.
 */
export async function restoreTools({ serverDir, unpackedDir, zipFile, key, ids, archiver = packagerArchiver(), copy = cpSync }) {
  const members = [];
  for (const id of ids) {
    const inside = path.join('resources', 'aim', toolPath(key, id));
    copy(path.join(serverDir, toolPath(key, id)), path.join(unpackedDir, inside), { recursive: true });
    members.push(inside);
  }
  if (zipFile === undefined) return members;
  await runSevenZip(archiver, [...archiver.compressArgs('zip', { compression: 'normal' }), zipFile, ...members], unpackedDir);
  return members;
}
