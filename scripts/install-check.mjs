// scripts/install-check.mjs — the Windows lane's install check (§6.11): the lane runs the installer it has just made on the build agent's real desktop,
// drives its pages with AutoHotkey v2 (scripts/install-check.ahk), checks what it did, and always removes everything. A red check fails the lane: a release never carries an
// installer the check refused. Everything of that which is not Groovy plumbing is here, so the Jenkinsfile only calls it:
//
//   node scripts/install-check.mjs      (the agent, after build:desktop, VERSION set) the whole check; exit 0 passed, 1 failed, 2 it could not start (not Windows, no VERSION, no installer, no AutoHotkey)
//
// The check, in order (each step prints one `install check: ...` line; the last line is `install check PASSED in <n> s` or the failure and the step that failed):
//   before      the user has no AIM installed (no program folder, no AIM uninstall entry under HKCU, no start entry); something left by an earlier failed check is removed first, and said
//   refusal     the installer with /allusers and /S refuses (a non-zero exit, no elevation) and installs nothing
//   zip         the zip the build made still holds every optional tool (the packager's archive of the app leaves them out, the build adds them back: scripts/installer-tools.mjs)
//   new install the installer driven page by page: the components page (ten lines with their words, a description for each, the Desktop shortcut line unticked, dnglab unticked and the Desktop shortcut ticked by the drive), the Finish page (Run AIM kept, Start when I
//               sign in ticked); the installer's own process is waited for to end (an installer that finds another running quits at once, without a page); then the files (the unticked tool has no folder), the left-out record's bytes, the desktop shortcut, the start entry, per-user (no elevation), the uninstall entry's estimated size, AIM's first start and its quit
//   upgrade     the same installer again (before each installer run, new install, upgrade and uninstall, no other AIM installer runs: it is waited for): dnglab starts unticked and is ticked, the Desktop shortcut starts ticked (the shortcut is there) and stays ticked, Start when I sign in starts ticked and is unticked with Run AIM; the files, the record, the desktop shortcut (still there: an update keeps it), the start entry
//   silentUpdate  a driven install of the same installer over the current one with ffmpeg left out, the Desktop shortcut and Start when I sign in ticked and Run AIM unticked; the start entry is then switched off in Task Manager's way;
//               AIM is started with a loopback feed (scripts/update-feed.mjs) that offers the installer the lane built as the next patch, and the test switch that quits it once the update is ready; AIM quits and installs, silently;
//               a window watch (scripts/install-check.ahk, mode=watch) runs from before AIM starts until the installer ends; then the record still leaves the tool out and its folder is absent, the shortcut is there, the Run value
//               and the approval are byte for byte as they were, no installer window ever showed, AIM was not started again, the uninstall entry says the build's version, and the install ran (the installer was seen and ended, AIM's log says it installed, the record was written again)
//   restartUpdate  the update again, with the test switch that restarts AIM to install it: AIM stops, the updater runs the installer silently and with --force-run (its Executing line in AIM's shell log says so), and the installer starts AIM again,
//               once, with --updated (the log says so once); exactly one main AIM.exe runs within 15 seconds of the installer's end and stays and its page answers (/api/health on the port desktop.json says: 200, "ok", the build's version, within the first start's 180 seconds); everything the silent update judges holds again (the choices, no installer window, the version, the install ran); then AIM.exe --quit
//   uninstall   `Uninstall AIM.exe /S`: the program folder, the uninstall entry, the desktop shortcut and the start entry are gone, and the copy of the uninstaller NSIS runs from the temp folder has ended
//   always      (a finally) windows closed, what the check started ended, what is left of the install, the start entry and the data folder it made removed
//
// The facts it reads (the registry's text, the files, the processes, what the AutoHotkey script saw) come in as parameters, so scripts/install-check.test.mjs drives every judgement and
// the whole run with fakes; `main` wires the real ones. What only the lane can show is in the task's report.
import { Buffer } from 'node:buffer';
import { execFile, spawn } from 'node:child_process';
import console from 'node:console';
import { realpathSync } from 'node:fs';
import { mkdtemp, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setTimeout } from 'node:timers';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { APP_ID, SERVER_BUILD_DIR, UPDATER_CACHE_DIR } from '../apps/desktop/electron-builder.config.mjs';
import { artifactNames, BUILD_FOLDER, endWindowsProcess, listWindowsProcesses, listWindowsWindows } from './ci-desktop.mjs';
import { exiftoolVersionOf, installerComponents, RECORD_COMMENT, SHORTCUT_LINE } from './installer-components.mjs';
import { loadManifest, MARKER } from './tools-manifest.mjs';
import { isReleaseVersion, nextPatch, serveUpdateFeed } from './update-feed.mjs';

const { AbortSignal, fetch } = globalThis;
const LOOPBACK = '127.0.0.1'; // NOSONAR S1313: loopback only, where AIM's page is

/** The start entry's value name (the application id, as Electron and the installer name it) and the two keys it lives under. */
export const ENTRY_NAME = APP_ID;
export const RUN_KEY = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Run`;
export const APPROVED_KEY = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run`;
/** The uninstall entries of the user, and of the machine (the 64 bit view and the 32 bit one): the check wants one under the first and none under the others. */
export const SOFTWARE_KEY = String.raw`HKCU\Software`;
export const UNINSTALL_KEY = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall`;
export const MACHINE_UNINSTALL_KEYS = [String.raw`HKLM\Software\Microsoft\Windows\CurrentVersion\Uninstall`, String.raw`HKLM\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall`];

/** The words of the two pages' headings (the installer's own: installer.nsh). */
export const COMPONENTS_HEADING = 'Choose what AIM installs';
export const FINISH_HEADING = 'Completing AIM Setup';
/** The Finish page's two boxes, by their words. */
export const RUN_BOX = 'Run AIM';
export const SIGN_IN_BOX = 'Start when I sign in';
/** The argument the start entry gives the program (apps/desktop/src/autostart.ts HIDDEN_ARGUMENT; the installer writes the same). */
const HIDDEN_ARGUMENT = '--hidden';
/** The most the uninstall entry's EstimatedSize may differ from the program folder's size. */
export const SIZE_TOLERANCE = 0.05;

const given = (value) => (typeof value === 'string' && value !== '' ? value : undefined);

/** `%LOCALAPPDATA%` of `env`, or a thrown message: there is no folder to look in without it. */
function localAppData(env) {
  const local = given(env.LOCALAPPDATA);
  if (local === undefined) throw new Error('LOCALAPPDATA is not set: there is no per-user folder to look for AIM in');
  return local;
}

/** Where the per-user installer puts the program: `%LOCALAPPDATA%\Programs\AIM`. */
export const programFolderOf = (env) => path.win32.join(localAppData(env), 'Programs', 'AIM');
/** AIM's own data (its settings, its database, its log): `%LOCALAPPDATA%\AIM`. */
export const dataFolderOf = (env) => path.win32.join(localAppData(env), 'AIM');

/** The key the system keeps the user's folders in, expanded (the value `Desktop` is the desktop's folder, wherever it was moved to). */
export const SHELL_FOLDERS_KEY = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\Shell Folders`;
/** The name of the shortcut the installer's "Desktop shortcut" line makes (the product's name, installer.nsh and the packager's SHORTCUT_NAME). */
export const DESKTOP_LINK_NAME = 'AIM.lnk';
/** The shortcut's path: in the registry's desktop folder (`blocks` is a `reg query` of SHELL_FOLDERS_KEY), else in `%USERPROFILE%\Desktop`; undefined when neither is known. */
export function desktopLinkIn(blocks, env) {
  const registered = given(valueIn(blocks, SHELL_FOLDERS_KEY, 'Desktop')?.data);
  const profile = given(env.USERPROFILE);
  const folder = registered ?? (profile === undefined ? undefined : path.win32.join(profile, 'Desktop'));
  return folder === undefined ? undefined : path.win32.join(folder, DESKTOP_LINK_NAME);
}

const HIVES = [
  ['HKEY_CURRENT_USER', 'HKCU'],
  ['HKEY_LOCAL_MACHINE', 'HKLM'],
];
/** A key as the check writes it (`HKCU\...`), whichever way `reg` spelled the hive. */
function shortKey(key) {
  for (const [long, short] of HIVES) {
    if (key.toUpperCase().startsWith(`${long}\\`) || key.toUpperCase() === long) return `${short}${key.slice(long.length)}`;
  }
  return key;
}

/**
 * The text `reg query` prints, as blocks: `{ key, values: [{ name, type, data }] }`. A key line starts at the left margin with the hive's name; a value is indented four spaces and is
 * `name`, `type` and `data` separated by four spaces (a name of four spaces in a row is not handled: AIM's are not). A listing of subkeys is blocks with no values; an error message is no block.
 */
export function parseRegQuery(text) {
  const blocks = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (line.toUpperCase().startsWith('HKEY_')) {
      blocks.push({ key: shortKey(line.trim()), values: [] });
    } else if (line.startsWith('    ') && blocks.length > 0) {
      const [name, type, ...data] = line.slice(4).split('    ');
      if (type?.startsWith('REG_')) blocks.at(-1).values.push({ name, type, data: data.join('    ') });
    }
  }
  return blocks;
}

const sameKey = (a, b) => shortKey(a).toLowerCase() === shortKey(b).toLowerCase();

/** The value `name` of `key` in `blocks` (names and keys compared without regard to case), or undefined. */
export function valueIn(blocks, key, name) {
  return (blocks ?? []).find((block) => sameKey(block.key, key))?.values.find((value) => value.name.toLowerCase() === name.toLowerCase());
}

/**
 * The uninstall entries in `blocks` (a `reg query <Uninstall key> /s` of any hive) that are AIM's: named `AIM` (with or without a version after it), or whose uninstall command or install
 * location is in `programFolder`. Each is `{ key, keyName, values, list, here }`: the values by name (their data), the values as read (name, type, data), and whether the entry names the program folder (`here`, which a name alone does not).
 */
export function aimUninstallEntries(blocks, programFolder) {
  const folder = programFolder.toLowerCase();
  const found = [];
  for (const block of blocks ?? []) {
    const keyName = block.key.split('\\').at(-1);
    if (!/\\Uninstall\\[^\\]+$/i.test(block.key) || block.values.length === 0) continue;
    const values = Object.fromEntries(block.values.map((value) => [value.name, value.data]));
    const named = /^AIM(\s|$)/i.test(values.DisplayName ?? '');
    const here = [values.UninstallString, values.InstallLocation].some((text) => (text ?? '').toLowerCase().includes(folder));
    if (named || here) found.push({ key: block.key, keyName, values, list: block.values, here });
  }
  return found;
}

/** Is the first byte of a StartupApproved value (hex text) even? That is the system's "enabled" (02, 06); odd (03) is switched off in Task Manager. `undefined` when it cannot be read. */
function approvalEnabled(hex) {
  const first = /^([0-9a-f]{2})/i.exec(hex ?? '');
  return first === null ? undefined : Number.parseInt(first[1], 16) % 2 === 0;
}

/**
 * What is wrong with the start entry for `want` ('on' or 'off'): `entry` is `{ run, approved }`, the data of the two values (undefined when a value is not there), `exe` the installed AIM.exe.
 * On: the Run value is the quoted program and `--hidden`, and the approval says enabled. Off: neither value is there.
 */
export function startEntryProblems(entry, exe, want) {
  const problems = [];
  if (want === 'off') {
    if (entry.run !== undefined) problems.push(`the Run value ${ENTRY_NAME} is still there (\`${entry.run}\`)`);
    if (entry.approved !== undefined) problems.push(`the StartupApproved value ${ENTRY_NAME} is still there`);
    return problems;
  }
  const wanted = `"${exe}" ${HIDDEN_ARGUMENT}`;
  if (entry.run === undefined) problems.push(`the Run value ${ENTRY_NAME} is not there`);
  else if (entry.run.toLowerCase().replaceAll('/', '\\') !== wanted.toLowerCase()) problems.push(`the Run value ${ENTRY_NAME} is \`${entry.run}\`, not \`${wanted}\``);
  if (entry.approved === undefined) {
    problems.push(`the StartupApproved value ${ENTRY_NAME} is not there`);
  } else {
    const enabled = approvalEnabled(entry.approved);
    if (enabled === undefined) problems.push(`the StartupApproved value ${ENTRY_NAME} cannot be read (\`${entry.approved}\`)`);
    else if (!enabled) problems.push(`the StartupApproved value ${ENTRY_NAME} says disabled (first byte ${entry.approved.slice(0, 2)})`);
  }
  return problems;
}

const CRLF = '\r\n';
/** The bytes of the record the installer writes for the tools left out: the comment line, then one tool per line (the manifest's keys), every line ended CRLF. */
export const recordBytes = (leftOut) => Buffer.from([RECORD_COMMENT, ...leftOut].map((line) => line + CRLF).join(''), 'latin1');
const RECORD_NAME = 'left-out-at-install.txt';

/** What is wrong with the record's raw bytes (`undefined` when the file is not there) for the tools left out: a byte order mark, a byte that is not ASCII, a line end that is not CRLF, or any other difference. */
export function recordProblems(bytes, leftOut) {
  if (bytes === undefined) return [`${RECORD_NAME} is not there`];
  const problems = [];
  const wanted = recordBytes(leftOut);
  if (bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) problems.push(`${RECORD_NAME} starts with a byte order mark`);
  if (bytes.some((byte) => byte > 0x7f)) problems.push(`${RECORD_NAME} holds a byte that is not ASCII`);
  if (bytes.toString('latin1').replaceAll(CRLF, '').includes('\n')) problems.push(`${RECORD_NAME} has a line end that is not CRLF`);
  if (!bytes.equals(wanted)) problems.push(`${RECORD_NAME} holds ${JSON.stringify(bytes.toString('latin1'))}, it should hold ${JSON.stringify(wanted.toString('latin1'))}`);
  return problems;
}

/** What is wrong with the tools' folders: `present` is the ids whose folder is there, `leftOut` the ids the person unticked, `all` every optional id. */
export function toolFolderProblems(present, leftOut, all) {
  const problems = [];
  for (const id of all) {
    const there = present.includes(id);
    if (leftOut.includes(id) && there) problems.push(`${id}'s folder is still there, it was left out`);
    if (!leftOut.includes(id) && !there) problems.push(`${id}'s folder is not there, it was not left out`);
  }
  return problems;
}

/** What is wrong with the install being per user: `facts` is `{ userEntries, machineEntries, consentSeen, elevation: { seen, elevated } }` (`elevated` null when the token could not be read). */
export function perUserProblems({ userEntries, machineEntries, consentSeen, elevation }) {
  const problems = [];
  if (userEntries.length === 0) problems.push('there is no uninstall entry under HKCU');
  if (machineEntries.length > 0) problems.push(`there is an uninstall entry under HKLM (${machineEntries.map((entry) => entry.key).join(', ')})`);
  if (consentSeen) problems.push('consent.exe (the UAC prompt) ran while the installer did: it asked for elevation');
  if (!elevation.seen) problems.push('the installer process was never seen, so its elevation was not read');
  else if (elevation.elevated === true) problems.push('the installer process was elevated');
  else if (elevation.elevated === null) problems.push('the installer process\'s token could not be read, so it is not known that it was not elevated');
  return problems;
}

/** The PowerShell that reads one process's token elevation and prints 1 (elevated), 0 (not) or -1 (cannot be read). It reads only; `pid` must be a whole number above 0. */
export function elevationScript(pid) {
  if (!Number.isInteger(pid) || pid < 1) throw new Error(`the elevation of a process is asked for by its pid, a whole number above 0, not ${String(pid)}`);
  return `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AimElevation {
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int kind, out int info, int length, out int returned);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  public static string Why = "";
  public static int Of(int pid) {
    IntPtr process = OpenProcess(0x1000, false, (uint)pid);
    if (process == IntPtr.Zero) { Why = "OpenProcess failed, error " + Marshal.GetLastWin32Error(); return -1; }
    try {
      IntPtr token;
      if (!OpenProcessToken(process, 0x8, out token)) { Why = "OpenProcessToken failed, error " + Marshal.GetLastWin32Error(); return -1; }
      try {
        int elevated; int returned;
        if (!GetTokenInformation(token, 20, out elevated, 4, out returned)) { Why = "GetTokenInformation failed, error " + Marshal.GetLastWin32Error(); return -1; }
        return elevated != 0 ? 1 : 0;
      } finally { CloseHandle(token); }
    } finally { CloseHandle(process); }
  }
}
'@
$answer = [AimElevation]::Of(${pid})
$answer
if ($answer -lt 0) { [AimElevation]::Why }
`;
}

/** The file the packager writes into the app's resources for the updater (`app-update.yml`): the zip carries it as the installer's app does, and the zip's updater needs it. */
export const ZIP_UPDATE_ENTRY = 'resources/app-update.yml';

/** The PowerShell that lists the markers of the optional tools in a zip (the entries named `.aim-tool.json`) and the updater's own file (`ZIP_UPDATE_ENTRY`), one name a line: it reads the zip's directory only. `file` is a path; a quote in it is doubled. */
export function zipListScript(file) {
  const quoted = String(file).replaceAll("'", "''");
  return `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::OpenRead('${quoted}')
try {
  $zip.Entries | Where-Object { $_.FullName.EndsWith('/${MARKER}') -or $_.FullName -eq '${ZIP_UPDATE_ENTRY}' } | ForEach-Object { $_.FullName }
} finally {
  $zip.Dispose()
}
`;
}

/** What the elevation script printed: true (elevated), false (not), or null (it could not be read, or the script failed). */
export function parseElevation(stdout) {
  const answer = String(stdout ?? '').trim();
  if (answer === '1') return true;
  if (answer === '0') return false;
  return null;
}

/** What is wrong with AIM's settings file after the first start (`text` undefined when it is not there): it must say `"startAtSignIn": true`, which the app wrote after reading the entry the installer made. */
export function startedProblems(text) {
  if (text === undefined) return ['desktop.json is not there: AIM has not written its settings'];
  let settings;
  try {
    settings = JSON.parse(text);
  } catch (error) {
    return [`desktop.json cannot be read (${error.message})`];
  }
  if (settings === null || typeof settings !== 'object' || !('startAtSignIn' in settings)) return ['desktop.json has no "startAtSignIn" setting'];
  return settings.startAtSignIn === true ? [] : [`desktop.json says "startAtSignIn": ${JSON.stringify(settings.startAtSignIn)}, the entry the installer wrote should have made it true`];
}

/** What an earlier failed check left on the agent, as sentences for the log: the program folder, the desktop shortcut, each AIM uninstall entry of the user, each start-entry value. Empty on a clean agent. */
export function leftoversBefore({ programFolderExists, userEntries, startEntry, desktopLink, desktopLinkExists = false }) {
  const found = [];
  if (programFolderExists) found.push(String.raw`the program folder (%LOCALAPPDATA%\Programs\AIM) is there`);
  if (desktopLinkExists) found.push(`the desktop shortcut (${desktopLink}) is there`);
  for (const entry of userEntries) found.push(`the uninstall entry ${entry.key} is there`);
  if (startEntry.run !== undefined) found.push(`the Run value ${ENTRY_NAME} is there (\`${startEntry.run}\`)`);
  if (startEntry.approved !== undefined) found.push(`the StartupApproved value ${ENTRY_NAME} is there`);
  return found;
}

/**
 * What the check removes of AIM's data folder: `before` is the names in it when the check began (null: there was no folder), `after` the names now (null: none). A folder the check made
 * goes whole; a folder that was there before loses only the names that were not there before (compared without regard to case).
 */
export function dataFolderRemoval(before, after) {
  if (after === null) return { all: false, names: [] };
  if (before === null) return { all: true, names: [] };
  const known = new Set(before.map((name) => name.toLowerCase()));
  return { all: false, names: after.filter((name) => !known.has(name.toLowerCase())) };
}

