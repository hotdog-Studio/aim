// scripts/install-check.mjs — the Windows lane's install check (design §6.10, §6.11): the lane runs the installer it has just made on the build agent's real desktop (the-windows-agent),
// drives its pages with AutoHotkey v2 (scripts/install-check.ahk), checks what it did, and always removes everything. A red check fails the lane: a release never carries an
// installer the check refused. Everything of that which is not Groovy plumbing is here, so the Jenkinsfile only calls it:
//
//   node scripts/install-check.mjs      (the agent, after build:desktop, VERSION set) the whole check; exit 0 passed, 1 failed, 2 it could not start (not Windows, no VERSION, no installer, no AutoHotkey)
//
// The check, in order (each step prints one `install check: ...` line; the last line is `install check PASSED in <n> s` or the failure and the step that failed):
//   before      the user has no AIM installed (no program folder, no AIM uninstall entry under HKCU, no start entry); something left by an earlier failed check is removed first, and said
//   refusal     the installer with /allusers and /S refuses (a non-zero exit, no elevation) and installs nothing
//   new install the installer driven page by page: the components page (nine lines with their words, a description for each, dnglab unticked), the Finish page (Run AIM kept, Start when I
//               sign in ticked); then the files, the left-out record's bytes, the start entry, per-user (no elevation), the uninstall entry's estimated size, AIM's first start and its quit
//   upgrade     the same installer again: dnglab starts unticked and is ticked, Start when I sign in starts ticked and is unticked with Run AIM; the files, the record, the start entry
//   uninstall   `Uninstall AIM.exe /S`: the program folder, the uninstall entry and the start entry are gone
//   always      (a finally) windows closed, what the check started ended, what is left of the install, the start entry and the data folder it made removed
//
// The facts it reads (the registry's text, the files, the processes, what the AutoHotkey script saw) come in as parameters, so scripts/install-check.test.mjs drives every judgement and
// the whole run with fakes; `main` wires the real ones. What only the lane can show is in the task's report.
import { Buffer } from 'node:buffer';
import path from 'node:path';
import { APP_ID } from '../apps/desktop/electron-builder.config.mjs';
import { RECORD_COMMENT } from './installer-components.mjs';

/** The start entry's value name (the application id, as Electron and the installer name it) and the two keys it lives under. */
export const ENTRY_NAME = APP_ID;
export const RUN_KEY = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Run`;
export const APPROVED_KEY = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run`;
/** The uninstall entries of the user, and of the machine (the 64 bit view and the 32 bit one): the check wants one under the first and none under the others. */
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
 * location is in `programFolder`. Each is `{ key, keyName, values }` with the values by name.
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
    if (named || here) found.push({ key: block.key, keyName, values });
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
  public static int Of(int pid) {
    IntPtr process = OpenProcess(0x1000, false, (uint)pid);
    if (process == IntPtr.Zero) return -1;
    try {
      IntPtr token;
      if (!OpenProcessToken(process, 0x8, out token)) return -1;
      try {
        int elevated; int returned;
        if (!GetTokenInformation(token, 20, out elevated, 4, out returned)) return -1;
        return elevated != 0 ? 1 : 0;
      } finally { CloseHandle(token); }
    } finally { CloseHandle(process); }
  }
}
'@
[AimElevation]::Of(${pid})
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

