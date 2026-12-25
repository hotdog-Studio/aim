// scripts/ci-desktop.mjs — the desktop apps' side of a release: the lane on the `windows-desktop` build agent makes the installer, the zip and the installer's update file, the two AppImage lanes make one AppImage
// and its update file each, and the controller archives the seven files on the build page with a SHA256SUMS file. Everything of that which is not Groovy plumbing is here, so the Jenkinsfile only calls it.
//
//   node scripts/ci-desktop.mjs stamp     put VERSION into the root package.json and every package.json of packages/* and apps/* (the Version stage's number)
//   node scripts/ci-desktop.mjs unstamp   (agent, after the app's stages, needs no VERSION) put every manifest the stamp wrote back to what the checkout held, byte for byte, and fail naming a manifest that still differs
//   node scripts/ci-desktop.mjs collect   (agent, after build:desktop) copy the installer, the zip and latest.yml out of dist/desktop into aim-desktop/, check latest.yml against the installer and write the record aim-desktop-record.json
//   node scripts/ci-desktop.mjs verify    (controller, before the tag) the unstashed aim-desktop/ holds exactly those three files for VERSION, none empty, agrees with the record, and latest.yml still describes the installer
//   ARCH=x64|arm64 node scripts/ci-desktop.mjs record-appimage   (an AppImage lane, right before its stash) aim-appimage/ holds this arch's AppImage and its update file for VERSION, neither empty: write aim-appimage/aim-appimage-<arch>-record.json for them
//   node scripts/ci-desktop.mjs collect-appimages   (controller, before the tag, once both AppImage stashes are unstashed into aim-appimage/) check each lane's two files against its record and each update file against its AppImage, and copy the four files, and nothing else, into aim-desktop/
//   node scripts/ci-desktop.mjs sums      (controller, after the tag) write aim-desktop/SHA256SUMS: `<sha256>  <name>` for every artifact (the seven files), sorted, LF
//   node scripts/ci-desktop.mjs baseline  (agent, right after the checkout) record the crash dialogs and the system dialogs already open, so the clean-up does not charge one to this lane
//   node scripts/ci-desktop.mjs clean     (agent, last, whatever happened) end every process still running from this workspace and report it by name and pid; fail on a system dialog
//                                         ("Windows Security", the firewall's question) that was not there at the baseline: it is named and left as it is, never clicked or ended
//   node scripts/ci-desktop.mjs handover-size             (agent, before the hand-over's stash) print what the stash holds, from the record: MB of 1,048,576 bytes and bytes; information only, always exits 0
//   node scripts/ci-desktop.mjs handover-rate <ms>        (agent, after the stash) print its time and rate from the stash's milliseconds; information only, always exits 0
//
// Inputs: VERSION (what scripts/ci-version.sh printed, as the Jenkinsfile's Version stage decided it) for every command but clean, and ARCH for record-appimage. Exit codes: 0 done; 1 a check
// failed, or `clean` found something left running or a new system dialog; 2 a bad command line, or `baseline` or `clean` on a machine that is not Windows; 3 `baseline` or `clean` could not
// read the process list or the window list.
//
// The names are the ones `corepack pnpm build:desktop` makes (`AIM-<version>-win-x64-setup.exe`, `AIM-<version>-win-x64.zip` and `latest.yml` in dist/desktop) and the two AppImages' and their update files' (scripts/appimage-names.mjs). The Windows lane's folder is
// a copy of exactly those three, because the packager leaves other output beside them (the unpacked app, block maps, its debug file) that is not a release artifact. The release folder has all seven (four files people download and three update files, which
// the desktop apps read to update themselves): a lane sees only its own files, so the folder is put together on the controller, from the Windows stash (its three files and its record) and the two AppImage stashes (each AppImage, its update file and its own record,
// which `collect-appimages` checks and then leaves behind). An update file is checked against the program it names (its version, path, SHA-512 and size, and for an AppImage its block map's size too, which must be the number the AppImage ends with; the installer's update file has no size, because the installer is built without a blockmap, and any size it does have is checked) where it is made and again where it is gathered: the check reads it with the yaml package, which
// is loaded only by the commands that check content (the lanes with an install: `collect`, `verify` and `collect-appimages`), so this file's own imports stay Node's: `baseline` and `clean` run before an install or after a failed one, and `record-appimage` on an agent with none.
// Every check names exactly the files of its own set.
// `clean` is the build agent's hygiene (the agent's README, rule 3: the Windows desktop is shared with the next build) and the only place a leftover AIM may be ended by
// force: it runs only on that agent, at the end of the lane. A SYSTEM DIALOG is the other thing the next build must not inherit: a program with no firewall rule that listens beyond
// loopback makes Windows ask its firewall question ("Windows Security", PickerHost.exe, window class Shell_SystemDialog), which stays on the shared desktop until someone answers it and
// breaks every other project's GUI tests there (2026-11-25). `clean` does not answer it, close it or end its process: the answer is the owner's (it adds or withholds a firewall rule).
// Everything that touches the system (the process list, the window list, the process killer, the log) is injected, so
// scripts/ci-desktop.test.mjs drives it with fakes; `main` wires the real ones.
import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import console from 'node:console';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { APPIMAGE_ARCHES, appImageFileName, updateFileName, WINDOWS_UPDATE_FILE } from './appimage-names.mjs';
import { endInOrder, endWindowsProcess, fileExists, finishedFoldersOf, holderWords, leftoversOf, listWindowsProcesses, listWithFolders, outcomeLine, POWERSHELL, startedOf, unreadWords } from './ci-holders.mjs';
import { stampVersion } from './ci-images.mjs';
import { plain } from './plain-text.mjs';
import { hashFile } from './tools-download.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const exec = promisify(execFile);

// What holds the workspace (the process list, the decision, the end of a process) is in scripts/ci-holders.mjs, a file of its own that uses nothing but Node's modules, because the lane's step before its checkout runs it from a stash; re-exported here.
export { endWindowsProcess, leftoversOf, listWindowsProcesses };

/** Where `build:desktop` leaves its output, and the folder and files this lane makes from it (the Jenkinsfile's stash and archive name the same ones). */
export const BUILD_FOLDER = path.join('dist', 'desktop');
export const DESKTOP_FOLDER = 'aim-desktop';
export const RECORD_FILE = 'aim-desktop-record.json';
export const SUMS_FILE = 'SHA256SUMS';
/** Where the two AppImage lanes leave their AppImage (the build's `--out` folder), and each lane's record beside it: one folder for both, so the record is named by its architecture. */
export const APPIMAGE_FOLDER = 'aim-appimage';
export function appImageRecordFile(arch) {
  appImageFileName('0.0.0', arch); // refuses an architecture that is not one of the two
  return `aim-appimage-${arch}-record.json`;
}
/** What `stamp` records beside the manifests (at the checkout's root) so `unstamp` can put them back exactly: each manifest's relative path and its bytes, in base64. `unstamp` removes it. */
export const STAMP_RECORD_FILE = 'aim-stamp-record.json';