/** The words of an image of the components page's boxes (the installer's check-box bitmap has five: NSIS marks a read-only line as greyed). */
const STATE_WORDS = { 1: 'unticked', 2: 'ticked', 3: 'partly ticked', 4: 'unticked and greyed', 5: 'ticked and greyed' };
export const stateWords = (image) => STATE_WORDS[image] ?? `no box (state image ${image})`;
/** The state images the components page shows: a required line's box is ticked and greyed, an optional one's is ticked or unticked. */
const REQUIRED_IMAGE = 5;
const TICKED_IMAGE = 2;
const UNTICKED_IMAGE = 1;

/**
 * What is wrong with the components page's tree: `lines` are `{ index, text, image }` as read, `expected` is `{ required: [label], optional: [{ id, label }] }` (the page's words, from the
 * installer's own list; `shortcut` is the Desktop shortcut line, `{ id, label }`), `unticked` the ids of the optional lines (and the shortcut's) that should be unticked. The lines must be the required ones, then the
 * optional ones, then the shortcut's, each with its words and its state.
 */
export function treeProblems(lines, expected, unticked) {
  const problems = [];
  const optional = [...expected.optional, ...(expected.shortcut === undefined ? [] : [expected.shortcut])];
  const wanted = [...expected.required.map((label) => ({ label, image: REQUIRED_IMAGE })), ...optional.map(({ id, label }) => ({ id, label, image: unticked.includes(id) ? UNTICKED_IMAGE : TICKED_IMAGE }))];
  if (lines.length !== wanted.length) problems.push(`the page should list ${wanted.length} lines, the page shows ${lines.length}`);
  for (const [position, want] of wanted.entries()) {
    const line = lines[position];
    if (line === undefined) continue;
    if (line.text !== want.label) {
      problems.push(`line ${position + 1} reads '${line.text}', not '${want.label}'`);
    } else if (line.image !== want.image) {
      const required = want.id === undefined;
      problems.push(`'${want.label}' is ${stateWords(line.image)}, ${required ? 'not' : 'should be'} ${stateWords(want.image)} (state image ${line.image})`);
    }
  }
  return problems;
}

/**
 * What is wrong with the description box: `lines` are what was read after selecting each line, `{ index, label, text, ... }`, and `count` the lines the page has. Only that each shows some text is judged
 * (the words are the installer's and change with it).
 */
export function descriptionProblems(lines, count) {
  if (lines.length === 0) return ['the description box was not found (no text on the page changed when a line was selected)'];
  const problems = [];
  if (lines.length < count) problems.push(`the description was read for ${lines.length} of ${count} lines`);
  for (const line of lines) {
    if (line.text.trim() === '') problems.push(`'${line.label}' shows no description`);
  }
  return problems;
}

/** The heading a page must show among its texts. */
const HEADINGS = { components: COMPONENTS_HEADING, finish: FINISH_HEADING };
/** What is wrong with a page's texts (`page` 'components' or 'finish'): its heading must be one of them. */
export function staticsProblems(page, texts) {
  const heading = HEADINGS[page];
  if (texts.some((text) => text.trim() === heading)) return [];
  const shown = texts.length === 0 ? 'no text' : texts.map((text) => `'${text}'`).join(', ');
  return [`the ${page} page does not show its heading '${heading}' (it shows ${shown})`];
}

/** The words of a box's state. */
const tickedWords = (checked) => (checked ? 'ticked' : 'unticked');

/** What is wrong with the Finish page's two boxes: `boxes` are `{ text, checked }`, `want` is `{ run, signin }`, the state each should be in. Each box is found by its words, once. */
export function finishProblems(boxes, want) {
  const problems = [];
  for (const [text, wanted] of [
    [RUN_BOX, want.run],
    [SIGN_IN_BOX, want.signin],
  ]) {
    const found = boxes.filter((box) => box.text === text);
    if (found.length === 0) problems.push(`'${text}' is not on the page`);
    else if (found.length > 1) problems.push(`'${text}' is on the page ${found.length} times`);
    else if (found[0].checked !== wanted) problems.push(`'${text}' is ${tickedWords(found[0].checked)}, should be ${tickedWords(wanted)}`);
  }
  return problems;
}

const MEGABYTE = 1_048_576;
const megabytes = (kilobytes) => ((kilobytes * 1024) / MEGABYTE).toFixed(1);

/** What is wrong with the uninstall entry's EstimatedSize (`value` is `{ type, data }`, a REG_DWORD in kilobytes printed as hex) against the program folder's `bytes`: it may differ by `SIZE_TOLERANCE` at most. */
export function estimatedSizeProblems(value, bytes) {
  if (value === undefined) return ['the uninstall entry has no EstimatedSize'];
  const stated = value.type === 'REG_DWORD' && /^0x[0-9a-f]+$/i.test(value.data) ? Number.parseInt(value.data, 16) : undefined;
  if (stated === undefined) return [`the uninstall entry's EstimatedSize cannot be read (${value.type} \`${value.data}\`)`];
  if (!Number.isFinite(bytes) || bytes < 1) return ['the program folder holds no bytes, so its size cannot be compared with EstimatedSize'];
  const actual = bytes / 1024;
  const difference = Math.abs(stated - actual) / actual;
  return difference <= SIZE_TOLERANCE ? [] : [`EstimatedSize says ${megabytes(stated)} MB and the program folder holds ${megabytes(actual)} MB: they differ by more than ${SIZE_TOLERANCE * 100} percent (${(difference * 100).toFixed(1)})`];
}

// ── the drive: scripts/install-check.ahk clicks through the installer's pages and writes what it read; this is the plan it is given and the judging of its result ──────────────────────

/** The kinds of line the drive script writes (scripts/install-check.test.mjs compares this list with the script's own `Out` calls). */
export const DRIVE_LINE_KINDS = ['started', 'page', 'static', 'button', 'tree', 'desc', 'how', 'pressed', 'box', 'closed', 'closedproc', 'close', 'error', 'dump', 'problem', 'treeinfo', 'note', 'watching', 'shown', 'unwatched'];

/**
 * The two driven runs of the installer. `treeBefore`: the optional lines (the Desktop shortcut's id is 'desktop') that are unticked when the components page opens; `changes`: the lines the drive changes and to
 * what (`id`, `line` the words the drive finds it by, `ticked`); `treeAfter`: the unticked ones after the changes; `finishBefore` and `finishAfter`: the Finish page's boxes when it opens and when Finish is
 * pressed; `leftOut`: what the left-out record must name after the run; `shortcut`: whether the desktop shortcut is there after it; `startEntry`: whether the start entry is on after it; `aimRuns`: whether AIM
 * was started by "Run AIM". The new install is the one with the defaults but two changes: the Desktop shortcut line opens unticked and is ticked (the shortcut is made), dnglab opens ticked and is unticked
 * (no folder for it, the record names it). The upgrade finds the Desktop shortcut ticked (the shortcut is there) and keeps it, finds dnglab unticked (the record) and ticks it.
 */
export const DRIVES = {
  new: {
    kind: 'new',
    treeBefore: ['desktop'],
    changes: [
      { id: 'dnglab', line: 'dnglab', ticked: false },
      { id: 'desktop', line: SHORTCUT_LINE.label, ticked: true },
    ],
    treeAfter: ['dnglab'],
    finishBefore: { run: true, signin: false },
    finishAfter: { run: true, signin: true },
    leftOut: ['dnglab'],
    shortcut: true,
    startEntry: 'on',
    aimRuns: true,
  },
  upgrade: {
    kind: 'upgrade',
    treeBefore: ['dnglab'],
    changes: [{ id: 'dnglab', line: 'dnglab', ticked: true }],
    treeAfter: [],
    finishBefore: { run: true, signin: true },
    finishAfter: { run: false, signin: false },
    leftOut: [],
    shortcut: true,
    startEntry: 'off',
    aimRuns: false,
  },
  // The set-up of the silent update: the install over the upgrade's, which left every tool in, the shortcut there and the start entry off. ffmpeg is unticked (the record names it and its folder goes), the
  // Desktop shortcut line is ticked (it opens ticked, the shortcut is there) and kept, Start when I sign in is ticked, Run AIM is left unticked so that nothing runs.
  silentUpdate: {
    kind: 'silentUpdate',
    treeBefore: [],
    changes: [
      { id: 'ffmpeg', line: 'ffmpeg', ticked: false },
      { id: 'desktop', line: SHORTCUT_LINE.label, ticked: true },
    ],
    treeAfter: ['ffmpeg'],
    finishBefore: { run: true, signin: false },
    finishAfter: { run: false, signin: true },
    leftOut: ['ffmpeg'],
    shortcut: true,
    startEntry: 'on',
    aimRuns: false,
  },
};

/**
 * The plan of the silent update's set-up for the optional tools of this build (`optional`: `{ id, label }`): `DRIVES.silentUpdate` when ffmpeg is one of them, else the same plan leaving out the first optional tool that
 * is not dnglab (the upgrade has just put dnglab back, and the plan needs a tool that is in). The line is found by its words, which are the tool's label.
 */
export function silentUpdateDrive(optional) {
  const tool = optional.find((one) => one.id === 'ffmpeg') ?? optional.find((one) => one.id !== 'dnglab');
  if (tool === undefined) throw new Error('the build has no optional tool to leave out for the silent update (every optional tool is dnglab, or there is none)');
  if (tool.id === DRIVES.silentUpdate.leftOut[0]) return DRIVES.silentUpdate;
  return { ...DRIVES.silentUpdate, changes: [{ id: tool.id, line: tool.label, ticked: false }, DRIVES.silentUpdate.changes[1]], treeAfter: [tool.id], leftOut: [tool.id] };
}

const onOff = (flag) => (flag ? 'on' : 'off');

/** The script's command-line arguments (`name=value`) for a drive of the installer at `installer`, writing `resultFile`; the waits are in seconds. */
export function driveArgs(drive, { installer, resultFile, pageWait, installWait }) {
  return [
    `installer=${installer}`,
    `exe=${path.win32.basename(installer)}`,
    `result=${resultFile}`,
    `pageWait=${pageWait}`,
    `installWait=${installWait}`,
    ...drive.changes.map((change) => `${change.ticked ? 'tick' : 'untick'}=${change.line}`),
    `run=${onOff(drive.finishAfter.run)}`,
    `signin=${onOff(drive.finishAfter.signin)}`,
  ];
}

/** The list of `key` in `table`, made when it is not there yet. */
function listIn(table, key) {
  if (!Object.hasOwn(table, key)) table[key] = [];
  return table[key];
}

/** The fields of a result line after the first `count` ones joined back (a text may hold a tab). */
const restOf = (fields, count) => fields.slice(count).join('\t');

/**
 * What the drive script wrote (`text` is its result file): `{ pid, pages, statics, buttons, tree: { before, after }, descriptions, boxes: { before, after }, how, pressed, closed, error, dump, problems, treeInfo, notes }`; `problems` are the steps the script recorded as failed and went on from, `treeInfo` the tree's raw facts.
 * A line is a kind and tab-separated fields; the last field of a line that ends in a text takes the rest of the line. Lines of a kind it does not know are ignored.
 */
export function parseDriveResult(text) {
  const result = { pid: undefined, pages: [], statics: { components: [], finish: [] }, buttons: [], tree: { before: [], after: [] }, descriptions: [], boxes: { before: [], after: [] }, how: [], pressed: [], closed: undefined, closedProc: undefined, error: undefined, dump: [], problems: [], treeInfo: [], notes: [], watching: undefined, unwatched: undefined, unwatchedAfter: undefined, shown: [] };
  for (const line of String(text ?? '').split('\n')) {
    const fields = line.replace(/\r$/, '').split('\t');
    switch (fields[0]) {
      case 'started':
        result.pid = Number(fields[1]);
        break;
      case 'page':
        result.pages.push({ name: fields[1], title: restOf(fields, 2) });
        break;
      case 'static':
        listIn(result.statics, fields[1]).push(restOf(fields, 2));
        break;
      case 'button':
        result.buttons.push({ page: fields[1], id: Number(fields[2]), text: fields[3], enabled: fields[4] === '1' });
        break;
      case 'tree':
        listIn(result.tree, fields[1]).push({ index: Number(fields[2]), image: Number(fields[3]), text: restOf(fields, 4) });
        break;
      case 'desc':
        result.descriptions.push({ index: Number(fields[1]), needed: Number(fields[2]), boxHeight: Number(fields[3]), boxWidth: Number(fields[4]), font: fields[5], text: restOf(fields, 6) });
        break;
      case 'how':
        result.how.push({ how: fields[1], detail: fields[2] });
        break;
      case 'pressed':
        result.pressed.push({ page: fields[1], id: Number(fields[2]), text: fields[3] });
        break;
      case 'box':
        listIn(result.boxes, fields[1]).push({ text: fields[2], checked: fields[3] === '1' });
        break;
      case 'closed':
        result.closed = Number(fields[1]);
        break;
      case 'closedproc':
        result.closedProc = Number(fields[1]);
        break;
      case 'error':
        result.error = restOf(fields, 1);
        break;
      case 'dump':
        result.dump.push(restOf(fields, 1));
        break;
      case 'problem':
        result.problems.push(restOf(fields, 1));
        break;
      case 'treeinfo':
        result.treeInfo.push(restOf(fields, 1));
        break;
      case 'note':
        result.notes.push(restOf(fields, 1));
        break;
      case 'watching':
        result.watching = restOf(fields, 1);
        break;
      case 'unwatched':
        result.unwatched = fields[1];
        result.unwatchedAfter = restOf(fields, 2);
        break;
      case 'shown':
        result.shown.push({ exe: fields[1], className: fields[2], title: restOf(fields, 3) });
        break;
      default:
        break;
    }
  }
  return result;
}

/** The lines of a list `problems` with `prefix` put before each. */
const prefixed = (prefix, problems) => problems.map((problem) => `${prefix}${problem}`);

/**
 * What is wrong with what a drive read, for the plan `drive` and the page's `expected` words (`installerComponents` of the build): the two pages' headings, the components tree as it opened and as it was
 * left, every line's description (only that it shows some text), the Finish page's two boxes as they opened and as they were left, and that the installer window closed after Finish. A drive that stopped is only its error.
 */
export function driveProblems(result, drive, expected) {
  const recorded = result.problems.map((problem) => `the drive script recorded: ${problem}`);
  if (result.error !== undefined) return [...recorded, `the drive script stopped: ${result.error}`];
  const count = expected.required.length + expected.optional.length + (expected.shortcut === undefined ? 0 : 1);
  const labelled = result.descriptions.map((line) => ({ ...line, label: result.tree.before[line.index]?.text ?? `line ${line.index + 1}` }));
  return [
    ...recorded,
    ...staticsProblems('components', result.statics.components),
    ...prefixed('on the components page before the click: ', treeProblems(result.tree.before, expected, drive.treeBefore)),
    ...prefixed('on the components page: ', descriptionProblems(labelled, count)),
    ...prefixed('on the components page after the click: ', treeProblems(result.tree.after, expected, drive.treeAfter)),
    ...staticsProblems('finish', result.statics.finish),
    ...prefixed('on the Finish page before the click: ', finishProblems(result.boxes.before, drive.finishBefore)),
    ...prefixed('on the Finish page after the click: ', finishProblems(result.boxes.after, drive.finishAfter)),
    ...(result.closed === undefined ? ['the installer window did not close after Finish'] : []),
  ];
}

const FONT_WORDS = { control: "the control's font", default: 'the default GUI font' };
const CAP = 300;

/** The log's lines for the description box: each line's text, the box's size and whether the text fits (`labels` are the page's lines in order). The text is cut at 300 characters. */
export function descriptionLines(descriptions, labels) {
  return descriptions.map((line) => {
    const label = labels[line.index] ?? `line ${line.index + 1}`;
    const box = `box ${line.boxWidth}x${line.boxHeight} px`;
    const flat = line.text.replaceAll(/\s+/g, ' ').trim();
    const text = flat.length > CAP ? `${flat.slice(0, CAP)}...` : flat;
    if (!Number.isFinite(line.needed) || line.needed < 0) return `description of '${label}': ${box}, the text could not be measured: ${text}`;
    const fit = line.needed <= line.boxHeight ? 'fits' : 'DOES NOT FIT';
    return `description of '${label}': ${box}, the text needs ${line.needed} px (${fit}, measured with ${FONT_WORDS[line.font] ?? line.font}): ${text}`;
  });
}

/**
 * A watch over a run of the installer: `sample()` lists the processes, notes a `consent.exe` (the UAC prompt) and reads the token of the installer's process (the process whose program is
 * `installerPath`, or, when the system will not say a process's program, whose name is the installer's file name) the first time each is seen; `facts()` says what was seen. A list or a read that fails is kept in `notes`, never thrown: the watch must not end the run it watches.
 */
export function createWatch({ listProcesses, elevationOf, installerPath }) {
  const wanted = installerPath.toLowerCase();
  const wantedName = path.win32.basename(wanted);
  const seen = new Set();
  const reads = [];
  const notes = [];
  let consentSeen = false;
  return {
    async sample() {
      let list;
      try {
        list = await listProcesses();
      } catch (error) {
        notes.push(`the process list could not be read: ${error.message}`);
        return;
      }
      if (list.some((process) => process.name?.toLowerCase() === 'consent.exe')) consentSeen = true;
      for (const process of list.filter((p) => (p.path?.toLowerCase() === wanted || (p.path === null && p.name?.toLowerCase() === wantedName)) && !seen.has(p.pid))) {
        seen.add(process.pid);
        try {
          reads.push(await elevationOf(process.pid)); // NOSONAR S9382: one read per new process, in order
        } catch (error) {
          notes.push(`the installer's token could not be read: ${error.message}`);
          reads.push(null);
        }
      }
    },
    facts() {
      let elevated = null;
      if (reads.includes(true)) elevated = true;
      else if (reads.includes(false) && !reads.includes(null)) elevated = false;
      return { consentSeen, elevation: { seen: seen.size > 0, elevated }, ...(notes.length > 0 ? { notes: [...notes] } : {}) };
    },
  };
}

/** Runs `sample` again and again, `intervalMs` apart, for as long as `task` (a promise) is running, then answers what it answered or throws what it threw. */
export async function watchWhile(task, { sample, sleep, intervalMs }) {
  let settled = false;
  const outcome = task.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  outcome.then(() => {
    settled = true;
  });
  while (!settled) {
    await sample(); // NOSONAR S9382: one sample after another, while the task runs
    if (settled) break;
    await Promise.race([sleep(intervalMs), outcome]); // NOSONAR S9382: the pause between two samples
  }
  const done = await outcome;
  if ('error' in done) throw done.error;
  return done.value;
}

/** What is wrong with the refusal of `/allusers /S`: it exits with a non-zero code, asks for no elevation (no consent.exe, no elevated process) and installs nothing (`installed` says what is there). */
export function refusalProblems({ exitCode, timedOut, consentSeen, elevation, installed }) {
  const problems = [];
  if (timedOut) problems.push('the installer with /allusers /S did not exit: it was still running at the bound');
  else if (exitCode === 0) problems.push('the installer with /allusers /S exited 0: it should refuse with a non-zero code');
  if (consentSeen) problems.push('consent.exe (the UAC prompt) came up: the installer asked for elevation');
  if (elevation.seen && elevation.elevated === true) problems.push('the installer with /allusers was elevated');
  if (installed.length > 0) problems.push(`the installer with /allusers installed something: ${installed.join('; ')}`);
  return problems;
}

/** The processes of `list` (`{ pid, name, path }`) that run from `folder`: AIM.exe, AIM's own Node, its tools. A path is compared as Windows does, folder by folder. */
export function processesIn(list, folder) {
  const trimmed = folder.endsWith('\\') ? folder.slice(0, -1) : folder;
  const prefix = `${trimmed.toLowerCase()}\\`;
  return list.filter((process) => (process.path ?? '').toLowerCase().startsWith(prefix));
}