/** What an earlier failed check left on the agent, as sentences for the log: the program folder, each AIM uninstall entry of the user, each start-entry value. Empty on a clean agent. */
export function leftoversBefore({ programFolderExists, userEntries, startEntry }) {
  const found = [];
  if (programFolderExists) found.push(String.raw`the program folder (%LOCALAPPDATA%\Programs\AIM) is there`);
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
 * installer's own list), `unticked` the ids of the optional lines that should be unticked. The lines must be the required ones then the optional ones, each with its words and its state.
 */
export function treeProblems(lines, expected, unticked) {
  const problems = [];
  const wanted = [...expected.required.map((label) => ({ label, image: REQUIRED_IMAGE })), ...expected.optional.map(({ id, label }) => ({ id, label, image: unticked.includes(id) ? UNTICKED_IMAGE : TICKED_IMAGE }))];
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
export const DRIVE_LINE_KINDS = ['started', 'page', 'static', 'button', 'tree', 'desc', 'how', 'pressed', 'box', 'closed', 'close', 'error', 'dump'];

/**
 * The two driven runs of the installer. `treeBefore`: the optional lines that are unticked when the components page opens; `tree`: the line the drive changes and to what; `treeAfter`: the unticked
 * ones after the change; `finishBefore` and `finishAfter`: the Finish page's boxes when it opens and when Finish is pressed; `leftOut`: what the left-out record must name after the run;
 * `startEntry`: whether the start entry is on after it; `aimRuns`: whether AIM was started by "Run AIM".
 */
export const DRIVES = {
  new: { kind: 'new', treeBefore: [], tree: { id: 'dnglab', ticked: false }, treeAfter: ['dnglab'], finishBefore: { run: true, signin: false }, finishAfter: { run: true, signin: true }, leftOut: ['dnglab'], startEntry: 'on', aimRuns: true },
  upgrade: { kind: 'upgrade', treeBefore: ['dnglab'], tree: { id: 'dnglab', ticked: true }, treeAfter: [], finishBefore: { run: true, signin: true }, finishAfter: { run: false, signin: false }, leftOut: [], startEntry: 'off', aimRuns: false },
};

const onOff = (flag) => (flag ? 'on' : 'off');

/** The script's command-line arguments (`name=value`) for a drive of the installer at `installer`, writing `resultFile`; the waits are in seconds. */
export function driveArgs(drive, { installer, resultFile, pageWait, installWait }) {
  return [
    `installer=${installer}`,
    `exe=${path.win32.basename(installer)}`,
    `result=${resultFile}`,
    `pageWait=${pageWait}`,
    `installWait=${installWait}`,
    `${drive.tree.ticked ? 'tick' : 'untick'}=${drive.tree.id}`,
    `run=${onOff(drive.finishAfter.run)}`,
    `signin=${onOff(drive.finishAfter.signin)}`,
  ];
}

/** The fields of a result line after the first `count` ones joined back (a text may hold a tab). */
const restOf = (fields, count) => fields.slice(count).join('\t');

/**
 * What the drive script wrote (`text` is its result file): `{ pid, pages, statics, buttons, tree: { before, after }, descriptions, boxes: { before, after }, how, pressed, closed, error, dump }`.
 * A line is a kind and tab-separated fields; the last field of a line that ends in a text takes the rest of the line. Lines of a kind it does not know are ignored.
 */
export function parseDriveResult(text) {
  const result = { pid: undefined, pages: [], statics: { components: [], finish: [] }, buttons: [], tree: { before: [], after: [] }, descriptions: [], boxes: { before: [], after: [] }, how: [], pressed: [], closed: undefined, error: undefined, dump: [] };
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
        (result.statics[fields[1]] ??= []).push(restOf(fields, 2));
        break;
      case 'button':
        result.buttons.push({ page: fields[1], id: Number(fields[2]), text: fields[3], enabled: fields[4] === '1' });
        break;
      case 'tree':
        (result.tree[fields[1]] ??= []).push({ index: Number(fields[2]), image: Number(fields[3]), text: restOf(fields, 4) });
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
        (result.boxes[fields[1]] ??= []).push({ text: fields[2], checked: fields[3] === '1' });
        break;
      case 'closed':
        result.closed = Number(fields[1]);
        break;
      case 'error':
        result.error = restOf(fields, 1);
        break;
      case 'dump':
        result.dump.push(restOf(fields, 1));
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
  if (result.error !== undefined) return [`the drive script stopped: ${result.error}`];
  const count = expected.required.length + expected.optional.length;
  const labelled = result.descriptions.map((line) => ({ ...line, label: result.tree.before[line.index]?.text ?? `line ${line.index + 1}` }));
  return [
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
 * `installerPath`) the first time each is seen; `facts()` says what was seen. A list or a read that fails is kept in `notes`, never thrown: the watch must not end the run it watches.
 */
export function createWatch({ listProcesses, elevationOf, installerPath }) {
  const wanted = installerPath.toLowerCase();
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
      for (const process of list.filter((p) => p.path?.toLowerCase() === wanted && !seen.has(p.pid))) {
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