const VERSION_FORM = /^\d+\.\d+\.\d+$/;
const SHA256_FORM = /^[0-9a-f]{64}$/;
const SUMS_LINE = /^([0-9a-f]{64}) {2}(.+)$/;

/** Orders names by their UTF-16 code units, never by the machine's locale: the sums file must read the same wherever it is made. */
function byName(a, b) {
  if (a.name === b.name) return 0;
  return a.name < b.name ? -1 : 1;
}

/**
 * The artifacts of a version, or a thrown message when the version is not MAJOR.MINOR.PATCH: the Windows installer and zip, the x64 and arm64 AppImages, and the three update files (`latest.yml` and the two the AppImage build names), in sets:
 * `windows` (what the Windows lane delivers: installer, zip, `latest.yml`), `linuxX64` and `linuxArm64` (what an AppImage lane delivers: its AppImage and its update file), `apps` (what people download), `appImages`, `updates`,
 * and `all` (the seven files of a release: the apps, then the update files); `programOf` says which program each update file updates to.
 */
export function artifactNames(version) {
  if (typeof version !== 'string' || !VERSION_FORM.test(version)) throw new Error(`'${version}' is not MAJOR.MINOR.PATCH`);
  const installer = `AIM-${version}-win-x64-setup.exe`;
  const zip = `AIM-${version}-win-x64.zip`;
  const appImageX64 = appImageFileName(version, 'x64');
  const appImageArm64 = appImageFileName(version, 'arm64');
  const updateWindows = WINDOWS_UPDATE_FILE;
  const updateX64 = updateFileName('x64');
  const updateArm64 = updateFileName('arm64');
  const apps = [installer, zip, appImageX64, appImageArm64];
  const updates = [updateWindows, updateX64, updateArm64];
  return {
    installer,
    zip,
    appImageX64,
    appImageArm64,
    updateWindows,
    updateX64,
    updateArm64,
    windows: [installer, zip, updateWindows],
    linuxX64: [appImageX64, updateX64],
    linuxArm64: [appImageArm64, updateArm64],
    apps,
    appImages: [appImageX64, appImageArm64],
    updates,
    all: [...apps, ...updates],
    programOf: { [updateWindows]: installer, [updateX64]: appImageX64, [updateArm64]: appImageArm64 },
  };
}

/** Does the file hold at least one byte? A size that is missing, not a number or negative is no size. */
const hasBytes = (file) => Number.isFinite(file.bytes) && file.bytes > 0;

/** How many files a set has, in a word for the message that names a file that is not one of them. */
const COUNT_WORDS = { 2: 'two', 3: 'three', 4: 'four', 7: 'seven' };

/**
 * What is wrong with a folder's `files` (`{ name, bytes }` each) for this version: a file missing, one that is empty, one that is not an artifact. `names` is the set the folder must hold,
 * exactly (the seven files of a release unless the caller says another: the Windows lane's three). Empty list: it is right.
 */
export function folderProblems({ version, files, names = artifactNames(version).all }) {
  const problems = [];
  for (const name of names) {
    const file = files.find((f) => f.name === name);
    if (file === undefined) {
      problems.push(`${name} is missing`);
    } else if (!hasBytes(file)) {
      problems.push(`${name} is empty`);
    }
  }
  for (const file of files) {
    if (!names.includes(file.name)) problems.push(`${file.name} is not one of the ${COUNT_WORDS[names.length] ?? names.length} files of this release`);
  }
  return problems;
}

/** The sums file's text for `entries` (`{ name, sha256 }`): `<sha256>  <name>` per line, sorted by name, LF, one LF at the end (what `sha256sum -c` reads). */
export function sumsText(entries) {
  for (const { name, sha256 } of entries) {
    if (!SHA256_FORM.test(sha256)) throw new Error(`the hash of ${name} is not a SHA-256 (64 lower-case hex characters)`);
  }
  return entries
    .toSorted(byName)
    .map(({ name, sha256 }) => `${sha256}  ${name}\n`)
    .join('');
}

/** What is wrong with a sums file's text: it must name each of `names` once, with a well-formed hash, sorted, LF only, and name nothing else. */
export function sumsProblems(text, names) {
  const problems = [];
  if (text.includes('\r')) problems.push('the sums file has a carriage return: it must be LF only');
  if (!text.endsWith('\n')) problems.push('the sums file does not end in a line feed');
  const listed = [];
  for (const line of text.split('\n').filter((l) => l !== '')) {
    const match = SUMS_LINE.exec(line.replace(/\r$/, ''));
    if (match === null) problems.push(`the sums file has a line that is not '<sha256>  <name>': ${line.slice(0, 120)}`);
    else listed.push(match[2]);
  }
  const sorted = listed.map((name) => ({ name })).toSorted(byName).map((entry) => entry.name);
  if (listed.join('\n') !== sorted.join('\n')) problems.push('the sums file is not sorted by name');
  for (const name of names) {
    const count = listed.filter((l) => l === name).length;
    if (count === 0) problems.push(`the sums file does not name ${name}`);
    else if (count > 1) problems.push(`the sums file names ${name} ${count} times`);
  }
  for (const name of listed) {
    if (!names.includes(name)) problems.push(`the sums file names ${name}, which is not an artifact of this release`);
  }
  return problems;
}

/** The record the lane writes for the controller: the version and, per file, its name, size and SHA-256, in name order, as JSON. */
export function recordText({ version, files }) {
  const sorted = files.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 })).toSorted(byName);
  return `${JSON.stringify({ version, files: sorted }, null, 2)}\n`;
}

const isByteCount = (n) => Number.isInteger(n) && n >= 0;

/** The record from its text, checked for shape; a thrown message says what is wrong with it. */
export function parseRecord(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`the record is not valid JSON (${error.message})`);
  }
  if (typeof data?.version !== 'string') throw new Error('the record has no version');
  if (!Array.isArray(data.files)) throw new Error('the record has no files list');
  const files = data.files.map((file, index) => {
    if (typeof file?.name !== 'string') throw new Error(`file ${index} of the record has no name`);
    if (!isByteCount(file.bytes)) throw new Error(`${file.name} in the record has no whole number of bytes`);
    if (!SHA256_FORM.test(file.sha256)) throw new Error(`${file.name} in the record has no sha256`);
    return { name: file.name, bytes: file.bytes, sha256: file.sha256 };
  });
  return { version: data.version, files };
}