/** The programs the uninstaller left running from its own copy: NSIS copies it to `<temp>\~nsu*.tmp\` and runs that, as `Un_*.exe` (older NSIS) or `Au_.exe`. Compared as Windows does; without a temp folder, none. */
export function uninstallerCopiesOf(list, temp) {
  if (!temp) return [];
  const prefix = `${(temp.endsWith(path.win32.sep) ? temp.slice(0, -1) : temp).toLowerCase()}${path.win32.sep}~nsu`;
  return list.filter((process) => {
    const lowered = (process.path ?? '').toLowerCase();
    const name = lowered.slice(lowered.lastIndexOf('\\') + 1);
    return lowered.startsWith(prefix) && ((name.startsWith('un_') && name.endsWith('.exe')) || name === 'au_.exe');
  });
}

/** A path as Windows compares it: forward slashes as backslashes, without regard to case, no trailing backslash. */
function comparable(text) {
  let out = text.replaceAll('/', '\\').toLowerCase();
  while (out.endsWith('\\')) out = out.slice(0, -1);
  return out;
}

/**
 * Does the command line of an NSIS uninstaller's copy name `folder` as the install it uninstalls? NSIS starts the copy with `_?=<the install's folder>` (the folder it uninstalls, with or without a closing backslash and
 * quote), so that is the only proof the copy is this install's and no other NSIS program's: `Au_.exe` is the name of the copy of every NSIS uninstaller. A folder that only starts with the same letters, or a subfolder, is not it.
 */
export function copyNamesFolder(commandLine, folder) {
  if (typeof commandLine !== 'string') return false;
  const at = commandLine.indexOf('_?=');
  if (at < 0) return false;
  const rest = commandLine.slice(at + 3).trimStart().replace(/^"/, '');
  const wanted = comparable(folder);
  if (comparable(rest.slice(0, wanted.length)) !== wanted) return false;
  const after = rest.slice(wanted.length).replace(/^[\\/]/, '');
  return after.trim() === '' || after.startsWith('"') || /^\s+[/-]/.test(after);
}

/** The copies of an uninstaller of THIS install: `uninstallerCopiesOf` that carry `_?=<the program folder>` (`copyNamesFolder`). */
export const uninstallerCopiesOfInstall = (list, temp, program) => uninstallerCopiesOf(list, temp).filter((process) => copyNamesFolder(process.commandLine, program));

/** The temp folder the uninstaller's copy lives under (the long form `realDeps` worked out, else the environment's). */
const tempFolderOf = (deps) => deps.tempFolder ?? deps.env.TEMP ?? deps.env.TMP;

/**
 * The programs of `list` that are an AIM installer or uninstaller, of any version: an installer by its file name (`AIM-<version>-win-x64-setup.exe`), this install's own uninstaller by its path (`uninstaller`), and
 * the copy NSIS runs this install's uninstaller from, in `temp` (`program` is the install's folder; another NSIS program's copy is not AIM's). An installer that starts beside one of these finds it running and quits at once,
 * so the upgrade waits for none to be left.
 */
export function installersIn(list, { uninstaller, temp, program }) {
  const own = uninstaller.toLowerCase();
  const copies = new Set(uninstallerCopiesOfInstall(list, temp, program));
  return list.filter((process) => isInstallerName(process.name ?? '') || (process.path ?? '').toLowerCase() === own || copies.has(process));
}

/** The Start menu link the installer makes (`AIM.lnk` in the user's Programs folder), or undefined without %APPDATA%. */
const startMenuLinkOf = (env) => (given(env.APPDATA) === undefined ? undefined : path.win32.join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'AIM.lnk'));

// ── the silent update: what is read of it and how it is judged ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The days from 1601 to 1970 in milliseconds: a FILETIME counts 100 ns steps from 1601. */
const FILETIME_EPOCH_MS = 11_644_473_600_000n;

/**
 * What Task Manager writes to `StartupApproved\Run` when a person switches a start entry off: twelve bytes, `03 00 00 00` and the time as a FILETIME (eight bytes, little endian), as the hexadecimal text `reg add` takes
 * (capitals, as `reg query` prints it). An even first byte is "enabled", an odd one "disabled".
 */
export function taskManagerOff(nowMs) {
  const time = Buffer.alloc(8);
  time.writeBigUInt64LE((BigInt(Math.trunc(nowMs)) + FILETIME_EPOCH_MS) * 10_000n);
  return `03000000${time.toString('hex').toUpperCase()}`;
}

/**
 * The installers the updater started, in `list` (`installer` is the lane's own, or '' when it is not known: any AIM installer's name then): a process of the installer's file name that runs from under the user's own app data (`local`: electron-updater keeps the installer it downloaded in a folder there) and is
 * not the lane's own copy of it. Compared as Windows does; a process whose path the system would not say is not one.
 */
export function updaterInstallersIn(list, { installer, local }) {
  const name = path.win32.basename(installer).toLowerCase();
  const own = installer === '' ? undefined : comparable(installer);
  const inside = `${comparable(local)}\\`;
  return list.filter((process) => {
    const named = installer === '' ? isInstallerName(process.name ?? '') : (process.name ?? '').toLowerCase() === name;
    if (!named || typeof process.path !== 'string') return false;
    const where = comparable(process.path);
    return where !== own && where.startsWith(inside);
  });
}

/** The programs the window watch looks at: the installer by its file name, the copy of the old uninstaller the installer runs (`old-uninstaller.exe`), NSIS's own copy of an uninstaller (`Au_.exe`) and `Uninstall AIM.exe` itself. */
export const watchedPrograms = (installer) => [path.win32.basename(installer), 'old-uninstaller.exe', 'Au_.exe', 'Uninstall AIM.exe'];

/** The script's arguments for the window watch: its mode, the programs, the result file, the file whose presence ends it and its own bound (`seconds`: the limit of the phase the watch is for). */
export function watchArgs({ installer, resultFile, stopFile, seconds = WATCH_SECONDS }) {
  return ['mode=watch', `exe=${watchedPrograms(installer).join(',')}`, `result=${resultFile}`, `stop=${stopFile}`, `seconds=${seconds}`];
}

/**
 * What is wrong with what the window watch saw: it must have run, and lasted to the end of the update (a silent run is proved by what the watch saw, so a watch that never ran, or died half-way, proves nothing: its first line
 * `watching`, its last line `unwatched` and a clean exit are all wanted), and no window of an installer showed. `ended` is how the watch's process ended (`{ exitCode, timedOut, couldNotRun, output }`: `couldNotRun` when its run failed outright, and `output` then says why), undefined when it could not be waited for;
 * `error` is the watch's own error line, when it wrote one.
 */
export function installerWindowProblems({ watching, unwatched, unwatchedAfter, shown, ended, error }) {
  const problems = [];
  if (watching === undefined) problems.push('the window watch did not run (its result has no watching line), so it is not known whether an installer window showed');
  else if (unwatched === 'limit') problems.push(`the window watch reached its own limit of ${unwatchedAfter} s before the update ended, so it is not known whether an installer window showed after that`);
  else if (unwatched !== undefined && unwatched !== 'stopped') problems.push(`the window watch ended in a way the check does not know: '${unwatched}'`);
  else if (unwatched === undefined) {
    const said = error === undefined ? '' : ` (the watch said: ${error})`;
    problems.push(`the window watch stopped before the update ended: its result has no unwatched line, so it is not known whether an installer window showed after its last line${said}`);
  }
  if (ended === undefined) problems.push('the window watch was not waited for to its end, so its result is not known to be whole');
  else if (ended.couldNotRun === true) problems.push(`the window watch could not be run or waited for: ${ended.output === '' ? 'no reason was given' : ended.output}`);
  else if (ended.timedOut) problems.push('the window watch did not finish within its bound');
  else if (ended.exitCode !== 0) problems.push(`the window watch exited ${ended.exitCode}`);
  for (const window of shown) problems.push(`an installer window showed: ${window.exe} (class ${window.className}, '${window.title}')`);
  return problems;
}

/** A value of the registry in a sentence: the text in quotes, or that it is not there. */
const valueWords = (value) => (value === undefined ? 'not there' : `\`${value}\``);

/** The record's bytes in a sentence: the text between quotes, or that it is not there. */
const recordWords = (bytes) => (bytes === undefined ? 'nothing' : JSON.stringify(bytes.toString('latin1')));

/** What is wrong with the record against what it was before the update: the same bytes (an update does not write another record than the one the install made). */
export function recordKeptProblems(before, after) {
  const same = before === undefined || after === undefined ? before === after : before.equals(after);
  if (same) return [];
  return [`${RECORD_NAME} is not as it was before the update: it held ${recordWords(before)}, it holds ${recordWords(after)}`];
}

/** What is wrong with the record and the tools' folders after the update: the record's bytes as they were (`before`) and right for the tools left out (`leftOut`), and each of `ids` there or not by it. */
function keptRecordProblems(before, after, { leftOut, ids }) {
  return [...recordKeptProblems(before.record, after.record), ...recordProblems(after.record, leftOut), ...toolFolderProblems(after.present, leftOut, ids)];
}

/** What is wrong with the Run value and the approval after the update: each must be byte for byte as it was (the approval without regard to the case of the hexadecimal). */
function keptStartEntryProblems(before, after) {
  const problems = [];
  if (before.run !== after.run) problems.push(`the Run value ${ENTRY_NAME} changed: it was ${valueWords(before.run)}, it is ${valueWords(after.run)}`);
  if ((before.approved ?? '').toLowerCase() !== (after.approved ?? '').toLowerCase()) problems.push(`the StartupApproved value ${ENTRY_NAME} changed: it was ${before.approved ?? 'not there'}, it is ${after.approved ?? 'not there'}`);
  return problems;
}

/**
 * What is wrong with the choices after the update (`before` and `after` are `{ record, present, shortcut, run, approved }`: the record's bytes, the ids whose folder is there, whether the desktop shortcut is there, the Run value's
 * data and the approval's): the record still leaves `leftOut` out and its folder is absent, the shortcut (`link`) is there, the Run value and the approval are as they were.
 */
export function keptChoicesProblems(before, after, { leftOut, ids, link }) {
  return [...keptRecordProblems(before, after, { leftOut, ids }), ...shortcutProblems(link, after.shortcut, true), ...keptStartEntryProblems(before, after)];
}

/**
 * That the install ran, as one failure naming what could not be shown: every unchanged fact above would also hold if nothing had been installed. `installerSeen` and `installerEnded`: the updater's installer was seen
 * running and then gone; `installingSaid`: AIM's log says it is installing `next`; `recordWrittenAt` and `since`: the time the record was written (undefined: it is not there) and the time the update began, in milliseconds
 * (every install writes the record again; the files' own times are the archive's, and prove nothing).
 */
export function installRanProblems({ installerSeen, installerEnded, installingSaid, recordWrittenAt, since, next }) {
  const reasons = [];
  if (!installerSeen) reasons.push("the installer was never seen running from the updater's cache folder");
  else if (!installerEnded) reasons.push(`the installer was still running at the bound of ${BOUNDS.updateInstall} s`);
  if (!installingSaid) reasons.push(`AIM's shell log has no 'aim: update: installing ${next}' line`);
  if (recordWrittenAt === undefined) reasons.push(`${RECORD_NAME} is not there`);
  else if (recordWrittenAt <= since) reasons.push(`${RECORD_NAME} was not written after the update began`);
  return reasons.length === 0 ? [] : [`the install did not run: ${reasons.join('; ')}`];
}

// ── the bounds: what each wait may take, and the stage's bound they must fit in ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The bounds, in seconds: every wait the check makes, in one table. An install extracts about 1.1 GB in 11,000 files on two cores with a virus scanner reading each; the upgrade first runs the old
 * version's uninstaller (the same files, going). Every wait that was measured on the Windows desktop agent has twice the largest whole time measured, up to the next ten seconds. The largest time and a third, the rule the first build's times were given, left too little room: the slowest build's three driven installs took
 * 500.3, 583.2 and 583.5 s, against bounds then of 670 and 770 s, on a quiet host. An install is the agent's two cores at work for ten minutes, so anything else that runs there stretches it, and a bound here only has to catch an installer that hangs, which twice the largest time still does.
 * A whole new-install drive took 436.5 to 500.3 s, so the new install has 1010 s; the installer an update starts took 518.5 to 600.8 s, so an install of the update has 1210 s, and the upgrade (the same work, the old version's uninstaller first; its drives took 475.0 to 583.5 s) the same; AIM's first start has 3 minutes (a
 * bound that was not measured). `reads` is the allowance for the registry, file and process-list calls of one phase (each of them is bounded by its own timeout, a minute or two, and takes milliseconds when it works);
 * `tail` the last list of the processes and the elevation read after a watched run (each bounded by a minute). `installerEnd` is how long an installer's own process may outlive its window, or another installer
 * may run before the upgrade starts, or the uninstaller's own copy may run: each is waited for at most this long, and a process of the check's still there at the bound is a problem and is ended.
 * The silent update's waits, each from the one before: `updateReady` is how long AIM, started with the feed, may take to start, check the feed, download the installer (the feed is on this computer) and say its update is ready. It took 26.8 s to 59.1 s, and in one build the download was at 90 % when a bound of 60 s ended (the start had taken about 26 s): 120 s; `updateStop` how
 * long it may take to stop by itself after that (7.2 s to 29.3 s: 60 s); `updateAppear` how long the installer it starts may take to appear (it was seen at the same look that saw AIM end: the 15 s an appearance has after an install); `updateInstall` how long that silent install may take (the same work as the driven upgrade, which has
 * the same bound); `updateSettle` how long nothing may start AIM again (the restart update: nothing but the one AIM); `restartAppear` how long the AIM that the restart update's installer starts may take to appear once the installer has ended (it was there 1.5 s after: 15 s); `watchMargin` how much longer than the update's waits the watch may run before its own limit (`WATCH_SECONDS`) ends it.
 * `pageGet` cuts one look at the restarted AIM's page (`/api/health`); the restart update looks again every 2 s for `firstStart` (the first start's bound: the page of a fresh start is the same wait), so the last look may end `pageGet` after it.
 */
export const BOUNDS = Object.freeze({
  refusal: 120,
  pageWait: 120,
  controlWait: 10,
  closeWait: 90,
  driveSlack: 60,
  installerEnd: 120,
  newInstall: 1010,
  upgradeInstall: 1210,
  appear: 15,
  firstStart: 180,
  pageGet: 10,
  quit: 120,
  quitSettle: 30,
  uninstall: 360,
  close: 60,
  cleanupUninstall: 300,
  dump: 60,
  tail: 120,
  reads: 60,
  watchEvery: 15,
  poll: 5,
  updateReady: 120,
  updateStop: 60,
  updateAppear: 15,
  updateInstall: 1210,
  updateSettle: 20,
  restartAppear: 15,
  watchMargin: 120,
});

/**
 * The window watch's own limit, in seconds, for the silent update: every wait of the update and a margin (`watchMargin`). The stop file is written when the update's waits are over, so a run that keeps its bounds never reaches it; the margin is for what
 * happens between the watch's start and the end of the waits and is in none of them: the feed's and AIM's start before the first wait, each poll that overshoots the wait it ends, and a slow process list. A watch that does reach
 * the limit says so (`unwatched limit`) and the check fails on it. The margin is in no phase's bound, because the watch is told to stop at the end of the waits, so it costs the check no time.
 */
export const WATCH_SECONDS = BOUNDS.updateReady + BOUNDS.updateStop + BOUNDS.updateAppear + BOUNDS.updateInstall + BOUNDS.updateSettle + BOUNDS.watchMargin;

/** The restart update's watch limit: the same, and the wait for AIM to come back (`restartAppear`), which the silent update never spends. Each phase's watch has its own limit, so each phase counts what its own watch can take. */
export const RESTART_WATCH_SECONDS = WATCH_SECONDS + BOUNDS.restartAppear;

/**
 * The most the end of an update can wait for its window watch after the waits: the watch's own run is bounded by its limit and a minute (`close`), and the waits take at most its limit less the margin (in each phase, with its own limit), so what is left is the margin and the minute. The watch is told to stop
 * when the waits are over and ends within seconds; this is the bound a watch that does not (it hangs, or the stop file is never seen) can take.
 */
export const WATCH_END_SECONDS = BOUNDS.watchMargin + BOUNDS.close;

/** The most one drive of the installer takes: the script waits for the components page (by its controls), then for the tree's lines to come, then for the install and the Finish page, then for the window to close; plus slack. */
export const driveSeconds = (installWait) => BOUNDS.pageWait + installWait + BOUNDS.controlWait + BOUNDS.closeWait + BOUNDS.driveSlack;

/** The removal of what is left of an install: AIM asked to quit, its uninstaller (one bound for the run and the wait for its work) and the reads. */
const REMOVE_SECONDS = BOUNDS.quit + BOUNDS.cleanupUninstall + BOUNDS.reads;

/**
 * The worst case of each phase, from the table above: every wait of it taken to its bound. The installer's windows are dumped once per drive (a problem of the steps after the first drive, then the stop or the problem after the second): the dumps are counted in `newInstall`, `silentUpdate` and `cleanup`.
 * Each drive is followed by one wait for its installer's process to end (`installerEnd`); the new install, the upgrade and the uninstall are each also preceded by one wait for any other AIM installer to end, and the uninstall followed by one for the uninstaller's own copy.
 */
export const PHASE_SECONDS = Object.freeze({
  before: REMOVE_SECONDS + BOUNDS.reads,
  refusal: BOUNDS.refusal + BOUNDS.tail + BOUNDS.reads,
  newInstall: BOUNDS.installerEnd + driveSeconds(BOUNDS.newInstall) + BOUNDS.installerEnd + BOUNDS.tail + BOUNDS.appear + BOUNDS.firstStart + BOUNDS.quit + BOUNDS.quitSettle + BOUNDS.dump + BOUNDS.reads,
  upgrade: BOUNDS.installerEnd + driveSeconds(BOUNDS.upgradeInstall) + BOUNDS.installerEnd + BOUNDS.tail + BOUNDS.poll + BOUNDS.reads,
  // another installer to end first, the set-up drive and the end of its installer, the three reads of the set-up (the files, the start entry, the choices recorded), the update's five waits, the watch's stop, the reads that judge it and one dump
  silentUpdate:
    BOUNDS.installerEnd + driveSeconds(BOUNDS.upgradeInstall) + BOUNDS.installerEnd + BOUNDS.tail + 3 * BOUNDS.reads + BOUNDS.updateReady + BOUNDS.updateStop + BOUNDS.updateAppear + BOUNDS.updateInstall + BOUNDS.updateSettle + WATCH_END_SECONDS + BOUNDS.reads + BOUNDS.dump,
  // another installer to end, the read of the choices, the update's waits (the five, and AIM's return), the end of the watch, the reads that judge it (the choices, the version, the install's proof), one dump and the quit
  restartUpdate:
    BOUNDS.installerEnd + BOUNDS.reads + BOUNDS.updateReady + BOUNDS.updateStop + BOUNDS.updateAppear + BOUNDS.updateInstall + BOUNDS.restartAppear + BOUNDS.updateSettle + WATCH_END_SECONDS + 3 * BOUNDS.reads + BOUNDS.dump + BOUNDS.firstStart + BOUNDS.pageGet + BOUNDS.quit + BOUNDS.quitSettle,
  uninstall: BOUNDS.installerEnd + BOUNDS.uninstall + BOUNDS.installerEnd + BOUNDS.reads,
  cleanup: BOUNDS.close + REMOVE_SECONDS + BOUNDS.dump + BOUNDS.reads,
});

/** The most the check can take: every phase to its bound. */
export const WORST_CASE_SECONDS = Object.values(PHASE_SECONDS).reduce((sum, seconds) => sum + seconds, 0);
/** The most `--clean` can take: the windows closed and the removal of an install. */
export const CLEAN_WORST_SECONDS = BOUNDS.close + REMOVE_SECONDS + BOUNDS.reads;

/** A stage's bound in minutes: its worst case and a minute, up to a whole minute. */
const stageMinutes = (seconds) => Math.ceil((seconds + 60) / 60);
/** The Jenkinsfile stage's bound for the check (scripts/jenkinsfile.test.mjs requires the stage to have it) and for `--clean`. */
export const INSTALL_CHECK_MINUTES = stageMinutes(WORST_CASE_SECONDS);
export const CLEAN_MINUTES = stageMinutes(CLEAN_WORST_SECONDS);