/** What is wrong with the files found (`{ name, bytes, sha256 }`) against the record: the folder's own problems for the set `names` (the seven files unless the caller says another), the version, and every size and hash. */
export function deliveryProblems({ version, found, record, names = artifactNames(version).all }) {
  const problems = folderProblems({ version, files: found, names });
  if (record.version !== version) problems.push(`the record is for ${record.version}, not ${version}`);
  for (const name of names) {
    const file = found.find((f) => f.name === name);
    const recorded = record.files.find((f) => f.name === name);
    if (recorded === undefined) {
      problems.push(`${name} is not in the record`);
    } else if (file !== undefined) {
      if (recorded.bytes !== file.bytes) problems.push(`${name}: the record says ${recorded.bytes} bytes, the file has ${file.bytes}`);
      if (recorded.sha256 !== file.sha256) problems.push(`${name}: the record says sha256 ${recorded.sha256}, the file has ${file.sha256}`);
    }
  }
  return problems;
}

/** The pids of the crash dialogs (WerFault.exe) in a process list: what the lane records when it begins, so one that was already open is not charged to it. */
export const crashDialogsOf = (processes) => processes.filter((p) => p.name?.toLowerCase() === 'werfault.exe').map((p) => p.pid);

/** The entries of a folder as `{ name, bytes }` (`bytes` 0 for a folder: it is not an artifact); `ignore` names entries that are not looked at. */
async function listFolder(dir, ignore = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  const listed = entries.filter((entry) => !ignore.includes(entry.name));
  return Promise.all(listed.map(async (entry) => ({ name: entry.name, bytes: entry.isFile() ? (await stat(path.join(dir, entry.name))).size : 0 })));
}

/** The SHA-256 (hex) and the SHA-512 (base64, the form an update file carries) of a file, from one read of it as a stream. */
async function hashBoth(file) {
  const sha256 = createHash('sha256');
  const sha512 = createHash('sha512');
  const feed = new Writable({
    write(chunk, _encoding, done) {
      sha256.update(chunk);
      sha512.update(chunk);
      done();
    },
  });
  await pipeline(createReadStream(file), feed);
  return { sha256: sha256.digest('hex'), sha512: sha512.digest('base64') };
}

/** The folder's files with their SHA-256 added, and the SHA-512 of those named in `programs` (the files an update file describes), each file read once. */
const withHashes = (dir, files, programs = []) =>
  Promise.all(
    files.map(async (file) => {
      const where = path.join(dir, file.name);
      if (file.bytes > 0 && programs.includes(file.name)) return { ...file, ...(await hashBoth(where)) };
      return { ...file, sha256: file.bytes > 0 ? await hashFile(where) : '' };
    }),
  );

const describeFile = ({ name, bytes, sha256 }) => `${name}  ${bytes} bytes  sha256 ${sha256}`;

const firstLineOf = (error) => String(error?.message ?? error).split(/\r?\n/)[0];

const isMapping = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** A value as a message says it: its text, `missing` when the update file has none, and JSON for an object or a list (never `[object Object]`). */
function said(value) {
  if (value === undefined) return 'missing';
  if (typeof value === 'object' && value !== null) return JSON.stringify(value);
  return String(value);
}

/** The messages of the checks that failed: each check is `[failed, message]`. */
const failed = (checks) => checks.filter(([bad]) => bad).map(([, message]) => message);

/** The number an AppImage ends with (its last four bytes, big-endian): the size of the embedded block map, which electron-updater reads to fetch only the changed parts. Null when the file is shorter than that. */
async function blockMapSizeOf(file) {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    if (size < 4) return null;
    const { buffer } = await handle.read(Buffer.alloc(4), 0, 4, size - 4);
    return buffer.readUInt32BE(0);
  } finally {
    await handle.close();
  }
}

/**
 * What is wrong with the one entry of an update file's `files` list against its program: its url and SHA-512, which it must have. Its size and its block map's size depend on the kind of program. An AppImage (`program.blockMapSize` is
 * set: the number its own last four bytes say, null when they say nothing that fits) must have both: the size is its bytes and the block map's size is that number, or the updater would download the whole file where it
 * could fetch the changed parts. The installer (no `blockMapSize` on its program) is built without a blockmap, so the packager writes it no size: a size that is there, of any kind, must be its bytes, and none is required.
 */
function entryProblems(entry, program) {
  const embedded = program.blockMapSize;
  const isAppImage = embedded !== undefined;
  const fits = Number.isInteger(embedded) && embedded > 0 && embedded < program.bytes;
  return failed([
    [entry?.url !== program.name, `files[0] url is ${said(entry?.url)}, not ${program.name}`],
    [entry?.sha512 !== program.sha512, `files[0] sha512 is ${said(entry?.sha512)}, ${program.name} has ${program.sha512}`],
    [(isAppImage || entry?.size !== undefined) && entry?.size !== program.bytes, `files[0] size is ${said(entry?.size)}, ${program.name} has ${program.bytes} bytes`],
    [isAppImage && !fits, `the end of ${program.name} does not hold a block map size that fits in the file (it says ${said(embedded ?? undefined)}, the file has ${program.bytes} bytes)`],
    [isAppImage && fits && entry?.blockMapSize !== embedded, `files[0] blockMapSize is ${said(entry?.blockMapSize)}, the end of ${program.name} says ${embedded}`],
  ]);
}

/** What is wrong with an update file's `files` list: it is one entry, for the program. */
function filesProblems(files, program) {
  if (!Array.isArray(files)) return ['files is not a list'];
  if (files.length !== 1) return [`files has ${files.length} entries, not the one ${program.name}`];
  return entryProblems(files[0], program);
}

/**
 * What is wrong with an update file's text (`updateName`, for `version`) against the program it updates to (`program`: `{ name, bytes, sha512 }`, the SHA-512 in base64, and for an AppImage `blockMapSize` too: what its last four bytes say): its `version` is the release's, its `path` is the program's
 * name, its `sha512` is the program's, and its `files` list has the one entry for the program, with the same url and sha512 and the same size and, for an AppImage, its block map's size (the installer's file has neither, and any size it does have must be right). Other keys are allowed. Every line names the update file; empty list: it is right.
 * The text is read with the yaml package, loaded here and nowhere else (see the header).
 */
export async function updateFileProblems({ version, updateName, text, program }) {
  const { parse } = await import('yaml');
  let data;
  try {
    data = parse(text);
  } catch (error) {
    return [`${updateName} is not valid YAML (${firstLineOf(error)})`];
  }
  if (!isMapping(data)) return [`${updateName} is not an update file: it is not a YAML mapping`];
  const problems = [
    ...failed([
      [String(data.version) !== version, `version is ${said(data.version)}, not ${version}`],
      [data.path !== program.name, `path is ${said(data.path)}, not ${program.name}`],
      [data.sha512 !== program.sha512, `sha512 is ${said(data.sha512)}, ${program.name} has ${program.sha512}`],
    ]),
    ...filesProblems(data.files, program),
  ];
  return problems.map((line) => `${updateName}: ${line}`);
}