// ── the run ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const win32 = path.win32;
const SETTINGS_NAME = 'desktop.json';
const TOOLS_PLATFORM = 'win32-x64';
const UNINSTALL_ARGS = ['/currentuser', '/S'];
/** Is `name` an installer's file name, `AIM-<version>-win-x64-setup.exe`? For a clean-up that does not know which installer ran. */
const SETUP_TAIL = '-win-x64-setup.exe';
const isInstallerName = (name) => {
  const lowered = name.toLowerCase();
  const parts = lowered.slice(4, -SETUP_TAIL.length).split('.');
  return lowered.startsWith('aim-') && lowered.endsWith(SETUP_TAIL) && parts.length === 3 && parts.every((part) => part !== '' && [...part].every((char) => char >= '0' && char <= '9'));
};
const ALL_USERS_ARGS = ['/allusers', '/S'];

/** What a step found wrong: it is recorded under its step's name and the check goes on (every problem is listed at the end). */
class CheckFailure extends Error {}

/** What the check cannot go on after safely (the installer cannot be driven, what an earlier check left cannot be removed): it stops, the clean-up runs, and every problem recorded so far is listed with it. */
class Fatal extends CheckFailure {}

/** The run's state: the paths, what it noted at the start (for the clean-up) and how to say a line. */
export function makeContext(deps) {
  const program = programFolderOf(deps.env);
  const tools = win32.join(program, 'resources', 'aim', 'tools', TOOLS_PLATFORM);
  const data = dataFolderOf(deps.env);
  return {
    deps,
    paths: { program, exe: win32.join(program, 'AIM.exe'), uninstaller: win32.join(program, 'Uninstall AIM.exe'), tools, record: win32.join(tools, RECORD_NAME), data, settings: win32.join(data, SETTINGS_NAME) },
    installerName: win32.basename(deps.installer),
    optionalIds: deps.expected.optional.map((tool) => tool.id),
    say: (line) => deps.log(`install check: ${line}`),
    step: 'setup',
    dataBefore: undefined,
    settingsBefore: undefined,
    lastDrive: undefined,
    recorded: [],
    dumped: false,
    held: [],
    stopped: false,
    logTailed: false,
  };
}

/** Records `message` as a problem of `step` and says so; the first one, when no window dump was written yet, also dumps the installer's and AIM's windows (they are open now). */
async function recordProblem(ctx, step, message, dump = true) {
  ctx.recorded.push({ step, message });
  ctx.say(`PROBLEM at step '${step}': ${message}`);
  if (dump && !ctx.dumped) {
    ctx.dumped = true;
    await dumpWindows(ctx);
  }
}

/** Runs `body` as the step `name`: what it finds wrong (a CheckFailure) is recorded under that name and the check goes on; a Fatal, or any other error, stops it. */
async function inStep(ctx, name, body) {
  ctx.step = name;
  try {
    return await body();
  } catch (error) {
    if (!(error instanceof CheckFailure) || error instanceof Fatal) throw error;
    await recordProblem(ctx, name, error.message);
    return undefined;
  }
}

/** Throws the problems as one failure when there are any (a Fatal when `Failure` says so), or says `okLine`. */
function judged(ctx, problems, okLine, Failure = CheckFailure) {
  if (problems.length > 0) throw new Failure(problems.join('; '));
  ctx.say(okLine);
}

/** Waits (in the run's own clock) until `done()` is true, asking every `everyS` seconds, for at most `seconds`; answers whether it became true. */
async function waitUntil(ctx, seconds, everyS, done) {
  const { now, sleep } = ctx.deps;
  const until = now() + seconds * 1000;
  for (;;) {
    if (await done()) return true; // NOSONAR S9382: one look after another, a pause between
    if (now() >= until) return false;
    await sleep(everyS * 1000); // NOSONAR S9382: the pause between two looks
  }
}

async function startEntryOf(ctx) {
  const { registry } = ctx.deps;
  return {
    run: valueIn(await registry.query(RUN_KEY), RUN_KEY, ENTRY_NAME)?.data,
    approved: valueIn(await registry.query(APPROVED_KEY), APPROVED_KEY, ENTRY_NAME)?.data,
  };
}

/** The desktop shortcut's path (looked up once: the registry's desktop folder, else the profile's), or undefined when the desktop folder is not known. */
async function desktopLinkOf(ctx) {
  if (!('desktopLink' in ctx)) ctx.desktopLink = desktopLinkIn(await ctx.deps.registry.query(SHELL_FOLDERS_KEY), ctx.deps.env);
  return ctx.desktopLink;
}

/** What is installed now: the program folder, the desktop shortcut, the user's AIM entries and the machine's (`reg` of the three keys), the start entry. */
async function installFacts(ctx) {
  const { fs, registry } = ctx.deps;
  const desktopLink = await desktopLinkOf(ctx);
  const userEntries = aimUninstallEntries(await registry.query(UNINSTALL_KEY, true), ctx.paths.program);
  const machineEntries = [];
  for (const key of MACHINE_UNINSTALL_KEYS) machineEntries.push(...aimUninstallEntries(await registry.query(key, true), ctx.paths.program)); // NOSONAR S9382: two keys, one after the other
  return { programFolderExists: await fs.exists(ctx.paths.program), desktopLink, desktopLinkExists: desktopLink !== undefined && (await fs.exists(desktopLink)), userEntries, machineEntries, startEntry: await startEntryOf(ctx) };
}

/** What `installFacts` found as sentences, for the refusal's check that nothing was installed. */
function installedWords(facts) {
  return [...leftoversBefore(facts), ...facts.machineEntries.map((entry) => `the uninstall entry ${entry.key} is there`)];
}

/** Ends each process of `list` and says so; `why` is what the log says about it. Answers the processes it ended and the ones it could not (`{ ended, failed }`). */
async function endProcesses(ctx, tag, list, why) {
  const result = { ended: [], failed: [] };
  for (const process of list) {
    try {
      await ctx.deps.processes.end(process.pid); // NOSONAR S9382: each process in turn
      ctx.say(`${tag}: ended ${process.name} pid ${process.pid} (${why})`);
      result.ended.push(process);
    } catch (error) {
      ctx.say(`${tag}: could not end ${process.name} pid ${process.pid} (${error.message})`);
      result.failed.push(process);
    }
  }
  return result;
}

/** The processes running from the program folder now. */
async function aimProcesses(ctx) {
  return processesIn(await ctx.deps.processes.list(), ctx.paths.program);
}

/** The sentences for each window of the check's own programs that is open now (the installer, AIM, the UAC prompt, a system dialog), to read when a step failed. */
async function sayOpenWindows(ctx) {
  let windows;
  try {
    windows = await ctx.deps.windows();
  } catch (error) {
    ctx.say(`the open windows could not be listed (${error.message})`);
    return;
  }
  const own = new Set([ctx.installerName.toLowerCase(), 'aim.exe', 'consent.exe', 'uninstall aim.exe']);
  for (const window of windows) {
    const mine = own.has((window.name ?? '').toLowerCase()) || (window.className ?? '').toLowerCase() === 'shell_systemdialog' || /\bAIM\b/.test(window.title ?? '');
    if (mine) ctx.say(`open window: '${window.title}' (${window.name ?? 'a program'} pid ${window.pid}, class ${window.className})`);
  }
}

/** The seconds left until `until` (a time of the run's clock in milliseconds), never below 0. */
const remainingSeconds = (deps, until) => Math.max(0, Math.ceil((until - deps.now()) / 1000));

/** A function that runs a step of a clean-up and keeps what it throws in `problems`, as a sentence, instead of throwing: one step failing must not stop the rest. */
function attempting(problems) {
  return async (what, body) => {
    try {
      await body();
    } catch (error) {
      problems.push(`${what} (${error.message})`);
    }
  };
}

/** Removes what is left of an install: AIM's processes, the install (by its own uninstaller, then by hand), its uninstall entries and the start entry. `tag` is the log's. Answers the problems it could not solve. */
async function removeInstall(ctx, tag) {
  const { deps, paths } = ctx;
  const problems = [];
  const attempt = attempting(problems);
  await attempt('AIM could not be asked to quit', async () => {
    if ((await aimProcesses(ctx)).length > 0 && (await deps.fs.exists(paths.exe))) {
      const quit = await deps.run(paths.exe, ['--quit'], { timeoutMs: BOUNDS.quit * 1000 });
      ctx.say(`${tag}: AIM.exe --quit ${quitWords(quit)}`);
    }
  });
  await attempt('AIM\'s processes could not be ended', async () => endProcesses(ctx, tag, await aimProcesses(ctx), 'left running from the install folder, started by the check'));
  await attempt('the uninstaller could not be run', async () => {
    if (!(await deps.fs.exists(paths.uninstaller))) return;
    const until = deps.now() + BOUNDS.cleanupUninstall * 1000;
    await deps.run(paths.uninstaller, UNINSTALL_ARGS, { timeoutMs: BOUNDS.cleanupUninstall * 1000 });
    const gone = await waitUntil(ctx, remainingSeconds(deps, until), BOUNDS.poll, async () => !(await deps.fs.exists(paths.program)));
    ctx.say(`${tag}: uninstalled AIM with its own uninstaller${gone ? '' : ' (the program folder was still there at the bound)'}`);
    if (!gone) await endProcesses(ctx, tag, uninstallerCopiesOfInstall(await deps.processes.list(), tempFolderOf(deps), paths.program), "the uninstaller's own copy, still running at the bound");
  });
  await attempt('the program folder could not be removed', async () => {
    if (await deps.fs.exists(paths.program)) {
      await deps.fs.remove(paths.program);
      ctx.say(`${tag}: removed the program folder by hand`);
    }
  });
  await attempt('the Start menu link could not be removed', async () => {
    const link = startMenuLinkOf(deps.env);
    if (link !== undefined && (await deps.fs.exists(link))) {
      await deps.fs.remove(link);
      ctx.say(`${tag}: removed the Start menu link`);
    }
  });
  await attempt('the desktop shortcut could not be removed', async () => {
    const link = await desktopLinkOf(ctx);
    if (link !== undefined && (await deps.fs.exists(link))) {
      await deps.fs.remove(link);
      ctx.say(`${tag}: removed the desktop shortcut`);
    }
  });
  await attempt('the uninstall entry could not be removed', async () => {
    for (const entry of aimUninstallEntries(await deps.registry.query(UNINSTALL_KEY, true), paths.program)) {
      await deps.registry.deleteKey(entry.key); // NOSONAR S9382: each key in turn
      if (entry.here) await deps.registry.deleteKey(`${SOFTWARE_KEY}${path.win32.sep}${entry.keyName}`); // NOSONAR S9382: the software key only of an entry that names the agent's own program folder
      ctx.say(`${tag}: removed the uninstall entry ${entry.key}`);
    }
  });
  await attempt('the start entry could not be removed', async () => {
    const entry = await startEntryOf(ctx);
    for (const [key, value] of [[RUN_KEY, entry.run], [APPROVED_KEY, entry.approved]]) {
      if (value === undefined) continue;
      await deps.registry.deleteValue(key, ENTRY_NAME); // NOSONAR S9382: two values in turn
      ctx.say(`${tag}: removed the ${key === RUN_KEY ? 'Run' : 'StartupApproved'} value ${ENTRY_NAME}`);
    }
  });
  return problems;
}

/** Step 1: nothing of AIM is installed for the agent's user. What an earlier failed check left is removed, and said. */
async function before(ctx) {
  const { deps, paths } = ctx;
  ctx.dataBefore = await deps.fs.list(paths.data);
  ctx.settingsBefore = (await deps.fs.read(paths.settings))?.toString('utf8');
  await deps.state.write({ installer: deps.installer, dataBefore: ctx.dataBefore });
  const facts = await installFacts(ctx);
  if (facts.machineEntries.length > 0) throw new Fatal(`an AIM uninstall entry is under HKLM (${facts.machineEntries.map((entry) => entry.key).join(', ')}): this user cannot remove it`);
  const strays = await aimProcesses(ctx);
  const left = [...leftoversBefore(facts), ...strays.map((process) => `${process.name} pid ${process.pid} is running from the program folder`)];
  if (ctx.dataBefore !== null && left.length > 0) left.push(`the data folder (${paths.data}) is there`);
  if (left.length === 0) {
    ctx.say(`before: no AIM installed for this user (no program folder, no uninstall entry, no start entry, no AIM process); the data folder ${ctx.dataBefore === null ? 'does not exist' : 'existed before: only what the check made is removed'}`);
    return;
  }
  for (const sentence of left) ctx.say(`before: left from an earlier check, removed: ${sentence}`);
  const problems = await removeInstall(ctx, 'before');
  if (ctx.dataBefore !== null) {
    await deps.fs.remove(paths.data);
    ctx.dataBefore = null;
    ctx.settingsBefore = undefined;
    await deps.state.write({ installer: deps.installer, dataBefore: null });
  }
  const after = await installFacts(ctx);
  judged(ctx, [...problems, ...installedWords(after)], 'before: what an earlier check left is gone', Fatal);
}

/** Runs a program to its end under a watch of the process list (consent.exe, the installer's token); answers `{ run, facts }`. */
async function watched(ctx, task) {
  const { deps } = ctx;
  const watch = createWatch({ listProcesses: deps.processes.list, elevationOf: deps.processes.elevationOf, installerPath: deps.installer });
  const run = await watchWhile(task, { sample: watch.sample, sleep: deps.sleep, intervalMs: deps.sampleMs ?? BOUNDS.watchEvery * 1000 });
  await watch.sample();
  const facts = watch.facts();
  for (const note of facts.notes ?? []) ctx.say(`watch: ${note}`);
  return { run, facts };
}

/** What the sampler saw of the refused installer, in words: only what was observed (a run of under a second ends before the process list is read). */
function refusalObserved(facts) {
  if (!facts.elevation.seen) return ' and nothing was installed (it ended before the process list was read: consent.exe and elevation were not observed)';
  const token = facts.elevation.elevated === false ? 'it was not elevated' : 'its elevation could not be read';
  return `, nothing was installed, the installer was seen: no consent.exe came up and ${token}`;
}

/** Step 2: the installer with /allusers /S refuses, with no elevation, and installs nothing. */
async function refusal(ctx) {
  const { deps } = ctx;
  const { run, facts } = await watched(ctx, deps.run(deps.installer, ALL_USERS_ARGS, { timeoutMs: BOUNDS.refusal * 1000 }));
  const installed = installedWords(await installFacts(ctx));
  judged(ctx, refusalProblems({ exitCode: run.exitCode, timedOut: run.timedOut, consentSeen: facts.consentSeen, elevation: facts.elevation, installed }), `refusal: /allusers /S exited ${run.exitCode}${refusalObserved(facts)}`, Fatal);
}

/** What the log calls a drive: `new install`, `upgrade` or `silentUpdate` (the set-up of the silent update). */
const labelOf = (drive) => ({ new: 'new install', upgrade: 'upgrade', silentUpdate: 'silentUpdate' })[drive.kind];
/** How a run of a program ended, in words: `exited 0` or `did not finish`. */
const quitWords = (run) => (run.timedOut ? 'did not finish' : `exited ${run.exitCode}`);
const boxesWords = (boxes) => boxes.map((box) => `'${box.text}' ${tickedWord(box.checked)}`).join(', ');
const wordsOf = (line) => `${line.text} [${stateWords(line.image)}]`;
const tickedWord = (flag) => (flag ? 'ticked' : 'unticked');

/** The processes of `list` that are the installer a drive started: the pid the drive script was given AND the installer's own program (a pid is reused, a path is not the same program). */
export const driveInstallerIn = (list, pid, installer) => list.filter((process) => process.pid === pid && (process.path ?? '').toLowerCase() === installer.toLowerCase());

/** Ends the installer a stopped drive started, by the pid the drive script was given and only if that process is the installer's program: nothing else is touched. */
async function endDriveInstaller(ctx, result) {
  if (!Number.isInteger(result.pid)) return;
  try {
    const mine = driveInstallerIn(await ctx.deps.processes.list(), result.pid, ctx.deps.installer);
    await endProcesses(ctx, 'drive', mine, 'the installer this drive started, still open');
  } catch (error) {
    ctx.say(`drive: the installer of the drive could not be ended (${error.message})`);
  }
}

/** Seconds from `from` to now (the run's clock), with one decimal. */
const secondsSince = (deps, from) => ((deps.now() - from) / 1000).toFixed(1);

/**
 * Looks (`find` answers the processes of interest) every second, for at most `BOUNDS.installerEnd` seconds, until none is left: `{ ended, alive, readError, looks }`, `alive` what the last look found. A look that fails
 * (the process list could not be read) counts as "not known to have ended" and is told in `readError`; it is never thrown. `looks` says when, on the run's clock, the first look began and ended (`first`), the last
 * look that still found something began (`lastAliveStart`) and the first look that found nothing ended (`firstGoneEnd`): a process list takes a while on the lane, so a time of an end is only known between two of them.
 */
async function waitForNone(ctx, find) {
  const { deps } = ctx;
  let alive = [];
  let readError;
  const looks = { first: undefined, lastAliveStart: undefined, firstGoneEnd: undefined };
  const ended = await waitUntil(ctx, BOUNDS.installerEnd, 1, async () => {
    const start = deps.now();
    try {
      alive = await find();
      readError = undefined;
    } catch (error) {
      readError = error.message;
      return false;
    }
    const end = deps.now();
    looks.first ??= { start, end };
    if (alive.length > 0) looks.lastAliveStart = start;
    else looks.firstGoneEnd ??= end;
    return alive.length === 0;
  });
  return { ended, alive, readError, looks };
}

/** The AIM installers and uninstallers running now (`installersIn`, with this install's uninstaller and the temp folder). */
async function installersRunning(ctx) {
  return installersIn(await ctx.deps.processes.list(), { uninstaller: ctx.paths.uninstaller, temp: tempFolderOf(ctx.deps), program: ctx.paths.program });
}

/** The words for some processes: `name pid N`, joined with commas. */
const processWords = (list) => list.map((process) => `${process.name} pid ${process.pid}`).join(', ');

/**
 * Before an installer starts (the new install, the upgrade, the uninstall): no installer or uninstaller of AIM runs. Any that does is named, waited for (the same bound as an installer's own end) and its end said; at the
 * bound the check stops (a Fatal), for it does not end a program it did not start, and an installer started beside a running one quits at once. A process list that cannot be read at the first look is a recorded
 * problem (a CheckFailure), said as such: it is not known whether another installer runs.
 */
async function noInstallerRuns(ctx, label) {
  const { deps } = ctx;
  let running;
  try {
    running = await installersRunning(ctx);
  } catch (error) {
    throw new CheckFailure(`it could not be told whether another AIM installer runs before the ${label} starts (the process list could not be read: ${error.message})`);
  }
  if (running.length === 0) {
    ctx.say(`${label}: no AIM installer or uninstaller is running`);
    return;
  }
  const words = processWords(running);
  const from = deps.now();
  ctx.say(`${label}: an AIM installer is running before the ${label} starts (${words}): waiting up to ${BOUNDS.installerEnd} s for it to end; the check did not start it and does not end it`);
  const { ended, alive, readError } = await waitForNone(ctx, () => installersRunning(ctx));
  if (!ended) {
    const read = readError === undefined ? '' : ` (the process list could not be read: ${readError})`;
    throw new Fatal(`${processWords(alive.length > 0 ? alive : running)} was still running ${secondsSince(deps, from)} s later${read}: the ${label} does not start beside another installer (it would quit at once, without a page)`);
  }
  ctx.say(`${label}: ${words} ended ${secondsSince(deps, from)} s later`);
}

/** The pids of the copies of this install's uninstaller that run now, or the reason the process list could not be read: `{ pids }` or `{ error }`. */
async function copySnapshot(ctx) {
  try {
    return { pids: new Set(uninstallerCopiesOfInstall(await ctx.deps.processes.list(), tempFolderOf(ctx.deps), ctx.paths.program).map((process) => process.pid)) };
  } catch (error) {
    return { error: error.message };
  }
}

/**
 * After the uninstaller returned: NSIS runs the real uninstall from a copy of itself in the temp folder, which goes on after the original is gone. A copy of THIS install (its command line carries
 * `_?=<the program folder>`; `Au_.exe` is every NSIS uninstaller's copy) that was not running before (`snapshot`, the pids then) is waited for, by its path (`~nsu*.tmp\Au_.exe` or `Un_*.exe`), for at most
 * `BOUNDS.installerEnd` seconds; one still there at the bound is a problem and is ended. A snapshot that could not be read (`error`) means no copy can be told from one that was running before: nothing is waited for or ended.
 */
async function waitForUninstallerCopy(ctx, snapshot, returnedAt) {
  const { deps } = ctx;
  if (snapshot.error !== undefined) {
    ctx.say(`uninstall: the process list could not be read before the uninstaller ran (${snapshot.error}): its own copy is not waited for, and nothing is ended`);
    return;
  }
  const known = snapshot.pids;
  const find = async () => uninstallerCopiesOfInstall(await deps.processes.list(), tempFolderOf(deps), ctx.paths.program).filter((process) => !known.has(process.pid));
  let first;
  try {
    first = await find();
  } catch (error) {
    ctx.say(`uninstall: the process list could not be read after the uninstaller returned (${error.message}): its own copy is not waited for, and nothing is ended`);
    return;
  }
  if (first.length === 0) {
    ctx.say(`uninstall: no copy of the uninstaller was running when the check looked, ${secondsSince(deps, returnedAt)} s after the uninstaller returned`);
    return;
  }
  const { ended, alive, readError } = await waitForNone(ctx, find);
  const after = secondsSince(deps, returnedAt);
  if (ended) {
    ctx.say(`uninstall: the uninstaller's own copy (${processWords(first)}) ended ${after} s after the uninstaller returned`);
    return;
  }
  // at the bound: one more read, and only a process that is in it, with the pid of the last look, the copy's path and this install's `_?=`, is ended (a pid last seen long ago may belong to another program now)
  // the copies last seen: those of the last look that found some, else those of the look before the wait (every look inside the wait may have failed)
  const seen = alive.length > 0 ? alive : first;
  let toEnd = [];
  let lastError;
  try {
    toEnd = (await find()).filter((process) => seen.some((was) => was.pid === process.pid));
  } catch (error) {
    lastError = error.message;
  }
  const result = lastError === undefined ? await endProcesses(ctx, 'uninstall', toEnd, "the uninstaller's own copy, still running at the bound") : { ended: [], failed: [] };
  let what;
  if (lastError !== undefined) what = `the last read of the process list failed (${lastError}), so nothing is known of it and nothing is ended`;
  else if (toEnd.length === 0) what = 'it had ended by the last read, and nothing is ended';
  else if (result.failed.length > 0) what = `it was found at the last read and could not be ended (${processWords(result.failed)})`;
  else what = 'it was found at the last read and was ended by its pid and path';
  const read = readError === undefined ? '' : ` (the last look inside the wait failed: ${readError})`;
  await recordProblem(ctx, "uninstall: the uninstaller's own copy", `the uninstaller's own copy (${processWords(seen)}) was last seen running before the bound of ${BOUNDS.installerEnd} s, ${after} s after the uninstaller returned${read}: ${what}`, false);
}

/**
 * The processes of `list` with the drive's pid and the installer's file name whose program path the system would not say (`path` null): they may be the installer, and cannot be tied to it by path, so they count as
 * still running when the end is waited for, and are never ended.
 */
export const unreadableInstallerIn = (list, pid, installer) => list.filter((process) => process.pid === pid && process.path === null && (process.name ?? '').toLowerCase() === path.win32.basename(installer).toLowerCase());

/** The seconds, with one decimal, from `from` to `at` on the run's clock. */
const secondsBetween = (from, at) => ((at - from) / 1000).toFixed(1);

/**
 * What the check says of the end of the installer's process, bracketed by what it looked at: `closedProc` is the drive script's own fact (1: the process still existed when the window closed, 0: it was gone, undefined:
 * not written), `looks` the times of the looks (`waitForNone`), `from` the moment the drive returned. A look takes a while on the lane (a process list, after the watch's last one), so an end is only known to be
 * between the start of the last look that found the process and the end of the first that did not.
 */
export function installerEndWords(kind, { closedProc, looks, from }) {
  const first = `${secondsBetween(from, looks.first.start)} to ${secondsBetween(from, looks.first.end)}`;
  if (closedProc === 0 && looks.lastAliveStart === undefined) {
    return `${kind}: the installer's process was already gone when its window closed (the check's first look, ${first} s after the drive returned, found nothing)`;
  }
  const when = looks.lastAliveStart === undefined ? `no later than ${secondsBetween(from, looks.firstGoneEnd)}` : `between ${secondsBetween(from, looks.lastAliveStart)} and ${secondsBetween(from, looks.firstGoneEnd)}`;
  const was = { 1: 'was still running when its window closed and ', 0: 'was gone when its window closed, was seen running again, and ' }[closedProc] ?? '';
  return `${kind}: the installer's process ${was}ended ${when} s after the drive returned (the first look took ${secondsBetween(looks.first.start, looks.first.end)} s)`;
}

/**
 * After a drive whose installer window closed: waits, for at most `BOUNDS.installerEnd` seconds, for the installer's own process (the pid the drive wrote and the installer's path; a process of that pid and
 * name whose path cannot be read counts as running) to end, and says when it did (`installerEndWords`; `driveEnded` is the time the drive script returned). A process still there at the bound is a problem; the list is
 * read once more, and only a process with the pid and the installer's exact path is ended: the next installer must not start beside it (an installer that finds another running exits at once, without a page).
 */
async function waitForInstallerEnd(ctx, kind, result, driveEnded) {
  const { deps } = ctx;
  if (!Number.isInteger(result.pid)) {
    ctx.say(`${kind}: the installer's process was not waited for: the drive wrote no pid`);
    return;
  }
  const running = async () => {
    const list = await deps.processes.list();
    return [...driveInstallerIn(list, result.pid, deps.installer), ...unreadableInstallerIn(list, result.pid, deps.installer)];
  };
  const { ended, readError, looks } = await waitForNone(ctx, running);
  if (ended) {
    ctx.say(installerEndWords(kind, { closedProc: result.closedProc, looks, from: driveEnded }));
    return;
  }
  // at the bound: a last look, so that nothing is ended by a pid last seen long ago
  let last = [];
  let lastError = readError;
  try {
    last = await running();
    lastError = undefined;
  } catch (error) {
    lastError = error.message;
  }
  const exact = driveInstallerIn(last, result.pid, deps.installer);
  const after = secondsSince(deps, driveEnded);
  let what;
  if (lastError !== undefined) what = `it could not be told whether the installer's process (pid ${result.pid}) had ended (the process list: ${lastError}); it may be still running, and nothing is ended`;
  else if (exact.length > 0) what = `the installer's process (${processWords(exact)}) was still running: it is ended by its pid and path, so that no later installer starts beside it`;
  else if (last.length > 0) what = `a process (${processWords(last)}) with the installer's name and pid was still running and its program path could not be read, so it cannot be tied to the installer by path and is not ended`;
  else what = `the installer's process (pid ${result.pid}) was still running at ${secondsBetween(driveEnded, looks.lastAliveStart ?? driveEnded)} s and had ended by the last look; nothing is ended`;
  await recordProblem(ctx, `${kind}: the installer's process`, `${what}; ${after} s after the drive returned, at the bound of ${BOUNDS.installerEnd} s`, false);
  await endProcesses(ctx, 'drive', exact, 'the installer this drive started, still running at the bound');
}

/** The words the drive script's note starts with when it wrote a window it did not know as it first saw it (scripts/install-check.ahk `CaptureUnknown`); a test compares it with the script. */
export const CAPTURE_NOTE = "a window of the installer's process that no page here knows";

/**
 * What the drive script wrote of the windows of no known page (its `dump` lines and its capture notes). When the drive recorded a problem or stopped they are printed in full at once (and are the windows' dump
 * of this drive). On a drive that went right ONE line says how many windows and each one's class and title, and the full lines are kept to be printed
 * if the drive or a later step recorded a problem (`sayHeldDumps`). The installer turns its own check of its file off (`CRCCheck off` in build/installer.nsh), so no "verifying installer" window is expected any more: one among
 * these lines most likely means that setting did not reach the compiled installer, and the silent update's window watch fails on it too; the lines are still said and not failed here, because the installer's own pages may also show a window no page here knows.
 */
function sayCaptured(ctx, kind, result) {
  const captureNotes = result.notes.filter((note) => note.startsWith(CAPTURE_NOTE));
  for (const note of result.notes.filter((one) => !captureNotes.includes(one))) ctx.say(`${kind}: ${note}`);
  if (result.problems.length > 0 || result.error !== undefined) {
    // a dump the script wrote for a problem or a stop is the windows' dump of this drive; a window it captured as it first saw it is not, and a later problem still dumps AIM's windows too
    if (result.dump.length > 0) ctx.dumped = true;
    for (const note of captureNotes) ctx.say(`${kind}: ${note}`);
    for (const line of result.dump) ctx.say(`drive dump: ${line}`);
    return;
  }
  const windows = result.dump.filter((line) => line.startsWith('window\t')).map((line) => line.split('\t'));
  if (windows.length === 0 && result.dump.length === 0) return;
  ctx.held.push({ kind, notes: captureNotes, dump: result.dump });
  const named = windows.map(([, , className, ...title]) => `${className} '${title.join('\t').trim()}'`).join('; ');
  ctx.say(`${kind}: the drive saw ${windows.length} window${windows.length === 1 ? '' : 's'} of no known page before its pages: ${named}`);
}

/** The full lines of the windows each drive captured on a good run, printed once the check found a problem (they were kept, not printed, so a green log stays short). */
function sayHeldDumps(ctx) {
  for (const { kind, notes, dump } of ctx.held) {
    ctx.say(`${kind}: the windows of no known page that drive saw before its pages, in full:`);
    for (const note of notes) ctx.say(`${kind}: ${note}`);
    for (const line of dump) ctx.say(`drive dump: ${line}`);
  }
}

/** Says what the drive script saw: its windows of no known page, its notes, the tree's raw facts, the components page's lines and descriptions, the tick, the Finish page's boxes. */
function sayDrive(ctx, drive, result) {
  const kind = labelOf(drive);
  sayCaptured(ctx, kind, result);
  for (const fact of result.treeInfo) ctx.say(`${kind}: tree fact: ${fact.replaceAll('\t', ', ')}`);
  const labels = result.tree.before.map((line) => line.text);
  ctx.say(`${kind}: the components page lists ${result.tree.before.length} lines: ${result.tree.before.map((line) => wordsOf(line)).join('; ')}`);
  for (const line of descriptionLines(result.descriptions, labels)) ctx.say(`${kind}: ${line}`);
  const how = result.how.map((entry) => `${entry.how} ${entry.detail}`).join(', ');
  const by = how === '' ? '' : ` (by ${how})`;
  const changed = drive.changes.map((change) => tickedWord(change.ticked) + ' ' + change.line).join(', ');
  ctx.say(`${kind}: ${changed}${by}; the lines now: ${result.tree.after.map((line) => wordsOf(line)).join('; ')}`);
  ctx.say(`${kind}: the Finish page opened with ${boxesWords(result.boxes.before)} and was left with ${boxesWords(result.boxes.after)}`);
}

/** Runs the drive script for `drive` and reads its result; says what the pages showed and answers `{ result, facts }`. A drive that failed throws with the script's own words. */
async function driveInstaller(ctx, drive) {
  const { deps } = ctx;
  const kind = labelOf(drive);
  const installWait = drive.kind === 'new' ? BOUNDS.newInstall : BOUNDS.upgradeInstall;
  const resultFile = win32.join(deps.workDir, `install-check-${drive.kind}.txt`);
  ctx.dumped = false;
  await deps.fs.remove(resultFile);
  const args = driveArgs(drive, { installer: deps.installer, resultFile, pageWait: BOUNDS.pageWait, installWait });
  const timeoutMs = driveSeconds(installWait) * 1000;
  // the drive script ends right after the installer's window closes: that moment is what "after its window closed" is counted from
  let driveEnded = deps.now();
  const { run, facts } = await watched(
    ctx,
    deps.runAhk(args, { timeoutMs }).then((ran) => {
      driveEnded = deps.now();
      return ran;
    }),
  );
  const result = parseDriveResult((await deps.fs.read(resultFile))?.toString('utf8'));
  ctx.lastDrive = result;
  sayDrive(ctx, drive, result);
  const scriptSaid = result.error === undefined ? '' : ` (${result.error})`;
  const said = (run.output ?? '').trim() === '' ? '' : `; ${ahkWords(run)}`;
  // what the script found wrong and went on from is recorded first, whether or not the drive then stopped
  // a drive that did not end well has no pages to judge: only what the script recorded is listed with its stop
  const stopped = run.timedOut || run.exitCode !== 0 || result.error !== undefined;
  const findings = stopped ? result.problems.map((problem) => `the drive script recorded: ${problem}`) : driveProblems(result, drive, deps.expected);
  const stop = result.error === undefined ? undefined : `the drive script stopped: ${result.error}`;
  for (const problem of findings) await recordProblem(ctx, `${kind}: the drive`, problem, false); // NOSONAR S9382: in order (the installer is gone: the script dumped its windows itself)
  // a drive that did not end well may have left its installer open: it is ended before any next step, by its exact pid (a second installer must never start beside it)
  if (stopped) await endDriveInstaller(ctx, result);
  if (run.timedOut) throw new Fatal(`the drive script did not finish within ${timeoutMs / 60_000} minutes${scriptSaid}${said}`);
  if (stop !== undefined) throw new Fatal(stop);
  if (run.exitCode !== 0) throw new Fatal(`the drive script exited ${run.exitCode} and wrote no error; ${ahkWords(run)}`);
  // the installer's own process ends before anything else runs: the next installer finds another one running by a mutex and quits at once, without a page
  await waitForInstallerEnd(ctx, kind, result, driveEnded);
  if (findings.length === 0) ctx.say(`${kind}: the pages showed what they should and the installer window closed ${result.closed} s after Finish`);
  return { result, facts };
}

/** The ids of the tools whose folder is in the tools folder now. */
async function presentTools(ctx) {
  const names = (await ctx.deps.fs.list(ctx.paths.tools)) ?? [];
  const lowered = new Set(names.map((name) => name.toLowerCase()));
  return ctx.optionalIds.filter((id) => lowered.has(id));
}

/** The files after an install: AIM.exe is there, and the tools' folders are as the record says. */
async function filesStep(ctx, drive) {
  if (!(await ctx.deps.fs.exists(ctx.paths.exe))) throw new CheckFailure(`${ctx.paths.exe} is not there`);
  const present = await presentTools(ctx);
  const leftOut = drive.leftOut.length > 0 ? ` (${drive.leftOut.join(', ')} left out)` : '';
  judged(ctx, toolFolderProblems(present, drive.leftOut, ctx.optionalIds), `${labelOf(drive)}: AIM.exe is there, the tools' folders are ${present.join(', ') || 'none'}${leftOut}`);
}

async function recordStep(ctx, drive) {
  const bytes = await ctx.deps.fs.read(ctx.paths.record);
  const words = drive.leftOut.length === 0 ? 'the comment line alone' : `the comment line and ${drive.leftOut.join(', ')}`;
  judged(ctx, recordProblems(bytes, drive.leftOut), `${labelOf(drive)}: the record holds ${words} (ASCII, no byte order mark, CRLF; ${bytes?.length} bytes)`);
}

async function startEntryStep(ctx, drive) {
  const entry = await startEntryOf(ctx);
  judged(ctx, startEntryProblems(entry, ctx.paths.exe, drive.startEntry), drive.startEntry === 'on' ? `${labelOf(drive)}: the start entry is on: Run \`${entry.run}\`, StartupApproved ${entry.approved}` : `${labelOf(drive)}: the start entry is gone (neither value is there)`);
}

async function perUserStep(ctx, drive, watchFacts) {
  const facts = await installFacts(ctx);
  judged(ctx, perUserProblems({ userEntries: facts.userEntries, machineEntries: facts.machineEntries, consentSeen: watchFacts.consentSeen, elevation: watchFacts.elevation }), `${labelOf(drive)}: per user: the uninstall entry is under HKCU (${facts.userEntries[0]?.keyName}), none under HKLM, no consent.exe, the installer was not elevated`);
  return facts;
}

async function sizeStep(ctx, drive) {
  const facts = await installFacts(ctx);
  const bytes = await ctx.deps.fs.sizeOf(ctx.paths.program);
  const stated = facts.userEntries[0]?.list.find((value) => value.name === 'EstimatedSize');
  judged(ctx, estimatedSizeProblems(stated, bytes), `${labelOf(drive)}: EstimatedSize ${stated?.data} (${stated === undefined ? '' : megabytes(Number.parseInt(stated.data, 16))} MB) is within ${SIZE_TOLERANCE * 100} percent of the program folder's ${(bytes / MEGABYTE).toFixed(1)} MB`);
}

/** The first start of AIM: its process appears (Run AIM goes through the shell), and its settings file says startAtSignIn is on within the bound; a file that was there before the check must have changed. */
async function firstStart(ctx) {
  const { deps, paths } = ctx;
  const appeared = await waitUntil(ctx, BOUNDS.appear, 1, async () => (await aimProcesses(ctx)).length > 0);
  if (!appeared) throw new CheckFailure(`AIM is not running: "Run AIM" did not start it within ${BOUNDS.appear} s`);
  const started = deps.now();
  let problems = [];
  const ok = await waitUntil(ctx, BOUNDS.firstStart, 2, async () => {
    const text = (await deps.fs.read(paths.settings))?.toString('utf8');
    problems = startedProblems(text);
    if (problems.length === 0 && ctx.settingsBefore !== undefined && text === ctx.settingsBefore) problems = ['desktop.json is the same as before the check: it is not the install\'s own write'];
    return problems.length === 0;
  });
  if (!ok) throw new CheckFailure(`${problems.join('; ')} within ${BOUNDS.firstStart} s of the first start`);
  const before = ctx.settingsBefore === undefined ? '' : ' (desktop.json was there before the check and changed)';
  ctx.say(`AIM started: desktop.json says "startAtSignIn": true ${Math.round((deps.now() - started) / 1000)} s after the installer finished${before}`);
}

/** AIM.exe --quit exits 0 and no AIM process is left (`label`: the phase it is said under, if any). */
async function quitStep(ctx, label) {
  const { deps, paths } = ctx;
  const quit = await deps.run(paths.exe, ['--quit'], { timeoutMs: BOUNDS.quit * 1000 });
  if (quit.timedOut || quit.exitCode !== 0) throw new CheckFailure(`AIM.exe --quit ${quitWords(quit)}, not 0`);
  const gone = await waitUntil(ctx, BOUNDS.quitSettle, 1, async () => (await aimProcesses(ctx)).length === 0);
  if (!gone) {
    const left = await aimProcesses(ctx);
    await endProcesses(ctx, 'AIM quit', left, 'still running after --quit, started by the check');
    const named = left.map((process) => `${process.name} pid ${process.pid}`).join(', ');
    throw new CheckFailure(`AIM was still running ${BOUNDS.quitSettle} s after --quit: ${named}`);
  }
  const where = label === undefined ? 'AIM quit' : `${label}: AIM quit`;
  ctx.say(`${where}: AIM.exe --quit exited 0 and no AIM process is left`);
}

/** What is wrong with the desktop shortcut: `exists` is whether the file `link` is there, `want` whether it should be. */
export function shortcutProblems(link, exists, want) {
  if (link === undefined) return ['the desktop folder is not known (no Desktop value under Shell Folders and no USERPROFILE), so the shortcut cannot be looked for'];
  if (want && !exists) return [`the desktop shortcut ${link} is not there`];
  if (!want && exists) return [`the desktop shortcut ${link} is there`];
  return [];
}