/**
 * What is wrong with the update files `updates` (names) in `dir` against their programs, for `files` (`{ name, bytes, sha256 }`, the programs with their `sha512` too). A pair whose update file or program is missing or empty is left to
 * the folder's own check, which says so.
 */
async function updateProblemsIn({ dir, version, files, updates }) {
  const { programOf } = artifactNames(version);
  const lists = await Promise.all(
    updates.map(async (updateName) => {
      const update = files.find((file) => file.name === updateName);
      const program = files.find((file) => file.name === programOf[updateName]);
      if (update === undefined || program === undefined || !hasBytes(update) || !hasBytes(program)) return [];
      const text = await readFile(path.join(dir, updateName), 'utf8');
      return updateFileProblems({ version, updateName, text, program });
    }),
  );
  return lists.flat();
}

/** `collect`: the Windows lane's folder gets exactly the installer, the zip and latest.yml (checked against the installer), and the record is written next to it. */
async function collect({ root, version, log }) {
  const { windows: names, installer, updateWindows } = artifactNames(version);
  const source = path.join(root, BUILD_FOLDER);
  const target = path.join(root, DESKTOP_FOLDER);
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  const copies = await Promise.allSettled(names.map((name) => copyFile(path.join(source, name), path.join(target, name))));
  const notMade = names.filter((_, index) => copies[index].status === 'rejected').map((name) => `${name} was not made by build:desktop`);
  if (notMade.length > 0) {
    const held = await readdir(source).catch(() => []);
    const holds = held.length > 0 ? held.join(', ') : 'nothing';
    throw new Error(`${notMade.join('; ')} (${BUILD_FOLDER} holds: ${holds})`);
  }
  const files = await withHashes(target, await listFolder(target), [installer]);
  const problems = [...folderProblems({ version, files, names }), ...(await updateProblemsIn({ dir: target, version, files, updates: [updateWindows] }))];
  if (problems.length > 0) throw new Error(problems.join('; '));
  await writeFile(path.join(root, RECORD_FILE), recordText({ version, files }));
  for (const file of files) log(`collected ${describeFile(file)}`);
}

/** `verify`: what the controller unstashed from the Windows lane is what that lane recorded, for this version: its three files, before the AppImage lanes' are added, and latest.yml still describes the installer. */
async function verify({ root, version, log }) {
  const target = path.join(root, DESKTOP_FOLDER);
  let text;
  try {
    text = await readFile(path.join(root, RECORD_FILE), 'utf8');
  } catch {
    throw new Error(`the lane's record ${RECORD_FILE} is not here: the lane did not deliver`);
  }
  const record = parseRecord(text);
  const { windows: names, installer, updateWindows } = artifactNames(version);
  const found = await withHashes(target, await listFolder(target), [installer]);
  const problems = [...deliveryProblems({ version, found, record, names }), ...(await updateProblemsIn({ dir: target, version, files: found, updates: [updateWindows] }))];
  if (problems.length > 0) throw new Error(problems.join('; '));
  for (const file of found) log(`delivered ${describeFile(file)}`);
}

/** The two files an AppImage lane of `arch` delivers (its AppImage, then its update file) for this version. */
const laneNames = (version, arch) => artifactNames(version)[arch === 'x64' ? 'linuxX64' : 'linuxArm64'];

/**
 * The lane's two files for this version in aim-appimage/, as `{ name, bytes, sha256 }` (the AppImage with its `sha512` too when `withSha512`), and the names the folder holds; a file that is not there is not in the list (the folder's other files
 * are not judged here).
 */
async function laneFiles({ root, version, arch, withSha512 = false }) {
  const dir = path.join(root, APPIMAGE_FOLDER);
  const names = laneNames(version, arch);
  const held = await listFolder(dir).catch(() => []);
  const present = names.flatMap((name) => held.filter((file) => file.name === name)); // in the lane's own order, not the file system's
  const hashed = await withHashes(dir, present, withSha512 ? [names[0]] : []);
  // the AppImage that an update file is checked against also says its block map's size, in its last four bytes
  const files = await Promise.all(hashed.map(async (file) => (withSha512 && file.name === names[0] && hasBytes(file) ? { ...file, blockMapSize: await blockMapSizeOf(path.join(dir, file.name)) } : file)));
  return { names, files, held: held.map((file) => file.name) };
}

/**
 * `record-appimage` (an AppImage lane, ARCH, right before its stash): aim-appimage/ holds this arch's AppImage and its update file for the version, neither empty, and the record of exactly those two files is written
 * beside them as aim-appimage-<arch>-record.json (in the record's own format), so the stash carries it. The two lanes' records have different names: they meet in one folder on the controller. The update file's content
 * is not read here (the agent has no install to read it with): the controller checks it.
 */
async function recordAppImage({ root, version, arch, log }) {
  const { names, files, held } = await laneFiles({ root, version, arch });
  const problems = names.flatMap((name) => {
    const file = files.find((f) => f.name === name);
    if (file === undefined) return [`${name} is missing (${APPIMAGE_FOLDER} holds: ${held.length > 0 ? held.join(', ') : 'nothing'})`];
    return hasBytes(file) ? [] : [`${name} is empty`];
  });
  if (problems.length > 0) throw new Error(problems.join('; '));
  await writeFile(path.join(root, APPIMAGE_FOLDER, appImageRecordFile(arch)), recordText({ version, files }));
  for (const file of files) log(`recorded ${describeFile(file)}`);
}

/**
 * What is wrong with one AppImage lane's record and files: the record is there and well formed, names that AppImage and its update file and nothing else, the files are the ones it describes, and the update file describes the AppImage.
 * Messages name the lane, or the update file.
 */