async function shortcutStep(ctx, drive) {
  const link = await desktopLinkOf(ctx);
  const exists = link !== undefined && (await ctx.deps.fs.exists(link));
  const words = drive.kind === 'upgrade' ? 'the shortcut the earlier install made is still there: an update keeps it' : 'the Desktop shortcut line was ticked, so the shortcut is there';
  judged(ctx, shortcutProblems(link, exists, drive.shortcut), `${labelOf(drive)}: ${words} (${link})`);
}

/** The path inside the zip of a tool's marker, as the packager's own zip and the build's putting back write it. */
export const zipMarkerOf = (id) => `resources/aim/tools/${TOOLS_PLATFORM}/${id}/${MARKER}`;

/** What is wrong with the zip's entries (`entries` the names of the markers and of the updater's file it holds, or null when the zip is not there): every optional tool in `ids` has its marker in it, and the updater's file is there. */
export function zipProblems(entries, ids, zipName = 'the zip') {
  if (entries === null || entries === undefined) return [`${zipName} is not there`];
  const held = new Set(entries.map((entry) => entry.replaceAll('\\', '/').toLowerCase()));
  const problems = ids.filter((id) => !held.has(zipMarkerOf(id).toLowerCase())).map((id) => `${zipName} does not hold ${zipMarkerOf(id)}: the tool ${id} was left out of the zip`);
  if (!held.has(ZIP_UPDATE_ENTRY)) problems.push(`${zipName} does not hold ${ZIP_UPDATE_ENTRY}: the updater of a copy made from the zip has no feed to read`);
  return problems;
}

/** Step 2b: the zip the build made holds every optional tool (the installer carries them as archives of their own; the zip is the whole app). */
async function zipStep(ctx) {
  const { deps } = ctx;
  if (deps.zipFile === undefined) return;
  const entries = await deps.zipEntries(deps.zipFile);
  const name = win32.basename(deps.zipFile);
  judged(ctx, zipProblems(entries, ctx.optionalIds, name), `zip: ${name} holds the marker of each of the ${ctx.optionalIds.length} optional tools (${ctx.optionalIds.join(', ')}) and ${ZIP_UPDATE_ENTRY}`);
}

/** Step 3: a new install, driven, then everything it should have done. */
async function newInstall(ctx) {
  const drive = DRIVES.new;
  await inStep(ctx, 'new install: no other installer runs', () => noInstallerRuns(ctx, 'new install'));
  const driven = await inStep(ctx, 'new install: the drive', () => driveInstaller(ctx, drive));
  if (driven === undefined) throw new Fatal('the drive of the new install gave no answer');
  const { facts } = driven;
  // a drive that went on past what it found wrong has installed: everything it should have done is looked at
  await inStep(ctx, 'new install: the files', () => filesStep(ctx, drive));
  await inStep(ctx, 'new install: the record', () => recordStep(ctx, drive));
  await inStep(ctx, 'new install: the desktop shortcut', () => shortcutStep(ctx, drive));
  await inStep(ctx, 'new install: the start entry', () => startEntryStep(ctx, drive));
  await inStep(ctx, 'new install: per user', () => perUserStep(ctx, drive, facts));
  await inStep(ctx, 'new install: EstimatedSize', () => sizeStep(ctx, drive));
  await inStep(ctx, 'new install: AIM started', () => firstStart(ctx));
  await inStep(ctx, 'new install: AIM quit', () => quitStep(ctx));
}

/** Step 4: the same installer again, over the install. */
async function upgrade(ctx) {
  const drive = DRIVES.upgrade;
  // no installer of AIM runs when the upgrade starts: a second one finds the first by its mutex and quits at once, without a page (a Fatal: nothing is started beside it)
  await inStep(ctx, 'upgrade: no other installer runs', () => noInstallerRuns(ctx, 'upgrade'));
  await inStep(ctx, 'upgrade: the drive', () => driveInstaller(ctx, drive));
  await inStep(ctx, 'upgrade: the files', () => filesStep(ctx, drive));
  await inStep(ctx, 'upgrade: the record', () => recordStep(ctx, drive));
  await inStep(ctx, 'upgrade: the desktop shortcut', () => shortcutStep(ctx, drive));
  await inStep(ctx, 'upgrade: the start entry', () => startEntryStep(ctx, drive));
  await inStep(ctx, 'upgrade: no AIM runs', async () => {
    await ctx.deps.sleep(BOUNDS.poll * 1000);
    const running = await aimProcesses(ctx);
    judged(ctx, running.map((process) => `${process.name} pid ${process.pid} is running from the program folder, Run AIM was unticked`), 'upgrade: no AIM process runs');
  });
}

// ── the silent update ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The update file the feed answers to: the installer's own platform, as the updater asks for it (the name is the release's: `artifactNames`). */
const updateFileOf = (ctx) => artifactNames(ctx.deps.version).updateWindows;

/** AIM's shell log, where the updater's lines are (`aim: update: ...`). */
const shellLogOf = (ctx) => win32.join(ctx.paths.data, ...SHELL_LOG.parts);

/** The text AIM's shell log has gained since `update.logOffset` (the log is kept across starts: only the lines of this one count). */
async function shellLogSince(ctx, update) {
  const bytes = await ctx.deps.fs.read(shellLogOf(ctx));
  return bytes === undefined ? '' : bytes.subarray(update.logOffset).toString('utf8');
}

/** The processes of `list` that are the installer the updater started; says so in `update` the first time one is seen. */
function noteUpdaterInstaller(ctx, update, list) {
  const found = updaterInstallersIn(list, { installer: ctx.deps.installer, local: localAppData(ctx.deps.env) });
  if (found.length > 0) update.installerSeen = true;
  return found;
}

/** The set-up is done: the Run value is on, and the approval is switched off the way Task Manager does. Answers what the update must keep. */
async function switchOffStartEntry(ctx) {
  const { deps } = ctx;
  const hex = taskManagerOff(deps.now());
  await deps.registry.setBinary(APPROVED_KEY, ENTRY_NAME, hex);
  const entry = await startEntryOf(ctx);
  const problems = [];
  if ((entry.approved ?? '').toLowerCase() !== hex.toLowerCase()) problems.push(`the StartupApproved value ${ENTRY_NAME} reads ${entry.approved ?? 'nothing'} after it was set to ${hex}`);
  if (entry.run === undefined) problems.push(`the Run value ${ENTRY_NAME} is not there`);
  judged(ctx, problems, `silentUpdate: the start entry is switched off as Task Manager does: StartupApproved ${hex} (Run \`${entry.run}\`)`);
  return choicesNow(ctx, entry);
}

/** What the update must keep, as it is now: the record's bytes, the tools' folders, whether the shortcut is there, the Run value and the approval. */
async function choicesNow(ctx, known) {
  const { deps, paths } = ctx;
  const entry = known ?? (await startEntryOf(ctx));
  const link = await desktopLinkOf(ctx);
  return { record: await deps.fs.read(paths.record), present: await presentTools(ctx), shortcut: link !== undefined && (await deps.fs.exists(link)), run: entry.run, approved: entry.approved };
}

/**
 * A fresh update's record. `label` is its phase's name in the log, `act` what the test switch tells AIM to do once its update is ready (`quit`: quit, and install silently on the quit; `1`: restart to install), `next` the version the feed offers and `installing` the words
 * AIM's log says when it starts the install (a restart says it starts the new AIM too).
 */
function newUpdate(deps, label, act) {
  const next = nextPatch(deps.version);
  const restart = act === '1';
  return { label, act, restart, watchSeconds: restart ? RESTART_WATCH_SECONDS : WATCH_SECONDS, next, installing: restart ? `${next} and starting it` : next, installerSeen: false, installerEnded: false, watching: undefined, unwatched: undefined, unwatchedAfter: undefined, watchEnded: undefined, watchError: undefined, shown: [], aimAfter: [], started: undefined, logOffset: 0 };
}

/** Starts the feed over the installer the lane built; a failure is the update's, said in its words. */
async function startFeed(ctx, update) {
  const { deps } = ctx;
  try {
    const updateFile = updateFileOf(ctx);
    const feed = await deps.feed({ file: deps.installer, version: deps.version, updateFileName: updateFile, updateFile: win32.join(win32.dirname(deps.installer), updateFile) });
    ctx.say(`${update.label}: the feed is up at ${feed.url}: it offers ${win32.basename(deps.installer)} as ${update.next} (the build is ${deps.version}) as ${updateFile}`);
    return feed;
  } catch (error) {
    throw new CheckFailure(`the update feed could not be started (${error.message})`);
  }
}

/** Starts AIM, hidden, with the feed and the test switch (`update.act`), and does not wait for it; a failure is the update's, said in its words. */
async function startAim(ctx, feed, update) {
  const { deps, paths } = ctx;
  try {
    await deps.start(paths.exe, ['--hidden'], { env: { AIM_UPDATE_FEED: feed.url, AIM_UPDATE_TEST_ACT: update.act }, cwd: paths.program });
  } catch (error) {
    throw new CheckFailure(`AIM could not be started with the feed (${error.message})`);
  }
}

/** How far AIM's update got, from its shell log (`log`): the last line about the update, trimmed and cut as the log dump cuts a line, or that it wrote none. */
export function lastUpdateWords(log) {
  const last = log.split(/\r?\n/).findLast((line) => line.includes('aim: update: '));
  if (last === undefined) return 'it wrote no line about the update';
  return `its last line about the update: '${logTailOf(last.trim(), { lines: 1 })[0]}'`;
}

/** Ends every process of the program folder after a wait for the ready line that ran out: it would stay (nothing acts on an update that is not ready) and the next round would hand over to it. A list that cannot be read is said, and is not the wait's failure. */
async function endUnreadyAim(ctx, update) {
  try {
    await endProcesses(ctx, update.label, await aimProcesses(ctx), 'the AIM whose update was not ready in time');
  } catch (error) {
    ctx.say(`${update.label}: the AIM whose update was not ready in time could not be looked for (${error.message})`);
  }
}

/** The wait for AIM to say its update is ready: a line of the shell log newer than this start. */
async function waitForReady(ctx, update) {
  const { deps } = ctx;
  const readyLine = `aim: update: ${update.next} is ready`;
  let log = '';
  const ready = await waitUntil(ctx, BOUNDS.updateReady, 2, async () => {
    log = await shellLogSince(ctx, update);
    return log.includes(readyLine);
  });
  if (!ready) {
    // the failure's words are from the wait's last look at the log, the one that found no ready line, so its last line is what AIM was doing; the AIM is ended before the update's own end closes the feed, so the next round does not meet it
    await endUnreadyAim(ctx, update);
    throw new CheckFailure(`AIM never said '${update.next} is ready' in its shell log within ${BOUNDS.updateReady} s of starting with the feed; ${lastUpdateWords(log)}`);
  }
  ctx.say(`${update.label}: ${readyLine} (in the shell log, ${secondsSince(deps, update.started)} s after AIM started)`);
}

/**
 * The wait for AIM to end by itself: the quit as the person would (the silent update), or the restart (it says it is restarting to install, and a stop for another reason is not that). The installer it starts may be seen while AIM is ending. An AIM that stays is ended by
 * its pid at once, with its update armed, and not left to run until the uninstall.
 */
async function waitForStop(ctx, update) {
  const { deps } = ctx;
  const stopped = await waitUntil(ctx, BOUNDS.updateStop, 1, async () => {
    const list = await deps.processes.list();
    noteUpdaterInstaller(ctx, update, list);
    return processesIn(list, ctx.paths.program).length === 0;
  });
  if (!stopped) {
    const staying = await aimProcesses(ctx);
    await endProcesses(ctx, update.label, staying, 'the AIM that did not end by itself');
    throw new CheckFailure(`AIM did not end by itself within ${BOUNDS.updateStop} s of saying its update is ready: ${processWords(staying)} still ran`);
  }
  if (!update.restart) {
    ctx.say(`${update.label}: AIM ended by itself, ${secondsSince(deps, update.started)} s after it started`);
    return;
  }
  const restartingLine = `aim: update: restarting to install ${update.next}`;
  if (!(await shellLogSince(ctx, update)).includes(restartingLine)) throw new CheckFailure(`AIM ended, but its shell log has no '${restartingLine.slice('aim: update: '.length)}' line: it did not stop to restart`);
  ctx.say(`${update.label}: AIM said it is restarting to install and ended, ${secondsSince(deps, update.started)} s after it started`);
}

/** The wait for the installer the updater starts: it appears (it may have been seen while AIM was ending) and ends. A hung one is ended. */
async function waitForInstaller(ctx, update) {
  const { deps } = ctx;
  if (!update.installerSeen) {
    const appeared = await waitUntil(ctx, BOUNDS.updateAppear, 1, async () => noteUpdaterInstaller(ctx, update, await deps.processes.list()).length > 0);
    if (!appeared) throw new CheckFailure(`the installer was not started from the updater's cache folder within ${BOUNDS.updateAppear} s of AIM's end`);
  }
  ctx.say(`${update.label}: the installer started from the updater's cache folder`);
  const installing = deps.now();
  update.installerEnded = await waitUntil(ctx, BOUNDS.updateInstall, BOUNDS.poll, async () => noteUpdaterInstaller(ctx, update, await deps.processes.list()).length === 0);
  if (!update.installerEnded) {
    await endProcesses(ctx, update.label, noteUpdaterInstaller(ctx, update, await deps.processes.list()), 'the installer the updater started, still running at the bound');
    throw new CheckFailure(`the installer was still running ${BOUNDS.updateInstall} s after it started`);
  }
  ctx.say(`${update.label}: the installer ended, ${secondsSince(deps, installing)} s after it was first looked for`);
}

/** The wait, after a restart's installer ended, for the AIM it starts: a main AIM.exe of the program folder within `restartAppear`. */
async function waitForReturn(ctx, update) {
  const { deps } = ctx;
  const from = deps.now();
  const back = await waitUntil(ctx, BOUNDS.restartAppear, 1, async () => mainAimsIn(await deps.processes.list(), ctx.paths.program).length > 0);
  if (!back) throw new CheckFailure(`AIM did not come back within ${BOUNDS.restartAppear} s of the installer's end`);
  ctx.say(`${update.label}: AIM is back: an AIM.exe runs from the program folder, ${secondsSince(deps, from)} s after the installer ended`);
}

/**
 * The waits of the update, one after the other, each within its bound (`BOUNDS`), each said when it is over: AIM says its update is ready, AIM ends by itself, the installer it starts appears and ends, for a restart AIM comes back, and nothing starts
 * AIM again (or a second AIM) over a settle time. The first wait that fails ends the update with a failure that says which; what could be seen is kept in `update`.
 */
async function waitForUpdate(ctx, update) {
  await waitForReady(ctx, update);
  await waitForStop(ctx, update);
  await waitForInstaller(ctx, update);
  if (update.restart) await waitForReturn(ctx, update);
  await ctx.deps.sleep(BOUNDS.updateSettle * 1000);
  update.aimAfter = await aimProcesses(ctx);
}

/** Ends what the update started and reads what the watch saw: the watch is told to stop and waited for, the feed is closed. Nothing here throws: the update's own failure is the one to report. */
async function endUpdate(ctx, update, { feed, watch, stopFile, resultFile }) {
  const { deps } = ctx;
  if (watch !== undefined) {
    try {
      await deps.fs.write(stopFile, 'stop\n');
      const ran = await watch;
      update.watchEnded = { exitCode: ran.exitCode, timedOut: ran.timedOut, couldNotRun: ran.couldNotRun === true, output: ran.output };
      if (ran.couldNotRun === true) ctx.say(`${update.label}: the window watch could not be run or waited for (${ran.output})`);
      else if (ran.timedOut || ran.exitCode !== 0) ctx.say(`${update.label}: the window watch ${quitWords(ran)}; ${ahkWords(ran)}`);
      const result = parseDriveResult((await deps.fs.read(resultFile))?.toString('utf8'));
      update.watching = result.watching;
      update.unwatched = result.unwatched;
      update.unwatchedAfter = result.unwatchedAfter;
      update.watchError = result.error;
      update.shown = result.shown;
    } catch (error) {
      ctx.say(`${update.label}: the window watch could not be ended or read (${error.message})`);
    }
  }
  try {
    await feed?.close();
  } catch (error) {
    ctx.say(`${update.label}: the feed could not be closed (${error.message})`);
  }
}

/** The update itself: the window watch first, then the feed and AIM; the watch and the feed are ended however it goes. */
async function runUpdate(ctx, update) {
  const { deps } = ctx;
  const stopFile = win32.join(deps.workDir, 'install-check-watch-stop.txt');
  const resultFile = win32.join(deps.workDir, 'install-check-watch.txt');
  update.logOffset = ((await deps.fs.read(shellLogOf(ctx)))?.length) ?? 0;
  await deps.fs.remove(stopFile);
  await deps.fs.remove(resultFile);
  let feed;
  let watch;
  try {
    feed = await startFeed(ctx, update);
    // the watch runs before AIM starts, and is not waited for until the update is over
    watch = deps.runAhk(watchArgs({ installer: deps.installer, resultFile, stopFile, seconds: update.watchSeconds }), { timeoutMs: (update.watchSeconds + BOUNDS.close) * 1000 }).catch((error) => ({ exitCode: null, timedOut: false, couldNotRun: true, output: String(error?.message ?? error) }));
    update.started = deps.now();
    await startAim(ctx, feed, update);
    await waitForUpdate(ctx, update);
  } finally {
    await endUpdate(ctx, update, { feed, watch, stopFile, resultFile });
  }
}

/** The facts the install-ran judgement needs that are read now: AIM's log, and the time the record was written. */
async function installEvidence(ctx, update) {
  const text = await shellLogSince(ctx, update);
  return { installingSaid: text.includes(`aim: update: installing ${update.installing}`), recordWrittenAt: await ctx.deps.fs.modified(ctx.paths.record) };
}

/** What the update must have kept (the steps of both updates): the record and the tools' folders, the desktop shortcut, the Run value and the approval, each a step of its own; `before` is what they were. */
async function judgeKept(ctx, update, drive, before) {
  const { label } = update;
  const link = await desktopLinkOf(ctx);
  const around = { leftOut: drive.leftOut, ids: ctx.optionalIds, link };
  const after = await inStep(ctx, `${label}: the choices after the update`, () => choicesNow(ctx));
  if (after === undefined) return;
  await inStep(ctx, `${label}: the record and the tools' folders`, () => judged(ctx, keptRecordProblems(before, after, around), `${label}: the record and the tools' folders are as they were (${drive.leftOut.join(', ')} left out)`));
  await inStep(ctx, `${label}: the desktop shortcut`, () => judged(ctx, shortcutProblems(link, after.shortcut, true), `${label}: the desktop shortcut is there (${link})`));
  await inStep(ctx, `${label}: the Run value and the approval`, () => judged(ctx, keptStartEntryProblems(before, after), `${label}: the Run value and the approval are as they were: Run ${valueWords(before.run)}, StartupApproved ${before.approved}`));
}

/** That no installer window showed (the step of both updates). */
async function judgeWindows(ctx, update) {
  const { label } = update;
  await inStep(ctx, `${label}: no installer window`, () => judged(ctx, installerWindowProblems({ ...update, ended: update.watchEnded, error: update.watchError }), `${label}: no installer window showed (the watch ran to its end: ${update.watching})`));
}

/** The installed version is the build's, and the install ran: the installer was seen and ended, AIM's log says it installed, the record was written again. */
async function judgeVersionAndInstall(ctx, update) {
  const { deps } = ctx;
  const { label } = update;
  await inStep(ctx, `${label}: the installed version`, async () => {
    const shown = (await installFacts(ctx)).userEntries[0]?.values.DisplayVersion;
    judged(ctx, shown === deps.version ? [] : [`the uninstall entry's DisplayVersion is ${shown ?? 'not there'}, not ${deps.version}`], `${label}: DisplayVersion is ${deps.version}`);
  });
  await inStep(ctx, `${label}: the install ran`, async () => {
    const evidence = await installEvidence(ctx, update);
    judged(ctx, installRanProblems({ ...update, ...evidence, since: update.started, next: update.installing }), `${label}: the install ran: the installer was seen and ended, the shell log says installing ${update.installing}, ${RECORD_NAME} was written again`);
  });
}

/** Step 5: the silent update. See the header: the set-up, the update, then what must be as it was and proof that it ran. */
async function silentUpdate(ctx) {
  const { deps } = ctx;
  const drive = silentUpdateDrive(deps.expected.optional);
  const update = newUpdate(deps, 'silentUpdate', 'quit');
  await inStep(ctx, 'silentUpdate: no other installer runs', () => noInstallerRuns(ctx, 'silentUpdate'));
  await inStep(ctx, 'silentUpdate: the drive', () => driveInstaller(ctx, drive));
  await inStep(ctx, 'silentUpdate: the files', () => filesStep(ctx, drive));
  await inStep(ctx, 'silentUpdate: the record', () => recordStep(ctx, drive));
  await inStep(ctx, 'silentUpdate: the desktop shortcut', () => shortcutStep(ctx, drive));
  await inStep(ctx, 'silentUpdate: the start entry', () => startEntryStep(ctx, drive));
  const before = await inStep(ctx, 'silentUpdate: the start entry switched off', () => switchOffStartEntry(ctx));
  if (before === undefined) throw new Fatal('the silent update was not started: the choices it must keep could not be recorded');
  await inStep(ctx, 'silentUpdate: the update', () => runUpdate(ctx, update));
  await judgeKept(ctx, update, drive, before);
  await judgeWindows(ctx, update);
  await inStep(ctx, 'silentUpdate: no AIM runs', () => judged(ctx, update.aimAfter.map((process) => `${process.name} pid ${process.pid} is running from the program folder after the update, nothing should have started it`), `silentUpdate: no AIM runs ${BOUNDS.updateSettle} s after the installer ended`));
  await judgeVersionAndInstall(ctx, update);
}

/**
 * What is wrong with how the updater ran the installer, from the lines of AIM's shell log (`log`): its `Executing:` line names the program and its arguments, which must hold `/S` (silent) and `--force-run` (the installer starts AIM when it is done). Every such line is
 * judged; none is a problem too, for then it is not known how the installer was run.
 */
export function updaterRunProblems(log) {
  const lines = log.split('\n').filter((line) => line.includes('aim: update: updater: Executing: '));
  if (lines.length === 0) return ["the shell log has no 'Executing:' line of the updater, so it is not known how the installer was run"];
  const problems = [];
  for (const line of lines) {
    const args = line.slice(line.indexOf(' with args: ') + ' with args: '.length).trim();
    const given = new Set(args.split(','));
    if (!given.has('/S')) problems.push(`the installer was not run silently: its arguments are ${args}, with no /S`);
    if (!given.has('--force-run')) problems.push(`the installer was not told to start AIM after the install: its arguments are ${args}, with no --force-run`);
  }
  return problems;
}

/** The line AIM's shell log gets when the installer started it after an update (`--updated`). */
const UPDATED_LINE = 'aim: update: started by the installer after an update';

/** What is wrong with the lines of AIM's shell log about the start after the update: the line must be there once (the installer starts one AIM, with `--updated`). */
export function updatedLineProblems(log) {
  const count = log.split('\n').filter((line) => line.endsWith(UPDATED_LINE)).length;
  if (count === 0) return [`AIM's shell log has no '${UPDATED_LINE.slice('aim: update: '.length)}' line: no AIM was started with --updated`];
  if (count > 1) return [`AIM's shell log says '${UPDATED_LINE.slice('aim: update: '.length)}' ${count} times: more than one AIM was started with --updated`];
  return [];
}

/**
 * The main AIMs in `list` (`{ pid, ppid, name, path }`): the AIM.exe of the program folder `program` whose parent is not itself an AIM.exe of it (the renderers and the other helpers of an AIM are AIM.exe too, its children). A process whose parent is not known is a main one. The
 * path is compared as Windows does.
 */
export function mainAimsIn(list, program) {
  const exe = comparable(win32.join(program, 'AIM.exe'));
  const aims = list.filter((process) => comparable(process.path ?? '') === exe);
  const pids = new Set(aims.map((process) => process.pid));
  return aims.filter((process) => !pids.has(process.ppid));
}

/** What is wrong with the main AIMs (`mainAimsIn`) after a restart: there must be exactly one, and a second is named with the first. */
export function oneAimProblems(mains) {
  if (mains.length === 0) return ['no AIM runs from the program folder: the installer did not start it, or it did not stay'];
  if (mains.length > 1) return [`${mains.length} AIMs run from the program folder: ${processWords(mains)}`];
  return [];
}

/** The web port AIM serves on when its settings file does not say (apps/desktop/src/settings.ts `DEFAULT_SETTINGS.webPort`). */
const DEFAULT_WEB_PORT = 8000;
const isPort = (value) => Number.isInteger(value) && value >= 1024 && value <= 65_535;

/**
 * The port of AIM's page, read the way the app reads its settings file (`settingsOf` in apps/desktop/src/settings.ts): `webPort` counts only with a `workerPort`, both ports from 1024 to 65535 and
 * different, else the default 8000. The app writes the pair when it has stepped around a port in use (apps/desktop/src/shell.ts `portsForStart`, which saves it with `store.update`; `writeOnce`
 * in settings.ts writes the whole file), so the port is read again at each look: the first start may have moved it. `text` is the file's text, undefined when it is not there.
 */
export function webPortOf(text) {
  let settings;
  try {
    settings = text === undefined ? undefined : JSON.parse(text);
  } catch {
    return DEFAULT_WEB_PORT;
  }
  const pair = settings !== null && typeof settings === 'object' && isPort(settings.webPort) && isPort(settings.workerPort) && settings.webPort !== settings.workerPort;
  return pair ? settings.webPort : DEFAULT_WEB_PORT;
}

/** What is wrong with the answer of AIM's page (`answer`: `{ status, body }`, undefined when nothing answered), which must be 200 with `{"status":"ok","version":<the build's>}`: the words of what was seen. */
export function healthProblems(answer, version) {
  if (answer === undefined) return ['nothing answered'];
  let body;
  try {
    body = JSON.parse(answer.body);
  } catch {
    body = undefined;
  }
  if (answer.status !== 200 || body === null || typeof body !== 'object' || body.status !== 'ok') return [`the last answer was ${answer.status} ${flatWords(answer.body)}`];
  return body.version === version ? [] : [`the answer was 200 and its version is ${body.version ?? 'missing'}, not ${version}`];
}

/**
 * The restarted AIM's page answers: `/api/health` on the port its settings file says answers 200 with the version of the build, within the first start's bound (`firstStart`) of the check's last look at AIM.
 * A fresh start serves 503 `starting` until the worker has made the database and `migrating` while the schema is moved, so the answer is asked for again until the bound. What the last look saw is in the failure.
 */
async function pageAnswers(ctx, label) {
  const { deps } = ctx;
  let url;
  let problems = [];
  const answered = await waitUntil(ctx, BOUNDS.firstStart, 2, async () => {
    url = `http://${LOOPBACK}:${webPortOf((await deps.fs.read(ctx.paths.settings))?.toString('utf8'))}/api/health`;
    problems = healthProblems(await deps.get(url, { timeoutMs: BOUNDS.pageGet * 1000 }), deps.version);
    return problems.length === 0;
  });
  if (!answered) throw new CheckFailure(`the page at ${url} did not answer 200 with version ${deps.version} within ${BOUNDS.firstStart} s of AIM's return: ${problems.join('; ')}`);
  ctx.say(`${label}: the page answers: ${url} said 200 with version ${deps.version}`);
}

/**
 * Step 6: the restart update. The same installer is offered again and AIM, told to restart on its ready update, stops, the updater runs the installer silently and with `--force-run`, and the installer starts AIM again, once, with `--updated`. Everything the silent update
 * judges holds again, and the installer's own start of AIM is judged: how it was run, the log's line that says who started it, one main AIM. AIM is then quit.
 */
async function restartUpdate(ctx) {
  const { deps } = ctx;
  const drive = silentUpdateDrive(deps.expected.optional);
  const update = newUpdate(deps, 'restartUpdate', '1');
  await inStep(ctx, 'restartUpdate: no other installer runs', () => noInstallerRuns(ctx, 'restartUpdate'));
  const before = await inStep(ctx, 'restartUpdate: the choices are recorded', async () => {
    const known = await choicesNow(ctx);
    ctx.say(`restartUpdate: the choices are recorded: Run ${valueWords(known.run)}, StartupApproved ${known.approved ?? 'not there'}, the shortcut ${known.shortcut ? 'is' : 'is not'} there`);
    return known;
  });
  if (before === undefined) throw new Fatal('the restart update was not started: the choices it must keep could not be recorded');
  await inStep(ctx, 'restartUpdate: the update', () => runUpdate(ctx, update));
  await judgeKept(ctx, update, drive, before);
  await judgeWindows(ctx, update);
  const text = await shellLogSince(ctx, update);
  await inStep(ctx, 'restartUpdate: the installer ran silent and forced', () => judged(ctx, updaterRunProblems(text), 'restartUpdate: the installer ran silent and forced: the updater ran it with /S and --force-run'));
  await inStep(ctx, 'restartUpdate: AIM was started by the installer once', () => judged(ctx, updatedLineProblems(text), 'restartUpdate: AIM was started by the installer once: the shell log says so once'));
  await inStep(ctx, 'restartUpdate: one AIM runs', () => {
    const mains = mainAimsIn(update.aimAfter, ctx.paths.program);
    judged(ctx, oneAimProblems(mains), `restartUpdate: one AIM runs ${BOUNDS.updateSettle} s after the installer ended: ${processWords(mains)}`);
  });
  await inStep(ctx, 'restartUpdate: the page answers', () => pageAnswers(ctx, 'restartUpdate'));
  await judgeVersionAndInstall(ctx, update);
  await inStep(ctx, 'restartUpdate: AIM quits', () => quitStep(ctx, 'restartUpdate'));
}

/** Step 6: the uninstaller, silently: the program folder, the uninstall entry and the start entry are gone. */
async function uninstall(ctx) {
  const { deps, paths } = ctx;
  const until = deps.now() + BOUNDS.uninstall * 1000;
  const copiesBefore = await copySnapshot(ctx);
  const run = await deps.run(paths.uninstaller, UNINSTALL_ARGS, { timeoutMs: BOUNDS.uninstall * 1000 });
  const returnedAt = deps.now();
  if (run.timedOut) throw new CheckFailure(`the uninstaller did not finish within ${BOUNDS.uninstall} s`);
  let facts;
  await waitUntil(ctx, remainingSeconds(deps, until), BOUNDS.poll, async () => {
    facts = await installFacts(ctx);
    return !facts.programFolderExists && facts.userEntries.length === 0;
  });
  await waitForUninstallerCopy(ctx, copiesBefore, returnedAt);
  judged(ctx, [...installedWords(facts), ...startEntryProblems(facts.startEntry, paths.exe, 'off')].filter((word, index, all) => all.indexOf(word) === index), 'uninstall: the program folder, the uninstall entry, the desktop shortcut and the start entry are gone');
}

/** The most lines of each of AIM's logs the check prints when something went wrong, the most characters of each line, and the most bytes read from the end of each file. */
export const LOG_TAIL_LINES = 80;
export const LOG_LINE_CHARS = 300;
export const LOG_TAIL_BYTES = 128 * 1024;
/**
 * The logs the app keeps in `%LOCALAPPDATA%\AIM\logs`, with the words each line is prefixed by. `aim.log` is the server's (`paths.ts` `LOG_NAME`); `shell.log` is the shell's own (`shell-log.ts` `SHELL_LOG_NAME`), where
 * a start entry the system refused or a settings write that failed is logged. A test compares both names with the app's own source, so the two cannot drift.
 */
export const SHELL_LOG = Object.freeze({ parts: Object.freeze(['logs', 'shell.log']), words: "AIM's shell log" });
export const APP_LOGS = Object.freeze([{ parts: ['logs', 'aim.log'], words: "AIM's log" }, SHELL_LOG]);

/** The last `lines` lines of `text` (a partial first line is dropped when `cut` says the text starts mid-file), each cut to `chars` characters. */
export function logTailOf(text, { lines = LOG_TAIL_LINES, chars = LOG_LINE_CHARS, cut = false } = {}) {
  const all = text.split(/\r?\n/);
  if (cut) all.shift();
  while (all.length > 0 && all.at(-1) === '') all.pop();
  return all.slice(-lines).map((line) => (line.length > chars ? `${line.slice(0, chars)}... (cut, ${line.length} characters)` : line));
}

/** Says the end of one log: its lines, or one line saying it is not there, is empty or cannot be read. */
async function sayLog(ctx, { parts, words }) {
  const file = win32.join(ctx.paths.data, ...parts);
  try {
    const tail = await ctx.deps.fs.readTail(file, LOG_TAIL_BYTES);
    if (tail === undefined) {
      ctx.say(`${words}: is not there (${file})`);
      return;
    }
    const text = tail.bytes.toString('utf8');
    const lines = logTailOf(text, { cut: tail.cut });
    if (lines.length === 0 && tail.cut && text.trim() !== '') {
      // No whole line is left once the partial first one is dropped: the end of the log is one line longer than what was read.
      ctx.say(`${words}: the end of the log is one line longer than the ${tail.bytes.length} bytes read, its last ${LOG_LINE_CHARS} characters follow (${file})`);
      ctx.say(`${words}: ${text.trimEnd().slice(-LOG_LINE_CHARS)}`);
    } else if (lines.length === 0) {
      ctx.say(`${words}: is empty (${file})`);
    }
    for (const line of lines) ctx.say(`${words}: ${line}`);
  } catch (error) {
    ctx.say(`${words}: could not be read (${error.message})`);
  }
}

/**
 * Prints the end of each of AIM's own logs (`APP_LOGS`: the server's and the shell's) when the check found something wrong: the clean-up removes the data folder the check made, and with it the only record of why AIM did
 * what it did. At most `LOG_TAIL_LINES` lines of each, each prefixed with its log's words, or one line saying the log is not there (or cannot be read); only the last `LOG_TAIL_BYTES` of a file are read. Once per run, and
 * only when a problem was recorded or a step stopped the check.
 */
async function sayLogTail(ctx) {
  if (ctx.logTailed || (ctx.recorded.length === 0 && !ctx.stopped)) return;
  ctx.logTailed = true;
  for (const log of APP_LOGS) await sayLog(ctx, log); // NOSONAR S9382: each log in turn
}

/** The clean-up, whatever happened: windows closed, what the check started ended, the install removed, the data folder the check made removed. Answers the problems left. */
async function cleanup(ctx) {
  const { deps, paths } = ctx;
  const problems = [];
  const attempt = attempting(problems);
  await attempt('the installer\'s windows could not be closed', async () => {
    if (deps.installer === '') return;
    const closing = await deps.runAhk([`mode=close`, `exe=${ctx.installerName}`, `result=${win32.join(deps.workDir, 'install-check-close.txt')}`], { timeoutMs: BOUNDS.close * 1000 });
    if (closing.timedOut || closing.exitCode !== 0) throw new Error(ahkEnded(closing));
  });
  await attempt('the installer\'s processes could not be ended', async () => {
    const list = await deps.processes.list();
    const installers = list.filter((process) => (deps.installer === '' ? isInstallerName(process.name ?? '') : (process.path ?? '').toLowerCase() === deps.installer.toLowerCase()));
    await endProcesses(ctx, 'cleanup', installers, 'the installer the check started');
    // the installer the updater started runs from the updater's cache folder, not from the path of the check's own: found by its name and where it runs from
    const updaters = updaterInstallersIn(list, { installer: deps.installer, local: localAppData(deps.env) });
    await endProcesses(ctx, 'cleanup', updaters.filter((process) => !installers.includes(process)), 'the installer the updater started');
  });
  await attempt("the updater's cache folder could not be removed", async () => {
    // the updater's cache folder, by its name under the user's app data (`UPDATER_CACHE_DIR`: the packager's `updaterCacheDirName`) and nothing else: whether or not the check saw an installer run from it
    const folder = win32.join(localAppData(deps.env), UPDATER_CACHE_DIR);
    if (!(await deps.fs.exists(folder))) return;
    await deps.fs.remove(folder);
    ctx.say(`cleanup: removed the updater's cache folder (${folder})`);
  });
  problems.push(...(await removeInstall(ctx, 'cleanup')));
  await sayLogTail(ctx);
  if (ctx.dataBefore !== undefined) {
    await attempt('the data folder could not be cleaned', async () => {
      const after = await deps.fs.list(paths.data);
      const removal = dataFolderRemoval(ctx.dataBefore, after);
      if (removal.all) {
        await deps.fs.remove(paths.data);
        ctx.say(`cleanup: the data folder AIM made is removed (${paths.data})`);
      } else if (removal.names.length > 0) {
        for (const name of removal.names) await deps.fs.remove(win32.join(paths.data, name)); // NOSONAR S9382: each name in turn
        ctx.say(`cleanup: removed what AIM made in the data folder: ${removal.names.join(', ')}`);
      }
    });
  }
  const left = installedWords(await installFacts(ctx).catch(() => ({ programFolderExists: false, desktopLinkExists: false, userEntries: [], machineEntries: [], startEntry: {} })));
  if (ctx.dataBefore === null && (await deps.fs.list(paths.data).catch(() => null)) !== null) left.push(`the data folder (${paths.data}) is still there`);
  problems.push(...left);
  return problems;
}

/** After a failure that is not the drive's own: the windows of the installer and of AIM with every control's text and state, from the drive script's dump mode. */
async function dumpWindows(ctx) {
  const { deps } = ctx;
  try {
    const resultFile = win32.join(deps.workDir, 'install-check-dump.txt');
    await deps.fs.remove(resultFile);
    const dumping = await deps.runAhk(['mode=dump', `exe=${ctx.installerName},AIM.exe`, `result=${resultFile}`], { timeoutMs: BOUNDS.dump * 1000 });
    if (dumping.timedOut || dumping.exitCode !== 0) throw new Error(ahkEnded(dumping));
    for (const line of parseDriveResult((await deps.fs.read(resultFile))?.toString('utf8')).dump) ctx.say(`drive dump: ${line}`);
  } catch (error) {
    ctx.say(`the windows could not be dumped (${error.message})`);
  }
}

/** The clean-up, with its own failure kept as a problem instead of thrown. */
async function cleanupSafely(ctx) {
  try {
    return await cleanup(ctx);
  } catch (error) {
    return [`the clean-up itself failed (${error.message})`];
  }
}

/**
 * The clean-up alone, for a stage that ended before its own clean-up could (a stage expiry, an abort, a killed node: an AIM started by "Run AIM" through the shell survives that). It reads the
 * state the check kept (the installer's path, what the data folder held before), and with none there was nothing left running here. Answers 0 when the PC is clean, 1 when it is not.
 */
export async function runClean(deps) {
  const state = await deps.state.read();
  if (state === undefined) {
    deps.log('install check: clean: no install check was left running here, nothing to clean');
    return 0;
  }
  const unreadable = state.unreadable === true;
  const ctx = makeContext({ ...deps, installer: unreadable ? '' : state.installer });
  ctx.dataBefore = unreadable ? null : state.dataBefore;
  if (unreadable) ctx.say('clean: the state file is there but cannot be read: it cleans up by the known paths and names (the installer is found by its file name, the whole data folder is removed)');
  else ctx.say('clean: a check was left unfinished (its stage ended before its clean-up): cleaning up');
  const problems = await cleanupSafely(ctx);
  if (problems.length > 0) {
    for (const problem of problems) ctx.say(`clean: left: ${problem}`);
    deps.log(`install check clean FAILED: ${problems.join('; ')}`);
    return 1;
  }
  await deps.state.clear();
  deps.log('install check clean: the install, the start entry and the data folder the check made are gone');
  return 0;
}