async function appImageProblems({ root, version, arch }) {
  const recordName = appImageRecordFile(arch);
  const lane = `the ${arch} AppImage lane's record`;
  let record;
  try {
    record = parseRecord(await readFile(path.join(root, APPIMAGE_FOLDER, recordName), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return { problems: [`${lane} ${APPIMAGE_FOLDER}/${recordName} is not here: the lane did not deliver`], files: [] };
    return { problems: [`${lane} ${APPIMAGE_FOLDER}/${recordName} cannot be read (${error.message})`], files: [] };
  }
  const { names, files } = await laneFiles({ root, version, arch, withSha512: true });
  const problems = deliveryProblems({ version, found: files, record, names });
  if (record.files.length > names.length) problems.push(`${lane} names ${record.files.length} files, not the AppImage and its update file`);
  const checked = await updateProblemsIn({ dir: path.join(root, APPIMAGE_FOLDER), version, files, updates: [names[1]] });
  return { problems: [...problems, ...checked], files };
}

/**
 * `collect-appimages` (controller, before the tag, both AppImage stashes unstashed into aim-appimage/): each lane's two files are checked against its own record (the record is there, the version, the sizes and
 * the SHA-256 agree) and the update file against its AppImage (its version, path, SHA-512, size and, for an AppImage, its block map's size), and only then are the four files, and nothing else of the folder (the records stay), copied into aim-desktop/ beside the Windows
 * lane's files and read back. One lane's failure fails the command with every lane's problems named, and copies nothing.
 */
async function collectAppImages({ root, version, log }) {
  const results = await Promise.all(APPIMAGE_ARCHES.map(async (arch) => ({ arch, ...(await appImageProblems({ root, version, arch })) })));
  const problems = results.flatMap((result) => result.problems);
  if (problems.length > 0) throw new Error(problems.join('; '));
  const target = path.join(root, DESKTOP_FOLDER);
  await mkdir(target, { recursive: true });
  const copied = await Promise.all(
    results.flatMap(({ files }) => files).map(async (file) => {
      await copyFile(path.join(root, APPIMAGE_FOLDER, file.name), path.join(target, file.name));
      const [copy] = await withHashes(target, [{ name: file.name, bytes: file.bytes }]);
      return copy.sha256 === file.sha256 ? [] : [`${file.name}: the copy in ${DESKTOP_FOLDER} has sha256 ${copy.sha256}, the lane's file ${file.sha256}`];
    }),
  );
  if (copied.flat().length > 0) throw new Error(copied.flat().join('; '));
  for (const file of results.flatMap(({ files }) => files)) log(`collected ${describeFile(file)}`);
}

/** `sums`: SHA256SUMS in the release folder, from the bytes that are there now (the seven files), then read back and checked. */
async function sums({ root, version, log }) {
  const target = path.join(root, DESKTOP_FOLDER);
  const files = await withHashes(target, await listFolder(target, [SUMS_FILE]));
  const problems = folderProblems({ version, files });
  if (problems.length > 0) throw new Error(problems.join('; '));
  const file = path.join(target, SUMS_FILE);
  await writeFile(file, sumsText(files));
  const written = await readFile(file, 'utf8');
  const wrong = sumsProblems(written, artifactNames(version).all);
  if (wrong.length > 0) throw new Error(wrong.join('; '));
  log(`wrote ${SUMS_FILE}:\n${written.trimEnd()}`);
}

/** Whether a path exists (any kind). */
const exists = (file) => stat(file).then(() => true, () => false);

/** The package.json of the root and of each folder of packages/* and apps/* that has one. */
async function manifestFiles(root) {
  const groups = await Promise.all(
    ['packages', 'apps'].map(async (group) => {
      const entries = await readdir(path.join(root, group), { withFileTypes: true }).catch(() => []);
      return entries.filter((e) => e.isDirectory()).toSorted(byName).map((entry) => path.join(root, group, entry.name, 'package.json'));
    }),
  );
  const candidates = [path.join(root, 'package.json'), ...groups.flat()];
  const present = await Promise.all(candidates.map((file) => exists(file)));
  return candidates.filter((_, index) => present[index]);
}

const slashed = (root, file) => path.relative(root, file).replaceAll('\\', '/');

/** Whether two manifests differ in nothing but their version line (what `stamp` changes). */
function sameButVersion(a, b) {
  try {
    return stampVersion(a, '0.0.0') === stampVersion(b, '0.0.0');
  } catch {
    return a === b; // no version line to set aside: they must be equal
  }
}

/** The recorded manifests that can be read now and differ from what the record holds by more than the version line: someone edited them since the stamp. */
async function changedSince(manifests) {
  const found = await Promise.all(
    manifests.map(async ({ relative, target, original }) => {
      const now = await readFile(target, 'utf8').catch(() => undefined);
      return now !== undefined && !sameButVersion(now, original.toString('utf8')) ? relative : undefined;
    }),
  );
  return found.filter((relative) => relative !== undefined);
}

/**
 * Records what the manifests hold now, once: a second stamp must not take the stamped text for the checkout's own. A record that is already there must belong to the manifests as they are now
 * (the same set, each differing from its record by the version line at most); one left by an earlier run, with manifests edited or added since, is refused with the files named, so `unstamp` can never put
 * old bytes over newer ones without a word.
 */
async function recordOriginals(root, files) {
  const recordPath = path.join(root, STAMP_RECORD_FILE);
  const raw = await readFile(recordPath, 'utf8').catch(() => undefined);
  if (raw !== undefined) {
    const manifests = parseStampRecord(raw, root);
    const wanted = new Set(files);
    const problems = [
      ...(await changedSince(manifests)).map((relative) => `${relative} was changed after it`),
      ...files.filter((file) => !manifests.some((m) => m.target === file)).map((file) => `${slashed(root, file)} is not in it`),
      ...manifests.filter((m) => !wanted.has(m.target)).map((m) => `${m.relative} is not there any more`),
    ];
    if (problems.length > 0) throw new Error(`${STAMP_RECORD_FILE} is left from an earlier stamp and does not belong to these manifests: ${problems.join('; ')} (run unstamp, or remove the file)`);
    return;
  }
  const entries = await Promise.all(files.map(async (file) => [slashed(root, file), (await readFile(file)).toString('base64')]));
  await writeFile(recordPath, `${JSON.stringify({ files: Object.fromEntries(entries) }, null, 2)}\n`);
}

/** The record `stamp` left, as `{ relative, target, original }` entries; a thrown message when it cannot be read, holds no entry, or names a file that is not a manifest (a `package.json`) inside the checkout. */
function parseStampRecord(raw, root) {
  let files;
  try {
    files = JSON.parse(raw).files;
  } catch (error) {
    throw new Error(`${STAMP_RECORD_FILE} cannot be read (${error.message})`);
  }
  if (files === null || typeof files !== 'object' || Object.values(files).some((value) => typeof value !== 'string')) throw new Error(`${STAMP_RECORD_FILE} holds no list of manifests`);
  const entries = Object.entries(files);
  if (entries.length === 0) throw new Error(`${STAMP_RECORD_FILE} holds no manifest`);
  return entries.map(([relative, base64]) => {
    const target = path.resolve(root, relative);
    const inside = path.relative(root, target);
    // a name that merely begins with two dots (`..odd`) is inside; `..` as a whole folder name is not
    if (inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) throw new Error(`${relative} (named by ${STAMP_RECORD_FILE}) is outside the checkout`);
    if (path.basename(target) !== 'package.json') throw new Error(`${relative} (named by ${STAMP_RECORD_FILE}) is not a manifest`);
    return { relative, target, original: Buffer.from(base64, 'base64') };
  });
}

/**
 * `unstamp`: every manifest `stamp` wrote goes back to the bytes it held before (from the record `stamp` made: nothing else is read or written, and git is not needed), each is read again and
 * compared, and one that still differs, or cannot be written, fails the command with its name; a manifest that was edited since the stamp (by more than its version line) fails it before anything is written. With no record (the stamp never ran) it passes and changes nothing. The record is removed only
 * when every manifest is back, so a second try finds it. `deps.afterRestore(file)` is called after each write (a test's way to rewrite a manifest in between).
 */
async function unstamp({ root, deps, log }) {
  const recordPath = path.join(root, STAMP_RECORD_FILE);
  const raw = await readFile(recordPath, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (raw === undefined) {
    log('unstamp: nothing to put back (the stamp did not run in this checkout)');
    return 0;
  }
  const manifests = parseStampRecord(raw, root);
  // a manifest edited since the stamp is not put back over (the record's bytes are older): nothing is written, and the record stays
  const changed = await changedSince(manifests);
  const edited = changed.map((relative) => `${relative} was changed after the stamp`);
  if (edited.length > 0) throw new Error(`${edited.join('; ')} (nothing was put back; the record is kept)`);
  const problems = await Promise.all(
    manifests.map(async ({ relative, target, original }) => {
      try {
        await writeFile(target, original);
        await deps.afterRestore?.(target);
        return (await readFile(target)).equals(original) ? undefined : `${relative} still differs from the checkout's`;
      } catch (error) {
        return `${relative} could not be put back (${error.code ?? error.message})`;
      }
    }),
  );
  const failed = problems.filter((problem) => problem !== undefined);
  if (failed.length > 0) throw new Error(failed.join('; '));
  await rm(recordPath);
  log(`unstamp: put ${manifests.length} manifest(s) back to what the checkout held`);
  return 0;
}

/** `stamp`: every manifest of the checkout carries the release's number, so the artifacts do. */
async function stamp({ root, version, log }) {
  const files = await manifestFiles(root);
  if (!files.includes(path.join(root, 'package.json'))) throw new Error('the checkout has no root package.json');
  await recordOriginals(root, files);
  await Promise.all(
    files.map(async (file) => {
      await writeFile(file, stampVersion(await readFile(file, 'utf8'), version));
    }),
  );
  log(`stamped ${version} into ${files.length} manifest(s): ${files.map((file) => path.relative(root, file).replaceAll('\\', '/')).join(', ')}`);
}

// The window list, written as a C# helper for PowerShell's Add-Type (EnumWindows over the top-level windows of this desktop, the visible ones) and handed to PowerShell as an encoded
// command so that no quoting touches it. Read only: it asks Windows for each window's handle, process, class and title, and nothing else.
const WINDOW_LIST_SCRIPT = `[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class AimWindowLister {
  delegate bool EnumProc(IntPtr hwnd, IntPtr lparam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr lparam);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder text, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  public static List<string[]> All() {
    var found = new List<string[]>();
    EnumWindows((hwnd, lparam) => {
      if (!IsWindowVisible(hwnd)) return true;
      var className = new StringBuilder(256);
      GetClassName(hwnd, className, 256);
      var title = new StringBuilder(512);
      GetWindowText(hwnd, title, 512);
      uint pid;
      GetWindowThreadProcessId(hwnd, out pid);
      found.Add(new string[] { hwnd.ToInt64().ToString(), pid.ToString(), className.ToString(), title.ToString() });
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
'@
$all = @([AimWindowLister]::All() | ForEach-Object {
  $name = $null
  try { $name = ([Diagnostics.Process]::GetProcessById([int]$_[1])).ProcessName + '.exe' } catch { $name = $null }
  [pscustomobject]@{ hwnd = [int64]$_[0]; pid = [int]$_[1]; name = $name; className = $_[2]; title = $_[3] }
})
ConvertTo-Json -InputObject $all -Compress
`;

/** The real window list: `{ hwnd, pid, name, className, title }` of every visible top-level window of this desktop (`name` null when the process is gone or will not say). PowerShell by its own full path, no shell. `run` is the seam. */
export async function listWindowsWindows(run = exec) {
  const encoded = Buffer.from(WINDOW_LIST_SCRIPT, 'utf16le').toString('base64');
  const { stdout } = await run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true, timeout: 60_000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' });
  const text = stdout.replace(/^\uFEFF/, '').trim();
  if (text === '') return [];
  const data = JSON.parse(text);
  return (Array.isArray(data) ? data : [data]).map((w) => ({ hwnd: w.hwnd, pid: w.pid, name: w.name ?? null, className: w.className ?? '', title: w.title ?? '' }));
}

/** The window class of the dialogs the shell raises for the system (the firewall's question among them), and the program and title of that question, compared without regard to case. */
const SYSTEM_DIALOG_CLASS = 'shell_systemdialog';
const FIREWALL_QUESTION_PROGRAM = 'pickerhost.exe';
const FIREWALL_QUESTION_TITLE = 'windows security';

/** The windows of a window list that are system dialogs: of class Shell_SystemDialog, or a PickerHost.exe window titled "Windows Security" (the firewall's question, whatever its class). */
export const systemDialogsOf = (windows) =>
  windows.filter((w) => w.className?.toLowerCase() === SYSTEM_DIALOG_CLASS || (w.name?.toLowerCase() === FIREWALL_QUESTION_PROGRAM && w.title?.toLowerCase() === FIREWALL_QUESTION_TITLE));

/**
 * The system dialogs of `windows` split against the baseline (`recorded`: the dialogs the lane found open when it began, or undefined when none was recorded): `fresh` appeared since, `already`
 * were there. A window is the same one when handle and process are. With no baseline nothing can be told from an old dialog, so none is fresh (as with the crash dialogs).
 */
export function newSystemDialogsOf(windows, recorded) {
  const dialogs = systemDialogsOf(windows);
  if (!Array.isArray(recorded)) return { fresh: [], already: [] };
  const fresh = dialogs.filter((d) => !recorded.some((r) => r.hwnd === d.hwnd && r.pid === d.pid));
  return { fresh, already: dialogs.filter((d) => !fresh.includes(d)) };
}

/** A system dialog as the baseline file keeps it and the log names it. */
const dialogRecord = ({ hwnd, pid, name, className, title }) => ({ hwnd, pid, name, className, title });
const dialogName = (d) => `${plain(d.name) || 'a program'} pid ${Number(d.pid)}`;
/** A system dialog named for a line of the log: its program and process, then its title (after `join`). */
const describeDialog = (d, join) => `${dialogName(d)}${join}${plain(d.title)}`;

/** How many windows a count says: `1 window`, `3 windows`. */
const windowsRead = (count) => `${count} ${count === 1 ? 'window' : 'windows'} read`;

/**
 * The window list of this desktop, or a thrown reason. A list with no window at all is NOT a list: a logged-in desktop always has at least the taskbar, so an empty answer means this
 * process sees no desktop (a service session, a lister that failed quietly) and a check made on it could never fire.
 */
async function readWindowList(deps) {
  const windows = await (deps.windows ?? listWindowsWindows)();
  if (windows.length === 0) throw new Error('no top-level window was found: this session may have no desktop, and a dialog could not be seen');
  return windows;
}
const firstLine = (error) => String(error?.message ?? error).split(/\r?\n/)[0];

/** Where `baseline` writes what the lane found open when it began, and `clean` reads it. */
export const BASELINE_FILE = '.aim-ci-baseline.json';

/** `baseline` (agent, right after the checkout): the crash dialogs and the system dialogs already open, so `clean` does not charge one to the lane. Returns an exit code: 0, 2 not Windows, 3 the process list or the window list could not be read. */
async function baseline({ root, deps, log }) {
  if ((deps.platform ?? process.platform) !== 'win32') {
    log('ci-desktop: baseline is the Windows build agent\'s hygiene and runs only there (this machine is not Windows)');
    return 2;
  }
  let processes;
  try {
    processes = await (deps.list ?? listWindowsProcesses)();
  } catch (error) {
    log(`ci-desktop: baseline could not read the process list: ${error.message}`);
    return 3;
  }
  let windows;
  try {
    windows = await readWindowList(deps);
  } catch (error) {
    log(`ci-desktop: baseline could not read the window list (${firstLine(error)}): the clean-up could not tell an old system dialog from a new one`);
    return 3;
  }
  const dialogs = crashDialogsOf(processes);
  const systemDialogs = systemDialogsOf(windows).map((d) => dialogRecord(d));
  await writeFile(path.join(root, BASELINE_FILE), `${JSON.stringify({ crashDialogs: dialogs, systemDialogs })}\n`);
  const which = dialogs.length > 0 ? ` (pid ${dialogs.join(', ')}), not charged to this lane` : '';
  log(`baseline: ${windowsRead(windows.length)}`);
  log(`baseline: ${dialogs.length} crash dialog(s) already open${which}`);
  const whose = systemDialogs.length > 0 ? ` (${systemDialogs.map((d) => describeDialog(d, ': ')).join('; ')}), not charged to this lane` : '';
  log(`baseline: ${systemDialogs.length} system dialog(s) already open${whose}`);
  return 0;
}

/** What the baseline file recorded: `{ crashDialogs, systemDialogs }`, each undefined when the file is missing or unreadable or does not have it (a file written before the check existed). */
async function readBaseline(root) {
  try {
    const { crashDialogs, systemDialogs } = JSON.parse(await readFile(path.join(root, BASELINE_FILE), 'utf8'));
    return { crashDialogs: Array.isArray(crashDialogs) ? crashDialogs : undefined, systemDialogs: Array.isArray(systemDialogs) ? systemDialogs : undefined };
  } catch {
    return {};
  }
}

/** The window list for `clean`: `{ windows }` read, or `{ windows: [], error }` when it could not be (the dialogs of the desktop are then not known). */
async function windowsForClean(deps) {
  try {
    return { windows: await readWindowList(deps) };
  } catch (error) {
    return { windows: [], error };
  }
}

/** What `clean` says of a system dialog that appeared during this build (and is left as it is). */
const dialogSentence = (d) =>
  `SYSTEM DIALOG '${plain(d.title)}' (${dialogName(d)}, class ${plain(d.className)}) is open and was not there when this lane began. Windows shows this, for example, when a program with no firewall rule listens beyond loopback (0.0.0.0, :: or a LAN address), and it can be another prompt of the system (a credential or a certificate); it stays on the shared desktop until someone answers it and breaks the next build's GUI tests. It is not clicked, closed or ended here: the answer is the owner's`;

/** Says what the clean-up found about the system dialogs, and returns how many are this lane's. */
function reportDialogs({ fresh, already }, recorded, windows, log) {
  if (already.length > 0) log(`${already.length} system dialog(s) already there when the lane began, not charged to this lane: ${already.map((d) => describeDialog(d, ' ')).join('; ')}`);
  if (!Array.isArray(recorded) && systemDialogsOf(windows).length > 0) {
    log('there is no record of the system dialogs open when the lane began (the baseline file is missing, or older than this check): none can be charged to this lane');
  }
  for (const d of fresh) log(dialogSentence(d));
  if (fresh.length > 0) log('the lane left a system dialog on the shared desktop: that is a failure of the lane (find the test, script or step that listened beyond loopback: scripts/listen-guard.test.mjs is meant to keep that out)');
  return fresh.length;
}

/** How long `clean` waits between its two looks at the process list: a step that is over may have its wrapper on its way out for a moment. */
export const SETTLE_MS = 2000;

/**
 * The leftovers, judged on two lists `SETTLE_MS` apart: only what is there both times is charged to the lane (the previous step's cmd or monitor, still going out after its result was read, is not), and a
 * process that names only a step folder whose `jenkins-result.txt` is written is that step's wrapper, not a holder. Answers `{ left, after }`: what is charged, and the list it was judged on (the second).
 */
async function leftoversTwice({ list, deps, where, first, log }) {
  const judge = async (processes) => leftoversOf(processes, { ...where, finished: await finishedFoldersOf(processes, where.workspace, deps.exists ?? fileExists) });
  const early = await judge(first);
  if (early.length === 0) return { left: [], after: first };
  await (deps.sleep ?? pause)(SETTLE_MS);
  const second = await list().catch(() => first);
  const later = await judge(second);
  const earlyPids = new Set(early.map((item) => item.pid));
  const left = later.filter((item) => earlyPids.has(item.pid));
  const gone = early.filter((item) => !later.some((one) => one.pid === item.pid));
  const goneNames = gone.map((item) => `${item.name} pid ${item.pid}`).join(', ');
  if (gone.length > 0) log(`clean: ${goneNames} was running ${SETTLE_MS / 1000} s earlier and is gone now: not charged to this lane`);
  return { left, after: second };
}

/**
 * `clean`: reports and ends what is left of this workspace's run, and fails on a system dialog that was not open when the lane began (it names it and leaves it: the answer to the
 * firewall's question is the owner's). Returns the exit code: 0 clean, 1 something was left (ended or not) or a new system dialog is open, 2 not the Windows agent, 3 the process list
 * (or, with nothing else wrong, the window list) could not be read (the desktop is NOT known to be clean: the lane says so and fails, and does not call it a leftover).
 */
async function clean({ root, deps, log }) {
  if ((deps.platform ?? process.platform) !== 'win32') {
    log('ci-desktop: clean is the Windows build agent\'s hygiene and runs only there (this machine is not Windows)');
    return 2;
  }
  const list = deps.list ?? (() => listWithFolders(undefined, log));
  const end = deps.end ?? endWindowsProcess;
  const recorded = await readBaseline(root);
  const where = { workspace: deps.workspace ?? root, ownPid: deps.ownPid ?? process.pid, baseline: deps.baseline ?? recorded.crashDialogs };
  let before;
  try {
    before = await list();
  } catch (error) {
    log(`ci-desktop: clean could not read the process list (${firstLine(error)}): it is not known whether the desktop is clean`);
    return 3;
  }
  const seen = await windowsForClean(deps);
  if (seen.error !== undefined) log(`ci-desktop: clean could not read the window list (${firstLine(seen.error)}): it is not known whether a system dialog is open`);
  if (seen.error === undefined) log(`clean: ${windowsRead(seen.windows.length)}`);
  const dialogs = newSystemDialogsOf(seen.windows, recorded.systemDialogs);
  const newDialogs = reportDialogs(dialogs, recorded.systemDialogs, seen.windows, log);
  const { left, after } = await leftoversTwice({ list, deps, where, first: before, log });
  if (left.length === 0) {
    if (newDialogs > 0) return 1;
    if (seen.error !== undefined) return 3;
    const unread = unreadWords(after);
    const caveat = unread === '' ? '' : ` (${unread})`;
    log(`the desktop is clean: nothing of ${where.workspace} is running and no system dialog came up${caveat}`);
    return 0;
  }
  for (const item of left) log(`LEFTOVER ${holderWords(item)}`);
  const results = await endInOrder(left, end, deps.startedOf ?? startedOf);
  const stillThere = new Set(leftoversOf(await list().catch(() => after), where).map((item) => item.pid));
  left.forEach((item, index) => log(outcomeLine(item, results[index], stillThere.has(item.pid))));
  log('the lane left processes running on the shared desktop: that is a failure of the smoke (they were ended so the next build does not inherit them)');
  return 1;
}

const MEGABYTE = 1_048_576;

/** The hand-over's line before the stash: what it hands over, in MB of 1,048,576 bytes (one decimal) and in bytes. */
export function handOverSizeLine(bytes) {
  return `hand over: stashing ${(bytes / MEGABYTE).toFixed(1)} MB (${bytes} bytes) of ${DESKTOP_FOLDER}/ and ${RECORD_FILE}`;
}

/** The hand-over's line after the stash: its time (seconds, one decimal) and rate (MB/s, two decimals); a stash that took no time counts as one millisecond. */
export function handOverRateLine(bytes, milliseconds) {
  const ms = Math.max(milliseconds, 1);
  return `hand over: stashed ${(bytes / MEGABYTE).toFixed(1)} MB in ${(ms / 1000).toFixed(1)} s (${(bytes / MEGABYTE / (ms / 1000)).toFixed(2)} MB/s)`;
}

/** The Windows lane's files' bytes, from the record `collect` wrote. */
async function recordedBytes(root) {
  const record = parseRecord(await readFile(path.join(root, RECORD_FILE), 'utf8'));
  return record.files.reduce((sum, file) => sum + file.bytes, 0);
}

/** `handover-size` (agent, before the stash): prints the size of what the hand-over stashes. Information only: it exits 0 and says why when it cannot tell. */
async function handOverSize({ root, log }) {
  try {
    log(handOverSizeLine(await recordedBytes(root)));
  } catch (error) {
    log(`hand over: size not measured: ${firstLine(error)}`);
  }
  return 0;
}

/** `handover-rate <milliseconds>` (agent, after the stash): prints its time and rate from the stash's milliseconds. Information only: it exits 0 and says why when it cannot tell. */
async function handOverRate({ root, args, log }) {
  const given = args[0];
  if (typeof given !== 'string' || !/^\d+$/.test(given)) {
    log(`hand over: rate not measured: the stash's milliseconds (${given === undefined ? 'none given' : JSON.stringify(given)}) is not a whole number`);
    return 0;
  }
  try {
    log(handOverRateLine(await recordedBytes(root), Number(given)));
  } catch (error) {
    log(`hand over: rate not measured: ${firstLine(error)}`);
  }
  return 0;
}

const COMMANDS = { collect, verify, sums, stamp, 'record-appimage': recordAppImage, 'collect-appimages': collectAppImages };
/** The commands of the agent's hygiene (and the undo of the stamp, and the hand-over's two lines): they need no VERSION and answer with their own exit code. */
const HYGIENE = { baseline, clean, unstamp, 'handover-size': handOverSize, 'handover-rate': handOverRate };

/** Runs one command with the real environment and returns the exit code. `deps`: `root`, `log` and, for `baseline` and `clean`, `platform`, `workspace`, `ownPid`, `baseline`, `list` and `end`. */
export async function runCommand(argv, env, deps = {}) {
  const log = deps.log ?? ((line) => console.log(line));
  const [command] = argv;
  if (!Object.hasOwn(COMMANDS, command ?? '') && !Object.hasOwn(HYGIENE, command ?? '')) {
    log('usage: ci-desktop.mjs collect|verify|sums|record-appimage|collect-appimages|stamp|unstamp|baseline|clean|handover-size|handover-rate <milliseconds> (unstamp, baseline, clean and the two handover commands need no VERSION; record-appimage needs ARCH, x64 or arm64)');
    return 2;
  }
  const root = deps.root ?? ROOT;
  try {
    if (Object.hasOwn(HYGIENE, command)) return await HYGIENE[command]({ root, deps, log, args: argv.slice(1) });
    if (!env.VERSION) {
      log(`ci-desktop: ${command} needs VERSION`);
      return 2;
    }
    if (!VERSION_FORM.test(env.VERSION)) {
      log(`ci-desktop: VERSION '${env.VERSION}' is not MAJOR.MINOR.PATCH`);
      return 2;
    }
    if (command === 'record-appimage' && !APPIMAGE_ARCHES.includes(env.ARCH)) {
      log(`ci-desktop: record-appimage needs ARCH (${APPIMAGE_ARCHES.join(' or ')}), not '${env.ARCH ?? ''}'`);
      return 2;
    }
    await COMMANDS[command]({ root, version: env.VERSION, arch: env.ARCH, log });
    return 0;
  } catch (error) {
    log(`ci-desktop: ${command} failed: ${error.message}`);
    // `clean` and `baseline` answer 3 when they could not tell (the Jenkinsfile words 1 as a leftover): a throw is that, not a leftover. The others, `unstamp` among them, keep 1.
    return command === 'clean' || command === 'baseline' ? 3 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCommand(process.argv.slice(2), process.env);
}