/**
 * The whole check over `deps` (the registry, the files, the processes, the AutoHotkey run and the run of a program, all injectable; see `realDeps`): returns the exit code, 0 passed, 1 failed. Every
 * step says one line `install check: ...`; the last line is `install check PASSED in <n> s` or `install check FAILED at step '<step>': <why>`. The clean-up runs whatever happened.
 */
export async function runInstallCheck(deps) {
  const ctx = makeContext(deps);
  const started = deps.now();
  let failure;
  try {
    await inStep(ctx, 'before', () => before(ctx));
    await inStep(ctx, 'refusal', () => refusal(ctx));
    await inStep(ctx, 'zip', () => zipStep(ctx));
    await newInstall(ctx);
    await upgrade(ctx);
    await silentUpdate(ctx);
    await restartUpdate(ctx);
    await inStep(ctx, 'uninstall: no other installer runs', () => noInstallerRuns(ctx, 'uninstall'));
    await inStep(ctx, 'uninstall', () => uninstall(ctx));
  } catch (error) {
    failure = { step: ctx.step, message: error.message };
    ctx.say(`the step '${ctx.step}' failed`);
    await sayOpenWindows(ctx).catch(() => undefined);
    if (!ctx.dumped) await dumpWindows(ctx);
  }
  ctx.stopped = failure !== undefined;
  ctx.step = 'cleanup';
  const cleanupProblems = await cleanupSafely(ctx);
  if (cleanupProblems.length === 0) {
    ctx.say('cleanup: nothing of the install, the start entry or the data folder the check made is left');
    await deps.state.clear();
  }
  for (const problem of cleanupProblems) ctx.say(`cleanup: left: ${problem}`);
  // every problem, in the order they happened: what the steps recorded, the one that stopped the check, the clean-up's
  const all = [...ctx.recorded, ...(failure === undefined ? [] : [failure]), ...(cleanupProblems.length > 0 ? [{ step: 'cleanup', message: cleanupProblems.join('; ') }] : [])];
  if (all.length > 0) sayHeldDumps(ctx);
  if (all.length === 0) {
    deps.log(`install check PASSED in ${Math.round((deps.now() - started) / 1000)} s`);
    return 0;
  }
  if (all.length > 1) {
    ctx.say(`${all.length} problems were recorded:`);
    for (const [index, problem] of all.entries()) ctx.say(`problem ${index + 1} of ${all.length}, at step '${problem.step}': ${problem.message}`);
  }
  const more = all.length > 1 ? ` (and ${all.length - 1} more recorded, all listed above)` : '';
  deps.log(`install check FAILED at step '${all[0].step}': ${all[0].message}${more}`);
  return 1;
}

// ── the real wiring ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const exec = promisify(execFile);
const SYSTEM = process.env.SystemRoot ?? String.raw`C:\Windows`;
const REG = win32.join(SYSTEM, 'System32', 'reg.exe');
const POWERSHELL = win32.join(SYSTEM, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
/** AutoHotkey v2 on the Windows build agent (the agents' README: not on PATH, called by its full path). */
export const AUTOHOTKEY = String.raw`C:\Program Files\AutoHotkey\v2\AutoHotkey64.exe`;
export const AHK_SCRIPT = path.join(import.meta.dirname, 'install-check.ahk');
const NOT_FOUND = /unable to find/i;
/** What the Jenkinsfile's stage sets in AIM_INSTALL_CHECK: the check removes AIM from the PC it runs on, so it runs only where this says it is the lane. */
export const LANE_MARK = 'lane';
/** The state the check keeps in the workspace while it runs, for `--clean`. */
export const STATE_FILE = '.aim-install-check.json';
const ROOT = path.join(import.meta.dirname, '..');

/** Runs a program and answers its exit code and what it wrote, whatever the code (`reg` answers 1 for a key that is not there). */
async function captured(file, args, options = {}) {
  try {
    const { stdout, stderr } = await exec(file, args, { windowsHide: true, timeout: 120_000, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8', ...options });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: typeof error.code === 'number' ? error.code : null, stdout: error.stdout ?? '', stderr: error.stderr ?? String(error.message) };
  }
}

/** `run(file, args)` answering `{ code, stdout, stderr }`; the registry through reg.exe (`reg query`, `reg delete`). */
export function createRegistry(run = captured) {
  return {
    async query(key, recursive = false) {
      const answer = await run(REG, ['query', key, ...(recursive ? ['/s'] : [])]);
      return answer.code === 0 ? parseRegQuery(answer.stdout) : [];
    },
    /** Sets a REG_BINARY value from its hexadecimal text, without asking. */
    async setBinary(key, name, hex) {
      const answer = await run(REG, ['add', key, '/v', name, '/t', 'REG_BINARY', '/d', hex, '/f']);
      if (answer.code !== 0) throw new Error(answer.stderr.trim());
    },
    async deleteValue(key, name) {
      const answer = await run(REG, ['delete', key, '/v', name, '/f']);
      if (answer.code !== 0 && !NOT_FOUND.test(answer.stderr)) throw new Error(answer.stderr.trim());
    },
    async deleteKey(key) {
      const answer = await run(REG, ['delete', key, '/f']);
      if (answer.code !== 0 && !NOT_FOUND.test(answer.stderr)) throw new Error(answer.stderr.trim());
    },
  };
}

/** The bytes of every file under `folder`. */
async function bytesUnder(folder) {
  let sum = 0;
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const file = path.join(folder, entry.name);
    sum += entry.isDirectory() ? await bytesUnder(file) : (await stat(file)).size; // NOSONAR S9382: a walk, one entry after another
  }
  return sum;
}

/** The files the check looks at: `exists`, `read` (undefined when it is not there), `write`, `modified` (the time of the last write), `list` (the names in a folder, null when it is not there), `remove` (a file or a folder, with a few tries: a virus scanner may hold a file) and `sizeOf` (the bytes under a folder). */
export function createFs() {
  const missing = (error) => error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
  return {
    exists(file) {
      return stat(file).then(
        () => true,
        () => false,
      );
    },
    read(file) {
      return readFile(file).catch((error) => {
        if (missing(error)) return undefined;
        throw error;
      });
    },
    async write(file, text) {
      await writeFile(file, text);
    },
    /** When the file was last written, in milliseconds, or undefined when it is not there. */
    modified(file) {
      return stat(file).then(
        (stats) => stats.mtimeMs,
        (error) => {
          if (missing(error)) return undefined;
          throw error;
        },
      );
    },
    /** The last `maxBytes` bytes of a file and whether the file was longer (so the first line of them may be partial), or undefined when it is not there: only that much is read. */
    async readTail(file, maxBytes) {
      let handle;
      try {
        handle = await open(file, 'r');
      } catch (error) {
        if (missing(error)) return undefined;
        throw error;
      }
      try {
        const { size } = await handle.stat();
        const length = Math.min(size, maxBytes);
        const bytes = Buffer.alloc(length);
        const { bytesRead } = await handle.read(bytes, 0, length, size - length);
        return { bytes: bytes.subarray(0, bytesRead), cut: size > maxBytes };
      } finally {
        await handle.close();
      }
    },
    list(folder) {
      return readdir(folder).catch((error) => {
        if (missing(error)) return null;
        throw error;
      });
    },
    async remove(file) {
      await rm(file, { recursive: true, force: true, maxRetries: 8, retryDelay: 500 });
    },
    sizeOf(folder) {
      return bytesUnder(folder);
    },
  };
}

/** The page's words (what the installer lists) from the build's own facts: the manifest, the Electron pin, ExifTool's package in the server folder, the release's number. */
export function pageWordsOf({ version, serverDir }) {
  const { required, optional, shortcut } = installerComponents({ manifest: loadManifest(), aimVersion: version, exiftoolVersion: exiftoolVersionOf(serverDir) });
  return { required: required.map((component) => component.label), optional: optional.map(({ id, label }) => ({ id, label })), shortcut: { id: shortcut.id, label: shortcut.label } };
}

/** What a program said, from its standard output and its standard error (an error of execFile carries both). */
const saidBy = (result) => `${result?.stdout ?? ''}${result?.stderr ?? ''}`;

/**
 * The real run of a program to its end, with a bound: `{ exitCode, timedOut, output }`. A program that was killed for running out of the bound is timed out; a program that exits non-zero
 * has its code. `output` is what it wrote to its standard output and standard error (AutoHotkey's own error message is there). `execute` is execFile, promisified; tests give a fake.
 */
async function runProgram(file, args, { timeoutMs, execute = exec }) {
  try {
    const result = await execute(file, args, { windowsHide: false, timeout: timeoutMs });
    return { exitCode: 0, timedOut: false, output: saidBy(result) };
  } catch (error) {
    if (error.killed === true || (error.signal !== undefined && error.signal !== null)) return { exitCode: null, timedOut: true, output: saidBy(error) };
    return { exitCode: typeof error.code === 'number' ? error.code : null, timedOut: false, output: saidBy(error) };
  }
}

/**
 * Starts a program and does not wait for it: detached, with the check's own environment and `env` on top of it, no output kept, its window as the program makes it. Answers `{ pid }` once it has started, or rejects with
 * why it could not. `spawnProgram` and `baseEnv` are for tests.
 */
export function startProgram(file, args, { env, cwd, spawnProgram = spawn, baseEnv = process.env }) {
  const child = spawnProgram(file, args, { cwd, env: { ...baseEnv, ...env }, detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', () => resolve({ pid: child.pid }));
  });
}

/** How much of AutoHotkey's own message a failure line carries. */
export const AHK_OUTPUT_LIMIT = 600;

/** AutoHotkey's own words for a run that ended badly, on one line and cut to `AHK_OUTPUT_LIMIT` characters: `AutoHotkey said: ...`, or that it printed nothing. */
export function ahkWords(run) {
  const text = (run?.output ?? '').replaceAll(/\s+/g, ' ').trim();
  if (text === '') return 'AutoHotkey printed nothing';
  const shown = text.length > AHK_OUTPUT_LIMIT ? `${text.slice(0, AHK_OUTPUT_LIMIT)}...` : text;
  return `AutoHotkey said: ${shown}`;
}

/** How an AutoHotkey run that did not end well is told: how it ended, then its own words. */
function ahkEnded(run) {
  const ended = run.timedOut ? 'did not finish' : `exited ${run.exitCode}`;
  return `the script ${ended}; ${ahkWords(run)}`;
}

/** The arguments of an AutoHotkey run: `/ErrorStdOut=UTF-8` first (a LOAD-TIME error is written to the standard error instead of a dialog on the build desktop; a run-time error is kept off the desktop by the script itself: its OnError and ExitApp, and the try around its run), then the script, then its own. */
export const ahkArguments = (args) => ['/ErrorStdOut=UTF-8', AHK_SCRIPT, ...args];

/** How long a rename that Windows refused (a virus scanner or an indexer holds the file) waits before its one retry. */
export const RENAME_RETRY_MS = 500;
const RENAME_BUSY = new Set(['EPERM', 'EBUSY']);
/** The real file calls writeAtomic uses when a test gives none (one frozen object, not a new literal at each call). */
const REAL_FILE_IO = Object.freeze({ writeFile, rename });

/**
 * Writes `text` to `file` whole or not at all: to a temp file in the same folder first, then renamed over it (a kill in the middle leaves the old file and a temp file, never half of the new one).
 * A rename that fails with EPERM or EBUSY (Defender or an indexer holding the file for a moment) waits `RENAME_RETRY_MS` and is tried once more; any other failure, or a second one, is thrown.
 */
export async function writeAtomic(file, text, io = REAL_FILE_IO) {
  const temp = `${file}.${process.pid}.tmp`;
  await io.writeFile(temp, text);
  try {
    await io.rename(temp, file);
  } catch (error) {
    if (!RENAME_BUSY.has(error?.code)) throw error;
    await (io.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(RENAME_RETRY_MS);
    await io.rename(temp, file);
  }
}

/** Is `state` what the check writes: the installer's path and what the data folder held (the names in it, or null when there was none)? */
const isState = (state) => state !== null && typeof state === 'object' && typeof state.installer === 'string' && (state.dataBefore === null || (Array.isArray(state.dataBefore) && state.dataBefore.every((name) => typeof name === 'string')));

/** The temp folder in its long form (`TEMP` is often the 8.3 short form, `C:\Users\JENKIN~1\...`, while a process's program path is the long one); the folder as given when it cannot be resolved. */
function longTempFolder(env, realpath, log) {
  const temp = given(env.TEMP) ?? given(env.TMP);
  if (temp === undefined) return undefined;
  try {
    return realpath(temp);
  } catch (error) {
    log(`install check: the temp folder '${temp}' could not be resolved to its long form (${error instanceof Error ? error.message : String(error)}); it is used as given, so a copy of the uninstaller under its long path may not be matched`);
    return temp;
  }
}

/** A program's output on one line, white space squeezed, cut at 200 characters (for a message). */
const flatWords = (text) => String(text ?? '').replaceAll(/\s+/g, ' ').trim().slice(0, 200);

/** The real dependencies of `runInstallCheck` for `{ env, installer, workDir, expected }`. */
export function realDeps({ env, installer, zipFile, workDir, expected, root = ROOT, realpath = realpathSync.native, log = (line) => console.log(line), execute = exec, capture = captured }) {
  const stateFile = path.join(root, STATE_FILE);
  return {
    env,
    tempFolder: longTempFolder(env, realpath, log),
    // the build's version: the feed offers the installer as the next patch of it, and the uninstall entry must say it after the update
    version: given(env.VERSION),
    installer,
    zipFile,
    // the names of the tools' markers inside the zip, or null when there is no zip (one read of its directory, bounded by 30 seconds, within the phase's allowance for reads)
    zipEntries: async (file) => {
      if (!(await createFs().exists(file))) return null;
      const encoded = Buffer.from(zipListScript(file), 'utf16le').toString('base64');
      const answer = await capture(POWERSHELL, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { timeout: 30_000 });
      if (answer.code !== 0) throw new Error(`the zip's entries could not be listed: exit ${answer.code}, ${flatWords(answer.stderr)}`);
      return answer.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
    },
    workDir,
    expected,
    sampleMs: BOUNDS.watchEvery * 1000,
    log,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    fs: createFs(),
    registry: createRegistry(),
    processes: {
      list: () => listWindowsProcesses(),
      end: (pid) => endWindowsProcess(pid),
      elevationOf: async (pid) => {
        const encoded = Buffer.from(elevationScript(pid), 'utf16le').toString('base64');
        const answer = await capture(POWERSHELL, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { timeout: 60_000 });
        const elevated = parseElevation(answer.stdout);
        // a token that could not be read says why (the process may have ended first: the installer of the refusal lives less than a second), so the log can tell that from a failure of the read
        if (elevated === null) throw new Error(`exit ${answer.code}, it printed '${flatWords(answer.stdout)}' and '${flatWords(answer.stderr)}'`);
        return elevated;
      },
    },
    runAhk: (args, { timeoutMs }) => runProgram(AUTOHOTKEY, ahkArguments(args), { timeoutMs, execute }),
    feed: (request) => serveUpdateFeed(request),
    // one GET of a page, cut at `timeoutMs`: `{ status, body }` (the first 2,000 characters of the body), or undefined when nothing answered; a redirect is not followed
    get: async (url, { timeoutMs }) => {
      try {
        const answer = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
        return { status: answer.status, body: (await answer.text()).slice(0, 2000) };
      } catch {
        return undefined;
      }
    },
    start: (file, args, { env: added, cwd }) => startProgram(file, args, { env: added, cwd }),
    run: (file, args, { timeoutMs }) => runProgram(file, args, { timeoutMs, execute }),
    windows: () => listWindowsWindows(),
    state: {
      // undefined: no file; `{ unreadable: true }`: a file that is there and is not the state (a kill left it half written, or something else wrote it): --clean then does not take it for "nothing to clean"
      read: async () => {
        const text = await readFile(stateFile, 'utf8').catch((error) => (error.code === 'ENOENT' ? undefined : ''));
        if (text === undefined) return undefined;
        try {
          const state = JSON.parse(text);
          return isState(state) ? state : { unreadable: true };
        } catch {
          return { unreadable: true };
        }
      },
      write: (data) => writeAtomic(stateFile, `${JSON.stringify(data)}\n`),
      clear: () => rm(stateFile, { force: true }),
    },
  };
}

/** What is missing for the check to run as the lane runs it: the opt-in the Jenkinsfile's stage sets, and the two variables Jenkins sets for every step. Empty when it is the lane. */
export function laneProblems(env) {
  const missing = [];
  if (env.AIM_INSTALL_CHECK !== LANE_MARK) missing.push(`AIM_INSTALL_CHECK=${LANE_MARK} (the stage sets it)`);
  if (!env.JENKINS_URL) missing.push('JENKINS_URL (Jenkins sets it)');
  if (!env.NODE_NAME) missing.push('NODE_NAME (Jenkins sets it)');
  return missing;
}

/**
 * The command: `node scripts/install-check.mjs` with VERSION set, on the Windows build agent after `build:desktop`. Answers the exit code: 0 the check passed, 1 it failed, 2 it could not start (not
 * Windows, no VERSION, no installer, no AutoHotkey). `io` is for tests: `platform`, `root`, `exists`, `log`, `expected`, `makeDeps` and `run`.
 */
export async function runCommand(env, io = {}) {
  const log = io.log ?? ((line) => console.log(line));
  const cannot = (why) => {
    log(`install check: cannot start: ${why}`);
    return 2;
  };
  const notLane = laneProblems(env);
  if (notLane.length > 0) {
    log(`install check: refused: it uninstalls AIM and removes its data, so it runs only on the Jenkins build agent's lane; missing ${notLane.join(', ')}; nothing was touched`);
    return 2;
  }
  if ((io.platform ?? process.platform) !== 'win32') return cannot("the install check runs only on the Windows build agent (this machine is not Windows)");
  if (io.clean === true) return cleanCommand(env, io, io.root ?? ROOT);
  if (!env.VERSION) return cannot('it needs VERSION (the release\'s number, as the lane\'s stamp step has it)');
  if (!isReleaseVersion(env.VERSION)) return cannot(`VERSION '${env.VERSION}' is not MAJOR.MINOR.PATCH`);
  const root = io.root ?? ROOT;
  const exists = io.exists ?? ((file) => createFs().exists(file));
  const installer = path.win32.join(root, BUILD_FOLDER, artifactNames(env.VERSION).installer);
  const zipFile = path.win32.join(root, BUILD_FOLDER, artifactNames(env.VERSION).zip);
  if (!(await exists(installer))) return cannot(`${installer} is not there (corepack pnpm build:desktop makes it)`);
  if (!(await exists(AUTOHOTKEY))) return cannot(`${AUTOHOTKEY} is not there (the agent's AutoHotkey v2)`);
  let expected;
  try {
    expected = io.expected ?? pageWordsOf({ version: env.VERSION, serverDir: SERVER_BUILD_DIR });
  } catch (error) {
    return cannot(`the installer's lines could not be worked out (${error.message})`);
  }
  const workDir = io.workDir ?? (await mkdtemp(path.join(tmpdir(), 'aim-install-check-')));
  try {
    return await (io.run ?? runInstallCheck)((io.makeDeps ?? realDeps)({ env, installer, zipFile, workDir, expected, root }));
  } finally {
    if (io.workDir === undefined) await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** `--clean`: the clean-up alone, with no VERSION and no installer needed (the state the check kept says which installer it ran). */
async function cleanCommand(env, io, root) {
  const workDir = io.workDir ?? (await mkdtemp(path.join(tmpdir(), 'aim-install-check-')));
  try {
    const deps = (io.makeDeps ?? realDeps)({ env, installer: '', workDir, expected: { required: [], optional: [] }, root });
    return await (io.runClean ?? runClean)(deps);
  } finally {
    if (io.workDir === undefined) await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCommand(process.env, { clean: process.argv.includes('--clean') });
}
